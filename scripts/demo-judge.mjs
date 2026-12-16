import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {Address,xdr} from '@stellar/stellar-sdk'
import {diagnosticCode,errorCode,errors} from '../packages/mpp-adapter/adapter.ts'
import {addr,amount,link,rpcUrl,ruleArgs,server,state,view} from '../packages/mpp-adapter/network.ts'
import {previewPolicy} from '../packages/testnet-rpc/client.ts'
import {verifierHash} from '../packages/testnet-rpc/proofs.ts'

const manifestPath=new URL('../deployments/testnet.json',import.meta.url)
const d=JSON.parse(readFileSync(manifestPath,'utf8'))

function instanceKey(contractId){
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract:new Address(contractId).toScAddress(),
    key:xdr.ScVal.scvLedgerKeyContractInstance(),
    durability:xdr.ContractDataDurability.persistent,
  }))
}

function wasmHashHex(entry){
  const executable=entry.val.contractData.val.instance.executable
  if(executable.type!=='contractExecutableWasm') return null
  return Buffer.from(executable.wasmHash.value).toString('hex')
}

async function verifyContracts(){
  const expected=[
    {name:'account',id:d.account,wasmHash:d.accountHash,kind:'contractExecutableWasm'},
    {name:'policy',id:d.policy,wasmHash:d.policyHash,kind:'contractExecutableWasm'},
    {name:'verifier',id:d.verifier,wasmHash:verifierHash,kind:'contractExecutableWasm'},
    {name:'token',id:d.token,wasmHash:null,kind:'contractExecutableStellarAsset'},
  ]
  const res=await server.getLedgerEntries(...expected.map(c=>instanceKey(c.id)))
  const byId=new Map()
  for(const entry of res.entries??[]){
    const id=Address.fromScAddress(entry.val.contractData.contract).toString()
    byId.set(id,entry)
  }
  console.log('\n[1/3] Live Stellar Testnet Contract & WASM Verification (Ledger #'+res.latestLedger+')')
  for(const item of expected){
    const entry=byId.get(item.id)
    assert.ok(entry,`Contract ${item.name} (${item.id}) not found on Testnet RPC`)
    const executable=entry.val.contractData.val.instance.executable
    assert.equal(executable.type,item.kind,`Unexpected executable type for ${item.name}`)
    const actualHash=wasmHashHex(entry)
    if(item.wasmHash){
      assert.equal(actualHash,item.wasmHash,`WASM hash mismatch for ${item.name}`)
    }
    console.log(
      `  OK ${item.name.padEnd(8)} ${item.id}`,
      actualHash?`wasm=${actualHash.slice(0,12)}...`:'native-sac'
    )
  }
}

async function verifyRecordedProofs(){
  const checks=[
    {key:'allowed',expectStatus:'SUCCESS',expectCode:null},
    {key:'rogue',expectStatus:'FAILED',expectCode:4102},
    {key:'over',expectStatus:'FAILED',expectCode:4103},
    {key:'freeze',expectStatus:'SUCCESS',expectCode:null},
    {key:'postFreeze',expectStatus:'FAILED',expectCode:4101},
    {key:'unfreeze',expectStatus:'SUCCESS',expectCode:null},
  ]
  console.log('\n[2/3] Recorded 6-Tx On-Chain Proof Verification (getTransaction)')
  for(const {key,expectStatus,expectCode} of checks){
    const proof=d.proofs?.[key]
    assert.ok(proof,`Missing recorded proof '${key}' in deployments/testnet.json`)
    assert.match(proof.hash,/^[0-9a-f]{64}$/,`Invalid tx hash for ${key}`)
    const tx=await server.getTransaction(proof.hash)
    assert.equal(tx.status,expectStatus,`Unexpected RPC status for ${key} (${proof.hash})`)
    assert.equal(tx.ledger,proof.ledger,`Ledger mismatch for ${key}`)
    if(expectCode){
      assert.equal(proof.code,expectCode,`Recorded code mismatch for ${key}`)
      const actualCode=diagnosticCode(tx.diagnosticEventsXdr)
      assert.equal(actualCode,expectCode,`Diagnostic error mismatch for ${key}: expected #${expectCode}, got #${actualCode}`)
      console.log(`  OK ${key.padEnd(10)} ${tx.status.padEnd(7)} ledger=${tx.ledger} #${actualCode} ${errors[actualCode]} ${link(proof.hash)}`)
    }else{
      console.log(`  OK ${key.padEnd(10)} ${tx.status.padEnd(7)} ledger=${tx.ledger} ${link(proof.hash)}`)
    }
  }
}

