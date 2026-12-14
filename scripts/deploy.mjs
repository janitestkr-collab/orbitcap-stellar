import {Address,Contract,Keypair,Operation,xdr} from '@stellar/stellar-sdk'
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {createHash} from 'node:crypto'
import {identity} from './identity.mjs'
import {accountHash,addr,amount,encodeConfig,entry,invoke,raw,server,state,submit,sym,token,vec,verifier} from '../packages/mpp-adapter/network.ts'

const isLocal=process.argv.includes('--local')
const out=isLocal?'.local/testnet.json':'deployments/testnet.json'
const wasmPath=join(process.env.CARGO_TARGET_DIR||'target','wasm32v1-none','release','orbitcap_policy.wasm')
if(!existsSync(wasmPath)){
  console.error(`Missing compiled policy WASM at ${wasmPath}.\nBuild it first with: cargo build --release --target wasm32v1-none`)
  process.exit(1)
}

function loadLocalKeys(){
  const keyFile='.local/keys.json'
  if(!existsSync(keyFile)){
    mkdirSync('.local',{recursive:true,mode:0o700})
    const keys=Object.fromEntries(['cfo','agent','merchant'].map(role=>[role,Keypair.random().secret()]))
    writeFileSync(keyFile,JSON.stringify(keys,null,2)+'\n',{mode:0o600,flag:'wx'})
  }
  const {cfo,agent,merchant}=JSON.parse(readFileSync(keyFile,'utf8'))
  return {cfo:Keypair.fromSecret(cfo),agent:Keypair.fromSecret(agent),merchant:Keypair.fromSecret(merchant)}
}

const wasm=readFileSync(wasmPath)
const policyHash=createHash('sha256').update(wasm).digest('hex')
const {cfo,agent,merchant}=isLocal?loadLocalKeys():identity(true)
const source=cfo.publicKey()
const d=existsSync(out)?JSON.parse(readFileSync(out,'utf8')): {
  network:'testnet',token,accountHash,verifier,policyHash,ruleId:0,
  cfo:source,agent:agent.publicKey(),merchant:merchant.publicKey(),rogue:source,transactions:{}
}
if(d.cfo!==source || d.policyHash!==policyHash || d.agent!==agent.publicKey()) throw Error('Existing deployment differs. Preserve its keys and manifest.')
mkdirSync(dirname(out),{recursive:true})
function save(name,proof) {
  const {value,...publicProof}=proof
  d.transactions[name]=publicProof
  writeFileSync(out,JSON.stringify(d,null,2)+'\n')
  console.log(name,proof.hash,value||'')
}
async function funded(id) {
  try { await server.getAccount(id);return true }
  catch (e) {if(!String(e).match(/not found|Account not found|Account not loaded/i)) throw e;return false}
}
if(!await funded(source)){
  const r=await fetch('https://friendbot.stellar.org/?addr='+source)
  if(!r.ok) throw Error('Friendbot '+r.status)
  await r.json()
}
if(!await funded(d.merchant)) save('merchant',await submit(await raw(source,Operation.createAccount({destination:d.merchant,startingBalance:'3'})),cfo))
if(!d.transactions.upload) save('upload',await invoke(cfo,Operation.uploadContractWasm({wasm})))
async function deploy(name,hash,constructorArgs=[]) {
  const proof=await invoke(cfo,Operation.createCustomContract({address:new Address(source),wasmHash:Buffer.from(hash,'hex'),constructorArgs}))
  d[name]=proof.value
  save(name,proof)
}
if(!d.policy) await deploy('policy',policyHash)
if(!d.account){
  const config=encodeConfig({token,cfo:source,allowed_merchants:[d.merchant],max_per_tx:'5000000',rolling_limit:'50000000',period_ledgers:120})
  const signers=vec([vec([sym('External'),addr(verifier),xdr.ScVal.scvBytes(agent.rawPublicKey())])])
  await deploy('account',accountHash,[signers,xdr.ScVal.scvMap([entry(addr(d.policy),config)])])
}
if(!d.transactions.funding) save('funding',await invoke(cfo,new Contract(token).call('transfer',addr(source),addr(d.account),amount('2500000000'))))
console.log(await state(d))
