// Tiered proof resolution: Hot RPC -> Horizon + saved resultSet/diagnostics -> Offline witness.
// Zero node:* imports for Node / Edge Worker parity.
import { Networks, xdr } from '@stellar/stellar-sdk/base'
import {
  TransportError,
  parseCanonicalInt,
  readHorizon,
  readRpc,
  type RawGetHealthResponse,
  type RpcContext,
} from './client.ts'
import type { TxWindowBound } from './liveness.ts'
import {
  EXPECTED_CODES,
  type Evidence,
  type HorizonWindow,
  type Key,
  type TxRow,
} from './report.ts'
import {
  checkEnvelope,
  checkMeta,
  extractPolicyCodes,
  hex,
  sha256Hex,
  verifyAllowedReceipt,
  verifyResultSet,
  type DeploymentWithProofs,
  type ProofPins,
  type VerifiedWitnessRow,
} from './witness.ts'

export interface HorizonRootState {
  checked: boolean
  ok: boolean
  conflict: boolean
  reason: string | null
  window: HorizonWindow | null
  pending?: Promise<HorizonRootState>
}

export interface ResolveInputs {
  d: DeploymentWithProofs
  pins: ProofPins
  witnessRow: VerifiedWitnessRow | null
  witnessOk: boolean
  rpcHealth: RawGetHealthResponse | null
  horizonState: HorizonRootState
  mode: 'auto' | 'rpc-only' | 'horizon' | 'offline'
}

export interface ResolveOutcome {
  row: TxRow
  txBound: TxWindowBound | null
  issue: string | null
  rootXdrBytes?: Uint8Array | null
}

function isSuccessKey(key: Key): boolean {
  return EXPECTED_CODES[key] === null
}

async function ensureHorizonRoot(
  ctx: RpcContext,
  state: HorizonRootState
): Promise<HorizonRootState> {
  if (state.pending) return state.pending
  if (state.checked) return state
  state.pending = (async () => {
    try {
      const root = await readHorizon<Record<string, unknown>>('/', ctx)
      if (root.network_passphrase !== Networks.TESTNET) {
        state.ok = false
        state.conflict = true
        state.reason = 'NETWORK_MISMATCH'
        return state
      }
      const oldest = parseCanonicalInt(root.history_elder_ledger)
      const latest = parseCanonicalInt(root.history_latest_ledger)
      const closedAt = typeof root.history_latest_ledger_closed_at === 'string'
        ? root.history_latest_ledger_closed_at
        : null
      if (oldest === null || latest === null || oldest <= 0 || latest < oldest || !closedAt) {
        state.ok = false
        state.reason = 'HORIZON_ROOT_INVALID'
        return state
      }
      state.ok = true
      state.window = { oldest, latest, closedAt }
      return state
    } catch (err) {
      state.ok = false
      state.reason = err instanceof TransportError ? err.code : 'HORIZON_UNAVAILABLE'
      return state
    } finally {
      state.checked = true
    }
  })()
  return state.pending
}

function makeBaseRow(key: Key, d: DeploymentWithProofs): TxRow {
  const proof = d.proofs[key]
  const expectedCode = EXPECTED_CODES[key]
  const expectedStatus = expectedCode === null ? 'SUCCESS' : 'FAILED'
  return {
    key,
    hash: proof.hash,
    expectedLedger: proof.ledger,
    ledger: null,
    expectedStatus,
    status: 'UNAVAILABLE',
    expectedCode,
    code: null,
    observedHash: null,
    envelopeHash: null,
    headerHash: null,
    rootHash: null,
    provider: 'none',
    cause: null,
    result: 'missing',
    trace: expectedCode === null ? 'na' : 'missing',
    event: expectedCode === null ? 'missing' : 'na',
    cfoSignature: null,
    agentSignature: null,
    invocation: null,
    feeStroops: null,
    txResultIndex: null,
    verified: false,
    reason: null,
  }
}

