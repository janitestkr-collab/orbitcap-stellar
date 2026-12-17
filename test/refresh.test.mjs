import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  Account,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk'
import deployment from '../deployments/testnet.json' with { type: 'json' }
import { address } from '../packages/testnet-rpc/client.ts'
import { VERIFIER_WASM_HASH, buildArchivalConfigKey, buildKeys } from '../packages/testnet-rpc/liveness.ts'
import { DEPENDENCY_KEYS } from '../packages/testnet-rpc/report.ts'
import { runSignedSix } from '../scripts/demo-signed.mjs'
import {
  acquireLock,
  commitPrepared,
  confirmPlan,
  parseRefreshArgs,
  planRefresh,
  pollTransactionHash,
  prepareExtension,
  prepareRestore,
  publicVerificationSummary,
  resumePending,
  verifyExtension,
} from '../scripts/refresh-testnet-proofs.mjs'

const BASE_LEDGER = 6_293_799
const NOW_MS = Date.parse('2026-12-17T09:00:00.000Z')
const NOW_SEC = Math.floor(NOW_MS / 1000)

const sym = (s) => nativeToScVal(s, { type: 'symbol' })
const i128 = (n) => nativeToScVal(BigInt(n), { type: 'i128' })
const scMap = (fields) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })))

function makeUnitDeployment(overrides = {}) {
  const accWasm = new Uint8Array([1, 2, 3, 4])
  const polWasm = new Uint8Array([5, 6, 7, 8])
  const verWasm = new Uint8Array([9, 10, 11, 12])
  const accountHash = createHash('sha256').update(accWasm).digest('hex')
  const policyHash = createHash('sha256').update(polWasm).digest('hex')
  const verifierHash = createHash('sha256').update(verWasm).digest('hex')
  return {
    d: { ...deployment, accountHash, policyHash, verifierHash, ...overrides },
    wasms: { [accountHash]: accWasm, [policyHash]: polWasm, [verifierHash]: verWasm },
  }
}

function makePolicyScVal(d, frozen = false) {
  return scMap({
    buckets: xdr.ScVal.scvMap([]),
    config: scMap({
      allowed_merchants: xdr.ScVal.scvVec([address(d.merchant)]),
      cfo: address(d.cfo),
      max_per_tx: i128(5_000_000),
      period_ledgers: xdr.ScVal.scvU32(120),
      rolling_limit: i128(50_000_000),
      token: address(d.token),
    }),
    frozen: xdr.ScVal.scvBool(frozen),
    spent: i128(0),
  })
}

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

function makeSnapshot(d, wasms, liveUntilMap, ledger = BASE_LEDGER, { corruptWasm = false, frozen = false, balance = 2_498_000_000n } = {}) {
  const keysMap = buildKeys(d)
  const entries = [makeArchivalEntry()]
  for (const id of DEPENDENCY_KEYS) {
    if (liveUntilMap[id] === null) continue
    const lk = keysMap.get(id)
    let data
    if (lk.type === 'contractCode') {
      const h = Buffer.from(lk.contractCode.hash.value).toString('hex')
      const rawCode = corruptWasm && id === 'policy.code' ? new Uint8Array([99, 99]) : wasms[h]
      data = xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: lk.contractCode.hash,
          code: rawCode,
        })
      )
    } else {
      const { contract, key: scKey, durability } = lk.contractData
      let val
      if (id === 'policy.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.policyHash, 'hex')),
            storage: null,
          })
        )
      } else if (id === 'account.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.accountHash, 'hex')),
            storage: null,
          })
        )
      } else if (id === 'verifier.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.verifierHash ?? VERIFIER_WASM_HASH, 'hex')),
            storage: null,
          })
        )
      } else if (id === 'token.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: null,
          })
        )
      } else if (id === 'policy.state') {
        val = makePolicyScVal(d, frozen)
      } else if (id === 'token.balance') {
        val = scMap({ amount: i128(balance), authorized: xdr.ScVal.scvBool(true), clawback: xdr.ScVal.scvBool(false) })
      } else if (id === 'account.rule') {
        val = scMap({
          context_type: xdr.ScVal.scvVec([sym('Default')]),
          name: nativeToScVal('multisig', { type: 'string' }),
          policy_ids: xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)]),
          signer_ids: xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)]),
          valid_until: xdr.ScVal.scvVoid(),
        })
      } else if (id === 'account.policy') {
        val = scMap({ count: xdr.ScVal.scvU32(1), policy: address(d.policy) })
      } else if (id === 'account.signer') {
        val = scMap({
          count: xdr.ScVal.scvU32(1),
          signer: xdr.ScVal.scvVec([
            sym('External'),
            address(d.verifier),
            xdr.ScVal.scvBytes(Keypair.fromPublicKey(d.agent).rawPublicKey()),
          ]),
        })
      }
      data = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key: scKey, durability, val })
      )
    }
    entries.push({
      key: lk.toXDR('base64'),
      xdr: data.toXDR('base64'),
      liveUntilLedgerSeq: liveUntilMap[id],
      lastModifiedLedgerSeq: ledger - 5,
    })
  }
  return { latestLedger: ledger, entries }
}

