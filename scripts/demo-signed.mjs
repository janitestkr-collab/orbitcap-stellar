import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
import assert from 'node:assert/strict'
import {start,json} from '../apps/api/server.ts'

const args=new Set(process.argv.slice(2))
const isLocal=args.has('--local')
const updateManifest=args.has('--update-manifest')

const manifestPath=isLocal?'.local/testnet.json':'deployments/testnet.json'
const keysPath=isLocal?'.local/keys.json':'scripts/.keys/testnet.json'

if(!existsSync(keysPath)||!existsSync(manifestPath)){
  console.error(
    isLocal
      ? 'Missing local deployment or keys (.local/testnet.json, .local/keys.json). Build WASM (`cargo build --release --target wasm32v1-none`) and run `npm run deploy:local` first.'
      : 'Missing signing keys (scripts/.keys/testnet.json). For a fresh checkout verification without keys, run `npm run demo:judge`. For a fresh local signed deployment, run `npm run deploy:local` then `npm run demo:signed -- --local`.'
  )
  process.exit(1)
}

const {app,base,signingEnabled}=await start(0,{manifestPath,keysPath})
if(!signingEnabled){
  app.close()
  throw Error('Signing keys failed to initialize for demo:signed.')
}

async function api(route,body){
  const response=await fetch(base+'/api/'+route,body?{method:'POST',headers:{'Content-Type':'application/json'},body:json(body)}:{})
  const data=await response.json()
  if(!response.ok) throw Error(route+' '+json(data))
  return data
}

const proofs={}
function record(name,proof,code){
  console.log(name,proof.code?'#'+proof.code+' '+proof.error:proof.status,proof.url,
    proof.delta!==undefined?(Number(proof.delta)/1e7).toFixed(7)+' XLM':'')
  assert.match(proof.hash,/^[0-9a-f]{64}$/)
  if(code){
    assert.equal(proof.code,code)
    assert.equal(proof.mode,'failed-transaction')
    assert.equal(proof.delta,'0')
  }else assert.equal(proof.status,'SUCCESS')
  proofs[name]=proof
}

let frozenByDemo=false
try{
  const s=await api('state')
  console.log('Stellar Testnet (Signed) | Smart account',s.account,'\nPolicy',s.policy,'\nRule',s.ruleId,'| Remaining',s.remaining,'stroops')
  if(s.frozen) throw Error('Account already frozen. Explicitly unfreeze before running the demo.')
  record('allowed',await api('charge',{scenario:'allowed'}))
  assert.equal(proofs.allowed.receipt.reference,proofs.allowed.hash)
  record('rogue',await api('charge',{scenario:'rogue'}),4102)
  record('over',await api('charge',{scenario:'over'}),4103)
  record('freeze',await api('freeze',{}))
  frozenByDemo=true
  record('postFreeze',await api('charge',{scenario:'allowed'}),4101)
  record('unfreeze',await api('unfreeze',{}))
  frozenByDemo=false
  const final=await api('state')
  assert.equal(final.frozen,false)
  assert.equal(BigInt(s.balance)-BigInt(final.balance),1000000n)
  const d=JSON.parse(readFileSync(manifestPath,'utf8'))
  const outPath=isLocal
    ? manifestPath
    : updateManifest
      ? manifestPath
      : '.local/last-signed-run.json'
  mkdirSync(dirname(outPath),{recursive:true})
  writeFileSync(outPath,json({...d,proofs})+'\n')
  if(!isLocal&&!updateManifest){
    console.log('Preserved tracked deployments/testnet.json; wrote run proofs to',outPath,'(pass --update-manifest to update tracked manifest).')
  }
  console.log('Verified all six signed flows. Final treasury',final.balance,'stroops.')
}finally{
  if(frozenByDemo) await api('unfreeze',{}).catch(()=>console.error('Check account freeze state.'))
  app.close()
}
