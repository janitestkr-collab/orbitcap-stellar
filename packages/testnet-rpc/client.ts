// Read-only Testnet transport shared by Node, the Worker and the proof CLI.
import {
  Account, Address, Contract, Networks, TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from '@stellar/stellar-sdk/base'
import type {Api} from '@stellar/stellar-sdk/rpc'
import type {Deployment} from '../mpp-adapter/network.ts'

export const TESTNET_RPC = 'https://soroban-testnet.stellar.org'
export const refusals: Record<number, string> = {
  4101: 'AgentFrozen', 4102: 'MerchantNotAllowed', 4103: 'PerTxLimitExceeded',
  4104: 'RollingBudgetExceeded', 4105: 'OnlyTransferAllowed',
}

interface ReadMethods {
  getLatestLedger: Api.RawGetLatestLedgerResponse
  getEvents: Api.RawGetEventsResponse
  getLedgerEntries: Api.RawGetLedgerEntriesResponse
  getTransaction: Api.RawGetTransactionResponse
  simulateTransaction: Api.RawSimulateTransactionResponse
}

export async function readRpc<M extends keyof ReadMethods>(
  url: string, method: M, params: object,
): Promise<ReadMethods[M]> {
  const response = await fetch(url, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc:'2.0', id:1, method, params}),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error('Testnet RPC unavailable')
  const data = await response.json() as {error?: unknown, result?: ReadMethods[M]}
  const ledger = data.result && ('sequence' in data.result ? data.result.sequence : data.result.latestLedger)
  if (data.error || !data.result || !ledger || !Number.isSafeInteger(ledger) || ledger <= 0)
    throw new Error('Missing Testnet RPC result')
  return data.result
}

export const address = (id: string) => new Address(id).toScVal()
export const ruleArgs = (d: Deployment) => [address(d.account), xdr.ScVal.scvU32(d.ruleId)]
const symbol = (name: string) => nativeToScVal(name, {type:'symbol'})
const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(
  Object.entries(fields).map(([key, val]) => new xdr.ScMapEntry({key:symbol(key), val})),
)

export function simulate(
  rpcUrl: string, d: Deployment, contract: string, fn: string, args: xdr.ScVal[],
) {
  // A fresh unsigned envelope is only ever sent to simulateTransaction.
  const tx = new TransactionBuilder(new Account(d.cfo, '0'), {networkPassphrase: Networks.TESTNET, fee:'100'})
    .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(0).build()
  return readRpc(rpcUrl, 'simulateTransaction', {transaction: tx.toXDR(), authMode: 'record'})
}

export function simulationValue(sim: Api.RawSimulateTransactionResponse) {
  const result = sim.results?.[0]?.xdr
  if (sim.error || !result || sim.restorePreamble) throw new Error('Testnet simulation unavailable')
  return scValToNative(xdr.ScVal.fromXDR(result, 'base64'))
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
  const args = method === 'approve' ? [account, to, n, xdr.ScVal.scvU32(0)]
    : method === 'transfer_from' ? [address(d.agent), account, to, n] : [account, n]
  const context = xdr.ScVal.scvVec([symbol('Contract'), map({
    args: xdr.ScVal.scvVec(args), contract: address(d.token), fn_name: symbol(method),
  })])
  return [context, xdr.ScVal.scvVec([address(d.agent)]), map({id:xdr.ScVal.scvU32(d.ruleId)}), account]
}

export async function previewPolicy(d: Deployment, rpcUrl: string, body: Record<string, unknown>) {
  const method = body.method === undefined ? 'transfer' : body.method
  if (method !== 'transfer' && method !== 'approve' && method !== 'transfer_from' && method !== 'burn')
    return {status:400, body:{error:'Unsupported token method'}}
  const merchant = typeof body.merchant === 'string' ? body.merchant.trim() : ''
  let to: xdr.ScVal
  let amount: xdr.ScVal
  try {
    if (!/^[GCMW][A-Z2-7]{55,68}$/.test(merchant)) throw new Error()
    to = address(merchant)
  } catch {
    return {status:400, body:{error:'Invalid Stellar merchant address'}}
  }
  try {
    amount = nativeToScVal(BigInt(stroops(body.amount)), {type:'i128'})
  } catch {
    return {status:400, body:{error:'Expected positive stroop string'}}
  }
  const entrypoint = method === 'transfer' ? 'preview' : 'enforce'
  const args = method === 'transfer' ? [...ruleArgs(d), to, amount] : enforceArgs(d, method, to, amount)
  try {
    const sim = await simulate(rpcUrl, d, d.policy, entrypoint, args)
    const metadata = {mode:'preview', method, entrypoint, ledger:sim.latestLedger}
    const match = sim.error?.match(/Error\(Contract, #(410[1-5])\)/)
    const code = Number(match?.[1])
    if (code && (method === 'transfer' ? code !== 4105 : code === 4105)) {
      return {status:200, body:{...metadata, status:'BLOCKED', code, error:refusals[code]}}
    }
    const remaining = simulationValue(sim)
    if (method === 'transfer' && typeof remaining === 'bigint' && remaining >= 0n)
      return {status:200, body:{...metadata, status:'ALLOWED', remaining:String(remaining)}}
  } catch {
    // Neither transport failures nor unexpected execution results prove a refusal.
  }
  return {status:502, body:{error:'No verifiable Soroban policy verdict. Retry the preview.'}}
}
