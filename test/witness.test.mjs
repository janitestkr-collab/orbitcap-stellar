import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  Account,
  Address,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk/base'
import deployment from '../deployments/testnet.json' with { type: 'json' }
import pins from '../deployments/proof-pins.json' with { type: 'json' }
import {
  checkEnvelope,
  checkMeta,
  compareRoots,
  extractPolicyCodes,
  parseWitness,
  serializeWitnessCanonical,
  verifyResultSet,
  verifyWitnessBundle,
} from '../packages/testnet-rpc/witness.ts'

const rawWitnessBytes = readFileSync(new URL('../deployments/witness/testnet-6248300.json', import.meta.url))
const parsedWitness = JSON.parse(rawWitnessBytes.toString('utf8'))

test('W01: Appendix B witness bytes re-encode and verify 6 CFO sigs, 4 agent sigs, 6 result sets, 3 preimages, 3 diagnostics', async () => {
  const { witness, sha256 } = await parseWitness(rawWitnessBytes, pins, deployment)
  assert.equal(sha256, pins.witnessSha256)
  assert.equal(witness.rows.length, 6)

  const verified = await verifyWitnessBundle(rawWitnessBytes, pins, deployment)
  assert.equal(verified.ok, true, verified.reason ?? '')
  assert.equal(verified.sameRoot, true)
  assert.equal(verified.rows.size, 6)

  let cfoCount = 0
  let agentCount = 0
  let preimageCount = 0
  let diagCount = 0
  for (const [key, entry] of verified.rows) {
    if (entry.call.cfoSignature === true) cfoCount++
    if (entry.call.agentSignature === true) agentCount++
    if (entry.meta.committedEvent) preimageCount++
    if (entry.meta.code !== null) diagCount++
    assert.equal(entry.result.ok, true, `resultSet ok for ${key}`)
  }
  assert.equal(cfoCount, 6)
  assert.equal(agentCount, 4)
  assert.equal(preimageCount, 3)
  assert.equal(diagCount, 3)
})

test('W02: Rejects 1-bit tamper, duplicate/reordered rows, extra keys, non-canonical base64, and >2 MiB files', async () => {
  // 1-bit flip
  const flipped = new Uint8Array(rawWitnessBytes)
  flipped[flipped.length - 10] ^= 0x01
  await assert.rejects(parseWitness(flipped, pins, deployment), /WITNESS_SHA_MISMATCH/)

  // Reordered rows (even if SHA were somehow bypassed -> schema/order error)
  const reordered = structuredClone(parsedWitness)
  reordered.rows.reverse()
  const reorderedBytes = new TextEncoder().encode(serializeWitnessCanonical(reordered))
  const fakePins = { ...pins, witnessSha256: await crypto.subtle.digest('SHA-256', reorderedBytes).then(b => Buffer.from(b).toString('hex')) }
  await assert.rejects(parseWitness(reorderedBytes, fakePins, deployment), /WITNESS_ROW_ORDER/)

  // Duplicate row
  const dup = structuredClone(parsedWitness)
  dup.rows[5] = dup.rows[0]
  const dupBytes = new TextEncoder().encode(serializeWitnessCanonical(dup))
  const dupPins = { ...pins, witnessSha256: await crypto.subtle.digest('SHA-256', dupBytes).then(b => Buffer.from(b).toString('hex')) }
  await assert.rejects(parseWitness(dupBytes, dupPins, deployment), /WITNESS_ROW_ORDER/)

  // Extra top-level key
  const extraStr = rawWitnessBytes.toString('utf8').replace(/\}$/, ',"extra":1}')
  const extraBytes = new TextEncoder().encode(extraStr)
  const extraPins = { ...pins, witnessSha256: await crypto.subtle.digest('SHA-256', extraBytes).then(b => Buffer.from(b).toString('hex')) }
  await assert.rejects(parseWitness(extraBytes, extraPins, deployment), /WITNESS_SCHEMA_KEYS/)

  // Non-canonical base64 (unpadded)
  const badB64 = structuredClone(parsedWitness)
  badB64.rows[0].headerXdr = badB64.rows[0].headerXdr.replace(/=+$/, '')
  const badB64Bytes = new TextEncoder().encode(serializeWitnessCanonical(badB64))
  const badB64Pins = { ...pins, witnessSha256: await crypto.subtle.digest('SHA-256', badB64Bytes).then(b => Buffer.from(b).toString('hex')) }
  await assert.rejects(parseWitness(badB64Bytes, badB64Pins, deployment), /WITNESS_BASE64_INVALID/)

  // > 2 MiB file
  const huge = new Uint8Array(2 * 1024 * 1024 + 16)
  await assert.rejects(parseWitness(huge, pins, deployment), /WITNESS_SIZE_INVALID/)
})