function makePlanFetch(
  d,
  wasms,
  ttlMap,
  {
    ledger = BASE_LEDGER,
    passphrase = Networks.TESTNET,
    protocolVersion = 30,
    closeTime = String(NOW_SEC - 2),
    corruptWasm = false,
    frozen = false,
    balance = 2_498_000_000n,
  } = {}
) {
  return async (_url, init) => {
    const { method, params } = JSON.parse(init.body)
    if (method === 'getNetwork') {
      return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase, protocolVersion } })
    }
    if (method === 'getHealth') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: { status: 'healthy', latestLedger: ledger, oldestLedger: ledger - 100_000, ledgerRetentionWindow: 120_960 },
      })
    }
    if (method === 'getLatestLedger') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: { sequence: ledger, protocolVersion: 30, ...(closeTime !== undefined ? { closeTime } : {}) },
      })
    }
    if (method === 'getLedgerEntries') {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: makeSnapshot(d, wasms, ttlMap, ledger, { corruptWasm, frozen, balance }),
      })
    }
    if (method === 'simulateTransaction') {
      const tx = new Transaction(params.transaction, Networks.TESTNET)
      const fn = tx.operations[0].func.value.functionName.toString()
      const out = fn === 'state' ? makePolicyScVal(d, frozen) : i128(balance)
      return Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: ledger, results: [{ xdr: out.toXDR('base64') }] } })
    }
    throw new Error(`Unexpected RPC method: ${method}`)
  }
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

function makeExtendSuccessResultXdr(feeCharged = 291_310_427n) {
  const res = new xdr.TransactionResult({
    feeCharged,
    result: xdr.TransactionResultResult.txSuccess([
      xdr.OperationResult.opInner(
        xdr.OperationResultTr.extendFootprintTtl(
          xdr.ExtendFootprintTtlResult.extendFootprintTtlSuccess()
        )
      ),
    ]),
    ext: xdr.TransactionResultExt.v0(),
  })
  return res.toXDR('base64')
}

function makeMockServer({
  sequence = '100',
  minResourceFee = '291300427',
  passphrase = Networks.TESTNET,
  protocolVersion = 30,
  reverseRo = true,
  injectExtraKey = false,
  sendResponse = { status: 'PENDING' },
  omitSendHash = false,
  sendError = null,
  getTxResponses = [],
} = {}) {
  let signSubmitCount = 0
  let pollIdx = 0
  return {
    get signSubmitCount() {
      return signSubmitCount
    },
    async getNetwork() {
      return { passphrase, protocolVersion }
    },
    async getAccount(pub) {
      return new Account(pub, sequence)
    },
    async simulateTransaction(tx) {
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
      }
    },
    async sendTransaction(tx) {
      signSubmitCount++
      if (sendError) throw sendError
      const h = Buffer.from(tx.hash()).toString('hex')
      return omitSendHash ? { ...sendResponse } : { hash: h, ...sendResponse }
    },
    async getTransaction(hash) {
      const next = getTxResponses[Math.min(pollIdx++, getTxResponses.length - 1)]
      return next ?? { status: 'NOT_FOUND', txHash: hash }
    },
  }
}

