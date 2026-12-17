import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Account, Keypair, Networks, SorobanDataBuilder, xdr } from '@stellar/stellar-sdk'
import deployment from '../deployments/testnet.json' with { type: 'json' }
import { TESTNET_RPC } from '../packages/testnet-rpc/client.ts'
import { buildArchivalConfigKey, buildKeys } from '../packages/testnet-rpc/liveness.ts'
import { DEPENDENCY_KEYS } from '../packages/testnet-rpc/report.ts'
import { runSignedSix } from '../scripts/demo-signed.mjs'
import {
  acquireLock,
  commitPrepared,
  confirmPlan,
  parseRefreshArgs,
  planRefresh,
  prepareExtension,
  prepareRestore,
  verifyExtension,
} from '../scripts/refresh-testnet-proofs.mjs'

const BASE_LEDGER = 6_293_799

function makeArchivalEntry(maxEntryTtl = 3_110_400) {
  const key = buildArchivalConfigKey()
  const val = xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingStateArchival(
      new xdr.StateArchivalSettings({
        maxEntryTtl,
        minTemporaryTtl: 720,
        minPersistentTtl: 120_960,
        persistentRentRateDenominator: 2103n,
        tempRentRateDenominator: 4206n,
        maxEntriesToArchive: 100,
        liveSorobanStateSizeWindowSampleSize: 30,
        liveSorobanStateSizeWindowSamplePeriod: 64,
        evictionScanSize: 100_000,
        startingEvictionScanLevel: 7,
      })
    )
  )
  return { key: key.toXDR('base64'), xdr: val.toXDR('base64') }
}

function makeSnapshot(liveUntilMap, ledger = BASE_LEDGER) {
  const keysMap = buildKeys(deployment)
  const entries = [makeArchivalEntry()]
  for (const id of DEPENDENCY_KEYS) {
    if (liveUntilMap[id] === null) continue // omitted
    const lk = keysMap.get(id)
    entries.push({
      key: lk.toXDR('base64'),
      xdr: xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: xdr.Hash.fromXDR(deployment.policyHash, 'hex'),
          code: new Uint8Array([1]),
        })
      ).toXDR('base64'),
      liveUntilLedgerSeq: liveUntilMap[id],
      lastModifiedLedgerSeq: ledger - 5,
    })
  }
  return { latestLedger: ledger, entries }
}

function make8KeyTtlMap() {
  return {
    'policy.code': 6_369_217,
    'policy.instance': 6_369_218,
    'account.instance': 6_369_219,
    'policy.state': 6_369_219,
    'token.balance': 6_766_661,
    'account.rule': 6_766_678,
    'account.policy': 6_766_678,
    'account.signer': 6_766_678,
    'account.code': 9_382_760,
    'verifier.instance': 9_382_763,
    'verifier.code': 9_382_764,
    'token.instance': 9_395_374,
  }
}

function makeMockServer({
  sequence = '100',
  minResourceFee = '291300427',
  reverseRo = true,
  injectExtraKey = false,
  sendResponse = { status: 'PENDING' },
  getTxResponses = [],
} = {}) {
  let signSubmitCount = 0
  let pollIdx = 0
  return {
    get signSubmitCount() {
      return signSubmitCount
    },
    async getAccount(pub) {
      return new Account(pub, sequence)
    },
    async simulateTransaction(tx) {
      // Simulation succeeds WITHOUT sim.result (the exact SDK 17 behavior for ExtendFootprintTTL!)
      const env = tx.toEnvelope()
      const origRo = [...env.value.tx.ext.value.resources.footprint.readOnly]
      if (reverseRo) origRo.reverse()
      if (injectExtraKey) {
        origRo.push(buildKeys(deployment).get('token.instance'))
      }
      const data = new SorobanDataBuilder(env.value.tx.ext.value)
        .setReadOnly(origRo)
        .setReadWrite(env.value.tx.ext.value.resources.footprint.readWrite)
        .setResourceFee(minResourceFee)
      return {
        id: 'sim-1',
        latestLedger: BASE_LEDGER,
        minResourceFee,
        transactionData: data.build().toXDR('base64'),
        events: [],
        cost: { cpuInsns: '100', memBytes: '100' },
        // Deliberately NO `result` field!
      }
    },
    async sendTransaction(tx) {
      signSubmitCount++
      return { hash: Buffer.from(tx.hash()).toString('hex'), ...sendResponse }
    },
    async getTransaction(hash) {
      const next = getTxResponses[Math.min(pollIdx++, getTxResponses.length - 1)]
      return next ?? { status: 'NOT_FOUND', txHash: hash }
    },
  }
}

