import {Address, Asset, Contract, Networks, scValToNative, xdr} from '@stellar/stellar-sdk/base'
import type {Api} from '@stellar/stellar-sdk/rpc'
import d from '../../deployments/testnet.json' with {type:'json'}
import {readRpc, ruleArgs, simulate, simulationValue, TESTNET_RPC} from './client.ts'
import {checkTransaction, hex, proofKeys} from './transactions.ts'

// Verifier instance at Testnet ledger 6283264. A prior pin is essential:
// comparing the remote bytecode only to the same response cannot detect drift.
export const verifierHash = '60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477'
const pins = {
  account:d.accountHash, policy:d.policyHash, verifier:verifierHash, token:null,
}
const roles = Object.keys(pins) as (keyof typeof pins)[]
const contracts = roles.map(key => {
  const expectedHash = pins[key]
  const instanceKey = new Contract(d[key]).getFootprint().toXDR('base64')
  const codeKey = expectedHash && xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({
    hash:xdr.Hash.fromXDR(expectedHash, 'hex'),
  })).toXDR('base64')
  return {key, address:d[key], expectedHash, instanceKey, codeKey}
})
const stateKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract:new Address(d.policy).toScAddress(), key:xdr.ScVal.scvVec(ruleArgs(d)),
  durability:xdr.ContractDataDurability.persistent,
})).toXDR('base64')
const keys = [stateKey, ...contracts.flatMap(c => c.codeKey ? [c.instanceKey, c.codeKey] : [c.instanceKey])]