test('R01: Rejects --yes/forbidden/--fresh-six flags, NOOP accesses 0 keys, exact phrase (no trim) / timeout / EOF / non-TTY / CI abort with exit 4', async () => {
  assert.ok(parseRefreshArgs(['--yes']).error)
  assert.ok(parseRefreshArgs(['--update-manifest']).error)
  assert.ok(parseRefreshArgs(['--extend-to', '100', '--below', '200']).error)

  // P2-3: --fresh-six explicitly rejected as unsupported (both parseRefreshArgs and CLI exit non-zero)
  assert.match(parseRefreshArgs(['--fresh-six']).error, /not yet supported/i)
  assert.match(parseRefreshArgs(['--apply', '--fresh-six']).error, /not yet supported/i)
  assert.throws(
    () => execFileSync(process.execPath, ['scripts/refresh-testnet-proofs.mjs', '--fresh-six'], { stdio: 'pipe' }),
    (err) => err.status === 64
  )

  // All 12 keys high -> NOOP
  const { d, wasms } = makeUnitDeployment()
  const highMap = Object.fromEntries(DEPENDENCY_KEYS.map((k) => [k, BASE_LEDGER + 2_000_000]))
  const noopPlan = await planRefresh(parseRefreshArgs([]), {
    deployment: d,
    now: () => NOW_MS,
    fetch: makePlanFetch(d, wasms, highMap),
  })
  assert.equal(noopPlan.status, 'NOOP')
  assert.equal(noopPlan.keys.length, 0)

  // Non-TTY / piped stdin / wrong phrase / whitespace-padded phrase / timeout / EOF / CI -> exit 4
  const dummyPlan = { op: 'extendFootprintTtl', txHash: 'a'.repeat(64), expiresAt: new Date(Date.now() + 120_000).toISOString() }
  const phrase = `EXTEND TESTNET ${'a'.repeat(12)}`

  const nonTty = await confirmPlan(dummyPlan, { isTTY: false })
  assert.equal(nonTty.approved, false)
  assert.equal(nonTty.exitCode, 4)

  const wrongPhrase = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => 'EXTEND TESTNET wrong' })
  assert.equal(wrongPhrase.approved, false)
  assert.equal(wrongPhrase.exitCode, 4)

  // P1-5: Leading or trailing spaces MUST NOT be approved (no .trim()!)
  const leadingSpace = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => ` ${phrase}` })
  assert.equal(leadingSpace.approved, false)
  assert.equal(leadingSpace.exitCode, 4)
  const trailingSpace = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => `${phrase} ` })
  assert.equal(trailingSpace.approved, false)
  assert.equal(trailingSpace.exitCode, 4)

  // P1-5: Exact match succeeds
  const exactOk = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => phrase })
  assert.equal(exactOk.approved, true)
  assert.equal(exactOk.exitCode, 0)

  // P1-5: EOF -> exit 4
  const eofRes = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => null })
  assert.equal(eofRes.approved, false)
  assert.equal(eofRes.reason, 'CONFIRMATION_EOF')
  assert.equal(eofRes.exitCode, 4)

  // P1-5: Timeout -> exit 4
  const timeoutRes = await confirmPlan(dummyPlan, {
    isTTY: true,
    timeoutMs: 25,
    prompt: () => new Promise(() => {}),
  })
  assert.equal(timeoutRes.approved, false)
  assert.equal(timeoutRes.reason, 'CONFIRMATION_TIMEOUT')
  assert.equal(timeoutRes.exitCode, 4)

  const prevCi = process.env.CI
  process.env.CI = 'true'
  try {
    const ciRes = await confirmPlan(dummyPlan, { isTTY: true, prompt: async () => phrase })
    assert.equal(ciRes.approved, false)
    assert.equal(ciRes.reason, 'CI_FORBIDDEN')
    assert.equal(ciRes.exitCode, 4)
  } finally {
    if (prevCi === undefined) delete process.env.CI
    else process.env.CI = prevCi
  }
})

