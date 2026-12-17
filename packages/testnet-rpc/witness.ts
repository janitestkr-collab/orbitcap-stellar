// Pure offline Stellar XDR witness verifier (zero node:* imports).
// Verifies ledger headers, TransactionResultSet hashes, CFO & V2 agent signatures,
// invocation roots, CAP-0046-08/CAP-0067 success preimages, state transitions, and policy diagnostics.
import {
  Address,
  Keypair,
  Networks,
  Transaction,
  buildAuthorizationEntryPreimage,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk/base'
import type { Deployment } from '../mpp-adapter/network.ts'
import {
  EXPECTED_CODES,
  PROOF_KEYS,
  isHex64,
  isSafePositiveInt,
  type Key,
  type PublicInvocation,
} from './report.ts'

export const MAX_WITNESS_BYTES = 2 * 1024 * 1024 // 2 MiB

export const hex = (bytes: Uint8Array | { value: Uint8Array }): string => {
  const arr = bytes instanceof Uint8Array ? bytes : bytes.value
  return Array.from(arr, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function asBytes(value: Uint8Array | { value: Uint8Array }): Uint8Array {
  return value instanceof Uint8Array ? value : value.value
}

export async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return new Uint8Array(digest)
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await sha256Bytes(bytes))
}

export async function verifyEd25519(
  publicKeyStr: string,
  message: Uint8Array,
  signature: Uint8Array
): Promise<boolean | null> {
  if (signature.byteLength !== 64) return false
  const rawPub = Keypair.fromPublicKey(publicKeyStr).rawPublicKey()
  const pubCopy = new Uint8Array(rawPub.byteLength)
  pubCopy.set(rawPub)
  const sigCopy = new Uint8Array(signature.byteLength)
  sigCopy.set(signature)
  const msgCopy = new Uint8Array(message.byteLength)
  msgCopy.set(message)
  try {
    const key = await crypto.subtle.importKey('raw', pubCopy, { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify('Ed25519', key, sigCopy, msgCopy)
  } catch (err) {
    // Do not hide uncertainty if the host runtime lacks WebCrypto Ed25519.
    if (err instanceof Error && (err.name === 'NotSupportedError' || /Ed25519/i.test(err.message))) {
      return null
    }
    return false
  }
}

export interface WitnessRow {
  key: Key
  hash: string
  ledger: number
  position: number
  envelopeXdr: string
  resultXdr: string
  resultMetaXdr: string
  headerXdr: string
  resultSetXdr: string
}

export interface WitnessBundle {
  schema: 'orbitcap.witness/v1'
  network: 'testnet'
  rows: WitnessRow[]
}

export interface ProofHeaderPin {
  key: Key
  hash: string
  ledger: number
  headerHash: string
}

export interface ProofPins {
  schema: 'orbitcap.pins/v1'
  network: 'testnet'
  manifestId: string
  witnessSha256: string
  headers: ProofHeaderPin[]
  allowedReceiptRef: string
}

export interface DecodedCall {
  key: Key
  hash: string
  ledger: number
  sequence: string
  cfoSignature: boolean | null
  agentSignature: boolean | null
  rootHash: string
  rootXdrBytes: Uint8Array
  invocation: PublicInvocation
  minTime: bigint | null
  maxTime: bigint | null
}

export interface ResultCheck {
  ok: boolean
  reason: string | null
  headerHash: string | null
  txSetResultHash: string | null
  closeTimeSec: number | null
  feeStroops: string | null
  txResultIndex: number | null
  status: 'SUCCESS' | 'FAILED' | null
  successReturnHash: string | null
}

export interface MetaCheck {
  ok: boolean
  reason: string | null
  code: number | null
  codes: Set<number>
  committedEvent: boolean
}

export interface DeploymentWithProofs extends Deployment {
  accountHash?: string
  policyHash?: string
  proofs: Record<
    Key,
    {
      hash: string
      ledger: number
      status: string
      code?: number
      error?: string
      delta?: string
      mode?: string
      receipt?: { method: string; reference: string; status: string; timestamp: string }
      quote?: { ledger: number; closeTime: string; network: string }
    }
  >
}

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const TOP_KEYS = ['schema', 'network', 'rows'] as const
const ROW_KEYS = [
  'key',
  'hash',
  'ledger',
  'position',
  'envelopeXdr',
  'resultXdr',
  'resultMetaXdr',
  'headerXdr',
  'resultSetXdr',
] as const

function isCanonicalBase64(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length % 4 === 0 && CANONICAL_BASE64_RE.test(s)
}

// Reject duplicate object keys anywhere in a JSON string (strict parser guard).
function assertNoDuplicateJsonKeys(text: string): void {
  let i = 0
  const len = text.length
  const skipWs = () => {
    while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i++
  }
  const parseString = (): string => {
    if (text[i] !== '"') throw new Error('JSON_SYNTAX')
    i++
    let out = ''
    while (i < len) {
      const ch = text[i++]
      if (ch === '"') return out
      if (ch === '\\') {
        const esc = text[i++]
        if (esc === 'u') {
          const hexCode = text.slice(i, i + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hexCode)) throw new Error('JSON_SYNTAX')
          out += String.fromCharCode(parseInt(hexCode, 16))
          i += 4
        } else {
          out += esc
        }
      } else {
        out += ch
      }
    }
    throw new Error('JSON_SYNTAX')
  }
  const parseValue = (): void => {
    skipWs()
    const ch = text[i]
    if (ch === '{') {
      i++
      skipWs()
      const seen = new Set<string>()
      if (text[i] === '}') {
        i++
        return
      }
      while (i < len) {
        skipWs()
        const key = parseString()
        if (seen.has(key)) throw new Error(`DUPLICATE_JSON_KEY:${key}`)
        seen.add(key)
        skipWs()
        if (text[i] !== ':') throw new Error('JSON_SYNTAX')
        i++
        parseValue()
        skipWs()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === '}') {
          i++
          return
        }
        throw new Error('JSON_SYNTAX')
      }
      throw new Error('JSON_SYNTAX')
    }
    if (ch === '[') {
      i++
      skipWs()
      if (text[i] === ']') {
        i++
        return
      }
      while (i < len) {
        parseValue()
        skipWs()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i] === ']') {
          i++
          return
        }
        throw new Error('JSON_SYNTAX')
      }
      throw new Error('JSON_SYNTAX')
    }
    if (ch === '"') {
      parseString()
      return
    }
    while (i < len && !',}] \t\r\n'.includes(text[i])) i++
  }
  parseValue()
  skipWs()
  if (i !== len) throw new Error('JSON_TRAILING_DATA')
}

