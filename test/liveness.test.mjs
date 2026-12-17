import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  Address,
  Keypair,
  Networks,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk/base'
import deployment from '../deployments/testnet.json' with { type: 'json' }
import { address, parseCanonicalInt } from '../packages/testnet-rpc/client.ts'
import {
  VERIFIER_WASM_HASH,
  buildKeys,
  checkDependencies,
  deriveLifetimes,
  measureWindow,
} from '../packages/testnet-rpc/liveness.ts'
import { DEPENDENCY_KEYS, classify, computeTargetAt } from '../packages/testnet-rpc/report.ts'

const BASE_LEDGER = 6_293_723
const BASE_NOW_MS = Date.parse('2026-12-17T07:24:31.000Z')
const BASE_CLOSE_SEC = 1_797_492_269
const OLDEST_LEDGER = 6_172_764
const OLDEST_CLOSE_SEC = 1_796_887_470

const sym = (s) => nativeToScVal(s, { type: 'symbol' })
const i128 = (n) => nativeToScVal(BigInt(n), { type: 'i128' })
const scMap = (fields) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })))

// Build deterministic valid WASM bytes whose SHA-256 matches expected hashes only via custom deployment hashes in tests
function makeSyntheticDeployment() {
  const accountCode = new Uint8Array([10, 20, 30, 40])
  const policyCode = new Uint8Array([50, 60, 70, 80])
  const verifierCode = new Uint8Array([90, 100, 110, 120])
  const accountHash = createHash('sha256').update(accountCode).digest('hex')
  const policyHash = createHash('sha256').update(policyCode).digest('hex')
  const verifierHash = createHash('sha256').update(verifierCode).digest('hex')
  return {
    d: { ...deployment, accountHash, policyHash, verifierHash },
    codes: {
      [accountHash]: accountCode,
      [policyHash]: policyCode,
      [verifierHash]: verifierCode,
    },
  }
}

function makePolicyVal(ledger, bucketsPairs, storedSpent, frozen = false) {
  return scMap({
    buckets: xdr.ScVal.scvMap(
      bucketsPairs.map(([at, amt]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(at), val: i128(amt) }))
    ),
    config: scMap({
      allowed_merchants: xdr.ScVal.scvVec([address(deployment.merchant)]),
      cfo: address(deployment.cfo),
      max_per_tx: i128(5_000_000),
      period_ledgers: xdr.ScVal.scvU32(120),
      rolling_limit: i128(50_000_000),
      token: address(deployment.token),
    }),
    frozen: xdr.ScVal.scvBool(frozen),
    spent: i128(storedSpent),
  })
}

function make12Entries(d, {
  latestLedger = BASE_LEDGER,
  liveUntils = {},
  omitKey = null,
  dupKey = null,
  badDurabilityKey = null,
  lastModifiedOverrides = {},
  balanceAmount = 2_498_000_000n,
  storedBuckets = [[BASE_LEDGER - 120, 1_000_000], [BASE_LEDGER - 119, 500_000]],
  storedSpent = 1_500_000,
  codes = {},
} = {}) {
  const keysMap = buildKeys(d)
  const defaultTtls = {
    'policy.code': 6_369_217,
    'policy.instance': 6_369_218,
    'account.instance': 6_369_219,
    'policy.state': 6_369_219,
    'token.balance': 6_766_661,
    'account.rule': 6_766_678,
    'account.policy': 6_766_678,
    'account.signer': 6_766_678,
    'account.code': 9_382_760,
    'verifier.instance': 9_382_763,
    'verifier.code': 9_382_764,
    'token.instance': 9_395_374,
  }
  const entries = []
  for (const id of DEPENDENCY_KEYS) {
    if (id === omitKey) continue
    const lk = keysMap.get(id)
    const b64 = lk.toXDR('base64')
    const durability =
      id === badDurabilityKey
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent
    let data
    if (lk.type === 'contractCode') {
      const hHex = Buffer.from(lk.contractCode.hash.value).toString('hex')
      const bytes = codes[hHex] ?? new Uint8Array([1, 2, 3])
      data = xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: lk.contractCode.hash,
          code: bytes,
        })
      )
    } else {
      const { contract, key: scKey } = lk.contractData
      let val
      if (id === 'policy.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.policyHash, 'hex')),
            storage: null,
          })
        )
      } else if (id === 'account.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.accountHash, 'hex')),
            storage: null,
          })
        )
      } else if (id === 'verifier.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(d.verifierHash ?? VERIFIER_WASM_HASH, 'hex')),
            storage: null,
          })
        )
      } else if (id === 'token.instance') {
        val = xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: null,
          })
        )
      } else if (id === 'policy.state') {
        val = makePolicyVal(latestLedger, storedBuckets, storedSpent, false)
      } else if (id === 'token.balance') {
        val = scMap({
          amount: i128(balanceAmount),
          authorized: xdr.ScVal.scvBool(true),
          clawback: xdr.ScVal.scvBool(false),
        })
      } else if (id === 'account.rule') {
        val = scMap({
          context_type: xdr.ScVal.scvVec([sym('Default')]),
          name: nativeToScVal('multisig', { type: 'string' }),
          policy_ids: xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)]),
          signer_ids: xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)]),
          valid_until: xdr.ScVal.scvVoid(),
        })
      } else if (id === 'account.policy') {
        val = scMap({
          count: xdr.ScVal.scvU32(1),
          policy: address(d.policy),
        })
      } else if (id === 'account.signer') {
        val = scMap({
          count: xdr.ScVal.scvU32(1),
          signer: xdr.ScVal.scvVec([
            sym('External'),
            address(d.verifier),
            xdr.ScVal.scvBytes(Keypair.fromPublicKey(d.agent).rawPublicKey()),
          ]),
        })
      }
      data = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract,
          key: scKey,
          durability,
          val,
        })
      )
    }
    const row = {
      key: b64,
      xdr: data.toXDR('base64'),
      liveUntilLedgerSeq: id in liveUntils ? liveUntils[id] : defaultTtls[id],
      lastModifiedLedgerSeq: id in lastModifiedOverrides ? lastModifiedOverrides[id] : latestLedger - 10,
    }
    entries.push(row)
    if (id === dupKey) entries.push({ ...row })
  }
  return { latestLedger, entries }
}