test('R02: Selects exact 8 keys < below, checks WASM/policy/account/freshness in plan, succeeds without sim.result, rejects injected key or missing balance', async () => {
  const { d, wasms } = makeUnitDeployment()
  const opts = parseRefreshArgs(['--extend-to', '777600', '--below', '518400', '--max-fee-stroops', '350000000'])
  assert.equal(opts.error, null)
  const plan = await planRefresh(opts, {
    deployment: d,
    now: () => NOW_MS,
    fetch: makePlanFetch(d, wasms, make8KeyTtlMap()),
  })
  assert.equal(plan.status, 'READY')
  assert.equal(plan.keys.length, 8)
  assert.equal(plan.balanceStroops, '2498000000')

  // P1-4: Plan holds if WASM digest is corrupt, policy frozen, or closeTime stale/unknown
  const badWasmPlan = await planRefresh(opts, {
    deployment: d,
    now: () => NOW_MS,
    fetch: makePlanFetch(d, wasms, make8KeyTtlMap(), { corruptWasm: true }),
  })
  assert.equal(badWasmPlan.status, 'HOLD')

  const frozenPlan = await planRefresh(opts, {
    deployment: d,
    now: () => NOW_MS,
    fetch: makePlanFetch(d, wasms, make8KeyTtlMap(), { frozen: true }),
  })
  assert.equal(frozenPlan.status, 'HOLD')

  const stalePlan = await planRefresh(opts, {
    deployment: d,
    now: () => NOW_MS,
    fetch: makePlanFetch(d, wasms, make8KeyTtlMap(), { closeTime: String(NOW_SEC - 180) }),
  })
  assert.equal(stalePlan.status, 'HOLD')
  assert.equal(stalePlan.reason, 'RPC_CLOCK_STALE')

  const prepared = await prepareExtension(d, plan.keys, opts.extendTo, {
    server: makeMockServer({ reverseRo: true }),
    maxFeeStroops: opts.maxFeeStroops,
    availableBalanceStroops: 1_000_000_000n,
  })
  assert.equal(prepared.op, 'extendFootprintTtl')
  assert.equal(prepared.extendTo, 777_600)
  assert.equal(prepared.feeStroops, '291310427')
  assert.equal(prepared.paymentStroops, '0')

  // P1-4: Missing availableBalanceStroops (Horizon failure) MUST fail closed, never bypass!
  await assert.rejects(
    prepareExtension(d, plan.keys, opts.extendTo, {
      server: makeMockServer({ reverseRo: true }),
      maxFeeStroops: opts.maxFeeStroops,
    }),
    /AVAILABLE_BALANCE_UNVERIFIED/
  )

  // Injected extra key in assembled footprint MUST throw
  await assert.rejects(
    prepareExtension(d, plan.keys, opts.extendTo, {
      server: makeMockServer({ injectExtraKey: true }),
      maxFeeStroops: opts.maxFeeStroops,
      availableBalanceStroops: 1_000_000_000n,
    }),
    /Assembled readOnly footprint mismatch/
  )
})

