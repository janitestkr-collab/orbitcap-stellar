import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Keypair, Networks, Transaction, nativeToScVal, xdr } from '@stellar/stellar-sdk/base'
import { start as startLocalApi } from '../apps/api/server.ts'
import edgeWorker from '../apps/edge-worker/worker.mjs'
import deployment from '../deployments/testnet.json' with { type: 'json' }
import pins from '../deployments/proof-pins.json' with { type: 'json' }
import {
  DEFAULT_POLICY,
  TESTNET_MERCHANT,
  freezeAgent,
  getOrbitCapState,
  resetSandboxOverlay,
  runCustomProbe,
  unfreezeAgent,
  updatePolicy,
} from '../apps/web/src/api.ts'
import { assertReport, comparisonFrom, inspectPayment, isReportStale, txOriginLabel, verifyChain } from '../apps/web/src/evidence.ts'
import { TESTNET_HORIZON, TESTNET_RPC, address } from '../packages/testnet-rpc/client.ts'
import { VERIFIER_WASM_HASH, buildKeys } from '../packages/testnet-rpc/liveness.ts'
import { verifyProofs } from '../packages/testnet-rpc/proofs.ts'
import { DEPENDENCY_KEYS } from '../packages/testnet-rpc/report.ts'
import { parseVerifyArgs } from '../scripts/verify-proofs.mjs'

const rawWitness = readFileSync(new URL('../deployments/witness/testnet-6248300.json', import.meta.url))
const witnessObj = JSON.parse(rawWitness.toString('utf8'))
const fetchNative = globalThis.fetch

test('U01: Node keyless API, Edge Worker, and CLI share identical v2 verdict and never leak raw XDR, keys, or auth secrets', async () => {
  const { app, base } = await startLocalApi(0, { keysPath: '.local/__missing_u01__.json' })
  const origFetch = globalThis.fetch
  const stub = async (url, init) => {
    const u = String(url)
    if (u === TESTNET_RPC) {
      const { method, params } = JSON.parse(init.body)
      if (method === 'getNetwork') return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: 30 } })
      if (method === 'getHealth') return Response.json({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: 6_295_000, oldestLedger: 6_180_000, ledgerRetentionWindow: 120_960 } })
      if (method === 'getLedgerEntries') return Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: 6_295_000, entries: [] } })
      if (method === 'simulateTransaction') return Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: 6_295_000, error: 'sim unavailable' } })
      if (method === 'getTransaction') {
        const w = witnessObj.rows.find((r) => r.hash === params.hash)
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { status: 'NOT_FOUND', txHash: w.hash, latestLedger: 6_295_000, oldestLedger: 6_180_000 },
        })
      }
      if (method === 'getLatestLedger') return Response.json({ jsonrpc: '2.0', id: 1, result: { sequence: 6_295_000, protocolVersion: 30 } })
    }
    if (u.startsWith(TESTNET_HORIZON)) {
      return new Response('offline', { status: 503 })
    }
    return fetchNative(url, init)
  }

  globalThis.fetch = stub
  try {
    const [nodeVerify, edgeVerify, nodeReceipt, edgeReceipt, nodeHealth, edgeHealth, cliReport] = await Promise.all([
      fetchNative(`${base}/api/verify-proofs`).then((r) => r.json()),
      edgeWorker.fetch(new Request('https://console.example/api/verify-proofs'), {}).then((r) => r.json()),
      fetchNative(`${base}/api/judge-receipt`).then(async (r) => ({ status: r.status, body: await r.json() })),
      edgeWorker.fetch(new Request('https://console.example/api/judge-receipt'), {}).then(async (r) => ({ status: r.status, body: await r.json() })),
      fetchNative(`${base}/api/health`).then((r) => r.json()),
      edgeWorker.fetch(new Request('https://console.example/api/health'), {}).then((r) => r.json()),
      verifyProofs({ ctx: { fetch: stub } }),
    ])

    assert.equal(nodeVerify.schema, 'orbitcap.proofs/v2')
    assert.equal(edgeVerify.schema, 'orbitcap.proofs/v2')
    assert.equal(nodeVerify.level, edgeVerify.level)
    assert.equal(nodeVerify.level, cliReport.level)
    assert.equal(nodeReceipt.status, edgeReceipt.status)
    assert.equal(nodeReceipt.body.schema, 'orbitcap.judge/v1')
    assert.equal(nodeReceipt.body.level, edgeReceipt.body.level)

    assert.equal(nodeHealth.proofSchema, 'orbitcap.proofs/v2')
    assert.equal(edgeHealth.proofSchema, 'orbitcap.proofs/v2')
    assert.equal(nodeHealth.manifestId, pins.manifestId)
    assert.equal(edgeHealth.manifestId, pins.manifestId)
    assert.ok(Array.isArray(nodeHealth.capabilities) && nodeHealth.capabilities.includes('judge-receipt-v1'))

    // Zero raw XDR, secret keys, or auth headers leaked
    const serialized = JSON.stringify({ nodeVerify, edgeVerify, nodeReceipt, edgeReceipt })
    assert.doesNotMatch(serialized, /envelopeXdr|resultMetaXdr|resultSetXdr|sourceSignature|secretKey/)
  } finally {
    globalThis.fetch = origFetch
    app.closeAllConnections()
    await new Promise((r) => app.close(r))
  }
})

