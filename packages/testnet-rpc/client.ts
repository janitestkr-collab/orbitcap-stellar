// Read-only Testnet RPC and Horizon transport shared by Node, Edge Worker, and CLI.
// Zero node:* imports for full Node/Worker parity.
import {
  Account,
  Address,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk/base'
import type { Api } from '@stellar/stellar-sdk/rpc'
import type { Deployment } from '../mpp-adapter/network.ts'

export const TESTNET_RPC = 'https://soroban-testnet.stellar.org'
export const TESTNET_HORIZON = 'https://horizon-testnet.stellar.org'
export const EXPECTED_PROTOCOL_VERSION = 30
export const MAX_SUBREQUESTS = 32
export const DEFAULT_CALL_TIMEOUT_MS = 4_000
export const DEFAULT_TOTAL_BUDGET_MS = 22_000

export const refusals: Record<number, string> = {
  4101: 'AgentFrozen',
  4102: 'MerchantNotAllowed',
  4103: 'PerTxLimitExceeded',
  4104: 'RollingBudgetExceeded',
  4105: 'OnlyTransferAllowed',
}

export interface RawGetNetworkResponse {
  friendbotUrl?: string
  passphrase: string
  protocolVersion: number | string
}

export interface RawGetHealthResponse {
  status: string
  latestLedger: number
  oldestLedger: number
  ledgerRetentionWindow: number
}

export interface RawLedgerInfo {
  hash: string
  sequence: number
  ledgerCloseTime: string | number
  headerXdr: string
  metadataXdr?: string
}

export interface RawGetLedgersResponse {
  ledgers: RawLedgerInfo[]
  latestLedger: number
  latestLedgerCloseTime: string | number
  oldestLedger: number
  oldestLedgerCloseTime: string | number
  cursor?: string
}

export interface ReadMethods {
  getNetwork: RawGetNetworkResponse
  getHealth: RawGetHealthResponse
  getLatestLedger: Api.RawGetLatestLedgerResponse
  getEvents: Api.RawGetEventsResponse
  getLedgerEntries: Api.RawGetLedgerEntriesResponse
  getTransaction: Api.RawGetTransactionResponse
  getLedgers: RawGetLedgersResponse
  simulateTransaction: Api.RawSimulateTransactionResponse
}

export interface TransportBudget {
  subrequests: number
  maxSubrequests: number
  deadlineMs: number
}

export interface RpcContext {
  rpcUrl?: string
  horizonUrl?: string
  signal?: AbortSignal
  fetch?: typeof globalThis.fetch
  now?: () => number
  callTimeoutMs?: number
  totalBudgetMs?: number
  budget?: TransportBudget
}

export class TransportError extends Error {
  code: string
  status?: number
  retryable: boolean
  constructor(code: string, message: string, opts: { status?: number; retryable?: boolean } = {}) {
    super(message)
    this.name = 'TransportError'
    this.code = code
    this.status = opts.status
    this.retryable = Boolean(opts.retryable)
  }
}

const ALLOWED_RPC_HOSTS = new Set(['soroban-testnet.stellar.org'])
const ALLOWED_HORIZON_HOSTS = new Set(['horizon-testnet.stellar.org'])

export function assertAllowedHost(url: string, kind: 'rpc' | 'horizon'): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new TransportError('INVALID_URL', `Invalid ${kind} URL`)
  }
  const allowed = kind === 'rpc' ? ALLOWED_RPC_HOSTS : ALLOWED_HORIZON_HOSTS
  if (parsed.protocol !== 'https:' || !allowed.has(parsed.hostname)) {
    throw new TransportError('DISALLOWED_HOST', `Disallowed ${kind} host: ${parsed.hostname}`)
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

export function createBudget(nowMs: number, totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS): TransportBudget {
  return {
    subrequests: 0,
    maxSubrequests: MAX_SUBREQUESTS,
    deadlineMs: nowMs + totalBudgetMs,
  }
}

export function parseCanonicalInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) {
    const n = Number(value)
    return Number.isSafeInteger(n) && String(n) === value ? n : null
  }
  return null
}

