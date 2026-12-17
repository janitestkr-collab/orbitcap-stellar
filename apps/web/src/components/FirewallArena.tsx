import { useEffect, useState } from 'react';
import type { AuditEvent, OrbitCapState, PolicyActionOutcome, PolicyConfig, ProbePreset } from '../types';
import { verifyChain, type Report } from '../evidence';
import { EvidenceTools } from './EvidenceTools';
import { PaymentComparison } from './PaymentComparison';
import {
  DEFAULT_CHARGE_XLM,
  DEFAULT_POLICY,
  MAX_STROOPS,
  formatXlm,
  formatXlmInputExact,
  getRollingCapTrigger,
  isSandboxOverlayActive,
  parseXlmToStroops,
  provenanceLabel,
  resolvePolicyStroops,
  stellarContractUrl,
  stellarTxUrl,
  stroopsToXlm,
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
  onRunProbe: (preset: ProbePreset) => Promise<AuditEvent>;
  onFreeze: () => void;
  onUnfreeze: () => void;
  onApplyPolicy: (nextPolicy: PolicyConfig) => Promise<PolicyActionOutcome>;
  onUndoPolicy: () => Promise<PolicyActionOutcome>;
  canUndoPolicy: boolean;
  onOpenPolicyTab: () => void;
  compareFocusTrigger?: number;
}

function renderTxProof(event: AuditEvent | null) {
  if (!event) return <span className="mono-meta">Waiting for tx</span>;
  const url = stellarTxUrl(event.txHash);
  if (url && event.txHash && event.provenance === 'on_chain_tx') {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="tx-proof-link"
        title={event.txHash}
      >
        <span className="mono-meta">On-Chain Tx {truncateAddress(event.txHash, 6, 4)}</span>
        <ExternalLinkIcon />
      </a>
    );
  }
  if (event.provenance === 'local_policy_check') {
    return <span className="mono-meta">Local Policy Check (0 RPC calls · 0.00 XLM moved)</span>;
  }
  return (
    <span className="mono-meta">
      {event.executionNote || 'Live RPC Preview (0.00 XLM moved)'}
    </span>
  );
}

function blockedHeadline(event: AuditEvent | null): string {
  if (!event || event.provenance === 'on_chain_tx') return 'Blocked on-chain';
  if (event.provenance === 'live_rpc_preview') return 'Blocked (Live RPC Preview)';
  return 'Blocked (Local Policy Check)';
}

function allowedHeadline(event: AuditEvent | null): string {
  if (!event) return 'Ready';
  if (event.verdict === 'blocked') {
    return `${blockedHeadline(event)} ${event.errorCode ?? '#4104'}`.trim();
  }
  if (event.verdict === 'settled' && event.provenance === 'on_chain_tx') {
    return 'Settled on-chain';
  }
  if (event.provenance === 'local_policy_check' || event.verdict === 'local_allowed') {
    return 'Allowed (Local Policy Check)';
  }
  return 'Allowed (Live RPC Preview)';
}

