// Operator-only 1-command Testnet TTL extension, restore plan, and optional fresh-six maintenance script.
// Default mode is strictly --plan (read-only, unsigned simulation, zero key access).
// --apply requires an interactive TTY and manual confirmation phrase; no --yes / env / CI bypasses.
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import {
  Account,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk'
import defaultDeployment from '../deployments/testnet.json' with { type: 'json' }
import {
  EXPECTED_PROTOCOL_VERSION,
  TESTNET_HORIZON,
  TESTNET_RPC,
  address,
  parseCanonicalInt,
  readHorizon,
  readRpc,
  ruleArgs,
  simulate,
} from '../packages/testnet-rpc/client.ts'
import {
  MAX_FUTURE_SKEW_SECONDS,
  MAX_LEDGER_DRIFT,
  MAX_STALE_AGE_SECONDS,
  buildArchivalConfigKey,
  buildKeys,
  checkDependencies,
  deriveLifetimes,
} from '../packages/testnet-rpc/liveness.ts'
import { DEPENDENCY_KEYS, computeTargetAt } from '../packages/testnet-rpc/report.ts'
import { hex } from '../packages/testnet-rpc/witness.ts'

export const DEFAULT_EXTEND_TO = 777_600
export const DEFAULT_BELOW = 518_400
export const DEFAULT_MAX_FEE_STROOPS = 350_000_000n
export const FRESH_SIX_MAX_FEE_STROOPS = 2_000_000n
export const RESERVED_UNFREEZE_FEE_STROOPS = 200_000n
export const BASE_FEE_STROOPS = '10000'
export const TX_TIMEOUT_SECONDS = 150
export const MIN_APPROVAL_REMAINING_SECONDS = 30
export const MAX_POLL_SECONDS = 90
export const DEFAULT_CONFIRM_TIMEOUT_MS = 60_000

const PENDING_JOURNAL_STATUSES = new Set([
  'SUBMITTING',
  'PENDING',
  'PENDING_RECONCILIATION',
  'HASH_MISMATCH',
  'INCLUDED_UNVERIFIED',
  'SUCCESS_UNVERIFIED',
])
const RESUME_ALLOWED_STATUSES = new Set([
  'SUBMITTING',
  'PENDING',
  'PENDING_RECONCILIATION',
  'INCLUDED_UNVERIFIED',
  'SUCCESS_UNVERIFIED',
])

export function parseRefreshArgs(argv) {
  let apply = false
  let planFlag = false
  let extendTo = null
  let below = null
  let maxFeeStroops = null
  let restoreArchived = false
  let freshSix = false
  let resumeHash = null

  const seen = new Set()
  const takeInt = (flag, idx) => {
    if (seen.has(flag)) return { error: `Duplicate flag: ${flag}` }
    seen.add(flag)
    const raw = argv[idx + 1]
    if (raw === undefined || !/^[1-9]\d*$/.test(raw)) {
      return { error: `Flag ${flag} requires a positive integer` }
    }
    return { value: raw, nextIdx: idx + 1 }
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--yes' || a === '-y' || a === '--force' || a === '--update-manifest') {
      return { error: `Forbidden flag: ${a}` }
    } else if (a === '--plan') {
      if (seen.has(a)) return { error: `Duplicate flag: ${a}` }
      seen.add(a)
      planFlag = true
    } else if (a === '--apply') {
      if (seen.has(a)) return { error: `Duplicate flag: ${a}` }
      seen.add(a)
      apply = true
    } else if (a === '--restore-archived') {
      if (seen.has(a)) return { error: `Duplicate flag: ${a}` }
      seen.add(a)
      restoreArchived = true
    } else if (a === '--fresh-six') {
      return {
        error:
          '--fresh-six is not yet supported in refresh-testnet-proofs CLI (approval, journal, budget, and capture integration incomplete)',
      }
    } else if (a === '--extend-to') {
      const r = takeInt(a, i)
      if (r.error) return { error: r.error }
      extendTo = Number(r.value)
      if (!Number.isSafeInteger(extendTo)) return { error: 'extend-to out of safe integer range' }
      i = r.nextIdx
    } else if (a === '--below') {
      const r = takeInt(a, i)
      if (r.error) return { error: r.error }
      below = Number(r.value)
      if (!Number.isSafeInteger(below)) return { error: 'below out of safe integer range' }
      i = r.nextIdx
    } else if (a === '--max-fee-stroops') {
      const r = takeInt(a, i)
      if (r.error) return { error: r.error }
      maxFeeStroops = BigInt(r.value)
      i = r.nextIdx
    } else if (a === '--resume') {
      if (seen.has(a)) return { error: `Duplicate flag: ${a}` }
      seen.add(a)
      const h = argv[++i]
      if (!h || !/^[0-9a-f]{64}$/.test(h)) return { error: '--resume requires a 64-char hex transaction hash' }
      resumeHash = h
    } else {
      return { error: `Unknown option: ${a}` }
    }
  }

  if (planFlag && apply) return { error: '--plan and --apply are mutually exclusive' }
  if (freshSix && (restoreArchived || extendTo !== null || below !== null)) {
    return { error: '--fresh-six is mutually exclusive with TTL extension/restore flags' }
  }
  if (resumeHash && (apply || freshSix || restoreArchived)) {
    return { error: '--resume cannot be combined with --apply, --fresh-six, or --restore-archived' }
  }

  const finalExtendTo = extendTo ?? DEFAULT_EXTEND_TO
  const finalBelow = below ?? DEFAULT_BELOW
  if (!freshSix && !restoreArchived && !(0 < finalBelow && finalBelow < finalExtendTo)) {
    return { error: 'Require 0 < --below < --extend-to' }
  }

  return {
    mode: resumeHash
      ? 'resume'
      : freshSix
        ? 'fresh-six'
        : restoreArchived
          ? 'restore'
          : 'extend',
    apply,
    extendTo: finalExtendTo,
    below: finalBelow,
    maxFeeStroops: maxFeeStroops ?? (freshSix ? FRESH_SIX_MAX_FEE_STROOPS : DEFAULT_MAX_FEE_STROOPS),
    resumeHash,
    error: null,
  }
}

export function keyFingerprint16(ledgerKey) {
  return createHash('sha256').update(ledgerKey.toXDR()).digest('hex').slice(0, 16)
}

export function parseArchivalConfig(entries, configKeyB64) {
  const match = entries?.find((e) => e.key === configKeyB64)
  if (!match) throw new Error('Missing configSettingStateArchival on Testnet RPC')
  const data = xdr.LedgerEntryData.fromXDR(match.xdr, 'base64')
  if (data.type !== 'configSetting' || data.configSetting.type !== 'configSettingStateArchival') {
    throw new Error('Unexpected archival config entry')
  }
  const s = data.configSetting.stateArchivalSettings
  return {
    maxEntryTTL: Number(s.maxEntryTtl),
    minTemporaryTTL: Number(s.minTemporaryTtl),
    minPersistentTTL: Number(s.minPersistentTtl),
  }
}