test('U02: Rejects legacy ALLOWED response for approve without method/entrypoint; separates unsupported server from live refusal', async (t) => {
  resetSandboxOverlay()
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ status: 'ALLOWED', remaining: '49000000', ledger: 6_295_000 })
  )
  const state = {
    mode: 'edge-rpc',
    signingEnabled: false,
    enforcePreview: true,
    stateKnown: true,
    frozen: false,
    freezeTxHash: null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm: 249.8,
    vaultBalanceStroops: '2498000000',
    rollingSpentXlm: 0,
    rollingSpentStroops: '0',
    remainingXlm: 5,
    remainingStroops: '50000000',
    rogueAddress: deployment.rogue,
    policy: structuredClone(DEFAULT_POLICY),
    network: {
      network: 'Stellar Testnet',
      rpcUrl: TESTNET_RPC,
      ledgerSequence: 6_295_000,
      protocolVersion: 30,
      smartAccountId: deployment.account,
      policyContractId: deployment.policy,
      ruleId: 0,
    },
    proofs: [],
    events: [],
    lastAllowedEvent: null,
    lastAttackEvent: null,
    runtimeNotice: null,
  }
  const res = await runCustomProbe(
    state,
    { method: 'approve', destination: TESTNET_MERCHANT, amountXlm: 0.1, amountStroops: '1000000', merchantLabel: 'Oracle' },
    true
  )
  // Must NOT fabricate #4105!
  assert.equal(res.event.verdict, 'unavailable')
  assert.equal(res.event.errorCode, null)
})

