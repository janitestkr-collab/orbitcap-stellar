// Read-only Testnet proof capturer: fetches RPC + Horizon raw XDRs and builds a verified witness bundle.
// Zero signing, zero network writes, zero mutation of tracked files.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Networks, xdr } from '@stellar/stellar-sdk/base'
import { TESTNET_HORIZON, TESTNET_RPC, readHorizon, readRpc } from '../packages/testnet-rpc/client.ts'
import { PROOF_KEYS } from '../packages/testnet-rpc/report.ts'
import {
  hex,
  serializeWitnessCanonical,
  sha256Hex,
  verifyWitnessBundle,
} from '../packages/testnet-rpc/witness.ts'

export function parseCaptureArgs(argv) {
  let manifest = null
  let outDir = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--manifest') {
      if (manifest !== null) return { error: 'Duplicate --manifest' }
      manifest = argv[++i] ?? null
      if (!manifest || manifest.startsWith('-')) return { error: 'Missing path after --manifest' }
    } else if (a === '--out') {
      if (outDir !== null) return { error: 'Duplicate --out' }
      outDir = argv[++i] ?? null
      if (!outDir || outDir.startsWith('-')) return { error: 'Missing path after --out' }
    } else {
      return { error: `Unknown option: ${a}` }
    }
  }
  if (!manifest || !outDir) return { error: 'Both --manifest <path> and --out <nonexistent-dir> are required' }
  return { manifest, outDir, error: null }
}

async function fetchAllLedgerTransactions(ledgerSeq, expectedCount, ctx) {
  const records = []
  const seenHashes = new Set()
  let cursor = null
  let lastToken = null

  while (true) {
    const qs = cursor
      ? `/ledgers/${ledgerSeq}/transactions?include_failed=true&order=asc&limit=200&cursor=${encodeURIComponent(cursor)}`
      : `/ledgers/${ledgerSeq}/transactions?include_failed=true&order=asc&limit=200`
    const page = await readHorizon(qs, ctx)
    const batch = page?._embedded?.records
    if (!Array.isArray(batch)) throw new Error(`Invalid Horizon transaction page for ledger ${ledgerSeq}`)
    if (batch.length === 0) {
      if (records.length === expectedCount) break
      throw new Error(`Empty intermediate page for ledger ${ledgerSeq} (${records.length}/${expectedCount})`)
    }
    for (const rec of batch) {
      if (rec.ledger !== ledgerSeq) throw new Error(`Cross-ledger record in ledger ${ledgerSeq}`)
      if (seenHashes.has(rec.hash)) throw new Error(`Duplicate tx ${rec.hash} in ledger ${ledgerSeq}`)
      if (lastToken && rec.paging_token <= lastToken) {
        throw new Error(`Non-ascending paging_token in ledger ${ledgerSeq}`)
      }
      seenHashes.add(rec.hash)
      lastToken = rec.paging_token
      records.push(rec)
    }
    if (records.length >= expectedCount) break
    if (batch.length < 200) break
    cursor = lastToken
  }

  if (records.length !== expectedCount) {
    throw new Error(`Ledger ${ledgerSeq} tx count mismatch: expected ${expectedCount}, got ${records.length}`)
  }
  return records
}

