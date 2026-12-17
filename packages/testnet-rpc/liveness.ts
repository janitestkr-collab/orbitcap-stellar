// 12-key dependency checks, TTL lifetimes, RPC retention window math, and clock guards.
// Zero node:* imports for Node / Edge Worker parity.
import {
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk/base'
import type { Api } from '@stellar/stellar-sdk/rpc'
import type { Deployment } from '../mpp-adapter/network.ts'
import { parseCanonicalInt, ruleArgs, simulationValue, type RawGetHealthResponse } from './client.ts'
import {
  CONTRACT_KEYS,
  DEPENDENCY_KEYS,
  VERIFIER_WASM_HASH,
  type ContractCheck,
  type DependencyKey,
  type Lifetime,
  type PolicyCheck,
  type PolicyStateSummary,
  type WindowInfo,
} from './report.ts'
import { asBytes, hex, sha256Hex } from './witness.ts'

export { VERIFIER_WASM_HASH }
export const SOON_THRESHOLD_SECONDS = 72 * 3600 // 72 hours
export const MAX_FUTURE_SKEW_SECONDS = 15
export const MAX_STALE_AGE_SECONDS = 90
export const MAX_LEDGER_DRIFT = 6
export const MAX_SECONDS_PER_LEDGER = 30

export interface DeploymentWithHashes extends Deployment {
  accountHash: string
  policyHash: string
  verifierHash?: string
}

export interface ClockEstimate {
  latestLedger: number
  closeTimeAtLSec: number | null
  secondsPerLedger: number | null
}

export interface DependencyReport {
  contracts: ContractCheck[]
  policy: PolicyCheck
  dependencies: Lifetime[]
  accountBindingOk: boolean
  tokenBalanceOk: boolean
  balanceStroops: string | null
  issues: string[]
}

export function buildKeys(d: DeploymentWithHashes): Map<DependencyKey, xdr.LedgerKey> {
  const persistent = xdr.ContractDataDurability.persistent
  const sym = (s: string) => xdr.ScVal.scvSymbol(s)
  const map = new Map<DependencyKey, xdr.LedgerKey>([
    [
      'policy.code',
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(d.policyHash, 'hex') })
      ),
    ],
    ['policy.instance', new Contract(d.policy).getFootprint()],
    ['account.instance', new Contract(d.account).getFootprint()],
    [
      'policy.state',
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(d.policy).toScAddress(),
          key: xdr.ScVal.scvVec(ruleArgs(d)),
          durability: persistent,
        })
      ),
    ],
    [
      'token.balance',
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(d.token).toScAddress(),
          key: xdr.ScVal.scvVec([sym('Balance'), new Address(d.account).toScVal()]),
          durability: persistent,
        })
      ),
    ],
    [
      'account.rule',
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(d.account).toScAddress(),
          key: xdr.ScVal.scvVec([sym('ContextRuleData'), xdr.ScVal.scvU32(d.ruleId)]),
          durability: persistent,
        })
      ),
    ],
    [
      'account.policy',
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(d.account).toScAddress(),
          key: xdr.ScVal.scvVec([sym('PolicyData'), xdr.ScVal.scvU32(d.ruleId)]),
          durability: persistent,
        })
      ),
    ],
    [
      'account.signer',
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Address(d.account).toScAddress(),
          key: xdr.ScVal.scvVec([sym('SignerData'), xdr.ScVal.scvU32(d.ruleId)]),
          durability: persistent,
        })
      ),
    ],
    [
      'account.code',
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(d.accountHash, 'hex') })
      ),
    ],
    ['verifier.instance', new Contract(d.verifier).getFootprint()],
    [
      'verifier.code',
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(d.verifierHash ?? VERIFIER_WASM_HASH, 'hex') })
      ),
    ],
    ['token.instance', new Contract(d.token).getFootprint()],
  ])
  return map
}

export function buildArchivalConfigKey(): xdr.LedgerKey {
  return xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.configSettingStateArchival,
    })
  )
}

export interface TxWindowBound {
  oldestLedger?: number | null
  oldestLedgerCloseTime?: string | number | null
  latestLedger?: number | null
  latestLedgerCloseTime?: string | number | null
}

