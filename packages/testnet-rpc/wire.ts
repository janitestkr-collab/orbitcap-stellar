import { Challenge, Receipt } from 'mppx'
import { charge } from '@stellar/mpp/charge'
import defaultDeployment from '../../deployments/testnet.json' with { type: 'json' }
import defaultPins from '../../deployments/proof-pins.json' with { type: 'json' }
import defaultWitness from '../../deployments/witness/testnet-6248300.json' with { type: 'json' }
import { TESTNET_RPC, type RpcContext } from './client.ts'
import { resolveProof, type HorizonRootState } from './history.ts'
import {
  hex,
  verifyWitnessBundle,
  type DeploymentWithProofs,
  type ProofPins,
  type WitnessBundle,
} from './witness.ts'

export const price = '1000000'

// Signed merchants bind the challenge to their in-memory HMAC key. A read-only
// console issues a fresh, inspection-only ID and never accepts a credential.
export function quoteChallenge(d: { token: string; merchant: string }, secretKey?: string) {
  const request = {
    currency: d.token,
    recipient: d.merchant,
    amount: price,
    externalId: hex(crypto.getRandomValues(new Uint8Array(8))),
    methodDetails: { network: 'stellar:testnet' as const, credentialTypes: ['signedHash' as const] },
  }
  const challenge = Challenge.fromMethod(charge, {
    ...(secretKey ? { secretKey } : { id: crypto.randomUUID() }),
    realm: 'orbitcap.testnet',
    expires: new Date(Date.now() + 180_000).toISOString(),
    request,
  })
  return new Response(null, {
    status: 402,
    headers: {
      'WWW-Authenticate': Challenge.serialize(challenge),
      'Cache-Control': 'no-store',
      'Access-Control-Expose-Headers': 'WWW-Authenticate',
    },
  })
}

export async function inspectWire(
  urlOrCtx: string | RpcContext = TESTNET_RPC,
  inputs: {
    d?: DeploymentWithProofs
    pins?: ProofPins
    witness?: Uint8Array | string | WitnessBundle
    mode?: 'auto' | 'rpc-only' | 'offline'
  } = {}
) {
  const ctx: RpcContext = typeof urlOrCtx === 'string' ? { rpcUrl: urlOrCtx } : urlOrCtx
  const d = (inputs.d ?? defaultDeployment) as DeploymentWithProofs
  const pins = (inputs.pins ?? defaultPins) as ProofPins
  const witnessInput = inputs.witness ?? (defaultWitness as unknown as WitnessBundle)

  const verifiedWitness = await verifyWitnessBundle(witnessInput, pins, d)
  const horizonState: HorizonRootState = {
    checked: false,
    ok: false,
    conflict: false,
    reason: null,
    window: null,
  }
  const outcome = await resolveProof('allowed', ctx, {
    d,
    pins,
    witnessRow: verifiedWitness.rows.get('allowed') ?? null,
    witnessOk: verifiedWitness.ok,
    rpcHealth: null,
    horizonState,
    mode: inputs.mode ?? 'auto',
  })
  const tx = outcome.row
  const { receipt, mode } = d.proofs.allowed
  if (!receipt || receipt.status !== 'success' || receipt.reference !== tx.hash || mode !== 'signedHash') {
    throw new Error('Invalid recorded payment receipt')
  }
  const hasConfirmedInvocation =
    (tx.verified || (tx.provider === 'horizon' && tx.result === 'anchored')) &&
    Boolean(tx.invocation?.authEntry)
  // The original 402 ID and expiry were never persisted. Keep today's
  // challenge separate from the historical authorization and merchant receipt.
  return {
    source: 'recorded-payment',
    manifestId: pins.manifestId,
    verified: Boolean(tx.provider === 'rpc' && tx.verified && tx.invocation?.authEntry),
    reason: tx.reason,
    provider: tx.provider,
    result: tx.result,
    trace: tx.trace,
    headerHash: tx.headerHash,
    hash: tx.hash,
    ledger: tx.ledger,
    invocation: hasConfirmedInvocation ? tx.invocation : null,
    credentialType: mode,
    receipt,
    receiptHeader: Receipt.serialize(Receipt.from({ ...receipt, status: 'success' })),
  }
}