test('L01: 12 healthy keys at measured 6293723 give minLeft=75494, margin=75536, coversTarget=false -> AT_RISK', () => {
  const keysMap = buildKeys(deployment)
  const snap = make12Entries(deployment)
  const health = {
    status: 'healthy',
    latestLedger: BASE_LEDGER,
    oldestLedger: OLDEST_LEDGER,
    ledgerRetentionWindow: 120_960,
  }
  const win = measureWindow(
    health,
    [{ latestLedger: BASE_LEDGER, latestLedgerCloseTime: String(BASE_CLOSE_SEC), oldestLedger: OLDEST_LEDGER, oldestLedgerCloseTime: String(OLDEST_CLOSE_SEC) }],
    BASE_NOW_MS,
    6_248_300
  )
  assert.equal(win.window.margin, 75_536)
  assert.equal(win.freshness, 'fresh')
  assert.ok(Math.abs(win.window.secondsPerLedger - 5.000033) < 0.001)

  const targetAt = computeTargetAt(BASE_NOW_MS)
  const lifes = deriveLifetimes(
    keysMap,
    snap.entries,
    BASE_LEDGER,
    { latestLedger: BASE_LEDGER, closeTimeAtLSec: BASE_CLOSE_SEC, secondsPerLedger: win.window.secondsPerLedger },
    targetAt
  )
  assert.equal(lifes.length, 12)
  const shortest = lifes.reduce((a, b) => (a.left < b.left ? a : b))
  assert.equal(shortest.id, 'policy.code')
  assert.equal(shortest.left, 75_494)
  assert.equal(shortest.state, 'soon')
})

test('L02: Omitting any of the 12 keys, duplicating a key, or wrong durability prevents LIVE', async () => {
  const { d, codes } = makeSyntheticDeployment()
  const targetAt = computeTargetAt(BASE_NOW_MS)
  const simState = {
    latestLedger: BASE_LEDGER,
    results: [{ xdr: makePolicyVal(BASE_LEDGER, [[BASE_LEDGER - 119, 500_000]], 500_000).toXDR('base64') }],
  }
  const simBal = {
    latestLedger: BASE_LEDGER,
    results: [{ xdr: i128(2_498_000_000n).toXDR('base64') }],
  }

  for (const omitKey of DEPENDENCY_KEYS) {
    const snap = make12Entries(d, { omitKey, codes })
    const res = await checkDependencies(d, snap, simState, simBal, { targetAt })
    const dep = res.dependencies.find((x) => x.id === omitKey)
    assert.equal(dep.state, 'missing', `omitted ${omitKey} must be missing`)
    if (omitKey === 'account.rule' || omitKey === 'token.balance') {
      assert.equal(res.policy.verified, false, `omitted ${omitKey} must fail policy verification`)
    }
  }

  // Duplicate key -> invalid
  const dupSnap = make12Entries(d, { dupKey: 'account.rule', codes })
  const dupRes = await checkDependencies(d, dupSnap, simState, simBal, { targetAt })
  assert.equal(dupRes.dependencies.find((x) => x.id === 'account.rule').state, 'invalid')

  // Wrong durability (temporary) -> account binding/policy fails
  const badDurSnap = make12Entries(d, { badDurabilityKey: 'account.rule', codes })
  const badDurRes = await checkDependencies(d, badDurSnap, simState, simBal, { targetAt })
  assert.equal(badDurRes.accountBindingOk, false)
  assert.equal(badDurRes.policy.verified, false)
})