export function serializeWitnessCanonical(bundle: WitnessBundle): string {
  const orderedRows = bundle.rows.map((r) => ({
    key: r.key,
    hash: r.hash,
    ledger: r.ledger,
    position: r.position,
    envelopeXdr: r.envelopeXdr,
    resultXdr: r.resultXdr,
    resultMetaXdr: r.resultMetaXdr,
    headerXdr: r.headerXdr,
    resultSetXdr: r.resultSetXdr,
  }))
  return JSON.stringify({
    schema: bundle.schema,
    network: bundle.network,
    rows: orderedRows,
  })
}

export function validatePins(pins: ProofPins, d: DeploymentWithProofs): void {
  if (!pins || typeof pins !== 'object') throw new Error('PIN_MISMATCH: invalid pins')
  if (pins.schema !== 'orbitcap.pins/v1' || pins.network !== 'testnet') {
    throw new Error('PIN_MISMATCH: invalid pin schema/network')
  }
  if (!pins.manifestId || typeof pins.manifestId !== 'string') {
    throw new Error('PIN_MISMATCH: missing manifestId')
  }
  if (!isHex64(pins.witnessSha256)) {
    throw new Error('PIN_MISMATCH: invalid witnessSha256')
  }
  if (!Array.isArray(pins.headers) || pins.headers.length !== PROOF_KEYS.length) {
    throw new Error('PIN_MISMATCH: expected 6 header pins')
  }
  for (let i = 0; i < PROOF_KEYS.length; i++) {
    const k = PROOF_KEYS[i]
    const pin = pins.headers[i]
    const m = d.proofs[k]
    if (
      !pin ||
      pin.key !== k ||
      !isHex64(pin.hash) ||
      !isHex64(pin.headerHash) ||
      !isSafePositiveInt(pin.ledger) ||
      !m ||
      pin.hash !== m.hash ||
      pin.ledger !== m.ledger
    ) {
      throw new Error(`PIN_MISMATCH: header pin mismatch for ${k}`)
    }
  }
  if (pins.allowedReceiptRef !== d.proofs.allowed.hash) {
    throw new Error('PIN_MISMATCH: allowedReceiptRef mismatch')
  }
}

