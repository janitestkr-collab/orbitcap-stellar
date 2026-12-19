import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import d from '../deployments/testnet.json' with { type: 'json' }
import { createMerchantConfig, inspectMppChallenge, previewPayment, simulateMerchant } from '../packages/mcp-guard/index.ts'
import { quoteChallenge } from '../packages/testnet-rpc/wire.ts'
import { ledger } from '../examples/mcp-host-ledger/run.ts'

const merchants = [d.merchant, d.agent].map((address, i) =>
  ({ address, perTx: i ? '20' : '10', daily: '30', actions: i ? ['transfer'] : ['mpp'] }))

test('builder and SDK share per-payee caps, action filters and exact arithmetic', () => {
  const { config, cli, mcp } = createMerchantConfig(merchants)
  assert.equal(config.max_per_tx, '20')
  assert.match(cli, /--send=no/)
  assert.deepEqual(JSON.parse(mcp.mcpServers.orbitcap.env.ORBITCAP_MERCHANTS), merchants)
  assert.throws(() => createMerchantConfig([merchants[0], merchants[0]]), /unique/)
  assert.throws(() => createMerchantConfig([{ ...merchants[0], perTx: '31' }]), /Daily/)
  assert.equal(simulateMerchant(merchants, d.agent, '20', '10', 'transfer').remainingToday, '0')
  assert.match(simulateMerchant(merchants, d.agent, '20', '11', 'transfer').reason, /Daily/)
  assert.match(simulateMerchant(merchants, d.agent, '20', '0', 'mpp').reason, /Action/)
})

test('stdio host serializes pending spend by merchant and releases a failed reservation once', async () => {
  const host = ledger(async ({ merchant, amount, spentToday }) => {
    const local = simulateMerchant(merchants, merchant, amount, spentToday, merchant === d.agent ? 'transfer' : 'mpp')
    return { allowed: local.allowed, local }
  })
  const reserve = () => host.reserve(d.agent, '20')
  const [first, second, other] = await Promise.all([reserve(), reserve(), host.reserve(d.merchant, '10')])
  assert.equal(first.decision.allowed, true)
  assert.equal(second.spentToday, '20')
  assert.equal(second.decision.local.reason, 'Daily cap exceeded')
  assert.equal(second.release, null)
  assert.equal(other.spentToday, '0')
  first.release()
  first.release()
  assert.equal((await reserve()).spentToday, '0')
})

test('reject invalid 402, wrong asset and missing daily context before preview', async () => {
  const wwwAuthenticate = quoteChallenge({ ...d, token: d.policy }).headers.get('www-authenticate')
  await assert.rejects(inspectMppChallenge({ status: 200, wwwAuthenticate }), /402/)
  await assert.rejects(inspectMppChallenge({ status: 402, wwwAuthenticate }), /Testnet/)
  await assert.rejects(previewPayment({ merchant: d.merchant, amount: '10' }, merchants), /spentToday/)
})

test('stdio negotiates, lists five tools, calls config and rejects malformed input', () => {
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    ...[merchants, []].map((list, i) => ({ id: 3 + i, method: 'tools/call',
      params: { name: 'orbitcap_create_merchant_config', arguments: { merchants: list } } })),
  ]
  const input = messages.map(m => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n'
  const child = spawnSync(process.execPath, ['packages/mcp-guard/server.ts'], { input, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3, 4])
  assert.equal(replies[1].result.tools.length, 5)
  assert.deepEqual(replies[2].result.structuredContent.merchants, merchants)
  assert.equal(replies[3].result.isError, true)
})