test('R03: Blocks fee above max, insufficient balance, stale sequence, post-approval fee/key/network drift, or expired approval window', async () => {
  const { d, wasms } = makeUnitDeployment()
  const opts = parseRefreshArgs(['--extend-to', '777600', '--below', '518400', '--max-fee-stroops', '200000000'])
  const plan = await planRefresh(opts, {
    deployment: d,
    now: () => NOW_MS,
    fetch: makePlanFetch(d, wasms, make8KeyTtlMap()),
  })

  // Fee exceeds max-fee-stroops -> 0 submissions
  await assert.rejects(
    prepareExtension(d, plan.keys, opts.extendTo, {
      server: makeMockServer({ minResourceFee: '291300427' }),
      maxFeeStroops: 200_000_000n,
      availableBalanceStroops: 1_000_000_000n,
    }),
    /exceeds --max-fee-stroops/
  )

  // Insufficient balance -> 0 submissions
  await assert.rejects(
    prepareExtension(d, plan.keys, opts.extendTo, {
      server: makeMockServer({ minResourceFee: '291300427' }),
      maxFeeStroops: 350_000_000n,
      availableBalanceStroops: 100_000_000n,
    }),
    /Insufficient available XLM balance/
  )

  // Wrong network in planRefresh
  await assert.rejects(
    planRefresh(opts, {
      deployment: d,
      now: () => NOW_MS,
      fetch: makePlanFetch(d, wasms, make8KeyTtlMap(), { passphrase: Networks.PUBLIC }),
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

  // Post-approval re-checks inside commitPrepared (sequence, fee, keys, network)
  const dir = mkdtempSync(join(tmpdir(), 'orbitcap-r03-'))
  try {
    const baseServer = makeMockServer({ sequence: '100', minResourceFee: '291300427' })
    const prep = await prepareExtension(d, plan.keys, opts.extendTo, {
      server: baseServer,
      maxFeeStroops: 350_000_000n,
      availableBalanceStroops: 1_000_000_000n,
    })

    // 1. Stale sequence
    const staleServer = makeMockServer({ sequence: '101', minResourceFee: '291300427' })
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

    // 2. Fee drifted after approval
    const feeDriftServer = makeMockServer({ sequence: '100', minResourceFee: '295000000' })
    await assert.rejects(
      commitPrepared(prep, {
        server: feeDriftServer,
        lockPath: join(dir, 'refresh.lock'),
        journalPath: join(dir, 'refresh-journal.json'),
        loadSigner: () => {
          throw new Error('signer must not load on fee drift')
        },
      }),
      /FEE_CHANGED_REAPPROVE/
    )
    assert.equal(feeDriftServer.signSubmitCount, 0)

    // 3. Footprint keys changed after approval
    const keyDriftServer = makeMockServer({ sequence: '100', minResourceFee: '291300427', injectExtraKey: true })
    await assert.rejects(
      commitPrepared(prep, {
        server: keyDriftServer,
        lockPath: join(dir, 'refresh.lock'),
        journalPath: join(dir, 'refresh-journal.json'),
        loadSigner: () => {
          throw new Error('signer must not load on key drift')
        },
      }),
      /KEYS_CHANGED_REAPPROVE/
    )
    assert.equal(keyDriftServer.signSubmitCount, 0)

    // 4. Network changed after approval
    const netDriftServer = makeMockServer({ sequence: '100', minResourceFee: '291300427', passphrase: Networks.PUBLIC })
    await assert.rejects(
      commitPrepared(prep, {
        server: netDriftServer,
        lockPath: join(dir, 'refresh.lock'),
        journalPath: join(dir, 'refresh-journal.json'),
        loadSigner: () => {
          throw new Error('signer must not load on network drift')
        },
      }),
      /NETWORK_CHANGED_REAPPROVE/
    )
    assert.equal(netDriftServer.signSubmitCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R04: Enforces lock + pending journal guard across restarts/lost responses, rejects PENDING without hash, and runs full verification on --resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbitcap-r04-'))
  try {
    const lockPath = join(dir, 'refresh.lock')
    const journalPath = join(dir, 'refresh-journal.json')

    // Exclusive lock rejects concurrent runner
    const rel = acquireLock(lockPath)
    assert.throws(() => acquireLock(lockPath), /LOCK_EXISTS/)
    rel()

    const fakeCfo = Keypair.random()
    const { d: fakeD, wasms } = makeUnitDeployment({ cfo: fakeCfo.publicKey() })
    const keysMap = buildKeys(fakeD)
    const items = ['policy.code'].map((id) => ({
      id,
      ledgerKey: keysMap.get(id),
      keyHash: createHash('sha256').update(keysMap.get(id).toXDR()).digest('hex').slice(0, 16),
      before: 6_369_217,
      estimatedAfter: BASE_LEDGER + 777_600,
    }))

    // 1. Lost response on sendTransaction -> writes PENDING_RECONCILIATION, then a restart MUST be blocked by journal!
    const lostServer = makeMockServer({ sendError: new Error('socket hang up') })
    const prep1 = await prepareExtension(fakeD, items, 777_600, {
      server: lostServer,
      maxFeeStroops: 350_000_000n,
      availableBalanceStroops: 1_000_000_000n,
    })
    const lostRes = await commitPrepared(
      { ...prep1, lifetimes: DEPENDENCY_KEYS.map((id) => ({ id, liveUntil: make8KeyTtlMap()[id] })), balanceStroops: '2498000000' },
      {
        server: lostServer,
        lockPath,
        journalPath,
        loadSigner: () => fakeCfo,
      }
    )
    assert.equal(lostRes.status, 'PENDING_RECONCILIATION')
    assert.equal(lostServer.signSubmitCount, 1)

    // Restart attempt after lock released MUST fail closed with PENDING_JOURNAL_EXISTS and 0 new sends!
    const restartServer = makeMockServer()
    const prep2 = await prepareExtension(fakeD, items, 777_600, {
      server: restartServer,
      maxFeeStroops: 350_000_000n,
      availableBalanceStroops: 1_000_000_000n,
    })
    await assert.rejects(
      commitPrepared(prep2, {
        server: restartServer,
        lockPath,
        journalPath,
        loadSigner: () => {
          throw new Error('signer must not load while pending journal exists')
        },
      }),
      /PENDING_JOURNAL_EXISTS/
    )
    assert.equal(restartServer.signSubmitCount, 0)

    // --resume respects lock
    const holdLock = acquireLock(lockPath)
    await assert.rejects(resumePending(prep1.txHash, { lockPath, journalPath }), /LOCK_EXISTS/)
    holdLock()

    // --resume polls ONLY that hash and runs full post-extension verification before succeeding!
    const afterMap = { ...make8KeyTtlMap(), 'policy.code': BASE_LEDGER + 777_600 + 10 }
    const signedEnvXdr = prep1.preparedTx.toEnvelope().toXDR('base64')
    const okResXdr = makeExtendSuccessResultXdr(BigInt(prep1.feeStroops))
    const resumeServer = makeMockServer({
      getTxResponses: [{ status: 'SUCCESS', txHash: prep1.txHash, ledger: BASE_LEDGER }],
    })
    const resumed = await resumePending(prep1.txHash, {
      deployment: fakeD,
      server: resumeServer,
      lockPath,
      journalPath,
      now: () => NOW_MS,
      fetch: async (_url, init) => {
        const { method, params } = JSON.parse(init.body)
        if (method === 'getTransaction') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            result: {
              status: 'SUCCESS',
              txHash: prep1.txHash,
              ledger: BASE_LEDGER,
              feeBump: false,
              latestLedger: BASE_LEDGER + 1,
              envelopeXdr: signedEnvXdr,
              resultXdr: okResXdr,
            },
          })
        }
        return makePlanFetch(fakeD, wasms, afterMap, { ledger: BASE_LEDGER + 1 })(_url, init)
      },
    })
    assert.equal(resumed.status, 'SUCCESS')
    assert.equal(resumed.verified, true)
    assert.equal(resumeServer.signSubmitCount, 0)

    // --resume on already VERIFIED journal MUST reject (JOURNAL_NOT_PENDING)
    await assert.rejects(
      resumePending(prep1.txHash, { lockPath, journalPath }),
      /JOURNAL_NOT_PENDING/
    )

    // 2. PENDING without returned hash MUST be rejected (SUBMITTED_HASH_MISSING) and mark PENDING_RECONCILIATION
    const journalPath2 = join(dir, 'refresh-journal-2.json')
    const noHashServer = makeMockServer({ sendResponse: { status: 'PENDING' }, omitSendHash: true })
    const prepNoHash = await prepareExtension(fakeD, items, 777_600, {
      server: noHashServer,
      maxFeeStroops: 350_000_000n,
      availableBalanceStroops: 1_000_000_000n,
    })
    await assert.rejects(
      commitPrepared(prepNoHash, {
        server: noHashServer,
        lockPath,
        journalPath: journalPath2,
        loadSigner: () => fakeCfo,
      }),
      /SUBMITTED_HASH_MISSING/
    )
    const savedNoHash = JSON.parse(readFileSync(journalPath2, 'utf8'))
    assert.equal(savedNoHash.status, 'PENDING_RECONCILIATION')
    assert.equal(existsSync(lockPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R05: verifyExtension verifies op, source, fee, WASM, policy, balance & TTLs; refuses ambiguous/temporary restore keys', async () => {
  const fakeCfo = Keypair.random()
  const { d, wasms } = makeUnitDeployment({ cfo: fakeCfo.publicKey() })
  const keysMap = buildKeys(d)
  const items = ['policy.code', 'policy.instance'].map((id) => ({
    id,
    ledgerKey: keysMap.get(id),
    keyHash: createHash('sha256').update(keysMap.get(id).toXDR()).digest('hex').slice(0, 16),
    before: make8KeyTtlMap()[id],
    estimatedAfter: BASE_LEDGER + 777_600,
  }))
  const prep = await prepareExtension(d, items, 777_600, {
    server: makeMockServer(),
    maxFeeStroops: 350_000_000n,
    availableBalanceStroops: 1_000_000_000n,
  })
  prep.preparedTx.sign(fakeCfo)
  const txHash = prep.txHash
  const envXdr = prep.preparedTx.toEnvelope().toXDR('base64')
  const resXdr = makeExtendSuccessResultXdr(BigInt(prep.feeStroops))

  const beforePlan = {
    source: d.cfo,
    extendTo: 777_600,
    feeStroops: prep.feeStroops,
    maxFeeStroops: '350000000',
    balanceStroops: '2498000000',
    keys: prep.keys,
    lifetimes: DEPENDENCY_KEYS.map((id) => ({ id, liveUntil: make8KeyTtlMap()[id] })),
  }

  // 1. 1 key not extended -> KEY_NOT_EXTENDED
  const partialAfterMap = {
    ...make8KeyTtlMap(),
    'policy.code': BASE_LEDGER + 777_600 + 10,
    'policy.instance': 6_369_218,
  }
  const v1 = await verifyExtension(txHash, beforePlan, {
    deployment: d,
    now: () => NOW_MS,
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getTransaction') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'SUCCESS', txHash, ledger: BASE_LEDGER, feeBump: false, latestLedger: BASE_LEDGER + 1, envelopeXdr: envXdr, resultXdr: resXdr },
        })
      }
      return makePlanFetch(d, wasms, partialAfterMap, { ledger: BASE_LEDGER + 1 })(_url, init)
    },
  })
  assert.equal(v1.verified, false)
  assert.equal(v1.reason, 'KEY_NOT_EXTENDED:policy.instance')

  // 2. Both keys extended, but WASM bytecode mismatch after -> CONTRACT_UNVERIFIED_AFTER
  const fullAfterMap = {
    ...make8KeyTtlMap(),
    'policy.code': BASE_LEDGER + 777_600 + 10,
    'policy.instance': BASE_LEDGER + 777_600 + 10,
  }
  const vBadWasm = await verifyExtension(txHash, beforePlan, {
    deployment: d,
    now: () => NOW_MS,
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getTransaction') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'SUCCESS', txHash, ledger: BASE_LEDGER, feeBump: false, latestLedger: BASE_LEDGER + 1, envelopeXdr: envXdr, resultXdr: resXdr },
        })
      }
      return makePlanFetch(d, wasms, fullAfterMap, { ledger: BASE_LEDGER + 1, corruptWasm: true })(_url, init)
    },
  })
  assert.equal(vBadWasm.verified, false)
  assert.match(vBadWasm.reason, /CONTRACT_UNVERIFIED_AFTER/)

  // 3. Fee charged exceeded prepared fee -> TX_FEE_EXCEEDED_PREPARED
  const vBadFee = await verifyExtension(txHash, beforePlan, {
    deployment: d,
    now: () => NOW_MS,
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getTransaction') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            status: 'SUCCESS',
            txHash,
            ledger: BASE_LEDGER,
            feeBump: false,
            latestLedger: BASE_LEDGER + 1,
            envelopeXdr: envXdr,
            resultXdr: makeExtendSuccessResultXdr(BigInt(prep.feeStroops) + 1n),
          },
        })
      }
      return makePlanFetch(d, wasms, fullAfterMap, { ledger: BASE_LEDGER + 1 })(_url, init)
    },
  })
  assert.equal(vBadFee.verified, false)
  assert.equal(vBadFee.reason, 'TX_FEE_EXCEEDED_PREPARED')

  // 4. All checks valid -> verified: true!
  const vOk = await verifyExtension(txHash, beforePlan, {
    deployment: d,
    now: () => NOW_MS,
    fetch: async (_url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getTransaction') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'SUCCESS', txHash, ledger: BASE_LEDGER, feeBump: false, latestLedger: BASE_LEDGER + 1, envelopeXdr: envXdr, resultXdr: resXdr },
        })
      }
      return makePlanFetch(d, wasms, fullAfterMap, { ledger: BASE_LEDGER + 1 })(_url, init)
    },
  })
  assert.equal(vOk.verified, true)

  // 5. Refuses restoring a temporary nonce key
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
      availableBalanceStroops: 1_000_000_000n,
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

  assert.equal(readFileSync('deployments/testnet.json', 'utf8'), beforeManifest)
})