export async function captureProofs({ manifestPath, outDir, ctx = {} }) {
  const absOut = resolve(outDir)
  if (existsSync(absOut)) {
    throw new Error(`Output directory already exists (refusing to overwrite): ${absOut}`)
  }
  const d = JSON.parse(readFileSync(resolve(manifestPath), 'utf8'))
  const readCtx = {
    rpcUrl: ctx.rpcUrl ?? TESTNET_RPC,
    horizonUrl: ctx.horizonUrl ?? TESTNET_HORIZON,
    fetch: ctx.fetch,
    now: ctx.now,
    signal: ctx.signal,
  }

  const net = await readRpc('getNetwork', {}, readCtx)
  if (net.passphrase !== Networks.TESTNET) throw new Error('RPC network passphrase mismatch')
  const hRoot = await readHorizon('/', readCtx)
  if (hRoot.network_passphrase !== Networks.TESTNET) throw new Error('Horizon network passphrase mismatch')

  const rows = []
  const headers = []

  for (const key of PROOF_KEYS) {
    const proof = d.proofs?.[key]
    if (!proof) throw new Error(`Missing proof ${key} in manifest`)
    const [rpcTx, hTx, hLedger, rpcLedgers] = await Promise.all([
      readRpc('getTransaction', { hash: proof.hash }, readCtx),
      readHorizon(`/transactions/${proof.hash}`, readCtx),
      readHorizon(`/ledgers/${proof.ledger}`, readCtx),
      readRpc('getLedgers', { startLedger: proof.ledger, pagination: { limit: 1 } }, readCtx),
    ])

    if (!rpcTx.envelopeXdr || !rpcTx.resultXdr || !rpcTx.resultMetaXdr) {
      throw new Error(`RPC missing XDR fields for ${key} (status=${rpcTx.status})`)
    }
    if (rpcTx.envelopeXdr !== hTx.envelope_xdr || rpcTx.resultXdr !== hTx.result_xdr) {
      throw new Error(`RPC and Horizon XDR differ for ${key}`)
    }

    // Cross-check Horizon raw LedgerHeader against RPC LedgerHeaderHistoryEntry!
    const hHeader = xdr.LedgerHeader.fromXDR(hLedger.header_xdr, 'base64')
    const hHeaderHash = await sha256Hex(hHeader.toXDR())
    if (hHeaderHash !== hLedger.hash || hHeader.ledgerSeq !== proof.ledger) {
      throw new Error(`Horizon header hash/seq mismatch for ${key}`)
    }
    const rpcLedgerEntry = rpcLedgers.ledgers?.find((l) => l.sequence === proof.ledger)
    if (rpcLedgerEntry?.headerXdr) {
      const histEntry = xdr.LedgerHeaderHistoryEntry.fromXDR(rpcLedgerEntry.headerXdr, 'base64')
      if (
        histEntry.header.toXDR('base64') !== hHeader.toXDR('base64') ||
        hex(histEntry.hash) !== hHeaderHash
      ) {
        throw new Error(`RPC LedgerHeaderHistoryEntry mismatch for ${key}`)
      }
    }

    const totalCount = Number(hLedger.successful_transaction_count ?? 0) + Number(hLedger.failed_transaction_count ?? 0)
    const ledgerTxs = await fetchAllLedgerTransactions(proof.ledger, totalCount, readCtx)
    const pairs = ledgerTxs.map(
      (rec) =>
        new xdr.TransactionResultPair({
          transactionHash: xdr.Hash.fromXDR(rec.hash, 'hex'),
          result: xdr.TransactionResult.fromXDR(rec.result_xdr, 'base64'),
        })
    )
    const resultSet = new xdr.TransactionResultSet({ results: pairs })
    const resultSetHash = await sha256Hex(resultSet.toXDR())
    if (resultSetHash !== hex(hHeader.txSetResultHash)) {
      throw new Error(`Rebuilt TransactionResultSet hash mismatch for ${key}`)
    }

    const idx = ledgerTxs.findIndex((rec) => rec.hash === proof.hash)
    if (idx < 0) throw new Error(`Target tx ${key} not found in ledger ${proof.ledger} result set`)

    rows.push({
      key,
      hash: proof.hash,
      ledger: proof.ledger,
      position: idx + 1,
      envelopeXdr: rpcTx.envelopeXdr,
      resultXdr: rpcTx.resultXdr,
      resultMetaXdr: rpcTx.resultMetaXdr,
      headerXdr: hLedger.header_xdr,
      resultSetXdr: resultSet.toXDR('base64'),
    })
    headers.push({
      key,
      hash: proof.hash,
      ledger: proof.ledger,
      headerHash: hHeaderHash,
    })
  }

  const manifestId = `testnet-${rows[0].ledger}`
  const witnessObj = { schema: 'orbitcap.witness/v1', network: 'testnet', rows }
  const canonicalJson = serializeWitnessCanonical(witnessObj)
  const canonicalBytes = new TextEncoder().encode(canonicalJson)
  const witnessSha256 = await sha256Hex(canonicalBytes)

  const pins = {
    schema: 'orbitcap.pins/v1',
    network: 'testnet',
    manifestId,
    witnessSha256,
    headers,
    allowedReceiptRef: d.proofs.allowed.hash,
  }

  // Self-verify completely before writing!
  const check = await verifyWitnessBundle(canonicalBytes, pins, d)
  if (!check.ok) {
    throw new Error(`Captured witness failed self-verification: ${check.reason}`)
  }

  mkdirSync(absOut, { recursive: true })
  writeFileSync(resolve(absOut, `${manifestId}.json`), canonicalBytes)
  writeFileSync(resolve(absOut, 'proof-pins.json'), JSON.stringify(pins, null, 2) + '\n')
  return { manifestId, witnessSha256, outDir: absOut, pins }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed = parseCaptureArgs(process.argv.slice(2))
  if (parsed.error) {
    console.error(`Usage error: ${parsed.error}`)
    process.exit(64)
  }
  const out = await captureProofs({ manifestPath: parsed.manifest, outDir: parsed.outDir })
  console.log(`Captured verified witness ${out.manifestId} (sha256=${out.witnessSha256}) -> ${out.outDir}`)
}
