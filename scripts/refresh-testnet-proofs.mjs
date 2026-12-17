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
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk'
import defaultDeployment from '../deployments/testnet.json' with { type: 'json' }
import {
  EXPECTED_PROTOCOL_VERSION,
  TESTNET_HORIZON,
  TESTNET_RPC,
  parseCanonicalInt,
  readHorizon,
  readRpc,
} from '../packages/testnet-rpc/client.ts'
import { buildArchivalConfigKey, buildKeys, deriveLifetimes } from '../packages/testnet-rpc/liveness.ts'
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
      if (seen.has(a)) return { error: `Duplicate flag: ${a}` }
      seen.add(a)
      freshSix = true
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
  if (Number(net.protocolVersion) !== EXPECTED_PROTOCOL_VERSION) {
    throw new Error(`UNSUPPORTED_PROTOCOL: expected ${EXPECTED_PROTOCOL_VERSION}, got ${net.protocolVersion}`)
  }

  const keysMap = buildKeys(d)
  const configKey = buildArchivalConfigKey()
  const configKeyB64 = configKey.toXDR('base64')
  const encodedKeys = [...Array.from(keysMap.values()).map((k) => k.toXDR('base64')), configKeyB64]

  const snapshot = await readRpc('getLedgerEntries', { keys: encodedKeys }, rpcCtx)
  const archival = parseArchivalConfig(snapshot.entries, configKeyB64)

  if (opts.mode === 'extend') {
    if (!(0 < opts.below && opts.below < opts.extendTo && opts.extendTo < archival.maxEntryTTL)) {
      throw new Error(
        `TTL bounds invalid: require 0 < below(${opts.below}) < extendTo(${opts.extendTo}) < maxEntryTTL(${archival.maxEntryTTL})`
      )
    }
  }

  const targetAt = computeTargetAt(nowFn())
  const lifetimes = deriveLifetimes(
    keysMap,
    snapshot.entries,
    snapshot.latestLedger,
    null,
    targetAt
  )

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

  if (opts.mode === 'restore') {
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
      reason: archived.length > 0 ? 'ARCHIVED_KEYS_REQUIRE_RESTORE' : 'AMBIGUOUS_MISSING_KEYS',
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
  if (expected.availableBalanceStroops !== undefined && feeStroops > expected.availableBalanceStroops) {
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
  const phrase = expectedConfirmationPhrase(plan)
  const answer = tty.prompt
    ? await tty.prompt(`Type "${phrase}" to approve signing and submitting: `)
    : await (async () => {
        const rl = createInterface({ input: process.stdin, output: process.stdout })
        try {
          return await rl.question(`Type "${phrase}" to approve signing and submitting: `)
        } finally {
          rl.close()
        }
      })()

  if (answer === null || answer === undefined || answer.trim() !== phrase) {
    return { approved: false, reason: 'CONFIRMATION_MISMATCH', exitCode: 4 }
  }

  const nowFn = tty.now ?? (() => Date.now())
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

  if (plan.expiresAt && (Date.parse(plan.expiresAt) - nowFn()) / 1000 < MIN_APPROVAL_REMAINING_SECONDS) {
    throw new Error('PLAN_EXPIRED_REAPPROVE')
  }

  const release = acquireLock(lockPath)
  try {
    // Check live sequence before signing so stale sequence never signs/submits
    if (opts.checkLiveAccount !== false) {
      const liveAcc = await server.getAccount(plan.source)
      if (liveAcc.sequenceNumber() !== plan.sequence) {
        throw new Error('STALE_SEQUENCE_REAPPROVE')
      }
    }

    // Load signer strictly AFTER approval & lock acquisition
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

    // Record pre-submission journal entry BEFORE signing/sending!
    const preRecord = {
      txHash: plan.txHash,
      op: plan.op,
      network: plan.network,
      source: plan.source,
      sequence: plan.sequence,
      feeStroops: plan.feeStroops,
      maxFeeStroops: plan.maxFeeStroops,
      keys: plan.keys,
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
      writeJournal(journalPath, { ...preRecord, status: 'PENDING_RECONCILIATION' })
      return { status: 'PENDING_RECONCILIATION', txHash: plan.txHash, reason: err instanceof Error ? err.message : 'SEND_ERROR' }
    }

    if (sent.hash && sent.hash !== plan.txHash) {
      writeJournal(journalPath, { ...preRecord, status: 'HASH_MISMATCH', returnedHash: sent.hash })
      throw new Error('SUBMITTED_HASH_MISMATCH')
    }
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
      writeJournal(journalPath, { ...preRecord, status: 'REJECTED', rpcStatus: sent.status })
      return { status: 'REJECTED', txHash: plan.txHash, rpcStatus: sent.status }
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
      const settled = {
        ...baseRecord,
        txHash,
        status: tx.status,
        ledger: tx.ledger ?? null,
        settledAt: new Date(nowFn()).toISOString(),
      }
      if (journalPath) writeJournal(journalPath, settled)
      return { status: tx.status, txHash, ledger: tx.ledger ?? null, tx }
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
  const rpcCtx = {
    rpcUrl: opts.rpcUrl ?? TESTNET_RPC,
    fetch: opts.fetch,
    now: opts.now,
    signal: opts.signal,
  }
  const tx = await readRpc('getTransaction', { hash: txHash }, rpcCtx)
  if (tx.status !== 'SUCCESS' || tx.txHash !== txHash || !parseCanonicalInt(tx.ledger)) {
    return { verified: false, reason: `TX_NOT_SUCCESS:${tx.status}` }
  }
  const inclusionLedger = Number(tx.ledger)
  const keysMap = buildKeys(d)
  const encodedKeys = Array.from(keysMap.values()).map((k) => k.toXDR('base64'))
  const snap = await readRpc('getLedgerEntries', { keys: encodedKeys }, rpcCtx)
  if (snap.latestLedger < inclusionLedger) {
    return { verified: false, reason: 'SNAPSHOT_BEFORE_INCLUSION' }
  }

  const afterLifetimes = new Map(
    deriveLifetimes(keysMap, snap.entries, snap.latestLedger, null, computeTargetAt((opts.now ?? Date.now)())).map(
      (l) => [l.id, l]
    )
  )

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
      if (beforeLife?.liveUntil !== null && beforeLife?.liveUntil !== undefined && after.liveUntil < beforeLife.liveUntil) {
        return { verified: false, reason: `OTHER_KEY_DECREASED:${id}` }
      }
    }
  }
  return { verified: true, reason: null, inclusionLedger, latestLedger: snap.latestLedger, afterLifetimes }
}