export function computeAvailableBalanceStroops(horizonAccount) {
  const native = horizonAccount?.balances?.find((b) => b.asset_type === 'native')
  if (!native || typeof native.balance !== 'string') {
    throw new Error('Unable to read native XLM balance for source account')
  }
  const [whole, frac = ''] = native.balance.split('.')
  const totalStroops = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, '0').slice(0, 7))
  const selling = native.selling_liabilities
    ? (() => {
        const [w, f = ''] = String(native.selling_liabilities).split('.')
        return BigInt(w) * 10_000_000n + BigInt(f.padEnd(7, '0').slice(0, 7))
      })()
    : 0n
  const subentryCount = BigInt(horizonAccount.subentry_count ?? 0)
  const sponsoring = BigInt(horizonAccount.num_sponsoring ?? 0)
  const sponsored = BigInt(horizonAccount.num_sponsored ?? 0)
  const reserveSlots = 2n + subentryCount + sponsoring - sponsored
  const minReserveStroops = (reserveSlots > 2n ? reserveSlots : 2n) * 5_000_000n
  const available = totalStroops - selling - minReserveStroops
  return available > 0n ? available : 0n
}

export async function planRefresh(opts, ctx = {}) {
  const d = ctx.deployment ?? defaultDeployment
  const nowFn = ctx.now ?? (() => Date.now())
  const rpcCtx = {
    rpcUrl: ctx.rpcUrl ?? TESTNET_RPC,
    horizonUrl: ctx.horizonUrl ?? TESTNET_HORIZON,
    fetch: ctx.fetch,
    now: nowFn,
    signal: ctx.signal,
  }

  const net = await readRpc('getNetwork', {}, rpcCtx)
  if (net.passphrase !== Networks.TESTNET) throw new Error('NETWORK_MISMATCH: expected Stellar Testnet')
  const protoVer = parseCanonicalInt(net.protocolVersion)
  if (protoVer === null || protoVer !== EXPECTED_PROTOCOL_VERSION) {
    throw new Error(`UNSUPPORTED_PROTOCOL: expected ${EXPECTED_PROTOCOL_VERSION}, got ${net.protocolVersion}`)
  }

  const keysMap = buildKeys(d)
  const configKey = buildArchivalConfigKey()
  const configKeyB64 = configKey.toXDR('base64')
  const encodedKeys = [...Array.from(keysMap.values()).map((k) => k.toXDR('base64')), configKeyB64]

  const [rpcHealth, latestInfo, snapshot] = await Promise.all([
    readRpc('getHealth', {}, rpcCtx),
    readRpc('getLatestLedger', {}, rpcCtx),
    readRpc('getLedgerEntries', { keys: encodedKeys }, rpcCtx),
  ])
  const archival = parseArchivalConfig(snapshot.entries, configKeyB64)

  if (opts.mode === 'extend') {
    if (!(0 < opts.below && opts.below < opts.extendTo && opts.extendTo < archival.maxEntryTTL)) {
      throw new Error(
        `TTL bounds invalid: require 0 < below(${opts.below}) < extendTo(${opts.extendTo}) < maxEntryTTL(${archival.maxEntryTTL})`
      )
    }
  }

  // Freshness & health checks (§6.2)
  const freshnessIssues = []
  if (rpcHealth.status !== 'healthy') freshnessIssues.push('RPC_UNHEALTHY')
  if (
    !(rpcHealth.latestLedger > rpcHealth.oldestLedger && rpcHealth.oldestLedger >= 1) ||
    rpcHealth.latestLedger - rpcHealth.oldestLedger + 1 > rpcHealth.ledgerRetentionWindow
  ) {
    freshnessIssues.push('RPC_WINDOW_INVALID')
  }
  const closeSec = parseCanonicalInt(latestInfo?.closeTime)
  const nowSec = nowFn() / 1000
  if (closeSec === null || closeSec <= 0) {
    freshnessIssues.push('RPC_CLOCK_UNKNOWN')
  } else if (closeSec - nowSec > MAX_FUTURE_SKEW_SECONDS) {
    freshnessIssues.push('RPC_CLOCK_FUTURE')
  } else if (nowSec - closeSec > MAX_STALE_AGE_SECONDS) {
    freshnessIssues.push('RPC_CLOCK_STALE')
  }

  // Simulate policy.state and token.balance to verify WASM, rules, account links, and balance consistency
  const [simState, simBalance] = await Promise.all([
    simulate(rpcCtx, d, d.policy, 'state', ruleArgs(d)).catch(() => null),
    simulate(rpcCtx, d, d.token, 'balance', [address(d.account)]).catch(() => null),
  ])

  const stateLedger = parseCanonicalInt(simState?.latestLedger)
  const balanceLedger = parseCanonicalInt(simBalance?.latestLedger)
  if (opts.mode !== 'restore') {
    if (!simState) freshnessIssues.push('STATE_SIM_MISSING')
    else if (simState.restorePreamble) freshnessIssues.push('STATE_RESTORE_REQUIRED')
    else if (simState.error) freshnessIssues.push('STATE_SIM_ERROR')
    else if (stateLedger === null) freshnessIssues.push('STATE_SIM_LEDGER_INVALID')

    if (!simBalance) freshnessIssues.push('BALANCE_SIM_MISSING')
    else if (simBalance.restorePreamble) freshnessIssues.push('BALANCE_RESTORE_REQUIRED')
    else if (simBalance.error) freshnessIssues.push('BALANCE_SIM_ERROR')
    else if (balanceLedger === null) freshnessIssues.push('BALANCE_SIM_LEDGER_INVALID')
  }

  const observedLedgers = [
    rpcHealth.latestLedger,
    parseCanonicalInt(latestInfo?.sequence),
    snapshot.latestLedger,
    stateLedger,
    balanceLedger,
  ].filter((v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0)
  const ledgerDrift = observedLedgers.length > 0 ? Math.max(...observedLedgers) - Math.min(...observedLedgers) : 0
  if (ledgerDrift > MAX_LEDGER_DRIFT) {
    freshnessIssues.push('LEDGER_DRIFT')
  }

  const targetAt = computeTargetAt(nowFn())
  const depReport = await checkDependencies(d, snapshot, simState, simBalance, {
    latestLedger: snapshot.latestLedger,
    targetAt,
  })
  const lifetimes = depReport.dependencies

  const selected = []
  const archived = []
  const ambiguous = []

  for (const life of lifetimes) {
    const lk = keysMap.get(life.id)
    const item = {
      id: life.id,
      ledgerKey: lk,
      keyHash: keyFingerprint16(lk),
      before: life.liveUntil,
      left: life.left,
      state: life.state,
      estimatedAfter: snapshot.latestLedger + opts.extendTo,
    }
    if (life.state === 'expired') {
      archived.push(item)
    } else if (life.state === 'missing' || life.state === 'invalid') {
      ambiguous.push(item)
    } else if (opts.mode === 'extend' && life.left !== null && life.left < opts.below) {
      selected.push(item)
    }
  }

  if (freshnessIssues.length > 0) {
    return {
      status: 'HOLD',
      mode: opts.mode,
      network: 'testnet',
      ledger: snapshot.latestLedger,
      archival,
      keys: selected,
      archived,
      ambiguous,
      lifetimes,
      balanceStroops: depReport.balanceStroops,
      reason: freshnessIssues[0],
    }
  }

  if (opts.mode === 'restore') {
    const conflictIssue = depReport.issues.find(
      (i) => i === 'CONTRACT_MISMATCH' || i === 'POLICY_MISMATCH' || i === 'ACCOUNT_BINDING_MISMATCH'
    )
    if (conflictIssue) {
      return {
        status: 'HOLD',
        mode: 'restore',
        network: 'testnet',
        ledger: snapshot.latestLedger,
        archival,
        keys: [],
        archived,
        ambiguous,
        lifetimes,
        balanceStroops: depReport.balanceStroops,
        reason: conflictIssue,
      }
    }
    // Only restore proven archived persistent/contractCode keys; never temporary nonces or ambiguous entries!
    const validArchived = archived.filter((item) => {
      const k = item.ledgerKey
      return (
        k.type === 'contractCode' ||
        (k.type === 'contractData' &&
          k.contractData.durability.value === xdr.ContractDataDurability.persistent.value)
      )
    })
    if (ambiguous.length > 0 || validArchived.length === 0) {
      return {
        status: ambiguous.length > 0 ? 'HOLD' : 'NOOP',
        mode: 'restore',
        network: 'testnet',
        ledger: snapshot.latestLedger,
        archival,
        keys: validArchived,
        ambiguous,
        lifetimes,
        balanceStroops: depReport.balanceStroops,
        reason: ambiguous.length > 0 ? 'AMBIGUOUS_MISSING_KEYS' : 'NO_ARCHIVED_KEYS',
      }
    }
    return {
      status: 'READY',
      mode: 'restore',
      network: 'testnet',
      ledger: snapshot.latestLedger,
      archival,
      keys: validArchived,
      ambiguous,
      lifetimes,
      balanceStroops: depReport.balanceStroops,
      reason: null,
    }
  }

  if (archived.length > 0 || ambiguous.length > 0) {
    return {
      status: 'HOLD',
      mode: opts.mode,
      network: 'testnet',
      ledger: snapshot.latestLedger,
      archival,
      keys: selected,
      archived,
      ambiguous,
      lifetimes,
      balanceStroops: depReport.balanceStroops,
      reason: archived.length > 0 ? 'ARCHIVED_KEYS_REQUIRE_RESTORE' : 'AMBIGUOUS_MISSING_KEYS',
    }
  }

  // Full WASM / policy / account binding / balance integrity check before READY or NOOP
  const contractsAllOk = depReport.contracts.every((c) => c.verified === true)
  if (!contractsAllOk || !depReport.accountBindingOk || !depReport.tokenBalanceOk || !depReport.policy.verified || depReport.issues.length > 0) {
    const integrityReason =
      depReport.issues[0] ??
      (!contractsAllOk
        ? 'CONTRACT_VERIFICATION_FAILED'
        : !depReport.accountBindingOk
          ? 'ACCOUNT_BINDING_MISMATCH'
          : depReport.policy.reason ?? 'POLICY_VERIFICATION_FAILED')
    return {
      status: 'HOLD',
      mode: opts.mode,
      network: 'testnet',
      ledger: snapshot.latestLedger,
      archival,
      keys: selected,
      archived: [],
      ambiguous: [],
      lifetimes,
      balanceStroops: depReport.balanceStroops,
      reason: integrityReason,
    }
  }

  if (opts.mode === 'extend' && selected.length === 0) {
    return {
      status: 'NOOP',
      mode: 'extend',
      network: 'testnet',
      ledger: snapshot.latestLedger,
      archival,
      keys: [],
      archived: [],
      ambiguous: [],
      lifetimes,
      balanceStroops: depReport.balanceStroops,
      reason: 'ALL_KEYS_ABOVE_THRESHOLD',
    }
  }

  return {
    status: 'READY',
    mode: opts.mode,
    network: 'testnet',
    ledger: snapshot.latestLedger,
    archival,
    keys: selected,
    archived: [],
    ambiguous: [],
    lifetimes,
    balanceStroops: depReport.balanceStroops,
    reason: null,
  }
}

function sortedXdrSet(keys) {
  return keys.map((k) => k.toXDR('base64')).sort()
}

export function verifyAssembledFootprintTx(preparedTx, expected) {
  if (preparedTx.signatures.length !== 0) throw new Error('Prepared tx must have 0 signatures')
  if (preparedTx.source !== expected.source) throw new Error('Prepared tx source mismatch')
  if (preparedTx.memo.type !== 'none') throw new Error('Prepared tx must not have a memo')
  if (preparedTx.operations.length !== 1) throw new Error('Prepared tx must have exactly 1 operation')

  const [op] = preparedTx.operations
  if (expected.op === 'extendFootprintTtl') {
    if (op.type !== 'extendFootprintTtl' || op.extendTo !== expected.extendTo) {
      throw new Error('Prepared tx operation/extendTo mismatch')
    }
  } else if (expected.op === 'restoreFootprint') {
    if (op.type !== 'restoreFootprint') {
      throw new Error('Prepared tx operation must be restoreFootprint')
    }
  }

  const env = preparedTx.toEnvelope()
  if (env.type !== 'envelopeTypeTx') throw new Error('Prepared tx must be TransactionV1Envelope')
  const ext = env.value.tx.ext
  if (ext.type !== 'sorobanData') throw new Error('Prepared tx missing SorobanTransactionData ext')
  const fp = ext.value.resources.footprint
  const actualRo = sortedXdrSet(fp.readOnly)
  const actualRw = sortedXdrSet(fp.readWrite)
  const expectedRo = sortedXdrSet(expected.readOnly)
  const expectedRw = sortedXdrSet(expected.readWrite)

  if (actualRo.length !== expectedRo.length || actualRo.some((v, i) => v !== expectedRo[i])) {
    throw new Error('Assembled readOnly footprint mismatch (possible key injection or drop)')
  }
  if (actualRw.length !== expectedRw.length || actualRw.some((v, i) => v !== expectedRw[i])) {
    throw new Error('Assembled readWrite footprint mismatch')
  }

  const feeStroops = BigInt(preparedTx.fee)
  if (feeStroops > expected.maxFeeStroops) {
    throw new Error(`Assembled fee ${feeStroops} exceeds --max-fee-stroops ${expected.maxFeeStroops}`)
  }
  if (typeof expected.availableBalanceStroops !== 'bigint' || expected.availableBalanceStroops < 0n) {
    throw new Error('AVAILABLE_BALANCE_UNVERIFIED: Horizon available XLM balance is required before signing')
  }
  if (feeStroops > expected.availableBalanceStroops) {
    throw new Error(`Insufficient available XLM balance (${expected.availableBalanceStroops}) for fee ${feeStroops}`)
  }

  return {
    feeStroops: feeStroops.toString(),
    txHash: hex(preparedTx.hash()),
    expiresAt: preparedTx.timeBounds?.maxTime
      ? new Date(Number(preparedTx.timeBounds.maxTime) * 1000).toISOString()
      : null,
  }
}

export async function prepareExtension(d, selectedItems, extendTo, opts = {}) {
  const server = opts.server ?? new rpc.Server(opts.rpcUrl ?? TESTNET_RPC)
  const maxFeeStroops = opts.maxFeeStroops ?? DEFAULT_MAX_FEE_STROOPS
  const keys = selectedItems.map((item) => item.ledgerKey)
  if (keys.length === 0) throw new Error('No keys selected for extension')

  const sourceAcc = await server.getAccount(d.cfo)
  const sequence = sourceAcc.sequenceNumber()
  const sorobanData = new SorobanDataBuilder().setReadOnly(keys).setReadWrite([]).build()
  const tx = new TransactionBuilder(new Account(d.cfo, sequence), {
    networkPassphrase: Networks.TESTNET,
    fee: BASE_FEE_STROOPS,
  })
    .setSorobanData(sorobanData)
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build()

  // CRITICAL (§6.2): Do NOT pass authMode, and do NOT require sim.result!
  const sim = await server.simulateTransaction(tx)
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new Error(`TTL simulation failed: ${'error' in sim ? sim.error : 'unknown'}`)
  }
  if (rpc.Api.isSimulationRestore(sim)) {
    throw new Error('TTL simulation requires restore; run --restore-archived plan first')
  }

  const prepared = rpc.assembleTransaction(tx, sim).build()
  const checked = verifyAssembledFootprintTx(prepared, {
    source: d.cfo,
    op: 'extendFootprintTtl',
    extendTo,
    readOnly: keys,
    readWrite: [],
    maxFeeStroops,
    availableBalanceStroops: opts.availableBalanceStroops,
  })

  return {
    network: 'testnet',
    source: d.cfo,
    sequence,
    ledger: sim.latestLedger,
    keys: selectedItems.map(({ id, keyHash, before, estimatedAfter }) => ({
      id,
      keyHash,
      before,
      estimatedAfter,
    })),
    op: 'extendFootprintTtl',
    extendTo,
    maxFeeStroops: maxFeeStroops.toString(),
    availableBalanceStroops: opts.availableBalanceStroops.toString(),
    feeStroops: checked.feeStroops,
    txHash: checked.txHash,
    expiresAt: checked.expiresAt,
    paymentStroops: '0',
    preparedTx: prepared,
  }
}