function savedRowFromWitness(key: Key, d: DeploymentWithProofs, w: VerifiedWitnessRow, cause: string): TxRow {
  const base = makeBaseRow(key, d)
  const success = isSuccessKey(key)
  return {
    ...base,
    ledger: w.row.ledger,
    status: w.result.status ?? base.expectedStatus,
    code: w.meta.code,
    observedHash: null,
    envelopeHash: w.call.hash,
    headerHash: w.result.headerHash,
    rootHash: w.call.rootHash,
    provider: 'saved',
    cause,
    result: 'captured',
    trace: success ? 'na' : 'captured',
    event: success ? 'captured' : 'na',
    cfoSignature: w.call.cfoSignature,
    agentSignature: w.call.agentSignature,
    invocation: w.call.invocation,
    feeStroops: w.result.feeStroops,
    txResultIndex: w.result.txResultIndex,
    verified: false,
    reason: cause,
  }
}

export async function resolveProof(
  key: Key,
  ctx: RpcContext,
  inputs: ResolveInputs
): Promise<ResolveOutcome> {
  const { d, pins, witnessRow, witnessOk, rpcHealth, horizonState, mode } = inputs
  const proof = d.proofs[key]
  const expectedCode = EXPECTED_CODES[key]
  const expectedStatus = expectedCode === null ? 'SUCCESS' : 'FAILED'
  const success = expectedCode === null
  const base = makeBaseRow(key, d)

  // Offline mode: strictly zero network calls!
  if (mode === 'offline') {
    if (witnessOk && witnessRow) {
      return {
        row: savedRowFromWitness(key, d, witnessRow, 'OFFLINE_MODE'),
        txBound: null,
        issue: null,
        rootXdrBytes: witnessRow.call.rootXdrBytes,
      }
    }
    return {
      row: {
        ...base,
        provider: 'none',
        cause: 'WITNESS_UNVERIFIED',
        result: 'conflict',
        reason: 'WITNESS_UNVERIFIED',
      },
      txBound: null,
      issue: 'WITNESS_SHA_MISMATCH',
    }
  }

  // One RPC response supplies both window timestamps for TTL/freshness.
  // After rollover skip five redundant lookups, but never hide an in-window RPC gap.
  const outside = proof.ledger < (rpcHealth?.oldestLedger ?? 0)
  const direct = mode === 'horizon' || (mode === 'auto' && outside)
  if (direct && key !== 'allowed') {
    return resolveHorizon(key, ctx, inputs, null, outside ? 'OUTSIDE_RPC_HISTORY' : 'HORIZON_CHECK')
  }
  // Tier 1: Hot RPC getTransaction
  let rpcTx: Record<string, unknown> | null = null
  let rpcError: TransportError | null = null
  try {
    rpcTx = (await readRpc('getTransaction', { hash: proof.hash }, ctx)) as unknown as Record<string, unknown>
  } catch (err) {
    rpcError = err instanceof TransportError ? err : new TransportError('RPC_ERROR', 'Transaction RPC unavailable')
  }

  const txBound: TxWindowBound | null = rpcTx
    ? {
        oldestLedger: parseCanonicalInt(rpcTx.oldestLedger),
        oldestLedgerCloseTime: (rpcTx.oldestLedgerCloseTime as string | number | undefined) ?? null,
        latestLedger: parseCanonicalInt(rpcTx.latestLedger),
        latestLedgerCloseTime: (rpcTx.latestLedgerCloseTime as string | number | undefined) ?? null,
      }
    : null

  if (mode === 'horizon') {
    return resolveHorizon(key, ctx, inputs, txBound, 'HORIZON_CHECK')
  }

  let fallbackCause: string | null = null

  if (rpcTx && (rpcTx.status === 'SUCCESS' || rpcTx.status === 'FAILED')) {
    const hasTxHash = rpcTx.txHash !== undefined && rpcTx.txHash !== null
    const rpcHash = typeof rpcTx.txHash === 'string' ? rpcTx.txHash : null
    const hasLedger = rpcTx.ledger !== undefined && rpcTx.ledger !== null
    const rpcLedger = parseCanonicalInt(rpcTx.ledger)
    const hasFeeBump = rpcTx.feeBump !== undefined && rpcTx.feeBump !== null
    const rpcFeeBumpValid = typeof rpcTx.feeBump === 'boolean'
    const rpcFeeBump = rpcTx.feeBump === true
    const hasAppOrder = rpcTx.applicationOrder !== undefined && rpcTx.applicationOrder !== null
    const appOrder = parseCanonicalInt(rpcTx.applicationOrder)
    const envXdr = typeof rpcTx.envelopeXdr === 'string' ? rpcTx.envelopeXdr : null
    const resXdr = typeof rpcTx.resultXdr === 'string' ? rpcTx.resultXdr : null
    const metaXdr = typeof rpcTx.resultMetaXdr === 'string' ? rpcTx.resultMetaXdr : null
    const hasDiagField = rpcTx.diagnosticEventsXdr !== undefined && rpcTx.diagnosticEventsXdr !== null
    const diagXdr = Array.isArray(rpcTx.diagnosticEventsXdr)
      ? (rpcTx.diagnosticEventsXdr as string[])
      : undefined

    // 1. Immediate contradiction checks (CONFLICT always wins over missing fields and never falls back to Horizon!)
    const hashConflict = hasTxHash && rpcHash !== proof.hash
    const ledgerConflict = hasLedger && rpcLedger !== proof.ledger
    const feeBumpConflict = hasFeeBump && (!rpcFeeBumpValid || rpcFeeBump)
    const statusConflict = rpcTx.status !== expectedStatus
    const appOrderConflict =
      hasAppOrder &&
      (appOrder === null || appOrder <= 0 || (witnessRow !== null && appOrder !== witnessRow.row.position))

    if (hashConflict || ledgerConflict || feeBumpConflict || statusConflict || appOrderConflict) {
      return {
        row: {
          ...base,
          provider: 'rpc',
          observedHash: rpcHash,
          ledger: rpcLedger,
          status: rpcTx.status as 'SUCCESS' | 'FAILED',
          cause: 'RPC_CONFLICT',
          result: 'conflict',
          reason: hashConflict
            ? 'HASH_MISMATCH'
            : ledgerConflict
              ? 'LEDGER_MISMATCH'
              : feeBumpConflict
                ? rpcFeeBump
                  ? 'FEE_BUMP_FORBIDDEN'
                  : 'FEE_BUMP_INVALID'
                : statusConflict
                  ? 'STATUS_MISMATCH'
                  : 'APPLICATION_ORDER_MISMATCH',
        },
        txBound,
        issue: 'RESULT_MISMATCH',
      }
    }

    // 2. Required RPC getTransaction metadata fields (missing -> INCOMPLETE, never verified!)
    if (rpcHash === null || rpcLedger === null || !hasFeeBump || appOrder === null) {
      const missingReason =
        rpcHash === null
          ? 'RPC_MISSING_TX_HASH'
          : rpcLedger === null
            ? 'RPC_MISSING_LEDGER'
            : !hasFeeBump
              ? 'RPC_MISSING_FEE_BUMP'
              : 'RPC_MISSING_APPLICATION_ORDER'
      return {
        row: {
          ...base,
          provider: 'rpc',
          observedHash: rpcHash,
          ledger: rpcLedger,
          status: rpcTx.status as 'SUCCESS' | 'FAILED',
          cause: missingReason,
          result: 'missing',
          reason: missingReason,
          verified: false,
        },
        txBound,
        issue: missingReason,
      }
    }

    if (!envXdr || !resXdr) {
      fallbackCause = 'RPC_MISSING_XDR'
    } else if (
      witnessOk &&
      witnessRow &&
      (envXdr !== witnessRow.row.envelopeXdr || resXdr !== witnessRow.row.resultXdr)
    ) {
      return {
        row: {
          ...base,
          provider: 'rpc',
          observedHash: rpcHash,
          ledger: rpcLedger,
          status: rpcTx.status as 'SUCCESS' | 'FAILED',
          cause: 'WITNESS_RPC_MISMATCH',
          result: 'conflict',
          reason: 'ENVELOPE_OR_RESULT_MISMATCH',
        },
        txBound,
        issue: 'RESULT_MISMATCH',
      }
    } else {
      // Decode & verify live envelope and result
      try {
        const call = await checkEnvelope(
          { key, hash: proof.hash, ledger: rpcLedger, envelopeXdr: envXdr },
          d,
          { closeTimeSec: witnessRow?.result.closeTimeSec ?? null }
        )

        // Check TransactionResult shape directly from live resultXdr
        const txResult = xdr.TransactionResult.fromXDR(resXdr, 'base64')
        const resType = txResult.result.type
        if (success ? resType !== 'txSuccess' : resType !== 'txFailed') {
          return {
            row: {
              ...base,
              provider: 'rpc',
              observedHash: rpcHash,
              ledger: rpcLedger,
              status: rpcTx.status as 'SUCCESS' | 'FAILED',
              cause: 'RESULT_XDR_CONFLICT',
              result: 'conflict',
              reason: 'RESULT_MISMATCH',
            },
            txBound,
            issue: 'RESULT_MISMATCH',
          }
        }

        const feeStroops = txResult.feeCharged.toString()
        const opResults = Array.isArray(txResult.result.value) ? txResult.result.value : []
        const opRes = opResults[0]
        const ihf = opRes?.type === 'opInner' && opRes.value.type === 'invokeHostFunction' ? opRes.value.value : null
        const successReturnHash =
          success && ihf?.type === 'invokeHostFunctionSuccess'
            ? hex(ihf.success)
            : null
        if (success ? !successReturnHash : ihf?.type !== 'invokeHostFunctionTrapped') {
          return {
            row: {
              ...base,
              provider: 'rpc',
              observedHash: rpcHash,
              ledger: rpcLedger,
              status: rpcTx.status as 'SUCCESS' | 'FAILED',
              cause: 'OP_RESULT_CONFLICT',
              result: 'conflict',
              reason: 'RESULT_MISMATCH',
            },
            txBound,
            issue: 'RESULT_MISMATCH',
          }
        }

        const liveResultCheck = {
          ok: true,
          reason: null,
          headerHash: witnessRow?.result.headerHash ?? null,
          txSetResultHash: witnessRow?.result.txSetResultHash ?? null,
          closeTimeSec: witnessRow?.result.closeTimeSec ?? null,
          feeStroops,
          txResultIndex: witnessRow?.result.txResultIndex ?? (appOrder !== null ? appOrder - 1 : null),
          status: expectedStatus as 'SUCCESS' | 'FAILED',
          successReturnHash,
        }

        if (key === 'allowed') {
          const rc = verifyAllowedReceipt(d, call, liveResultCheck)
          if (!rc.ok) {
            return {
              row: {
                ...base,
                provider: 'rpc',
                observedHash: rpcHash,
                ledger: rpcLedger,
                status: expectedStatus,
                cause: rc.reason,
                result: 'conflict',
                reason: rc.reason,
              },
              txBound,
              issue: 'RESULT_MISMATCH',
            }
          }
        }

        if (!metaXdr) {
          // Meta omitted by RPC: cannot verify live trace/events; keep incomplete.
          return {
            row: {
              ...base,
              provider: 'rpc',
              observedHash: rpcHash,
              envelopeHash: call.hash,
              headerHash: witnessRow?.result.headerHash ?? null,
              rootHash: call.rootHash,
              ledger: rpcLedger,
              status: expectedStatus,
              code: witnessOk && witnessRow ? witnessRow.meta.code : null,
              cause: 'RPC_META_MISSING',
              result: 'live',
              trace: success ? 'na' : witnessOk && witnessRow ? 'captured' : 'missing',
              event: success ? (witnessOk && witnessRow ? 'captured' : 'missing') : 'na',
              cfoSignature: call.cfoSignature,
              agentSignature: call.agentSignature,
              invocation: call.invocation,
              feeStroops,
              txResultIndex: liveResultCheck.txResultIndex,
              verified: false,
              reason: 'RPC_META_MISSING',
            },
            txBound,
            issue: 'RPC_META_MISSING',
          }
        }

        // Semantic meta verification (allows non-deterministic u64/state-change order across RPC queries)
        const metaCheck = await checkMeta(metaXdr, call, liveResultCheck, d)
        if (!metaCheck.ok) {
          const isMissing = metaCheck.reason === 'DIAGNOSTIC_MISSING' || metaCheck.reason === 'UNSUPPORTED_META_VERSION'
          return {
            row: {
              ...base,
              provider: 'rpc',
              observedHash: rpcHash,
              envelopeHash: call.hash,
              headerHash: witnessRow?.result.headerHash ?? null,
              rootHash: call.rootHash,
              ledger: rpcLedger,
              status: expectedStatus,
              cause: metaCheck.reason,
              result: 'live',
              trace: success ? 'na' : isMissing ? 'missing' : 'conflict',
              event: success ? (isMissing ? 'missing' : 'conflict') : 'na',
              cfoSignature: call.cfoSignature,
              agentSignature: call.agentSignature,
              invocation: call.invocation,
              feeStroops,
              txResultIndex: liveResultCheck.txResultIndex,
              verified: false,
              reason: metaCheck.reason,
            },
            txBound,
            issue: isMissing ? metaCheck.reason : 'DIAGNOSTIC_MISMATCH',
          }
        }

        // If diagnosticEventsXdr is present on a failed tx, it MUST be valid and agree with policy codes!
        if (!success && hasDiagField) {
          if (!diagXdr) {
            return {
              row: {
                ...base,
                provider: 'rpc',
                observedHash: rpcHash,
                envelopeHash: call.hash,
                headerHash: witnessRow?.result.headerHash ?? null,
                rootHash: call.rootHash,
                ledger: rpcLedger,
                status: expectedStatus,
                cause: 'DIAGNOSTIC_MISMATCH',
                result: 'live',
                trace: 'conflict',
                event: 'na',
                cfoSignature: call.cfoSignature,
                agentSignature: call.agentSignature,
                invocation: call.invocation,
                feeStroops,
                txResultIndex: liveResultCheck.txResultIndex,
                verified: false,
                reason: 'DIAGNOSTIC_MISMATCH',
              },
              txBound,
              issue: 'DIAGNOSTIC_MISMATCH',
              rootXdrBytes: call.rootXdrBytes,
            }
          }
          const topCodes = extractPolicyCodes(diagXdr, d.policy)
          if (topCodes.size === 0) {
            return {
              row: {
                ...base,
                provider: 'rpc',
                observedHash: rpcHash,
                envelopeHash: call.hash,
                headerHash: witnessRow?.result.headerHash ?? null,
                rootHash: call.rootHash,
                ledger: rpcLedger,
                status: expectedStatus,
                cause: 'DIAGNOSTIC_MISSING',
                result: 'live',
                trace: 'missing',
                event: 'na',
                cfoSignature: call.cfoSignature,
                agentSignature: call.agentSignature,
                invocation: call.invocation,
                feeStroops,
                txResultIndex: liveResultCheck.txResultIndex,
                verified: false,
                reason: 'DIAGNOSTIC_MISSING',
              },
              txBound,
              issue: 'DIAGNOSTIC_MISSING',
              rootXdrBytes: call.rootXdrBytes,
            }
          }
          if (topCodes.size !== 1 || !topCodes.has(expectedCode)) {
            return {
              row: {
                ...base,
                provider: 'rpc',
                observedHash: rpcHash,
                envelopeHash: call.hash,
                headerHash: witnessRow?.result.headerHash ?? null,
                rootHash: call.rootHash,
                ledger: rpcLedger,
                status: expectedStatus,
                cause: 'DIAGNOSTIC_MISMATCH',
                result: 'live',
                trace: 'conflict',
                event: 'na',
                cfoSignature: call.cfoSignature,
                agentSignature: call.agentSignature,
                invocation: call.invocation,
                feeStroops,
                txResultIndex: liveResultCheck.txResultIndex,
                verified: false,
                reason: 'DIAGNOSTIC_MISMATCH',
              },
              txBound,
              issue: 'DIAGNOSTIC_MISMATCH',
              rootXdrBytes: call.rootXdrBytes,
            }
          }
        }

        const sigsOk =
          call.cfoSignature === true &&
          (key === 'freeze' || key === 'unfreeze' ? true : call.agentSignature === true)
        const headerHash = witnessOk && witnessRow ? witnessRow.result.headerHash : null
        const rowVerified = sigsOk && headerHash !== null
        const unverifiedReason = !sigsOk ? 'SIGNATURE_UNCONFIRMED' : 'WITNESS_UNVERIFIED'
        return {
          row: {
            ...base,
            provider: 'rpc',
            observedHash: rpcHash,
            envelopeHash: call.hash,
            headerHash,
            rootHash: call.rootHash,
            ledger: rpcLedger,
            status: expectedStatus,
            code: metaCheck.code,
            cause: null,
            result: 'live',
            trace: success ? 'na' : 'live',
            event: success ? 'live' : 'na',
            cfoSignature: call.cfoSignature,
            agentSignature: call.agentSignature,
            invocation: call.invocation,
            feeStroops,
            txResultIndex: liveResultCheck.txResultIndex,
            verified: rowVerified,
            reason: rowVerified ? null : unverifiedReason,
          },
          txBound,
          issue: rowVerified ? null : unverifiedReason,
          rootXdrBytes: call.rootXdrBytes,
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'RPC_EVIDENCE_CONFLICT'
        return {
          row: {
            ...base,
            provider: 'rpc',
            observedHash: rpcHash,
            ledger: rpcLedger,
            status: expectedStatus,
            cause: msg,
            result: 'conflict',
            reason: msg,
          },
          txBound,
          issue: 'RESULT_MISMATCH',
        }
      }
    }
  } else if (rpcTx && rpcTx.status === 'NOT_FOUND') {
    const rpcOldest = Math.max(
      rpcHealth?.oldestLedger ?? 0,
      parseCanonicalInt(rpcTx.oldestLedger) ?? 0
    )
    if (rpcOldest > 0 && proof.ledger < rpcOldest) {
      fallbackCause = 'OUTSIDE_RPC_HISTORY'
    } else {
      fallbackCause = 'RPC_GAP'
    }
  } else if (rpcError) {
    fallbackCause = rpcError.code === 'DEADLINE_EXCEEDED' || rpcError.code === 'ABORTED'
      ? rpcError.code
      : 'RPC_UNAVAILABLE'
  } else {
    fallbackCause = 'RPC_UNEXPECTED_STATUS'
  }

  // If rpc-only or deadline exceeded / aborted, do not call Horizon.
  if (
    mode === 'rpc-only' ||
    fallbackCause === 'DEADLINE_EXCEEDED' ||
    fallbackCause === 'ABORTED'
  ) {
    return {
      row: {
        ...base,
        provider: rpcTx ? 'rpc' : 'none',
        cause: fallbackCause,
        reason:
          fallbackCause === 'OUTSIDE_RPC_HISTORY'
            ? 'Outside RPC history (rpc-only mode)'
            : fallbackCause,
      },
      txBound,
      issue: fallbackCause === 'RPC_GAP' || fallbackCause === 'DEADLINE_EXCEEDED' ? fallbackCause : null,
    }
  }

  return resolveHorizon(key, ctx, inputs, txBound, fallbackCause)
}

export async function resolveHorizon(
  key: Key, ctx: RpcContext, inputs: ResolveInputs, txBound: TxWindowBound | null,
  fallbackCause: string | null
): Promise<ResolveOutcome> {
  const { d, pins, witnessRow, witnessOk, horizonState } = inputs
  const proof = d.proofs[key]
  const success = isSuccessKey(key)
  const expectedStatus = success ? 'SUCCESS' : 'FAILED'
  const pin = pins.headers.find((h) => h.key === key)
  const base = makeBaseRow(key, d)
  const rpcError = fallbackCause === 'RPC_UNAVAILABLE'
  // Tier 2: Horizon fallback
  const hRoot = await ensureHorizonRoot(ctx, horizonState)
  if (hRoot.conflict) {
    return {
      row: {
        ...base,
        provider: 'horizon',
        cause: hRoot.reason,
        result: 'conflict',
        reason: hRoot.reason ?? 'NETWORK_MISMATCH',
      },
      txBound,
      issue: 'NETWORK_MISMATCH',
    }
  }

  if (!hRoot.ok) {
    // Both RPC and Horizon failed! If witness is verified, fall back to saved evidence (unverified).
    if (rpcError && witnessOk && witnessRow) {
      return {
        row: savedRowFromWitness(key, d, witnessRow, 'PROVIDERS_UNAVAILABLE'),
        txBound,
        issue: 'PROVIDERS_UNAVAILABLE',
        rootXdrBytes: witnessRow.call.rootXdrBytes,
      }
    }
    return {
      row: {
        ...base,
        provider: 'none',
        cause: fallbackCause,
        reason: `${fallbackCause} (${hRoot.reason ?? 'HORIZON_UNAVAILABLE'})`,
      },
      txBound,
      issue: fallbackCause === 'RPC_GAP' ? 'RPC_GAP' : 'HORIZON_UNAVAILABLE',
    }
  }

  let hTx: Record<string, unknown>
  let hLedger: Record<string, unknown>
  try {
    ;[hTx, hLedger] = await Promise.all([
      readHorizon<Record<string, unknown>>(`/transactions/${proof.hash}`, ctx),
      readHorizon<Record<string, unknown>>(`/ledgers/${proof.ledger}`, ctx),
    ])
  } catch (err) {
    const code = err instanceof TransportError ? err.code : 'HORIZON_UNAVAILABLE'
    if (rpcError && witnessOk && witnessRow && code !== 'HORIZON_NOT_FOUND' && code !== 'HORIZON_BEFORE_HISTORY') {
      return {
        row: savedRowFromWitness(key, d, witnessRow, 'PROVIDERS_UNAVAILABLE'),
        txBound,
        issue: 'PROVIDERS_UNAVAILABLE',
        rootXdrBytes: witnessRow.call.rootXdrBytes,
      }
    }
    return {
      row: {
        ...base,
        provider: 'horizon',
        cause: code,
        reason: `${fallbackCause} / ${code}`,
      },
      txBound,
      issue: fallbackCause === 'RPC_GAP' ? 'RPC_GAP' : code,
    }
  }

  // Validate Horizon tx + ledger consistency strictly (never accept fee_meta_xdr as result_meta_xdr!)
  const hHash = typeof hTx.hash === 'string' ? hTx.hash : null
  const hLedgerSeq = parseCanonicalInt(hTx.ledger)
  const hSuccessful = typeof hTx.successful === 'boolean' ? hTx.successful : null
  const hSource = typeof hTx.source_account === 'string' ? hTx.source_account : null
  const hSeq = typeof hTx.source_account_sequence === 'string' ? hTx.source_account_sequence : null
  const hOpCount = parseCanonicalInt(hTx.operation_count)
  const hEnvXdr = typeof hTx.envelope_xdr === 'string' ? hTx.envelope_xdr : null
  const hResXdr = typeof hTx.result_xdr === 'string' ? hTx.result_xdr : null
  const hFeeCharged = typeof hTx.fee_charged === 'string' ? hTx.fee_charged : null
  const hMetaXdr =
    typeof hTx.result_meta_xdr === 'string' && hTx.result_meta_xdr.length > 0
      ? hTx.result_meta_xdr
      : null

  const lSeq = parseCanonicalInt(hLedger.sequence)
  const lHash = typeof hLedger.hash === 'string' ? hLedger.hash : null
  const lHeaderXdr = typeof hLedger.header_xdr === 'string' ? hLedger.header_xdr : null

  if (
    !hRoot.window || proof.ledger < hRoot.window.oldest || proof.ledger > hRoot.window.latest ||
    hHash !== proof.hash ||
    hLedgerSeq !== proof.ledger ||
    hSuccessful !== success ||
    hSource !== d.cfo ||
    hOpCount !== 1 ||
    !hEnvXdr ||
    !hResXdr ||
    !hFeeCharged ||
    lSeq !== proof.ledger ||
    !lHash ||
    !lHeaderXdr
  ) {
    return {
      row: {
        ...base,
        provider: 'horizon',
        observedHash: hHash,
        ledger: hLedgerSeq,
        status: hSuccessful === null ? 'UNAVAILABLE' : hSuccessful ? 'SUCCESS' : 'FAILED',
        cause: 'HORIZON_MISMATCH',
        result: 'conflict',
        reason: 'HORIZON_MISMATCH',
      },
      txBound,
      issue: 'RESULT_MISMATCH',
    }
  }

  // Verify live Horizon header_xdr hash matches lHash and pin
  let headerHash: string
  try {
    const header = xdr.LedgerHeader.fromXDR(lHeaderXdr, 'base64')
    headerHash = await sha256Hex(header.toXDR())
    if (header.ledgerSeq !== proof.ledger || headerHash !== lHash || (pin && headerHash !== pin.headerHash)) {
      throw new Error('HEADER_MISMATCH')
    }
  } catch {
    return {
      row: {
        ...base,
        provider: 'horizon',
        observedHash: hHash,
        ledger: hLedgerSeq,
        status: expectedStatus,
        cause: 'HEADER_MISMATCH',
        result: 'conflict',
        reason: 'HEADER_MISMATCH',
      },
      txBound,
      issue: 'HEADER_MISMATCH',
    }
  }

  // Cross-check against verified witness (envelope, result, sequence, fee, resultSet)
  if (!witnessOk || !witnessRow) {
    return {
      row: {
        ...base,
        provider: 'horizon',
        observedHash: hHash,
        headerHash,
        ledger: hLedgerSeq,
        status: expectedStatus,
        cause: 'WITNESS_UNAVAILABLE',
        result: 'missing',
        reason: 'WITNESS_UNAVAILABLE',
      },
      txBound,
      issue: 'WITNESS_UNAVAILABLE',
    }
  }

  if (
    hEnvXdr !== witnessRow.row.envelopeXdr ||
    hResXdr !== witnessRow.row.resultXdr ||
    (hSeq !== null && hSeq !== witnessRow.call.sequence) ||
    hFeeCharged !== witnessRow.result.feeStroops
  ) {
    return {
      row: {
        ...base,
        provider: 'horizon',
        observedHash: hHash,
        headerHash,
        ledger: hLedgerSeq,
        status: expectedStatus,
        cause: 'HORIZON_WITNESS_MISMATCH',
        result: 'conflict',
        reason: 'RESULT_MISMATCH',
      },
      txBound,
      issue: 'RESULT_MISMATCH',
    }
  }

  const rsetCheck = await verifyResultSet(
    { ...witnessRow.row, headerXdr: lHeaderXdr, resultXdr: hResXdr },
    pins
  )
  if (!rsetCheck.ok) {
    return {
      row: {
        ...base,
        provider: 'horizon',
        observedHash: hHash,
        headerHash,
        ledger: hLedgerSeq,
        status: expectedStatus,
        cause: rsetCheck.reason,
        result: 'conflict',
        reason: rsetCheck.reason ?? 'RESULT_SET_MISMATCH',
      },
      txBound,
      issue: 'RESULT_MISMATCH',
    }
  }

  // Check optional result_meta_xdr from Horizon (NEVER fee_meta_xdr!)
  let traceEvidence: Evidence = success ? 'na' : 'captured'
  let eventEvidence: Evidence = success ? 'anchored' : 'na'
  let code = witnessRow.meta.code
  if (hMetaXdr) {
    const hMeta = await checkMeta(hMetaXdr, witnessRow.call, rsetCheck, d)
    if (!hMeta.ok) {
      return {
        row: {
          ...base,
          provider: 'horizon',
          observedHash: hHash,
          envelopeHash: witnessRow.call.hash,
          headerHash,
          rootHash: witnessRow.call.rootHash,
          ledger: hLedgerSeq,
          status: expectedStatus,
          cause: hMeta.reason,
          result: 'anchored',
          trace: success ? 'na' : 'conflict',
          event: success ? 'conflict' : 'na',
          cfoSignature: witnessRow.call.cfoSignature,
          agentSignature: witnessRow.call.agentSignature,
          invocation: witnessRow.call.invocation,
          feeStroops: hFeeCharged,
          txResultIndex: rsetCheck.txResultIndex,
          verified: false,
          reason: hMeta.reason,
        },
        txBound,
        issue: 'DIAGNOSTIC_MISMATCH',
      }
    }
    if (!success) {
      traceEvidence = 'live'
      code = hMeta.code
    }
  }

  const verified = fallbackCause === 'OUTSIDE_RPC_HISTORY' || fallbackCause === 'HORIZON_CHECK'
  const rowReason =
    fallbackCause === 'OUTSIDE_RPC_HISTORY'
      ? 'Outside RPC history · result rechecked on Horizon · trace from saved RPC witness'
      : fallbackCause

  return {
    row: {
      ...base,
      provider: 'horizon',
      observedHash: hHash,
      envelopeHash: witnessRow.call.hash,
      headerHash,
      rootHash: witnessRow.call.rootHash,
      ledger: hLedgerSeq,
      status: expectedStatus,
      code,
      cause: fallbackCause,
      result: 'anchored',
      trace: traceEvidence,
      event: eventEvidence,
      cfoSignature: witnessRow.call.cfoSignature,
      agentSignature: witnessRow.call.agentSignature,
      invocation: witnessRow.call.invocation,
      feeStroops: hFeeCharged,
      txResultIndex: rsetCheck.txResultIndex,
      verified,
      reason: verified ? null : rowReason,
    },
    txBound,
    issue: fallbackCause === 'RPC_GAP' ? 'RPC_GAP' : null,
    rootXdrBytes: witnessRow.call.rootXdrBytes,
  }
}