test('R01: Rejects --yes/forbidden flags, NOOP accesses 0 keys, non-TTY / wrong phrase / CI aborts with exit 4 & 0 signs', async () => {
  assert.ok(parseRefreshArgs(['--yes']).error)
  assert.ok(parseRefreshArgs(['--update-manifest']).error)
  assert.ok(parseRefreshArgs(['--fresh-six', '--extend-to', '1000']).error)
  assert.ok(parseRefreshArgs(['--extend-to', '100', '--below', '200']).error)

  // All 12 keys high -> NOOP
  const highMap = Object.fromEntries(DEPENDENCY_KEYS.map((k) => [k, BASE_LEDGER + 2_000_000]))
  const noopPlan = await planRefresh(parseRefreshArgs([]), {
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getNetwork') return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: 30 } })
      return Response.json({ jsonrpc: '2.0', id: 1, result: makeSnapshot(highMap) })
    },
  })
  assert.equal(noopPlan.status, 'NOOP')
  assert.equal(noopPlan.keys.length, 0)

  // Non-TTY / piped stdin / wrong confirmation phrase -> exit 4
  const dummyPlan = { op: 'extendFootprintTtl', txHash: 'a'.repeat(64), expiresAt: new Date(Date.now() + 120_000).toISOString() }
  const nonTty = await confirmPlan(dummyPlan, { isTTY: false })
  assert.equal(nonTty.approved, false)
  assert.equal(nonTty.exitCode, 4)

  const wrongPhrase = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => 'EXTEND TESTNET wrong' })
  assert.equal(wrongPhrase.approved, false)
  assert.equal(wrongPhrase.exitCode, 4)

  const prevCi = process.env.CI
  process.env.CI = 'true'
  try {
    const ciRes = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => `EXTEND TESTNET ${'a'.repeat(12)}` })
    assert.equal(ciRes.approved, false)
    assert.equal(ciRes.reason, 'CI_FORBIDDEN')
  } finally {
    if (prevCi === undefined) delete process.env.CI
    else process.env.CI = prevCi
  }
})

test('R02: Selects exact 8 keys < below, succeeds without sim.result & with reordered RO, rejects injected footprint key', async () => {
  const opts = parseRefreshArgs(['--extend-to', '777600', '--below', '518400', '--max-fee-stroops', '350000000'])
  assert.equal(opts.error, null)
  const plan = await planRefresh(opts, {
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getNetwork') return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: 30 } })
      return Response.json({ jsonrpc: '2.0', id: 1, result: makeSnapshot(make8KeyTtlMap()) })
    },
  })
  assert.equal(plan.status, 'READY')
  assert.equal(plan.keys.length, 8)

  const prepared = await prepareExtension(deployment, plan.keys, opts.extendTo, {
    server: makeMockServer({ reverseRo: true }),
    maxFeeStroops: opts.maxFeeStroops,
    availableBalanceStroops: 1_000_000_000n,
  })
  assert.equal(prepared.op, 'extendFootprintTtl')
  assert.equal(prepared.extendTo, 777_600)
  assert.equal(prepared.feeStroops, '291310427')
  assert.equal(prepared.paymentStroops, '0')

  // Injected extra key in assembled footprint MUST throw
  await assert.rejects(
    prepareExtension(deployment, plan.keys, opts.extendTo, {
      server: makeMockServer({ injectExtraKey: true }),
      maxFeeStroops: opts.maxFeeStroops,
    }),
    /Assembled readOnly footprint mismatch/
  )
})