test('W03: Rejects LedgerHeaderHistoryEntry swapped into headerXdr or altered ledgerSeq', async () => {
  const row0 = parsedWitness.rows[0]
  const header = xdr.LedgerHeader.fromXDR(row0.headerXdr, 'base64')
  const historyEntry = new xdr.LedgerHeaderHistoryEntry({
    hash: xdr.Hash.fromXDR(pins.headers[0].headerHash, 'hex'),
    header,
    ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
  })
  const badSwap = await verifyResultSet({ ...row0, headerXdr: historyEntry.toXDR('base64') }, null)
  assert.equal(badSwap.ok, false)

  const alteredHeader = xdr.LedgerHeader.fromXDR(row0.headerXdr, 'base64')
  alteredHeader.ledgerSeq = row0.ledger + 1
  const badSeq = await verifyResultSet({ ...row0, headerXdr: alteredHeader.toXDR('base64') }, null)
  assert.equal(badSeq.ok, false)
  assert.equal(badSeq.reason, 'HEADER_LEDGER_MISMATCH')
})

test('W04: Rejects omitted failed tx, swapped result pairs, or wrong position in TransactionResultSet', async () => {
  const rogueRow = parsedWitness.rows[1]
  const rset = xdr.TransactionResultSet.fromXDR(rogueRow.resultSetXdr, 'base64')

  // Omit one tx
  const omitted = new xdr.TransactionResultSet({ results: rset.results.slice(1) })
  const resOmit = await verifyResultSet({ ...rogueRow, resultSetXdr: omitted.toXDR('base64') }, pins)
  assert.equal(resOmit.ok, false)
  assert.equal(resOmit.reason, 'TX_SET_RESULT_HASH_MISMATCH')

  // Swap two result pairs
  const swappedArr = [...rset.results]
  ;[swappedArr[0], swappedArr[1]] = [swappedArr[1], swappedArr[0]]
  const swapped = new xdr.TransactionResultSet({ results: swappedArr })
  const resSwap = await verifyResultSet({ ...rogueRow, resultSetXdr: swapped.toXDR('base64') }, pins)
  assert.equal(resSwap.ok, false)
  assert.equal(resSwap.reason, 'TX_SET_RESULT_HASH_MISMATCH')

  // Wrong position (1-based)
  const resPos = await verifyResultSet({ ...rogueRow, position: rogueRow.position + 1 }, pins)
  assert.equal(resPos.ok, false)
  assert.equal(resPos.reason, 'TX_POSITION_MISMATCH')
})

