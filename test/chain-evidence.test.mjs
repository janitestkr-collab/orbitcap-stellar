import assert from 'node:assert/strict'
import test from 'node:test'
import {Address, Networks, Transaction, nativeToScVal, scValToNative, xdr} from '@stellar/stellar-sdk/base'
import {Challenge, Receipt} from 'mppx'
import {charge} from '@stellar/mpp/charge'
import {start} from '../apps/api/server.ts'
import edge from '../apps/edge-worker/worker.mjs'
import deployment from '../deployments/testnet.json' with {type:'json'}
import {address, TESTNET_RPC} from '../packages/testnet-rpc/client.ts'
import {getOrbitCapState, resetSandboxOverlay, runCustomProbe, runRuleProbe} from '../apps/web/src/api.ts'
import {inspectPayment, verifyChain} from '../apps/web/src/evidence.ts'

const ledger = 6_300_000
const fetchNative = globalThis.fetch
const preview = (method, extra = {}) => ({
  method:'POST', headers:{'Content-Type':'application/json'},
  body:JSON.stringify({merchant:deployment.merchant, amount:'1000000', method, ...extra}),
})

// Exercise the actual Node HTTP server and Worker Fetch handler against exactly
// the same deterministic RPC responses. No signing keys or live network needed.
async function both(stub, exercise) {
  const {app, base} = await start(0, {keysPath:'.local/missing-for-proof-tests'})
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    assert.equal(url, TESTNET_RPC)
    const {method, params} = JSON.parse(options.body)
    calls.push({method, params})
    const result = await stub(method, params)
    return Response.json({id:1, jsonrpc:'2.0', result})
  }
  try {
    for (const request of [
      (path, init) => fetchNative(base + path, init),
      (path, init) => edge.fetch(new Request('https://console.example' + path, init), {}),
    ]) {
      calls.length = 0
      await exercise(request, calls)
    }
  } finally {
    globalThis.fetch = original
    app.closeAllConnections()
    await new Promise(resolve => app.close(resolve))
  }
}

function simulatedCall(params) {
  const tx = new Transaction(params.transaction, Networks.TESTNET)
  assert.equal(tx.signatures.length, 0)
  assert.equal(tx.operations.length, 1)
  assert.equal(params.authMode, 'record')
  const call = tx.operations[0].func.value
  assert.equal(Address.fromScAddress(call.contractAddress).toString(), deployment.policy)
  return {fn:call.functionName.toString(), args:call.args.map(v => scValToNative(v))}
}

test('Node and Edge simulate the actual enforce ABI for three non-transfer contexts', async () => {
  await both(async () => ({latestLedger:ledger, error:'HostError: Error(Contract, #4105)'}), async (request, calls) => {
    for (const [method, argCount] of [['approve',4], ['transfer_from',4], ['burn',2]]) {
      const res = await request('/api/preview', preview(method))
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), {
        mode:'preview', method, entrypoint:'enforce', ledger,
        status:'BLOCKED', code:4105, error:'OnlyTransferAllowed',
      })
      const last = calls.at(-1)
      assert.equal(last.method, 'simulateTransaction')
      const {fn, args} = simulatedCall(last.params)
      assert.equal(fn, 'enforce')
      const [[context, call], signers, rule, account] = args
      assert.equal(context, 'Contract')
      assert.equal(call.fn_name, method)
      assert.equal(call.contract, deployment.token)
      assert.equal(call.args.length, argCount)
      assert.ok(call.args.includes(1000000n))
      assert.deepEqual(signers, [deployment.agent])
      assert.equal(account, deployment.account)
      assert.equal(rule.id, deployment.ruleId)
    }
    assert.equal(calls.length, 3)
  })
})

test('Unknown methods and malformed payloads do not reach RPC on either backend', async () => {
  await both(() => null, async (request, calls) => {
    for (const value of [null, false, 0, {}, 'other', '']) {
      const response = await request('/api/preview', preview(value))
      assert.equal(response.status, 400)
    }
    for (const [body, expected] of [['{',400],['x'.repeat(8193),413]]) {
      const res = await request('/api/preview',{...preview('approve'),body})
      assert.equal(res.status, expected)
    }
    assert.equal(calls.length, 0)
  })
})

