import {charge} from '@stellar/mpp/charge'
import {Challenge, Credential, Receipt} from 'mppx'
import {Keypair, Transaction} from '@stellar/stellar-sdk'
import {randomBytes} from 'node:crypto'
import {networkPassphrase, server, token, type Deployment} from './network.ts'

type SignedHash = {type:'signedHash',hash:string,sourceSignature:string}
export const price='1000000'
export const payer = (account:string) => 'did:pkh:stellar:testnet:'+account

// The stock verifier parses the payer as a G key. The smart-account extension
// binds the C payer to its deployed agent and to a confirmed transfer envelope.
// One process owns the short-lived challenges. Restart invalidates every ID.
export function merchant(d:Deployment) {
  const secretKey=randomBytes(32).toString('hex')
  const used=new Map<string,number>()
  return async (auth?:string)=>{
    if(!auth){
      const challenge=Challenge.fromMethod(charge,{
        secretKey,realm:'orbitcap.testnet',expires:new Date(Date.now()+180000).toISOString(),
        request:{currency:token,recipient:d.merchant,amount:price,externalId:randomBytes(8).toString('hex'),
          methodDetails:{network:'stellar:testnet',credentialTypes:['signedHash']}}
      })
      return new Response(null,{status:402,headers:{'WWW-Authenticate':Challenge.serialize(challenge)}})
    }
    const {challenge,payload,source}=Credential.deserialize<SignedHash>(auth)
    const {hash,sourceSignature}=charge.schema.credential.payload.parse(payload) as SignedHash
    const expires=Date.parse(challenge.expires??'')
    if(payload.type!=='signedHash'||!Challenge.verify(challenge,{secretKey})||!(expires>Date.now())||
      source!==payer(d.account)||!Keypair.fromPublicKey(d.agent).verify(
        Buffer.from(challenge.id+':'+hash),Buffer.from(sourceSignature,'hex'))) throw Error('Invalid charge proof')
    const confirmed=await server.getTransaction(hash)
    if(confirmed.status!=='SUCCESS') throw Error('Transfer unconfirmed')
    const tx=new Transaction(confirmed.envelopeXdr,networkPassphrase)
    const op=tx.operations[0]
    if(tx.operations.length!==1||op.type!=='invokeHostFunction'||op.func.type!=='hostFunctionTypeInvokeContract')
      throw Error('Not a single payment')
    const {Address,scValToNative}=await import('@stellar/stellar-sdk')
    const call=op.func.value
    const [from,to,n]=call.args.map(x=>scValToNative(x))
    const authEntry=op.auth?.[0]?.credentials
    const nonce=authEntry?.type==='sorobanCredentialsAddressV2'?authEntry.addressV2.nonce:null
    if(Address.fromScAddress(call.contractAddress).toString()!==token||call.functionName.toString()!=='transfer'||
       from!==d.account||to!==d.merchant||String(n)!==price||nonce!==BigInt.asIntN(64,BigInt('0x'+challenge.request.externalId)))
      throw Error('Challenge and transfer differ')
    for(const [id,until] of used) if(until<Date.now()) used.delete(id)
    if(used.has(challenge.id)||expires<=Date.now()) throw Error('Expired or duplicate charge')
    used.set(challenge.id,expires)
    const receipt=Receipt.from({method:'stellar',status:'success',reference:hash,timestamp:new Date().toISOString()})
    return Response.json({ledger:confirmed.ledger,closeTime:confirmed.createdAt,network:'testnet'},
      {headers:{'Payment-Receipt':Receipt.serialize(receipt)}})
  }
}
