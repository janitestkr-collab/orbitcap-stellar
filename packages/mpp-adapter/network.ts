import {
  Address, Asset, Contract, Keypair, Networks, Operation, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr, type Transaction
} from '@stellar/stellar-sdk'
import {setTimeout as delay} from 'node:timers/promises'

export const rpcUrl = 'https://soroban-testnet.stellar.org'
export const server = new rpc.Server(rpcUrl)
export const networkPassphrase = Networks.TESTNET
export const token = Asset.native().contractId(networkPassphrase)
export const accountHash = 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1'
export const verifier = 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4'
export const addr = (a:string) => new Address(a).toScVal()
export const amount = (a:string|bigint) => nativeToScVal(BigInt(a),{type:'i128'})
export const sym = (s:string) => nativeToScVal(s,{type:'symbol'})
export const vec = xdr.ScVal.scvVec
export const entry = (key:xdr.ScVal,val:xdr.ScVal)=>new xdr.ScMapEntry({key,val})
export const encodeConfig = (c:Policy) => xdr.ScVal.scvMap([
  entry(sym('allowed_merchants'),vec(c.allowed_merchants.map(addr))),
  entry(sym('cfo'),addr(c.cfo)),entry(sym('max_per_tx'),amount(c.max_per_tx)),
  entry(sym('period_ledgers'),xdr.ScVal.scvU32(c.period_ledgers)),
  entry(sym('rolling_limit'),amount(c.rolling_limit)),entry(sym('token'),addr(c.token))
])
export interface Policy {
  allowed_merchants:string[],cfo:string,max_per_tx:string,period_ledgers:number,
  rolling_limit:string,token:string
}
export interface Deployment {
  account:string, policy:string, agent:string, merchant:string, rogue:string, cfo:string,
  ruleId:number,token:string, verifier:string, proofs?:unknown
}
export const link = (hash:string) => 'https://stellar.expert/explorer/testnet/tx/'+hash

export async function raw(source:string,op:xdr.Operation) {
  return new TransactionBuilder(await server.getAccount(source),{networkPassphrase,fee:'10000'})
    .addOperation(op).setTimeout(150).build()
}
export async function simulate(tx:Transaction,mode?:rpc.Api.SimulationAuthMode){
  const sim=await server.simulateTransaction(tx,undefined,mode)
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error('error' in sim?sim.error:'RPC simulation unavailable')
  if (!sim.result) throw new Error('Missing invocation result')
  return {...sim,result:sim.result}
}
export async function submit(tx:Transaction,signer:Keypair,expectFailure=false) {
  tx.sign(signer)
  const sent=await server.sendTransaction(tx)
  if (!['PENDING','DUPLICATE'].includes(sent.status)) {
    throw new Error('Submission '+sent.status+' '+sent.errorResult?.result.type)
  }
  for (let i=0;i<24;i++){
    await delay(1100)
    const result=await server.getTransaction(sent.hash)
    if (result.status==='NOT_FOUND') continue
    if (expectFailure !== (result.status==='FAILED')) {
      throw new Error('Unexpected '+result.status+' '+link(sent.hash))
    }
    return {hash:sent.hash,ledger:result.ledger,status:result.status,url:link(sent.hash)}
  }
  throw new Error('Confirmation pending '+link(sent.hash))
}
export async function invoke(signer:Keypair,op:xdr.Operation) {
  const tx=await raw(signer.publicKey(),op)
  const sim=await simulate(tx)
  const prepared=rpc.assembleTransaction(tx,sim).build()
  const proof=await submit(prepared,signer)
  return {...proof,value:scValToNative(sim.result.retval)}
}
export async function view(d:Deployment,contract:string,fn:string,...args:xdr.ScVal[]) {
  const sim=await simulate(await raw(d.cfo,new Contract(contract).call(fn,...args)))
  return {value:scValToNative(sim.result.retval),ledger:sim.latestLedger}
}
export const ruleArgs = (d:Deployment) => [addr(d.account),xdr.ScVal.scvU32(d.ruleId)]
export async function balance(d:Deployment) {
  return BigInt((await view(d,token,'balance',addr(d.account))).value)
}
export async function state(d:Deployment){
  const [policy,b]=await Promise.all([view(d,d.policy,'state',...ruleArgs(d)),balance(d)])
  const {config,frozen,spent}=policy.value
  const left=BigInt(config.rolling_limit)-BigInt(spent)
  return {...d,ledger:policy.ledger,network:'testnet',balance:b,config,frozen,spent,remaining:left<0n?0n:left}
}