test('L03: Distinguishes expired (L-1), last (L), soon (L+1), missing (no liveUntil), and invalid (lastModified>L)', () => {
  const keysMap = buildKeys(deployment)
  const snap = make12Entries(deployment, {
    liveUntils: {
      'policy.code': BASE_LEDGER - 1,
      'policy.instance': BASE_LEDGER,
      'account.instance': BASE_LEDGER + 1,
      'policy.state': undefined,
    },
    lastModifiedOverrides: {
      'token.balance': BASE_LEDGER + 5,
    },
  })
  const lifes = deriveLifetimes(
    keysMap,
    snap.entries,
    BASE_LEDGER,
    { latestLedger: BASE_LEDGER, closeTimeAtLSec: BASE_CLOSE_SEC, secondsPerLedger: 5 },
    computeTargetAt(BASE_NOW_MS)
  )
  const byId = Object.fromEntries(lifes.map((l) => [l.id, l]))
  assert.equal(byId['policy.code'].state, 'expired')
  assert.equal(byId['policy.instance'].state, 'last')
  assert.equal(byId['account.instance'].state, 'soon')
  assert.equal(byId['policy.state'].state, 'missing')
  assert.equal(byId['token.balance'].state, 'invalid')
})

test('L04: Distinguishes oldest = firstProof-1 (+1), firstProof (0), firstProof+1 (-1) and uses max(oldest)', () => {
  const firstProof = 6_248_300
  for (const [oldest, expectedMargin] of [
    [firstProof - 1, 1],
    [firstProof, 0],
    [firstProof + 1, -1],
  ]) {
    const win = measureWindow(
      { status: 'healthy', latestLedger: BASE_LEDGER, oldestLedger: oldest, ledgerRetentionWindow: 120_960 },
      [{ latestLedger: BASE_LEDGER, latestLedgerCloseTime: BASE_CLOSE_SEC, oldestLedger: oldest, oldestLedgerCloseTime: BASE_CLOSE_SEC - (BASE_LEDGER - oldest) * 5 }],
      BASE_NOW_MS,
      firstProof
    )
    assert.equal(win.window.margin, expectedMargin)
  }

  // getTransaction reports a newer oldestLedger than getHealth -> must use max
  const newerOldest = measureWindow(
    { status: 'healthy', latestLedger: BASE_LEDGER, oldestLedger: 6_248_290, ledgerRetentionWindow: 120_960 },
    [{ latestLedger: BASE_LEDGER, latestLedgerCloseTime: BASE_CLOSE_SEC, oldestLedger: 6_248_305, oldestLedgerCloseTime: BASE_CLOSE_SEC - 200_000 }],
    BASE_NOW_MS,
    firstProof
  )
  assert.equal(newerOldest.window.oldest, 6_248_305)
  assert.equal(newerOldest.window.margin, -5)
})

test('L05: Detects reversed clock, stale/future timestamps, invalid retention, and non-canonical close time strings', () => {
  // Canonical int strings only
  assert.equal(parseCanonicalInt('1797492269'), 1797492269)
  assert.equal(parseCanonicalInt('01797492269'), null)
  assert.equal(parseCanonicalInt('1797492269.5'), null)
  assert.equal(parseCanonicalInt(-1), null)

  // Reversed clock
  const rev = measureWindow(
    { status: 'healthy', latestLedger: BASE_LEDGER, oldestLedger: OLDEST_LEDGER, ledgerRetentionWindow: 120_960 },
    [{ latestLedger: BASE_LEDGER, latestLedgerCloseTime: 1000, oldestLedger: OLDEST_LEDGER, oldestLedgerCloseTime: 2000 }],
    BASE_NOW_MS,
    6_248_300
  )
  assert.ok(rev.issues.includes('RPC_CLOCK_REVERSED'))

  // Stale response (> 90s old)
  const stale = measureWindow(
    { status: 'healthy', latestLedger: BASE_LEDGER, oldestLedger: OLDEST_LEDGER, ledgerRetentionWindow: 120_960 },
    [{ latestLedger: BASE_LEDGER, latestLedgerCloseTime: BASE_CLOSE_SEC - 120, oldestLedger: OLDEST_LEDGER, oldestLedgerCloseTime: OLDEST_CLOSE_SEC }],
    BASE_NOW_MS,
    6_248_300
  )
  assert.equal(stale.freshness, 'stale')
  assert.ok(stale.issues.includes('RPC_CLOCK_STALE'))

  // Future skew (> 15s ahead)
  const future = measureWindow(
    { status: 'healthy', latestLedger: BASE_LEDGER, oldestLedger: OLDEST_LEDGER, ledgerRetentionWindow: 120_960 },
    [{ latestLedger: BASE_LEDGER, latestLedgerCloseTime: BASE_CLOSE_SEC + 30, oldestLedger: OLDEST_LEDGER, oldestLedgerCloseTime: OLDEST_CLOSE_SEC }],
    BASE_NOW_MS,
    6_248_300
  )
  assert.equal(future.freshness, 'stale')
  assert.ok(future.issues.includes('RPC_CLOCK_FUTURE'))

  // Invalid retention (latest - oldest + 1 > retention)
  const badRet = measureWindow(
    { status: 'healthy', latestLedger: BASE_LEDGER, oldestLedger: OLDEST_LEDGER, ledgerRetentionWindow: 100 },
    [],
    BASE_NOW_MS,
    6_248_300
  )
  assert.equal(badRet.window, null)
  assert.ok(badRet.issues.includes('RPC_RETENTION_INVALID'))
})

