import {createServer,type ServerResponse} from 'node:http'
import {Readable} from 'node:stream'
import {existsSync,readFileSync,statSync} from 'node:fs'
import {extname,resolve,sep} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {Address,Contract,Keypair,scValToNative} from '@stellar/stellar-sdk'
import {merchant} from '../../packages/mpp-adapter/merchant.ts'
import {OrbitCapMppAdapter,errorCode,errors} from '../../packages/mpp-adapter/adapter.ts'
import {encodeConfig,invoke,link,rpcUrl,ruleArgs,server,state,type Deployment} from '../../packages/mpp-adapter/network.ts'
import {stroops} from '../../packages/testnet-rpc/client.ts'
import {buildHealthPayload,publicApi} from '../../packages/testnet-rpc/public.ts'
import {resolveBuildCommit} from '../../packages/testnet-rpc/report.ts'
export {stroops}

export const json=(v:unknown)=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?String(x):x,2)
const defaultManifestPath=fileURLToPath(new URL('../../deployments/testnet.json',import.meta.url))
const defaultKeysPath=fileURLToPath(new URL('../../scripts/.keys/testnet.json',import.meta.url))
const distDir=resolve(fileURLToPath(new URL('../web/dist',import.meta.url)))
const SECURITY_HEADERS:Record<string,string>={
  'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'strict-origin-when-cross-origin',
  'X-Frame-Options':'DENY',
}
const MIME:Record<string,string>={
  '.html':'text/html; charset=utf-8',
  '.js':'application/javascript; charset=utf-8',
  '.mjs':'application/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8',
  '.svg':'image/svg+xml',
  '.json':'application/json; charset=utf-8',
  '.png':'image/png',
  '.ico':'image/x-icon',
  '.woff2':'font/woff2',
}
export interface StartOptions {
  manifestPath?: string
  keysPath?: string
}
function applySecurityHeaders(res:ServerResponse){
  for(const [k,v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k,v)
}
function serveStatic(pathname:string,res:ServerResponse){
  const indexFile=resolve(distDir,'index.html')
  if(!existsSync(indexFile)) return false
  let rel=pathname==='/'?'index.html':pathname.replace(/^\/+/,'')
  try { rel=decodeURIComponent(rel) } catch { return false }
  const candidate=resolve(distDir,rel)
  if(candidate!==distDir&&!candidate.startsWith(distDir+sep)) return false
  let target=candidate
  if(!existsSync(target)||statSync(target).isDirectory()){
    if(extname(rel)) return false
    target=indexFile
  }
  const ext=extname(target).toLowerCase()
  const isAsset=target.startsWith(resolve(distDir,'assets')+sep)
  res.writeHead(200,{
    'Content-Type':MIME[ext]??'application/octet-stream',
    'Cache-Control':isAsset?'public, max-age=31536000, immutable':'no-cache',
  })
  res.end(readFileSync(target))
  return true
}
export function loadDemo(opts:StartOptions={}){
  const manifestFile=resolve(opts.manifestPath??process.env.ORBITCAP_MANIFEST??defaultManifestPath)
  const keysFile=resolve(opts.keysPath??process.env.ORBITCAP_KEYS??defaultKeysPath)
  const d:Deployment=JSON.parse(readFileSync(manifestFile,'utf8'))
  if(!existsSync(keysFile)){
    return {d,cfo:null as Keypair|null,agent:null as Keypair|null,signingEnabled:false}
  }
  const {cfo,agent}=JSON.parse(readFileSync(keysFile,'utf8'))
  return {d,cfo:Keypair.fromSecret(cfo),agent:Keypair.fromSecret(agent),signingEnabled:true}
}
async function events(d:Deployment) {
  const latest=await server.getLatestLedger()
  const result=await server.getEvents({filters:[{type:'contract',contractIds:[d.policy]}],
    startLedger:Math.max(latest.sequence-10000,1),limit:1000})
  return result.events.map(e=>({
    type:scValToNative(e.topic[0]),account:scValToNative(e.topic[1]),ruleId:scValToNative(e.topic[2]),
    ledger:e.ledger,time:e.ledgerClosedAt,hash:e.txHash,url:link(e.txHash),data:scValToNative(e.value)
  })).filter(e=>e.account===d.account&&e.ruleId===d.ruleId).reverse()
}
export async function start(port=8787,opts:StartOptions={}) {
  const {d,cfo,agent,signingEnabled}=loadDemo(opts)
  const mode=signingEnabled?'signed':'edge-rpc'
  const adapter=signingEnabled&&cfo&&agent?new OrbitCapMppAdapter(d,{cfo,agent}):null
  const oracle=signingEnabled?merchant(d):null
  let busy=false
  let base=''
  const history:unknown[]=[]
  const app=createServer(async(req,res)=>{
    const pathname=req.url?.split('?')[0]??'/'
    const route=req.method+' '+pathname
    applySecurityHeaders(res)
    const reply=(value:unknown,status=200)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
      res.end(json(value))
    }
    let locked=false
    try {
      const origin=req.headers.origin
      if(!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host??'')||
         (origin&&!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin))) return reply({error:'Loopback only'},403)
      if(origin) res.setHeader('Access-Control-Allow-Origin',origin)
      if(req.method==='OPTIONS'){
        res.setHeader('Access-Control-Allow-Headers','Content-Type,Authorization')
        res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT')
        return res.writeHead(204).end()
      }
      if((!signingEnabled && pathname.startsWith('/api/')) || route==='POST /api/preview' ||
         route==='GET /api/verify-proofs' || route==='GET /api/judge-receipt' || route==='GET /api/mpp/wire'){
        const headers=new Headers()
        if(req.headers['content-type']) headers.set('Content-Type',req.headers['content-type'])
        if(req.headers.authorization) headers.set('Authorization','present')
        const init:RequestInit & {duplex?:'half'}={method:req.method,headers}
        if(route==='POST /api/preview'){
          init.body=Readable.toWeb(req) as ReadableStream<Uint8Array>
          init.duplex='half'
        }
        const buildCommit=resolveBuildCommit(process.env.ORBITCAP_BUILD_COMMIT??null)
        const out=await publicApi(new Request('http://127.0.0.1'+pathname+new URL(req.url??'/',base).search,init),d,{rpcUrl,buildCommit})
        res.writeHead(out.status,Object.fromEntries(out.headers))
        return res.end(await out.text())
      }
      if(route==='GET /api/health') {
        const buildCommit=resolveBuildCommit(process.env.ORBITCAP_BUILD_COMMIT??null)
        return reply(buildHealthPayload(d,{mode,signingEnabled,buildCommit}))
      }
      if(route==='GET /api/state') return reply({...await state(d),mode,signingEnabled,enforcePreview:true})
      if(route==='GET /api/events') return reply({events:await events(d),attempts:history,proofs:d.proofs})
      if(route==='GET /api/mpp/oracle-quote'&&oracle){
        const out=await oracle(req.headers.authorization)
        res.writeHead(out.status,{...Object.fromEntries(out.headers),'Cache-Control':'no-store'})
        return res.end(await out.text())
      }
      if(req.method==='GET'&&!pathname.startsWith('/api/')){
        if(serveStatic(pathname,res)) return
      }
      if(!['POST /api/charge','POST /api/freeze','POST /api/unfreeze','PUT /api/policy'].includes(route))
        return reply({error:'Unknown route'},404)
      if(req.headers['content-type']?.split(';')[0]!=='application/json') return reply({error:'JSON required'},415)
      let raw=''
      for await(const chunk of req){
        raw+=chunk
        if(raw.length>8192) return reply({error:'Body too large'},413)
      }
      const parsed:unknown=JSON.parse(raw||'{}')
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)) return reply({error:'Expected JSON object'},400)
      const body=parsed as Record<string,unknown>
      if(!signingEnabled||!adapter||!cfo){
        return reply({
          error:'Signing keys not configured (running in edge-rpc read + live preview mode). Provide scripts/.keys/testnet.json or deploy locally with `npm run deploy:local` for signed Testnet transactions.',
          mode:'edge-rpc',
          signingEnabled:false,
        },501)
      }
      if(busy) return reply({error:'Settlement already in progress'},409)
      locked=busy=true
      if(route==='POST /api/charge'){
        if(body.method!==undefined&&body.method!=='transfer') return reply({error:'Use /api/preview for non-transfer policy checks'},400)
        if(typeof body.scenario!=='string'||!['allowed','rogue','over'].includes(body.scenario)) return reply({error:'Invalid scenario'},400)
        const proof=await adapter.execute(base+'/api/mpp/oracle-quote',body.scenario as 'allowed'|'rogue'|'over')
        history.unshift(proof)
        if(history.length>64) history.pop()
        return reply(proof)
      }
      if(route==='PUT /api/policy'){
        const {allowed_merchants}=body
        const max_per_tx=stroops(body.max_per_tx),rolling_limit=stroops(body.rolling_limit)
        if(!Array.isArray(allowed_merchants)||allowed_merchants.length>32||
          allowed_merchants.some(x=>typeof x!=='string'||!/^[GCMW]/.test(x)||new Address(x).toString()!==x)||
          BigInt(max_per_tx)>BigInt(rolling_limit)) return reply({error:'Invalid allowance'},400)
        const current=await state(d)
        const config=encodeConfig({...current.config,allowed_merchants,max_per_tx,rolling_limit})
        return reply(await invoke(cfo,new Contract(d.policy).call('update_policy',...ruleArgs(d),config)))
      }
      return reply(await adapter.toggle(route==='POST /api/freeze'))
    } catch(e){
      const message=e instanceof Error?e.message:'Request failed'
      const code=errorCode(message)
      console.error(route,message.slice(0,320))
      return reply({error:code?errors[code]:'Request failed. Check input and Testnet availability.',code},
        route==='GET /api/mpp/oracle-quote'?401:400)
    } finally {
      if(locked) busy=false
    }
  })
  await new Promise<void>((resolve,reject)=>app.once('error',reject).listen(port,'127.0.0.1',resolve))
  const address=app.address()
  if(!address||typeof address==='string') throw Error('No listening address')
  base='http://127.0.0.1:'+address.port
  return {app,base,mode,signingEnabled}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const {base,mode,signingEnabled}=await start(Number(process.env.PORT??8787))
  console.log(`OrbitCap Testnet API (${mode}, signingEnabled=${signingEnabled})`,base)
}