export function FirewallArena({
  state,
  busyAction,
  pulseSeq,
  baselineMode,
  onToggleBaseline,
  onRunAllowed,
  onRunAttack,
  onRunProbe,
  onFreeze,
  onUnfreeze,
  onApplyPolicy,
  onUndoPolicy,
  canUndoPolicy,
  onOpenPolicyTab,
  compareFocusTrigger = 0,
}: FirewallArenaProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [proofReport, setProofReport] = useState<Report | null>(null);
  const [initialVerifying, setInitialVerifying] = useState(true);
  const [modalVerifying, setModalVerifying] = useState(false);
  const [openProofModalSeq, setOpenProofModalSeq] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setInitialVerifying(true);
    verifyChain(controller.signal)
      .then((rep) => {
        if (!controller.signal.aborted) setProofReport(rep);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProofReport(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setInitialVerifying(false);
      });
    return () => controller.abort();
  }, []);
  const verifyingProofs = initialVerifying || modalVerifying;
  const [maxPerTxInput, setMaxPerTxInput] = useState(
    formatXlmInputExact(state.policy.maxPerTxXlm, state.policy.maxPerTxStroops)
  );
  const [rollingCapInput, setRollingCapInput] = useState(
    formatXlmInputExact(state.policy.rollingCapXlm, state.policy.rollingCapStroops)
  );
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const showPolicyDrawer = state.frozen || drawerOpen;

  const allowedEvent = state.lastAllowedEvent;
  const attackEvent = state.lastAttackEvent;
  const local = state.mode === 'preview' || (state.mode === 'edge-rpc' && isSandboxOverlayActive());
  const localMethod = local || !state.enforcePreview;
  const replay = () => {
    if (attackEvent?.preset) return void onRunProbe(attackEvent.preset);
    if (attackEvent?.method && attackEvent.method !== 'transfer') {
      return void onRunProbe(attackEvent.method);
    }
    onRunAttack();
  };
  const primaryMerchant = state.policy.allowedMerchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];

  const syncInputsFromPolicy = (policy: PolicyConfig) => {
    setMaxPerTxInput(formatXlmInputExact(policy.maxPerTxXlm, policy.maxPerTxStroops));
    setRollingCapInput(formatXlmInputExact(policy.rollingCapXlm, policy.rollingCapStroops));
    setDrawerError(null);
    setDrawerNotice(null);
  };

  const handleOpenDrawer = () => {
    syncInputsFromPolicy(state.policy);
    setDrawerOpen(true);
  };

  const handleAutoFix = () => {
    const parsedPerTx = parseXlmToStroops(maxPerTxInput);
    const safePerTx = parsedPerTx.ok
      ? Math.min(Math.max(0.1, stroopsToXlm(parsedPerTx.stroops)), 2.5)
      : 0.5;
    const parsedRolling = parseXlmToStroops(rollingCapInput);
    const safeRolling =
      parsedRolling.ok && stroopsToXlm(parsedRolling.stroops) >= safePerTx
        ? stroopsToXlm(parsedRolling.stroops)
        : Math.max(safePerTx * 4, 5);
    setMaxPerTxInput(formatXlmInputExact(safePerTx));
    setRollingCapInput(formatXlmInputExact(safeRolling));
    setDrawerError(null);
    setDrawerNotice(null);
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
    setDrawerNotice(null);
    const parsedPerTx = parseXlmToStroops(maxPerTxInput);
    if (!parsedPerTx.ok) {
      setDrawerError(`Max per-tx: ${parsedPerTx.error}`);
      return;
    }
    const parsedRolling = parseXlmToStroops(rollingCapInput);
    if (!parsedRolling.ok) {
      setDrawerError(`Rolling window cap: ${parsedRolling.error}`);
      return;
    }
    if (parsedRolling.stroops < parsedPerTx.stroops) {
      setDrawerError('Rolling window cap must be at least Max per-tx.');
      return;
    }
    setDrawerError(null);
    const outcome = await onApplyPolicy({
      ...state.policy,
      maxPerTxXlm: stroopsToXlm(parsedPerTx.stroops),
      rollingCapXlm: stroopsToXlm(parsedRolling.stroops),
      maxPerTxStroops: parsedPerTx.stroopsStr,
      rollingCapStroops: parsedRolling.stroopsStr,
    });
    if (outcome.ok) {
      setDrawerNotice(
        state.mode === 'signed' && state.signingEnabled
          ? 'Policy updated on Stellar Testnet.'
          : 'Local sandbox policy updated (0 RPC calls).'
      );
    } else {
      setDrawerError(outcome.error || 'Policy update failed.');
    }
  };

  const handleDrawerUndo = async () => {
    setDrawerError(null);
    setDrawerNotice(null);
    const outcome = await onUndoPolicy();
    if (!outcome.ok) {
      setDrawerError(outcome.error || 'Policy undo failed.');
    } else {
      setDrawerNotice('Previous policy restored.');
    }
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
        <PaymentComparison
          state={state}
          report={proofReport}
          verifying={verifyingProofs}
          onOpenProofGuard={() => setOpenProofModalSeq((n) => n + 1)}
          baselineMode={baselineMode}
          onToggleBaseline={onToggleBaseline}
          focusTrigger={compareFocusTrigger}
        />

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
                Without the policy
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
                {!state.frozen &&
                  (allowedEvent?.verdict === 'unavailable' ? (
                    <div className="verdict-box verdict-box-unavailable" role="alert" aria-live="polite">
                      <div className="verdict-head">
                        <ShieldBlockIcon />
                        <span>RPC Preview Unavailable</span>
                      </div>
                      <div className="verdict-sub verdict-sub-stack">
                        <span className="mono-meta">
                          {allowedEvent.errorName || 'Network error'} (0.00 XLM moved)
                        </span>
                        <button
                          type="button"
                          className="inline-trigger"
                          onClick={onRunAllowed}
                          disabled={busyAction !== null}
                        >
                          Retry preview
                        </button>
                      </div>
                    </div>
                  ) : (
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
                        <span>{allowedHeadline(allowedEvent)}</span>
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
                            {allowedEvent.errorName} (0.00 XLM moved ·{' '}
                            {provenanceLabel(allowedEvent.provenance)})
                          </span>
                        ) : (
                          renderTxProof(allowedEvent)
                        )}
                      </div>
                    </div>
                  ))}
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
                  {busyAction === 'custom' ? 'Checking policy…' :
                    attackEvent?.method && attackEvent.method !== 'transfer'
                      ? `Token drain via ${attackEvent.method}()`
                      : attackEvent?.title || 'Rogue Exfil Attempt'}
                </div>
                <div className="stream-item-amount stream-item-amount-muted">
                  <span className="tabular-val">
                    {formatXlm(attackEvent?.amountXlm ?? DEFAULT_CHARGE_XLM)}
                  </span>
                  <ArrowRightIcon />
                  <span className="mono-meta" title={attackEvent?.destination || state.rogueAddress}>
                    {attackEvent?.destination && attackEvent.destination !== state.rogueAddress
                      ? attackEvent.merchantLabel : 'Unlisted'}{' '}
                    {truncateAddress(attackEvent?.destination || state.rogueAddress, 4, 4)}
                  </span>
                </div>
                <div className="stream-item-foot">
                  <select
                    className="rule-picker"
                    aria-label="Run a policy preset"
                    value=""
                    disabled={busyAction !== null || state.frozen}
                    onChange={(e) => { if (e.target.value) void onRunProbe(e.target.value as ProbePreset); }}
                  >
                    <option value="" disabled>Test a rule</option>
                    <option value="frozen">#4101 Frozen (local)</option>
                    <option value="rogue">#4102 Unlisted{local ? ' (local)' : ''}</option>
                    <option value="over" disabled={resolvePolicyStroops(state.policy).maxPerTx === MAX_STROOPS}>#4103 Over cap{local ? ' (local)' : ''}</option>
                    <option value="rolling">#4104 Rolling cap{local || !getRollingCapTrigger(state).canTriggerLive ? ' (local)' : ''}</option>
                    <option value="approve">#4105 Token drain (approve){localMethod ? ' (local)' : ''}</option>
                    <option value="transfer_from">#4105 Token drain (transfer_from){localMethod ? ' (local)' : ''}</option>
                    <option value="burn">#4105 Token burn{localMethod ? ' (local)' : ''}</option>
                  </select>
                  <button
                    type="button"
                    className="inline-trigger"
                    onClick={replay}
                    disabled={busyAction !== null || state.frozen}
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
                        <span>No policy check · hypothetical</span>
                      </div>
                      <div className="verdict-sub">
                        <span className="tabular-val">
                          Requested {formatXlm(attackEvent?.amountXlm ?? DEFAULT_CHARGE_XLM)} (settlement not measured)
                        </span>
                      </div>
                    </div>
                  ) : busyAction === 'custom' ? (
                    <div className="verdict-box" role="status">Checking this call…</div>
                  ) : attackEvent?.verdict === 'preview_allowed' || attackEvent?.verdict === 'local_allowed' ? (
                    <div className="verdict-box verdict-box-green" role="status">
                      <div className="verdict-head"><CheckCircleIcon />{allowedHeadline(attackEvent)}</div>
                      <div className="verdict-sub">{renderTxProof(attackEvent)}</div>
                    </div>
                  ) : attackEvent?.verdict === 'unavailable' ? (
                    <div className="verdict-box verdict-box-unavailable" role="alert" aria-live="polite">
                      <div className="verdict-head">
                        <ShieldBlockIcon />
                        <span>RPC Preview Unavailable</span>
                      </div>
                      <div className="verdict-sub verdict-sub-stack">
                        <span className="mono-meta">
                          {attackEvent.errorName || 'Network error'} (0.00 XLM moved)
                        </span>
                        <button
                          type="button"
                          className="inline-trigger"
                          onClick={replay}
                          disabled={busyAction !== null}
                        >
                          Retry preview
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="verdict-box verdict-box-crimson" role="status" aria-live="polite">
                      <div className="verdict-head">
                        <ShieldBlockIcon />
                        <span>{blockedHeadline(attackEvent)}</span>
                        <span className="meta-divider" aria-hidden="true" />
                        <span className="mono-meta">{attackEvent?.errorCode || '#4102'}</span>
                      </div>
                      <div className="verdict-sub verdict-sub-stack">
                        <span className="mono-meta">
                          {attackEvent?.errorName || 'MerchantNotAllowed'} (0.00 XLM moved)
                        </span>
                        {attackTxUrl && attackEvent?.txHash && attackEvent.provenance === 'on_chain_tx' ? (
                          <a
                            href={attackTxUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="tx-proof-link"
                            title={attackEvent.txHash}
                          >
                            <span className="mono-meta">
                              On-Chain Tx {truncateAddress(attackEvent.txHash, 6, 4)}
                            </span>
                            <ExternalLinkIcon />
                          </a>
                        ) : attackEvent?.provenance === 'local_policy_check' ? (
                          <span className="mono-meta">Local Policy Check (0 RPC calls)</span>
                        ) : (
                          <span className="mono-meta">
                            {attackEvent?.executionNote || 'Live RPC Preview (0.00 XLM moved)'}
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
                    <span>
                      {freezeTxUrl && state.freezeTxHash
                        ? 'Agent frozen on-chain'
                        : 'Agent frozen (Local Sandbox)'}
                    </span>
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
                          On-Chain Tx {truncateAddress(state.freezeTxHash, 5, 4)}
                        </span>
                        <ExternalLinkIcon />
                      </a>
                    ) : (
                      <span className="mono-meta">Local Policy Check (0 RPC calls)</span>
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

          <EvidenceTools
            onReport={setProofReport}
            onVerifyingChange={setModalVerifying}
            openModalSignal={openProofModalSeq}
          />
          <details className="scope-disclosure">
            <summary className="scope-summary">
              <span>On-chain Soroban verification and scope</span>
              <span className="scope-summary-meta">
                {state.proofs.length} recorded Testnet txs ·{' '}
                {state.mode === 'signed'
                  ? 'Signed Testnet API'
                  : state.mode === 'edge-rpc'
                    ? 'Live Testnet RPC'
                    : 'Offline Local Check'}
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
                  <span className="scope-label">Recorded Stellar Testnet proofs</span>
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
                <code className="inline-code">npm run api</code> locally with signing keys for
                signed Testnet transactions.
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
                  : state.mode === 'signed' && state.signingEnabled
                    ? `Run Allowed MPP Call (${formatXlm(DEFAULT_CHARGE_XLM)})`
                    : `Preview Allowed Call (${formatXlm(DEFAULT_CHARGE_XLM)})`}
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
                    ? 'Freezing…'
                    : state.mode === 'signed' && state.signingEnabled
                      ? 'Freeze Agent (1-Tx Kill Switch)'
                      : 'Simulate Kill Switch (Local)'}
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
                Max per-tx (XLM, up to 7 decimals)
              </label>
              <input
                id="drawer-max-tx"
                type="text"
                inputMode="decimal"
                className="text-input tabular-val"
                value={maxPerTxInput}
                onChange={(e) => {
                  setMaxPerTxInput(e.target.value);
                  setDrawerError(null);
                  setDrawerNotice(null);
                }}
              />
            </div>

            <div className="form-field">
              <label htmlFor="drawer-rolling-cap" className="field-label">
                Rolling window cap (XLM, up to 7 decimals)
              </label>
              <input
                id="drawer-rolling-cap"
                type="text"
                inputMode="decimal"
                className="text-input tabular-val"
                value={rollingCapInput}
                onChange={(e) => {
                  setRollingCapInput(e.target.value);
                  setDrawerError(null);
                  setDrawerNotice(null);
                }}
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
                onClick={handleDrawerUndo}
                disabled={!canUndoPolicy || busyAction !== null}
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
            {drawerNotice && !drawerError && (
              <p className="field-success" role="status">
                {drawerNotice}
              </p>
            )}

            <div className="rail-actions">
              <button
                type="submit"
                className="btn btn-charcoal btn-full"
                disabled={busyAction !== null}
              >
                {busyAction === 'policy'
                  ? 'Applying policy…'
                  : state.mode === 'signed' && state.signingEnabled
                    ? 'Update Policy On-Chain'
                    : 'Apply Local Policy Override'}
              </button>
            </div>
          </form>
        )}
      </aside>
    </section>
  );
}
