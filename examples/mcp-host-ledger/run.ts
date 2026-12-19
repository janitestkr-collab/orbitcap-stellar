import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import d from '../../deployments/testnet.json' with { type: 'json' }
import { amount, createMerchantConfig, validateMerchants } from '../../packages/mcp-guard/policy.ts'

type Request = { merchant: string, amount: string, spentToday: string }
type Decision = { allowed: boolean, local?: { reason: string | null }, error?: string }
const key = (merchant: string) => new Date().toISOString().slice(0, 10) + '/' + merchant

// One queue for one stdio stream. Keep the read, guard call and reservation together.
export function ledger(preview: (args: Request) => Promise<Decision>) {
  const accounts = new Map<string, { confirmed: bigint, reserved: bigint }>()
  let tail = Promise.resolve()
  function reserve(merchant: string, value: string) {
    const work = tail.then(async () => {
      const id = key(merchant)
      const account = accounts.get(id) ?? { confirmed: 0n, reserved: 0n }
      accounts.set(id, account)
      const spentToday = String(account.confirmed + account.reserved)
      const n = amount(value)
      const decision = await preview({ merchant, amount: value, spentToday })
      if (id !== key(merchant)) throw Error('UTC day changed. Retry the preview.')
      if (decision.allowed !== true) return { spentToday, decision, release: null }
      account.reserved += n
      let held = true
      return { spentToday, decision, release() {
        if (held) account.reserved -= n
        held = false
      } }
    })
    tail = work.then(() => {}, () => {})
    return work
  }
  return { accounts, reserve }
}

async function main() {
  // Accept the builder's JSON as data only. Never execute commands from an export.
  const config = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8'))
    : createMerchantConfig([{ address: d.merchant, perTx: '1000000', daily: '3000000', actions: ['transfer'] }]).mcp
  const rules = validateMerchants(JSON.parse(config.mcpServers.orbitcap.env.ORBITCAP_MERCHANTS))
  const rule = rules.find(r => r.address === d.merchant && r.actions.includes('transfer'))
  if (!rule) throw Error('Include the deployed merchant with direct transfers enabled.')
  const payment = BigInt(rule.perTx) < 1000000n ? BigInt(rule.perTx) : 1000000n
  const confirmed = BigInt(rule.daily) - payment
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../packages/mcp-guard/server.ts', import.meta.url))], {
    env: { ...process.env, ORBITCAP_MERCHANTS: JSON.stringify(rules) }, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  async function request(method: string, params: object) {
    send({ id: ++id, method, params })
    const line = await replies.next()
    if (line.done) throw Error('Guard closed without a reply.')
    const reply = JSON.parse(line.value)
    if (reply.id !== id || reply.error || !reply.result || reply.result.isError)
      throw Error(reply.error?.message ?? reply.result?.content?.[0]?.text ?? 'Invalid guard reply')
    return reply.result
  }
  try {
    console.log('Single-process in-memory host simulation · read-only Testnet · no keys or transactions')
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ledger', version: '1' } })
    send({ method: 'notifications/initialized' })
    const host = ledger(async args => {
      const { structuredContent } = await request('tools/call', { name: 'orbitcap_preview_payment', arguments: args })
      if (typeof structuredContent?.allowed !== 'boolean') throw Error('Missing guard decision')
      return structuredContent
    })
    const account = { confirmed, reserved: 0n }
    host.accounts.set(key(rule.address), account)
    const submit = () => host.reserve(rule.address, String(payment))
    const [first, second] = await Promise.all([submit(), submit()])
    try {
      assert.equal(first.decision.allowed, true, first.decision.error ?? 'First preview refused')
      assert.ok(first.release)
      console.log('1. Allowed · spentToday', first.spentToday, '· reserved', String(account.reserved))
      assert.equal(second.spentToday, rule.daily)
      assert.equal(second.decision.allowed, false)
      assert.equal(second.decision.local?.reason, 'Daily cap exceeded')
      console.log('2. Blocked · spentToday', second.spentToday, '·', second.decision.local.reason)
    } finally {
      first.release?.() // Simulated downstream failure. No settlement.
    }
    assert.equal(account.reserved, 0n)
    console.log('3. Simulated failure · reserved 0 · confirmed', String(account.confirmed), 'stroops')
  } finally {
    child.stdin.end()
  }
}

if (import.meta.main) await main()