async function runCli() {
  const parsed = parseRefreshArgs(process.argv.slice(2))
  if (parsed.error) {
    console.error(`Usage error: ${parsed.error}`)
    process.exit(64)
  }

  if (parsed.mode === 'resume') {
    const journalPath = resolve('.local/refresh-journal.json')
    if (!existsSync(journalPath)) {
      console.error('No pending journal found at .local/refresh-journal.json')
      process.exit(1)
    }
    const existing = JSON.parse(readFileSync(journalPath, 'utf8'))
    if (existing.txHash !== parsed.resumeHash) {
      console.error(`Journal txHash (${existing.txHash}) does not match --resume ${parsed.resumeHash}`)
      process.exit(1)
    }
    const res = await pollTransactionHash(parsed.resumeHash, {
      server: new rpc.Server(TESTNET_RPC),
      journalPath,
      baseRecord: existing,
      nowFn: () => Date.now(),
      sleepFn: (ms) => new Promise((r) => setTimeout(r, ms)),
    })
    console.log(JSON.stringify(res, null, 2))
    process.exit(res.status === 'SUCCESS' ? 0 : 1)
  }

  const plan = await planRefresh(parsed)
  if (plan.status === 'NOOP') {
    console.log(JSON.stringify({ status: 'NOOP', reason: plan.reason, ledger: plan.ledger }, null, 2))
    return
  }
  if (plan.status === 'HOLD') {
    console.error(JSON.stringify({ status: 'HOLD', reason: plan.reason, archived: plan.archived?.length, ambiguous: plan.ambiguous?.length }, null, 2))
    process.exit(2)
  }

  if (parsed.mode === 'extend' || parsed.mode === 'restore') {
    const hAcc = await readHorizon(`/accounts/${defaultDeployment.cfo}`).catch(() => null)
    const availableBalanceStroops = hAcc ? computeAvailableBalanceStroops(hAcc) : undefined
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

    const { preparedTx: _omit, ...printable } = prepared
    console.log(JSON.stringify({ status: parsed.apply ? 'AWAITING_APPROVAL' : 'PLAN', ...printable }, null, 2))
    if (!parsed.apply) return

    const approval = await confirmPlan(prepared)
    if (!approval.approved) {
      console.error(`Aborted without signing: ${approval.reason}`)
      process.exit(approval.exitCode)
    }
    const outcome = await commitPrepared(prepared)
    console.log(JSON.stringify(outcome, null, 2))
    if (outcome.status !== 'SUCCESS') process.exit(1)
    if (parsed.mode === 'extend') {
      const verified = await verifyExtension(outcome.txHash, { ...plan, ...prepared })
      console.log(JSON.stringify(verified, null, 2))
      if (!verified.verified) process.exit(1)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli()
}
