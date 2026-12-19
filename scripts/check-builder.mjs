// npm run web:build first. Uses a disposable Chrome profile and the keyless API.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { start } from '../apps/api/server.ts'
import d from '../deployments/testnet.json' with { type: 'json' }

const tmp = resolve(tmpdir())
const profile = mkdtempSync(join(tmp, 'orbitcap-'))
const { app, base } = await start(0, { keysPath: join(profile, 'no-keys') })
const browser = spawn(process.env.CHROME || 'chrome', [
  '--headless=new', '--disable-gpu', '--disable-extensions', '--disable-default-apps', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--disable-gpu-shader-disk-cache', '--disable-spell-checking', '--disable-component-update',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true })
const errors = []
let ws, root
try {
  const endpoint = await new Promise((resolve, reject) => {
    browser.on('error', reject)
    browser.stderr.on('data', b => {
      const url = String(b).match(/DevTools listening on (ws:\/\/\S+)/)
      if (url) resolve(new URL(url[1]))
    })
    setTimeout(() => reject(Error('Chrome startup timed out')), 30000).unref()
  })
  root = new WebSocket(endpoint)
  await once(root, 'open')
  const [page] = (await (await fetch('http://' + endpoint.host + '/json/list')).json()).filter(p => p.type === 'page')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let id = 0
  const pending = new Map()
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data)
    if (msg.id) { pending.get(msg.id)?.(msg); pending.delete(msg.id) }
    if (msg.method === 'Runtime.exceptionThrown' || msg.params?.type === 'error' ||
        msg.params?.entry?.level === 'error') errors.push(msg.params)
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    ws.send(JSON.stringify({ id: ++id, method, params }))
    pending.set(id, msg => msg.error ? reject(Error(msg.error.message)) : resolve(msg.result))
  })
  const js = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description)
    return r.result.value
  }
  await send('Runtime.enable')
  await send('Log.enable')
  // Capture the browser API argument without touching the user's system clipboard.
  for (const width of [1440, 390, 360]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: true })
    await send('Page.navigate', { url: base })
    await delay(500)
    for (let n = 0; n < 100 && !await js('!!document.querySelector("#tab-policy")'); n++) await delay(150)
    const overflow = () => js('document.documentElement.scrollWidth - innerWidth')
    assert.equal(await overflow(), 0, 'Arena overflow')
    assert.ok(await js('!!document.querySelector("[aria-label^=\\"Compare the same payment\\"]")'))
    await js('document.querySelector("#tab-policy").click()')
    await delay(150)
    const run = code => js('(() => {const box=document.querySelector(".merchant-builder");' +
      'const click=t=>[...box.querySelectorAll("button")].find(b=>b.textContent===t).click();' + code + '})()')
    await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.copiedText=text}}});true')
    await run('click("Add merchant")')
    await run('const input=box.querySelector(".mono-input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"' +
      d.agent + '");input.dispatchEvent(new Event("input",{bubbles:true}))')
    assert.match(await run('return box.querySelector("output").textContent'), /Local allow/)
    const outputs = () => run('return [...box.querySelectorAll("output")].map(o=>o.textContent).join("\\n")')
    const select = i => run('const s=box.querySelector("select");s.value=' + i + ';s.dispatchEvent(new Event("change",{bubbles:true}))')
    const setSpend = value => run('const el=[...box.querySelectorAll("input")].at(-1);' +
      'Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,' + JSON.stringify(value) +
      ');el.dispatchEvent(new Event("input",{bubbles:true}))')
    await run('click("Check live contract")')
    for (let n = 0; n < 100 && (await outputs()).includes('Checking'); n++) await delay(150)
    assert.match(await outputs(), /Local allow.*\nLive Soroban contract · #4102 MerchantNotAllowed.*\nFinal verdict · Blocked on-chain until added/)
    await setSpend('5')
    assert.match(await outputs(), /Daily cap exceeded.*\nLive Soroban contract · Not checked/)
    await select(0)
    assert.match(await outputs(), /Local allow/)
    await select(1)
    assert.match(await outputs(), /Daily cap exceeded/)
    await setSpend('0')
    await js('window.realFetch=window.fetch;window.fetch=async()=>Response.error();true')
    await run('click("Check live contract")')
    await delay(100)
    await js('window.fetch=window.realFetch;true')
    assert.match(await outputs(), /Live Soroban contract · Unverified\nFinal verdict · Unverified/)
    await run('box.querySelectorAll("[type=checkbox]")[1].click()')
    assert.match(await run('return box.querySelector("output").textContent'), /Action not allowed/)
    await run('click("Copy MCP JSON"); box.querySelector("summary").click()')
    await delay(150)
    const copied = JSON.parse(await js('window.copiedText'))
    assert.deepEqual(JSON.parse(copied.mcpServers.orbitcap.env.ORBITCAP_MERCHANTS)[1].actions, ['transfer'])
    await run('click("Copy Soroban CLI")')
    await delay(150)
    assert.match(await js('window.copiedText'), /--send=no.*update_policy/)
    const px = await overflow()
    console.log({ width, overflow: px, errors: errors.length })
    assert.equal(px, 0, 'Builder overflow')
  }
  assert.deepEqual(errors, [])
} catch (e) {
  console.error(e, errors)
  process.exitCode = 1
} finally {
  if (root?.readyState === WebSocket.OPEN) {
    root.send(JSON.stringify({ id: 9999, method: 'Browser.close' }))
    await Promise.race([once(root, 'close'), delay(5000)])
    root.close()
  }
  ws?.close()
  app.close()
  if (browser.pid && browser.exitCode === null) {
    await Promise.race([once(browser, 'exit'), delay(5000)])
    if (browser.exitCode === null) browser.kill()
  }
  if (dirname(profile) === tmp) {
    await rm(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 500 })
  }
}