function combineSignals(callTimeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(100, callTimeoutMs))
  if (!external) return timeout
  return AbortSignal.any([external, timeout])
}

function discardResponseBody(response: Response): void {
  try {
    const pending = response.body?.cancel?.()
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {})
    }
  } catch {
    // Best-effort body cleanup; never mask primary error or delay retry.
  }
}

async function fetchWithBudget(
  url: string,
  init: RequestInit,
  ctx: RpcContext
): Promise<Response> {
  const now = ctx.now ?? (() => Date.now())
  const fetchImpl = ctx.fetch ?? globalThis.fetch
  const budget = ctx.budget
  const callTimeout = ctx.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS

  const attempt = async (retryAllowed: boolean): Promise<Response> => {
    if (ctx.signal?.aborted) {
      throw new TransportError('ABORTED', 'Request cancelled')
    }
    const remaining = budget ? budget.deadlineMs - now() : callTimeout
    if (budget && remaining <= 0) {
      throw new TransportError('DEADLINE_EXCEEDED', 'Verification deadline exceeded')
    }
    if (budget) {
      if (budget.subrequests >= budget.maxSubrequests) {
        throw new TransportError('SUBREQUEST_LIMIT', 'Subrequest cap exceeded')
      }
      budget.subrequests += 1
    }

    const timeoutMs = budget ? Math.min(callTimeout, remaining) : callTimeout
    let response: Response
    try {
      // Cloudflare Workers (workerd) rejects redirect:'error' at Request construction time;
      // use 'manual' (never follows redirects) and reject 3xx/opaqueredirect explicitly below.
      response = await fetchImpl(url, {
        ...init,
        cache: 'no-store',
        redirect: 'manual',
        signal: combineSignals(timeoutMs, ctx.signal),
      })
    } catch (err) {
      if (ctx.signal?.aborted) {
        throw new TransportError('ABORTED', 'Request cancelled')
      }
      const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new TransportError(
        isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        isTimeout ? 'Network request timed out' : 'Network request failed',
        { retryable: true }
      )
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      discardResponseBody(response)
      const status =
        response.type !== 'opaqueredirect' && response.status >= 300 && response.status < 400
          ? response.status
          : undefined
      throw new TransportError('REDIRECT_BLOCKED', 'Redirect rejected', { status })
    }

    if ((response.status === 429 || response.status === 503) && retryAllowed) {
      const remainingAfter = budget ? budget.deadlineMs - now() : 0
      const canRetry = !budget || (budget.subrequests < budget.maxSubrequests && remainingAfter > 500)
      if (canRetry) {
        discardResponseBody(response)
        return attempt(false)
      }
    }
    return response
  }

  return attempt(true)
}

