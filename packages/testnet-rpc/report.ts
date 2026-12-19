// Pure report types, classification, receipt builder, and fail-closed parser.
// Zero Node or Stellar SDK dependencies so Node, Edge Worker, and Browser share the exact same logic.

export const PROOF_KEYS = ['allowed', 'rogue', 'over', 'freeze', 'postFreeze', 'unfreeze'] as const
export type Key = (typeof PROOF_KEYS)[number]

export const CONTRACT_KEYS = ['account', 'policy', 'verifier', 'token'] as const
export type ContractKey = (typeof CONTRACT_KEYS)[number]

export const DEPENDENCY_KEYS = [
  'policy.code',
  'policy.instance',
  'account.instance',
  'policy.state',
  'token.balance',
  'account.rule',
  'account.policy',
  'account.signer',
  'account.code',
  'verifier.instance',
  'verifier.code',
  'token.instance',
] as const
export type DependencyKey = (typeof DEPENDENCY_KEYS)[number]

export const EXPECTED_CODES: Record<Key, number | null> = {
  allowed: null,
  rogue: 4102,
  over: 4103,
  freeze: null,
  postFreeze: 4101,
  unfreeze: null,
}

export const TARGET_CONSERVATIVE_ISO = '2027-01-12T20:00:00.000Z'
// Verifier WASM hash observed on Testnet at ledger 6283264.
export const VERIFIER_WASM_HASH = '60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477'

export type Origin = 'rpc' | 'horizon' | 'saved' | 'none'
export type Level = 'LIVE' | 'AT_RISK' | 'ARCHIVE' | 'OFFLINE' | 'INCOMPLETE' | 'CONFLICT'
export type Evidence = 'live' | 'anchored' | 'captured' | 'missing' | 'conflict' | 'na'
export type LifetimeState = 'ok' | 'soon' | 'last' | 'expired' | 'missing' | 'invalid'

export interface Check {
  verified: boolean
  reason: string | null
}

export interface WindowInfo {
  latest: number
  oldest: number
  latestSec: number
  oldestSec: number
  retention: number
  secondsPerLedger: number | null
  firstProof: number
  margin: number
  edgeAt: string | null
}

export interface HorizonWindow {
  oldest: number
  latest: number
  closedAt: string
}

export interface Lifetime {
  id: string
  liveUntil: number | null
  left: number | null
  edgeAt: string | null
  state: LifetimeState
}

export interface PublicAuthEntry {
  type: string
  nonce: string
  signatureExpirationLedger: number
  externalId: string
}

export interface PublicInvocation {
  contract: string
  fn: string
  account: string
  ruleId?: number
  recipient?: string
  amount?: string
  authEntry?: PublicAuthEntry
}

export interface ContractCheck extends Check {
  key: ContractKey
  address: string
  expectedHash: string | null
  hash: string | null
  codeHash: string | null
  byteLength?: number | null
  executable: string | null
  liveUntil?: number | null
  codeLiveUntil?: number | null
}

export interface PolicyStateSummary {
  cfo: string
  token: string
  merchants: string[]
  periodLedgers: number
  maxPerTx: string
  rollingLimit: string
  frozen: boolean
  storedSpent: string
  spent: string
  remaining: string
  balanceStroops: string | null
}

export interface PolicyCheck extends Check {
  account: string
  address: string
  ruleId: number
  liveUntil?: number | null
  ledger?: number | null
  state: PolicyStateSummary | null
}

export interface TxRow extends Check {
  key: Key
  hash: string
  expectedLedger: number
  ledger: number | null
  expectedStatus: 'SUCCESS' | 'FAILED'
  status: 'SUCCESS' | 'FAILED' | 'UNAVAILABLE'
  expectedCode: number | null
  code: number | null
  observedHash: string | null
  envelopeHash: string | null
  headerHash: string | null
  rootHash: string | null
  provider: Origin
  cause: string | null
  result: Evidence
  trace: Evidence
  event: Evidence
  cfoSignature: boolean | null
  agentSignature: boolean | null
  invocation: PublicInvocation | null
  feeStroops: string | null
  txResultIndex: number | null
}

export interface ReportHealth {
  rpc: WindowInfo | null
  horizon: HorizonWindow | null
  networkOK: boolean
  stateOK: boolean
  oldestProofMargin: number | null
  shortestKey: string | null
  minLeft: number | null
  targetAt: string
  coversTarget: boolean | null
  freshness: 'fresh' | 'stale' | 'unknown'
  issues: string[]
}

export const HORIZON_PROOF = 'Live Contract State + Horizon (6 ledger results, 3 saved failure reasons)'

export interface Report extends Check {
  proofSource?: string
  schema: 'orbitcap.proofs/v2'
  network: 'testnet'
  buildCommit: string | null
  manifestId: string
  witnessSha256: string
  checkedAt: string
  validUntil: string | null
  ledger: number | null
  level: Level
  contracts: ContractCheck[]
  policy: PolicyCheck
  dependencies: Lifetime[]
  transactions: TxRow[]
  sameRoot: boolean | null
  health: ReportHealth
}

export interface JudgeReceipt {
  proofSource?: string
  schema: 'orbitcap.judge/v1'
  network: 'testnet'
  manifestId: string
  buildCommit: string | null
  level: Level
  verified: boolean
  reason: string | null
  checkedAt: string
  validUntil: string | null
  ledger: number | null
  activeKeys: number
  ledgerResults: number
  liveReasons: number
  savedReasons: number
  validAgentSignatures: number
  committedEvents: number
  sameRoot: boolean | null
  shortestKey: string | null
  ttlLedgers: number | null
  rpcMarginLedgers: number | null
  witnessSha256: string
  details: '/api/verify-proofs' | '/api/verify-proofs?source=horizon'
}