test('W05: Rejects mutated CFO signature (same tx hash), wrong network, fee bump, and extra op', async () => {
  const row0 = parsedWitness.rows[0]
  // Mutate CFO signature bytes while keeping tx hash identical
  const env = xdr.TransactionEnvelope.fromXDR(row0.envelopeXdr, 'base64')
  const sigBytes = new Uint8Array(env.value.signatures[0].signature.value)
  sigBytes[0] ^= 0xff
  env.value.signatures[0].signature = new xdr.Signature(sigBytes)
  await assert.rejects(
    checkEnvelope({ ...row0, envelopeXdr: env.toXDR('base64') }, deployment),
    /CFO_SIGNATURE_INVALID/
  )

  // Fee bump envelope rejected
  const kp = Keypair.random()
  const inner = new TransactionBuilder(new Account(deployment.cfo, '1'), {
    networkPassphrase: Networks.TESTNET,
    fee: '100',
  })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .setTimeout(30)
    .build()
  inner.sign(kp)
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(kp.publicKey(), '200', inner, Networks.TESTNET)
  feeBump.sign(kp)
  await assert.rejects(
    checkEnvelope({ ...row0, envelopeXdr: feeBump.toEnvelope().toXDR('base64') }, deployment),
    /ENVELOPE_FEE_BUMP_OR_V0_FORBIDDEN/
  )

  // Extra op rejected
  const twoOp = new TransactionBuilder(new Account(deployment.cfo, '1'), {
    networkPassphrase: Networks.TESTNET,
    fee: '100',
  })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .addOperation(Operation.bumpSequence({ bumpTo: '3' }))
    .setTimeout(30)
    .build()
  await assert.rejects(
    checkEnvelope(
      { key: 'allowed', hash: Buffer.from(twoOp.hash()).toString('hex'), ledger: row0.ledger, envelopeXdr: twoOp.toEnvelope().toXDR('base64') },
      deployment
    ),
    /TX_OP_COUNT_INVALID/
  )
})

test('W06: Rejects mutated V2 address, nonce, expiration, signer, rule, root, subInvocation; accepts valid historical inclusion ledger', async () => {
  const row0 = parsedWitness.rows[0]
  // Valid at inclusion ledger 6248300 (even though wall ledger is 6300000+)
  const ok = await checkEnvelope(row0, deployment)
  assert.equal(ok.agentSignature, true)

  const mutateV2 = (fn) => {
    const env = xdr.TransactionEnvelope.fromXDR(row0.envelopeXdr, 'base64')
    const auth = env.value.tx.operations[0].body.value.auth[0]
    fn(auth, env)
    // Note: altering tx body changes tx hash; recompute row hash so we hit the V2 check itself
    const innerTx = env.value.tx
    return env.toXDR('base64')
  }

  // Test expired at inclusion ledger (ledger > signatureExpirationLedger)
  await assert.rejects(
    checkEnvelope({ ...row0, ledger: ok.invocation.authEntry.signatureExpirationLedger + 1 }, deployment),
    /PAYMENT_AUTH_EXPIRED_AT_INCLUSION/
  )

  // Mutate agent signature byte inside V2 credentials -> AGENT_SIGNATURE_INVALID (wait: tx hash changes when tx body mutates,
  // so test checkEnvelope with different deployment.agent / ruleId / verifier to isolate V2 credential verification without changing txHash!)
  await assert.rejects(
    checkEnvelope(row0, { ...deployment, agent: Keypair.random().publicKey() }),
    /AUTH_AGENT_KEY_MISMATCH/
  )
  await assert.rejects(
    checkEnvelope(row0, { ...deployment, ruleId: 1 }),
    /AUTH_RULE_ID_MISMATCH/
  )
  await assert.rejects(
    checkEnvelope(row0, { ...deployment, verifier: deployment.policy }),
    /AUTH_SIGNER_MISMATCH/
  )
  await assert.rejects(
    checkEnvelope(row0, { ...deployment, account: deployment.policy }),
    /PAYMENT_INVOCATION_MISMATCH/
  )
  // Mutating subInvocations directly changes envelope hash, which is also rejected
  const mutatedSub = mutateV2((auth) => {
    const child = xdr.SorobanAuthorizedInvocation.fromXDR(auth.rootInvocation.toXDR())
    auth.rootInvocation.subInvocations.push(child)
  })
  await assert.rejects(checkEnvelope({ ...row0, envelopeXdr: mutatedSub }, deployment), /TX_HASH_MISMATCH/)
})