export async function parseWitness(
  bytesInput: Uint8Array | string,
  pins: ProofPins,
  d: DeploymentWithProofs
): Promise<{ witness: WitnessBundle; sha256: string }> {
  validatePins(pins, d)
  const bytes = typeof bytesInput === 'string' ? new TextEncoder().encode(bytesInput) : bytesInput
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_WITNESS_BYTES) {
    throw new Error('WITNESS_SIZE_INVALID')
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error('WITNESS_BOM_FORBIDDEN')
  }
  if (bytes[bytes.byteLength - 1] === 0x0a || bytes[bytes.byteLength - 1] === 0x0d) {
    throw new Error('WITNESS_TRAILING_NEWLINE')
  }

  const actualSha = await sha256Hex(bytes)
  if (actualSha !== pins.witnessSha256) {
    throw new Error('WITNESS_SHA_MISMATCH')
  }

  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  assertNoDuplicateJsonKeys(text)
  const parsed = JSON.parse(text) as Record<string, unknown>
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('WITNESS_SCHEMA_INVALID')
  }
  const topKeys = Object.keys(parsed)
  if (topKeys.length !== TOP_KEYS.length || topKeys.some((k, idx) => k !== TOP_KEYS[idx])) {
    throw new Error('WITNESS_SCHEMA_KEYS')
  }
  if (parsed.schema !== 'orbitcap.witness/v1' || parsed.network !== 'testnet') {
    throw new Error('WITNESS_SCHEMA_INVALID')
  }
  if (!Array.isArray(parsed.rows) || parsed.rows.length !== PROOF_KEYS.length) {
    throw new Error('WITNESS_ROWS_INVALID')
  }

  const rows: WitnessRow[] = []
  for (let i = 0; i < PROOF_KEYS.length; i++) {
    const raw = parsed.rows[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`WITNESS_ROW_INVALID:${i}`)
    }
    const r = raw as Record<string, unknown>
    const rKeys = Object.keys(r)
    if (rKeys.length !== ROW_KEYS.length || rKeys.some((k, idx) => k !== ROW_KEYS[idx])) {
      throw new Error(`WITNESS_ROW_KEYS:${i}`)
    }
    const expectedKey = PROOF_KEYS[i]
    const pin = pins.headers[i]
    if (r.key !== expectedKey) throw new Error(`WITNESS_ROW_ORDER:${i}`)
    if (!isHex64(r.hash) || r.hash !== pin.hash) throw new Error(`WITNESS_HASH_MISMATCH:${expectedKey}`)
    if (!isSafePositiveInt(r.ledger) || r.ledger !== pin.ledger) {
      throw new Error(`WITNESS_LEDGER_MISMATCH:${expectedKey}`)
    }
    if (!isSafePositiveInt(r.position)) throw new Error(`WITNESS_POSITION_INVALID:${expectedKey}`)
    for (const f of ['envelopeXdr', 'resultXdr', 'resultMetaXdr', 'headerXdr', 'resultSetXdr'] as const) {
      if (!isCanonicalBase64(r[f])) throw new Error(`WITNESS_BASE64_INVALID:${expectedKey}:${f}`)
    }
    rows.push(r as unknown as WitnessRow)
  }

  const witness: WitnessBundle = { schema: 'orbitcap.witness/v1', network: 'testnet', rows }
  if (serializeWitnessCanonical(witness) !== text) {
    throw new Error('WITNESS_NOT_CANONICAL')
  }
  return { witness, sha256: actualSha }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function extractV2AgentSignature(
  sigVal: xdr.ScVal,
  d: Deployment
): { signatureBytes: Uint8Array; ruleIds: number[] } {
  if (sigVal.type !== 'scvMap' || !sigVal.map) {
    throw new Error('AUTH_SIGNATURE_SHAPE')
  }
  let ruleIdsVal: xdr.ScVal | null = null
  let signersVal: xdr.ScVal | null = null
  for (const entry of sigVal.map) {
    if (entry.key.type !== 'scvSymbol') throw new Error('AUTH_SIGNATURE_KEY')
    const name = entry.key.sym.toString()
    if (name === 'context_rule_ids') ruleIdsVal = entry.val
    else if (name === 'signers') signersVal = entry.val
    else throw new Error('AUTH_SIGNATURE_EXTRA_FIELD')
  }
  if (!ruleIdsVal || ruleIdsVal.type !== 'scvVec' || !ruleIdsVal.vec) {
    throw new Error('AUTH_RULE_IDS_MISSING')
  }
  const ruleIds = ruleIdsVal.vec.map((v) => {
    if (v.type !== 'scvU32') throw new Error('AUTH_RULE_ID_TYPE')
    return Number(v.u32)
  })
  if (ruleIds.length !== 1 || ruleIds[0] !== d.ruleId) {
    throw new Error('AUTH_RULE_ID_MISMATCH')
  }

  if (!signersVal || signersVal.type !== 'scvMap' || !signersVal.map || signersVal.map.length !== 1) {
    throw new Error('AUTH_SIGNERS_COUNT')
  }
  const [signerEntry] = signersVal.map
  if (signerEntry.key.type !== 'scvVec' || !signerEntry.key.vec || signerEntry.key.vec.length !== 3) {
    throw new Error('AUTH_SIGNER_KEY_SHAPE')
  }
  const [kindVal, verifierVal, pubVal] = signerEntry.key.vec
  if (
    kindVal.type !== 'scvSymbol' ||
    kindVal.sym.toString() !== 'External' ||
    verifierVal.type !== 'scvAddress' ||
    Address.fromScAddress(verifierVal.address).toString() !== d.verifier ||
    pubVal.type !== 'scvBytes'
  ) {
    throw new Error('AUTH_SIGNER_MISMATCH')
  }
  const expectedAgentRaw = Keypair.fromPublicKey(d.agent).rawPublicKey()
  if (!bytesEqual(asBytes(pubVal.bytes), new Uint8Array(expectedAgentRaw))) {
    throw new Error('AUTH_AGENT_KEY_MISMATCH')
  }
  if (signerEntry.val.type !== 'scvBytes' || asBytes(signerEntry.val.bytes).byteLength !== 64) {
    throw new Error('AUTH_SIGNATURE_LENGTH')
  }
  return { signatureBytes: new Uint8Array(asBytes(signerEntry.val.bytes)), ruleIds }
}

