import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Keypair, Networks, Transaction, nativeToScVal, xdr } from '@stellar/stellar-sdk/base'
import deployment from '../deployments/testnet.json' with { type: 'json' }
import pins from '../deployments/proof-pins.json' with { type: 'json' }
import { TESTNET_HORIZON, TESTNET_RPC, address } from '../packages/testnet-rpc/client.ts'
import { VERIFIER_WASM_HASH, buildKeys } from '../packages/testnet-rpc/liveness.ts'
import { verifyProofs } from '../packages/testnet-rpc/proofs.ts'
import { publicApi } from '../packages/testnet-rpc/public.ts'
import { DEPENDENCY_KEYS, exitCodeForLevel, buildJudgeReceipt, httpStatusForReceipt } from '../packages/testnet-rpc/report.ts'
import { inspectWire } from '../packages/testnet-rpc/wire.ts'
import { checkEnvelope, verifyResultSet } from '../packages/testnet-rpc/witness.ts'

const rawWitnessBytes = readFileSync(new URL('../deployments/witness/testnet-6248300.json', import.meta.url))
const witnessObj = JSON.parse(rawWitnessBytes.toString('utf8'))
const witnessByHash = new Map(witnessObj.rows.map((r) => [r.hash, r]))
const pinByLedger = new Map(pins.headers.map((h) => [h.ledger, h]))

const NOW_MS = Date.parse('2026-12-17T09:00:00.000Z')
const NOW_SEC = Math.floor(NOW_MS / 1000)
const LIVE_LEDGER = 6_295_000
const SAFE_OLDEST = 6_180_000 // margin = 6248300 - 6180000 = 68300 ledgers (~3.95 days > 24h)
const SAFE_TTL = 7_500_000    // covers 2027-01-12T20:00:00Z comfortably

const sym = (s) => nativeToScVal(s, { type: 'symbol' })
const i128 = (n) => nativeToScVal(BigInt(n), { type: 'i128' })
const scMap = (fields) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })))

// Build a synthetic deployment whose accountHash & policyHash match small test WASM bytecodes
// AND patch verifierHash check? No: verifierHash is constant, so for full LIVE tests we build exact matching
// WASM? Wait: we cannot invert SHA-256 of VERIFIER_WASM_HASH! Instead we can compute a clean helper:
// wait — in real Testnet, verifier WASM bytes are ~3KB, we don't have them locally unless mocked?
// Let's check: in `liveness.ts`, checkContract computes sha256Hex(code.contractCode.code) === expectedHash!
// Let's check if we need real verifier WASM bytes or a tiny test fixture.
// Wait: in `history.test.mjs`, for H01..H08 we want `contracts` to be verified! Where can we get the real WASM hashes?
// Only `verifier` has a fixed `VERIFIER_WASM_HASH`! Wait: can `verifyProofs` accept an optional `verifierHash` or can we
// test `resolveProof` / `verifyProofs` with real matching WASM? Wait: `account.code` and `policy.code` come from `d.accountHash` & `d.policyHash` (which we control in synthetic `d`), and only `verifier.code` uses `VERIFIER_WASM_HASH`!
// Let's check: does `contracts/orbitcap-policy` or `node_modules` have the verifier wasm? Or even simpler: let's check if `deployment` has `verifierHash`? No, `d.verifier` is in `deployments/testnet.json`, and `VERIFIER_WASM_HASH` is default in `liveness.ts`.
// Let's allow `d.verifierHash` override (defaulting to `VERIFIER_WASM_HASH`) in `liveness.ts` so deterministic unit tests can run 100% offline with zero network AND real production deployment (`deployments/testnet.json` has no `verifierHash` field) ALWAYS uses pinned `VERIFIER_WASM_HASH`!