function validateRpcResult<M extends keyof ReadMethods>(method: M, result: unknown): ReadMethods[M] {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new TransportError('INVALID_RPC_RESULT', `Malformed RPC result for ${method}`)
  }
  const obj = result as Record<string, unknown>

  if (method === 'getNetwork') {
    const proto = parseCanonicalInt(obj.protocolVersion)
    if (typeof obj.passphrase !== 'string' || !obj.passphrase || proto === null || proto <= 0) {
      throw new TransportError('INVALID_RPC_RESULT', 'Invalid getNetwork response')
    }
    return { ...obj, protocolVersion: proto } as unknown as ReadMethods[M]
  }

  if (method === 'getHealth') {
    const latest = parseCanonicalInt(obj.latestLedger)
    const oldest = parseCanonicalInt(obj.oldestLedger)
    const retention = parseCanonicalInt(obj.ledgerRetentionWindow)
    if (
      typeof obj.status !== 'string' ||
      latest === null ||
      latest <= 0 ||
      oldest === null ||
      oldest <= 0 ||
      retention === null ||
      retention <= 0
    ) {
      throw new TransportError('INVALID_RPC_RESULT', 'Invalid getHealth response')
    }
    return {
      status: obj.status,
      latestLedger: latest,
      oldestLedger: oldest,
      ledgerRetentionWindow: retention,
    } as unknown as ReadMethods[M]
  }

  if (method === 'getLatestLedger') {
    const seq = parseCanonicalInt(obj.sequence)
    if (seq === null || seq <= 0) {
      throw new TransportError('INVALID_RPC_RESULT', 'Invalid getLatestLedger sequence')
    }
    return obj as unknown as ReadMethods[M]
  }

  // All remaining methods carry latestLedger > 0
  const latestLedger = parseCanonicalInt(obj.latestLedger)
  if (latestLedger === null || latestLedger <= 0) {
    throw new TransportError('INVALID_RPC_RESULT', `Missing latestLedger for ${method}`)
  }
  if (method === 'getLedgerEntries' && obj.entries !== undefined && !Array.isArray(obj.entries)) {
    throw new TransportError('INVALID_RPC_RESULT', 'Invalid getLedgerEntries entries')
  }
  if (method === 'getTransaction') {
    if (typeof obj.status !== 'string') {
      throw new TransportError('INVALID_RPC_RESULT', 'Invalid getTransaction status')
    }
  }
  if (method === 'getLedgers' && !Array.isArray(obj.ledgers)) {
    throw new TransportError('INVALID_RPC_RESULT', 'Invalid getLedgers response')
  }
  return obj as unknown as ReadMethods[M]
}

// Overload 1 (new v3 signature): readRpc(method, params, ctx)
export async function readRpc<M extends keyof ReadMethods>(
  method: M,
  params: object,
  ctx?: RpcContext
): Promise<ReadMethods[M]>
// Overload 2 (legacy compatibility): readRpc(url, method, params)
export async function readRpc<M extends keyof ReadMethods>(
  url: string,
  method: M,
  params: object
): Promise<ReadMethods[M]>
export async function readRpc(
  arg1: string,
  arg2: unknown,
  arg3?: unknown
): Promise<unknown> {
  const isLegacy = arg1.startsWith('http://') || arg1.startsWith('https://')
  const url = isLegacy ? arg1 : ((arg3 as RpcContext | undefined)?.rpcUrl ?? TESTNET_RPC)
  const method = (isLegacy ? arg2 : arg1) as keyof ReadMethods
  const params = (isLegacy ? arg3 : arg2) as object
  const ctx: RpcContext = isLegacy ? {} : ((arg3 as RpcContext | undefined) ?? {})

  const safeUrl = assertAllowedHost(url, 'rpc')
  const response = await fetchWithBudget(
    safeUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
    ctx
  )
  if (!response.ok) {
    discardResponseBody(response)
    throw new TransportError(
      response.status === 429 || response.status >= 500 ? 'RPC_TRANSIENT' : 'RPC_HTTP_ERROR',
      `Testnet RPC unavailable (${response.status})`,
      { status: response.status, retryable: response.status === 429 || response.status >= 500 }
    )
  }
  let data: { error?: unknown; result?: unknown }
  try {
    data = (await response.json()) as { error?: unknown; result?: unknown }
  } catch {
    throw new TransportError('INVALID_RPC_JSON', 'Invalid Testnet RPC JSON')
  }
  if (data.error || data.result === undefined) {
    throw new TransportError('RPC_ERROR', 'Missing Testnet RPC result')
  }
  return validateRpcResult(method, data.result)
}

// Strict Horizon path validation: root, /accounts/{G...}, /transactions/{64hex}, /ledgers/{uint}, or /ledgers/{uint}/transactions?...
const ALLOWED_HORIZON_PATH =
  /^\/(?:|accounts\/G[A-Z2-7]{55}|transactions\/[0-9a-f]{64}|ledgers\/[1-9]\d*(?:\/transactions\?include_failed=true&order=asc&limit=200(?:&cursor=[0-9A-Za-z_-]+)?)?)$/