export async function computePreimageV1AuthDigest(
  entry: xdr.SorobanAuthorizationEntry,
  accountId: string,
  expiration: number,
  ruleIds: number[],
  networkPassphrase = Networks.TESTNET
): Promise<Uint8Array> {
  const preimage = buildAuthorizationEntryPreimage(entry, expiration, networkPassphrase)
  const signaturePayload = await sha256Bytes(preimage.toXDR())
  const digestStruct = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('account'),
      val: xdr.ScVal.scvAddress(new Address(accountId).toScAddress()),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('context_rule_ids'),
      val: xdr.ScVal.scvVec(ruleIds.map((id) => xdr.ScVal.scvU32(id))),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('signature_payload'),
      val: xdr.ScVal.scvBytes(signaturePayload),
    }),
  ])
  return sha256Bytes(digestStruct.toXDR())
}

export async function checkEnvelope(
  row: Pick<WitnessRow, 'key' | 'hash' | 'ledger' | 'envelopeXdr'>,
  d: Deployment,
  opts: { closeTimeSec?: number | null } = {}
): Promise<DecodedCall> {
  if (!isCanonicalBase64(row.envelopeXdr)) throw new Error('ENVELOPE_BASE64_INVALID')
  const env = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, 'base64')
  if (env.toXDR('base64') !== row.envelopeXdr) throw new Error('ENVELOPE_NON_CANONICAL')
  if (env.type !== 'envelopeTypeTx') throw new Error('ENVELOPE_FEE_BUMP_OR_V0_FORBIDDEN')

  const tx = new Transaction(row.envelopeXdr, Networks.TESTNET)
  const txHashBytes = tx.hash()
  const txHashHex = hex(txHashBytes)
  if (txHashHex !== row.hash) throw new Error('TX_HASH_MISMATCH')
  if (tx.source !== d.cfo) throw new Error('TX_SOURCE_MISMATCH')
  if (tx.memo.type !== 'none') throw new Error('TX_MEMO_FORBIDDEN')
  if (tx.operations.length !== 1) throw new Error('TX_OP_COUNT_INVALID')

  const [op] = tx.operations
  if (op.source !== undefined) throw new Error('TX_OP_SOURCE_FORBIDDEN')
  if (op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('TX_OP_TYPE_INVALID')
  }

  // Timebounds check against ledger close time when available
  const tb = tx.timeBounds
  const minTime = tb?.minTime && tb.minTime !== '0' ? BigInt(tb.minTime) : null
  const maxTime = tb?.maxTime && tb.maxTime !== '0' ? BigInt(tb.maxTime) : null
  if (opts.closeTimeSec !== undefined && opts.closeTimeSec !== null) {
    const close = BigInt(opts.closeTimeSec)
    if (minTime !== null && close < minTime) throw new Error('TX_BEFORE_MIN_TIME')
    if (maxTime !== null && close > maxTime) throw new Error('TX_AFTER_MAX_TIME')
  }

  // CFO decorated signature check
  if (tx.signatures.length !== 1) throw new Error('CFO_SIG_COUNT_INVALID')
  const [decorated] = tx.signatures
  const expectedHint = Keypair.fromPublicKey(d.cfo).signatureHint()
  if (!bytesEqual(asBytes(decorated.hint), new Uint8Array(expectedHint))) {
    throw new Error('CFO_SIG_HINT_MISMATCH')
  }
  const cfoSignature = await verifyEd25519(d.cfo, txHashBytes, asBytes(decorated.signature))
  if (cfoSignature === false) throw new Error('CFO_SIGNATURE_INVALID')

  // Auth & contract invocation check
  if (!op.auth || op.auth.length !== 1) throw new Error('AUTH_COUNT_INVALID')
  const [entry] = op.auth
  const root = entry.rootInvocation
  const call = op.func.value
  if (
    root.subInvocations.length !== 0 ||
    root.function.type !== 'sorobanAuthorizedFunctionTypeContractFn' ||
    root.function.value.toXDR('base64') !== call.toXDR('base64')
  ) {
    throw new Error('AUTH_ROOT_MISMATCH')
  }

  const rootXdrBytes = new Uint8Array(root.toXDR())
  const rootHash = await sha256Hex(rootXdrBytes)
  const contract = Address.fromScAddress(call.contractAddress).toString()
  const fn = call.functionName.toString()
  const args = call.args.map((v) => scValToNative(v))

  if (row.key === 'freeze' || row.key === 'unfreeze') {
    if (entry.credentials.type !== 'sorobanCredentialsSourceAccount') {
      throw new Error('CONTROL_AUTH_MUST_BE_SOURCE_ACCOUNT')
    }
    if (
      contract !== d.policy ||
      fn !== `${row.key}_agent` ||
      args.length !== 2 ||
      args[0] !== d.account ||
      args[1] !== d.ruleId
    ) {
      throw new Error('CONTROL_INVOCATION_MISMATCH')
    }
    return {
      key: row.key,
      hash: txHashHex,
      ledger: row.ledger,
      sequence: tx.sequence,
      cfoSignature,
      agentSignature: null,
      rootHash,
      rootXdrBytes,
      invocation: { contract, fn, account: d.account, ruleId: d.ruleId },
      minTime,
      maxTime,
    }
  }

  // Payment calls: allowed, rogue, over, postFreeze
  const expectedTo = row.key === 'rogue' ? d.rogue : d.merchant
  const expectedAmount = row.key === 'over' ? 5_000_001n : 1_000_000n
  const [from, to, amount] = args
  if (
    contract !== d.token ||
    fn !== 'transfer' ||
    args.length !== 3 ||
    from !== d.account ||
    to !== expectedTo ||
    amount !== expectedAmount
  ) {
    throw new Error('PAYMENT_INVOCATION_MISMATCH')
  }
  if (entry.credentials.type !== 'sorobanCredentialsAddressV2') {
    throw new Error('PAYMENT_AUTH_MUST_BE_V2')
  }
  const addrV2 = entry.credentials.addressV2
  if (Address.fromScAddress(addrV2.address).toString() !== d.account) {
    throw new Error('PAYMENT_AUTH_ADDRESS_MISMATCH')
  }
  // Compare expiration against the transaction's inclusion ledger (never current wall ledger).
  if (addrV2.signatureExpirationLedger < row.ledger) {
    throw new Error('PAYMENT_AUTH_EXPIRED_AT_INCLUSION')
  }

  const { signatureBytes, ruleIds } = extractV2AgentSignature(addrV2.signature, d)
  const digest = await computePreimageV1AuthDigest(
    entry,
    d.account,
    addrV2.signatureExpirationLedger,
    ruleIds,
    Networks.TESTNET
  )
  const agentSignature = await verifyEd25519(d.agent, digest, signatureBytes)
  if (agentSignature === false) throw new Error('AGENT_SIGNATURE_INVALID')

  return {
    key: row.key,
    hash: txHashHex,
    ledger: row.ledger,
    sequence: tx.sequence,
    cfoSignature,
    agentSignature,
    rootHash,
    rootXdrBytes,
    invocation: {
      contract,
      fn,
      account: String(from),
      recipient: String(to),
      amount: String(amount),
      authEntry: {
        type: entry.credentials.type,
        nonce: String(addrV2.nonce),
        signatureExpirationLedger: addrV2.signatureExpirationLedger,
        externalId: BigInt.asUintN(64, addrV2.nonce).toString(16).padStart(16, '0'),
      },
    },
    minTime,
    maxTime,
  }
}