test('An RPC outage or unexpected method verdict cannot manufacture #4105', async () => {
  let simulation
  await both(() => simulation, async request => {
    for (const result of [null, {latestLedger:ledger, error:'transport error'},
      {latestLedger:ledger, error:'HostError: Error(Contract, #4102)'},
      {latestLedger:ledger, results:[{xdr:xdr.ScVal.scvVoid().toXDR('base64')}]}]) {
      simulation = result
      const res = await request('/api/preview',preview('approve'))
      assert.equal(res.status, 502)
      assert.equal((await res.json()).code, undefined)
    }
  })
})

test('Transfers retain preview() by default and pass through all four transfer refusal codes', async () => {
  let code
  await both(() => ({latestLedger:ledger, error:`HostError: Error(Contract, #${code})`}), async (request,calls) => {
    for (code of [4101, 4102, 4103, 4104]) {
      const res = await request('/api/preview',preview(undefined))
      const verdict = await res.json()
      assert.equal(verdict.code, code)
      assert.equal(verdict.entrypoint, 'preview')
      assert.deepEqual(simulatedCall(calls.at(-1).params), {
        fn:'preview', args:[deployment.account, 0, deployment.merchant, 1000000n],
      })
    }
  })
})

const toBase64 = value => value.toXDR('base64')
const map = fields => xdr.ScVal.scvMap(Object.entries(fields).map(([key,val]) =>
  new xdr.ScMapEntry({key:nativeToScVal(key,{type:'symbol'}),val})))
const i128 = n => nativeToScVal(BigInt(n),{type:'i128'})
const fixtureState = (stored, frozen = false) => map({
  buckets: xdr.ScVal.scvMap((stored ? [[ledger-120,9],[ledger-119,7]] : [[ledger-119,7]])
    .map(([at,amount]) => new xdr.ScMapEntry({key:xdr.ScVal.scvU32(at),val:i128(amount)}))),
  config: map({
    allowed_merchants:xdr.ScVal.scvVec([address(deployment.merchant)]), cfo:address(deployment.cfo),
    max_per_tx:i128(5000000), period_ledgers:xdr.ScVal.scvU32(120),
    rolling_limit:i128(50000000), token:address(deployment.token),
  }),
  frozen:xdr.ScVal.scvBool(frozen), spent:i128(stored ? 16 : 7),
})

function ledgerFixture(keys) {
  return {
    latestLedger:ledger,
    entries: keys.map(key => {
      const k = xdr.LedgerKey.fromXDR(key,'base64')
      let value
      if (k.type === 'contractCode') {
        // Correct outer hash, different bytes. The digest must catch this.
        value = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({
          ext:xdr.ContractCodeEntryExt.v0(), hash:k.contractCode.hash, code:new Uint8Array([1,2,3]),
        }))
      } else {
        const {contract, durability, key:scKey} = k.contractData
        const id = Address.fromScAddress(contract).toString()
        const executable = id === deployment.token
          ? xdr.ContractExecutable.contractExecutableStellarAsset()
          : xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(
              id === deployment.account ? deployment.accountHash : deployment.policyHash,'hex'))
        const val = scKey.type === 'scvLedgerKeyContractInstance'
          ? xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({executable,storage:null}))
          : fixtureState(true)
        value = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
          ext:xdr.ExtensionPoint.v0(), contract, key:scKey, durability, val,
        }))
      }
      return {key,xdr:toBase64(value),liveUntilLedgerSeq:ledger+60,lastModifiedLedgerSeq:ledger-1}
    }).reverse(),
  }
}

const missingTx = hash => ({status:'NOT_FOUND',latestLedger:ledger,oldestLedger:ledger-10,txHash:hash})