export async function prepareRestore(d, archivedItems, opts = {}) {
  const server = opts.server ?? new rpc.Server(opts.rpcUrl ?? TESTNET_RPC)
  const maxFeeStroops = opts.maxFeeStroops ?? DEFAULT_MAX_FEE_STROOPS
  const keys = archivedItems.map((item) => item.ledgerKey)
  if (keys.length === 0) throw new Error('No archived keys for restore')
  for (const k of keys) {
    if (
      k.type !== 'contractCode' &&
      !(k.type === 'contractData' && k.contractData.durability.value === xdr.ContractDataDurability.persistent.value)
    ) {
      throw new Error('Refusing to restore non-persistent or temporary nonce key')
    }
  }

  const sourceAcc = await server.getAccount(d.cfo)
  const sequence = sourceAcc.sequenceNumber()
  const sorobanData = new SorobanDataBuilder().setReadOnly([]).setReadWrite(keys).build()
  const tx = new TransactionBuilder(new Account(d.cfo, sequence), {
    networkPassphrase: Networks.TESTNET,
    fee: BASE_FEE_STROOPS,
  })
    .setSorobanData(sorobanData)
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build()

  const sim = await server.simulateTransaction(tx)
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new Error(`Restore simulation failed: ${'error' in sim ? sim.error : 'unknown'}`)
  }

  const prepared = rpc.assembleTransaction(tx, sim).build()
  const checked = verifyAssembledFootprintTx(prepared, {
    source: d.cfo,
    op: 'restoreFootprint',
    readOnly: [],
    readWrite: keys,
    maxFeeStroops,
    availableBalanceStroops: opts.availableBalanceStroops,
  })

  return {
    network: 'testnet',
    source: d.cfo,
    sequence,
    ledger: sim.latestLedger,
    keys: archivedItems.map(({ id, keyHash, before }) => ({ id, keyHash, before })),
    op: 'restoreFootprint',
    maxFeeStroops: maxFeeStroops.toString(),
    availableBalanceStroops: opts.availableBalanceStroops.toString(),
    feeStroops: checked.feeStroops,
    txHash: checked.txHash,
    expiresAt: checked.expiresAt,
    paymentStroops: '0',
    preparedTx: prepared,
  }
}