function buildSyntheticAtRiskFixture(ttlOffset = 73_317) {
  const accWasm = new Uint8Array([11, 22, 33, 44])
  const polWasm = new Uint8Array([55, 66, 77, 88])
  const verWasm = new Uint8Array([99, 100, 101, 102])
  const accountHash = createHash('sha256').update(accWasm).digest('hex')
  const policyHash = createHash('sha256').update(polWasm).digest('hex')
  const verifierHash = createHash('sha256').update(verWasm).digest('hex')
  const d = { ...deployment, accountHash, policyHash, verifierHash }
  const wasms = { [accountHash]: accWasm, [policyHash]: polWasm, [verifierHash]: verWasm }

  const liveLedger = 6_295_900
  const oldestLedger = 6_180_000
  const nowMs = Date.parse('2026-12-17T09:00:00.000Z')
  const nowSec = Math.floor(nowMs / 1000)
  const sym = (s) => nativeToScVal(s, { type: 'symbol' })
  const i128 = (n) => nativeToScVal(BigInt(n), { type: 'i128' })
  const scMap = (fields) =>
    xdr.ScVal.scvMap(Object.entries(fields).map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })))
  const policyVal = scMap({
    buckets: xdr.ScVal.scvMap([]),
    config: scMap({
      allowed_merchants: xdr.ScVal.scvVec([address(d.merchant)]),
      cfo: address(d.cfo),
      max_per_tx: i128(5_000_000),
      period_ledgers: xdr.ScVal.scvU32(120),
      rolling_limit: i128(50_000_000),
      token: address(d.token),
    }),
    frozen: xdr.ScVal.scvBool(false),
    spent: i128(0),
  })

  const keysMap = buildKeys(d)
  const entries = DEPENDENCY_KEYS.map((id, idx) => {
    const lk = keysMap.get(id)
    let data
    if (lk.type === 'contractCode') {
      const h = Buffer.from(lk.contractCode.hash.value).toString('hex')
      data = xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({ ext: xdr.ExtensionPoint.v0(), hash: lk.contractCode.hash, code: wasms[h] })
      )
    } else {
      const { contract, key: scKey, durability } = lk.contractData
      let val
      if (id === 'policy.instance') {
        val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.policyHash, 'hex')), storage: null }))
      } else if (id === 'account.instance') {
        val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.accountHash, 'hex')), storage: null }))
      } else if (id === 'verifier.instance') {
        val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.verifierHash, 'hex')), storage: null }))
      } else if (id === 'token.instance') {
        val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableStellarAsset(), storage: null }))
      } else if (id === 'policy.state') {
        val = policyVal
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
      } else {
        val = scMap({
          count: xdr.ScVal.scvU32(1),
          signer: xdr.ScVal.scvVec([sym('External'), address(d.verifier), xdr.ScVal.scvBytes(Keypair.fromPublicKey(d.agent).rawPublicKey())]),
        })
      }
      data = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key: scKey, durability, val }))
    }
    return {
      key: lk.toXDR('base64'),
      xdr: data.toXDR('base64'),
      liveUntilLedgerSeq: idx === 0 ? liveLedger + ttlOffset : liveLedger + 1_500_000,
      lastModifiedLedgerSeq: liveLedger - 5,
    }
  })

  const stubFetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body)
    if (method === 'getNetwork') return Response.json({ jsonrpc: '2.0', id: 1, result: { passphrase: Networks.TESTNET, protocolVersion: 30 } })
    if (method === 'getHealth') return Response.json({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: liveLedger, oldestLedger, ledgerRetentionWindow: 120_960 } })
    if (method === 'getLedgerEntries') return Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: liveLedger, entries } })
    if (method === 'simulateTransaction') {
      const tx = new Transaction(params.transaction, Networks.TESTNET)
      const fn = tx.operations[0].func.value.functionName.toString()
      const out = fn === 'state' ? policyVal : i128(2_498_000_000n)
      return Response.json({ jsonrpc: '2.0', id: 1, result: { latestLedger: liveLedger, results: [{ xdr: out.toXDR('base64') }] } })
    }
    if (method === 'getTransaction') {
      const w = witnessObj.rows.find((r) => r.hash === params.hash)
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
          latestLedger: liveLedger,
          latestLedgerCloseTime: String(nowSec - 2),
          oldestLedger,
          oldestLedgerCloseTime: String(nowSec - 2 - (liveLedger - oldestLedger) * 5),
          envelopeXdr: w.envelopeXdr,
          resultXdr: w.resultXdr,
          resultMetaXdr: w.resultMetaXdr,
        },
      })
    }
    throw new Error(`Unexpected RPC method: ${method}`)
  }

  const fullPins = {
    manifestId: pins.manifestId,
    witnessSha256: pins.witnessSha256,
    account: d.account,
    policy: d.policy,
    verifier: d.verifier,
    token: d.token,
    accountHash: d.accountHash,
    policyHash: d.policyHash,
    verifierHash: d.verifierHash,
    policyBaseline: {
      cfo: d.cfo,
      token: d.token,
      merchant: d.merchant,
      ruleId: d.ruleId,
      periodLedgers: 120,
      maxPerTx: '5000000',
      rollingLimit: '50000000',
      frozen: false,
    },
    headers: pins.headers,
  }
  return { d, fullPins, stubFetch, nowMs }
}

