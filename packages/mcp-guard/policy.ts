import { StrKey } from '@stellar/stellar-sdk/base'
import d from '../../deployments/testnet.json' with { type: 'json' }

export type Action = 'transfer' | 'mpp'
export interface Merchant {
  address: string
  perTx: string
  daily: string
  actions: Action[]
}

export function amount(value: unknown, zero = false): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,17})$/.test(value) || (!zero && value === '0'))
    throw Error('Use positive integer stroops (up to 18 digits).')
  return BigInt(value)
}

export function validateMerchants(input: unknown): Merchant[] {
  if (!Array.isArray(input) || !input.length || input.length > 32)
    throw Error('Provide 1–32 merchants.')
  const seen = new Set<string>()
  return input.map((entry, i) => {
    const { address, perTx, daily, actions } = entry ?? {}
    if (typeof address !== 'string' ||
        !(StrKey.isValidEd25519PublicKey(address) || StrKey.isValidContract(address)))
      throw Error('Merchant ' + (i + 1) + ' needs a valid Stellar G or C address.')
    if (seen.has(address)) throw Error('Each merchant address must be unique.')
    seen.add(address)
    if (amount(perTx) > amount(daily)) throw Error('Daily cap must cover one payment.')
    if (!Array.isArray(actions) || !actions.length || new Set(actions).size !== actions.length ||
        actions.some(a => a !== 'transfer' && a !== 'mpp'))
      throw Error('Select transfer, MPP charge or both.')
    return { address, perTx, daily, actions }
  })
}

// The caller supplies confirmed spending for this merchant in the current UTC day.
// This pure preflight never reserves funds or increments a counter.
export function simulateMerchant(merchants: Merchant[], address: string, value: string,
                                 spentToday: string, action: Action) {
  const rule = validateMerchants(merchants).find(m => m.address === address)
  const n = amount(value)
  const spent = amount(spentToday, true)
  const reason = !rule ? 'Merchant not allowed'
    : !rule.actions.includes(action) ? 'Action not allowed'
    : n > BigInt(rule.perTx) ? 'Per-payment cap exceeded'
    : n + spent > BigInt(rule.daily) ? 'Daily cap exceeded' : null
  return {
    source: 'local' as const, allowed: reason === null, reason,
    remainingToday: rule && !reason ? String(BigInt(rule.daily) - n - spent) : null,
  }
}

export function createMerchantConfig(input: unknown, serverPath = 'packages/mcp-guard/server.ts') {
  const merchants = validateMerchants(input)
  // One shared Soroban ceiling. Never represent a day as 120 ledgers.
  const max = merchants.reduce((a, b) => BigInt(a) > BigInt(b.perTx) ? a : b.perTx, '0')
  const config = {
    allowed_merchants: merchants.map(m => m.address), cfo: d.cfo, token: d.token,
    max_per_tx: max, rolling_limit: String(BigInt(max) > 50000000n ? BigInt(max) : 50000000n),
    period_ledgers: 120,
  }
  const cli = 'stellar contract invoke --network testnet --send=no --source-account ' + d.cfo +
    ' --contract-id ' + d.policy + ' -- update_policy --account ' + d.account +
    ' --rule-id ' + d.ruleId + " --config '" + JSON.stringify(config) + "'"
  const mcp = { mcpServers: { orbitcap: {
    command: 'node', args: [serverPath], env: { ORBITCAP_MERCHANTS: JSON.stringify(merchants) },
  } } }
  return { source: 'local', merchants, config, cli, mcp,
    scope: 'Simulation only. Soroban shares the largest per-payment cap and a 120-ledger budget. Individual limits, daily spend and action filters require the local guard.' }
}