export interface ExpectedPolicyPins {
  cfo?: string
  token?: string
  merchant?: string
  ruleId?: number
  periodLedgers?: number
  maxPerTx?: string
  rollingLimit?: string
  frozen?: boolean
}

export interface ExpectedPins {
  manifestId?: string
  witnessSha256?: string
  account?: string
  policy?: string
  verifier?: string
  token?: string
  accountHash?: string
  policyHash?: string
  verifierHash?: string
  policyBaseline?: ExpectedPolicyPins
  headers?: ReadonlyArray<{ key: Key; hash: string; ledger: number; headerHash: string }>
}

const isStellarAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^[GC][A-Z2-7]{55}$/.test(value)

const isCanonicalUintStr = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)

const SOON_THRESHOLD_SEC = 72 * 3600
const MAX_FUTURE_SKEW_SEC = 15
const MAX_STALE_AGE_SEC = 90
const MAX_SECONDS_PER_LEDGER = 30

export const isHex64 = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

export const isSha40 = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)

export const isContractId = (value: unknown): value is string =>
  typeof value === 'string' && /^C[A-Z2-7]{55}$/.test(value)

export const isSafePositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export const isIsoUtc = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value))

export function resolveBuildCommit(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  return isSha40(trimmed) ? trimmed : null
}

export function computeTargetAt(checkedAtMs: number): string {
  const conservative = Date.parse(TARGET_CONSERVATIVE_ISO)
  const sevenDays = checkedAtMs + 7 * 86_400_000
  return new Date(Math.max(conservative, sevenDays)).toISOString()
}

export function isReportStale(report: Pick<Report, 'validUntil'>, nowMs = Date.now()): boolean {
  if (!report.validUntil) return false
  const expires = Date.parse(report.validUntil)
  return !Number.isFinite(expires) || nowMs > expires
}

export function exitCodeForLevel(level: Level): number {
  switch (level) {
    case 'LIVE':
      return 0
    case 'AT_RISK':
    case 'ARCHIVE':
      return 2
    case 'OFFLINE':
      return 3
    case 'INCOMPLETE':
    case 'CONFLICT':
      return 1
  }
}

export function httpStatusForReceipt(level: Level): number {
  switch (level) {
    case 'LIVE':
      return 200
    case 'AT_RISK':
    case 'ARCHIVE':
    case 'CONFLICT':
      return 409
    case 'OFFLINE':
    case 'INCOMPLETE':
      return 503
  }
}

function isConflictIssue(issue: string): boolean {
  return (
    issue.startsWith('CONFLICT') ||
    issue === 'NETWORK_MISMATCH' ||
    issue === 'WITNESS_SHA_MISMATCH' ||
    issue === 'PIN_MISMATCH' ||
    issue === 'ROOT_MISMATCH' ||
    issue === 'HEADER_MISMATCH' ||
    issue === 'RESULT_MISMATCH' ||
    issue === 'DIAGNOSTIC_MISMATCH' ||
    issue === 'SIGNATURE_INVALID' ||
    issue === 'CONTRACT_MISMATCH' ||
    issue === 'POLICY_MISMATCH' ||
    issue === 'ACCOUNT_BINDING_MISMATCH'
  )
}

function isPaymentKey(key: Key): boolean {
  return key === 'allowed' || key === 'rogue' || key === 'over' || key === 'postFreeze'
}

function isSuccessKey(key: Key): boolean {
  return key === 'allowed' || key === 'freeze' || key === 'unfreeze'
}