test('R03: Blocks fee above max-fee-stroops, insufficient balance, stale sequence, wrong network, or expired approval window', async () => {
  const opts = parseRefreshArgs(['--extend-to', '777600', '--below', '518400', '--max-fee-stroops', '200000000'])
  const plan = await planRefresh(opts, {
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getNetwork') return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: 30 } })
      return Response.json({ jsonrpc: '2.0', id: 1, result: makeSnapshot(make8KeyTtlMap()) })
    },
  })

  // Fee exceeds max-fee-stroops -> 0 submissions
  await assert.rejects(
    prepareExtension(deployment, plan.keys, opts.extendTo, {
      server: makeMockServer({ minResourceFee: '291300427' }),
      maxFeeStroops: 200_000_000n,
    }),
    /exceeds --max-fee-stroops/
  )

  // Insufficient balance -> 0 submissions
  await assert.rejects(
    prepareExtension(deployment, plan.keys, opts.extendTo, {
      server: makeMockServer({ minResourceFee: '291300427' }),
      maxFeeStroops: 350_000_000n,
      availableBalanceStroops: 100_000_000n,
    }),
    /Insufficient available XLM balance/
  )

  // Wrong network in planRefresh
  await assert.rejects(
    planRefresh(opts, {
      fetch: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.PUBLIC, protocolVersion: 30 } }),
    }),
    /NETWORK_MISMATCH/
  )

  // Expired approval (< 30s remaining)
  const soonExpiring = { op: 'extendFootprintTtl', txHash: 'b'.repeat(64), expiresAt: new Date(Date.now() + 10_000).toISOString() }
  const expRes = await confirmPlan(soonExpiring, {
    isTTY: true,
    prompt: async () => `EXTEND TESTNET ${'b'.repeat(12)}`,
  })
  assert.equal(expRes.approved, false)
  assert.equal(expRes.reason, 'PLAN_EXPIRED_REAPPROVE')

  // Stale sequence blocks commitPrepared with 0 submissions
  const dir = mkdtempSync(join(tmpdir(), 'orbitcap-r03-'))
  try {
    const server = makeMockServer({ sequence: '100' })
    const prep = await prepareExtension(deployment, plan.keys, opts.extendTo, {
      server,
      maxFeeStroops: 350_000_000n,
    })
    const staleServer = makeMockServer({ sequence: '101' })
    await assert.rejects(
      commitPrepared(prep, {
        server: staleServer,
        lockPath: join(dir, 'refresh.lock'),
        journalPath: join(dir, 'refresh-journal.json'),
        loadSigner: () => {
          throw new Error('signer must not load on stale sequence')
        },
      }),
      /STALE_SEQUENCE_REAPPROVE/
    )
    assert.equal(staleServer.signSubmitCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R04: Handles PENDING timeout -> PENDING_RECONCILIATION without duplicate send, writes journal before send, and enforces exclusive lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbitcap-r04-'))
  try {
    const lockPath = join(dir, 'refresh.lock')
    const journalPath = join(dir, 'refresh-journal.json')

    // Exclusive lock rejects concurrent runner
    const rel = acquireLock(lockPath)
    assert.throws(() => acquireLock(lockPath), /LOCK_EXISTS/)
    rel()

    // Commit with fake CFO signer whose publicKey matches source, and server returning PENDING then NOT_FOUND until timeout
    const fakeCfo = Keypair.random()
    const fakeD = { ...deployment, cfo: fakeCfo.publicKey() }
    const keysMap = buildKeys(fakeD)
    const items = ['policy.code'].map((id) => ({
      id,
      ledgerKey: keysMap.get(id),
      keyHash: '994c2a2bd26656e7',
      before: 6_369_217,
      estimatedAfter: BASE_LEDGER + 777_600,
    }))
    let fakeNow = Date.now()
    const server = makeMockServer({
      sendResponse: { status: 'PENDING' },
      getTxResponses: [{ status: 'NOT_FOUND' }],
    })
    const prep = await prepareExtension(fakeD, items, 777_600, { server, maxFeeStroops: 350_000_000n })
    const res = await commitPrepared(prep, {
      server,
      lockPath,
      journalPath,
      loadSigner: () => fakeCfo,
      now: () => fakeNow,
      sleep: async () => {
        fakeNow += 45_000
      },
    })
    assert.equal(res.status, 'PENDING_RECONCILIATION')
    assert.equal(server.signSubmitCount, 1) // submitted strictly once, zero re-sends!
    assert.equal(existsSync(journalPath), true)
    const saved = JSON.parse(readFileSync(journalPath, 'utf8'))
    assert.equal(saved.txHash, prep.txHash)
    assert.equal(saved.status, 'PENDING_RECONCILIATION')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R05: Fails verifyExtension if 1 key was not extended; refuses ambiguous/temporary restore keys', async () => {
  const txHash = 'c'.repeat(64)
  const beforePlan = {
    extendTo: 777_600,
    keys: [{ id: 'policy.code' }, { id: 'policy.instance' }],
    lifetimes: DEPENDENCY_KEYS.map((id) => ({ id, liveUntil: make8KeyTtlMap()[id] })),
  }
  const afterMap = {
    ...make8KeyTtlMap(),
    'policy.code': BASE_LEDGER + 777_600 + 10,
    // policy.instance NOT extended!
    'policy.instance': 6_369_218,
  }
  const v = await verifyExtension(txHash, beforePlan, {
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getTransaction') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { status: 'SUCCESS', txHash, ledger: BASE_LEDGER, latestLedger: BASE_LEDGER + 1 } })
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: makeSnapshot(afterMap, BASE_LEDGER + 1) })
    },
  })
  assert.equal(v.verified, false)
  assert.equal(v.reason, 'KEY_NOT_EXTENDED:policy.instance')

  // Refuses restoring a temporary nonce key
  const tempNonceKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: xdr.ScAddress.scAddressTypeContract(xdr.Hash.fromXDR('00'.repeat(32), 'hex')),
      key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: 1n })),
      durability: xdr.ContractDataDurability.temporary,
    })
  )
  await assert.rejects(
    prepareRestore(deployment, [{ id: 'nonce', ledgerKey: tempNonceKey, keyHash: '0', before: 1 }], {
      server: makeMockServer(),
    }),
    /Refusing to restore non-persistent/
  )
})