export function measureWindow(
  health: RawGetHealthResponse | null,
  txBounds: readonly TxWindowBound[],
  nowMs: number,
  firstProof: number
): { window: WindowInfo | null; freshness: 'fresh' | 'stale' | 'unknown'; issues: string[] } {
  const issues: string[] = []
  if (!health) {
    return { window: null, freshness: 'unknown', issues: ['RPC_HEALTH_UNAVAILABLE'] }
  }
  if (health.status !== 'healthy') {
    issues.push('RPC_UNHEALTHY')
  }

  let effectiveOldest = health.oldestLedger
  let latestLedger = health.latestLedger
  let latestSec: number | null = null
  let oldestSec: number | null = null

  for (const b of txBounds) {
    const o = parseCanonicalInt(b.oldestLedger)
    if (o !== null && o > effectiveOldest) {
      effectiveOldest = o
      const os = parseCanonicalInt(b.oldestLedgerCloseTime)
      if (os !== null && os > 0) oldestSec = os
    } else if (o !== null && o === effectiveOldest && oldestSec === null) {
      const os = parseCanonicalInt(b.oldestLedgerCloseTime)
      if (os !== null && os > 0) oldestSec = os
    }
    const l = parseCanonicalInt(b.latestLedger)
    if (l !== null && l >= latestLedger) {
      const ls = parseCanonicalInt(b.latestLedgerCloseTime)
      if (ls !== null && ls > 0) {
        latestLedger = l
        latestSec = ls
      }
    } else if (latestSec === null) {
      const ls = parseCanonicalInt(b.latestLedgerCloseTime)
      if (ls !== null && ls > 0) latestSec = ls
    }
  }

  const retention = health.ledgerRetentionWindow
  if (!(latestLedger > effectiveOldest && effectiveOldest >= 1)) {
    issues.push('RPC_WINDOW_INVALID')
    return { window: null, freshness: 'unknown', issues }
  }
  if (latestLedger - effectiveOldest + 1 > retention) {
    issues.push('RPC_RETENTION_INVALID')
    return { window: null, freshness: 'unknown', issues }
  }

  let secondsPerLedger: number | null = null
  if (latestSec !== null && oldestSec !== null && latestSec > oldestSec) {
    const dt = (latestSec - oldestSec) / (latestLedger - effectiveOldest)
    if (dt > 0 && dt <= MAX_SECONDS_PER_LEDGER) {
      secondsPerLedger = dt
    } else {
      issues.push('RPC_LEDGER_RATE_INVALID')
    }
  } else if (latestSec !== null && oldestSec !== null && latestSec <= oldestSec) {
    issues.push('RPC_CLOCK_REVERSED')
  }

  // Freshness check on latestSec against nowMs
  let freshness: 'fresh' | 'stale' | 'unknown' = 'unknown'
  const nowSec = nowMs / 1000
  if (latestSec !== null) {
    if (latestSec - nowSec > MAX_FUTURE_SKEW_SECONDS) {
      freshness = 'stale'
      issues.push('RPC_CLOCK_FUTURE')
    } else if (nowSec - latestSec > MAX_STALE_AGE_SECONDS) {
      freshness = 'stale'
      issues.push('RPC_CLOCK_STALE')
    } else {
      freshness = 'fresh'
    }
  }

  const margin = firstProof - effectiveOldest
  const retentionFilled = latestLedger - effectiveOldest + 1 >= retention
  let edgeAt: string | null = null
  if (margin >= 0 && secondsPerLedger !== null && latestSec !== null && retentionFilled) {
    edgeAt = new Date((latestSec + secondsPerLedger * margin) * 1000).toISOString()
  }

  return {
    window: {
      latest: latestLedger,
      oldest: effectiveOldest,
      latestSec: latestSec ?? 0,
      oldestSec: oldestSec ?? 0,
      retention,
      secondsPerLedger,
      firstProof,
      margin,
      edgeAt,
    },
    freshness,
    issues,
  }
}