test('R08: fails closed on missing/stale/restore balance() or state() simulations and never emits signed envelope or premature SUCCESS', async () => {
  const fakeCfo = Keypair.random()
  const { d, wasms } = makeUnitDeployment({ cfo: fakeCfo.publicKey() })
  const opts = parseRefreshArgs(['--extend-to', '777600', '--below', '518400', '--max-fee-stroops', '350000000'])

  const wrapSimFetch = (baseFetch, { dropBalance = false, balanceRestore = false, stateLedgerOverride = null, balanceLedgerOverride = null } = {}) =>
    async (url, init) => {
      const { method, params } = JSON.parse(init.body)
      if (method === 'simulateTransaction') {
        const tx = new Transaction(params.transaction, Networks.TESTNET)
        const fn = tx.operations[0].func.value.functionName.toString()
        if (fn === 'balance' && dropBalance) {
          throw new Error('simulated balance RPC failure')
        }
        const res = await baseFetch(url, init)
        const json = await res.json()
        if (fn === 'balance' && balanceRestore) {
          json.result = { latestLedger: json.result.latestLedger, restorePreamble: { minResourceFee: '100', transactionData: '' } }
        }
        if (fn === 'state' && stateLedgerOverride !== null) json.result.latestLedger = stateLedgerOverride
        if (fn === 'balance' && balanceLedgerOverride !== null) json.result.latestLedger = balanceLedgerOverride
        return Response.json(json)
      }
      return baseFetch(url, init)
    }

  // 1. planRefresh HOLDs when balance() is missing
  const heldPlan = await planRefresh(opts, {
    deployment: d,
    now: () => NOW_MS,
    fetch: wrapSimFetch(makePlanFetch(d, wasms, make8KeyTtlMap()), { dropBalance: true }),
  })
  assert.equal(heldPlan.status, 'HOLD')
  assert.equal(heldPlan.reason, 'BALANCE_SIM_MISSING')

  // 2. verifyExtension rejects all 4 invalid post-extension simulation cases
  const keysMap = buildKeys(d)
  const items = ['policy.code'].map((id) => ({
    id,
    ledgerKey: keysMap.get(id),
    keyHash: createHash('sha256').update(keysMap.get(id).toXDR()).digest('hex').slice(0, 16),
    before: make8KeyTtlMap()[id],
    estimatedAfter: BASE_LEDGER + 777_600,
  }))
  const prep = await prepareExtension(d, items, 777_600, {
    server: makeMockServer(),
    maxFeeStroops: 350_000_000n,
    availableBalanceStroops: 1_000_000_000n,
  })
  prep.preparedTx.sign(fakeCfo)
  const txHash = prep.txHash
  const envXdr = prep.preparedTx.toEnvelope().toXDR('base64')
  const resXdr = makeExtendSuccessResultXdr(BigInt(prep.feeStroops))
  const beforePlan = {
    source: d.cfo,
    extendTo: 777_600,
    feeStroops: prep.feeStroops,
    maxFeeStroops: '350000000',
    balanceStroops: '2498000000',
    keys: prep.keys,
    lifetimes: DEPENDENCY_KEYS.map((id) => ({ id, liveUntil: make8KeyTtlMap()[id] })),
  }
  const afterMap = { ...make8KeyTtlMap(), 'policy.code': BASE_LEDGER + 777_600 + 10 }
  const makeVerifyFetch = (simOpts) => {
    const wrapped = wrapSimFetch(makePlanFetch(d, wasms, afterMap, { ledger: BASE_LEDGER + 1 }), simOpts)
    return async (url, init) => {
      const { method } = JSON.parse(init.body)
      if (method === 'getTransaction') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'SUCCESS', txHash, ledger: BASE_LEDGER, feeBump: false, latestLedger: BASE_LEDGER + 1, envelopeXdr: envXdr, resultXdr: resXdr },
        })
      }
      return wrapped(url, init)
    }
  }

  for (const [simOpts, expectedReason] of [
    [{ stateLedgerOverride: BASE_LEDGER - 10 }, 'STATE_SIM_BEFORE_INCLUSION'],
    [{ balanceLedgerOverride: BASE_LEDGER - 10 }, 'BALANCE_SIM_BEFORE_INCLUSION'],
    [{ dropBalance: true }, 'BALANCE_SIM_MISSING_AFTER'],
    [{ balanceRestore: true }, 'BALANCE_RESTORE_REQUIRED_AFTER'],
  ]) {
    const v = await verifyExtension(txHash, beforePlan, { deployment: d, now: () => NOW_MS, fetch: makeVerifyFetch(simOpts) })
    assert.equal(v.verified, false)
    assert.equal(v.reason, expectedReason)
  }

  // 3. pollTransactionHash strips raw tx/envelopeXdr/signatures and never emits SUCCESS before verifyExtension
  const dir = mkdtempSync(join(tmpdir(), 'orbitcap-r08-'))
  try {
    const journalPath = join(dir, 'refresh-journal.json')
    const polled = await pollTransactionHash(txHash, {
      server: {
        async getTransaction() {
          return {
            status: 'SUCCESS',
            txHash,
            ledger: BASE_LEDGER,
            envelopeXdr: { tx: { signatures: [{ signature: 'SECRET_SIG_BYTES' }] }, raw: envXdr },
          }
        },
      },
      journalPath,
      baseRecord: { op: 'extendFootprintTtl', source: d.cfo },
      nowFn: () => NOW_MS,
      sleepFn: async () => {},
    })
    assert.equal(polled.status, 'INCLUDED_UNVERIFIED')
    assert.equal(polled.verified, false)
    assert.equal('tx' in polled, false)
    const serialized = JSON.stringify(polled)
    assert.equal(serialized.includes('SUCCESS'), false)
    assert.equal(serialized.includes('envelopeXdr'), false)
    assert.equal(serialized.includes('signatures'), false)
    assert.equal(serialized.includes('SECRET_SIG_BYTES'), false)
    const saved = JSON.parse(readFileSync(journalPath, 'utf8'))
    assert.equal(saved.status, 'INCLUDED_UNVERIFIED')
    assert.equal(JSON.stringify(saved).includes('SUCCESS'), false)

    const summary = publicVerificationSummary({ verified: false, reason: 'BALANCE_SIM_MISSING_AFTER', tx: { envelopeXdr: envXdr } })
    assert.equal('tx' in summary, false)
    assert.equal(JSON.stringify(summary).includes('envelopeXdr'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
