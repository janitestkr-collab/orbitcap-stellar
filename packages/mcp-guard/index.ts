import { Challenge } from 'mppx'
import { charge } from '@stellar/mpp/charge'
import { Networks } from '@stellar/stellar-sdk/base'
import d from '../../deployments/testnet.json' with { type: 'json' }
import { previewPolicy, readRpc, ruleArgs, simulate, simulationValue, TESTNET_RPC, type RpcContext } from '../testnet-rpc/client.ts'
import { verifyProofs } from '../testnet-rpc/proofs.ts'
import { buildJudgeReceipt } from '../testnet-rpc/report.ts'
import { amount, simulateMerchant, type Action, type Merchant } from './policy.ts'

export * from './policy.ts'
const testnet = { rpcUrl: TESTNET_RPC }

export async function checkPolicy(ctx: RpcContext = testnet) {
  const [net, sim] = await Promise.all([
    readRpc('getNetwork', {}, ctx),
    simulate(ctx, d, d.policy, 'state', ruleArgs(d)),
  ])
  if (net.passphrase !== Networks.TESTNET || sim.restorePreamble) throw Error('Testnet state unavailable')
  const { frozen, config, spent } = simulationValue(sim)
  if (config.token !== d.token || config.cfo !== d.cfo || typeof frozen !== 'boolean' ||
      typeof spent !== 'bigint' || !Array.isArray(config.allowed_merchants))
    throw Error('Unexpected policy state')
  const left = BigInt(config.rolling_limit) - spent
  return {
    source: 'soroban', ledger: sim.latestLedger, policy: d.policy, account: d.account,
    token: config.token, frozen, merchants: config.allowed_merchants,
    perTx: String(config.max_per_tx), rolling: String(config.rolling_limit),
    periodLedgers: config.period_ledgers, spent: String(spent), remaining: String(left > 0n ? left : 0n),
  }
}

export interface Payment {
  merchant: string
  amount: string
  method?: 'transfer' | 'approve' | 'transfer_from' | 'burn'
  spentToday?: string
}

async function preflight(payment: Payment, action: Action, rules?: Merchant[], ctx: RpcContext = testnet) {
  amount(payment.amount)
  if (rules && payment.spentToday === undefined) throw Error('Provide confirmed merchant spentToday in stroops.')
  const local = rules ? simulateMerchant(rules, payment.merchant, payment.amount, payment.spentToday!, action) : null
  const { status, body } = await previewPolicy(d, ctx, { ...payment })
  if (status !== 200 || !('status' in body)) throw Error(body.error ?? 'Preview unavailable')
  return {
    source: 'soroban-simulation', merchant: payment.merchant, amount: payment.amount,
    ...body, sorobanStatus: body.status, status: local?.allowed === false ? "BLOCKED" : body.status, local, allowed: body.status === 'ALLOWED' && (local?.allowed ?? true),
  }
}

export function previewPayment(payment: Payment, rules?: Merchant[], ctx?: RpcContext) {
  return preflight(payment, 'transfer', rules, ctx)
}

export async function verifyFreezeProof(ctx: RpcContext = testnet) {
  const report = await verifyProofs({ mode: 'horizon', ctx })
  return {
    ...buildJudgeReceipt(report),
    transactions: report.transactions.map(({ key, observedHash, ledger, status, provider, result, trace, code }) =>
      ({ key, observedHash, ledger, status, provider, result, trace, code })),
  }
}

export interface ChallengeInput {
  status: number
  wwwAuthenticate: string
  spentToday?: string
}

export async function inspectMppChallenge(input: ChallengeInput, rules?: Merchant[], ctx?: RpcContext) {
  const header = input.wwwAuthenticate
  if (input.status !== 402 || typeof header !== 'string' || header.length > 16384 ||
      !/^Payment /i.test(header) || /[\r\n]/.test(header)) throw Error('Expected HTTP 402 and a Payment challenge.')
  const challenge = Challenge.deserialize(header)
  if (challenge.method !== 'stellar' || challenge.intent !== 'charge' || !challenge.realm ||
      !challenge.id || !(Date.parse(challenge.expires ?? '') > Date.now()))
    throw Error('Expected an unexpired Stellar charge.')
  const req = charge.schema.request.parse(challenge.request)
  if (req.currency !== d.token || req.methodDetails?.network !== 'stellar:testnet' ||
      !req.methodDetails.credentialTypes?.includes('signedHash') || !req.recipient ||
      !/^[a-f0-9]{16}$/i.test(req.externalId ?? ''))
    throw Error('Expected Testnet XLM, signedHash and an 8-byte externalId.')
  const result = await preflight({
    merchant: req.recipient, amount: req.amount, spentToday: input.spentToday,
  }, 'mpp', rules, ctx)
  if (Date.parse(challenge.expires!) <= Date.now()) throw Error('Charge expired during preview.')
  return { ...result, realm: challenge.realm, expires: challenge.expires, merchantAuthenticated: false }
}