export async function verifyResultSet(
  row: Pick<WitnessRow, 'key' | 'hash' | 'ledger' | 'position' | 'resultXdr' | 'headerXdr' | 'resultSetXdr'>,
  pins?: ProofPins | null
): Promise<ResultCheck> {
  const fail = (reason: string): ResultCheck => ({
    ok: false,
    reason,
    headerHash: null,
    txSetResultHash: null,
    closeTimeSec: null,
    feeStroops: null,
    txResultIndex: null,
    status: null,
    successReturnHash: null,
  })
  try {
    if (
      !isCanonicalBase64(row.headerXdr) ||
      !isCanonicalBase64(row.resultSetXdr) ||
      !isCanonicalBase64(row.resultXdr)
    ) {
      return fail('RESULT_SET_BASE64_INVALID')
    }
    // Reject LedgerHeaderHistoryEntry accidentally swapped into headerXdr.
    const header = xdr.LedgerHeader.fromXDR(row.headerXdr, 'base64')
    if (header.toXDR('base64') !== row.headerXdr) return fail('HEADER_NON_CANONICAL')
    if (header.ledgerSeq !== row.ledger) return fail('HEADER_LEDGER_MISMATCH')

    const headerHash = await sha256Hex(header.toXDR())
    if (pins) {
      const pin = pins.headers.find((h) => h.key === row.key)
      if (!pin || pin.headerHash !== headerHash || pin.ledger !== row.ledger || pin.hash !== row.hash) {
        return fail('HEADER_HASH_PIN_MISMATCH')
      }
    }

    const resultSet = xdr.TransactionResultSet.fromXDR(row.resultSetXdr, 'base64')
    if (resultSet.toXDR('base64') !== row.resultSetXdr) return fail('RESULT_SET_NON_CANONICAL')
    const txSetResultHash = await sha256Hex(resultSet.toXDR())
    const expectedTxSetHash = hex(header.txSetResultHash)
    if (txSetResultHash !== expectedTxSetHash) return fail('TX_SET_RESULT_HASH_MISMATCH')

    // Target hash must appear exactly once and at position - 1
    let foundIdx = -1
    let count = 0
    for (let i = 0; i < resultSet.results.length; i++) {
      const pairHash = hex(resultSet.results[i].transactionHash)
      if (pairHash === row.hash) {
        foundIdx = i
        count++
      }
    }
    if (count !== 1) return fail('TX_NOT_UNIQUE_IN_RESULT_SET')
    if (foundIdx !== row.position - 1) return fail('TX_POSITION_MISMATCH')

    const pair = resultSet.results[foundIdx]
    if (pair.result.toXDR('base64') !== row.resultXdr) return fail('TX_RESULT_PAIR_MISMATCH')

    const txResult = xdr.TransactionResult.fromXDR(row.resultXdr, 'base64')
    if (txResult.toXDR('base64') !== row.resultXdr) return fail('TX_RESULT_NON_CANONICAL')

    const expectedSuccess = EXPECTED_CODES[row.key] === null
    const resType = txResult.result.type
    if (expectedSuccess ? resType !== 'txSuccess' : resType !== 'txFailed') {
      return fail('TX_RESULT_STATUS_MISMATCH')
    }
    const opResults = txResult.result.value
    if (!Array.isArray(opResults) || opResults.length !== 1) return fail('TX_OP_RESULT_COUNT')
    const [opRes] = opResults
    if (opRes.type !== 'opInner' || opRes.value.type !== 'invokeHostFunction') {
      return fail('TX_OP_RESULT_TYPE')
    }
    const ihf = opRes.value.value
    let successReturnHash: string | null = null
    if (expectedSuccess) {
      if (ihf.type !== 'invokeHostFunctionSuccess') return fail('TX_OP_RESULT_NOT_SUCCESS')
      successReturnHash = hex(ihf.success)
    } else {
      if (ihf.type !== 'invokeHostFunctionTrapped') return fail('TX_OP_RESULT_NOT_TRAPPED')
    }

    return {
      ok: true,
      reason: null,
      headerHash,
      txSetResultHash,
      closeTimeSec: Number(header.scpValue.closeTime),
      feeStroops: txResult.feeCharged.toString(),
      txResultIndex: foundIdx,
      status: expectedSuccess ? 'SUCCESS' : 'FAILED',
      successReturnHash,
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'RESULT_SET_DECODE_FAILED')
  }
}

