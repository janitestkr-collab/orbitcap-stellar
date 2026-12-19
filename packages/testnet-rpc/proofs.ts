// OrbitCap v3 unified proof verifier (schema: orbitcap.proofs/v2).
// Shared identically by Node API, Cloudflare Edge Worker, and CLI.
import { Networks } from '@stellar/stellar-sdk/base'
import type { Api } from '@stellar/stellar-sdk/rpc'
import defaultDeployment from '../../deployments/testnet.json' with { type: 'json' }
import defaultPins from '../../deployments/proof-pins.json' with { type: 'json' }
import defaultWitness from '../../deployments/witness/testnet-6248300.json' with { type: 'json' }
import {
  EXPECTED_PROTOCOL_VERSION,
  TESTNET_HORIZON,
  TESTNET_RPC,
  TransportError,
  address,
  createBudget,
  parseCanonicalInt,
  readRpc,
  ruleArgs,
  simulate,
  type RawGetHealthResponse,
  type RawGetNetworkResponse,
  type RpcContext,
} from './client.ts'
import { resolveProof, resolveHorizon, type HorizonRootState } from './history.ts'
import {
  MAX_LEDGER_DRIFT,
  VERIFIER_WASM_HASH,
  buildKeys,
  checkDependencies,
  measureWindow,
  type ClockEstimate,
  type DeploymentWithHashes,
  type TxWindowBound,
} from './liveness.ts'
import {
  HORIZON_PROOF,
  PROOF_KEYS,
  classify,
  computeTargetAt,
  isHex64,
  resolveBuildCommit,
  type Report,
  type TxRow,
} from './report.ts'
import {
  bytesEqual,
  verifyWitnessBundle,
  type DeploymentWithProofs,
  type ProofPins,
  type WitnessBundle,
} from './witness.ts'

export const verifierHash = VERIFIER_WASM_HASH

export interface VerifyProofsOptions {
  ctx?: RpcContext
  deployment?: DeploymentWithProofs & DeploymentWithHashes
  pins?: ProofPins
  witness?: Uint8Array | string | WitnessBundle
  mode?: 'auto' | 'rpc-only' | 'horizon' | 'offline'
  buildCommit?: string | null
}

function readLedgerSet(values: Array<number | null | undefined>): {
  max: number | null
  drift: number
} {
  const valid = values.filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0)
  if (valid.length === 0) return { max: null, drift: 0 }
  const max = Math.max(...valid)
  const min = Math.min(...valid)
  return { max, drift: max - min }
}