test('U03: assertReport rejects v1 payloads and spoofed LIVE/TTL/policy/headerHash/validUntil JSON while permitting honest incomplete reports', async () => {
  // v1 rejected
  assert.throws(
    () =>
      assertReport({
        schema: 'orbitcap.proofs/v1',
        network: 'testnet',
        verified: true,
        contracts: [],
        transactions: [],
        policy: { verified: true },
      }),
    /Unsupported proof schema/
  )

  // Honest offline report passes assertReport (exportable!)
  const offline = await verifyProofs({ mode: 'offline', witness: rawWitness })
  const checked = assertReport(offline, { manifestId: pins.manifestId, witnessSha256: pins.witnessSha256 })
  assert.equal(checked.level, 'OFFLINE')
  assert.equal(checked.verified, false)

  // Tampering offline report to claim LIVE / verified:true MUST be rejected by assertReport!
  const forged = structuredClone(offline)
  forged.level = 'LIVE'
  forged.verified = true
  forged.reason = null
  assert.throws(() => assertReport(forged), /Incomplete Testnet evidence/)

  // Tampering a saved row to include observedHash MUST be rejected
  const forgedHash = structuredClone(offline)
  forgedHash.transactions[0].observedHash = forgedHash.transactions[0].hash
  assert.throws(() => assertReport(forgedHash), /Saved tx allowed cannot claim observedHash/)

  // P1-1: Real AT_RISK report with minLeft=73,317 passes assertReport honestly...
  const { d, fullPins, stubFetch, nowMs } = buildSyntheticAtRiskFixture(73_317)
  const atRisk = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitness,
    ctx: { fetch: stubFetch, now: () => nowMs },
  })
  assert.equal(atRisk.level, 'AT_RISK')
  assert.equal(atRisk.health.minLeft, 73_317)
  assert.equal(assertReport(atRisk, fullPins).level, 'AT_RISK')

  // ...but spoofing AT_RISK -> LIVE by flipping coversTarget=true & dep state='ok' MUST be rejected!
  const spoofLive = structuredClone(atRisk)
  spoofLive.health.coversTarget = true
  spoofLive.dependencies[0].state = 'ok'
  spoofLive.level = 'LIVE'
  spoofLive.verified = true
  spoofLive.reason = null
  assert.throws(() => assertReport(spoofLive, fullPins), /state mismatch|coversTarget mismatch/)

  // ...spoofing first key liveUntil to ledger-10 MUST be rejected!
  const spoofExpired = structuredClone(atRisk)
  spoofExpired.dependencies[0].liveUntil = spoofExpired.ledger - 10
  assert.throws(() => assertReport(spoofExpired, fullPins), /left mismatch/)

  // ...spoofing policy.state.maxPerTx='1' MUST be rejected!
  const spoofMaxPerTx = structuredClone(atRisk)
  spoofMaxPerTx.policy.state.maxPerTx = '1'
  assert.throws(() => assertReport(spoofMaxPerTx, fullPins), /independent baseline pins/)

  // ...erasing first tx headerHash to null MUST be rejected!
  const spoofNullHeader = structuredClone(atRisk)
  spoofNullHeader.transactions[0].headerHash = null
  assert.throws(() => assertReport(spoofNullHeader, fullPins), /Missing headerHash/)

  // ...spoofing validUntil far into the future MUST be rejected!
  const spoofValidUntil = structuredClone(atRisk)
  spoofValidUntil.validUntil = '2027-01-01T00:00:00.000Z'
  assert.throws(() => assertReport(spoofValidUntil, fullPins), /validUntil mismatch/)

  // ...spoofing RPC retention margin MUST be rejected!
  const spoofMargin = structuredClone(atRisk)
  spoofMargin.health.rpc.margin = 999_999
  spoofMargin.health.oldestProofMargin = 999_999
  assert.throws(() => assertReport(spoofMargin, fullPins), /RPC margin mismatch/)
})