test('R06: runSignedSix aborts if postFreeze is allowed, compensates only confirmed self-freeze, holds on ambiguous state', async () => {
  let frozen = false
  let unfreezeCalls = 0
  let paymentCount = 0
  const journalEvents = []

  const adapter = {
    async execute(_url, scenario, opts) {
      if (scenario === 'allowed' && !opts?.expectFailureCode) {
        paymentCount++
        return { scenario, hash: '1'.repeat(64), ledger: 100, status: 'SUCCESS', delta: '-1000000', receipt: { reference: '1'.repeat(64) } }
      }
      if (scenario === 'rogue') {
        return { scenario, hash: '2'.repeat(64), ledger: 101, status: 'BLOCKED', code: 4102, mode: 'failed-transaction', delta: '0' }
      }
      if (scenario === 'over') {
        return { scenario, hash: '3'.repeat(64), ledger: 102, status: 'BLOCKED', code: 4103, mode: 'failed-transaction', delta: '0' }
      }
      // postFreeze erroneously returns ALLOWED -> must abort AND trigger single self-freeze compensation!
      return { scenario: 'allowed', hash: '5'.repeat(64), ledger: 104, status: 'SUCCESS', delta: '-1000000' }
    },
    async toggle(next) {
      if (next) {
        frozen = true
        return { hash: '4'.repeat(64), ledger: 103, status: 'SUCCESS' }
      }
      unfreezeCalls++
      frozen = false
      return { hash: '6'.repeat(64), ledger: 105, status: 'SUCCESS' }
    },
  }

  await assert.rejects(
    runSignedSix({
      d: deployment,
      adapter,
      oracleUrl: 'http://127.0.0.1/api/mpp/oracle-quote',
      budget: { checkBefore: () => {}, canCompensateUnfreeze: () => true },
      journal: {
        record: (e) => journalEvents.push(e),
        hasPendingUnfreeze: () => false,
      },
      readState: async () => ({ frozen }),
      readBalance: async () => 2_498_000_000n,
    }),
    /postFreeze MUST fail with #4101/
  )
  assert.equal(paymentCount, 1)
  assert.equal(unfreezeCalls, 1)
  assert.equal(frozen, false)
  assert.ok(journalEvents.some((e) => e.step === 'compensate-unfreeze' && e.status === 'SUCCESS'))
})