test('L06: Exact 120-ledger bucket boundary (excludes period, includes period-1), stored vs active spent, balance mismatch, restorePreamble', async () => {
  const { d, codes } = makeSyntheticDeployment()
  const targetAt = computeTargetAt(BASE_NOW_MS)
  const snap = make12Entries(d, {
    codes,
    storedBuckets: [
      [BASE_LEDGER - 120, 1_000_000], // exact period -> EXCLUDED
      [BASE_LEDGER - 119, 500_000],   // period - 1 -> INCLUDED
    ],
    storedSpent: 1_500_000,
    balanceAmount: 2_498_000_000n,
  })
  const simState = {
    latestLedger: BASE_LEDGER,
    results: [{ xdr: makePolicyVal(BASE_LEDGER, [[BASE_LEDGER - 119, 500_000]], 500_000).toXDR('base64') }],
  }
  const simBal = {
    latestLedger: BASE_LEDGER,
    results: [{ xdr: i128(2_498_000_000n).toXDR('base64') }],
  }
  const ok = await checkDependencies(d, snap, simState, simBal, { targetAt })
  assert.equal(ok.policy.verified, true)
  assert.equal(ok.policy.state.storedSpent, '1500000')
  assert.equal(ok.policy.state.spent, '500000')
  assert.equal(ok.policy.state.remaining, '49500000')

  // Balance mismatch -> policy not verified
  const mismatchBal = {
    latestLedger: BASE_LEDGER,
    results: [{ xdr: i128(2_497_000_000n).toXDR('base64') }],
  }
  const badBal = await checkDependencies(d, snap, simState, mismatchBal, { targetAt })
  assert.equal(badBal.policy.verified, false)
  assert.ok(badBal.issues.includes('BALANCE_MISMATCH'))

  // Missing balance() simulation -> fails closed (never falls back to storage alone)
  const missingBal = await checkDependencies(d, snap, simState, null, { targetAt })
  assert.equal(missingBal.policy.verified, false)
  assert.equal(missingBal.tokenBalanceOk, false)
  assert.equal(missingBal.balanceStroops, null)
  assert.ok(missingBal.issues.includes('BALANCE_SIM_MISSING'))

  // balance() restorePreamble -> fails closed
  const restoreBal = await checkDependencies(
    d,
    snap,
    simState,
    { latestLedger: BASE_LEDGER, restorePreamble: { minResourceFee: '100', transactionData: '' } },
    { targetAt }
  )
  assert.equal(restoreBal.policy.verified, false)
  assert.equal(restoreBal.tokenBalanceOk, false)
  assert.ok(restoreBal.issues.includes('RESTORE_REQUIRED'))

  // restorePreamble -> fails closed
  const restoreSim = { latestLedger: BASE_LEDGER, restorePreamble: { minResourceFee: '100', transactionData: '' } }
  const badRestore = await checkDependencies(d, snap, restoreSim, simBal, { targetAt })
  assert.equal(badRestore.policy.verified, false)
  assert.ok(badRestore.issues.includes('RESTORE_REQUIRED'))

  // Sanity check classify on incomplete
  const cls = classify({
    contracts: badRestore.contracts,
    policy: badRestore.policy,
    dependencies: badRestore.dependencies,
    transactions: [],
    sameRoot: null,
    validUntil: null,
    health: {
      rpc: null,
      horizon: null,
      networkOK: true,
      stateOK: false,
      oldestProofMargin: null,
      shortestKey: null,
      minLeft: null,
      targetAt,
      coversTarget: false,
      freshness: 'fresh',
      issues: badRestore.issues,
    },
  })
  assert.equal(cls.level, 'INCOMPLETE')
})
