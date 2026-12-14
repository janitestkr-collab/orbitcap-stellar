import {readFileSync,writeFileSync,existsSync} from 'node:fs'
import assert from 'node:assert/strict'
import {start,json} from '../apps/api/server.ts'

const file='deployments/testnet.json'
if(!existsSync('scripts/.keys/testnet.json')) await import('./deploy.mjs')
const {app,base}=await start(0)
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
  console.log('Stellar Testnet | Smart account',s.account,'\nPolicy',s.policy,'\nRule',s.ruleId,'| Remaining',s.remaining,'stroops')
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
  const d=JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,json({...d,proofs})+'\n')
  console.log('Verified all three flows. Final treasury',final.balance,'stroops.')
}finally{
  if(frozenByDemo) await api('unfreeze',{}).catch(()=>console.error('Check account freeze state.'))
  app.close()
}
