import { CopyIcon } from './Icons'
import { useState } from 'react'
import deployment from '../../../../deployments/testnet.json'
import { createMerchantConfig, simulateMerchant, type Merchant, type Action } from '../../../../packages/mcp-guard/policy.ts'
import { API_BASE, formatStroopsExact, parseXlmToStroops, truncateAddress } from '../api'

type Row = Merchant & { spentToday: string }
const draft = (address = ''): Row => ({ address, perTx: '0.50', daily: '5', actions: ['mpp', 'transfer'], spentToday: '0' })
const actions = { transfer: 'Direct transfer', mpp: 'MPP charge' }
function stroops(value: string) {
  const parsed = parseXlmToStroops(value)
  if (!parsed.ok) throw Error(parsed.error)
  return parsed.stroopsStr
}

type Caps = { max_per_tx: string, rolling_limit: string, period_ledgers: number }
function caps(c: Caps) {
  return formatStroopsExact(c.max_per_tx) + ' XLM per transfer · ' +
    formatStroopsExact(c.rolling_limit) + ' XLM across ' + c.period_ledgers + ' ledgers'
}

function CheckRow({ label, detail, allowed }: { label: string, detail: string, allowed?: boolean }) {
  return <output className="builder-result" data-allowed={allowed}>
    <span>{label}</span><span className="sr-only"> · </span>
    <span className="check-pill">{detail}</span>
  </output>
}

// Keyed by the entire draft and test input. A late response cannot update a new selection.
function ContractCheck({ merchant, action, amount, local, children, draftCaps }: {
  merchant: string, action: Action, amount: string, local?: boolean, draftCaps: string, children: React.ReactNode
}) {
  const [live, setLive] = useState<{ allowed: boolean, label: string, limits: string, code?: number }>()
  const [status, setStatus] = useState('Not checked')
  const busy = status === 'Checking…'
  async function check() {
    setLive(undefined)
    setStatus('Checking…')
    try {
      const signal = AbortSignal.timeout(12000)
      // MPP charges settle as transfers. Only the local guard distinguishes the two actions.
      const [preview, state] = await Promise.all([
        fetch(API_BASE + '/api/preview', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'transfer', merchant, amount: stroops(amount) }) }),
        fetch(API_BASE + '/api/state', { signal, cache: 'no-store' }),
      ])
      if (!preview.ok || !state.ok) throw Error()
      const [p, s] = await Promise.all([preview.json(), state.json()])
      const c = s.config
      const allowed = p.status === 'ALLOWED'
      if (s.policy !== deployment.policy || s.account !== deployment.account ||
          !/^\d+$/.test(c.max_per_tx) || !/^\d+$/.test(c.rolling_limit) ||
          !Number.isSafeInteger(c.period_ledgers) || c.period_ledgers < 1 ||
          p.mode !== 'preview' || p.method !== 'transfer' || p.entrypoint !== 'preview' ||
          !Number.isSafeInteger(p.ledger) || p.ledger < 1 ||
          (allowed ? !/^\d+$/.test(p.remaining) || p.code != null :
            p.status !== 'BLOCKED' || ![4101, 4102, 4103, 4104].includes(p.code) || !p.error)) throw Error()
      setLive({ allowed, code: p.code, limits: caps(c),
        label: (allowed ? 'Allowed' : '#' + p.code + ' ' + p.error) + ' · ledger ' + p.ledger })
      setStatus('')
    } catch { setStatus('Unverified') }
  }
  const verdict = !live ? (busy ? status : 'Unverified')
    : live.code === 4102 ? 'Blocked on-chain until added'
    : !live.allowed ? 'Blocked on-chain' : !local ? 'Blocked by local guard' : 'Both checks allow · preview only'
  return <>
    <div className="builder-line check-action">
      <button className="btn btn-primary" disabled={local === undefined || busy} onClick={check}>
        {busy ? 'Checking…' : 'Check live contract'}
      </button>
      <span className="builder-note">{actions[action]} · read-only transfer preview</span>
    </div>
    <div className="builder-checks">
      {children}
      <CheckRow label="Live Soroban contract" allowed={live?.allowed} detail={live?.label ?? status} />
      <CheckRow label="Final verdict" allowed={live && live.allowed && local} detail={verdict} />
    </div>
    <div className="cap-pair">
      <div><span>Draft Shared Caps</span>{draftCaps}</div>
      <div><span>Live Deployed Contract Caps</span>{live?.limits ?? status}</div>
    </div>
  </>
}