function makeUnitDeployment() {
  const accWasm = new Uint8Array([1, 1, 1, 1])
  const polWasm = new Uint8Array([2, 2, 2, 2])
  const verWasm = new Uint8Array([3, 3, 3, 3])
  const accountHash = createHash('sha256').update(accWasm).digest('hex')
  const policyHash = createHash('sha256').update(polWasm).digest('hex')
  const verifierHash = createHash('sha256').update(verWasm).digest('hex')
  return {
    d: { ...deployment, accountHash, policyHash, verifierHash },
    wasms: { [accountHash]: accWasm, [policyHash]: polWasm, [verifierHash]: verWasm },
  }
}

function makePolicyScVal(ledger) {
  return scMap({
    buckets: xdr.ScVal.scvMap([]),
    config: scMap({
      allowed_merchants: xdr.ScVal.scvVec([address(deployment.merchant)]),
      cfo: address(deployment.cfo),
      max_per_tx: i128(5_000_000),
      period_ledgers: xdr.ScVal.scvU32(120),
      rolling_limit: i128(50_000_000),
      token: address(deployment.token),
    }),
    frozen: xdr.ScVal.scvBool(false),
    spent: i128(0),
  })
}

function makeHealthyLedgerEntries(d, wasms, ledger = LIVE_LEDGER, ttl = SAFE_TTL) {
  const keysMap = buildKeys(d)
  const entries = []
  for (const id of DEPENDENCY_KEYS) {
    const lk = keysMap.get(id)
    let data
    if (lk.type === 'contractCode') {
      const h = Buffer.from(lk.contractCode.hash.value).toString('hex')
      data = xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: lk.contractCode.hash,
          code: wasms[h],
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
        val = makePolicyScVal(ledger)
      } else if (id === 'token.balance') {
        val = scMap({ amount: i128(2_498_000_000n), authorized: xdr.ScVal.scvBool(true), clawback: xdr.ScVal.scvBool(false) })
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
      liveUntilLedgerSeq: ttl,
      lastModifiedLedgerSeq: ledger - 5,
    })
  }
  return { latestLedger: ledger, entries }
}