export function extractPolicyCodes(
  events: readonly xdr.DiagnosticEvent[] | readonly string[] | undefined,
  policyId: string
): Set<number> {
  const codes = new Set<number>()
  if (!Array.isArray(events)) return codes
  for (const item of events) {
    const diag =
      typeof item === 'string' ? xdr.DiagnosticEvent.fromXDR(item, 'base64') : item
    if (diag.inSuccessfulContractCall !== false) continue
    const ev = diag.event
    if (ev.type.name !== 'diagnostic') continue
    if (!ev.contractId) continue
    if (Address.contract(ev.contractId.value).toString() !== policyId) continue
    const topics = ev.body.value.topics
    if (topics.length !== 2) continue
    const kind = scValToNative(topics[0])
    const errTopic = topics[1]
    if (
      kind === 'error' &&
      errTopic.type === 'scvError' &&
      errTopic.error.type === 'sceContract'
    ) {
      codes.add(Number(errTopic.error.contractCode))
    }
  }
  return codes
}

function joinContractDataChanges(changes: readonly xdr.LedgerEntryChange[]) {
  const states = new Map<string, xdr.ContractDataEntry>()
  const updated = new Map<string, xdr.ContractDataEntry>()
  for (const change of changes) {
    if (change.type === 'ledgerEntryState' && change.state.data.type === 'contractData') {
      const cd = change.state.data.contractData
      const keyStr = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: cd.contract,
          key: cd.key,
          durability: cd.durability,
        })
      ).toXDR('base64')
      states.set(keyStr, cd)
    } else if (change.type === 'ledgerEntryUpdated' && change.updated.data.type === 'contractData') {
      const cd = change.updated.data.contractData
      const keyStr = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: cd.contract,
          key: cd.key,
          durability: cd.durability,
        })
      ).toXDR('base64')
      updated.set(keyStr, cd)
    }
  }
  return { states, updated }
}

