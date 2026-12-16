import {verifyProofs} from '../packages/testnet-rpc/proofs.ts'

const bundle = await verifyProofs()
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(bundle, null, 2))
} else {
  const mark = check => check.verified ? 'PASS' : 'UNVERIFIED'
  console.log('OrbitCap • Stellar Testnet • ledger', bundle.ledger ?? 'unavailable', bundle.checkedAt)
  for (const c of bundle.contracts) {
    console.log(mark(c), c.key, c.address, c.reason ?? c.codeHash ?? 'native XLM SAC')
  }
  const policy = bundle.policy
  console.log(mark(policy), 'policy', policy.reason ?? JSON.stringify(policy.state))
  for (const t of bundle.transactions) {
    console.log(mark(t), t.key, t.hash, t.status, t.ledger ?? '—', t.code ? '#' + t.code : '', t.reason ?? '')
  }
  console.log(bundle.verified
    ? 'PASS • 4 contracts (3 WASM digests + native SAC), live policy and 6 transactions'
    : 'UNVERIFIED • see individual checks above')
}
if (!bundle.verified) process.exitCode = 1