test('Proof bundle checks bytecode itself, native SAC, exact bucket expiry and all six RPC lookups', async () => {
  await both((method, params) => {
    if (method === 'getLedgerEntries') return ledgerFixture(params.keys)
    if (method === 'simulateTransaction') return {latestLedger:ledger, results:[{xdr:toBase64(fixtureState(false))}]}
    return missingTx(params.hash)
  }, async (request, calls) => {
    const res = await request('/api/verify-proofs')
    assert.equal(res.status,200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const bundle = await res.json()
    assert.equal(bundle.verified,false)
    assert.equal(bundle.contracts.length,4)
    assert.equal(bundle.contracts.find(c => c.key === 'token').verified,true)
    assert.equal(bundle.contracts.find(c => c.key === 'token').hash,null)
    assert.match(bundle.contracts.find(c => c.key === 'account').reason,/bytecode digest/)
    assert.match(bundle.contracts.find(c => c.key === 'verifier').reason,/Instance hash/)
    assert.equal(bundle.policy.verified,true)
    assert.equal(bundle.policy.state.storedSpent,'16')
    assert.equal(bundle.policy.state.spent,'7')
    assert.equal(bundle.policy.state.remaining,'49999993')
    assert.equal(bundle.transactions.length,6)
    assert.ok(bundle.transactions.every(t => !t.verified && t.reason.includes('Outside RPC history')))
    assert.deepEqual(calls.filter(c=>c.method==='getTransaction').map(c=>c.params.hash).sort(),
      Object.values(deployment.proofs).map(p=>p.hash).sort())
    assert.equal(calls.find(c=>c.method==='getLedgerEntries').params.keys.length,8)
    assert.equal(simulatedCall(calls.find(c=>c.method==='simulateTransaction').params).fn,'state')
  })
})

test('Proof checks fail closed on RPC failure, policy drift or status alone without envelope evidence', async () => {
  await both((method, params) => {
    if (method === 'getLedgerEntries') return ledgerFixture(params.keys)
    if (method === 'simulateTransaction') return {latestLedger:ledger, results:[{xdr:toBase64(fixtureState(false,true))}]}
    const recorded = Object.values(deployment.proofs).find(p => p.hash === params.hash)
    if (recorded.hash === deployment.proofs.over.hash) throw new Error('RPC offline')
    return {txHash:params.hash, latestLedger:ledger, ledger:recorded.ledger, status:recorded.code?'FAILED':'SUCCESS'}
  }, async request => {
    const bundle = await (await request('/api/verify-proofs')).json()
    assert.equal(bundle.verified,false)
    assert.equal(bundle.policy.verified,false)
    assert.ok(bundle.transactions.every(t => !t.verified))
    assert.equal(bundle.transactions.find(t => t.key === 'over').status,'UNAVAILABLE')
    assert.equal(bundle.transactions.filter(t => t.reason.includes('evidence')).length,5)
  })
})

test('Inspector reads a real 402 with fresh terms and a separate historical signedHash receipt', async () => {
  await both((method, params) => missingTx(params.hash), async (request, calls) => {
    const path = '/api/mpp/oracle-quote'
    const quote = await request(path)
    assert.equal(quote.status,402)
    assert.equal(quote.headers.get('cache-control'),'no-store')
    const challenge = Challenge.fromResponse(quote,{methods:[charge]})
    assert.equal(challenge.request.recipient,deployment.merchant)
    assert.equal(challenge.request.currency,deployment.token)
    assert.equal(challenge.request.amount,'1000000')
    assert.deepEqual(challenge.request.methodDetails.credentialTypes,['signedHash'])
    assert.notEqual(Challenge.fromResponse(await request(path)).id,challenge.id)
    const wire = await (await request('/api/mpp/wire')).json()
    assert.equal(wire.source,'recorded-payment')
    assert.equal(wire.credentialType,'signedHash')
    assert.equal(wire.verified,false)
    assert.equal(wire.invocation,null)
    assert.equal(Receipt.deserialize(wire.receiptHeader).reference,deployment.proofs.allowed.hash)
    assert.equal(calls.length,1)
    assert.equal(calls[0].method,'getTransaction')
    assert.doesNotMatch(JSON.stringify(wire),/sourceSignature|secretKey|envelopeXdr/)
  })
})

test('Front end uses enforce only when advertised and never invents a live method refusal', async t => {
  resetSandboxOverlay()
  let simulate = true
  const calls = []
  t.mock.method(globalThis,'fetch',async (path, init) => {
    if (path === '/api/state') return Response.json({...deployment,mode:'edge-rpc',enforcePreview:true,ledger,
      config:{allowed_merchants:[deployment.merchant]},
      spent:'0', remaining:'50000000', balance:'100000000'})
    if (path === '/api/events') return Response.json({events:[]})
    calls.push(path)
    const {method} = JSON.parse(init.body)
    return Response.json(simulate
      ? {method,entrypoint:'enforce',status:'BLOCKED',error:'OnlyTransferAllowed',code:4105,ledger:ledger+1}
      : {status:'ALLOWED',remaining:'49000000',ledger:ledger+1})
  })
  const state = await getOrbitCapState()
  for (const method of ['approve','transfer_from','burn']) {
    const result = await runRuleProbe(state, method)
    assert.equal(result.event.method,method)
    assert.equal(result.event.provenance,'live_rpc_preview')
    assert.equal(result.event.errorCode,'#4105')
    assert.equal(result.event.ledger,ledger+1)
    assert.equal(result.event.txHash,null)
    assert.equal(result.state.network.ledgerSequence,ledger)
    assert.equal(result.state.vaultBalanceStroops,state.vaultBalanceStroops)
  }
  for (const [preset, code] of [['frozen','#4101'],['rolling','#4104']]) {
    const result = await runRuleProbe(state,preset)
    assert.equal(result.event.errorCode,code)
    assert.equal(result.event.provenance,'local_policy_check')
    assert.equal(result.state.frozen,state.frozen)
    assert.equal(result.state.remainingStroops,state.remainingStroops)
  }
  simulate = false
  const invalid = await runCustomProbe(state,{method:'approve',destination:deployment.merchant,amountXlm:0.1,merchantLabel:'Test'},true)
  assert.equal(invalid.event.verdict,'unavailable')
  assert.deepEqual(calls,Array(4).fill('/api/preview'))
})

test('The inspector keeps an expired authorization unverified and detects a mismatched receipt', async t => {
  let alterReceipt = false
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    if (path === TESTNET_RPC) {
      const {params} = JSON.parse(init.body)
      return Response.json({result:missingTx(params.hash)})
    }
    const response = await edge.fetch(new Request('https://console.example' + path), {})
    if (!alterReceipt || path !== '/api/mpp/wire') return response
    const wire = await response.json()
    wire.receipt.reference = deployment.proofs.rogue.hash
    return Response.json(wire)
  })
  const {signal} = new AbortController()
  const trace = await inspectPayment(signal)
  assert.equal(trace.amount,'1000000')
  assert.equal(trace.recipient,deployment.merchant)
  assert.equal(trace.payment.verified,false)
  assert.equal(trace.payment.invocation,null)
  assert.match(trace.payment.reason,/Outside RPC history/)
  alterReceipt = true
  await assert.rejects(inspectPayment(signal), /Inconsistent MPP payment evidence/)
})

