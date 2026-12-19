import { scValToNative, xdr } from '@stellar/stellar-sdk/base'
import type { Deployment } from '../mpp-adapter/network.ts'
import defaultPins from '../../deployments/proof-pins.json' with { type: 'json' }
import {
  TESTNET_HORIZON,
  TESTNET_RPC,
  address,
  previewPolicy,
  readRpc,
  ruleArgs,
  simulate,
  simulationValue,
  type RpcContext,
} from './client.ts'
import { verifyProofs } from './proofs.ts'
import {
  buildJudgeReceipt,
  httpStatusForReceipt,
  resolveBuildCommit,
  type JudgeReceipt,
} from './report.ts'
import { inspectWire, quoteChallenge } from './wire.ts'

export const PUBLIC_CAPABILITIES = [
  'verify-proofs-v2',
  'judge-receipt-v1',
  'enforce-preview',
  'mpp-wire',
] as const

export interface PublicApiOptions {
  rpcUrl?: string
  horizonUrl?: string
  buildCommit?: string | null
  ctx?: RpcContext
}

const json = (body: unknown, status = 200) =>
  new Response(
    JSON.stringify(body, (_, value) => (typeof value === 'bigint' ? String(value) : value), 2),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }
  )

async function liveState(d: Deployment, ctx: RpcContext) {
  const [latest, state, balance] = await Promise.all([
    readRpc('getLatestLedger', {}, ctx),
    simulate(ctx, d, d.policy, 'state', ruleArgs(d)),
    simulate(ctx, d, d.token, 'balance', [address(d.account)]),
  ])
  const { config, spent, frozen } = simulationValue(state)
  const left = config.rolling_limit - spent
  return {
    ...d,
    mode: 'edge-rpc',
    network: 'testnet',
    signingEnabled: false,
    enforcePreview: true,
    manifestId: defaultPins.manifestId,
    ledger: state.latestLedger,
    protocolVersion: Number(latest.protocolVersion),
    balance: simulationValue(balance),
    config,
    frozen,
    spent,
    remaining: left > 0 ? left : 0,
  }
}

async function liveEvents(d: Deployment, ctx: RpcContext) {
  const latest = await readRpc('getLatestLedger', {}, ctx)
  const result = await readRpc(
    'getEvents',
    {
      startLedger: Math.max(latest.sequence - 10_000, 1),
      filters: [{ type: 'contract', contractIds: [d.policy] }],
      pagination: { limit: 100 },
    },
    ctx
  )
  const decode = (s: string) => scValToNative(xdr.ScVal.fromXDR(s, 'base64'))
  const events = []
  for (const e of result.events ?? []) {
    try {
      const [type, account, ruleId] = (e.topic ?? []).map(decode)
      if (account !== d.account || ruleId !== d.ruleId) continue
      events.push({
        type,
        account,
        ruleId,
        ledger: e.ledger,
        time: e.ledgerClosedAt,
        hash: e.txHash,
        url: e.txHash ? 'https://stellar.expert/explorer/testnet/tx/' + e.txHash : null,
        data: decode(e.value),
      })
    } catch {
      // A malformed event cannot describe the requested account.
    }
  }
  return { events: events.reverse(), attempts: [], proofs: d.proofs }
}

async function preview(request: Request, d: Deployment, ctx: RpcContext) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json')
    return json({ error: 'JSON required' }, 415)
  const reader = request.body?.getReader()
  if (!reader) return json({ error: 'Expected JSON object' }, 400)
  const decoder = new TextDecoder()
  let text = '',
    bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > 8192) {
      await reader.cancel()
      return json({ error: 'Body too large' }, 413)
    }
    text += decoder.decode(value, { stream: true })
  }
  let body
  try {
    body = JSON.parse(text + decoder.decode())
  } catch {
    return json({ error: 'Invalid JSON' }, 400)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return json({ error: 'Expected JSON object' }, 400)
  const result = await previewPolicy(d, ctx, body)
  return json(result.body, result.status)
}

export function buildHealthPayload(
  d: Deployment,
  opts: { mode: string; signingEnabled: boolean; buildCommit: string | null }
) {
  return {
    ok: true,
    mode: opts.mode,
    signingEnabled: opts.signingEnabled,
    network: 'testnet',
    account: d.account,
    policy: d.policy,
    buildCommit: opts.buildCommit,
    proofSchema: 'orbitcap.proofs/v2',
    manifestId: defaultPins.manifestId,
    capabilities: [...PUBLIC_CAPABILITIES],
  }
}