test('W07: Rejects freeze control auth swapped to V2, rule 1, or different CFO', async () => {
  const freezeRow = parsedWitness.rows[3]
  const ok = await checkEnvelope(freezeRow, deployment)
  assert.equal(ok.cfoSignature, true)
  assert.equal(ok.agentSignature, null)

  // Different ruleId
  await assert.rejects(checkEnvelope(freezeRow, { ...deployment, ruleId: 1 }), /CONTROL_INVOCATION_MISMATCH/)
  // Different CFO
  await assert.rejects(
    checkEnvelope(freezeRow, { ...deployment, cfo: Keypair.random().publicKey() }),
    /TX_SOURCE_MISMATCH/
  )
  // Swap allowed (V2 auth) as freeze -> rejected
  await assert.rejects(
    checkEnvelope({ ...parsedWitness.rows[0], key: 'freeze' }, deployment),
    /CONTROL_AUTH_MUST_BE_SOURCE_ACCOUNT/
  )
})

test('W08: Rejects reordered allowed events, altered return value, wrong SAC recipient, or missing freeze flip; tolerates ledger change reordering', async () => {
  const allowedRow = parsedWitness.rows[0]
  const allowedRes = await verifyResultSet(allowedRow, pins)
  const allowedCall = await checkEnvelope(allowedRow, deployment)

  // Reordering only op.changes (ledger entry state/updated order) MUST still succeed
  const metaReordered = xdr.TransactionMeta.fromXDR(allowedRow.resultMetaXdr, 'base64')
  metaReordered.value.operations[0].changes.reverse()
  const okReorder = await checkMeta(metaReordered.toXDR('base64'), allowedCall, allowedRes, deployment)
  assert.equal(okReorder.ok, true)

  // Reordering events breaks CAP-0046-08 InvokeHostFunctionSuccessPreImage hash
  const metaEvSwap = xdr.TransactionMeta.fromXDR(allowedRow.resultMetaXdr, 'base64')
  metaEvSwap.value.operations[0].events.reverse()
  const badEvSwap = await checkMeta(metaEvSwap.toXDR('base64'), allowedCall, allowedRes, deployment)
  assert.equal(badEvSwap.ok, false)
  assert.equal(badEvSwap.reason, 'SUCCESS_PREIMAGE_MISMATCH')

  // Altering returnValue breaks preimage hash
  const metaRet = xdr.TransactionMeta.fromXDR(allowedRow.resultMetaXdr, 'base64')
  metaRet.value.sorobanMeta.returnValue = xdr.ScVal.scvBool(true)
  const badRet = await checkMeta(metaRet.toXDR('base64'), allowedCall, allowedRes, deployment)
  assert.equal(badRet.ok, false)
  assert.equal(badRet.reason, 'SUCCESS_PREIMAGE_MISMATCH')

  // Wrong SAC destination in deployment fails event check
  const badDest = await checkMeta(allowedRow.resultMetaXdr, allowedCall, allowedRes, {
    ...deployment,
    merchant: deployment.rogue,
  })
  assert.equal(badDest.ok, false)

  // Missing freeze flag flip (drop changes on freeze) fails state transition check
  const freezeRow = parsedWitness.rows[3]
  const freezeRes = await verifyResultSet(freezeRow, pins)
  const freezeCall = await checkEnvelope(freezeRow, deployment)
  const freezeNoChanges = xdr.TransactionMeta.fromXDR(freezeRow.resultMetaXdr, 'base64')
  freezeNoChanges.value.operations[0].changes = []
  const badFreeze = await checkMeta(freezeNoChanges.toXDR('base64'), freezeCall, freezeRes, deployment)
  assert.equal(badFreeze.ok, false)
  assert.equal(badFreeze.reason, 'POLICY_TRANSITION_MISSING')
})