test('The browser permits an incomplete export but rejects a success label without bytecode evidence', async t => {
  let claimSuccess = false
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    if (path === TESTNET_RPC) {
      const {method,params} = JSON.parse(init.body)
      const result = method === 'getLedgerEntries' ? ledgerFixture(params.keys)
        : method === 'simulateTransaction' ? {latestLedger:ledger,results:[{xdr:toBase64(fixtureState(false))}]}
        : missingTx(params.hash)
      return Response.json({result})
    }
    const response = await edge.fetch(new Request('https://console.example'+path),{})
    const proof = await response.json()
    if (claimSuccess) Object.assign(proof.contracts.find(c => c.key === 'account'), {verified:true,reason:null})
    return Response.json(proof)
  })
  const {signal} = new AbortController()
  const proof = await verifyChain(signal)
  assert.equal(proof.verified,false)
  assert.equal(proof.policy.verified,true)
  assert.equal(proof.transactions.length,6)
  claimSuccess = true
  await assert.rejects(verifyChain(signal), /Incomplete Testnet evidence/)
})

test('A partial green payload or a missing HTTP challenge is not verifiable in the browser', async t => {
  t.mock.method(globalThis,'fetch', async () => Response.json({
    schema:'orbitcap.proofs/v1',network:'testnet',verified:true,contracts:[],transactions:[],policy:{verified:true},
  }))
  const {signal} = new AbortController()
  await assert.rejects(verifyChain(signal), /Incomplete Testnet evidence/)
  await assert.rejects(inspectPayment(signal), /Missing Stellar charge challenge/)
})
