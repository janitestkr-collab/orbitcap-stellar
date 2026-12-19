import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { inspectMppChallenge, type Merchant } from '../../packages/mcp-guard/index.ts'
import { quoteChallenge } from '../../packages/testnet-rpc/wire.ts'
import deployment from '../../deployments/testnet.json' with { type: 'json' }

// New endpoint, existing approved payout address. Replace the URL and payee together.
const payee = deployment.merchant
const rules: Merchant[] = [{ address: payee, perTx: '1000000', daily: '3000000', actions: ['mpp'] }]
const shop = createServer((_, response) => {
  const quote = quoteChallenge({ merchant: payee, token: deployment.token })
  response.writeHead(quote.status, Object.fromEntries(quote.headers)).end()
})
shop.listen(0, '127.0.0.1')
try {
  await once(shop, 'listening')
  const address = shop.address()
  if (!address || typeof address === 'string') throw Error('Missing port')
  const response = await fetch('http://127.0.0.1:' + address.port + '/forecast')
  const challenge = { status: response.status, wwwAuthenticate: response.headers.get('www-authenticate') ?? '' }
  for (const spentToday of ['0', '2500000']) {
    const verdict = await inspectMppChallenge({ ...challenge, spentToday }, rules)
    console.log(verdict)
    assert.equal(verdict.allowed, spentToday === '0')
  }
} finally {
  shop.close()
}