function createStubFetch({
  d,
  wasms,
  oldestLedger = SAFE_OLDEST,
  txOverride = null,
  horizonOverride = null,
  rpcOverride = null,
} = {}) {
  const calls = []
  const stub = async (url, init) => {
    const urlStr = String(url)
    if (urlStr === TESTNET_RPC) {
      const { method, params } = JSON.parse(init.body)
      calls.push({ host: 'rpc', method, params })
      if (rpcOverride) {
        const custom = await rpcOverride(method, params, calls)
        if (custom !== undefined) return custom
      }
      if (method === 'getNetwork') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: 30 } })
      }
      if (method === 'getHealth') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'healthy', latestLedger: LIVE_LEDGER, oldestLedger, ledgerRetentionWindow: 120_960 },
        })
      }
      if (method === 'getLedgerEntries') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: makeHealthyLedgerEntries(d, wasms) })
      }
      if (method === 'simulateTransaction') {
        const tx = new Transaction(params.transaction, Networks.TESTNET)
        const fn = tx.operations[0].func.value.functionName.toString()
        const out = fn === 'state' ? makePolicyScVal(LIVE_LEDGER) : i128(2_498_000_000n)
        return Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: LIVE_LEDGER, results: [{ xdr: out.toXDR('base64') }] } })
      }
      if (method === 'getTransaction') {
        const w = witnessByHash.get(params.hash)
        if (txOverride) {
          const custom = await txOverride(w, params.hash)
          if (custom !== undefined) return Response.json({ jsonrpc: '2.0', id: 1, result: custom })
        }
        const expectedStatus = w.key === 'allowed' || w.key === 'freeze' || w.key === 'unfreeze' ? 'SUCCESS' : 'FAILED'
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            status: expectedStatus,
            txHash: w.hash,
            ledger: w.ledger,
            applicationOrder: w.position,
            feeBump: false,
            latestLedger: LIVE_LEDGER,
            latestLedgerCloseTime: String(NOW_SEC - 2),
            oldestLedger,
            oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - oldestLedger) * 5),
            envelopeXdr: w.envelopeXdr,
            resultXdr: w.resultXdr,
            resultMetaXdr: w.resultMetaXdr,
          },
        })
      }
    }

    if (urlStr.startsWith(TESTNET_HORIZON)) {
      const path = urlStr.slice(TESTNET_HORIZON.length)
      calls.push({ host: 'horizon', path })
      if (horizonOverride) {
        const custom = await horizonOverride(path, calls)
        if (custom !== undefined) return custom
      }
      if (path === '/') {
        return Response.json({
          network_passphrase: Networks.TESTNET,
          history_elder_ledger: 128,
          history_latest_ledger: LIVE_LEDGER,
          history_latest_ledger_closed_at: new Date(NOW_MS - 2000).toISOString(),
        })
      }
      if (path.startsWith('/transactions/')) {
        const h = path.slice('/transactions/'.length)
        const w = witnessByHash.get(h)
        const call = await checkEnvelope(w, d)
        const res = await verifyResultSet(w, pins)
        return Response.json({
          hash: w.hash,
          ledger: w.ledger,
          successful: res.status === 'SUCCESS',
          source_account: d.cfo,
          source_account_sequence: call.sequence,
          operation_count: 1,
          envelope_xdr: w.envelopeXdr,
          result_xdr: w.resultXdr,
          fee_charged: res.feeStroops,
          // Horizon omits result_meta_xdr in Testnet; include fee_meta_xdr trap to verify it is ignored!
          fee_meta_xdr: 'AAAA',
        })
      }
      if (path.startsWith('/ledgers/')) {
        const seq = Number(path.slice('/ledgers/'.length))
        const w = witnessObj.rows.find((r) => r.ledger === seq)
        const pin = pinByLedger.get(seq)
        return Response.json({
          sequence: seq,
          hash: pin.headerHash,
          header_xdr: w.headerXdr,
        })
      }
    }
    throw new Error(`Unexpected fetch URL: ${urlStr}`)
  }
  return { fetch: stub, calls }
}

test('H01: All hot RPC data matching with safe TTL and retention -> LIVE / exit 0 with 0 Horizon requests', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch, calls } = createStubFetch({ d, wasms })
  const report = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch, now: () => NOW_MS },
  })
  assert.equal(report.level, 'LIVE', JSON.stringify(report.health.issues))
  assert.equal(report.verified, true)
  assert.equal(exitCodeForLevel(report.level), 0)
  assert.equal(report.sameRoot, true)
  assert.equal(calls.filter((c) => c.host === 'horizon').length, 0)
})

test('H02: Transactions outside RPC window fall back to Horizon + saved witness -> LIVE / exit 0, never uses fee_meta_xdr', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch, calls } = createStubFetch({
    d,
    wasms,
    oldestLedger: 6_250_000, // all 6 proofs (6248300..6248306) are < oldestLedger
    txOverride: (w) => ({
      status: 'NOT_FOUND',
      txHash: w.hash,
      latestLedger: LIVE_LEDGER,
      latestLedgerCloseTime: String(NOW_SEC - 2),
      oldestLedger: 6_250_000,
      oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - 6_250_000) * 5),
    }),
  })
  const report = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch, now: () => NOW_MS },
  })
  assert.equal(report.level, 'LIVE')
  assert.equal(report.verified, true)
  assert.equal(report.proofSource, 'Live Contract State + Horizon (6 ledger results, 3 saved failure reasons)')
  const receipt = buildJudgeReceipt(report)
  assert.equal(httpStatusForReceipt(receipt.level), 200)
  assert.equal(receipt.savedReasons, 3)
  assert.equal(receipt.ledgerResults, 6)
  assert.ok(report.transactions.every(t => t.verified && t.observedHash === t.hash))
  assert.equal(exitCodeForLevel(report.level), 0)
  assert.equal(calls.filter(c => c.method === 'getTransaction').length, 1)
  assert.ok(report.transactions.every((t) => t.provider === 'horizon' && t.result === 'anchored'))
  assert.ok(report.transactions.filter((t) => t.expectedStatus === 'FAILED').every((t) => t.trace === 'captured'))
  assert.ok(calls.some((c) => c.host === 'horizon' && c.path === '/'))
})