export function MerchantBuilder() {
  const [rows, setRows] = useState([draft(deployment.merchant)])
  const [index, select] = useState(0)
  const [amount, setAmount] = useState('0.10')
  const [action, setAction] = useState<Action>('mpp')
  const [copied, setCopied] = useState('')
  const row = rows[index]
  const spent = row.spentToday
  function update(patch: Partial<Row>) {
    setCopied('')
    setRows(rows.map((r, i) => i === index ? { ...r, ...patch } : r))
  }

  let error = ''
  let config, result
  try {
    config = createMerchantConfig(rows.map(r => ({ ...r, perTx: stroops(r.perTx), daily: stroops(r.daily) })))
    result = simulateMerchant(config.merchants, row.address, stroops(amount),
      /^0(?:\.0{1,7})?$/.test(spent) ? '0' : stroops(spent), action)
  } catch (e) { error = e instanceof Error ? e.message : 'Review settings.' }
  const cli = config?.cli ?? ''
  const json = JSON.stringify(config?.mcp, null, 2)
  async function copy(text: string, name: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(name + ' copied')
    } catch { setCopied('Open the export below to copy manually.') }
  }
  function field(label: string, value: string, set: (s: string) => void) {
    return <label className="form-field"><span className="field-label">{label}</span>
      <input className="text-input" inputMode="decimal" value={value} onChange={e => set(e.target.value)} />
    </label>
  }

  return <section className="sandbox-block merchant-builder" aria-label="Multi-Merchant Policy Builder">
    <div className="builder-line">
      <h2 className="pane-title">Multi-Merchant Policy Builder</h2>
      <span className="draft-count">Local draft · {rows.length}/32</span>
    </div>
    <div className="builder-columns">
      <div className="builder-stack">
        <div className="builder-line merchant-picker">
          <label className="form-field"><span className="field-label">Merchant</span>
            <select aria-label="Edit merchant" className="text-input" value={index}
              onChange={e => select(Number(e.target.value))}>
              {rows.map((r, i) => <option key={i} value={i}>{i + 1} · {truncateAddress(r.address, 6, 4) || 'New merchant'}</option>)}
            </select>
          </label>
          <button className="btn btn-outline" disabled={rows.length >= 32} onClick={() => {
            setRows([...rows, draft()]); select(rows.length); setCopied('')
          }}>Add merchant</button>
          <button className="btn btn-outline" disabled={rows.length === 1} onClick={() => {
            setRows(rows.filter((_, i) => i !== index)); select(0); setCopied('')
          }}>Remove</button>
        </div>
        <label className="form-field"><span className="field-label">Payout address</span>
          <input className="text-input mono-input" value={row.address} placeholder="G… or C…"
            onChange={e => update({ address: e.target.value.trim() })} />
        </label>
        <div className="field-grid-2">
          {field('Per payment · XLM', row.perTx, perTx => update({ perTx }))}
          {field('Daily cap · XLM', row.daily, daily => update({ daily }))}
        </div>
        <div className="form-field" role="group" aria-label="Allowed actions">
          <span className="field-label">Allowed actions</span>
          <div className="action-switches">
            {(['transfer', 'mpp'] as const).map(a => <label key={a}>
              <input type="checkbox" checked={row.actions.includes(a)} onChange={e =>
                update({ actions: e.target.checked ? [...row.actions, a] : row.actions.filter(x => x !== a) })} />
              <span className="toggle-track" aria-hidden="true" />{actions[a]}
            </label>)}
          </div>
        </div>
      </div>
      <div className="builder-stack">
        <div className="test-inputs">
          <label className="form-field"><span className="field-label">Test action</span>
            <select className="text-input" value={action} onChange={e => setAction(e.target.value as Action)}>
              {Object.entries(actions).map(([a, name]) => <option key={a} value={a}>{name}</option>)}
            </select>
          </label>
          {field('Payment · XLM', amount, setAmount)}
          {field('Spent today · XLM', spent, spentToday => update({ spentToday }))}
        </div>
        <ContractCheck key={JSON.stringify([rows, index, amount, action])}
          merchant={row.address} amount={amount} action={action} local={result?.allowed}
          draftCaps={config ? caps(config.config) : 'Check draft'}>
          <CheckRow label="Local MCP guard" allowed={result?.allowed} detail={error || (result?.allowed
            ? 'Local allow · ' + formatStroopsExact(result.remainingToday!) + ' XLM left today'
            : 'Local deny · ' + result?.reason)} />
        </ContractCheck>
      </div>
    </div>
    <div className="export-bar">
      <div className="builder-line">
        <button className="btn btn-charcoal" disabled={!config} onClick={() => copy(json, 'MCP JSON')}><CopyIcon />Copy MCP JSON</button>
        <button className="btn btn-outline" disabled={!config} onClick={() => copy(cli, 'Soroban CLI')}><CopyIcon />Copy Soroban CLI</button>
        <span role="status">{copied}</span>
      </div>
      <p className="builder-note">Enter spending since UTC midnight. Action filters apply locally.
        The CLI only simulates. Use an absolute server path if your MCP client starts outside the repo.</p>
    </div>
    {config && <details>
      <summary>Inspect exports</summary>
      <h3>Soroban CLI</h3><pre>{cli}</pre>
      <h3>MCP JSON</h3><pre>{json}</pre>
    </details>}
  </section>
}