// One implementation for the local keyless server and Edge. Signing routes
// never enter this module, even when the local server has a signer configured.
export async function publicApi(
  request: Request,
  d: Deployment,
  urlOrOpts: string | PublicApiOptions = TESTNET_RPC
) {
  const opts: PublicApiOptions =
    typeof urlOrOpts === 'string' ? { rpcUrl: urlOrOpts } : urlOrOpts
  const buildCommit = resolveBuildCommit(opts.buildCommit ?? null)
  const baseCtx: RpcContext = {
    rpcUrl: opts.ctx?.rpcUrl ?? opts.rpcUrl ?? TESTNET_RPC,
    horizonUrl: opts.ctx?.horizonUrl ?? opts.horizonUrl ?? TESTNET_HORIZON,
    signal: opts.ctx?.signal ?? request.signal,
    fetch: opts.ctx?.fetch,
    now: opts.ctx?.now,
    callTimeoutMs: opts.ctx?.callTimeoutMs,
    totalBudgetMs: opts.ctx?.totalBudgetMs,
  }

  const { pathname, searchParams } = new URL(request.url)
  const mode = searchParams.get('source') === 'horizon' ? 'horizon' : 'auto'
  const route = request.method + ' ' + pathname
  try {
    switch (route) {
      case 'GET /api/health':
        return json(
          buildHealthPayload(d, { mode: 'edge-rpc', signingEnabled: false, buildCommit })
        )
      case 'GET /api/state':
        return json(await liveState(d, baseCtx))
      case 'GET /api/events':
        return json(await liveEvents(d, baseCtx))
      case 'GET /api/verify-proofs': {
        try {
          // Public route always uses the server's pinned published deployment & witness.
          return json(await verifyProofs({ ctx: baseCtx, mode, buildCommit }))
        } catch {
          return json({ error: 'VERIFY_UNAVAILABLE' }, 502)
        }
      }
      case 'GET /api/judge-receipt': {
        const details = mode === 'horizon' ? '/api/verify-proofs?source=horizon' : '/api/verify-proofs'
        const startedMs = (baseCtx.now ?? Date.now)()
        try {
          const receiptCtx: RpcContext = {
            ...baseCtx,
            totalBudgetMs: Math.min(baseCtx.totalBudgetMs ?? 8_000, 8_000),
          }
          const report = await verifyProofs({ ctx: receiptCtx, mode, buildCommit })
          const receipt = buildJudgeReceipt(report, details)
          return json(receipt, httpStatusForReceipt(receipt.level))
        } catch {
          const fallbackReceipt: JudgeReceipt = {
            schema: 'orbitcap.judge/v1',
            network: 'testnet',
            manifestId: defaultPins.manifestId,
            buildCommit,
            level: 'INCOMPLETE',
            verified: false,
            reason: 'DEADLINE_EXCEEDED',
            checkedAt: new Date(startedMs).toISOString(),
            validUntil: null,
            ledger: null,
            activeKeys: 0,
            ledgerResults: 0,
            liveReasons: 0,
            savedReasons: 0,
            validAgentSignatures: 0,
            committedEvents: 0,
            sameRoot: null,
            shortestKey: null,
            ttlLedgers: null,
            rpcMarginLedgers: null,
            witnessSha256: defaultPins.witnessSha256,
            details,
          }
          return json(fallbackReceipt, 503)
        }
      }
      case 'GET /api/mpp/wire':
        return json(await inspectWire(baseCtx))
      case 'GET /api/mpp/oracle-quote':
        if (!request.headers.has('Authorization')) return quoteChallenge(d)
        return json({ error: 'This read-only console cannot settle a payment.' }, 501)
      case 'POST /api/preview':
        return await preview(request, d, baseCtx)
      case 'POST /api/charge':
      case 'POST /api/freeze':
      case 'POST /api/unfreeze':
      case 'PUT /api/policy':
        return json(
          { error: 'Signing is disabled in read-only mode.', mode: 'edge-rpc', signingEnabled: false },
          501
        )
      default:
        return json({ error: 'Unknown route' }, 404)
    }
  } catch {
    return json({ error: 'Unable to read Stellar Testnet. Please retry.' }, 502)
  }
}