export function expectedConfirmationPhrase(plan) {
  if (plan.op === 'extendFootprintTtl') return `EXTEND TESTNET ${plan.txHash.slice(0, 12)}`
  if (plan.op === 'restoreFootprint') return `RESTORE TESTNET ${plan.txHash.slice(0, 12)}`
  return `FRESH6 TESTNET ${String(plan.planId ?? plan.txHash).slice(0, 12)}`
}

export async function confirmPlan(plan, tty = {}) {
  if (process.env.CI === 'true' || process.env.CI === '1') {
    return { approved: false, reason: 'CI_FORBIDDEN', exitCode: 4 }
  }
  const isTTY = tty.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)
  if (!isTTY) {
    return { approved: false, reason: 'NON_TTY_FORBIDDEN', exitCode: 4 }
  }
  const nowFn = tty.now ?? (() => Date.now())
  const phrase = expectedConfirmationPhrase(plan)
  const promptText = `Type "${phrase}" to approve signing and submitting: `
  const baseTimeoutMs =
    typeof tty.timeoutMs === 'number' && Number.isFinite(tty.timeoutMs) && tty.timeoutMs > 0
      ? tty.timeoutMs
      : DEFAULT_CONFIRM_TIMEOUT_MS
  const planRemainingMs = plan.expiresAt
    ? Math.max(0, Date.parse(plan.expiresAt) - nowFn() - MIN_APPROVAL_REMAINING_SECONDS * 1000)
    : baseTimeoutMs
  if (plan.expiresAt && planRemainingMs <= 0) {
    return { approved: false, reason: 'PLAN_EXPIRED_REAPPROVE', exitCode: 4 }
  }
  const timeoutMs = Math.max(10, Math.min(baseTimeoutMs, planRemainingMs))

  let answer
  if (tty.prompt) {
    let timer
    try {
      const timeoutPromise = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('CONFIRMATION_TIMEOUT'), { code: 'TIMEOUT' })), timeoutMs)
      })
      answer = await Promise.race([Promise.resolve().then(() => tty.prompt(promptText)), timeoutPromise])
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'TIMEOUT') {
        return { approved: false, reason: 'CONFIRMATION_TIMEOUT', exitCode: 4 }
      }
      return { approved: false, reason: 'CONFIRMATION_EOF', exitCode: 4 }
    } finally {
      clearTimeout(timer)
    }
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort(new Error('CONFIRMATION_TIMEOUT'))
    }, timeoutMs)
    const onClose = () => {
      if (!ac.signal.aborted) ac.abort(new Error('CONFIRMATION_EOF'))
    }
    rl.once('close', onClose)
    try {
      answer = await rl.question(promptText, { signal: ac.signal })
    } catch {
      return {
        approved: false,
        reason: timedOut ? 'CONFIRMATION_TIMEOUT' : 'CONFIRMATION_EOF',
        exitCode: 4,
      }
    } finally {
      clearTimeout(timer)
      rl.off('close', onClose)
      rl.close()
    }
  }

  if (answer === null || answer === undefined) {
    return { approved: false, reason: 'CONFIRMATION_EOF', exitCode: 4 }
  }
  // Exact character-for-character match (NO .trim()!)
  if (typeof answer !== 'string' || answer !== phrase) {
    return { approved: false, reason: 'CONFIRMATION_MISMATCH', exitCode: 4 }
  }

  if (plan.expiresAt) {
    const remainingSec = (Date.parse(plan.expiresAt) - nowFn()) / 1000
    if (!Number.isFinite(remainingSec) || remainingSec < MIN_APPROVAL_REMAINING_SECONDS) {
      return { approved: false, reason: 'PLAN_EXPIRED_REAPPROVE', exitCode: 4 }
    }
  }
  return { approved: true, reason: null, exitCode: 0 }
}

export function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true })
  try {
    const fd = openSync(lockPath, 'wx')
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n')
    closeSync(fd)
    return () => {
      try {
        unlinkSync(lockPath)
      } catch {
        // Ignore cleanup errors
      }
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
      throw new Error(`LOCK_EXISTS: another refresh process holds ${lockPath}`)
    }
    throw err
  }
}