async function previewCall(merchantAddr,stroops){
  try{
    const res=await view(d,d.policy,'preview',...ruleArgs(d),addr(merchantAddr),amount(stroops))
    return {status:'ALLOWED',remaining:BigInt(res.value),ledger:res.ledger}
  }catch(e){
    const msg=e instanceof Error?e.message:String(e)
    const code=errorCode(msg)
    if(code) return {status:'BLOCKED',code,error:errors[code]}
    throw e
  }
}

async function verifyLivePreviews(){
  const live=await state(d)
  const overStroops=(BigInt(live.config.max_per_tx)+1n).toString()
  console.log('\n[3/3] Live Real-Time Soroban orbitcap-policy::preview() RPC Calls')
  console.log(`  Live State | Ledger #${live.ledger} | Vault ${live.balance} stroops | Remaining ${live.remaining} stroops | Frozen=${live.frozen}`)
  assert.equal(live.frozen,false,'Live Testnet account is currently frozen; expected active state')

  const allowed=await previewCall(d.merchant,'1000000')
  assert.equal(allowed.status,'ALLOWED',`Expected ALLOWED for 1000000 stroops to approved merchant, got ${allowed.status}`)
  assert.ok(allowed.remaining>=0n,'Expected non-negative remaining budget')
  console.log(`  OK allowed    0.10 XLM -> ALLOWED (simulated remaining ${allowed.remaining} stroops @ ledger #${allowed.ledger})`)

  const rogue=await previewCall(d.rogue,'1000000')
  assert.equal(rogue.status,'BLOCKED')
  assert.equal(rogue.code,4102,`Expected #4102 MerchantNotAllowed, got ${rogue.code}`)
  console.log(`  OK rogue      0.10 XLM -> BLOCKED #${rogue.code} ${rogue.error}`)

  const over=await previewCall(d.merchant,overStroops)
  assert.equal(over.status,'BLOCKED')
  assert.equal(over.code,4103,`Expected #4103 PerTxLimitExceeded, got ${over.code}`)
  console.log(`  OK over       ${overStroops} stroops -> BLOCKED #${over.code} ${over.error}`)

  for (const method of ['approve','transfer_from']) {
    const {status,body} = await previewPolicy(d,rpcUrl,{method,merchant:d.merchant,amount:'1000000'})
    assert.equal(status,200)
    assert.equal(body.entrypoint,'enforce')
    assert.equal(body.status,'BLOCKED')
    assert.equal(body.code,4105)
    assert.ok(body.ledger>0)
    console.log(`  OK ${method.padEnd(13)} enforce() -> BLOCKED #4105 ${body.error} @ ledger #${body.ledger}`)
  }
}

console.log('OrbitCap 60s Judge Verification (Zero-Key Read-Only Stellar Testnet RPC)')
console.log('RPC:',rpcUrl)
console.log('Manifest: deployments/testnet.json (preserved read-only)')

await verifyContracts()
await verifyRecordedProofs()
await verifyLivePreviews()

console.log('\nPASS: Verified 4 contracts + WASM hashes, 6 recorded Testnet proofs, 3 live preview() calls and 2 read-only enforce() checks.')