export function deriveLifetimes(
  keys: Map<DependencyKey, xdr.LedgerKey>,
  entries: ReadonlyArray<Api.RawLedgerEntryResult> | undefined,
  latestLedger: number | null,
  clock: ClockEstimate | null,
  targetAtIso: string
): Lifetime[] {
  const targetSec = Date.parse(targetAtIso) / 1000
  const byKey = new Map<string, Api.RawLedgerEntryResult[]>()
  for (const e of entries ?? []) {
    const arr = byKey.get(e.key) ?? []
    arr.push(e)
    byKey.set(e.key, arr)
  }

  const out: Lifetime[] = []
  for (const id of DEPENDENCY_KEYS) {
    const lk = keys.get(id)!
    const b64 = lk.toXDR('base64')
    const matches = byKey.get(b64) ?? []
    if (matches.length === 0 || latestLedger === null) {
      out.push({ id, liveUntil: null, left: null, edgeAt: null, state: 'missing' })
      continue
    }
    if (matches.length > 1) {
      out.push({ id, liveUntil: null, left: null, edgeAt: null, state: 'invalid' })
      continue
    }
    const entry = matches[0]
    const liveUntil = parseCanonicalInt(entry.liveUntilLedgerSeq)
    const lastMod = parseCanonicalInt(entry.lastModifiedLedgerSeq)
    if (liveUntil === null || liveUntil <= 0) {
      out.push({ id, liveUntil: null, left: null, edgeAt: null, state: 'missing' })
      continue
    }
    if (lastMod !== null && lastMod > latestLedger) {
      out.push({ id, liveUntil, left: liveUntil - latestLedger, edgeAt: null, state: 'invalid' })
      continue
    }

    const left = liveUntil - latestLedger
    const dt = clock?.secondsPerLedger ?? null
    const closeSec = clock?.closeTimeAtLSec ?? null
    const edgeAt =
      left >= 0 && dt !== null && closeSec !== null
        ? new Date((closeSec + dt * left) * 1000).toISOString()
        : null

    let state: Lifetime['state']
    if (left < 0) {
      state = 'expired'
    } else if (left === 0) {
      state = 'last'
    } else {
      const secondsLeft = dt !== null ? left * dt : null
      const neededLedgers =
        dt !== null && closeSec !== null && Number.isFinite(targetSec)
          ? Math.ceil(Math.max(0, targetSec - closeSec) / dt)
          : null
      const covers = neededLedgers !== null ? left >= neededLedgers : false
      const within72h = secondsLeft !== null && secondsLeft <= SOON_THRESHOLD_SECONDS
      state = !covers || within72h ? 'soon' : 'ok'
    }
    out.push({ id, liveUntil, left, edgeAt, state })
  }
  return out
}

type Snapshot = Api.RawGetLedgerEntriesResponse