function readJournal(journalPath) {
  if (!existsSync(journalPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(journalPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('non-object')
    }
    return parsed
  } catch {
    throw new Error(`CORRUPT_JOURNAL: unable to parse ${journalPath}`)
  }
}

function writeJournal(journalPath, record) {
  mkdirSync(dirname(journalPath), { recursive: true })
  writeFileSync(journalPath, JSON.stringify(record, null, 2) + '\n')
}

export async function commitPrepared(plan, opts = {}) {
  const lockPath = resolve(opts.lockPath ?? '.local/refresh.lock')
  const journalPath = resolve(opts.journalPath ?? '.local/refresh-journal.json')
  const server = opts.server ?? new rpc.Server(opts.rpcUrl ?? TESTNET_RPC)
  const nowFn = opts.now ?? (() => Date.now())
  const sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const rpcCtx = {
    rpcUrl: opts.rpcUrl ?? TESTNET_RPC,
    horizonUrl: opts.horizonUrl ?? TESTNET_HORIZON,
    fetch: opts.fetch,
    now: nowFn,
    signal: opts.signal,
  }

  if (plan.expiresAt && (Date.parse(plan.expiresAt) - nowFn()) / 1000 < MIN_APPROVAL_REMAINING_SECONDS) {
    throw new Error('PLAN_EXPIRED_REAPPROVE')
  }

  const release = acquireLock(lockPath)
  try {
    // 1. Inspect existing journal INSIDE the lock; block ANY new submit/overwrite while a prior tx is pending!
    const existing = readJournal(journalPath)
    if (existing && PENDING_JOURNAL_STATUSES.has(existing.status)) {
      throw new Error(
        `PENDING_JOURNAL_EXISTS: existing ${existing.status} transaction ${existing.txHash ?? 'unknown'}; run --resume <hash> to reconcile`
      )
    }

    // 2. Re-verify network, sequence, keys, fee, balance, and expiry AFTER approval & BEFORE signing!
    if (plan.network !== 'testnet') {
      throw new Error('NETWORK_CHANGED_REAPPROVE')
    }
    if (typeof server.getNetwork === 'function') {
      const net = await server.getNetwork()
      const protoVer = parseCanonicalInt(net?.protocolVersion)
      if (net?.passphrase !== Networks.TESTNET || protoVer !== EXPECTED_PROTOCOL_VERSION) {
        throw new Error('NETWORK_CHANGED_REAPPROVE')
      }
    } else if (opts.fetch || !opts.server) {
      const net = await readRpc('getNetwork', {}, rpcCtx)
      const protoVer = parseCanonicalInt(net?.protocolVersion)
      if (net?.passphrase !== Networks.TESTNET || protoVer !== EXPECTED_PROTOCOL_VERSION) {
        throw new Error('NETWORK_CHANGED_REAPPROVE')
      }
    }

    // Verify preparedTx integrity, key fingerprints, hash, max fee, and available balance
    const env = plan.preparedTx.toEnvelope()
    if (env.type !== 'envelopeTypeTx' || env.value.tx.ext.type !== 'sorobanData') {
      throw new Error('KEYS_CHANGED_REAPPROVE')
    }
    const approvedFp = env.value.tx.ext.value.resources.footprint
    const expectedFpKeys = plan.op === 'restoreFootprint' ? approvedFp.readWrite : approvedFp.readOnly
    const actualKeyHashes = expectedFpKeys.map((k) => keyFingerprint16(k)).sort()
    const planKeyHashes = (plan.keys ?? []).map((k) => k.keyHash).sort()
    if (
      actualKeyHashes.length !== planKeyHashes.length ||
      actualKeyHashes.some((v, idx) => v !== planKeyHashes[idx])
    ) {
      throw new Error('KEYS_CHANGED_REAPPROVE')
    }

    const availableBalanceStroops =
      typeof opts.availableBalanceStroops === 'bigint'
        ? opts.availableBalanceStroops
        : typeof plan.availableBalanceStroops === 'string' && /^\d+$/.test(plan.availableBalanceStroops)
          ? BigInt(plan.availableBalanceStroops)
          : undefined
    const recheck = verifyAssembledFootprintTx(plan.preparedTx, {
      source: plan.source,
      op: plan.op,
      extendTo: plan.extendTo,
      readOnly: plan.op === 'restoreFootprint' ? [] : approvedFp.readOnly,
      readWrite: plan.op === 'restoreFootprint' ? approvedFp.readWrite : [],
      maxFeeStroops: BigInt(plan.maxFeeStroops),
      availableBalanceStroops,
    })
    if (recheck.txHash !== plan.txHash || recheck.feeStroops !== plan.feeStroops) {
      throw new Error('FEE_OR_HASH_CHANGED_REAPPROVE')
    }

    // Check live sequence before signing so stale sequence never signs/submits
    if (opts.checkLiveAccount !== false) {
      const liveAcc = await server.getAccount(plan.source)
      if (liveAcc.sequenceNumber() !== plan.sequence) {
        throw new Error('STALE_SEQUENCE_REAPPROVE')
      }
    }

    // Re-simulate unsigned preparedTx to confirm fee & footprint keys have not drifted post-approval
    if (typeof server.simulateTransaction === 'function') {
      const liveSim = await server.simulateTransaction(plan.preparedTx)
      if (!rpc.Api.isSimulationSuccess(liveSim)) {
        throw new Error('SIMULATION_CHANGED_REAPPROVE')
      }
      if (plan.op === 'extendFootprintTtl' && rpc.Api.isSimulationRestore(liveSim)) {
        throw new Error('RESTORE_REQUIRED_REAPPROVE')
      }
      const reassembled = rpc.assembleTransaction(plan.preparedTx, liveSim).build()
      const reEnv = reassembled.toEnvelope()
      const reFp = reEnv.value.tx.ext.value.resources.footprint
      const oldRo = sortedXdrSet(approvedFp.readOnly)
      const oldRw = sortedXdrSet(approvedFp.readWrite)
      const newRo = sortedXdrSet(reFp.readOnly)
      const newRw = sortedXdrSet(reFp.readWrite)
      if (
        oldRo.length !== newRo.length ||
        oldRo.some((v, idx) => v !== newRo[idx]) ||
        oldRw.length !== newRw.length ||
        oldRw.some((v, idx) => v !== newRw[idx])
      ) {
        throw new Error('KEYS_CHANGED_REAPPROVE')
      }
      if (BigInt(reassembled.fee) !== BigInt(plan.feeStroops)) {
        throw new Error('FEE_CHANGED_REAPPROVE')
      }
    }

    if (plan.expiresAt && (Date.parse(plan.expiresAt) - nowFn()) / 1000 < MIN_APPROVAL_REMAINING_SECONDS) {
      throw new Error('PLAN_EXPIRED_REAPPROVE')
    }

    // 3. Load signer strictly AFTER approval, lock acquisition, and post-approval re-checks
    const signer = opts.loadSigner
      ? await opts.loadSigner()
      : (() => {
          const keysFile = resolve(opts.keysPath ?? 'scripts/.keys/testnet.json')
          const parsed = JSON.parse(readFileSync(keysFile, 'utf8'))
          return Keypair.fromSecret(parsed.cfo)
        })()

    if (signer.publicKey() !== plan.source) {
      throw new Error('CFO_KEY_IDENTITY_MISMATCH')
    }

    // 4. Record pre-submission journal entry BEFORE signing/sending!
    const preRecord = {
      txHash: plan.txHash,
      op: plan.op,
      network: plan.network,
      source: plan.source,
      sequence: plan.sequence,
      feeStroops: plan.feeStroops,
      maxFeeStroops: plan.maxFeeStroops,
      availableBalanceStroops: availableBalanceStroops.toString(),
      balanceStroops: plan.balanceStroops ?? null,
      keys: plan.keys,
      lifetimes: plan.lifetimes ?? null,
      extendTo: plan.extendTo ?? null,
      status: 'SUBMITTING',
      createdAt: new Date(nowFn()).toISOString(),
    }
    writeJournal(journalPath, preRecord)

    plan.preparedTx.sign(signer)
    let sent
    try {
      sent = await server.sendTransaction(plan.preparedTx)
    } catch (err) {
      writeJournal(journalPath, {
        ...preRecord,
        status: 'PENDING_RECONCILIATION',
        reason: err instanceof Error ? err.message : 'SEND_ERROR',
      })
      return {
        status: 'PENDING_RECONCILIATION',
        txHash: plan.txHash,
        reason: err instanceof Error ? err.message : 'SEND_ERROR',
      }
    }

    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
      writeJournal(journalPath, { ...preRecord, status: 'REJECTED', rpcStatus: sent.status })
      return { status: 'REJECTED', txHash: plan.txHash, rpcStatus: sent.status }
    }
    if (typeof sent.hash !== 'string' || !/^[0-9a-f]{64}$/.test(sent.hash)) {
      writeJournal(journalPath, {
        ...preRecord,
        status: 'PENDING_RECONCILIATION',
        rpcStatus: sent.status,
        reason: 'SUBMITTED_HASH_MISSING',
      })
      throw new Error('SUBMITTED_HASH_MISSING')
    }
    if (sent.hash !== plan.txHash) {
      writeJournal(journalPath, { ...preRecord, status: 'HASH_MISMATCH', returnedHash: sent.hash })
      throw new Error('SUBMITTED_HASH_MISMATCH')
    }

    writeJournal(journalPath, { ...preRecord, status: 'PENDING', rpcStatus: sent.status })
    return await pollTransactionHash(plan.txHash, { server, journalPath, baseRecord: preRecord, nowFn, sleepFn })
  } finally {
    release()
  }
}