test('receipt details retain only an explicit Horizon selection', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch } = createStubFetch({ d, wasms })
  for (const query of ['', '?source=horizon']) {
    const req = new Request('https://console.example/api/judge-receipt' + query)
    const response = await publicApi(req, d, { ctx: { fetch, now: () => NOW_MS } })
    assert.equal((await response.json()).details, '/api/verify-proofs' + query)
  }
})

test('H03: NOT_FOUND inside RPC retention window is flagged as RPC_GAP -> INCOMPLETE even if Horizon confirms', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch } = createStubFetch({
    d,
    wasms,
    oldestLedger: SAFE_OLDEST, // 6248300 is INSIDE window!
    txOverride: (w) =>
      w.key === 'rogue'
        ? {
            status: 'NOT_FOUND',
            txHash: w.hash,
            latestLedger: LIVE_LEDGER,
            latestLedgerCloseTime: String(NOW_SEC - 2),
            oldestLedger: SAFE_OLDEST,
            oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
          }
        : undefined,
  })
  const report = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch, now: () => NOW_MS },
  })
  assert.equal(report.level, 'INCOMPLETE')
  assert.ok(report.health.issues.includes('RPC_GAP'))
  const rogue = report.transactions.find((t) => t.key === 'rogue')
  assert.equal(rogue.cause, 'RPC_GAP')
  assert.equal(rogue.provider, 'horizon')
  assert.equal(rogue.result, 'anchored')
})

test('H04: RPC hash/code contradiction yields CONFLICT / exit 1 and is NEVER overwritten by healthy Horizon', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch, calls } = createStubFetch({
    d,
    wasms,
    txOverride: (w) =>
      w.key === 'over'
        ? {
            status: 'SUCCESS', // Contradiction! Expected FAILED #4103
            txHash: w.hash,
            ledger: w.ledger,
            latestLedger: LIVE_LEDGER,
            latestLedgerCloseTime: String(NOW_SEC - 2),
            oldestLedger: SAFE_OLDEST,
            oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
            envelopeXdr: w.envelopeXdr,
            resultXdr: w.resultXdr,
            resultMetaXdr: w.resultMetaXdr,
          }
        : undefined,
  })
  const report = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch, now: () => NOW_MS },
  })
  assert.equal(report.level, 'CONFLICT')
  assert.equal(exitCodeForLevel(report.level), 1)
  assert.equal(calls.filter((c) => c.host === 'horizon').length, 0)
})

test('H05: Horizon mismatch (wrong network, fee, sequence, or header) fails closed as CONFLICT', async () => {
  const { d, wasms } = makeUnitDeployment()
  // Wrong Horizon network passphrase
  const badNet = createStubFetch({
    d,
    wasms,
    oldestLedger: 6_250_000,
    txOverride: (w) => ({ status: 'NOT_FOUND', txHash: w.hash, latestLedger: LIVE_LEDGER, oldestLedger: 6_250_000 }),
    horizonOverride: (path) =>
      path === '/'
        ? Response.json({
            network_passphrase: Networks.PUBLIC,
            history_elder_ledger: 1,
            history_latest_ledger: LIVE_LEDGER,
            history_latest_ledger_closed_at: new Date(NOW_MS).toISOString(),
          })
        : undefined,
  })
  const r1 = await verifyProofs({ deployment: d, pins, witness: rawWitnessBytes, ctx: { fetch: badNet.fetch, now: () => NOW_MS } })
  assert.equal(r1.level, 'CONFLICT')

  // Wrong fee_charged on Horizon
  const badFee = createStubFetch({
    d,
    wasms,
    oldestLedger: 6_250_000,
    txOverride: (w) => ({ status: 'NOT_FOUND', txHash: w.hash, latestLedger: LIVE_LEDGER, oldestLedger: 6_250_000 }),
    horizonOverride: async (path) => {
      if (path === `/transactions/${deployment.proofs.allowed.hash}`) {
        const w = witnessObj.rows[0]
        return Response.json({
          hash: w.hash,
          ledger: w.ledger,
          successful: true,
          source_account: d.cfo,
          source_account_sequence: '999999',
          operation_count: 1,
          envelope_xdr: w.envelopeXdr,
          result_xdr: w.resultXdr,
          fee_charged: '1',
        })
      }
      return undefined
    },
  })
  const r2 = await verifyProofs({ deployment: d, pins, witness: rawWitnessBytes, ctx: { fetch: badFee.fetch, now: () => NOW_MS } })
  assert.equal(r2.level, 'CONFLICT')
})

