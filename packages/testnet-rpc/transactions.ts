// Single-transaction verification wrapper sharing the exact same tiered core as proofs.ts.
import defaultDeployment from '../../deployments/testnet.json' with { type: 'json' }
import defaultPins from '../../deployments/proof-pins.json' with { type: 'json' }
import defaultWitness from '../../deployments/witness/testnet-6248300.json' with { type: 'json' }
import { TESTNET_RPC, type RpcContext } from './client.ts'
import { resolveProof, type HorizonRootState } from './history.ts'
import { EXPECTED_CODES, PROOF_KEYS, type Key, type TxRow } from './report.ts'
import {
  hex,
  verifyWitnessBundle,
  type DeploymentWithProofs,
  type ProofPins,
  type WitnessBundle,
} from './witness.ts'

export const expectedCodes = EXPECTED_CODES
export type ProofKey = Key
export const proofKeys = PROOF_KEYS
export { hex }

export async function checkTransaction(
  key: ProofKey,
  urlOrCtx: string | RpcContext = TESTNET_RPC,
  opts: {
    d?: DeploymentWithProofs
    pins?: ProofPins
    witness?: Uint8Array | string | WitnessBundle
    mode?: 'auto' | 'rpc-only' | 'offline'
  } = {}
): Promise<TxRow> {
  const ctx: RpcContext = typeof urlOrCtx === 'string' ? { rpcUrl: urlOrCtx } : urlOrCtx
  const d = (opts.d ?? defaultDeployment) as DeploymentWithProofs
  const pins = (opts.pins ?? defaultPins) as ProofPins
  const witnessInput = opts.witness ?? (defaultWitness as unknown as WitnessBundle)
  const verifiedWitness = await verifyWitnessBundle(witnessInput, pins, d)
  const horizonState: HorizonRootState = {
    checked: false,
    ok: false,
    conflict: false,
    reason: null,
    window: null,
  }
  const outcome = await resolveProof(key, ctx, {
    d,
    pins,
    witnessRow: verifiedWitness.rows.get(key) ?? null,
    witnessOk: verifiedWitness.ok,
    rpcHealth: null,
    horizonState,
    mode: opts.mode ?? 'auto',
  })
  return outcome.row
}