test('R07: Rejects simulation-only failure (no tx hash), wrong treasury balance delta, or mismatched receipt without touching tracked manifest', async () => {
  const beforeManifest = readFileSync('deployments/testnet.json', 'utf8')
  const makeBadAdapter = (mode) => ({
    async execute(_url, scenario, opts) {
      if (scenario === 'allowed' && !opts?.expectFailureCode) {
        const ref = mode === 'bad-receipt' ? '9'.repeat(64) : '1'.repeat(64)
        return { scenario, hash: '1'.repeat(64), ledger: 100, status: 'SUCCESS', delta: '-1000000', receipt: { reference: ref } }
      }
      if (scenario === 'rogue') {
        if (mode === 'sim-only') {
          return { scenario, hash: undefined, ledger: 101, status: 'BLOCKED', code: 4102, mode: 'enforce-simulation', delta: '0' }
        }
        return { scenario, hash: '2'.repeat(64), ledger: 101, status: 'BLOCKED', code: 4102, mode: 'failed-transaction', delta: '0' }
      }
      if (scenario === 'over') {
        return { scenario, hash: '3'.repeat(64), ledger: 102, status: 'BLOCKED', code: 4103, mode: 'failed-transaction', delta: '0' }
      }
      return { scenario: 'allowed', hash: '5'.repeat(64), ledger: 104, status: 'BLOCKED', code: 4101, mode: 'failed-transaction', delta: '0' }
    },
    async toggle(next) {
      return { hash: (next ? '4' : '6').repeat(64), ledger: next ? 103 : 105, status: 'SUCCESS' }
    },
  })

  // Simulation-only failure rejected
  await assert.rejects(
    runSignedSix({
      d: deployment,
      adapter: makeBadAdapter('sim-only'),
      oracleUrl: 'http://127.0.0.1/api/mpp/oracle-quote',
      readState: async () => ({ frozen: false }),
      readBalance: async () => 2_498_000_000n,
    }),
    /missing on-chain transaction hash/
  )

  // Receipt mismatch rejected
  await assert.rejects(
    runSignedSix({
      d: deployment,
      adapter: makeBadAdapter('bad-receipt'),
      oracleUrl: 'http://127.0.0.1/api/mpp/oracle-quote',
      readState: async () => ({ frozen: false }),
      readBalance: async () => 2_498_000_000n,
    }),
    /Allowed receipt reference mismatch/
  )

  // Balance delta mismatch rejected (0 instead of -1000000)
  await assert.rejects(
    runSignedSix({
      d: deployment,
      adapter: makeBadAdapter('bad-delta'),
      oracleUrl: 'http://127.0.0.1/api/mpp/oracle-quote',
      readState: async () => ({ frozen: false }),
      readBalance: async () => 2_498_000_000n,
    }),
    /Treasury balance delta mismatch/
  )

  // Tracked deployments/testnet.json untouched!
  assert.equal(readFileSync('deployments/testnet.json', 'utf8'), beforeManifest)
})
