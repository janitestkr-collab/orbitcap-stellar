import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { previewPolicy, TESTNET_RPC } from '../packages/testnet-rpc/client.ts'
import { verifyProofs } from '../packages/testnet-rpc/proofs.ts'
import { exitCodeForLevel } from '../packages/testnet-rpc/report.ts'

const manifestPath = new URL('../deployments/testnet.json', import.meta.url)

export async function runDemoJudge(opts = {}) {
  const d = opts.deployment ?? JSON.parse(readFileSync(manifestPath, 'utf8'))
  const rpcUrl = opts.rpcUrl ?? TESTNET_RPC

  console.log('OrbitCap Judge Verification (Read-Only Stellar Testnet, Zero Keys)')
  console.log('RPC:', rpcUrl)
  console.log('Manifest: deployments/testnet.json (preserved read-only)')

  // [1/2] Unified verifier core (contracts, 12 dependency keys, live policy, 6 transactions + witness)
  const report = await verifyProofs({
    deployment: d,
    ctx: opts.ctx ?? { rpcUrl },
    pins: opts.pins,
    witness: opts.witness,
    mode: opts.mode ?? 'auto',
    buildCommit: process.env.ORBITCAP_BUILD_COMMIT ?? null,
  })

  console.log(
    `\n[1/2] Unified Proof Verification (level=${report.level}, ledger=${report.ledger ?? 'unavailable'}, manifest=${report.manifestId})`
  )
  for (const c of report.contracts) {
    console.log(`  ${c.verified ? 'OK' : 'WARN'} ${c.key.padEnd(8)} ${c.address} ${c.reason ?? c.codeHash ?? 'native-sac'}`)
  }
  console.log(
    `  TTL shortest=${report.health.shortestKey ?? 'unknown'} (${report.health.minLeft ?? '—'} ledgers) • RPC margin=${report.health.oldestProofMargin ?? '—'} ledgers • sameRoot=${report.sameRoot}`
  )
  for (const tx of report.transactions) {
    console.log(
      `  ${tx.verified ? 'OK' : tx.provider === 'horizon' ? 'ARCH' : 'WARN'} ${tx.key.padEnd(10)} ${tx.status.padEnd(11)} provider=${tx.provider.padEnd(7)} result=${tx.result.padEnd(8)} trace=${tx.trace.padEnd(8)} ${tx.code ? '#' + tx.code : ''} ${tx.reason ?? ''}`
    )
  }

  // [2/2] 5 live read-only Soroban policy simulations (never promotes ARCHIVE/AT_RISK/OFFLINE)
  console.log('\n[2/2] Read-Only Soroban Policy Simulations (preview & enforce)')
  const state = report.policy.state
  const overStroops = state ? (BigInt(state.maxPerTx) + 1n).toString() : '5000001'
  const ctx = opts.ctx ?? { rpcUrl }

  const scenarios = [
    { name: 'allowed', body: { method: 'transfer', merchant: d.merchant, amount: '1000000' }, expectStatus: 'ALLOWED', expectCode: null, expectEntry: 'preview' },
    { name: 'rogue', body: { method: 'transfer', merchant: d.rogue, amount: '1000000' }, expectStatus: 'BLOCKED', expectCode: 4102, expectEntry: 'preview' },
    { name: 'over', body: { method: 'transfer', merchant: d.merchant, amount: overStroops }, expectStatus: 'BLOCKED', expectCode: 4103, expectEntry: 'preview' },
    { name: 'approve', body: { method: 'approve', merchant: d.merchant, amount: '1000000' }, expectStatus: 'BLOCKED', expectCode: 4105, expectEntry: 'enforce' },
    { name: 'transfer_from', body: { method: 'transfer_from', merchant: d.merchant, amount: '1000000' }, expectStatus: 'BLOCKED', expectCode: 4105, expectEntry: 'enforce' },
  ]

  let simFailed = false
  for (const s of scenarios) {
    try {
      const { status, body } = await previewPolicy(d, ctx, s.body)
      assert.equal(status, 200, `${s.name}: expected HTTP 200, got ${status}`)
      assert.equal(body.entrypoint, s.expectEntry, `${s.name}: entrypoint mismatch`)
      assert.equal(body.status, s.expectStatus, `${s.name}: status mismatch`)
      if (s.expectCode !== null) {
        assert.equal(body.code, s.expectCode, `${s.name}: code mismatch`)
      }
      assert.ok(typeof body.ledger === 'number' && body.ledger > 0, `${s.name}: missing ledger`)
      console.log(
        `  OK ${s.name.padEnd(13)} ${body.entrypoint}() -> ${body.status}${body.code ? ` #${body.code} ${body.error}` : ''} @ ledger #${body.ledger}`
      )
    } catch (err) {
      simFailed = true
      console.error(`  FAIL ${s.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  console.log(
    `\nSummary: proofLevel=${report.level} • simulations=${simFailed ? 'FAILED' : '5/5 passed'}${report.reason ? ` • note=${report.reason}` : ''}`
  )
  return simFailed ? 1 : exitCodeForLevel(report.level)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runDemoJudge()
}
