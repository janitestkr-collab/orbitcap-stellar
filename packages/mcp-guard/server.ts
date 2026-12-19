import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  checkPolicy, createMerchantConfig, inspectMppChallenge, previewPayment,
  validateMerchants, verifyFreezeProof, type ChallengeInput, type Payment,
} from './index.ts'

const env = process.env.ORBITCAP_MERCHANTS
const rules = env === undefined ? undefined : validateMerchants(JSON.parse(env))
const numberString = { type: 'string', pattern: '^[1-9][0-9]{0,17}$', description: 'Integer stroops' }
const spentToday = { type: 'string', pattern: '^(0|[1-9][0-9]{0,17})$', description: 'Confirmed merchant spend since UTC midnight, in stroops' }
const address = { type: 'string', description: 'Stellar merchant address' }
const spendRequired = rules ? ['spentToday'] : []
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const tools = [
  { name: 'orbitcap_check_policy', description: 'Read current Testnet policy, freeze and rolling spend.', inputSchema: object({}) },
  { name: 'orbitcap_preview_payment', description: 'Simulate the deployed policy. Inspect allowed for the combined decision and code for Soroban refusals.',
    inputSchema: object({ merchant: address, amount: numberString, spentToday,
      method: { type: 'string', enum: ['transfer', 'approve', 'transfer_from', 'burn'] },
    }, ['merchant', 'amount', ...spendRequired]) },
  { name: 'orbitcap_verify_freeze_proof', description: 'Recheck six pinned results on Horizon and current Soroban storage.', inputSchema: object({}) },
  { name: 'orbitcap_create_merchant_config', description: 'Create a local merchant guard and simulation-only Stellar CLI command.',
    inputSchema: object({ merchants: { type: 'array', minItems: 1, maxItems: 32,
      items: object({ address, perTx: numberString, daily: numberString,
        actions: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['transfer', 'mpp'] } },
      }, ['address', 'perTx', 'daily', 'actions']),
    } }, ['merchants']) },
  { name: 'orbitcap_inspect_mpp_challenge', description: 'Check an HTTP 402 WWW-Authenticate value against Testnet policy. Does not authenticate the issuer.',
    inputSchema: object({ status: { type: 'integer', const: 402 }, wwwAuthenticate: { type: 'string' }, spentToday },
      ['status', 'wwwAuthenticate', ...spendRequired]) },
]

async function call(name: string, args: Record<string, unknown>) {
  const schema = tools.find(t => t.name === name)!.inputSchema
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      schema.required.some(k => !Object.hasOwn(args, k)) ||
      Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) throw Error('Check required tool arguments.')
  switch (name) {
    case 'orbitcap_check_policy': return checkPolicy()
    case 'orbitcap_preview_payment': return previewPayment(args as unknown as Payment, rules)
    case 'orbitcap_verify_freeze_proof': return verifyFreezeProof()
    case 'orbitcap_create_merchant_config': return createMerchantConfig(args.merchants, fileURLToPath(import.meta.url))
    case 'orbitcap_inspect_mpp_challenge': return inspectMppChallenge(args as unknown as ChallengeInput, rules)
  }
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const send = (payload: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
  let request
  try { request = JSON.parse(line) } catch {
    send({ id: null, error: { code: -32700, message: 'Parse error' } })
    continue
  }
  const { id, method, params } = request ?? {}
  if (request?.jsonrpc !== '2.0' || typeof method !== 'string') {
    send({ id: null, error: { code: -32600, message: 'Invalid request' } })
    continue
  }
  if (id === undefined) continue
  if (method === 'initialize') send({ id, result: {
    protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
    capabilities: { tools: {} }, serverInfo: { name: 'orbitcap', version: '4.0.0' },
  } })
  else if (method === 'ping') send({ id, result: {} })
  else if (method === 'tools/list') send({ id, result: { tools } })
  else if (method !== 'tools/call') send({ id, error: { code: -32601, message: 'Method not found' } })
  else if (!tools.some(t => t.name === params?.name)) send({ id, error: { code: -32602, message: 'Unknown tool' } })
  else {
    try {
      const data = await call(params.name, params.arguments ?? {})
      send({ id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } })
    } catch (err) {
      const text = err instanceof Error ? err.message : 'Guard unavailable'
      send({ id, result: { isError: true, content: [{ type: 'text', text }] } })
    }
  }
}
