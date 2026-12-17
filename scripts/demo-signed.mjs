import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { start, json } from '../apps/api/server.ts'

// Reusable 6-step signed sequence with strict budget, journal, and self-freeze compensation guards.
export async function runSignedSix({
  d,
  adapter,
  oracleUrl,
  budget,
  journal,
  readState,
  readBalance,
}) {
  const startState = await readState(d)
  if (startState.frozen) {
    throw new Error('Account already frozen. Explicitly unfreeze before running fresh-six.')
  }
  const startBalance = BigInt(await readBalance(d))
  if (startBalance < 1_000_000n) {
    throw new Error('Insufficient treasury balance for 0.10 XLM payment.')
  }
  const proofs = {}
  let selfFrozenHash = null
  const seenHashes = new Set()

  const recordStep = (name, proof, expectedCode) => {
    if (!proof || typeof proof.hash !== 'string' || !/^[0-9a-f]{64}$/.test(proof.hash)) {
      throw new Error(`Step ${name} missing on-chain transaction hash (simulation-only not accepted)`)
    }
    if (seenHashes.has(proof.hash)) {
      throw new Error(`Duplicate transaction hash at step ${name}: ${proof.hash}`)
    }
    seenHashes.add(proof.hash)
    if (expectedCode !== null) {
      if (proof.code !== expectedCode || proof.mode !== 'failed-transaction' || String(proof.delta) !== '0') {
        throw new Error(`Step ${name} expected failed-transaction #${expectedCode}, got ${JSON.stringify(proof)}`)
      }
    } else if (proof.status !== 'SUCCESS') {
      throw new Error(`Step ${name} expected SUCCESS, got ${proof.status}`)
    }
    proofs[name] = proof
    journal?.record?.({ step: name, hash: proof.hash, ledger: proof.ledger, status: proof.status })
  }

  try {
    // 1. allowed (0.10 XLM payment)
    budget?.checkBefore?.('allowed', 1_000_000n)
    const allowed = await adapter.execute(oracleUrl, 'allowed')
    if (allowed.receipt?.reference !== allowed.hash) {
      throw new Error('Allowed receipt reference mismatch')
    }
    recordStep('allowed', allowed, null)

    // 2. rogue (#4102)
    budget?.checkBefore?.('rogue', 0n)
    const rogue = await adapter.execute(oracleUrl, 'rogue')
    recordStep('rogue', rogue, 4102)

    // 3. over (#4103)
    budget?.checkBefore?.('over', 0n)
    const over = await adapter.execute(oracleUrl, 'over')
    recordStep('over', over, 4103)

    // 4. freeze (CFO 1-tx kill switch)
    budget?.checkBefore?.('freeze', 0n)
    const freeze = await adapter.toggle(true)
    recordStep('freeze', freeze, null)
    selfFrozenHash = freeze.hash

    // 5. postFreeze (MUST fail with #4101; abort if simulation/policy allows!)
    budget?.checkBefore?.('postFreeze', 0n)
    const postFreeze = await adapter.execute(oracleUrl, 'allowed', { expectFailureCode: 4101 })
    if (postFreeze.status !== 'BLOCKED' || postFreeze.code !== 4101) {
      throw new Error(`postFreeze MUST fail with #4101 AgentFrozen, got ${JSON.stringify(postFreeze)}`)
    }
    recordStep('postFreeze', postFreeze, 4101)

    // 6. unfreeze (CFO restore)
    budget?.checkBefore?.('unfreeze', 0n, { useReservedUnfreeze: true })
    const unfreeze = await adapter.toggle(false)
    recordStep('unfreeze', unfreeze, null)
    selfFrozenHash = null

    const finalState = await readState(d)
    const finalBalance = BigInt(await readBalance(d))
    if (finalState.frozen !== false) {
      throw new Error('Final state is still frozen after unfreeze')
    }
    if (startBalance - finalBalance !== 1_000_000n) {
      throw new Error(`Treasury balance delta mismatch: expected -1000000, got ${finalBalance - startBalance}`)
    }
    return { proofs, startBalance, finalBalance, finalState }
  } catch (err) {
    // Self-freeze compensation ONLY if this run confirmed freeze_agent, no ambiguous pending unfreeze,
    // and current state is still frozen.
    if (selfFrozenHash && !journal?.hasPendingUnfreeze?.()) {
      try {
        const cur = await readState(d)
        if (cur.frozen === true && budget?.canCompensateUnfreeze?.()) {
          journal?.record?.({ step: 'compensate-unfreeze', freezeHash: selfFrozenHash, status: 'PENDING' })
          const comp = await adapter.toggle(false)
          journal?.record?.({ step: 'compensate-unfreeze', hash: comp.hash, status: comp.status })
          const afterComp = await readState(d)
          if (afterComp.frozen !== false) {
            journal?.record?.({ step: 'compensate-unfreeze', status: 'HOLD' })
          }
        }
      } catch {
        journal?.record?.({ step: 'compensate-unfreeze', status: 'HOLD', freezeHash: selfFrozenHash })
      }
    }
    throw err
  }
}

