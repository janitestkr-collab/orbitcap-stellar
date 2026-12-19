import { useState } from 'react'
import deployment from '../../../../deployments/testnet.json'
import { createMerchantConfig, simulateMerchant, type Merchant, type Action } from '../../../../packages/mcp-guard/policy.ts'
import { formatStroopsExact, parseXlmToStroops, truncateAddress } from '../api'

const draft = (address = ''): Merchant => ({ address, perTx: '0.50', daily: '5', actions: ['mpp', 'transfer'] })
const actions = { transfer: 'Direct transfer', mpp: 'MPP charge' }
function stroops(value: string) {
  const parsed = parseXlmToStroops(value)
  if (!parsed.ok) throw Error(parsed.error)
  return parsed.stroopsStr
}

export function MerchantBuilder() {
  const [rows, setRows] = useState([draft(deployment.merchant)])
  const [index, select] = useState(0)
  const [amount, setAmount] = useState('0.10')
  const [spent, setSpent] = useState('0')
  const [action, setAction] = useState<Action>('mpp')
  const [copied, setCopied] = useState('')
  const row = rows[index]
  function update(patch: Partial<Merchant>) {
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
      <span className="mono-meta">Local draft · {rows.length}/32</span>
    </div>
    <div className="builder-line">
      <select aria-label="Edit merchant" className="text-input" value={index}
        onChange={e => { select(Number(e.target.value)); setSpent('0') }}>
        {rows.map((r, i) => <option key={i} value={i}>{i + 1} · {truncateAddress(r.address, 6, 4) || 'New merchant'}</option>)}
      </select>
      <button className="btn btn-outline" disabled={rows.length >= 32} onClick={() => {
        setRows([...rows, draft()]); select(rows.length); setSpent('0'); setCopied('')
      }}>Add merchant</button>
      <button className="btn btn-outline" disabled={rows.length === 1} onClick={() => {
        setRows(rows.filter((_, i) => i !== index)); select(0); setSpent('0'); setCopied('')
      }}>Remove</button>
    </div>
    <div className="field-grid-2">
      <div className="builder-stack">
        <label className="form-field"><span className="field-label">Payout address</span>
          <input className="text-input mono-input" value={row.address} placeholder="G… or C…"
            onChange={e => update({ address: e.target.value.trim() })} />
        </label>
        <div className="field-grid-2">
          {field('Per payment · XLM', row.perTx, perTx => update({ perTx }))}
          {field('Daily cap · XLM', row.daily, daily => update({ daily }))}
        </div>
        <div className="builder-line" role="group" aria-label="Allowed actions">
          {(['transfer', 'mpp'] as const).map(a => <label key={a}>
            <input type="checkbox" checked={row.actions.includes(a)} onChange={e =>
              update({ actions: e.target.checked ? [...row.actions, a] : row.actions.filter(x => x !== a) })} /> {actions[a]}
          </label>)}
        </div>
      </div>
      <div className="builder-stack">
        <label className="form-field"><span className="field-label">Test action</span>
          <select className="text-input" value={action} onChange={e => setAction(e.target.value as Action)}>
            {Object.entries(actions).map(([a, name]) => <option key={a} value={a}>{name}</option>)}
          </select>
        </label>
        <div className="field-grid-2">
          {field('Payment · XLM', amount, setAmount)}
          {field('Spent today · XLM', spent, setSpent)}
        </div>
        <output className="builder-result" data-allowed={result?.allowed}>{error || (result?.allowed
          ? 'Local allow · ' + formatStroopsExact(result.remainingToday!) + ' XLM left today'
          : 'Local deny · ' + result?.reason)}</output>
      </div>
    </div>
    <p className="builder-note">The guard checks each merchant against confirmed spending since UTC midnight.
      Soroban shares {config ? formatStroopsExact(config.config.max_per_tx) : '—'} XLM per transfer
      and {config ? formatStroopsExact(config.config.rolling_limit) : '—'} XLM across 120 ledgers.
      The CLI only simulates. Use an absolute server path if your MCP client starts outside the repo.</p>
    <div className="builder-line">
      <button className="btn btn-charcoal" disabled={!config} onClick={() => copy(json, 'MCP JSON')}>Copy MCP JSON</button>
      <button className="btn btn-outline" disabled={!config} onClick={() => copy(cli, 'Soroban CLI')}>Copy Soroban CLI</button>
      <span role="status">{copied}</span>
    </div>
    {config && <details><summary>Inspect exports</summary><pre>{cli}</pre><pre>{json}</pre></details>}
  </section>
}