test('H06: Handles 429/503 single retry, 410/redirect rejection, explicit offline 0 fetch & exit 3', async () => {
  const { d, wasms } = makeUnitDeployment()
  // Explicit offline -> strictly 0 fetch calls, exit 3
  let offlineFetches = 0
  const offlineReport = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    mode: 'offline',
    ctx: {
      fetch: async () => {
        offlineFetches++
        throw new Error('offline must not fetch')
      },
      now: () => NOW_MS,
    },
  })
  assert.equal(offlineFetches, 0)
  assert.equal(offlineReport.level, 'OFFLINE')
  assert.equal(exitCodeForLevel(offlineReport.level), 3)
  assert.equal(offlineReport.sameRoot, true)

  // Single retry on 503 succeeds
  let netAttempts = 0
  const retryStub = createStubFetch({
    d,
    wasms,
    rpcOverride: (method) => {
      if (method === 'getNetwork' && netAttempts++ === 0) {
        return new Response('busy', { status: 503 })
      }
      return undefined
    },
  })
  const retried = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: retryStub.fetch, now: () => NOW_MS },
  })
  assert.equal(retried.level, 'LIVE')
  assert.equal(netAttempts, 2)

  // Redirect response is rejected
  const redirStub = createStubFetch({
    d,
    wasms,
    rpcOverride: () => new Response(null, { status: 302, headers: { Location: 'https://evil.example' } }),
  })
  const redirReport = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: redirStub.fetch, now: () => NOW_MS },
  })
  assert.notEqual(redirReport.level, 'LIVE')
})

test('H07: Tolerates RPC re-query meta state-change order drift while keeping witness SHA pinned; rejects altered code', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch } = createStubFetch({
    d,
    wasms,
    txOverride: (w) => {
      if (w.key !== 'allowed') return undefined
      // Reorder ledger entry changes in RPC's live resultMetaXdr (differs byte-wise from witness!)
      const m = xdr.TransactionMeta.fromXDR(w.resultMetaXdr, 'base64')
      m.value.operations[0].changes.reverse()
      return {
        status: 'SUCCESS',
        txHash: w.hash,
        ledger: w.ledger,
        applicationOrder: w.position,
        feeBump: false,
        latestLedger: LIVE_LEDGER,
        latestLedgerCloseTime: String(NOW_SEC - 2),
        oldestLedger: SAFE_OLDEST,
        oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
        envelopeXdr: w.envelopeXdr,
        resultXdr: w.resultXdr,
        resultMetaXdr: m.toXDR('base64'),
      }
    },
  })
  const report = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch, now: () => NOW_MS },
  })
  assert.equal(report.level, 'LIVE')
  assert.equal(report.witnessSha256, pins.witnessSha256)
})