type Snapshot = Api.RawGetLedgerEntriesResponse
function liveEntry(snapshot: Snapshot, key: string) {
  const matches = snapshot.entries?.filter(e => e.key === key)
  if (matches?.length !== 1) throw new Error('Expected a single ledger entry')
  const [entry] = matches
  if (entry.liveUntilLedgerSeq === undefined || entry.liveUntilLedgerSeq < snapshot.latestLedger ||
      (entry.lastModifiedLedgerSeq ?? 0) > snapshot.latestLedger)
    throw new Error('Invalid ledger lifetime')
  return {value:xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64'), liveUntil:entry.liveUntilLedgerSeq}
}

function contractData(snapshot: Snapshot, key: string, address: string) {
  const {value, liveUntil} = liveEntry(snapshot, key)
  if (value.type !== 'contractData') throw new Error('Expected contract data')
  const entry = value.contractData
  if (Address.fromScAddress(entry.contract).toString() !== address ||
      entry.durability.value !== xdr.ContractDataDurability.persistent.value)
    throw new Error('Unexpected contract storage key')
  return {entry, liveUntil}
}

async function checkContract(c: typeof contracts[number], snapshot: Snapshot | null) {
  const {key, address, expectedHash} = c
  const base = {key, address, expectedHash, hash:null, codeHash:null, verified:false, executable:null}
  if (!snapshot) return {...base, reason:'Ledger RPC unavailable'}
  try {
    const {entry, liveUntil} = contractData(snapshot, c.instanceKey, address)
    if (entry.key.type !== 'scvLedgerKeyContractInstance' || entry.val.type !== 'scvContractInstance')
      throw new Error('Expected contract instance')
    const executable = entry.val.instance.executable
    const actual = {...base, liveUntil, executable:executable.type}
    if (key === 'token') {
      const verified = executable.type === 'contractExecutableStellarAsset' &&
        address === Asset.native().contractId(Networks.TESTNET)
      return {...actual, verified, reason:verified ? null : 'Unexpected native asset contract'}
    }
    if (executable.type !== 'contractExecutableWasm' || !c.codeKey)
      return {...actual, reason:'Expected a WASM executable'}
    const hash = executable.wasmHash.toXDR('hex')
    if (hash !== expectedHash) return {...actual, hash, reason:'Instance hash mismatch'}
    const code = liveEntry(snapshot, c.codeKey)
    if (code.value.type !== 'contractCode' || code.value.contractCode.hash.toXDR('hex') !== hash)
      return {...actual, hash, reason:'Code entry mismatch'}
    const bytes = new Uint8Array(code.value.contractCode.code)
    const codeHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
    const verified = codeHash === hash
    return {...actual, hash, codeHash, byteLength:bytes.length, codeLiveUntil:code.liveUntil, verified,
      reason:verified ? null : 'WASM bytecode digest mismatch'}
  } catch {
    return {...base, reason:'Missing, expired or invalid contract entry'}
  }
}

interface PolicyStorage {
  buckets:Record<string, bigint>
  spent:bigint
  frozen:boolean
  config:{
    token:string, cfo:string, allowed_merchants:string[], period_ledgers:number,
    max_per_tx:bigint, rolling_limit:bigint,
  }
}

function checkPolicy(snapshot: Snapshot | null, sim: Api.RawSimulateTransactionResponse | null) {
  const base = {account:d.account, address:d.policy, ruleId:d.ruleId, verified:false, state:null}
  if (!snapshot || !sim || sim.error) return {...base, reason:'Policy RPC unavailable'}
  try {
    const {entry, liveUntil} = contractData(snapshot, stateKey, d.policy)
    if (entry.key.toXDR('base64') !== xdr.ScVal.scvVec(ruleArgs(d)).toXDR('base64')) throw new Error()
    const stored = scValToNative(entry.val) as PolicyStorage
    const live = simulationValue(sim) as PolicyStorage
    const cfg = stored.config
    // state() expires stale buckets on read; the persistent value may still
    // contain them. Reproduce (ledger - period, ledger] at the simulation ledger.
    let total = 0n, spent = 0n
    const active:Record<string,bigint> = {}
    for (const [at, amount] of Object.entries(stored.buckets)) {
      if (!/^\d+$/.test(at) || Number(at) > snapshot.latestLedger ||
          typeof amount !== 'bigint' || amount <= 0n) throw new Error()
      total += amount
      if (Number(at) <= sim.latestLedger && sim.latestLedger - Number(at) < cfg.period_ledgers) {
        spent += amount
        active[at] = amount
      }
    }
    const state = {
      cfo:cfg.cfo, token:cfg.token, merchants:cfg.allowed_merchants, periodLedgers:cfg.period_ledgers,
      maxPerTx:String(cfg.max_per_tx), rollingLimit:String(cfg.rolling_limit),
      frozen:stored.frozen, storedSpent:String(stored.spent), spent:String(spent),
      remaining:String(cfg.rolling_limit > spent ? cfg.rolling_limit - spent : 0n),
    }
    const consistent = typeof stored.frozen === 'boolean' && stored.frozen === live.frozen &&
      stored.spent === total && live.spent === spent &&
      Object.keys(active).length === Object.keys(live.buckets).length &&
      Object.entries(active).every(([k,v]) => live.buckets[k] === v) &&
      cfg.cfo === live.config.cfo && cfg.token === live.config.token &&
      cfg.max_per_tx === live.config.max_per_tx && cfg.rolling_limit === live.config.rolling_limit &&
      cfg.period_ledgers === live.config.period_ledgers &&
      JSON.stringify(cfg.allowed_merchants) === JSON.stringify(live.config.allowed_merchants)
    const expected = cfg.cfo === d.cfo && cfg.token === d.token && cfg.period_ledgers === 120 &&
      cfg.max_per_tx === 5_000_000n && cfg.rolling_limit === 50_000_000n &&
      cfg.allowed_merchants.length === 1 && cfg.allowed_merchants[0] === d.merchant && !stored.frozen
    const reason = !consistent ? 'Storage and state() differ. Recheck the latest ledger.' :
      !expected ? 'Live policy differs from the published baseline' : null
    return {...base, state, liveUntil, ledger:sim.latestLedger, verified:reason === null, reason}
  } catch {
    return {...base, reason:'Missing, expired or invalid policy data'}
  }
}

export async function verifyProofs(url = TESTNET_RPC) {
  // At most three requests in flight. Every check is fresh and a failed lookup
  // stays visible rather than silently falling back to the manifest.
  const [snapshot, sim] = await Promise.all([
    readRpc(url, 'getLedgerEntries', {keys}).catch(() => null),
    simulate(url, d, d.policy, 'state', ruleArgs(d)).catch(() => null),
  ])
  const contractChecks = await Promise.all(contracts.map(c => checkContract(c, snapshot)))
  const policy = checkPolicy(snapshot, sim)
  const transactions = []
  for (let i=0; i<proofKeys.length; i+=3) {
    transactions.push(...await Promise.all(proofKeys.slice(i,i+3).map(key => checkTransaction(key, url))))
  }
  const verified = policy.verified && contractChecks.every(c => c.verified) && transactions.every(t => t.verified)
  return {
    schema:'orbitcap.proofs/v1', network:'testnet', checkedAt:new Date().toISOString(),
    ledger:snapshot?.latestLedger ?? null, verified, contracts:contractChecks, policy, transactions,
  }
}
