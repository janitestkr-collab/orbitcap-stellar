import { useState } from 'react';
import type { AuditEvent, OrbitCapState, PolicyConfig } from '../types';
import {
  DEFAULT_CHARGE_XLM,
  DEFAULT_POLICY,
  formatXlm,
  stellarContractUrl,
  stellarTxUrl,
  truncateAddress,
} from '../api';
import {
  ArrowRightIcon,
  CheckCircleIcon,
  CopyIcon,
  ExternalLinkIcon,
  LockIcon,
  ShieldBlockIcon,
  UnlockIcon,
} from './Icons';

interface FirewallArenaProps {
  state: OrbitCapState;
  busyAction: string | null;
  pulseSeq: { allowed: number; attack: number; freeze: number };
  baselineMode: boolean;
  onToggleBaseline: (next: boolean) => void;
  onRunAllowed: () => void;
  onRunAttack: () => void;
  onFreeze: () => void;
  onUnfreeze: () => void;
  onApplyPolicy: (nextPolicy: PolicyConfig) => Promise<void>;
  onUndoPolicy: () => void;
  canUndoPolicy: boolean;
  onOpenPolicyTab: () => void;
}

function renderTxProof(event: AuditEvent | null) {
  if (!event) return <span className="mono-meta">Waiting for tx</span>;
  const url = stellarTxUrl(event.txHash);
  if (url && event.txHash) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="tx-proof-link"
        title={event.txHash}
      >
        <span className="mono-meta">tx {truncateAddress(event.txHash, 6, 4)}</span>
        <ExternalLinkIcon />
      </a>
    );
  }
  return <span className="mono-meta">{event.executionNote || 'RPC preview simulated'}</span>;
}

