import {Challenge, Receipt} from 'mppx'
import {charge} from '@stellar/mpp/charge'
import deployment from '../../deployments/testnet.json' with {type:'json'}
import {checkTransaction, hex} from './transactions.ts'

export const price = '1000000'

// Signed merchants bind the challenge to their in-memory HMAC key. A read-only
// console issues a fresh, inspection-only ID and never accepts a credential.
export function quoteChallenge(d: {token:string, merchant:string}, secretKey?: string) {
  const request = {
    currency:d.token, recipient:d.merchant, amount:price,
    externalId:hex(crypto.getRandomValues(new Uint8Array(8))),
    methodDetails:{network:'stellar:testnet' as const, credentialTypes:['signedHash' as const]},
  }
  const challenge = Challenge.fromMethod(charge, {
    ...(secretKey ? {secretKey} : {id:crypto.randomUUID()}),
    realm:'orbitcap.testnet', expires:new Date(Date.now()+180_000).toISOString(), request,
  })
  return new Response(null, {status:402, headers:{
    'WWW-Authenticate':Challenge.serialize(challenge),
    'Cache-Control':'no-store', 'Access-Control-Expose-Headers':'WWW-Authenticate',
  }})
}

export async function inspectWire(url: string) {
  const tx = await checkTransaction('allowed', url)
  const {receipt, mode} = deployment.proofs.allowed
  if (receipt.status !== 'success' || receipt.reference !== tx.hash || mode !== 'signedHash')
    throw new Error('Invalid recorded payment receipt')
  const confirmed = tx.verified && tx.invocation?.authEntry
  // The original 402 ID and expiry were never persisted. Keep today's
  // challenge separate from the historical authorization and merchant receipt.
  return {
    source:'recorded-payment', verified:Boolean(confirmed), reason:tx.reason,
    hash:tx.hash, ledger:tx.ledger, invocation:confirmed ? tx.invocation : null,
    credentialType:mode, receipt, receiptHeader:Receipt.serialize(Receipt.from({...receipt, status:receipt.status})),
  }
}