export async function verifyProofs(
  urlOrOpts: string | VerifyProofsOptions = {}
): Promise<Report> {
  const opts: VerifyProofsOptions =
    typeof urlOrOpts === 'string' ? { ctx: { rpcUrl: urlOrOpts } } : urlOrOpts
  const d = (opts.deployment ?? defaultDeployment) as DeploymentWithProofs & DeploymentWithHashes
  const pins = (opts.pins ?? defaultPins) as ProofPins
  const witnessInput = opts.witness ?? (defaultWitness as unknown as WitnessBundle)
  const mode = opts.mode ?? 'auto'
  const nowFn = opts.ctx?.now ?? (() => Date.now())
  const startMs = nowFn()
  const checkedAt = new Date(startMs).toISOString()
  const targetAt = computeTargetAt(startMs)
  const buildCommit = resolveBuildCommit(opts.buildCommit ?? null)

  const ctx: RpcContext = {
    rpcUrl: opts.ctx?.rpcUrl ?? TESTNET_RPC,
    horizonUrl: opts.ctx?.horizonUrl ?? TESTNET_HORIZON,
    signal: opts.ctx?.signal,
    fetch: opts.ctx?.fetch,
    now: nowFn,
    callTimeoutMs: opts.ctx?.callTimeoutMs,
    totalBudgetMs: opts.ctx?.totalBudgetMs,
    budget: opts.ctx?.budget ?? createBudget(startMs, opts.ctx?.totalBudgetMs),
  }

  // 1. Always verify pinned witness bundle locally first.
  const witnessCheck = await verifyWitnessBundle(witnessInput, pins, d)
  const issues: string[] = []
  if (!witnessCheck.ok) {
    issues.push(witnessCheck.reason ?? 'WITNESS_SHA_MISMATCH')
  }

  const firstProof = Math.min(...PROOF_KEYS.map((k) => d.proofs[k].ledger))

  // 2. Explicit offline mode: zero network requests.
  if (mode === 'offline') {
    if (witnessCheck.ok) issues.push('OFFLINE_MODE')
    const depReport = await checkDependencies(d, null, null, null, { latestLedger: null, clock: null, targetAt })
    const horizonState: HorizonRootState = { checked: false, ok: false, conflict: false, reason: null, window: null }
    const transactions: TxRow[] = []
    for (const key of PROOF_KEYS) {
      const outcome = await resolveProof(key, ctx, {
        d,
        pins,
        witnessRow: witnessCheck.rows.get(key) ?? null,
        witnessOk: witnessCheck.ok,
        rpcHealth: null,
        horizonState,
        mode: 'offline',
      })
      transactions.push(outcome.row)
    }
    const baseReport = {
      schema: 'orbitcap.proofs/v2' as const,
      network: 'testnet' as const,
      buildCommit,
      manifestId: pins.manifestId,
      witnessSha256: witnessCheck.sha256 || pins.witnessSha256,
      checkedAt,
      validUntil: null,
      ledger: null,
      contracts: depReport.contracts,
      policy: depReport.policy,
      dependencies: depReport.dependencies,
      transactions,
      sameRoot: witnessCheck.sameRoot,
      health: {
        rpc: null,
        horizon: null,
        networkOK: false,
        stateOK: false,
        oldestProofMargin: null,
        shortestKey: null,
        minLeft: null,
        targetAt,
        coversTarget: null,
        freshness: 'unknown' as const,
        issues,
      },
    }
    const verdict = classify(baseReport, nowFn())
    return { ...baseReport, ...verdict }
  }

  // 3. Online prerequisites (max concurrency 3 per §4.1)
  const keys = buildKeys(d)
  const encodedKeys = Array.from(keys.values()).map((k) => k.toXDR('base64'))

  let networkInfo: RawGetNetworkResponse | null = null
  let rpcHealth: RawGetHealthResponse | null = null
  let snapshot: Api.RawGetLedgerEntriesResponse | null = null
  let simState: Api.RawSimulateTransactionResponse | null = null
  let simBalance: Api.RawSimulateTransactionResponse | null = null
  let deadlineHit = false

  const captureErr = (err: unknown) => {
    if (err instanceof TransportError && (err.code === 'DEADLINE_EXCEEDED' || err.code === 'ABORTED')) {
      deadlineHit = true
    }
    return null
  }

  const [netRes, healthRes, snapRes] = await Promise.all([
    readRpc('getNetwork', {}, ctx).catch(captureErr),
    readRpc('getHealth', {}, ctx).catch(captureErr),
    readRpc('getLedgerEntries', { keys: encodedKeys }, ctx).catch(captureErr),
  ])
  networkInfo = netRes
  rpcHealth = healthRes
  snapshot = snapRes

  let networkOK = false
  if (networkInfo) {
    const protoVer = parseCanonicalInt(networkInfo.protocolVersion)
    if (networkInfo.passphrase !== Networks.TESTNET) {
      issues.push('NETWORK_MISMATCH')
    } else if (protoVer === null || protoVer !== EXPECTED_PROTOCOL_VERSION) {
      issues.push('UNSUPPORTED_PROTOCOL')
    } else {
      networkOK = true
    }
  } else {
    issues.push(deadlineHit ? 'DEADLINE_EXCEEDED' : 'RPC_NETWORK_UNAVAILABLE')
  }

  let driftRetried = false
  const refetchCurrentState = async () => {
    const [health2, snap2, st2] = await Promise.all([
      readRpc('getHealth', {}, ctx).catch(captureErr),
      readRpc('getLedgerEntries', { keys: encodedKeys }, ctx).catch(captureErr),
      simulate(ctx, d, d.policy, 'state', ruleArgs(d)).catch(captureErr),
    ])
    const bal2 = await simulate(ctx, d, d.token, 'balance', [address(d.account)]).catch(captureErr)
    if (health2) rpcHealth = health2
    if (snap2) snapshot = snap2
    if (st2) simState = st2
    if (bal2) simBalance = bal2
  }

  if (!deadlineHit && networkOK) {
    ;[simState, simBalance] = await Promise.all([
      simulate(ctx, d, d.policy, 'state', ruleArgs(d)).catch(captureErr),
      simulate(ctx, d, d.token, 'balance', [address(d.account)]).catch(captureErr),
    ])

    // Check ledger drift (> 6 ledgers -> single re-fetch retry per §4.4)
    const driftCheck1 = readLedgerSet([
      rpcHealth?.latestLedger,
      snapshot?.latestLedger,
      simState?.latestLedger,
      simBalance?.latestLedger,
    ])
    if (driftCheck1.drift > MAX_LEDGER_DRIFT) {
      driftRetried = true
      await refetchCurrentState()
      const driftCheck2 = readLedgerSet([
        rpcHealth?.latestLedger,
        snapshot?.latestLedger,
        simState?.latestLedger,
        simBalance?.latestLedger,
      ])
      if (driftCheck2.drift > MAX_LEDGER_DRIFT && !issues.includes('LEDGER_DRIFT')) {
        issues.push('LEDGER_DRIFT')
      }
    }
  }

  // 4. Resolve 6 transactions in two batches of 3
  const horizonState: HorizonRootState = {
    checked: false,
    ok: false,
    conflict: false,
    reason: null,
    window: null,
  }
  const transactions: TxRow[] = []
  const txBounds: TxWindowBound[] = []
  const rootBytesByKey = new Map<string, Uint8Array | null>()

  for (let i = 0; i < PROOF_KEYS.length; i += 3) {
    const batch = PROOF_KEYS.slice(i, i + 3)
    const outcomes = await Promise.all(
      batch.map((key) =>
        resolveProof(key, ctx, {
          d,
          pins,
          witnessRow: witnessCheck.rows.get(key) ?? null,
          witnessOk: witnessCheck.ok,
          rpcHealth,
          horizonState,
          mode,
        })
      )
    )
    for (const outcome of outcomes) {
      transactions.push(outcome.row)
      rootBytesByKey.set(outcome.row.key, outcome.rootXdrBytes ?? null)
      if (outcome.txBound) txBounds.push(outcome.txBound)
      if (outcome.issue && !issues.includes(outcome.issue)) {
        issues.push(outcome.issue)
      }
    }
  }

  // 5. Window & clock math — enforce ledger drift across the FULL ledgerAgg including getTransaction ledgers!
  let ledgerAgg = readLedgerSet([
    rpcHealth?.latestLedger,
    snapshot?.latestLedger,
    simState?.latestLedger,
    simBalance?.latestLedger,
    ...txBounds.map((b) => b.latestLedger),
  ])
  if (ledgerAgg.drift > MAX_LEDGER_DRIFT) {
    if (!driftRetried && !deadlineHit && networkOK) {
      driftRetried = true
      await refetchCurrentState()
      ledgerAgg = readLedgerSet([
        rpcHealth?.latestLedger,
        snapshot?.latestLedger,
        simState?.latestLedger,
        simBalance?.latestLedger,
        ...txBounds.map((b) => b.latestLedger),
      ])
    }
    if (ledgerAgg.drift > MAX_LEDGER_DRIFT && !issues.includes('LEDGER_DRIFT')) {
      issues.push('LEDGER_DRIFT')
    }
  }
  const L = ledgerAgg.max

  const win = measureWindow(rpcHealth, txBounds, nowFn(), firstProof)
  for (const wIssue of win.issues) {
    if (!issues.includes(wIssue)) issues.push(wIssue)
  }

  // Cover the last day of hot history and a partially rolled window too.
  // Only replace successful checks. Preserve every RPC contradiction and gap.
  if (mode === 'auto' && win.window?.secondsPerLedger &&
      win.window.margin * win.window.secondsPerLedger <= 86400) {
    for (let i = 0; i < transactions.length; i += 3) {
      await Promise.all(transactions.slice(i, i + 3).map(async (tx, j) => {
        if (!tx.verified || tx.provider !== 'rpc') return
        const outcome = await resolveHorizon(tx.key, ctx, {
          d, pins, witnessRow: witnessCheck.rows.get(tx.key) ?? null,
          witnessOk: witnessCheck.ok, rpcHealth, horizonState, mode,
        }, null, 'HORIZON_CHECK')
        transactions[i + j] = outcome.row
        rootBytesByKey.set(tx.key, outcome.rootXdrBytes ?? null)
        if (outcome.issue && !issues.includes(outcome.issue)) issues.push(outcome.issue)
      }))
    }
  }

  // If rpcHealth existed but no close time was returned by getTransaction (e.g. RPC outage or partial),
  // fall back to getLatestLedger for freshness if budget permits. NEVER promote unknown close time to fresh!
  let freshness = win.freshness
  let latestCloseSec = win.window && win.window.latestSec > 0 ? win.window.latestSec : null
  if (rpcHealth && latestCloseSec === null && !deadlineHit) {
    const latestInfo = (await readRpc('getLatestLedger', {}, ctx).catch(() => null)) as
      | (Api.RawGetLatestLedgerResponse & { closeTime?: string | number })
      | null
    const closeSec = parseCanonicalInt(latestInfo?.closeTime)
    if (closeSec !== null && closeSec > 0) {
      latestCloseSec = closeSec
      if (win.window) {
        win.window.latestSec = closeSec
      }
      const nowSec = nowFn() / 1000
      if (closeSec - nowSec > 15) {
        freshness = 'stale'
        if (!issues.includes('RPC_CLOCK_FUTURE')) issues.push('RPC_CLOCK_FUTURE')
      } else if (nowSec - closeSec > 90) {
        freshness = 'stale'
        if (!issues.includes('RPC_CLOCK_STALE')) issues.push('RPC_CLOCK_STALE')
      } else {
        freshness = 'fresh'
      }
    }
  }
  if (rpcHealth && freshness === 'unknown' && !issues.includes('RPC_CLOCK_UNKNOWN')) {
    issues.push('RPC_CLOCK_UNKNOWN')
  }

  const clock: ClockEstimate | null =
    L !== null
      ? {
          latestLedger: L,
          closeTimeAtLSec: latestCloseSec,
          secondsPerLedger: win.window?.secondsPerLedger ?? null,
        }
      : null

  // 6. Check all 12 dependencies, 4 contracts, policy state & balance
  const depReport = await checkDependencies(d, snapshot, simState, simBalance, {
    latestLedger: L,
    clock,
    targetAt,
  })
  for (const depIssue of depReport.issues) {
    if (!issues.includes(depIssue)) issues.push(depIssue)
  }

  // Determine shortest dependency TTL & coversTarget
  let shortestKey: string | null = null
  let minLeft: number | null = null
  for (const dep of depReport.dependencies) {
    if (dep.left !== null && (minLeft === null || dep.left < minLeft)) {
      minLeft = dep.left
      shortestKey = dep.id
    }
  }

  let coversTarget: boolean | null = null
  if (minLeft !== null && clock?.secondsPerLedger && clock.closeTimeAtLSec !== null) {
    const targetSec = Date.parse(targetAt) / 1000
    const needed = Math.ceil(Math.max(0, targetSec - clock.closeTimeAtLSec) / clock.secondsPerLedger)
    coversTarget = minLeft >= needed
  } else if (minLeft !== null && minLeft < 0) {
    coversTarget = false
  }

  // sameRoot: true ONLY when both allowed & postFreeze have verified signatures,
  // direct raw XDR rootInvocation byte equality, AND matching 64-hex SHA-256 digests (§2.2).
  const allowedRow = transactions.find((t) => t.key === 'allowed')!
  const postFreezeRow = transactions.find((t) => t.key === 'postFreeze')!
  const allowedRootBytes = rootBytesByKey.get('allowed') ?? null
  const postFreezeRootBytes = rootBytesByKey.get('postFreeze') ?? null
  let sameRoot: boolean | null = null
  if (
    isHex64(allowedRow.rootHash) &&
    isHex64(postFreezeRow.rootHash) &&
    allowedRootBytes instanceof Uint8Array &&
    postFreezeRootBytes instanceof Uint8Array &&
    allowedRootBytes.byteLength > 0 &&
    allowedRow.cfoSignature === true &&
    allowedRow.agentSignature === true &&
    postFreezeRow.cfoSignature === true &&
    postFreezeRow.agentSignature === true
  ) {
    sameRoot =
      bytesEqual(allowedRootBytes, postFreezeRootBytes) &&
      allowedRow.rootHash === postFreezeRow.rootHash &&
      allowedRow.hash !== postFreezeRow.hash
  }

  // Compute validUntil = min(checkedAt + 60s, newestClose + 90s, earliest active edgeAt)
  let validUntil: string | null = null
  if (networkOK && L !== null) {
    const candidates: number[] = [startMs + 60_000]
    if (latestCloseSec !== null) {
      candidates.push((latestCloseSec + 90) * 1000)
    }
    for (const dep of depReport.dependencies) {
      if (dep.edgeAt) {
        const ms = Date.parse(dep.edgeAt)
        if (Number.isFinite(ms)) candidates.push(ms)
      }
    }
    if (win.window?.edgeAt && transactions.some(t => t.provider === 'rpc')) {
      const ms = Date.parse(win.window.edgeAt)
      if (Number.isFinite(ms)) candidates.push(ms)
    }
    validUntil = new Date(Math.min(...candidates)).toISOString()
  }

  // Detect complete provider outage (both RPC and Horizon unreachable while witness is intact)
  const allSavedDueToOutage =
    !networkInfo &&
    !rpcHealth &&
    !horizonState.ok &&
    witnessCheck.ok &&
    transactions.every((t) => t.provider === 'saved')
  if (allSavedDueToOutage && !issues.includes('PROVIDERS_UNAVAILABLE')) {
    issues.push('PROVIDERS_UNAVAILABLE')
  }

  const stateOK =
    depReport.policy.verified &&
    depReport.accountBindingOk &&
    depReport.tokenBalanceOk &&
    depReport.contracts.every((c) => c.verified) &&
    !issues.includes('LEDGER_DRIFT') &&
    !issues.includes('RESTORE_REQUIRED') &&
    !issues.includes('BALANCE_SIM_MISSING') &&
    !issues.includes('BALANCE_SIM_ERROR') &&
    !issues.includes('BALANCE_SIM_INVALID') &&
    !issues.includes('BALANCE_MISMATCH') &&
    !issues.includes('STATE_SIM_MISSING') &&
    !issues.includes('STATE_SIM_ERROR')

  const baseReport = {
    schema: 'orbitcap.proofs/v2' as const,
    network: 'testnet' as const,
    buildCommit,
    manifestId: pins.manifestId,
    witnessSha256: witnessCheck.sha256 || pins.witnessSha256,
    checkedAt,
    validUntil,
    ledger: L,
    contracts: depReport.contracts,
    policy: depReport.policy,
    dependencies: depReport.dependencies,
    transactions,
    sameRoot,
    health: {
      rpc: win.window,
      horizon: horizonState.checked && horizonState.ok ? horizonState.window : null,
      networkOK,
      stateOK,
      oldestProofMargin: win.window?.margin ?? null,
      shortestKey,
      minLeft,
      targetAt,
      coversTarget,
      freshness,
      issues,
    },
  }

  const verdict = classify(baseReport, nowFn())
  const proofSource = verdict.verified && transactions.every(t => t.provider === 'horizon')
    ? HORIZON_PROOF : undefined
  return { ...baseReport, ...verdict, proofSource }
}