export function FirewallArena({
  state,
  busyAction,
  pulseSeq,
  baselineMode,
  onToggleBaseline,
  onRunAllowed,
  onRunAttack,
  onFreeze,
  onUnfreeze,
  onApplyPolicy,
  onUndoPolicy,
  canUndoPolicy,
  onOpenPolicyTab,
}: FirewallArenaProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [maxPerTxInput, setMaxPerTxInput] = useState(state.policy.maxPerTxXlm.toFixed(2));
  const [rollingCapInput, setRollingCapInput] = useState(state.policy.rollingCapXlm.toFixed(2));
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const showPolicyDrawer = state.frozen || drawerOpen;

  const allowedEvent = state.lastAllowedEvent;
  const attackEvent = state.lastAttackEvent;
  const primaryMerchant = state.policy.allowedMerchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];

  const syncInputsFromPolicy = (policy: PolicyConfig) => {
    setMaxPerTxInput(policy.maxPerTxXlm.toFixed(2));
    setRollingCapInput(policy.rollingCapXlm.toFixed(2));
    setDrawerError(null);
  };

  const handleOpenDrawer = () => {
    syncInputsFromPolicy(state.policy);
    setDrawerOpen(true);
  };

  const handleAutoFix = () => {
    const safePerTx = Math.min(Math.max(0.1, Number(maxPerTxInput) || 0.5), 2.5);
    const safeRolling = Math.max(safePerTx * 4, Number(rollingCapInput) || 5, 5);
    setMaxPerTxInput(safePerTx.toFixed(2));
    setRollingCapInput(safeRolling.toFixed(2));
    setDrawerError(null);
  };

  const handleReset = () => {
    syncInputsFromPolicy(DEFAULT_POLICY);
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(state.policy, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'orbitcap-policy.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDrawerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPerTx = Number(maxPerTxInput);
    const parsedRolling = Number(rollingCapInput);
    if (!Number.isFinite(parsedPerTx) || parsedPerTx <= 0) {
      setDrawerError('Max per-tx must be greater than 0 XLM.');
      return;
    }
    if (!Number.isFinite(parsedRolling) || parsedRolling < parsedPerTx) {
      setDrawerError('Rolling window cap must be at least Max per-tx.');
      return;
    }
    setDrawerError(null);
    await onApplyPolicy({
      ...state.policy,
      maxPerTxXlm: Number(parsedPerTx.toFixed(7)),
      rollingCapXlm: Number(parsedRolling.toFixed(7)),
    });
  };

  const handleCopyQuickstart = async () => {
    try {
      await navigator.clipboard.writeText('npm run demo:judge');
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      setCopiedCmd(false);
    }
  };

  const smartAccountUrl = stellarContractUrl(state.network.smartAccountId);
  const policyContractUrl = stellarContractUrl(state.network.policyContractId);
  const freezeTxUrl = stellarTxUrl(state.freezeTxHash);
  const attackTxUrl = stellarTxUrl(attackEvent?.txHash);

  return (
    <section className="arena-workspace" aria-label="Agent Firewall Arena">
      <div className="arena-main-column">
        <div
          className={`arena-stage ${state.frozen ? 'is-frozen' : ''} ${
            baselineMode && !state.frozen ? 'is-baseline' : ''
          }`}
        >
          <div className="arena-stage-header">
            <div className="stage-label-group">
              <span className="stage-channel-label">Autonomous AI agent stream</span>
            </div>
            <div className="stage-gate-title">
              Soroban <code className="inline-code">__check_auth</code> policy gate
            </div>
            <div className="baseline-switch" role="group" aria-label="Enforcement comparison">
              <button
                type="button"
                className={`switch-btn ${!baselineMode ? 'is-active' : ''}`}
                onClick={() => onToggleBaseline(false)}
                aria-pressed={!baselineMode}
              >
                OrbitCap guard
              </button>
              <button
                type="button"
                className={`switch-btn ${baselineMode ? 'is-active' : ''}`}
                onClick={() => onToggleBaseline(true)}
                aria-pressed={baselineMode}
                disabled={state.frozen}
              >
                Unbounded baseline
              </button>
            </div>
          </div>

          <div className="arena-diagram" aria-label="On-chain payment enforcement diagram">
            <div className="arena-row arena-row-top">
              <article className="stream-item stream-item-allowed">
                <div className="stream-item-meta">
                  <span className="stream-tag">
                    {allowedEvent?.endpoint || primaryMerchant.endpoint || 'GET /api/mpp/oracle-quote'}
                  </span>
                  {state.frozen && (
                    <span className="inline-pill inline-pill-crimson">Deflected</span>
                  )}
                </div>
                <div className="stream-item-amount">
                  <span className="tabular-val">
                    {formatXlm(allowedEvent?.amountXlm ?? DEFAULT_CHARGE_XLM)}
                  </span>
                  <ArrowRightIcon />
                  <span>{allowedEvent?.merchantLabel || primaryMerchant.label}</span>
                </div>
                <div className="stream-item-foot">
                  <span className="mono-meta" title={allowedEvent?.destination || primaryMerchant.address}>
                    {truncateAddress(allowedEvent?.destination || primaryMerchant.address, 5, 4)}
                  </span>
                  <button
                    type="button"
                    className="inline-trigger"
                    onClick={onRunAllowed}
                    disabled={busyAction !== null}
                  >
                    {busyAction === 'allowed' ? 'Sending…' : 'Send call'}
                  </button>
                </div>
              </article>

              <div className="gate-cell gate-cell-top" aria-hidden="true">
                <div className="gate-pillar-slice gate-slice-top">
                  <span className="gate-cap" />
                  <span
                    className={`gate-aperture-slot ${
                      state.frozen
                        ? 'is-slammed'
                        : baselineMode
                          ? 'is-bypassed'
                          : 'is-open'
                    }`}
                  />
                  <span className="gate-mid-join" />
                </div>
                <div className="corridor-track">
                  <div
                    key={`allowed-beam-${pulseSeq.allowed}-${state.frozen}-${baselineMode}`}
                    className={`beam-line ${
                      state.frozen ? 'beam-deflect' : 'beam-pass'
                    }`}
                  >
                    <span className="beam-pulse" />
                  </div>
                  {!state.frozen && <span className="beam-arrowhead beam-arrowhead-ink" />}
                  {state.frozen && <div className="deflect-ray deflect-ray-top" />}
                </div>
              </div>

              <div className="verdict-cell">
                {!state.frozen && (
                  <div
                    className={`verdict-box ${
                      allowedEvent?.verdict === 'blocked'
                        ? 'verdict-box-crimson'
                        : 'verdict-box-green'
                    }`}
                    role="status"
                    aria-live="polite"
                  >
                    <div className="verdict-head">
                      {allowedEvent?.verdict === 'blocked' ? (
                        <ShieldBlockIcon />
                      ) : (
                        <CheckCircleIcon />
                      )}
                      <span>
                        {allowedEvent?.verdict === 'blocked'
                          ? `Blocked ${allowedEvent.errorCode ?? '#4104'}`
                          : allowedEvent?.txHash
                            ? 'Settled'
                            : 'Allowed (RPC)'}
                      </span>
                      {allowedEvent && (
                        <>
                          <span className="meta-divider" aria-hidden="true" />
                          <span className="tabular-val">
                            {(allowedEvent.latencyMs / 1000).toFixed(1)}s
                          </span>
                        </>
                      )}
                    </div>
                    <div className="verdict-sub">
                      {allowedEvent?.verdict === 'blocked' ? (
                        <span className="mono-meta">
                          {allowedEvent.errorName} (0.00 XLM moved)
                        </span>
                      ) : (
                        renderTxProof(allowedEvent)
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="arena-row arena-row-bottom">
              <article className="stream-item stream-item-attack">
                <div className="stream-item-meta">
                  <span className="stream-tag">
                    {attackEvent?.endpoint || 'Prompt-Injection Attack'}
                  </span>
                  {state.frozen && (
                    <span className="inline-pill inline-pill-crimson">Blocked</span>
                  )}
                </div>
                <div className="stream-item-title">
                  {attackEvent?.title || 'Rogue Exfil Attempt'}
                </div>
                <div className="stream-item-amount stream-item-amount-muted">
                  <span className="tabular-val">
                    {formatXlm(attackEvent?.amountXlm ?? DEFAULT_CHARGE_XLM)}
                  </span>
                  <ArrowRightIcon />
                  <span className="mono-meta" title={attackEvent?.destination || state.rogueAddress}>
                    Unlisted {truncateAddress(attackEvent?.destination || state.rogueAddress, 4, 4)}
                  </span>
                </div>
                <div className="stream-item-foot">
                  <span className="mono-meta">Unlisted destination</span>
                  <button
                    type="button"
                    className="inline-trigger"
                    onClick={onRunAttack}
                    disabled={busyAction !== null}
                  >
                    {busyAction === 'attack' ? 'Running…' : 'Replay attack'}
                  </button>
                </div>
              </article>

              <div className="gate-cell gate-cell-bottom" aria-hidden="true">
                <div className="gate-pillar-slice gate-slice-bottom">
                  <span className="gate-mid-join" />
                  <span
                    className={`gate-barrier-block ${
                      baselineMode && !state.frozen ? 'is-bypassed' : 'is-armed'
                    }`}
                  />
                  <span className="gate-foot-cap" />
                </div>
                <div className="corridor-track">
                  <div
                    key={`attack-beam-${pulseSeq.attack}-${state.frozen}-${baselineMode}`}
                    className={`beam-line ${
                      baselineMode && !state.frozen ? 'beam-breach' : 'beam-block'
                    }`}
                  >
                    <span className="beam-pulse beam-pulse-crimson" />
                  </div>
                  {baselineMode && !state.frozen ? (
                    <span className="beam-arrowhead beam-arrowhead-crimson" />
                  ) : (
                    <div className="deflect-ray deflect-ray-bottom" />
                  )}
                </div>
              </div>

              <div className="verdict-cell">
                {!state.frozen &&
                  (baselineMode ? (
                    <div className="verdict-box verdict-box-breach" role="status" aria-live="polite">
                      <div className="verdict-head">
                        <ShieldBlockIcon />
                        <span>Unbounded drain succeeded</span>
                      </div>
                      <div className="verdict-sub">
                        <span className="tabular-val">
                          {formatXlm(state.vaultBalanceXlm)} exposed without Soroban guard
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="verdict-box verdict-box-crimson" role="status" aria-live="polite">
                      <div className="verdict-head">
                        <ShieldBlockIcon />
                        <span>Blocked on-chain</span>
                        <span className="meta-divider" aria-hidden="true" />
                        <span className="mono-meta">{attackEvent?.errorCode || '#4102'}</span>
                      </div>
                      <div className="verdict-sub verdict-sub-stack">
                        <span className="mono-meta">
                          {attackEvent?.errorName || 'MerchantNotAllowed'} (0.00 XLM moved)
                        </span>
                        {attackTxUrl && attackEvent?.txHash ? (
                          <a
                            href={attackTxUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="tx-proof-link"
                            title={attackEvent.txHash}
                          >
                            <span className="mono-meta">
                              tx {truncateAddress(attackEvent.txHash, 6, 4)}
                            </span>
                            <ExternalLinkIcon />
                          </a>
                        ) : (
                          <span className="mono-meta">
                            {attackEvent?.executionNote || 'Live RPC simulation'}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
              </div>
            </div>

            {state.frozen && (
              <div className="frozen-center-overlay">
                <div className="frozen-gate-callout" role="status" aria-live="polite">
                  <div className="frozen-callout-head">
                    <LockIcon />
                    <span>Agent frozen on-chain</span>
                  </div>
                  <div className="frozen-callout-meta">
                    <span className="mono-meta">#4101 AgentFrozen</span>
                    {freezeTxUrl && state.freezeTxHash ? (
                      <a
                        href={freezeTxUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="tx-proof-link"
                      >
                        <span className="mono-meta">
                          Kill tx {truncateAddress(state.freezeTxHash, 5, 4)}
                        </span>
                        <ExternalLinkIcon />
                      </a>
                    ) : (
                      <span className="mono-meta">Kill switch active</span>
                    )}
                  </div>
                </div>

                <div className="vault-protected-box" role="status">
                  <div className="vault-protected-eyebrow">Protected corporate vault</div>
                  <div className="vault-protected-title">Vault balance protected</div>
                  <div className="vault-protected-metrics">
                    <span className="vault-protected-balance tabular-val">
                      {formatXlm(state.vaultBalanceXlm)}
                    </span>
                    <span className="tabular-val">
                      {formatXlm(state.outflowSinceFreezeXlm)} outflow since freeze
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {state.frozen && (
            <div className="arena-unfreeze-bar">
              <button
                type="button"
                className="btn btn-charcoal"
                onClick={onUnfreeze}
                disabled={busyAction !== null}
              >
                <UnlockIcon />
                <span>{busyAction === 'unfreeze' ? 'Restoring…' : 'Unfreeze Agent'}</span>
              </button>
            </div>
          )}

          {state.runtimeNotice && (
            <div className="runtime-notice-bar" role="status">
              <span className="mono-meta">{state.runtimeNotice}</span>
            </div>
          )}

          <details className="scope-disclosure">
            <summary className="scope-summary">
              <span>On-chain Soroban verification and scope</span>
              <span className="scope-summary-meta">
                {state.proofs.length} verified Testnet txs ·{' '}
                {state.mode === 'signed'
                  ? 'Signed Testnet API'
                  : state.mode === 'edge-rpc'
                    ? 'Live Testnet RPC'
                    : 'Offline Preview'}
              </span>
            </summary>
            <div className="scope-body">
              <div className="scope-grid">
                <div className="scope-cell">
                  <span className="scope-label">Network</span>
                  <span className="mono-meta">
                    {state.network.network} (Protocol {state.network.protocolVersion})
                  </span>
                </div>
                <div className="scope-cell">
                  <span className="scope-label">Smart account</span>
                  {smartAccountUrl && state.network.smartAccountId ? (
                    <a
                      href={smartAccountUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="tx-proof-link"
                    >
                      <span className="mono-meta">
                        {truncateAddress(state.network.smartAccountId, 6, 6)}
                      </span>
                      <ExternalLinkIcon />
                    </a>
                  ) : (
                    <span className="mono-meta">Unconfigured</span>
                  )}
                </div>
                <div className="scope-cell">
                  <span className="scope-label">Policy contract</span>
                  {policyContractUrl && state.network.policyContractId ? (
                    <a
                      href={policyContractUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="tx-proof-link"
                    >
                      <span className="mono-meta">
                        {truncateAddress(state.network.policyContractId, 6, 6)}
                      </span>
                      <ExternalLinkIcon />
                    </a>
                  ) : (
                    <span className="mono-meta">Unconfigured</span>
                  )}
                </div>
                <div className="scope-cell">
                  <span className="scope-label">60s judge verification</span>
                  <div className="quickstart-inline">
                    <code className="inline-code">npm run demo:judge</code>
                    <button
                      type="button"
                      className="icon-copy-btn"
                      onClick={handleCopyQuickstart}
                      aria-label="Copy judge verification command"
                    >
                      <CopyIcon />
                      <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                </div>
              </div>

              {state.proofs.length > 0 && (
                <div className="verified-proofs-block">
                  <span className="scope-label">Verified Stellar Testnet proofs</span>
                  <div className="verified-proofs-row">
                    {state.proofs.map((proof) => (
                      <a
                        key={proof.key}
                        href={proof.url}
                        target="_blank"
                        rel="noreferrer"
                        className="proof-link-item"
                        title={`${proof.label} — Ledger #${proof.ledger} — ${proof.hash}`}
                      >
                        <span>{proof.label}</span>
                        <span className="mono-meta">{truncateAddress(proof.hash, 4, 4)}</span>
                        <ExternalLinkIcon />
                      </a>
                    ))}
                  </div>
                </div>
              )}

              <p className="scope-footnote">
                Scope: Enforces Soroban __check_auth spend policies on Stellar Testnet. Cloudflare
                Edge mode executes live Soroban RPC reads and previews with zero private keys; run{' '}
                <code className="inline-code">npm run api</code> locally for signed Testnet
                transactions.
              </p>
            </div>
          </details>
        </div>
      </div>

      <aside className="arena-rail" aria-label="Agent Controls and Policy Editor">
        {!showPolicyDrawer ? (
          <div className="rail-panel">
            <div className="rail-header">
              <h2 className="rail-title">Agent Controls</h2>
              <button
                type="button"
                className="text-action-btn"
                onClick={handleOpenDrawer}
              >
                Edit policy
              </button>
            </div>

            <div className="rail-group">
              <div className="rail-label">Merchant allowlist</div>
              <ul className="merchant-list">
                {state.policy.allowedMerchants.map((merchant) => (
                  <li key={merchant.id} className="merchant-row">
                    <span className="merchant-name">{merchant.label}</span>
                    <span className="mono-meta" title={merchant.address}>
                      {truncateAddress(merchant.address, 4, 4)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="rail-group">
              <div className="rail-label">Spend limits</div>
              <div className="limits-pair">
                <div className="limit-cell">
                  <span className="tabular-val">{formatXlm(state.policy.maxPerTxXlm)}</span>
                  <span className="limit-unit">per tx</span>
                </div>
                <div className="limit-cell">
                  <span className="tabular-val">{formatXlm(state.policy.rollingCapXlm)}</span>
                  <span className="limit-unit">{state.policy.periodLedgers}-ledger cap</span>
                </div>
              </div>
            </div>

            <div className="rail-actions">
              <button
                type="button"
                className="btn btn-outline btn-full"
                onClick={onRunAllowed}
                disabled={busyAction !== null}
              >
                {busyAction === 'allowed'
                  ? 'Settling MPP call…'
                  : `Run Allowed MPP Call (${formatXlm(DEFAULT_CHARGE_XLM)})`}
              </button>

              <button
                type="button"
                className="btn btn-charcoal btn-full"
                onClick={onFreeze}
                disabled={busyAction !== null}
              >
                <LockIcon />
                <span>
                  {busyAction === 'freeze'
                    ? 'Freezing on-chain…'
                    : 'Freeze Agent (1-Tx Kill Switch)'}
                </span>
              </button>
            </div>
          </div>
        ) : (
          <form className="rail-panel" onSubmit={handleDrawerSubmit} noValidate>
            <div className="rail-header">
              <h2 className="rail-title">Edit Spend Policy</h2>
              {!state.frozen && (
                <button
                  type="button"
                  className="text-action-btn"
                  onClick={() => setDrawerOpen(false)}
                >
                  Done
                </button>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="drawer-max-tx" className="field-label">
                Max per-tx (XLM)
              </label>
              <input
                id="drawer-max-tx"
                type="number"
                step="0.1"
                min="0.01"
                className="text-input tabular-val"
                value={maxPerTxInput}
                onChange={(e) => setMaxPerTxInput(e.target.value)}
              />
            </div>

            <div className="form-field">
              <label htmlFor="drawer-rolling-cap" className="field-label">
                Rolling window cap (XLM)
              </label>
              <input
                id="drawer-rolling-cap"
                type="number"
                step="0.5"
                min="0.1"
                className="text-input tabular-val"
                value={rollingCapInput}
                onChange={(e) => setRollingCapInput(e.target.value)}
              />
            </div>

            <div className="form-field">
              <div className="field-label-row">
                <span className="field-label">Allowed merchants (G/C/M/W strkey)</span>
                <button
                  type="button"
                  className="text-action-btn"
                  onClick={onOpenPolicyTab}
                >
                  Manage
                </button>
              </div>
              <div className="readonly-field tabular-val">
                {state.policy.allowedMerchants.length} active
              </div>
            </div>

            <div className="utility-bar" role="group" aria-label="Policy utilities">
              <button
                type="button"
                className="utility-link"
                onClick={onUndoPolicy}
                disabled={!canUndoPolicy}
              >
                Undo
              </button>
              <button type="button" className="utility-link" onClick={handleReset}>
                Reset
              </button>
              <button type="button" className="utility-link" onClick={handleAutoFix}>
                Auto-Fix
              </button>
              <button type="button" className="utility-link" onClick={handleExportJson}>
                Export JSON
              </button>
            </div>

            {drawerError && (
              <p className="field-error" role="alert">
                {drawerError}
              </p>
            )}

            <div className="rail-actions">
              <button
                type="submit"
                className="btn btn-primary btn-full"
                disabled={busyAction !== null}
              >
                {busyAction === 'policy'
                  ? 'Applying policy…'
                  : state.mode === 'signed'
                    ? 'Update Policy On-Chain'
                    : 'Simulate Policy Update'}
              </button>
            </div>
          </form>
        )}
      </aside>
    </section>
  );
}