export function classify(
  report: Pick<
    Report,
    'contracts' | 'policy' | 'dependencies' | 'transactions' | 'sameRoot' | 'health' | 'validUntil'
  >,
  nowMs?: number
): { level: Level; verified: boolean; reason: string | null } {
  const issues = report.health.issues ?? []

  // 1. CONFLICT always takes highest precedence.
  const hasConflictRow = report.transactions.some(
    (t) =>
      t.result === 'conflict' ||
      t.trace === 'conflict' ||
      t.event === 'conflict' ||
      t.cfoSignature === false ||
      t.agentSignature === false
  )
  const hasConflictIssue = issues.some(isConflictIssue)
  if (hasConflictRow || hasConflictIssue || report.sameRoot === false) {
    const firstConflict =
      issues.find(isConflictIssue) ??
      report.transactions.find(
        (t) => t.result === 'conflict' || t.trace === 'conflict' || t.event === 'conflict' || t.cfoSignature === false || t.agentSignature === false
      )?.reason ??
      (report.sameRoot === false ? 'ROOT_MISMATCH' : 'CONFLICT')
    return { level: 'CONFLICT', verified: false, reason: firstConflict }
  }

  // 2. OFFLINE: explicit offline or both RPC & Horizon unreachable, with all 6 saved witness rows passing local checks.
  const allSavedLocal =
    report.transactions.length === 6 &&
    report.transactions.every(
      (t) =>
        t.provider === 'saved' &&
        t.observedHash === null &&
        t.cfoSignature === true &&
        (!isPaymentKey(t.key) || t.agentSignature === true) &&
        t.result === 'captured' &&
        (isSuccessKey(t.key) ? t.event === 'captured' : t.trace === 'captured')
    ) &&
    report.sameRoot === true

  if (
    allSavedLocal &&
    !report.health.rpc &&
    !report.health.horizon &&
    (issues.includes('OFFLINE_MODE') || issues.includes('PROVIDERS_UNAVAILABLE'))
  ) {
    return {
      level: 'OFFLINE',
      verified: false,
      reason: issues.includes('OFFLINE_MODE') ? 'OFFLINE_MODE' : 'PROVIDERS_UNAVAILABLE',
    }
  }

  // 3. Online prerequisites & INCOMPLETE checks.
  const contractsOk =
    report.contracts.length === CONTRACT_KEYS.length &&
    report.contracts.every((c) => c.verified === true)
  const depsComplete =
    report.dependencies.length === DEPENDENCY_KEYS.length &&
    report.dependencies.every((d) => d.state === 'ok' || d.state === 'soon' || d.state === 'last')
  const stale =
    report.health.freshness !== 'fresh' ||
    (nowMs !== undefined && isReportStale(report, nowMs))

  if (
    !report.health.networkOK ||
    !report.health.stateOK ||
    !contractsOk ||
    !report.policy.verified ||
    !depsComplete ||
    stale ||
    report.sameRoot !== true ||
    report.transactions.length !== PROOF_KEYS.length
  ) {
    const reason =
      issues[0] ??
      (!report.health.networkOK
        ? 'NETWORK_CHECK_INCOMPLETE'
        : !contractsOk
          ? report.contracts.find((c) => !c.verified)?.reason ?? 'CONTRACT_UNVERIFIED'
          : !report.policy.verified
            ? report.policy.reason ?? 'POLICY_UNVERIFIED'
            : !depsComplete
              ? `DEPENDENCY_${(report.dependencies.find((d) => !['ok', 'soon', 'last'].includes(d.state))?.state ?? 'missing').toUpperCase()}`
              : stale
                ? 'STALE_SNAPSHOT'
                : 'INCOMPLETE_EVIDENCE')
    return { level: 'INCOMPLETE', verified: false, reason }
  }

  // Check transaction coverage: every row must be either hot RPC verified or legitimately archived on Horizon.
  const hasIncompleteTx = report.transactions.some((t) => {
    if (t.provider === 'rpc') return !t.verified
    const validArchiveRow =
      t.provider === 'horizon' && t.verified &&
      t.result === 'anchored' &&
      t.observedHash === t.hash && t.envelopeHash === t.hash && isHex64(t.headerHash) &&
      t.ledger === t.expectedLedger && t.status === t.expectedStatus && t.code === t.expectedCode &&
      report.health.horizon !== null && t.expectedLedger >= report.health.horizon.oldest &&
      t.expectedLedger <= report.health.horizon.latest &&
      t.cfoSignature === true &&
      (!isPaymentKey(t.key) || t.agentSignature === true) &&
      (isSuccessKey(t.key)
        ? t.event === 'anchored'
        : t.trace === 'live' || t.trace === 'captured') &&
      (t.cause === 'OUTSIDE_RPC_HISTORY' || t.cause === 'HORIZON_CHECK')
    return !validArchiveRow
  })

  if (hasIncompleteTx || issues.includes('RPC_GAP') || issues.includes('DEADLINE_EXCEEDED')) {
    const firstIncomplete =
      issues.find((i) => i === 'RPC_GAP' || i === 'DEADLINE_EXCEEDED') ??
      report.transactions.find((t) => !t.verified)?.reason ??
      'INCOMPLETE_TRANSACTIONS'
    return { level: 'INCOMPLETE', verified: false, reason: firstIncomplete }
  }

  // 4. ARCHIVE: at least one transaction is outside RPC history and verified via Horizon + saved diagnostics.
  const anyArchived = report.transactions.some((t) => t.provider === 'horizon')
  const allAnchored = report.transactions.every(t => t.provider === 'horizon')
  if (anyArchived && !allAnchored) {
    return {
      level: 'ARCHIVE',
      verified: false,
      reason: 'OUTSIDE_RPC_HISTORY',
    }
  }

  // 5. AT_RISK: all 6 live on RPC, but TTL or RPC retention window is near edge / below target.
  const hasTtlRisk =
    report.dependencies.some((d) => d.state === 'soon' || d.state === 'last') ||
    report.health.coversTarget !== true
  const rpcInfo = report.health.rpc
  const retentionSecondsLeft =
    rpcInfo && rpcInfo.secondsPerLedger !== null
      ? rpcInfo.margin * rpcInfo.secondsPerLedger
      : null
  const hasRetentionRisk =
    rpcInfo === null ||
    rpcInfo.margin < 0 ||
    (retentionSecondsLeft !== null && retentionSecondsLeft <= 86_400)

  if (hasTtlRisk || (!allAnchored && hasRetentionRisk)) {
    return {
      level: 'AT_RISK',
      verified: false,
      reason: hasTtlRisk ? 'TTL_REFRESH_DUE' : 'RPC_RETENTION_LOW',
    }
  }

  // LIVE requires current state and six independently checked results. Trace provenance stays per row.
  return { level: 'LIVE', verified: true, reason: null }
}