export async function pollTransactionHash(txHash, { server, journalPath, baseRecord, nowFn, sleepFn }) {
  const deadline = nowFn() + MAX_POLL_SECONDS * 1000
  while (nowFn() <= deadline) {
    let tx
    try {
      tx = await server.getTransaction(txHash)
    } catch {
      // Transient lookup error -> keep polling within deadline, never re-sign!
      await sleepFn(2_000)
      continue
    }
    if (tx.status === 'SUCCESS' || tx.status === 'FAILED') {
      const includedLedger = parseCanonicalInt(tx.ledger)
      const stage = tx.status === 'SUCCESS' ? 'INCLUDED_UNVERIFIED' : 'FAILED'
      const settled = {
        ...baseRecord,
        txHash,
        status: stage,
        ledger: includedLedger,
        settledAt: new Date(nowFn()).toISOString(),
      }
      if (journalPath) writeJournal(journalPath, settled)
      // Never return raw tx (contains signed envelopeXdr) or emit SUCCESS prior to post-verification (§6.2).
      return { status: stage, verified: false, txHash, ledger: includedLedger }
    }
    if (nowFn() >= deadline) break
    await sleepFn(2_000)
  }
  if (journalPath) {
    writeJournal(journalPath, { ...baseRecord, txHash, status: 'PENDING_RECONCILIATION' })
  }
  return { status: 'PENDING_RECONCILIATION', txHash, ledger: null }
}