export async function readHorizon<T = Record<string, unknown>>(
  path: string,
  ctx: RpcContext = {}
): Promise<T> {
  if (!ALLOWED_HORIZON_PATH.test(path)) {
    throw new TransportError('INVALID_HORIZON_PATH', `Disallowed Horizon path: ${path}`)
  }
  const baseUrl = assertAllowedHost(ctx.horizonUrl ?? TESTNET_HORIZON, 'horizon')
  const response = await fetchWithBudget(
    baseUrl + path,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
    ctx
  )
  if (response.status === 404 || response.status === 410) {
    discardResponseBody(response)
    throw new TransportError(
      response.status === 410 ? 'HORIZON_BEFORE_HISTORY' : 'HORIZON_NOT_FOUND',
      `Horizon ${response.status} for ${path}`,
      { status: response.status }
    )
  }
  if (!response.ok) {
    discardResponseBody(response)
    throw new TransportError(
      response.status === 429 || response.status >= 500 ? 'HORIZON_TRANSIENT' : 'HORIZON_HTTP_ERROR',
      `Horizon unavailable (${response.status})`,
      { status: response.status, retryable: response.status === 429 || response.status >= 500 }
    )
  }
  try {
    const body = await response.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('non-object')
    }
    return body as T
  } catch {
    throw new TransportError('INVALID_HORIZON_JSON', 'Invalid Horizon JSON response')
  }
}

export const address = (id: string) => new Address(id).toScVal()
export const ruleArgs = (d: Deployment) => [address(d.account), xdr.ScVal.scvU32(d.ruleId)]
const symbol = (name: string) => nativeToScVal(name, { type: 'symbol' })
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.entries(fields).map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val }))
  )

export function simulate(
  rpcUrlOrCtx: string | RpcContext,
  d: Deployment,
  contract: string,
  fn: string,
  args: xdr.ScVal[]
) {
  const ctx: RpcContext = typeof rpcUrlOrCtx === 'string' ? { rpcUrl: rpcUrlOrCtx } : rpcUrlOrCtx
  // A fresh unsigned envelope is only ever sent to simulateTransaction.
  const tx = new TransactionBuilder(new Account(d.cfo, '0'), {
    networkPassphrase: Networks.TESTNET,
    fee: '100',
  })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(0)
    .build()
  return readRpc('simulateTransaction', { transaction: tx.toXDR(), authMode: 'record' }, ctx)
}

export function simulationValue(sim: Api.RawSimulateTransactionResponse) {
  const result = sim.results?.[0]?.xdr
  if (sim.error || !result || sim.restorePreamble) {
    throw new Error('Testnet simulation unavailable')
  }
  return scValToNative(xdr.ScVal.fromXDR(result, 'base64'))
}

export function extractPolicyDiagnosticCodes(events: readonly string[] | undefined, policyId: string): Set<number> {
  const codes = new Set<number>()
  if (!Array.isArray(events)) return codes
  for (const encoded of events) {
    try {
      const diag = xdr.DiagnosticEvent.fromXDR(encoded, 'base64')
      const ev = diag.event
      if (diag.inSuccessfulContractCall !== false) continue
      if (ev.type.name !== 'diagnostic') continue
      if (!ev.contractId || Address.contract(ev.contractId.value).toString() !== policyId) continue
      const topics = ev.body.value.topics
      if (topics.length !== 2) continue
      const kind = scValToNative(topics[0])
      const errTopic = topics[1]
      if (kind === 'error' && errTopic.type === 'scvError' && errTopic.error.type === 'sceContract') {
        codes.add(Number(errTopic.error.contractCode))
      }
    } catch {
      // Ignore malformed individual diagnostic entries in preview
    }
  }
  return codes
}