test('U04: Aborted slow preview never injects stale result when switching scenarios; retry resolves cleanly', async (t) => {
  resetSandboxOverlay()
  let callNum = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const myCall = ++callNum
    const delayMs = myCall === 1 ? 250 : 10
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      })
    })
    const body = JSON.parse(init.body)
    return Response.json(
      body.method === 'approve'
        ? { mode: 'preview', method: 'approve', entrypoint: 'enforce', ledger: 6_295_001, status: 'BLOCKED', code: 4105, error: 'OnlyTransferAllowed' }
        : { mode: 'preview', method: 'transfer', entrypoint: 'preview', ledger: 6_295_001, status: 'ALLOWED', remaining: '45000000' }
    )
  })

  const state = {
    mode: 'edge-rpc',
    signingEnabled: false,
    enforcePreview: true,
    stateKnown: true,
    frozen: false,
    freezeTxHash: null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm: 249.8,
    vaultBalanceStroops: '2498000000',
    rollingSpentXlm: 0,
    rollingSpentStroops: '0',
    remainingXlm: 5,
    remainingStroops: '50000000',
    rogueAddress: deployment.rogue,
    policy: structuredClone(DEFAULT_POLICY),
    network: {
      network: 'Stellar Testnet',
      rpcUrl: TESTNET_RPC,
      ledgerSequence: 6_295_000,
      protocolVersion: 30,
      smartAccountId: deployment.account,
      policyContractId: deployment.policy,
      ruleId: 0,
    },
    proofs: [],
    events: [],
    lastAllowedEvent: null,
    lastAttackEvent: null,
    runtimeNotice: null,
  }

  const ac1 = new AbortController()
  const p1 = runCustomProbe(
    state,
    { method: 'transfer', destination: TESTNET_MERCHANT, amountXlm: 0.5, amountStroops: '5000000', merchantLabel: 'Oracle' },
    false,
    ac1.signal
  )
  ac1.abort()
  const r1 = await p1
  assert.equal(r1.event.verdict, 'unavailable')

  // Retry succeeds cleanly with #4105
  const r2 = await runCustomProbe(
    state,
    { method: 'approve', destination: TESTNET_MERCHANT, amountXlm: 0.1, amountStroops: '1000000', merchantLabel: 'Oracle' },
    true
  )
  assert.equal(r2.event.verdict, 'blocked')
  assert.equal(r2.event.errorCode, '#4105')
})

test('U05: Local cap 0.05 XLM persists through local freeze/unfreeze (0 RPC calls); control without override calls live preview', async (t) => {
  resetSandboxOverlay()
  let rpcCalls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    rpcCalls++
    return Response.json({ mode: 'preview', method: 'transfer', entrypoint: 'preview', ledger: 6_295_000, status: 'ALLOWED', remaining: '49000000' })
  })

  const baseState = {
    mode: 'edge-rpc',
    signingEnabled: false,
    enforcePreview: true,
    stateKnown: true,
    frozen: false,
    freezeTxHash: null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm: 249.8,
    vaultBalanceStroops: '2498000000',
    rollingSpentXlm: 0,
    rollingSpentStroops: '0',
    remainingXlm: 5,
    remainingStroops: '50000000',
    rogueAddress: deployment.rogue,
    policy: structuredClone(DEFAULT_POLICY),
    network: {
      network: 'Stellar Testnet',
      rpcUrl: TESTNET_RPC,
      ledgerSequence: 6_295_000,
      protocolVersion: 30,
      smartAccountId: deployment.account,
      policyContractId: deployment.policy,
      ruleId: 0,
    },
    proofs: [],
    events: [],
    lastAllowedEvent: null,
    lastAttackEvent: null,
    runtimeNotice: null,
  }

  // Control without override calls live preview
  const ctrl = await runCustomProbe(
    baseState,
    { method: 'transfer', destination: TESTNET_MERCHANT, amountXlm: 0.1, amountStroops: '1000000', merchantLabel: 'Oracle' },
    false
  )
  assert.equal(rpcCalls, 1)
  assert.equal(ctrl.event.provenance, 'live_rpc_preview')

  // Local override 0.05 -> freeze -> unfreeze -> 0.10 MUST hit local #4103 with 0 RPC calls
  rpcCalls = 0
  const ov = await updatePolicy(baseState, { ...baseState.policy, maxPerTxXlm: 0.05, maxPerTxStroops: '500000' })
  const fr = await freezeAgent(ov.state)
  const un = await unfreezeAgent(fr.state)
  const localHit = await runCustomProbe(
    un.state,
    { method: 'transfer', destination: TESTNET_MERCHANT, amountXlm: 0.1, amountStroops: '1000000', merchantLabel: 'Oracle' },
    true
  )
  assert.equal(rpcCalls, 0)
  assert.equal(localHit.event.provenance, 'local_policy_check')
  assert.equal(localHit.event.errorCode, '#4103')
  resetSandboxOverlay()
})

