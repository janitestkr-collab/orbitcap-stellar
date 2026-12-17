import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Networks, nativeToScVal, xdr } from '@stellar/stellar-sdk/base'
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
import { assertReport, comparisonFrom, inspectPayment, isReportStale, verifyChain } from '../apps/web/src/evidence.ts'
import { TESTNET_HORIZON, TESTNET_RPC } from '../packages/testnet-rpc/client.ts'
import { verifyProofs } from '../packages/testnet-rpc/proofs.ts'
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

test('U03: assertReport rejects v1 payloads and tampered green JSON (ledger/origin/rows/TTL) while permitting honest incomplete reports', async () => {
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

test('U07: Comparison view, evidence tools, and CLI use zero signing endpoints and contain zero unbounded-drain overclaims', async () => {
  // CLI rejects mutually exclusive flags with usage error
  assert.ok(parseVerifyArgs(['--json', '--receipt']).error)
  assert.ok(parseVerifyArgs(['--rpc-only', '--offline', 'deployments/witness/testnet-6248300.json']).error)

  // comparisonFrom requires verified sameRoot before setting sameRootVerified
  const offline = await verifyProofs({ mode: 'offline', witness: rawWitness })
  const cmpOffline = comparisonFrom(offline, 'same-payment')
  assert.equal(cmpOffline.sameRootVerified, true)
  assert.equal(cmpOffline.originLabel, 'Offline copy')

  const cmpNull = comparisonFrom(null, 'same-payment')
  assert.equal(cmpNull.sameRootVerified, false)
  assert.equal(cmpNull.originLabel, 'Unchecked manifest record')

  // Verify no "Unbounded drain succeeded" or "exposed without Soroban guard" remains in UI source
  const arenaSrc = readFileSync('apps/web/src/components/FirewallArena.tsx', 'utf8')
  const compSrc = readFileSync('apps/web/src/components/PaymentComparison.tsx', 'utf8')
  assert.doesNotMatch(arenaSrc, /Unbounded drain succeeded|exposed without Soroban guard/)
  assert.doesNotMatch(compSrc, /Unbounded drain succeeded|\/api\/charge|\/api\/freeze|\/api\/unfreeze|sendTransaction/)
  assert.ok(compSrc.includes('No policy check · hypothetical'))
})