test('H08: Wire inspector separates fresh challenge from historical payment and rejects swapped receipt reference', async () => {
  const { d, wasms } = makeUnitDeployment()
  const { fetch } = createStubFetch({ d, wasms })
  const wire = await inspectWire({ fetch, now: () => NOW_MS }, { d, pins, witness: rawWitnessBytes })
  assert.equal(wire.source, 'recorded-payment')
  assert.equal(wire.manifestId, pins.manifestId)
  assert.equal(wire.provider, 'rpc')
  assert.equal(wire.verified, true)
  assert.equal(wire.invocation.authEntry.externalId.length, 16)

  // Tampered receipt reference throws
  const badD = structuredClone(d)
  badD.proofs.allowed.receipt.reference = d.proofs.rogue.hash
  await assert.rejects(
    inspectWire({ fetch, now: () => NOW_MS }, { d: badD, pins, witness: rawWitnessBytes }),
    /Invalid recorded payment receipt/
  )
})

test('H09: Missing applicationOrder/feeBump -> INCOMPLETE; contradiction -> CONFLICT; getTransaction drift -> INCOMPLETE; unknown closeTime stays unknown; non-canonical protocolVersion rejected', async () => {
  const { d, wasms } = makeUnitDeployment()

  // 1. Missing applicationOrder & feeBump on all getTransaction responses -> INCOMPLETE (0/6 verified)
  const missingMetaStub = createStubFetch({
    d,
    wasms,
    txOverride: (w) => {
      const expectedStatus = w.key === 'allowed' || w.key === 'freeze' || w.key === 'unfreeze' ? 'SUCCESS' : 'FAILED'
      return {
        status: expectedStatus,
        txHash: w.hash,
        ledger: w.ledger,
        // applicationOrder and feeBump intentionally omitted!
        latestLedger: LIVE_LEDGER,
        latestLedgerCloseTime: String(NOW_SEC - 2),
        oldestLedger: SAFE_OLDEST,
        oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
        envelopeXdr: w.envelopeXdr,
        resultXdr: w.resultXdr,
        resultMetaXdr: w.resultMetaXdr,
      }
    },
  })
  const rMissing = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: missingMetaStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rMissing.level, 'INCOMPLETE')
  assert.equal(rMissing.verified, false)
  assert.equal(rMissing.transactions.filter((t) => t.verified).length, 0)
  assert.ok(rMissing.health.issues.includes('RPC_MISSING_FEE_BUMP'))

  // 2. Contradictory applicationOrder or non-boolean feeBump -> CONFLICT
  const badOrderStub = createStubFetch({
    d,
    wasms,
    txOverride: (w) =>
      w.key === 'allowed'
        ? {
            status: 'SUCCESS',
            txHash: w.hash,
            ledger: w.ledger,
            applicationOrder: w.position + 1,
            feeBump: false,
            latestLedger: LIVE_LEDGER,
            latestLedgerCloseTime: String(NOW_SEC - 2),
            oldestLedger: SAFE_OLDEST,
            oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
            envelopeXdr: w.envelopeXdr,
            resultXdr: w.resultXdr,
            resultMetaXdr: w.resultMetaXdr,
          }
        : undefined,
  })
  const rBadOrder = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: badOrderStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rBadOrder.level, 'CONFLICT')

  const badFeeBumpStub = createStubFetch({
    d,
    wasms,
    txOverride: (w) =>
      w.key === 'allowed'
        ? {
            status: 'SUCCESS',
            txHash: w.hash,
            ledger: w.ledger,
            applicationOrder: w.position,
            feeBump: 'false', // non-boolean!
            latestLedger: LIVE_LEDGER,
            latestLedgerCloseTime: String(NOW_SEC - 2),
            oldestLedger: SAFE_OLDEST,
            oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
            envelopeXdr: w.envelopeXdr,
            resultXdr: w.resultXdr,
            resultMetaXdr: w.resultMetaXdr,
          }
        : undefined,
  })
  const rBadFeeBump = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: badFeeBumpStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rBadFeeBump.level, 'CONFLICT')

  // 3. Empty diagnosticEventsXdr on a failed tx -> INCOMPLETE (DIAGNOSTIC_MISSING)
  const emptyDiagStub = createStubFetch({
    d,
    wasms,
    txOverride: (w) =>
      w.key === 'rogue'
        ? {
            status: 'FAILED',
            txHash: w.hash,
            ledger: w.ledger,
            applicationOrder: w.position,
            feeBump: false,
            latestLedger: LIVE_LEDGER,
            latestLedgerCloseTime: String(NOW_SEC - 2),
            oldestLedger: SAFE_OLDEST,
            oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER - SAFE_OLDEST) * 5),
            envelopeXdr: w.envelopeXdr,
            resultXdr: w.resultXdr,
            resultMetaXdr: w.resultMetaXdr,
            diagnosticEventsXdr: [],
          }
        : undefined,
  })
  const rEmptyDiag = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: emptyDiagStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rEmptyDiag.level, 'INCOMPLETE')
  assert.ok(rEmptyDiag.health.issues.includes('DIAGNOSTIC_MISSING'))

  // 4. Ledger drift introduced by getTransaction latestLedger (> 6 ledgers ahead of health/snapshot) -> INCOMPLETE + LEDGER_DRIFT
  const txDriftStub = createStubFetch({
    d,
    wasms,
    txOverride: (w) => {
      const expectedStatus = w.key === 'allowed' || w.key === 'freeze' || w.key === 'unfreeze' ? 'SUCCESS' : 'FAILED'
      return {
        status: expectedStatus,
        txHash: w.hash,
        ledger: w.ledger,
        applicationOrder: w.position,
        feeBump: false,
        latestLedger: LIVE_LEDGER + 25,
        latestLedgerCloseTime: String(NOW_SEC - 2),
        oldestLedger: SAFE_OLDEST,
        oldestLedgerCloseTime: String(NOW_SEC - 2 - (LIVE_LEDGER + 25 - SAFE_OLDEST) * 5),
        envelopeXdr: w.envelopeXdr,
        resultXdr: w.resultXdr,
        resultMetaXdr: w.resultMetaXdr,
      }
    },
  })
  const rDrift = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: txDriftStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rDrift.level, 'INCOMPLETE')
  assert.ok(rDrift.health.issues.includes('LEDGER_DRIFT'))

  // 5. Missing closeTime on both getTransaction and getLatestLedger -> stays freshness='unknown', NEVER 'fresh'
  const noCloseStub = createStubFetch({
    d,
    wasms,
    rpcOverride: (method) => {
      if (method === 'getLatestLedger') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { sequence: LIVE_LEDGER, protocolVersion: 30 } })
      }
      return undefined
    },
    txOverride: (w) => {
      const expectedStatus = w.key === 'allowed' || w.key === 'freeze' || w.key === 'unfreeze' ? 'SUCCESS' : 'FAILED'
      return {
        status: expectedStatus,
        txHash: w.hash,
        ledger: w.ledger,
        applicationOrder: w.position,
        feeBump: false,
        latestLedger: LIVE_LEDGER,
        oldestLedger: SAFE_OLDEST,
        envelopeXdr: w.envelopeXdr,
        resultXdr: w.resultXdr,
        resultMetaXdr: w.resultMetaXdr,
      }
    },
  })
  const rNoClose = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: noCloseStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rNoClose.health.freshness, 'unknown')
  assert.equal(rNoClose.level, 'INCOMPLETE')

  // 6. Non-canonical protocolVersion ("030") rejected
  const badProtoStub = createStubFetch({
    d,
    wasms,
    rpcOverride: (method) =>
      method === 'getNetwork'
        ? Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: '030' } })
        : undefined,
  })
  const rBadProto = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitnessBytes,
    ctx: { fetch: badProtoStub.fetch, now: () => NOW_MS },
  })
  assert.equal(rBadProto.health.networkOK, false)
  assert.equal(rBadProto.level, 'INCOMPLETE')
})