export async function checkMeta(
  rawMetaXdr: string,
  call: DecodedCall,
  result: ResultCheck,
  d: Deployment
): Promise<MetaCheck> {
  const expectedCode = EXPECTED_CODES[call.key]
  try {
    if (!isCanonicalBase64(rawMetaXdr)) {
      return { ok: false, reason: 'META_BASE64_INVALID', code: null, codes: new Set(), committedEvent: false }
    }
    const meta = xdr.TransactionMeta.fromXDR(rawMetaXdr, 'base64')
    if (meta.type !== 'v4') {
      return { ok: false, reason: 'UNSUPPORTED_META_VERSION', code: null, codes: new Set(), committedEvent: false }
    }
    const m = meta.value

    if (expectedCode === null) {
      // SUCCESS path: verify CAP-0046-08 / CAP-0067 InvokeHostFunctionSuccessPreImage hash
      if (m.operations.length !== 1 || !m.sorobanMeta?.returnValue || !result.successReturnHash) {
        return { ok: false, reason: 'META_SUCCESS_INCOMPLETE', code: null, codes: new Set(), committedEvent: false }
      }
      const op0 = m.operations[0]
      const preimage = new xdr.InvokeHostFunctionSuccessPreImage({
        returnValue: m.sorobanMeta.returnValue,
        events: op0.events,
      })
      const computedReturnHash = await sha256Hex(preimage.toXDR())
      if (computedReturnHash !== result.successReturnHash) {
        return { ok: false, reason: 'SUCCESS_PREIMAGE_MISMATCH', code: null, codes: new Set(), committedEvent: false }
      }

      const decodedEvents = op0.events.map((ev) => ({
        contract: ev.contractId ? Address.contract(ev.contractId.value).toString() : null,
        type: ev.type.name,
        topics: ev.body.value.topics.map((t) => scValToNative(t)),
        data: scValToNative(ev.body.value.data),
      }))
      const { states, updated } = joinContractDataChanges(op0.changes)

      if (call.key === 'allowed') {
        const spendEv = decodedEvents.find(
          (e) =>
            e.contract === d.policy &&
            e.type === 'contract' &&
            e.topics[0] === 'spend_authorized' &&
            e.topics[1] === d.account &&
            e.topics[2] === d.ruleId
        )
        const transferEv = decodedEvents.find(
          (e) =>
            e.contract === d.token &&
            e.type === 'contract' &&
            e.topics[0] === 'transfer' &&
            e.topics[1] === d.account &&
            e.topics[2] === d.merchant &&
            e.topics[3] === 'native'
        )
        if (
          !spendEv ||
          spendEv.data?.merchant !== d.merchant ||
          spendEv.data?.amount !== 1_000_000n ||
          Number(spendEv.data?.ledger) !== call.ledger
        ) {
          return { ok: false, reason: 'SPEND_EVENT_MISMATCH', code: null, codes: new Set(), committedEvent: false }
        }
        if (!transferEv || transferEv.data !== 1_000_000n) {
          return { ok: false, reason: 'SAC_TRANSFER_EVENT_MISMATCH', code: null, codes: new Set(), committedEvent: false }
        }
        // Check token.balance delta == -1_000_000n joined by exact key
        const balKey = xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: new Address(d.token).toScAddress(),
            key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), new Address(d.account).toScVal()]),
            durability: xdr.ContractDataDurability.persistent,
          })
        ).toXDR('base64')
        const beforeBal = states.get(balKey)
        const afterBal = updated.get(balKey)
        if (!beforeBal || !afterBal) {
          return { ok: false, reason: 'BALANCE_STATE_TRANSITION_MISSING', code: null, codes: new Set(), committedEvent: false }
        }
        const beforeAmt = (scValToNative(beforeBal.val) as { amount: bigint }).amount
        const afterAmt = (scValToNative(afterBal.val) as { amount: bigint }).amount
        if (afterAmt - beforeAmt !== -1_000_000n) {
          return { ok: false, reason: 'BALANCE_DELTA_MISMATCH', code: null, codes: new Set(), committedEvent: false }
        }
      } else if (call.key === 'freeze' || call.key === 'unfreeze') {
        const expectedTopic = call.key === 'freeze' ? 'agent_frozen' : 'agent_unfrozen'
        const ctrlEv = decodedEvents.find(
          (e) =>
            e.contract === d.policy &&
            e.type === 'contract' &&
            e.topics[0] === expectedTopic &&
            e.topics[1] === d.account &&
            e.topics[2] === d.ruleId
        )
        if (!ctrlEv || ctrlEv.data?.cfo !== d.cfo || Number(ctrlEv.data?.ledger) !== call.ledger) {
          return { ok: false, reason: 'CONTROL_EVENT_MISMATCH', code: null, codes: new Set(), committedEvent: false }
        }
        const stateKey = xdr.LedgerKey.contractData(
          new xdr.LedgerKeyContractData({
            contract: new Address(d.policy).toScAddress(),
            key: xdr.ScVal.scvVec([new Address(d.account).toScVal(), xdr.ScVal.scvU32(d.ruleId)]),
            durability: xdr.ContractDataDurability.persistent,
          })
        ).toXDR('base64')
        const beforePolicy = states.get(stateKey)
        const afterPolicy = updated.get(stateKey)
        if (!beforePolicy || !afterPolicy) {
          return { ok: false, reason: 'POLICY_TRANSITION_MISSING', code: null, codes: new Set(), committedEvent: false }
        }
        const beforeFrozen = (scValToNative(beforePolicy.val) as { frozen: boolean }).frozen
        const afterFrozen = (scValToNative(afterPolicy.val) as { frozen: boolean }).frozen
        const expectedBefore = call.key === 'unfreeze'
        const expectedAfter = call.key === 'freeze'
        if (beforeFrozen !== expectedBefore || afterFrozen !== expectedAfter) {
          return { ok: false, reason: 'FREEZE_TRANSITION_MISMATCH', code: null, codes: new Set(), committedEvent: false }
        }
      }

      return { ok: true, reason: null, code: null, codes: new Set(), committedEvent: true }
    }

    // FAILED path: m.operations.length === 0, extract typed diagnostic codes from d.policy only
    if (m.operations.length !== 0) {
      return { ok: false, reason: 'FAILED_TX_HAS_OPERATIONS', code: null, codes: new Set(), committedEvent: false }
    }
    const codes = extractPolicyCodes(m.diagnosticEvents, d.policy)
    if (codes.size === 0) {
      return { ok: false, reason: 'DIAGNOSTIC_MISSING', code: null, codes, committedEvent: false }
    }
    if (codes.size !== 1 || !codes.has(expectedCode)) {
      return { ok: false, reason: 'DIAGNOSTIC_MISMATCH', code: null, codes, committedEvent: false }
    }
    return { ok: true, reason: null, code: expectedCode, codes, committedEvent: false }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'META_DECODE_FAILED',
      code: null,
      codes: new Set(),
      committedEvent: false,
    }
  }
}