export function stroops(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,18}$/.test(value) || BigInt(value) < 1n)
    throw new Error('Expected positive stroop string')
  return BigInt(value).toString()
}

type Method = 'transfer' | 'approve' | 'transfer_from' | 'burn'

// The deployed preview() only accepts transfer inputs. For other methods pass
// a *description* of the call to the policy, never invoke the token itself.
// The record-mode signer is illustrative: no signer authentication is claimed.
function enforceArgs(d: Deployment, method: Exclude<Method, 'transfer'>, to: xdr.ScVal, n: xdr.ScVal) {
  const account = address(d.account)
  const args =
    method === 'approve'
      ? [account, to, n, xdr.ScVal.scvU32(0)]
      : method === 'transfer_from'
        ? [address(d.agent), account, to, n]
        : [account, n]
  const context = xdr.ScVal.scvVec([
    symbol('Contract'),
    map({
      args: xdr.ScVal.scvVec(args),
      contract: address(d.token),
      fn_name: symbol(method),
    }),
  ])
  return [context, xdr.ScVal.scvVec([address(d.agent)]), map({ id: xdr.ScVal.scvU32(d.ruleId) }), account]
}

export async function previewPolicy(
  d: Deployment,
  rpcUrlOrCtx: string | RpcContext,
  body: Record<string, unknown>
) {
  const method = body.method === undefined ? 'transfer' : body.method
  if (method !== 'transfer' && method !== 'approve' && method !== 'transfer_from' && method !== 'burn')
    return { status: 400, body: { error: 'Unsupported token method' } }
  const merchant = typeof body.merchant === 'string' ? body.merchant.trim() : ''
  let to: xdr.ScVal
  let amount: xdr.ScVal
  try {
    if (!/^[GCMW][A-Z2-7]{55,68}$/.test(merchant)) throw new Error()
    to = address(merchant)
  } catch {
    return { status: 400, body: { error: 'Invalid Stellar merchant address' } }
  }
  try {
    amount = nativeToScVal(BigInt(stroops(body.amount)), { type: 'i128' })
  } catch {
    return { status: 400, body: { error: 'Expected positive stroop string' } }
  }
  const entrypoint = method === 'transfer' ? 'preview' : 'enforce'
  const args = method === 'transfer' ? [...ruleArgs(d), to, amount] : enforceArgs(d, method, to, amount)
  try {
    const sim = await simulate(rpcUrlOrCtx, d, d.policy, entrypoint, args)
    if (sim.restorePreamble) {
      return { status: 502, body: { error: 'Contract storage requires restoration before preview.' } }
    }
    const metadata = { mode: 'preview', method, entrypoint, ledger: sim.latestLedger }
    const diagCodes = extractPolicyDiagnosticCodes(sim.events, d.policy)
    const match = sim.error?.match(/Error\(Contract, #(410[1-5])\)/)
    const parsedErrCode = match ? Number(match[1]) : null
    // If typed diagnostic events are present from the policy contract, they must agree with the error code.
    let code: number | null = null
    if (diagCodes.size > 0) {
      if (diagCodes.size === 1) {
        const [only] = diagCodes
        if (parsedErrCode === null || parsedErrCode === only) {
          code = only
        }
      }
    } else if (parsedErrCode !== null) {
      code = parsedErrCode
    }
    if (code && (method === 'transfer' ? code !== 4105 : code === 4105)) {
      return { status: 200, body: { ...metadata, status: 'BLOCKED', code, error: refusals[code] } }
    }
    const remaining = simulationValue(sim)
    if (method === 'transfer' && typeof remaining === 'bigint' && remaining >= 0n)
      return { status: 200, body: { ...metadata, status: 'ALLOWED', remaining: String(remaining) } }
  } catch {
    // Neither transport failures nor unexpected execution results prove a refusal.
  }
  return { status: 502, body: { error: 'No verifiable Soroban policy verdict. Retry the preview.' } }
}