export async function verifyExtension(txHash, beforePlan, opts = {}) {
  const d = opts.deployment ?? defaultDeployment
  const nowFn = opts.now ?? (() => Date.now())
  const rpcCtx = {
    rpcUrl: opts.rpcUrl ?? TESTNET_RPC,
    horizonUrl: opts.horizonUrl ?? TESTNET_HORIZON,
    fetch: opts.fetch,
    now: nowFn,
    signal: opts.signal,
  }
  const tx = await readRpc('getTransaction', { hash: txHash }, rpcCtx)
  const inclusionLedger = parseCanonicalInt(tx.ledger)
  if (tx.status !== 'SUCCESS' || tx.txHash !== txHash || inclusionLedger === null || inclusionLedger <= 0) {
    return { verified: false, reason: `TX_NOT_SUCCESS:${tx.status}` }
  }
  if (tx.feeBump !== false) {
    return { verified: false, reason: 'TX_FEE_BUMP_OR_MISSING_FLAG' }
  }
  if (typeof tx.envelopeXdr !== 'string' || typeof tx.resultXdr !== 'string') {
    return { verified: false, reason: 'TX_XDR_MISSING' }
  }

  // Decode & verify single extendFootprintTtl op, source, footprint keys, memo, and fee!
  let feeCharged
  try {
    const env = xdr.TransactionEnvelope.fromXDR(tx.envelopeXdr, 'base64')
    if (env.type !== 'envelopeTypeTx') {
      return { verified: false, reason: 'TX_ENVELOPE_NOT_V1' }
    }
    const decodedTx = new Transaction(tx.envelopeXdr, Networks.TESTNET)
    if (hex(decodedTx.hash()) !== txHash) {
      return { verified: false, reason: 'TX_HASH_MISMATCH' }
    }
    const expectedSource = beforePlan.source ?? d.cfo
    if (decodedTx.source !== expectedSource) {
      return { verified: false, reason: 'TX_SOURCE_MISMATCH' }
    }
    if (decodedTx.memo.type !== 'none') {
      return { verified: false, reason: 'TX_MEMO_FORBIDDEN' }
    }
    if (decodedTx.operations.length !== 1) {
      return { verified: false, reason: 'TX_OP_COUNT_INVALID' }
    }
    const [op] = decodedTx.operations
    if (op.source !== undefined || op.type !== 'extendFootprintTtl' || op.extendTo !== beforePlan.extendTo) {
      return { verified: false, reason: 'TX_OP_NOT_EXPECTED_EXTEND' }
    }
    const ext = env.value.tx.ext
    if (ext.type !== 'sorobanData') {
      return { verified: false, reason: 'TX_SOROBAN_DATA_MISSING' }
    }
    const fp = ext.value.resources.footprint
    if (fp.readWrite.length !== 0) {
      return { verified: false, reason: 'TX_FOOTPRINT_RW_NONEMPTY' }
    }
    const expectedKeyHashes = (beforePlan.keys ?? []).map((k) =>
      k.keyHash ?? keyFingerprint16(buildKeys(d).get(k.id))
    ).sort()
    const actualKeyHashes = fp.readOnly.map((k) => keyFingerprint16(k)).sort()
    if (
      expectedKeyHashes.length !== actualKeyHashes.length ||
      expectedKeyHashes.some((v, idx) => v !== actualKeyHashes[idx])
    ) {
      return { verified: false, reason: 'TX_FOOTPRINT_RO_MISMATCH' }
    }

    const txResult = xdr.TransactionResult.fromXDR(tx.resultXdr, 'base64')
    if (txResult.result.type !== 'txSuccess') {
      return { verified: false, reason: 'TX_RESULT_NOT_SUCCESS' }
    }
    const opResults = Array.isArray(txResult.result.value) ? txResult.result.value : []
    if (opResults.length !== 1) {
      return { verified: false, reason: 'TX_RESULT_OP_COUNT_INVALID' }
    }
    const opRes = opResults[0]
    if (
      opRes?.type !== 'opInner' ||
      opRes.value.type !== 'extendFootprintTtl' ||
      opRes.value.value.type !== 'extendFootprintTtlSuccess'
    ) {
      return { verified: false, reason: 'TX_OP_RESULT_NOT_EXTEND_SUCCESS' }
    }
    feeCharged = BigInt(txResult.feeCharged.toString())
    if (beforePlan.maxFeeStroops && feeCharged > BigInt(beforePlan.maxFeeStroops)) {
      return { verified: false, reason: 'TX_FEE_EXCEEDED_MAX' }
    }
    if (beforePlan.feeStroops && feeCharged > BigInt(beforePlan.feeStroops)) {
      return { verified: false, reason: 'TX_FEE_EXCEEDED_PREPARED' }
    }
  } catch (err) {
    return { verified: false, reason: `TX_DECODE_FAILED:${err instanceof Error ? err.message : 'unknown'}` }
  }

  // Re-query all 12 keys + live policy.state + live token.balance at or after inclusionLedger!
  const keysMap = buildKeys(d)
  const encodedKeys = Array.from(keysMap.values()).map((k) => k.toXDR('base64'))
  const [snap, simState, simBalance] = await Promise.all([
    readRpc('getLedgerEntries', { keys: encodedKeys }, rpcCtx),
    simulate(rpcCtx, d, d.policy, 'state', ruleArgs(d)).catch(() => null),
    simulate(rpcCtx, d, d.token, 'balance', [address(d.account)]).catch(() => null),
  ])
  const snapLedger = parseCanonicalInt(snap?.latestLedger)
  if (!snap || snapLedger === null || snapLedger < inclusionLedger) {
    return { verified: false, reason: 'SNAPSHOT_BEFORE_INCLUSION' }
  }
  if (!simState) {
    return { verified: false, reason: 'STATE_SIM_MISSING_AFTER' }
  }
  if (simState.restorePreamble) {
    return { verified: false, reason: 'STATE_RESTORE_REQUIRED_AFTER' }
  }
  if (simState.error) {
    return { verified: false, reason: 'STATE_SIM_ERROR_AFTER' }
  }
  const simStateLedger = parseCanonicalInt(simState.latestLedger)
  if (simStateLedger === null || simStateLedger < inclusionLedger) {
    return { verified: false, reason: 'STATE_SIM_BEFORE_INCLUSION' }
  }
  if (!simBalance) {
    return { verified: false, reason: 'BALANCE_SIM_MISSING_AFTER' }
  }
  if (simBalance.restorePreamble) {
    return { verified: false, reason: 'BALANCE_RESTORE_REQUIRED_AFTER' }
  }
  if (simBalance.error) {
    return { verified: false, reason: 'BALANCE_SIM_ERROR_AFTER' }
  }
  const simBalanceLedger = parseCanonicalInt(simBalance.latestLedger)
  if (simBalanceLedger === null || simBalanceLedger < inclusionLedger) {
    return { verified: false, reason: 'BALANCE_SIM_BEFORE_INCLUSION' }
  }
  const postLedgers = [snapLedger, simStateLedger, simBalanceLedger]
  if (Math.max(...postLedgers) - Math.min(...postLedgers) > MAX_LEDGER_DRIFT) {
    return { verified: false, reason: 'LEDGER_DRIFT_AFTER' }
  }

  const targetAt = computeTargetAt(nowFn())
  const depReport = await checkDependencies(d, snap, simState, simBalance, {
    latestLedger: snap.latestLedger,
    targetAt,
  })
  const afterLifetimes = new Map(depReport.dependencies.map((l) => [l.id, l]))

  const targetIds = new Set(beforePlan.keys.map((k) => k.id))
  const requiredMinLiveUntil = inclusionLedger + beforePlan.extendTo
  for (const id of DEPENDENCY_KEYS) {
    const after = afterLifetimes.get(id)
    if (!after || after.liveUntil === null) {
      return { verified: false, reason: `KEY_MISSING_AFTER:${id}` }
    }
    if (targetIds.has(id)) {
      if (after.liveUntil < requiredMinLiveUntil) {
        return { verified: false, reason: `KEY_NOT_EXTENDED:${id}` }
      }
    } else {
      const beforeLife = beforePlan.lifetimes?.find((l) => l.id === id)
      if (
        beforeLife?.liveUntil !== null &&
        beforeLife?.liveUntil !== undefined &&
        after.liveUntil < beforeLife.liveUntil
      ) {
        return { verified: false, reason: `OTHER_KEY_DECREASED:${id}` }
      }
    }
  }

  // Re-verify WASM bytecode digests, native SAC, account bindings, policy state, and vault balance!
  if (!depReport.contracts.every((c) => c.verified === true)) {
    const failed = depReport.contracts.find((c) => !c.verified)
    return { verified: false, reason: `CONTRACT_UNVERIFIED_AFTER:${failed?.key ?? 'unknown'}` }
  }
  if (!depReport.accountBindingOk) {
    return { verified: false, reason: 'ACCOUNT_BINDING_UNVERIFIED_AFTER' }
  }
  if (!depReport.policy.verified) {
    return { verified: false, reason: `POLICY_UNVERIFIED_AFTER:${depReport.policy.reason ?? 'unknown'}` }
  }
  if (!depReport.tokenBalanceOk || depReport.balanceStroops === null) {
    return { verified: false, reason: 'BALANCE_UNVERIFIED_AFTER' }
  }
  if (depReport.issues.length > 0) {
    return { verified: false, reason: `INTEGRITY_ISSUE_AFTER:${depReport.issues[0]}` }
  }
  if (beforePlan.balanceStroops && depReport.balanceStroops !== beforePlan.balanceStroops) {
    return { verified: false, reason: 'TREASURY_BALANCE_CHANGED_AFTER' }
  }

  return {
    verified: true,
    reason: null,
    inclusionLedger,
    latestLedger: snap.latestLedger,
    feeCharged: feeCharged.toString(),
    balanceStroops: depReport.balanceStroops,
    afterLifetimes,
  }
}

export function publicVerificationSummary(verification) {
  return {
    verified: Boolean(verification?.verified),
    reason: verification?.reason ?? null,
    inclusionLedger: verification?.inclusionLedger ?? null,
    latestLedger: verification?.latestLedger ?? null,
    feeCharged: verification?.feeCharged ?? null,
    balanceStroops: verification?.balanceStroops ?? null,
    extendedKeys: verification?.afterLifetimes instanceof Map ? verification.afterLifetimes.size : 0,
  }
}

async function verifyRestoreTx(txHash, expectedSource, opts = {}) {
  const nowFn = opts.now ?? (() => Date.now())
  const rpcCtx = {
    rpcUrl: opts.rpcUrl ?? TESTNET_RPC,
    fetch: opts.fetch,
    now: nowFn,
    signal: opts.signal,
  }
  const tx = await readRpc('getTransaction', { hash: txHash }, rpcCtx)
  const ok =
    tx.status === 'SUCCESS' &&
    tx.txHash === txHash &&
    tx.feeBump === false &&
    typeof tx.envelopeXdr === 'string' &&
    (() => {
      const decoded = new Transaction(tx.envelopeXdr, Networks.TESTNET)
      return (
        hex(decoded.hash()) === txHash &&
        decoded.source === expectedSource &&
        decoded.operations.length === 1 &&
        decoded.operations[0].type === 'restoreFootprint'
      )
    })()
  return {
    verified: ok,
    reason: ok ? null : 'RESTORE_VERIFY_FAILED',
    ledger: parseCanonicalInt(tx.ledger),
  }
}

