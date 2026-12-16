import {scValToNative, xdr} from '@stellar/stellar-sdk/base'
import type {Deployment} from '../mpp-adapter/network.ts'
import {address, previewPolicy, readRpc, ruleArgs, simulate, simulationValue} from './client.ts'
import {verifyProofs} from './proofs.ts'
import {inspectWire, quoteChallenge} from './wire.ts'

const json = (body: unknown, status = 200) => new Response(
  JSON.stringify(body, (_, value) => typeof value === 'bigint' ? String(value) : value, 2),
  {status, headers:{'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store'}},
)

async function liveState(d: Deployment, url: string) {
  const [latest, state, balance] = await Promise.all([
    readRpc(url, 'getLatestLedger', {}),
    simulate(url, d, d.policy, 'state', ruleArgs(d)),
    simulate(url, d, d.token, 'balance', [address(d.account)]),
  ])
  const {config, spent, frozen} = simulationValue(state)
  const left = config.rolling_limit - spent
  return {...d, mode:'edge-rpc', network:'testnet', signingEnabled:false, enforcePreview:true,
    ledger:state.latestLedger, protocolVersion:Number(latest.protocolVersion),
    balance:simulationValue(balance), config, frozen, spent, remaining:left > 0 ? left : 0}
}

async function liveEvents(d: Deployment, url: string) {
  const latest = await readRpc(url, 'getLatestLedger', {})
  const result = await readRpc(url, 'getEvents', {
    startLedger: Math.max(latest.sequence - 10_000, 1),
    filters:[{type:'contract', contractIds:[d.policy]}], pagination:{limit:100},
  })
  const decode = (s:string) => scValToNative(xdr.ScVal.fromXDR(s, 'base64'))
  const events = []
  for (const e of result.events ?? []) {
    try {
      const [type, account, ruleId] = (e.topic ?? []).map(decode)
      if (account !== d.account || ruleId !== d.ruleId) continue
      events.push({type, account, ruleId, ledger:e.ledger, time:e.ledgerClosedAt, hash:e.txHash,
        url:e.txHash ? 'https://stellar.expert/explorer/testnet/tx/'+e.txHash : null, data:decode(e.value)})
    } catch {
      // A malformed event cannot describe the requested account.
    }
  }
  return {events:events.reverse(), attempts:[], proofs:d.proofs}
}

async function preview(request: Request, d: Deployment, url: string) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json')
    return json({error:'JSON required'}, 415)
  const reader = request.body?.getReader()
  if (!reader) return json({error:'Expected JSON object'}, 400)
  const decoder = new TextDecoder()
  let text = '', bytes = 0
  while (true) {
    const {done, value} = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > 8192) {
      await reader.cancel()
      return json({error:'Body too large'}, 413)
    }
    text += decoder.decode(value, {stream:true})
  }
  let body
  try {
    body = JSON.parse(text + decoder.decode())
  } catch {
    return json({error:'Invalid JSON'}, 400)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return json({error:'Expected JSON object'}, 400)
  const result = await previewPolicy(d, url, body)
  return json(result.body, result.status)
}

// One implementation for the local keyless server and Edge. Signing routes
// never enter this module, even when the local server has a signer configured.
export async function publicApi(request: Request, d: Deployment, url: string) {
  const {pathname} = new URL(request.url)
  const route = request.method + ' ' + pathname
  try {
    switch (route) {
      case 'GET /api/health':
        return json({ok:true, mode:'edge-rpc', signingEnabled:false, network:'testnet',
          account:d.account, policy:d.policy})
      case 'GET /api/state': return json(await liveState(d, url))
      case 'GET /api/events': return json(await liveEvents(d, url))
      case 'GET /api/verify-proofs': return json(await verifyProofs(url))
      case 'GET /api/mpp/wire': return json(await inspectWire(url))
      case 'GET /api/mpp/oracle-quote':
        if (!request.headers.has('Authorization')) return quoteChallenge(d)
        return json({error:'This read-only console cannot settle a payment.'}, 501)
      case 'POST /api/preview': return await preview(request, d, url)
      case 'POST /api/charge':
      case 'POST /api/freeze':
      case 'POST /api/unfreeze':
      case 'PUT /api/policy':
        return json({error:'Signing is disabled in read-only mode.', mode:'edge-rpc', signingEnabled:false}, 501)
      default: return json({error:'Unknown route'}, 404)
    }
  } catch {
    return json({error:'Unable to read Stellar Testnet. Please retry.'}, 502)
  }
}