export function buildJudgeReceipt(report: Report, details: JudgeReceipt['details'] = '/api/verify-proofs'): JudgeReceipt {
  const activeKeys = report.dependencies.filter(
    (d) => d.state === 'ok' || d.state === 'soon' || d.state === 'last'
  ).length
  const ledgerResults = report.transactions.filter(
    (t) =>
      (t.provider === 'rpc' || t.provider === 'horizon') &&
      (t.result === 'live' || t.result === 'anchored')
  ).length
  const failedRows = report.transactions.filter((t) => t.expectedStatus === 'FAILED')
  const liveReasons = failedRows.filter((t) => t.trace === 'live').length
  const savedReasons = failedRows.filter((t) => t.trace === 'captured').length
  const validAgentSignatures = report.transactions.filter(
    (t) => isPaymentKey(t.key) && t.agentSignature === true
  ).length
  const committedEvents = report.transactions.filter(
    (t) => isSuccessKey(t.key) && (t.event === 'live' || t.event === 'anchored' || t.event === 'captured')
  ).length

  return {
    schema: 'orbitcap.judge/v1',
    network: report.network,
    proofSource: report.proofSource,
    manifestId: report.manifestId,
    buildCommit: report.buildCommit,
    level: report.level,
    verified: report.verified,
    reason: report.reason,
    checkedAt: report.checkedAt,
    validUntil: report.validUntil,
    ledger: report.ledger,
    activeKeys,
    ledgerResults,
    liveReasons,
    savedReasons,
    validAgentSignatures,
    committedEvents,
    sameRoot: report.sameRoot,
    shortestKey: report.health.shortestKey,
    ttlLedgers: report.health.minLeft,
    rpcMarginLedgers: report.health.oldestProofMargin,
    witnessSha256: report.witnessSha256,
    details,
  }
}

const VALID_LEVELS = new Set<Level>([
  'LIVE',
  'AT_RISK',
  'ARCHIVE',
  'OFFLINE',
  'INCOMPLETE',
  'CONFLICT',
])
const VALID_ORIGINS = new Set<Origin>(['rpc', 'horizon', 'saved', 'none'])
const VALID_EVIDENCE = new Set<Evidence>(['live', 'anchored', 'captured', 'missing', 'conflict', 'na'])
const VALID_LIFETIME_STATES = new Set<LifetimeState>([
  'ok',
  'soon',
  'last',
  'expired',
  'missing',
  'invalid',
])

function failReport(msg: string): never {
  throw new Error(`Incomplete Testnet evidence: ${msg}`)
}