export function compareRoots(a: DecodedCall | null, b: DecodedCall | null): boolean {
  if (!a || !b) return false
  if (a.cfoSignature !== true || b.cfoSignature !== true) return false
  if (a.agentSignature !== true || b.agentSignature !== true) return false
  if (!isHex64(a.rootHash) || !isHex64(b.rootHash)) return false
  if (
    !(a.rootXdrBytes instanceof Uint8Array) ||
    !(b.rootXdrBytes instanceof Uint8Array) ||
    a.rootXdrBytes.byteLength === 0
  ) {
    return false
  }
  return bytesEqual(a.rootXdrBytes, b.rootXdrBytes) && a.rootHash === b.rootHash
}

export function verifyAllowedReceipt(
  d: DeploymentWithProofs,
  allowedCall: DecodedCall,
  allowedResult: ResultCheck
): { ok: boolean; reason: string | null } {
  const p = d.proofs.allowed
  if (p.mode !== 'signedHash') return { ok: false, reason: 'RECEIPT_MODE_MISMATCH' }
  if (
    !p.receipt ||
    p.receipt.method !== 'stellar' ||
    p.receipt.status !== 'success' ||
    p.receipt.reference !== allowedCall.hash
  ) {
    return { ok: false, reason: 'RECEIPT_REFERENCE_MISMATCH' }
  }
  if (
    !p.quote ||
    p.quote.network !== 'testnet' ||
    p.quote.ledger !== allowedCall.ledger ||
    (allowedResult.closeTimeSec !== null && String(p.quote.closeTime) !== String(allowedResult.closeTimeSec))
  ) {
    return { ok: false, reason: 'RECEIPT_QUOTE_MISMATCH' }
  }
  if (
    allowedCall.invocation.amount !== '1000000' ||
    allowedCall.invocation.recipient !== d.merchant ||
    allowedCall.invocation.contract !== d.token
  ) {
    return { ok: false, reason: 'RECEIPT_TERMS_MISMATCH' }
  }
  return { ok: true, reason: null }
}

export interface VerifiedWitnessRow {
  row: WitnessRow
  call: DecodedCall
  result: ResultCheck
  meta: MetaCheck
}

export async function verifyWitnessBundle(
  bytesOrBundle: Uint8Array | string | WitnessBundle,
  pins: ProofPins,
  d: DeploymentWithProofs
): Promise<{
  ok: boolean
  reason: string | null
  sha256: string
  rows: Map<Key, VerifiedWitnessRow>
  sameRoot: boolean | null
}> {
  let witness: WitnessBundle
  let sha256: string
  try {
    const rawBytes =
      bytesOrBundle instanceof Uint8Array || typeof bytesOrBundle === 'string'
        ? bytesOrBundle
        : serializeWitnessCanonical(bytesOrBundle)
    const parsed = await parseWitness(rawBytes, pins, d)
    witness = parsed.witness
    sha256 = parsed.sha256
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'WITNESS_INVALID',
      sha256: pins?.witnessSha256 ?? '',
      rows: new Map(),
      sameRoot: null,
    }
  }

  const verifiedRows = new Map<Key, VerifiedWitnessRow>()
  for (const row of witness.rows) {
    const result = await verifyResultSet(row, pins)
    if (!result.ok) {
      return { ok: false, reason: `${row.key}:${result.reason}`, sha256, rows: verifiedRows, sameRoot: null }
    }
    let call: DecodedCall
    try {
      call = await checkEnvelope(row, d, { closeTimeSec: result.closeTimeSec })
    } catch (err) {
      return {
        ok: false,
        reason: `${row.key}:${err instanceof Error ? err.message : 'ENVELOPE_INVALID'}`,
        sha256,
        rows: verifiedRows,
        sameRoot: null,
      }
    }
    const meta = await checkMeta(row.resultMetaXdr, call, result, d)
    if (!meta.ok) {
      return { ok: false, reason: `${row.key}:${meta.reason}`, sha256, rows: verifiedRows, sameRoot: null }
    }
    verifiedRows.set(row.key, { row, call, result, meta })
  }

  const allowedEntry = verifiedRows.get('allowed')!
  const postFreezeEntry = verifiedRows.get('postFreeze')!
  const receiptCheck = verifyAllowedReceipt(d, allowedEntry.call, allowedEntry.result)
  if (!receiptCheck.ok) {
    return { ok: false, reason: receiptCheck.reason, sha256, rows: verifiedRows, sameRoot: null }
  }

  const sameRoot = compareRoots(allowedEntry.call, postFreezeEntry.call)
  if (!sameRoot || allowedEntry.call.hash === postFreezeEntry.call.hash) {
    return { ok: false, reason: 'ROOT_MISMATCH', sha256, rows: verifiedRows, sameRoot: false }
  }

  return { ok: true, reason: null, sha256, rows: verifiedRows, sameRoot: true }
}