export async function resumePending(resumeHash, opts = {}) {
  const lockPath = resolve(opts.lockPath ?? '.local/refresh.lock')
  const journalPath = resolve(opts.journalPath ?? '.local/refresh-journal.json')
  const server = opts.server ?? new rpc.Server(opts.rpcUrl ?? TESTNET_RPC)
  const nowFn = opts.now ?? (() => Date.now())
  const sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))

  const release = acquireLock(lockPath)
  try {
    const existing = readJournal(journalPath)
    if (!existing) {
      throw new Error(`NO_PENDING_JOURNAL: no journal found at ${journalPath}`)
    }
    if (existing.txHash !== resumeHash) {
      throw new Error(`JOURNAL_HASH_MISMATCH: journal holds ${existing.txHash}, requested ${resumeHash}`)
    }
    if (!RESUME_ALLOWED_STATUSES.has(existing.status)) {
      throw new Error(`JOURNAL_NOT_PENDING: journal status is ${existing.status}`)
    }

    let polled
    if (existing.status === 'SUCCESS_UNVERIFIED' || existing.status === 'INCLUDED_UNVERIFIED') {
      polled = { status: 'INCLUDED_UNVERIFIED', verified: false, txHash: resumeHash, ledger: existing.ledger ?? null }
    } else {
      polled = await pollTransactionHash(resumeHash, {
        server,
        journalPath,
        baseRecord: existing,
        nowFn,
        sleepFn,
      })
    }

    if (polled.status !== 'INCLUDED_UNVERIFIED') {
      return { status: polled.status, verified: false, txHash: resumeHash, ledger: polled.ledger ?? null }
    }

    if (existing.op === 'extendFootprintTtl') {
      const verification = await verifyExtension(resumeHash, existing, opts)
      const summary = publicVerificationSummary(verification)
      if (!verification.verified) {
        writeJournal(journalPath, {
          ...existing,
          status: 'VERIFICATION_FAILED',
          verifyReason: verification.reason,
          checkedAt: new Date(nowFn()).toISOString(),
        })
        return {
          status: 'VERIFICATION_FAILED',
          verified: false,
          txHash: resumeHash,
          ledger: polled.ledger ?? null,
          reason: verification.reason,
          verification: summary,
        }
      }
      writeJournal(journalPath, {
        ...existing,
        status: 'VERIFIED',
        verified: true,
        inclusionLedger: verification.inclusionLedger,
        feeCharged: verification.feeCharged,
        verifiedAt: new Date(nowFn()).toISOString(),
      })
      return {
        status: 'SUCCESS',
        verified: true,
        txHash: resumeHash,
        ledger: verification.inclusionLedger,
        verification: summary,
      }
    }

    const restoreCheck = await verifyRestoreTx(resumeHash, existing.source, opts)
    if (!restoreCheck.verified) {
      writeJournal(journalPath, { ...existing, status: 'VERIFICATION_FAILED', verifyReason: restoreCheck.reason })
      return { status: 'VERIFICATION_FAILED', verified: false, txHash: resumeHash, ledger: restoreCheck.ledger, reason: restoreCheck.reason }
    }
    writeJournal(journalPath, { ...existing, status: 'VERIFIED', verified: true, verifiedAt: new Date(nowFn()).toISOString() })
    return { status: 'SUCCESS', verified: true, txHash: resumeHash, ledger: restoreCheck.ledger }
  } finally {
    release()
  }
}

async function runCli() {
  const parsed = parseRefreshArgs(process.argv.slice(2))
  if (parsed.error) {
    console.error(`Usage error: ${parsed.error}`)
    process.exit(64)
  }

  if (parsed.mode === 'resume') {
    const res = await resumePending(parsed.resumeHash)
    console.log(JSON.stringify(res, null, 2))
    process.exit(res.status === 'SUCCESS' && res.verified === true ? 0 : 1)
  }

  if (parsed.mode !== 'extend' && parsed.mode !== 'restore') {
    console.error(`Unsupported refresh mode: ${parsed.mode}`)
    process.exit(64)
  }

  const plan = await planRefresh(parsed)
  if (plan.status === 'NOOP') {
    console.log(JSON.stringify({ status: 'NOOP', reason: plan.reason, ledger: plan.ledger }, null, 2))
    return
  }
  if (plan.status === 'HOLD') {
    console.error(
      JSON.stringify(
        { status: 'HOLD', reason: plan.reason, archived: plan.archived?.length, ambiguous: plan.ambiguous?.length },
        null,
        2
      )
    )
    process.exit(2)
  }

  // Fail closed if Horizon balance lookup fails (never pass undefined!)
  const hAcc = await readHorizon(`/accounts/${defaultDeployment.cfo}`)
  const availableBalanceStroops = computeAvailableBalanceStroops(hAcc)
  const prepared =
    parsed.mode === 'extend'
      ? await prepareExtension(defaultDeployment, plan.keys, parsed.extendTo, {
          maxFeeStroops: parsed.maxFeeStroops,
          availableBalanceStroops,
        })
      : await prepareRestore(defaultDeployment, plan.keys, {
          maxFeeStroops: parsed.maxFeeStroops,
          availableBalanceStroops,
        })

  const fullPlan = { ...prepared, lifetimes: plan.lifetimes, balanceStroops: plan.balanceStroops }
  const { preparedTx: _omit, lifetimes: _l, ...printable } = fullPlan
  console.log(JSON.stringify({ status: parsed.apply ? 'AWAITING_APPROVAL' : 'PLAN', ...printable }, null, 2))
  if (!parsed.apply) return

  const approval = await confirmPlan(fullPlan)
  if (!approval.approved) {
    console.error(`Aborted without signing: ${approval.reason}`)
    process.exit(approval.exitCode)
  }
  const outcome = await commitPrepared(fullPlan)
  // Never print raw tx/signed envelope or SUCCESS before post-verification passes (§6.2).
  if (outcome.status !== 'INCLUDED_UNVERIFIED') {
    console.log(
      JSON.stringify(
        { status: outcome.status, verified: false, txHash: outcome.txHash, ledger: outcome.ledger ?? null },
        null,
        2
      )
    )
    process.exit(1)
  }
  const journalPath = resolve('.local/refresh-journal.json')
  if (parsed.mode === 'extend') {
    const verified = await verifyExtension(outcome.txHash, fullPlan)
    const summary = publicVerificationSummary(verified)
    const existing = readJournal(journalPath)
    if (existing && existing.txHash === outcome.txHash) {
      writeJournal(journalPath, {
        ...existing,
        status: verified.verified ? 'VERIFIED' : 'VERIFICATION_FAILED',
        verified: verified.verified,
        verifyReason: verified.reason,
      })
    }
    console.log(
      JSON.stringify(
        {
          status: verified.verified ? 'SUCCESS' : 'VERIFICATION_FAILED',
          txHash: outcome.txHash,
          ledger: verified.inclusionLedger ?? outcome.ledger ?? null,
          ...summary,
        },
        null,
        2
      )
    )
    if (!verified.verified) process.exit(1)
  } else {
    const restoreCheck = await verifyRestoreTx(outcome.txHash, fullPlan.source)
    const existing = readJournal(journalPath)
    if (existing && existing.txHash === outcome.txHash) {
      writeJournal(journalPath, {
        ...existing,
        status: restoreCheck.verified ? 'VERIFIED' : 'VERIFICATION_FAILED',
        verified: restoreCheck.verified,
        verifyReason: restoreCheck.reason,
      })
    }
    console.log(
      JSON.stringify(
        {
          status: restoreCheck.verified ? 'SUCCESS' : 'VERIFICATION_FAILED',
          verified: restoreCheck.verified,
          txHash: outcome.txHash,
          ledger: restoreCheck.ledger ?? outcome.ledger ?? null,
          reason: restoreCheck.reason,
        },
        null,
        2
      )
    )
    if (!restoreCheck.verified) process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli()
}