export function assertReport(
  json: unknown,
  expected: ExpectedPins = {},
  nowMs?: number
): Report {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    failReport('Report must be an object')
  }
  const r = json as Record<string, unknown>
  if (r.schema !== 'orbitcap.proofs/v2') failReport('Unsupported proof schema')
  if (r.network !== 'testnet') failReport('Unexpected network')
  if (typeof r.manifestId !== 'string' || !r.manifestId) failReport('Missing manifestId')
  if (expected.manifestId && r.manifestId !== expected.manifestId) {
    failReport('Manifest ID mismatch')
  }
  if (!isHex64(r.witnessSha256)) failReport('Invalid witnessSha256')
  if (expected.witnessSha256 && r.witnessSha256 !== expected.witnessSha256) {
    failReport('Witness SHA-256 mismatch')
  }
  if (r.buildCommit !== null && !isSha40(r.buildCommit)) failReport('Invalid buildCommit')
  if (!isIsoUtc(r.checkedAt)) failReport('Invalid checkedAt')
  if (r.validUntil !== null && !isIsoUtc(r.validUntil)) failReport('Invalid validUntil')
  if (r.ledger !== null && !isSafePositiveInt(r.ledger)) failReport('Invalid ledger')
  if (!VALID_LEVELS.has(r.level as Level)) failReport('Invalid level')
  if (typeof r.verified !== 'boolean') failReport('Invalid verified flag')
  if (r.verified ? r.reason !== null : typeof r.reason !== 'string' || !r.reason) {
    failReport('Inconsistent top-level verified/reason')
  }
  if (r.verified !== (r.level === 'LIVE')) {
    failReport('verified must equal (level === LIVE)')
  }

  // Validate contracts (exact 4 keys, no duplicates)
  if (!Array.isArray(r.contracts) || r.contracts.length !== CONTRACT_KEYS.length) {
    failReport('Expected 4 contracts')
  }
  const seenContracts = new Set<string>()
  for (const rawC of r.contracts) {
    if (!rawC || typeof rawC !== 'object') failReport('Invalid contract entry')
    const c = rawC as ContractCheck
    if (!CONTRACT_KEYS.includes(c.key) || seenContracts.has(c.key)) {
      failReport(`Duplicate or unknown contract key: ${String(c.key)}`)
    }
    seenContracts.add(c.key)
    if (!isContractId(c.address)) failReport(`Invalid address for ${c.key}`)
    if (expected[c.key] && c.address !== expected[c.key]) {
      failReport(`Address mismatch for ${c.key}`)
    }
    const expectedContractHash =
      c.key === 'account'
        ? expected.accountHash
        : c.key === 'policy'
          ? expected.policyHash
          : c.key === 'verifier'
            ? expected.verifierHash
            : undefined
    if (expectedContractHash && c.expectedHash !== expectedContractHash) {
      failReport(`Expected bytecode hash pin mismatch for ${c.key}`)
    }
    if (c.verified === true ? c.reason !== null : c.verified !== false || !c.reason) {
      failReport(`Inconsistent verified/reason for contract ${c.key}`)
    }
    if (c.verified) {
      if (c.key === 'token') {
        if (c.executable !== 'contractExecutableStellarAsset' || c.codeHash !== null) {
          failReport('Token contract verified without native SAC executable')
        }
      } else {
        if (
          c.executable !== 'contractExecutableWasm' ||
          !isHex64(c.codeHash) ||
          c.codeHash !== c.hash ||
          c.hash !== c.expectedHash ||
          (expectedContractHash && c.codeHash !== expectedContractHash)
        ) {
          failReport(`WASM contract ${c.key} verified without matching bytecode digest`)
        }
      }
    }
  }

  // Validate policy
  if (!r.policy || typeof r.policy !== 'object') failReport('Missing policy')
  const policy = r.policy as PolicyCheck
  if (!isContractId(policy.account) || !isContractId(policy.address)) {
    failReport('Invalid policy addresses')
  }
  if (typeof policy.ruleId !== 'number' || !Number.isSafeInteger(policy.ruleId) || policy.ruleId < 0) {
    failReport('Invalid policy ruleId')
  }
  if (expected.account && policy.account !== expected.account) failReport('Policy account mismatch')
  if (expected.policy && policy.address !== expected.policy) failReport('Policy address mismatch')
  if (policy.verified === true ? policy.reason !== null : policy.verified !== false || !policy.reason) {
    failReport('Inconsistent policy verified/reason')
  }
  if (policy.state !== null) {
    const s = policy.state
    if (
      !isStellarAddress(s.cfo) ||
      !isContractId(s.token) ||
      !Array.isArray(s.merchants) ||
      !s.merchants.every((m) => isStellarAddress(m)) ||
      typeof s.frozen !== 'boolean' ||
      !isSafePositiveInt(s.periodLedgers) ||
      ![s.maxPerTx, s.rollingLimit, s.remaining, s.spent, s.storedSpent].every(isCanonicalUintStr) ||
      (s.balanceStroops !== null && !isCanonicalUintStr(s.balanceStroops))
    ) {
      failReport('Malformed policy state')
    }
    const rollingLimitBi = BigInt(s.rollingLimit)
    const spentBi = BigInt(s.spent)
    const storedSpentBi = BigInt(s.storedSpent)
    const remainingBi = BigInt(s.remaining)
    const expectedRemaining = rollingLimitBi > spentBi ? rollingLimitBi - spentBi : 0n
    if (remainingBi !== expectedRemaining || storedSpentBi < spentBi) {
      failReport('Inconsistent policy spend/remaining arithmetic')
    }
    if (policy.verified) {
      const baseline = expected.policyBaseline
      const expectedRuleId = baseline?.ruleId ?? 0
      const expectedPeriod = baseline?.periodLedgers ?? 120
      const expectedMaxPerTx = baseline?.maxPerTx ?? '5000000'
      const expectedRolling = baseline?.rollingLimit ?? '50000000'
      const expectedFrozen = baseline?.frozen ?? false
      const expectedToken = baseline?.token ?? expected.token
      if (
        policy.ruleId !== expectedRuleId ||
        s.periodLedgers !== expectedPeriod ||
        s.maxPerTx !== expectedMaxPerTx ||
        s.rollingLimit !== expectedRolling ||
        s.frozen !== expectedFrozen ||
        s.balanceStroops === null ||
        s.merchants.length !== 1 ||
        (baseline?.cfo && s.cfo !== baseline.cfo) ||
        (expectedToken && s.token !== expectedToken) ||
        (baseline?.merchant && s.merchants[0] !== baseline.merchant)
      ) {
        failReport('Verified policy state differs from independent baseline pins')
      }
    }
  } else if (policy.verified) {
    failReport('Verified policy missing state')
  }

  // Validate transactions first so we can recompute firstProof before RPC window checks
  if (!Array.isArray(r.transactions) || r.transactions.length !== PROOF_KEYS.length) {
    failReport('Expected 6 transactions')
  }
  const seenTx = new Set<string>()
  const headerPinMap = new Map(expected.headers?.map((h) => [h.key, h]) ?? [])
  const txLedgers: number[] = []
  for (let i = 0; i < PROOF_KEYS.length; i++) {
    const rawT = r.transactions[i]
    if (!rawT || typeof rawT !== 'object') failReport('Invalid transaction row')
    const t = rawT as TxRow
    const expectedKey = PROOF_KEYS[i]
    if (t.key !== expectedKey || seenTx.has(t.key)) {
      failReport(`Unexpected transaction key/order at index ${i}: ${String(t.key)}`)
    }
    seenTx.add(t.key)
    if (!isHex64(t.hash)) failReport(`Invalid tx hash for ${t.key}`)
    if (!isSafePositiveInt(t.expectedLedger)) failReport(`Invalid expectedLedger for ${t.key}`)
    txLedgers.push(t.expectedLedger)
    if (t.ledger !== null && !isSafePositiveInt(t.ledger)) failReport(`Invalid ledger for ${t.key}`)
    const pin = headerPinMap.get(t.key)
    if (pin) {
      if (t.hash !== pin.hash || t.expectedLedger !== pin.ledger) {
        failReport(`Pin hash/ledger mismatch for ${t.key}`)
      }
    }
    if (t.headerHash !== null && !isHex64(t.headerHash)) {
      failReport(`Invalid headerHash for ${t.key}`)
    }
    const requiresHeaderHash =
      t.verified === true || t.result === 'anchored' || t.result === 'captured'
    if (requiresHeaderHash && t.headerHash === null) {
      failReport(`Missing headerHash for verified/anchored/captured tx ${t.key}`)
    }
    if (pin && t.headerHash !== null && t.headerHash !== pin.headerHash) {
      failReport(`Header hash mismatch for ${t.key}`)
    }
    if (!VALID_ORIGINS.has(t.provider)) failReport(`Invalid provider for ${t.key}`)
    if (!VALID_EVIDENCE.has(t.result) || !VALID_EVIDENCE.has(t.trace) || !VALID_EVIDENCE.has(t.event)) {
      failReport(`Invalid evidence state for ${t.key}`)
    }
    if (t.verified === true ? t.reason !== null : t.verified !== false || !t.reason) {
      failReport(`Inconsistent verified/reason for tx ${t.key}`)
    }
    if (t.expectedCode !== EXPECTED_CODES[t.key]) failReport(`Unexpected expectedCode for ${t.key}`)
    if (t.expectedStatus !== (EXPECTED_CODES[t.key] === null ? 'SUCCESS' : 'FAILED')) {
      failReport(`Unexpected expectedStatus for ${t.key}`)
    }
    if (t.verified) {
      if (
        (t.provider !== 'rpc' && t.provider !== 'horizon') ||
        t.observedHash !== t.hash ||
        t.envelopeHash !== t.hash ||
        t.headerHash === null ||
        t.ledger !== t.expectedLedger ||
        t.status !== t.expectedStatus ||
        t.code !== t.expectedCode ||
        t.result !== (t.provider === 'rpc' ? 'live' : 'anchored') ||
        t.cfoSignature !== true ||
        (isPaymentKey(t.key) && t.agentSignature !== true) ||
        (t.provider === 'rpc' && (isSuccessKey(t.key) ? t.event !== 'live' : t.trace !== 'live'))
      ) {
        failReport(`Tx ${t.key} marked verified without complete ledger evidence`)
      }
    }
    if (t.provider === 'saved' && t.observedHash !== null) {
      failReport(`Saved tx ${t.key} cannot claim observedHash`)
    }
  }
  const recomputedFirstProof = Math.min(...txLedgers)

  // Validate health & independently recompute RPC window, retention, freshness, targetAt
  if (!r.health || typeof r.health !== 'object') failReport('Missing health')
  const h = r.health as ReportHealth
  if (typeof h.networkOK !== 'boolean' || typeof h.stateOK !== 'boolean' || !Array.isArray(h.issues)) {
    failReport('Malformed health object')
  }
  if (!h.issues.every((item) => typeof item === 'string')) {
    failReport('Malformed health.issues')
  }
  if (h.freshness !== 'fresh' && h.freshness !== 'stale' && h.freshness !== 'unknown') {
    failReport('Invalid health.freshness')
  }
  if (!isIsoUtc(h.targetAt)) failReport('Invalid health.targetAt')
  const checkedAtMs = Date.parse(r.checkedAt as string)
  const expectedTargetAt = computeTargetAt(checkedAtMs)
  if (h.targetAt !== expectedTargetAt) {
    failReport(`health.targetAt mismatch: claimed ${h.targetAt}, recomputed ${expectedTargetAt}`)
  }

  let verifiedDt: number | null = null
  let verifiedCloseSec: number | null = null

  if (h.rpc !== null) {
    const rpc = h.rpc
    if (!rpc || typeof rpc !== 'object') failReport('Malformed health.rpc')
    if (
      !isSafePositiveInt(rpc.latest) ||
      !isSafePositiveInt(rpc.oldest) ||
      !isSafePositiveInt(rpc.retention) ||
      !isSafePositiveInt(rpc.firstProof) ||
      typeof rpc.latestSec !== 'number' ||
      !Number.isSafeInteger(rpc.latestSec) ||
      rpc.latestSec < 0 ||
      typeof rpc.oldestSec !== 'number' ||
      !Number.isSafeInteger(rpc.oldestSec) ||
      rpc.oldestSec < 0 ||
      typeof rpc.margin !== 'number' ||
      !Number.isSafeInteger(rpc.margin)
    ) {
      failReport('Malformed health.rpc fields')
    }
    if (!(rpc.latest > rpc.oldest && rpc.oldest >= 1)) {
      failReport('Invalid RPC window bounds')
    }
    if (rpc.latest - rpc.oldest + 1 > rpc.retention) {
      failReport('RPC window exceeds declared retention')
    }
    if (rpc.firstProof !== recomputedFirstProof) {
      failReport(`RPC firstProof mismatch: claimed ${rpc.firstProof}, expected ${recomputedFirstProof}`)
    }
    const recomputedMargin = recomputedFirstProof - rpc.oldest
    if (rpc.margin !== recomputedMargin) {
      failReport(`RPC margin mismatch: claimed ${rpc.margin}, recomputed ${recomputedMargin}`)
    }

    if (rpc.latestSec > 0 && rpc.oldestSec > 0) {
      if (rpc.latestSec > rpc.oldestSec) {
        const dt = (rpc.latestSec - rpc.oldestSec) / (rpc.latest - rpc.oldest)
        if (dt > 0 && dt <= MAX_SECONDS_PER_LEDGER) {
          if (
            typeof rpc.secondsPerLedger !== 'number' ||
            !Number.isFinite(rpc.secondsPerLedger) ||
            Math.abs(rpc.secondsPerLedger - dt) > 1e-9
          ) {
            failReport('RPC secondsPerLedger does not match window timestamps')
          }
          verifiedDt = dt
        } else if (rpc.secondsPerLedger !== null) {
          failReport('RPC secondsPerLedger must be null when ledger rate is out of bounds')
        }
      } else if (rpc.secondsPerLedger !== null) {
        failReport('RPC secondsPerLedger must be null when clock is reversed')
      }
    } else if (rpc.secondsPerLedger !== null) {
      failReport('RPC secondsPerLedger must be null when close timestamps are unavailable')
    }

    const retentionFilled = rpc.latest - rpc.oldest + 1 >= rpc.retention
    const expectedRpcEdgeAt =
      rpc.margin >= 0 && verifiedDt !== null && rpc.latestSec > 0 && retentionFilled
        ? new Date((rpc.latestSec + verifiedDt * rpc.margin) * 1000).toISOString()
        : null
    if (rpc.edgeAt !== expectedRpcEdgeAt) {
      failReport('RPC window edgeAt mismatch')
    }

    if (rpc.latestSec > 0) {
      verifiedCloseSec = rpc.latestSec
      const checkedAtSec = checkedAtMs / 1000
      const clockInvalid =
        rpc.latestSec - checkedAtSec > MAX_FUTURE_SKEW_SEC ||
        checkedAtSec - rpc.latestSec > MAX_STALE_AGE_SEC
      if (clockInvalid && h.freshness === 'fresh') {
        failReport('health.freshness cannot be fresh outside clock skew bounds')
      }
    } else if (h.freshness === 'fresh') {
      failReport('health.freshness cannot be fresh without confirmed RPC close time')
    }
  } else if (h.freshness === 'fresh') {
    failReport('health.freshness cannot be fresh without RPC window')
  }

  const expectedOldestMargin = h.rpc ? h.rpc.margin : null
  if (h.oldestProofMargin !== expectedOldestMargin) {
    failReport('health.oldestProofMargin mismatch')
  }

  if (h.horizon !== null) {
    if (
      !h.horizon ||
      typeof h.horizon !== 'object' ||
      !isSafePositiveInt(h.horizon.oldest) ||
      !isSafePositiveInt(h.horizon.latest) ||
      h.horizon.latest < h.horizon.oldest ||
      !isIsoUtc(h.horizon.closedAt)
    ) {
      failReport('Malformed health.horizon')
    }
  }

  const reportLedger = r.ledger as number | null
  if (reportLedger !== null && h.rpc && reportLedger < h.rpc.latest) {
    failReport('Report ledger cannot be behind RPC window latest ledger')
  }

  // Validate dependencies (exact 12 keys, no duplicates) & independently recompute left, state, edgeAt
  if (!Array.isArray(r.dependencies) || r.dependencies.length !== DEPENDENCY_KEYS.length) {
    failReport('Expected 12 dependencies')
  }
  const targetSec = Date.parse(h.targetAt) / 1000
  const seenDeps = new Set<string>()
  let calcMinLeft: number | null = null
  const depsById = new Map<string, Lifetime>()
  for (const rawD of r.dependencies) {
    if (!rawD || typeof rawD !== 'object') failReport('Invalid dependency')
    const dep = rawD as Lifetime
    if (!DEPENDENCY_KEYS.includes(dep.id as DependencyKey) || seenDeps.has(dep.id)) {
      failReport(`Duplicate or unknown dependency key: ${String(dep.id)}`)
    }
    seenDeps.add(dep.id)
    depsById.set(dep.id, dep)
    if (!VALID_LIFETIME_STATES.has(dep.state)) failReport(`Invalid dependency state for ${dep.id}`)
    if (dep.liveUntil !== null && !isSafePositiveInt(dep.liveUntil)) {
      failReport(`Invalid liveUntil for ${dep.id}`)
    }
    if (dep.left !== null && (typeof dep.left !== 'number' || !Number.isSafeInteger(dep.left))) {
      failReport(`Invalid left for ${dep.id}`)
    }
    if (dep.edgeAt !== null && !isIsoUtc(dep.edgeAt)) {
      failReport(`Invalid edgeAt for ${dep.id}`)
    }

    if (dep.liveUntil === null || reportLedger === null) {
      if (dep.left !== null) {
        failReport(`Dependency ${dep.id} cannot report left without liveUntil and report ledger`)
      }
      if (dep.edgeAt !== null) {
        failReport(`Dependency ${dep.id} cannot report edgeAt without liveUntil and report ledger`)
      }
      if (dep.state !== 'missing' && dep.state !== 'invalid') {
        failReport(`Dependency ${dep.id} without liveUntil must be missing or invalid`)
      }
    } else {
      const expectedLeft = dep.liveUntil - reportLedger
      if (dep.left !== expectedLeft) {
        failReport(`Dependency ${dep.id} left mismatch: claimed ${String(dep.left)}, recomputed ${expectedLeft}`)
      }
      if (dep.state === 'invalid') {
        if (dep.edgeAt !== null) {
          failReport(`Invalid dependency ${dep.id} must have null edgeAt`)
        }
      } else {
        const expectedEdgeAt =
          expectedLeft >= 0 && verifiedDt !== null && verifiedCloseSec !== null
            ? new Date((verifiedCloseSec + verifiedDt * expectedLeft) * 1000).toISOString()
            : null
        if (dep.edgeAt !== expectedEdgeAt) {
          failReport(`Dependency ${dep.id} edgeAt mismatch`)
        }
        let expectedDepState: LifetimeState
        if (expectedLeft < 0) {
          expectedDepState = 'expired'
        } else if (expectedLeft === 0) {
          expectedDepState = 'last'
        } else {
          const secondsLeft = verifiedDt !== null ? expectedLeft * verifiedDt : null
          const neededLedgers =
            verifiedDt !== null && verifiedCloseSec !== null && Number.isFinite(targetSec)
              ? Math.ceil(Math.max(0, targetSec - verifiedCloseSec) / verifiedDt)
              : null
          const covers = neededLedgers !== null ? expectedLeft >= neededLedgers : false
          const within72h = secondsLeft !== null && secondsLeft <= SOON_THRESHOLD_SEC
          expectedDepState = !covers || within72h ? 'soon' : 'ok'
        }
        if (dep.state !== expectedDepState) {
          failReport(
            `Dependency ${dep.id} state mismatch: claimed ${dep.state}, recomputed ${expectedDepState}`
          )
        }
      }
      if (calcMinLeft === null || expectedLeft < calcMinLeft) {
        calcMinLeft = expectedLeft
      }
    }
  }

  // Recompute minLeft, shortestKey, and coversTarget
  if (h.minLeft !== calcMinLeft) {
    failReport(`health.minLeft mismatch: claimed ${String(h.minLeft)}, recomputed ${String(calcMinLeft)}`)
  }
  if (calcMinLeft === null) {
    if (h.shortestKey !== null) failReport('health.shortestKey must be null when minLeft is null')
  } else {
    const claimedShortest = h.shortestKey ? depsById.get(h.shortestKey) : null
    if (!claimedShortest || claimedShortest.left !== calcMinLeft) {
      failReport('health.shortestKey does not match minimum dependency left')
    }
  }

  let expectedCoversTarget: boolean | null = null
  if (calcMinLeft !== null && verifiedDt !== null && verifiedCloseSec !== null) {
    const needed = Math.ceil(Math.max(0, targetSec - verifiedCloseSec) / verifiedDt)
    expectedCoversTarget = calcMinLeft >= needed
  } else if (calcMinLeft !== null && calcMinLeft < 0) {
    expectedCoversTarget = false
  }
  if (h.coversTarget !== expectedCoversTarget) {
    failReport(
      `health.coversTarget mismatch: claimed ${String(h.coversTarget)}, recomputed ${String(expectedCoversTarget)}`
    )
  }

  // Recompute validUntil = min(checkedAt + 60s, newestClose + 90s, earliest active edgeAt)
  let expectedValidUntil: string | null = null
  if (h.networkOK && reportLedger !== null) {
    const candidates: number[] = [checkedAtMs + 60_000]
    if (verifiedCloseSec !== null) {
      candidates.push((verifiedCloseSec + 90) * 1000)
    }
    for (const dep of depsById.values()) {
      if (dep.edgeAt) {
        const ms = Date.parse(dep.edgeAt)
        if (Number.isFinite(ms)) candidates.push(ms)
      }
    }
    if (h.rpc?.edgeAt && (r.transactions as TxRow[]).some(t => t.provider === 'rpc')) {
      const ms = Date.parse(h.rpc.edgeAt)
      if (Number.isFinite(ms)) candidates.push(ms)
    }
    expectedValidUntil = new Date(Math.min(...candidates)).toISOString()
  }
  if (r.validUntil !== expectedValidUntil) {
    failReport(`validUntil mismatch: claimed ${String(r.validUntil)}, recomputed ${String(expectedValidUntil)}`)
  }

  // Check networkOK / stateOK consistency
  if (
    h.networkOK &&
    (h.issues.includes('NETWORK_MISMATCH') ||
      h.issues.includes('UNSUPPORTED_PROTOCOL') ||
      h.issues.includes('RPC_NETWORK_UNAVAILABLE'))
  ) {
    failReport('health.networkOK=true contradicts network issues')
  }
  if (h.stateOK) {
    const allContractsVerified = (r.contracts as ContractCheck[]).every((c) => c.verified === true)
    if (
      !allContractsVerified ||
      !policy.verified ||
      h.issues.includes('LEDGER_DRIFT') ||
      h.issues.includes('RESTORE_REQUIRED') ||
      h.issues.includes('BALANCE_SIM_MISSING') ||
      h.issues.includes('BALANCE_SIM_ERROR') ||
      h.issues.includes('BALANCE_SIM_INVALID') ||
      h.issues.includes('BALANCE_MISMATCH') ||
      h.issues.includes('STATE_SIM_MISSING') ||
      h.issues.includes('STATE_SIM_ERROR')
    ) {
      failReport('health.stateOK=true contradicts contract/policy/drift status')
    }
  }

  const report = r as unknown as Report

  const horizonVerified = report.verified && report.transactions.every(t => t.provider === 'horizon')
  if (report.proofSource !== (horizonVerified ? HORIZON_PROOF : undefined)) failReport('Source mismatch')

  // Check sameRoot invariant
  const allowedRow = report.transactions.find((t) => t.key === 'allowed')!
  const postFreezeRow = report.transactions.find((t) => t.key === 'postFreeze')!
  if (report.sameRoot === true) {
    if (
      !isHex64(allowedRow.rootHash) ||
      !isHex64(postFreezeRow.rootHash) ||
      allowedRow.rootHash !== postFreezeRow.rootHash ||
      allowedRow.hash === postFreezeRow.hash ||
      allowedRow.agentSignature !== true ||
      postFreezeRow.agentSignature !== true ||
      allowedRow.cfoSignature !== true ||
      postFreezeRow.cfoSignature !== true
    ) {
      failReport('sameRoot=true without verified matching invocation roots and signatures')
    }
  }

  // Re-run classify independently to prevent forged top-level level/verified!
  const recomputed = classify(report)
  if (recomputed.level !== report.level || recomputed.verified !== report.verified) {
    failReport(`Level mismatch: claimed ${report.level}, recomputed ${recomputed.level}`)
  }
  if (nowMs !== undefined && report.level === 'LIVE' && isReportStale(report, nowMs)) {
    // Valid historical report structure; caller detects expiry via isReportStale(report, nowMs).
  }

  return report
}
