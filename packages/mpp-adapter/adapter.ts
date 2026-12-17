import {Challenge,Credential,Receipt} from 'mppx'
import {charge} from '@stellar/mpp/charge'
import {Ed25519Signer,signAuthEntryWithSigners} from 'smart-account-kit'
import {Contract,Keypair,Operation,TransactionBuilder,rpc,xdr,scValToNative,SorobanDataBuilder} from '@stellar/stellar-sdk'
import {addr,amount,balance,invoke,networkPassphrase,raw,ruleArgs,server,simulate,state,submit,token,verifier,type Deployment} from './network.ts'
import {payer,price} from './merchant.ts'

export type Scenario='allowed'|'rogue'|'over'
export const errors:Record<number,string>={4101:'AgentFrozen',4102:'MerchantNotAllowed',4103:'PerTxLimitExceeded',4104:'RollingBudgetExceeded',4105:'OnlyTransferAllowed'}
export function diagnosticCode(events:xdr.DiagnosticEvent[]=[]){
  for(const {event} of events){
    const [kind,err]=event.body.value.topics.map(t=>scValToNative(t))
    if(kind==='error'&&err?.type==='contract'&&errors[err.code]) return Number(err.code)
  }
}
export function errorCode(message:string) {
  return Number(message.match(/(?:Contract, #|Error\(Contract, #)(410[1-5])/)?.[1])||undefined
}
export class OrbitCapMppAdapter {
  d:Deployment
  #resources?:xdr.SorobanTransactionData
  #agent:Keypair
  #cfo:Keypair
  constructor(d:Deployment,keys:{agent:Keypair,cfo:Keypair}){
    this.d=d
    this.#agent=keys.agent
    this.#cfo=keys.cfo
    if(keys.agent.publicKey()!==d.agent||keys.cfo.publicKey()!==d.cfo||d.token!==token||d.verifier!==verifier)
      throw Error('Mismatched testnet identity')
  }
  toggle(frozen:boolean){
    return invoke(this.#cfo,new Contract(this.d.policy).call(frozen?'freeze_agent':'unfreeze_agent',...ruleArgs(this.d)))
  }
  async prepare(to:string,n:string,externalId:string){
    const d=this.d
    const args=[addr(d.account),addr(to),amount(n)]
    const op=(auth:xdr.SorobanAuthorizationEntry[]=[])=>Operation.invokeContractFunction({contract:token,function:'transfer',args,auth})
    const tx=await raw(d.cfo,op())
    const recorded=await simulate(tx,'record')
    const [entry]=recorded.result.auth
    if(recorded.result.auth.length!==1) throw Error('Unexpected auth tree')
    const c=entry.credentials
    if(c.type!=='sorobanCredentialsAddress'&&c.type!=='sorobanCredentialsAddressV2') throw Error('Invalid credentials '+c.type)
    const creds=new xdr.SorobanAddressCredentials({...c.value,nonce:BigInt.asIntN(64,BigInt('0x'+externalId))})
    const bound=new xdr.SorobanAuthorizationEntry({rootInvocation:entry.rootInvocation,
      credentials:xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)})
    const signed=await signAuthEntryWithSigners(bound,[new Ed25519Signer(this.#agent,verifier)],{
      authDigestScheme:'preimage-v1',networkPassphrase,contextRuleIds:[d.ruleId],expiration:recorded.latestLedger+48
    })
    const ready=TransactionBuilder.cloneFrom(tx).clearOperations().addOperation(op([signed])).build()
    const checked=await server.simulateTransaction(ready,undefined,'enforce')
    if(rpc.Api.isSimulationSuccess(checked)) this.#resources=checked.transactionData.build()
    return {ready,recorded,checked,nonce:creds.nonce}
  }
  async execute(url:string,scenario:Scenario,opts:{expectFailureCode?:number}={}) {
    const d=this.d
    const [response,current]=await Promise.all([fetch(url),state(d)])
    if(response.status!==402) throw Error('Missing MPP challenge')
    const challenge=Challenge.fromResponse(response,{methods:[charge]})
    const request=challenge.request
    if(challenge.method!=='stellar'||challenge.intent!=='charge'||request.currency!==token||
       request.recipient!==d.merchant||request.amount!==price||request.methodDetails?.network!=='stellar:testnet'||
       !request.externalId) throw Error('Unexpected merchant terms')
    const to=scenario==='rogue'?d.rogue:request.recipient
    const n=scenario==='over'?String(BigInt(current.config.max_per_tx)+1n):request.amount
    const {ready,checked,nonce,recorded}=await this.prepare(to,n,request.externalId)
    const before=BigInt(current.balance)
    if(!rpc.Api.isSimulationSuccess(checked)){
      if(!('error' in checked)) throw Error('No auth verdict')
      const code=diagnosticCode(checked.events)??errorCode(checked.error)
      if(!code) throw Error(checked.error)
      // Failed simulations omit resources. Reuse the last authorized payment's
      // footprint only, with the new nonce and actual recipient ledger key.
      // The operation, signatures and authorization are always fresh.
      let failure
      if(this.#resources){
        const data=new SorobanDataBuilder(this.#resources)
        const recipient=recorded.transactionData.getReadWrite().find(k=>k.type==='account')
        data.setReadWrite(data.getReadWrite().map(k=>{
          if(k.type==='account'&&recipient) return recipient
          if(k.type!=='contractData'||k.contractData.key.type!=='scvLedgerKeyNonce') return k
          return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({...k.contractData,
            key:xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({nonce}))}))
        }))
        const attempt=TransactionBuilder.cloneFrom(ready,{sorobanData:data.build()}).build()
        const proof=await submit(attempt,this.#cfo,true)
        const result=await server.getTransaction(proof.hash)
        if(result.status!=='FAILED') throw Error('Unable to confirm failure '+proof.url)
        const actual=diagnosticCode(result.diagnosticEventsXdr)
        if(actual!==code) throw Error('Unverified failure '+proof.url+' expected '+code+' actual '+actual+
          ' diagnostics '+JSON.stringify(result.diagnosticEventsXdr?.map(x=>x.event.body.value.topics.map(t=>scValToNative(t))).slice(-5)))
        failure=proof
      }
      const delta=(await balance(d))-before
      if(delta!==0n) throw Error('Treasury changed while checking refusal')
      return {scenario,code,error:errors[code],status:'BLOCKED',delta,ledger:failure?.ledger??checked.latestLedger,hash:failure?.hash,url:failure?.url,mode:failure?'failed-transaction':'enforce-simulation'}
    }
    if(scenario!=='allowed' || opts.expectFailureCode!==undefined) throw Error('Policy would allow this scenario. Stopped before submission.')
    const proof=await submit(rpc.assembleTransaction(ready,checked).build(),this.#cfo)
    const signature=this.#agent.sign(Buffer.from(challenge.id+':'+proof.hash))
    const authorization=Credential.serialize(Credential.from({challenge,source:payer(d.account),
      payload:{type:'signedHash',hash:proof.hash,sourceSignature:Buffer.from(signature).toString('hex')}}))
    const [paid,after]=await Promise.all([fetch(url,{headers:{authorization}}),balance(d)])
    if(!paid.ok||Receipt.fromResponse(paid).reference!==proof.hash||after-before!==-BigInt(n))
      throw Error('Settlement needs reconciliation '+proof.url)
    return {scenario,...proof,delta:after-before,mode:'signedHash',receipt:Receipt.fromResponse(paid),quote:await paid.json()}
  }
}