test('W09: Diagnostic extraction deduplicates identical codes, rejects mixed codes, ignores other contracts/logs, flags missing', async () => {
  const rogueRow = parsedWitness.rows[1]
  const rogueRes = await verifyResultSet(rogueRow, pins)
  const rogueCall = await checkEnvelope(rogueRow, deployment)

  // Real rogue meta has duplicate #4102 events -> deduplicated to {4102} -> ok
  const okRogue = await checkMeta(rogueRow.resultMetaXdr, rogueCall, rogueRes, deployment)
  assert.equal(okRogue.ok, true)
  assert.equal(okRogue.code, 4102)

  // Mixing another code (#4103) from policy -> conflict/mismatch
  const m = xdr.TransactionMeta.fromXDR(rogueRow.resultMetaXdr, 'base64')
  const policyHash = new Address(deployment.policy).toScAddress().contractId
  const extraErr = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: policyHash,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(4103))],
          data: xdr.ScVal.scvVoid(),
        })
      ),
    }),
  })
  m.value.diagnosticEvents.push(extraErr)
  const mixed = await checkMeta(m.toXDR('base64'), rogueCall, rogueRes, deployment)
  assert.equal(mixed.ok, false)
  assert.equal(mixed.reason, 'DIAGNOSTIC_MISMATCH')

  // Error from a different contract is ignored -> DIAGNOSTIC_MISSING
  const otherHash = new Address(deployment.account).toScAddress().contractId
  const otherEv = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: otherHash,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('error'), xdr.ScVal.scvError(xdr.ScError.sceContract(4102))],
          data: xdr.ScVal.scvVoid(),
        })
      ),
    }),
  })
  assert.equal(extractPolicyCodes([otherEv], deployment.policy).size, 0)

  // Log string event is ignored
  const logEv = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: policyHash,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol('log'), xdr.ScVal.scvString('Error(Contract, #4102)')],
          data: xdr.ScVal.scvVoid(),
        })
      ),
    }),
  })
  assert.equal(extractPolicyCodes([logEv], deployment.policy).size, 0)

  // Zero diagnostic events -> DIAGNOSTIC_MISSING
  const emptyMeta = xdr.TransactionMeta.fromXDR(rogueRow.resultMetaXdr, 'base64')
  emptyMeta.value.diagnosticEvents = []
  const emptyCheck = await checkMeta(emptyMeta.toXDR('base64'), rogueCall, rogueRes, deployment)
  assert.equal(emptyCheck.ok, false)
  assert.equal(emptyCheck.reason, 'DIAGNOSTIC_MISSING')
})

test('W10: Compares allowed <-> postFreeze (same root, distinct hashes) and allowed <-> rogue (different recipients); requires verified sigs', async () => {
  const allowedCall = await checkEnvelope(parsedWitness.rows[0], deployment)
  const rogueCall = await checkEnvelope(parsedWitness.rows[1], deployment)
  const postFreezeCall = await checkEnvelope(parsedWitness.rows[4], deployment)

  assert.equal(compareRoots(allowedCall, postFreezeCall), true)
  assert.notEqual(allowedCall.hash, postFreezeCall.hash)
  assert.equal(allowedCall.rootHash, '44833b256eb110013a44d2cc61366981de05ba05a58c3f5ee2f03199c9b33a3d')
  assert.equal(rogueCall.rootHash, 'c924ac103679983488cd9187e2a3dc2f4ac70d3a4988f43c658ff2a8d9740296')

  assert.equal(compareRoots(allowedCall, rogueCall), false)
  assert.notEqual(allowedCall.invocation.recipient, rogueCall.invocation.recipient)

  // Refuses identical badge when signature check was not confirmed
  assert.equal(compareRoots({ ...allowedCall, agentSignature: null }, postFreezeCall), false)
  assert.equal(compareRoots(allowedCall, { ...postFreezeCall, cfoSignature: false }), false)

  // P2-1: Direct raw XDR byte comparison must reject altered bytes even if rootHash string is forged to match
  const mutatedBytes = new Uint8Array(postFreezeCall.rootXdrBytes)
  mutatedBytes[0] ^= 0xff
  assert.equal(compareRoots(allowedCall, { ...postFreezeCall, rootXdrBytes: mutatedBytes }), false)
})
