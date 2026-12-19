import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyProofs } from '../packages/testnet-rpc/proofs.ts'
import { buildJudgeReceipt, exitCodeForLevel } from '../packages/testnet-rpc/report.ts'

export function parseVerifyArgs(argv) {
  let json = false
  let receipt = false
  let rpcOnly = false
  let horizon = false
  let offlineFile = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') {
      if (json) return { error: 'Duplicate --json flag' }
      json = true
    } else if (arg === '--receipt') {
      if (receipt) return { error: 'Duplicate --receipt flag' }
      receipt = true
    } else if (arg === '--horizon') {
      if (horizon) return { error: 'Duplicate --horizon flag' }
      horizon = true
    } else if (arg === '--rpc-only') {
      if (rpcOnly) return { error: 'Duplicate --rpc-only flag' }
      rpcOnly = true
    } else if (arg === '--offline') {
      if (offlineFile !== null) return { error: 'Duplicate --offline flag' }
      const next = argv[++i]
      if (!next || next.startsWith('-')) return { error: 'Missing file path after --offline' }
      offlineFile = next
    } else {
      return { error: `Unknown option: ${arg}` }
    }
  }

  if (json && receipt) return { error: '--json and --receipt are mutually exclusive' }
  if (rpcOnly && offlineFile !== null) return { error: '--rpc-only and --offline are mutually exclusive' }

  if (horizon && (rpcOnly || offlineFile)) return { error: 'Choose one verification mode' }
  return { json, receipt, rpcOnly, horizon, offlineFile, error: null }
}

export async function runVerifyCli(argv = process.argv.slice(2)) {
  const parsed = parseVerifyArgs(argv)
  if (parsed.error) {
    console.error(`Usage error: ${parsed.error}`)
    return 64
  }

  let witnessBytes
  if (parsed.offlineFile !== null) {
    try {
      witnessBytes = readFileSync(resolve(parsed.offlineFile))
    } catch (err) {
      console.error(`Unable to read offline witness file: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
  }

  const mode = parsed.offlineFile !== null ? 'offline' : parsed.rpcOnly ? 'rpc-only' : parsed.horizon ? 'horizon' : 'auto'
  const report = await verifyProofs({
    mode,
    witness: witnessBytes,
    buildCommit: process.env.ORBITCAP_BUILD_COMMIT ?? null,
  })

  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else if (parsed.receipt) {
    process.stdout.write(JSON.stringify(buildJudgeReceipt(report), null, 2) + '\n')
  } else {
    if (report.proofSource) console.log(report.proofSource)
    const mark = (check) => (check.verified ? 'PASS' : 'CHECK')
    console.log(
      `OrbitCap • Stellar Testnet • level=${report.level} • manifest=${report.manifestId} • ledger=${report.ledger ?? 'unavailable'} • ${report.checkedAt}`
    )
    for (const c of report.contracts) {
      console.log(`  ${mark(c)} contract:${c.key.padEnd(8)} ${c.address} ${c.reason ?? c.codeHash ?? 'native XLM SAC'}`)
    }
    const p = report.policy
    console.log(`  ${mark(p)} policy           ${p.reason ?? JSON.stringify(p.state)}`)
    const shortest = report.health.shortestKey
      ? `${report.health.shortestKey} (${report.health.minLeft} ledgers left, coversTarget=${report.health.coversTarget})`
      : 'unavailable'
    console.log(`  TTL shortest=${shortest} • RPC margin=${report.health.oldestProofMargin ?? 'unknown'} ledgers`)
    for (const t of report.transactions) {
      console.log(
        `  ${mark(t)} tx:${t.key.padEnd(10)} ${t.status.padEnd(11)} provider=${t.provider.padEnd(7)} result=${t.result.padEnd(8)} trace=${t.trace.padEnd(8)} ledger=${t.ledger ?? '—'} ${t.code ? '#' + t.code : ''} ${t.reason ?? ''}`
      )
    }
    console.log(
      `  sameRoot=${report.sameRoot} • witnessSha256=${report.witnessSha256} • verdict=${report.level}${report.reason ? ` (${report.reason})` : ''}`
    )
  }

  return exitCodeForLevel(report.level)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runVerifyCli()
}
