import {Address, Networks, Transaction, scValToNative, xdr} from '@stellar/stellar-sdk/base'
import type {Api} from '@stellar/stellar-sdk/rpc'
import deployment from '../../deployments/testnet.json' with {type:'json'}
import {readRpc} from './client.ts'

// These are the six *proof* transactions, not the separate deployment log.
export const expectedCodes = {
  allowed: null, rogue: 4102, over: 4103, freeze: null, postFreeze: 4101, unfreeze: null,
} as const
export type ProofKey = keyof typeof expectedCodes
export const proofKeys = Object.keys(expectedCodes) as ProofKey[]
export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

function diagnosticCode(events: string[] = []) {
  for (const encoded of events) {
    const {event} = xdr.DiagnosticEvent.fromXDR(encoded, 'base64')
    if (!event.contractId || Address.contract(event.contractId.value).toString() !== deployment.policy) continue
    const [kind, error] = event.body.value.topics.map(t => scValToNative(t))
    if (kind === 'error' && error?.type === 'contract') return Number(error.code)
  }
  return null
}

// Only public, decoded fields cross the API boundary. Never return signatures,
// authorization credentials, an entire envelope or diagnostic log text.
function readInvocation(tx: Transaction, key: ProofKey, ledger: number) {
  const [op] = tx.operations
  if (tx.source !== deployment.cfo || tx.operations.length !== 1 ||
      op.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract')
    throw new Error('Unexpected operation')
  const call = op.func.value
  const contract = Address.fromScAddress(call.contractAddress).toString()
  const fn = call.functionName.toString()
  const args = call.args.map(v => scValToNative(v))
  if (key === 'freeze' || key === 'unfreeze') {
    if (contract !== deployment.policy || fn !== key + '_agent' || args.length !== 2 ||
        args[0] !== deployment.account || args[1] !== deployment.ruleId)
      throw new Error('Unexpected policy action')
    return {contract, fn, account: deployment.account, ruleId: deployment.ruleId}
  }

  const [from, to, amount] = args
  const entry = op.auth?.[0]
  const credentials = entry?.credentials
  if (contract !== deployment.token || fn !== 'transfer' || args.length !== 3 ||
      from !== deployment.account || to !== (key === 'rogue' ? deployment.rogue : deployment.merchant) ||
      amount !== (key === 'over' ? 5_000_001n : 1_000_000n) || op.auth?.length !== 1 ||
      !entry || credentials?.type !== 'sorobanCredentialsAddressV2')
    throw new Error('Unexpected payment')
  const {address, nonce, signatureExpirationLedger, signature} = credentials.addressV2
  const root = entry.rootInvocation
  if (Address.fromScAddress(address).toString() !== from || signatureExpirationLedger < ledger ||
      signature.type === 'scvVoid' || root.subInvocations.length !== 0 ||
      root.function.type !== 'sorobanAuthorizedFunctionTypeContractFn' ||
      root.function.value.toXDR('base64') !== call.toXDR('base64'))
    throw new Error('Unexpected payment authorization')
  return {
    contract, fn, account:String(from), recipient:String(to), amount:String(amount),
    authEntry: {
      type:credentials.type, nonce:String(nonce), signatureExpirationLedger,
      // The adapter encodes the challenge external ID as a signed 64-bit nonce.
      externalId: BigInt.asUintN(64, nonce).toString(16).padStart(16, '0'),
    },
  }
}

export async function checkTransaction(key: ProofKey, url: string) {
  const proof = deployment.proofs[key]
  const expectedCode = expectedCodes[key]
  const expectedStatus = expectedCode === null ? 'SUCCESS' : 'FAILED'
  const base = {
    key, hash:proof.hash, expectedLedger:proof.ledger, expectedStatus, expectedCode,
    verified:false, status:'UNAVAILABLE', ledger:null, code:null, invocation:null, envelopeHash:null,
  }
  let tx: Api.RawGetTransactionResponse
  try {
    tx = await readRpc(url, 'getTransaction', {hash:proof.hash})
  } catch {
    return {...base, reason:'Transaction RPC unavailable'}
  }
  const observed = {
    ...base, status:tx.status, ledger:tx.ledger ?? null, latestLedger:tx.latestLedger,
    oldestLedger:tx.oldestLedger, rpcHash:tx.txHash,
  }
  if (tx.status === 'NOT_FOUND') {
    return {...observed, reason:proof.ledger < tx.oldestLedger
      ? 'Outside RPC history. Check the explorer.' : 'Transaction not found by this RPC'}
  }
  try {
    if (!tx.envelopeXdr || !tx.ledger) throw new Error()
    const envelope = new Transaction(tx.envelopeXdr, Networks.TESTNET)
    const envelopeHash = hex(envelope.hash())
    const code = diagnosticCode(tx.diagnosticEventsXdr)
    const invocation = readInvocation(envelope, key, tx.ledger)
    const receipt = deployment.proofs.allowed.receipt
    const reason =
      tx.txHash !== proof.hash || envelopeHash !== proof.hash ? 'Transaction hash mismatch' :
      tx.ledger !== proof.ledger || tx.ledger > tx.latestLedger ? 'Ledger mismatch' :
      tx.status !== expectedStatus ? 'Unexpected transaction status' :
      code !== expectedCode ? 'Policy diagnostic mismatch' :
      key === 'allowed' && (receipt.reference !== proof.hash || receipt.status !== 'success' ||
        receipt.method !== 'stellar' || deployment.proofs.allowed.mode !== 'signedHash') ? 'Receipt mismatch' :
      null
    return {...observed, code, invocation, envelopeHash, verified:reason === null, reason}
  } catch {
    return {...observed, reason:'Missing or inconsistent transaction evidence'}
  }
}