test('U06: Detects validUntil expiry as stale and keeps offline balance/ledger/freeze state explicitly unknown', async (t) => {
  // validUntil expiry triggers stale flag
  const pastReport = { validUntil: '2026-12-17T08:00:00.000Z' }
  assert.equal(isReportStale(pastReport, Date.parse('2026-12-17T08:01:00.000Z')), true)
  assert.equal(isReportStale(pastReport, Date.parse('2026-12-17T07:59:30.000Z')), false)

  // Offline API outage keeps stateKnown=false, balance='', ledger=0 (never invents 249.8 / 6248306!)
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline')
  })
  const offlineState = await getOrbitCapState()
  assert.equal(offlineState.stateKnown, false)
  assert.equal(offlineState.vaultBalanceStroops, '')
  assert.equal(offlineState.network.ledgerSequence, 0)
  assert.ok(offlineState.proofs.every((p) => p.origin === 'recorded_unchecked'))
})

test('U07: Comparison view, evidence tools, and CLI use zero signing endpoints, separate raw manifest from verified state, clear green/RPC now on expiry, and contain zero hardcoded fingerprints', async () => {
  // CLI rejects mutually exclusive flags with usage error
  assert.ok(parseVerifyArgs(['--json', '--receipt']).error)
  assert.ok(parseVerifyArgs(['--rpc-only', '--offline', 'deployments/witness/testnet-6248300.json']).error)

  // comparisonFrom requires verified sameRoot before setting sameRootVerified
  const offline = await verifyProofs({ mode: 'offline', witness: rawWitness })
  const cmpOffline = comparisonFrom(offline, 'same-payment')
  assert.equal(cmpOffline.sameRootVerified, true)
  assert.equal(cmpOffline.originLabel, 'Offline copy')

  // P1-6: Unchecked manifest records must NOT report verified status/signatures
  const cmpNull = comparisonFrom(null, 'same-payment')
  assert.equal(cmpNull.checked, false)
  assert.equal(cmpNull.sameRootVerified, false)
  assert.equal(cmpNull.originLabel, 'Unchecked manifest record')
  assert.equal(cmpNull.rows.allowed.checked, false)
  assert.equal(cmpNull.rows.allowed.status, 'UNAVAILABLE')
  assert.equal(cmpNull.rows.allowed.agentSignature, null)
  assert.equal(cmpNull.rows.allowed.rootHash, null)

  // P1-6: Past validUntil expiry clears sameRootVerified, verifiedLive, and flips RPC now -> Stale · recheck
  const { d, stubFetch, nowMs } = buildSyntheticAtRiskFixture(1_500_000)
  const live = await verifyProofs({
    deployment: d,
    pins,
    witness: rawWitness,
    ctx: { fetch: stubFetch, now: () => nowMs },
  })
  assert.equal(live.level, 'LIVE')
  const cmpFresh = comparisonFrom(live, 'same-payment', nowMs + 5_000)
  assert.equal(cmpFresh.stale, false)
  assert.equal(cmpFresh.sameRootVerified, true)
  assert.equal(cmpFresh.rows.allowed.verifiedLive, true)
  assert.equal(cmpFresh.rows.allowed.originLabel, 'RPC now')

  const cmpExpired = comparisonFrom(live, 'same-payment', Date.parse(live.validUntil) + 5_000)
  assert.equal(cmpExpired.stale, true)
  assert.equal(cmpExpired.checked, false)
  assert.equal(cmpExpired.sameRootVerified, false)
  assert.equal(cmpExpired.rows.allowed.verifiedLive, false)
  assert.equal(cmpExpired.rows.allowed.originLabel, 'Stale · recheck')
  assert.equal(txOriginLabel(live.transactions[0], true), 'Stale · recheck')

  // Verify no "Unbounded drain succeeded", "exposed without Soroban guard", or hardcoded fallback fingerprints remain in UI source
  const arenaSrc = readFileSync('apps/web/src/components/FirewallArena.tsx', 'utf8')
  const compSrc = readFileSync('apps/web/src/components/PaymentComparison.tsx', 'utf8')
  assert.doesNotMatch(arenaSrc, /Unbounded drain succeeded|exposed without Soroban guard/)
  assert.doesNotMatch(compSrc, /Unbounded drain succeeded|\/api\/charge|\/api\/freeze|\/api\/unfreeze|sendTransaction|44833b|c924ac/)
  assert.ok(compSrc.includes('No policy check · hypothetical'))
})