async function runCli() {
  const args = new Set(process.argv.slice(2))
  const isLocal = args.has('--local')
  const updateManifest = args.has('--update-manifest')

  const manifestPath = isLocal ? '.local/testnet.json' : 'deployments/testnet.json'
  const keysPath = isLocal ? '.local/keys.json' : 'scripts/.keys/testnet.json'

  if (!existsSync(keysPath) || !existsSync(manifestPath)) {
    console.error(
      isLocal
        ? 'Missing local deployment or keys (.local/testnet.json, .local/keys.json). Build WASM (`cargo build --release --target wasm32v1-none`) and run `npm run deploy:local` first.'
        : 'Missing signing keys (scripts/.keys/testnet.json). For a fresh checkout verification without keys, run `npm run demo:judge`. For a fresh local signed deployment, run `npm run deploy:local` then `npm run demo:signed -- --local`.'
    )
    process.exit(1)
  }

  const { app, base, signingEnabled } = await start(0, { manifestPath, keysPath })
  if (!signingEnabled) {
    app.close()
    throw Error('Signing keys failed to initialize for demo:signed.')
  }

  async function api(route, body) {
    const response = await fetch(
      base + '/api/' + route,
      body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json(body) } : {}
    )
    const data = await response.json()
    if (!response.ok) throw Error(route + ' ' + json(data))
    return data
  }

  const proofs = {}
  function record(name, proof, code) {
    console.log(
      name,
      proof.code ? '#' + proof.code + ' ' + proof.error : proof.status,
      proof.url,
      proof.delta !== undefined ? (Number(proof.delta) / 1e7).toFixed(7) + ' XLM' : ''
    )
    assert.match(proof.hash, /^[0-9a-f]{64}$/)
    if (code) {
      assert.equal(proof.code, code)
      assert.equal(proof.mode, 'failed-transaction')
      assert.equal(proof.delta, '0')
    } else assert.equal(proof.status, 'SUCCESS')
    proofs[name] = proof
  }

  let frozenByDemo = false
  try {
    const s = await api('state')
    console.log(
      'Stellar Testnet (Signed) | Smart account',
      s.account,
      '\nPolicy',
      s.policy,
      '\nRule',
      s.ruleId,
      '| Remaining',
      s.remaining,
      'stroops'
    )
    if (s.frozen) throw Error('Account already frozen. Explicitly unfreeze before running the demo.')
    record('allowed', await api('charge', { scenario: 'allowed' }))
    assert.equal(proofs.allowed.receipt.reference, proofs.allowed.hash)
    record('rogue', await api('charge', { scenario: 'rogue' }), 4102)
    record('over', await api('charge', { scenario: 'over' }), 4103)
    record('freeze', await api('freeze', {}))
    frozenByDemo = true
    record('postFreeze', await api('charge', { scenario: 'allowed' }), 4101)
    record('unfreeze', await api('unfreeze', {}))
    frozenByDemo = false
    const final = await api('state')
    assert.equal(final.frozen, false)
    assert.equal(BigInt(s.balance) - BigInt(final.balance), 1000000n)
    const d = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const outPath = isLocal ? manifestPath : updateManifest ? manifestPath : '.local/last-signed-run.json'
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, json({ ...d, proofs }) + '\n')
    if (!isLocal && !updateManifest) {
      console.log(
        'Preserved tracked deployments/testnet.json; wrote run proofs to',
        outPath,
        '(pass --update-manifest to update tracked manifest).'
      )
    }
    console.log('Verified all six signed flows. Final treasury', final.balance, 'stroops.')
  } finally {
    if (frozenByDemo) await api('unfreeze', {}).catch(() => console.error('Check account freeze state.'))
    app.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli()
}