function findSingleEntry(snapshot: Snapshot, keyB64: string, maxLedger: number) {
  const matches = snapshot.entries?.filter((e) => e.key === keyB64) ?? []
  if (matches.length !== 1) throw new Error('Expected a single ledger entry')
  const [entry] = matches
  const liveUntil = parseCanonicalInt(entry.liveUntilLedgerSeq)
  const lastMod = parseCanonicalInt(entry.lastModifiedLedgerSeq)
  if (liveUntil === null || liveUntil < maxLedger || (lastMod !== null && lastMod > maxLedger)) {
    throw new Error('Invalid ledger lifetime')
  }
  return { value: xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64'), liveUntil }
}

function readPersistentContractData(
  snapshot: Snapshot,
  keyB64: string,
  expectedContract: string,
  expectedScKey: xdr.ScVal,
  maxLedger: number
) {
  const { value, liveUntil } = findSingleEntry(snapshot, keyB64, maxLedger)
  if (value.type !== 'contractData') throw new Error('Expected contract data')
  const entry = value.contractData
  if (
    Address.fromScAddress(entry.contract).toString() !== expectedContract ||
    entry.durability.value !== xdr.ContractDataDurability.persistent.value ||
    entry.key.toXDR('base64') !== expectedScKey.toXDR('base64')
  ) {
    throw new Error('Unexpected contract storage key or durability')
  }
  return { entry, liveUntil }
}

interface PolicyStorage {
  buckets: Record<string, bigint>
  spent: bigint
  frozen: boolean
  config: {
    token: string
    cfo: string
    allowed_merchants: string[]
    period_ledgers: number
    max_per_tx: bigint
    rolling_limit: bigint
  }
}

export async function checkDependencies(
  d: DeploymentWithHashes,
  snapshot: Snapshot | null,
  simState: Api.RawSimulateTransactionResponse | null,
  simBalance: Api.RawSimulateTransactionResponse | null,
  opts: {
    latestLedger?: number | null
    clock?: ClockEstimate | null
    targetAt: string
  }
): Promise<DependencyReport> {
  const keys = buildKeys(d)
  const issues: string[] = []
  const effectiveLedger = opts.latestLedger ?? snapshot?.latestLedger ?? null

  const dependencies = deriveLifetimes(
    keys,
    snapshot?.entries,
    effectiveLedger,
    opts.clock ?? null,
    opts.targetAt
  )

  const checkLedger = snapshot?.latestLedger ?? 0
  const contractPins: Record<(typeof CONTRACT_KEYS)[number], string | null> = {
    account: d.accountHash,
    policy: d.policyHash,
    verifier: d.verifierHash ?? VERIFIER_WASM_HASH,
    token: null,
  }

  // 1. Check 4 contracts (3 WASM + native SAC)
  const contracts: ContractCheck[] = []
  for (const key of CONTRACT_KEYS) {
    const address = d[key]
    const expectedHash = contractPins[key]
    const base: ContractCheck = {
      key,
      address,
      expectedHash,
      hash: null,
      codeHash: null,
      byteLength: null,
      executable: null,
      liveUntil: null,
      codeLiveUntil: null,
      verified: false,
      reason: null,
    }
    if (!snapshot) {
      contracts.push({ ...base, reason: 'Ledger RPC unavailable' })
      continue
    }
    const instKeyId = `${key}.instance` as DependencyKey
    const instKeyB64 = keys.get(instKeyId)!.toXDR('base64')
    try {
      const { entry, liveUntil } = readPersistentContractData(
        snapshot,
        instKeyB64,
        address,
        xdr.ScVal.scvLedgerKeyContractInstance(),
        checkLedger
      )
      if (entry.val.type !== 'scvContractInstance') {
        throw new Error('Expected contract instance')
      }
      const executable = entry.val.instance.executable
      const actual: ContractCheck = { ...base, liveUntil, executable: executable.type }
      if (key === 'token') {
        const verified =
          executable.type === 'contractExecutableStellarAsset' &&
          address === Asset.native().contractId(Networks.TESTNET)
        if (!verified) issues.push('CONTRACT_MISMATCH')
        contracts.push({
          ...actual,
          verified,
          reason: verified ? null : 'Unexpected native asset contract',
        })
        continue
      }
      if (executable.type !== 'contractExecutableWasm' || !expectedHash) {
        issues.push('CONTRACT_MISMATCH')
        contracts.push({ ...actual, reason: 'Expected a WASM executable' })
        continue
      }
      const hash = hex(executable.wasmHash)
      if (hash !== expectedHash) {
        issues.push('CONTRACT_MISMATCH')
        contracts.push({ ...actual, hash, reason: 'Instance hash mismatch' })
        continue
      }
      const codeKeyId = `${key}.code` as DependencyKey
      const codeKeyB64 = keys.get(codeKeyId)!.toXDR('base64')
      const code = findSingleEntry(snapshot, codeKeyB64, checkLedger)
      if (code.value.type !== 'contractCode' || hex(code.value.contractCode.hash) !== hash) {
        issues.push('CONTRACT_MISMATCH')
        contracts.push({ ...actual, hash, reason: 'Code entry mismatch' })
        continue
      }
      const bytes = new Uint8Array(asBytes(code.value.contractCode.code))
      const codeHash = await sha256Hex(bytes)
      const verified = codeHash === hash
      if (!verified) issues.push('CONTRACT_MISMATCH')
      contracts.push({
        ...actual,
        hash,
        codeHash,
        byteLength: bytes.length,
        codeLiveUntil: code.liveUntil,
        verified,
        reason: verified ? null : 'WASM bytecode digest mismatch',
      })
    } catch {
      contracts.push({ ...base, reason: 'Missing, expired or invalid contract entry' })
    }
  }

  // 2. Check balance simulation + token.balance persistent entry (fail closed if balance() is missing/error/restore)
  let balanceStroops: string | null = null
  let simBalanceVal: bigint | null = null
  if (!simBalance) {
    if (snapshot) issues.push('BALANCE_SIM_MISSING')
  } else if (simBalance.restorePreamble) {
    issues.push('RESTORE_REQUIRED')
  } else if (!simBalance.error) {
    try {
      const rawBal = simulationValue(simBalance)
      if (typeof rawBal === 'bigint' && rawBal >= 0n) {
        simBalanceVal = rawBal
      } else {
        issues.push('BALANCE_SIM_INVALID')
      }
    } catch {
      issues.push('BALANCE_SIM_INVALID')
    }
  } else {
    issues.push('BALANCE_SIM_ERROR')
  }

  let tokenBalanceOk = false
  if (snapshot) {
    try {
      const balKey = keys.get('token.balance')!
      if (balKey.type !== 'contractData') throw new Error('Expected contractData key')
      const { entry } = readPersistentContractData(
        snapshot,
        balKey.toXDR('base64'),
        d.token,
        balKey.contractData.key,
        checkLedger
      )
      const nativeBal = scValToNative(entry.val) as { amount?: unknown; authorized?: unknown }
      if (
        typeof nativeBal?.amount === 'bigint' &&
        nativeBal.amount >= 0n &&
        nativeBal.authorized === true
      ) {
        if (simBalanceVal === null) {
          balanceStroops = null
        } else if (simBalanceVal !== nativeBal.amount) {
          issues.push('BALANCE_MISMATCH')
        } else {
          tokenBalanceOk = true
          balanceStroops = simBalanceVal.toString()
        }
      } else {
        issues.push('TOKEN_BALANCE_INVALID')
      }
    } catch {
      issues.push('TOKEN_BALANCE_MISSING')
    }
  }

  // 3. Check 3 account binding keys: account.rule, account.policy, account.signer
  let accountBindingOk = false
  if (snapshot) {
    try {
      const ruleKey = keys.get('account.rule')!
      const polKey = keys.get('account.policy')!
      const sigKey = keys.get('account.signer')!
      if (ruleKey.type !== 'contractData' || polKey.type !== 'contractData' || sigKey.type !== 'contractData') {
        throw new Error('Expected contractData keys')
      }

      const { entry: ruleEntry } = readPersistentContractData(
        snapshot,
        ruleKey.toXDR('base64'),
        d.account,
        ruleKey.contractData.key,
        checkLedger
      )
      const ruleVal = scValToNative(ruleEntry.val) as {
        context_type?: unknown
        policy_ids?: unknown
        signer_ids?: unknown
        valid_until?: unknown
      }
      const isDefaultContext =
        (Array.isArray(ruleVal?.context_type) && ruleVal.context_type[0] === 'Default') ||
        ruleVal?.context_type === 'Default'
      const ruleValid =
        isDefaultContext &&
        Array.isArray(ruleVal?.policy_ids) &&
        ruleVal.policy_ids.length === 1 &&
        ruleVal.policy_ids[0] === d.ruleId &&
        Array.isArray(ruleVal?.signer_ids) &&
        ruleVal.signer_ids.length === 1 &&
        ruleVal.signer_ids[0] === 0 &&
        (ruleVal?.valid_until === null || ruleVal?.valid_until === undefined)

      const { entry: polEntry } = readPersistentContractData(
        snapshot,
        polKey.toXDR('base64'),
        d.account,
        polKey.contractData.key,
        checkLedger
      )
      const polVal = scValToNative(polEntry.val) as { policy?: unknown; count?: unknown }
      const polValid = polVal?.policy === d.policy && Number(polVal?.count ?? 0) >= 1

      const { entry: sigEntry } = readPersistentContractData(
        snapshot,
        sigKey.toXDR('base64'),
        d.account,
        sigKey.contractData.key,
        checkLedger
      )
      const sigVal = scValToNative(sigEntry.val) as { signer?: unknown; count?: unknown }
      const expectedAgentHex = hex(new Uint8Array(Keypair.fromPublicKey(d.agent).rawPublicKey()))
      const signerTuple = Array.isArray(sigVal?.signer) ? sigVal.signer : null
      const signerKeyHex =
        signerTuple && signerTuple[2] instanceof Uint8Array
          ? hex(signerTuple[2])
          : typeof signerTuple?.[2] === 'string'
            ? signerTuple[2]
            : null
      const sigValid =
        signerTuple !== null &&
        signerTuple.length === 3 &&
        signerTuple[0] === 'External' &&
        signerTuple[1] === d.verifier &&
        signerKeyHex === expectedAgentHex &&
        Number(sigVal?.count ?? 0) >= 1

      if (ruleValid && polValid && sigValid) {
        accountBindingOk = true
      } else {
        issues.push('ACCOUNT_BINDING_MISMATCH')
      }
    } catch {
      issues.push('ACCOUNT_BINDING_MISSING')
    }
  }

  // 4. Check policy.state + state() simulation + exact (simLedger - period, simLedger] bucket math
  const policyBase: PolicyCheck = {
    account: d.account,
    address: d.policy,
    ruleId: d.ruleId,
    liveUntil: null,
    ledger: null,
    verified: false,
    reason: null,
    state: null,
  }

  let policy: PolicyCheck
  if (!snapshot || !simState || simState.error || simState.restorePreamble) {
    if (simState?.restorePreamble) issues.push('RESTORE_REQUIRED')
    else if (snapshot && !simState) issues.push('STATE_SIM_MISSING')
    else if (snapshot && simState?.error) issues.push('STATE_SIM_ERROR')
    policy = {
      ...policyBase,
      reason: simState?.restorePreamble
        ? 'Policy storage requires restoration'
        : 'Policy RPC unavailable',
    }
  } else {
    try {
      const stateKey = keys.get('policy.state')!
      if (stateKey.type !== 'contractData') throw new Error('Expected contractData key')
      const { entry, liveUntil } = readPersistentContractData(
        snapshot,
        stateKey.toXDR('base64'),
        d.policy,
        stateKey.contractData.key,
        checkLedger
      )
      const stored = scValToNative(entry.val) as PolicyStorage
      const live = simulationValue(simState) as PolicyStorage
      const cfg = stored.config

      let total = 0n
      let spent = 0n
      const active: Record<string, bigint> = {}
      for (const [at, amount] of Object.entries(stored.buckets)) {
        if (!/^\d+$/.test(at) || Number(at) > snapshot.latestLedger || typeof amount !== 'bigint' || amount <= 0n) {
          throw new Error('Malformed spend bucket')
        }
        total += amount
        if (Number(at) <= simState.latestLedger && simState.latestLedger - Number(at) < cfg.period_ledgers) {
          spent += amount
          active[at] = amount
        }
      }

      const stateSummary: PolicyStateSummary = {
        cfo: cfg.cfo,
        token: cfg.token,
        merchants: cfg.allowed_merchants,
        periodLedgers: cfg.period_ledgers,
        maxPerTx: String(cfg.max_per_tx),
        rollingLimit: String(cfg.rolling_limit),
        frozen: stored.frozen,
        storedSpent: String(stored.spent),
        spent: String(spent),
        remaining: String(cfg.rolling_limit > spent ? cfg.rolling_limit - spent : 0n),
        balanceStroops,
      }

      const consistent =
        typeof stored.frozen === 'boolean' &&
        stored.frozen === live.frozen &&
        stored.spent === total &&
        live.spent === spent &&
        Object.keys(active).length === Object.keys(live.buckets).length &&
        Object.entries(active).every(([k, v]) => live.buckets[k] === v) &&
        cfg.cfo === live.config.cfo &&
        cfg.token === live.config.token &&
        cfg.max_per_tx === live.config.max_per_tx &&
        cfg.rolling_limit === live.config.rolling_limit &&
        cfg.period_ledgers === live.config.period_ledgers &&
        JSON.stringify(cfg.allowed_merchants) === JSON.stringify(live.config.allowed_merchants)

      const expected =
        cfg.cfo === d.cfo &&
        cfg.token === d.token &&
        cfg.period_ledgers === 120 &&
        cfg.max_per_tx === 5_000_000n &&
        cfg.rolling_limit === 50_000_000n &&
        cfg.allowed_merchants.length === 1 &&
        cfg.allowed_merchants[0] === d.merchant &&
        !stored.frozen

      const reason = !consistent
        ? 'Storage and state() differ. Recheck the latest ledger.'
        : !expected
          ? 'Live policy differs from the published baseline'
          : !accountBindingOk
            ? 'Smart account rule, policy, or signer binding check failed'
            : !tokenBalanceOk
              ? 'Token balance entry missing or inconsistent with balance()'
              : null

      if (!expected && consistent) issues.push('POLICY_MISMATCH')
      policy = {
        ...policyBase,
        state: stateSummary,
        liveUntil,
        ledger: simState.latestLedger,
        verified: reason === null,
        reason,
      }
    } catch {
      policy = { ...policyBase, reason: 'Missing, expired or invalid policy data' }
    }
  }

  return {
    contracts,
    policy,
    dependencies,
    accountBindingOk,
    tokenBalanceOk,
    balanceStroops,
    issues,
  }
}
