import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AuditEvent,
  ChargePayload,
  OrbitCapState,
  PolicyActionOutcome,
  PolicyConfig,
  ProbePreset,
  TabId,
} from './types';
import {
  DEFAULT_CHARGE_STROOPS,
  DEFAULT_CHARGE_XLM,
  DEFAULT_POLICY,
  formatXlm,
  freezeAgent,
  getOrbitCapState,
  runAllowedCharge,
  runAttackSimulation,
  runCustomProbe,
  runRuleProbe,
  unfreezeAgent,
  updatePolicy,
} from './api';
import { FirewallArena } from './components/FirewallArena';
import { PolicyRulesView } from './components/PolicyRulesView';
import { AuditFeedView } from './components/AuditFeedView';
import { CheckCircleIcon, LockIcon, OrbitLogoIcon } from './components/Icons';

const TABS: { id: TabId; label: string }[] = [
  { id: 'arena', label: 'Live Arena' },
  { id: 'policy', label: 'Policy Rules' },
  { id: 'audit', label: 'Audit Feed' },
];

export function App() {
  const [state, setState] = useState<OrbitCapState | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('arena');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [baselineMode, setBaselineMode] = useState(false);
  const [policyHistory, setPolicyHistory] = useState<PolicyConfig[]>([]);
  const [pulseSeq, setPulseSeq] = useState({ allowed: 1, attack: 1, freeze: 0 });
  const [compareFocusSeq, setCompareFocusSeq] = useState(0);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    let active = true;
    getOrbitCapState().then((loaded) => {
      if (active) setState(loaded);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = TABS.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      setActiveTab(TABS[nextIdx].id);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  const handleRunAllowed = useCallback(async () => {
    if (!state) return;
    setBusyAction('allowed');
    setActionError(null);
    try {
      const primary = state.policy.allowedMerchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];
      const res = await runAllowedCharge(state, {
        endpoint: primary.endpoint || 'GET /api/mpp/oracle-quote',
        merchantLabel: primary.label,
        destination: primary.address,
        amountXlm: DEFAULT_CHARGE_XLM,
        amountStroops: DEFAULT_CHARGE_STROOPS,
        method: 'transfer',
      });
      setState(res.state);
      if (res.event.verdict !== 'unavailable') {
        setPulseSeq((prev) => ({ ...prev, allowed: prev.allowed + 1 }));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Allowed charge failed.');
    } finally {
      setBusyAction(null);
    }
  }, [state]);

  const handleRunAttack = useCallback(async () => {
    if (!state) return;
    setBusyAction('attack');
    setActionError(null);
    setActiveTab('arena');
    try {
      const res = await runAttackSimulation(state, {
        endpoint: 'Prompt-Injection Attack',
        merchantLabel: 'Unlisted Rogue',
        destination: state.rogueAddress,
        amountXlm: DEFAULT_CHARGE_XLM,
        amountStroops: DEFAULT_CHARGE_STROOPS,
        method: 'transfer',
      });
      setState(res.state);
      if (res.event.verdict !== 'unavailable') {
        setPulseSeq((prev) => ({ ...prev, attack: prev.attack + 1 }));
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Attack simulation failed.');
    } finally {
      setBusyAction(null);
    }
  }, [state]);

  const handleFreeze = useCallback(async () => {
    if (!state) return;
    setBusyAction('freeze');
    setActionError(null);
    setBaselineMode(false);
    try {
      const res = await freezeAgent(state);
      setState(res.state);
      setPulseSeq((prev) => ({
        ...prev,
        freeze: prev.freeze + 1,
        allowed: prev.allowed + 1,
        attack: prev.attack + 1,
      }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Freeze transaction failed.');
    } finally {
      setBusyAction(null);
    }
  }, [state]);

  const handleUnfreeze = useCallback(async () => {
    if (!state) return;
    setBusyAction('unfreeze');
    setActionError(null);
    try {
      const res = await unfreezeAgent(state);
      setState(res.state);
      setPulseSeq((prev) => ({ ...prev, allowed: prev.allowed + 1, attack: prev.attack + 1 }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unfreeze transaction failed.');
    } finally {
      setBusyAction(null);
    }
  }, [state]);

  const handleApplyPolicy = useCallback(
    async (nextPolicy: PolicyConfig): Promise<PolicyActionOutcome> => {
      if (!state) return { ok: false, error: 'State unavailable.' };
      setBusyAction('policy');
      setActionError(null);
      const previousSnapshot = structuredClone(state.policy);
      try {
        const res = await updatePolicy(state, nextPolicy);
        setPolicyHistory((prev) => [previousSnapshot, ...prev].slice(0, 10));
        setState(res.state);
        return { ok: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : 'Policy update failed.';
        setActionError(error);
        return { ok: false, error };
      } finally {
        setBusyAction(null);
      }
    },
    [state]
  );

  const handleUndoPolicy = useCallback(async (): Promise<PolicyActionOutcome> => {
    if (!state || policyHistory.length === 0) {
      return { ok: false, error: 'No previous policy to restore.' };
    }
    const [previous, ...rest] = policyHistory;
    setBusyAction('policy');
    setActionError(null);
    try {
      const res = await updatePolicy(state, previous);
      setPolicyHistory(rest);
      setState(res.state);
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Policy undo failed.';
      setActionError(error);
      return { ok: false, error };
    } finally {
      setBusyAction(null);
    }
  }, [state, policyHistory]);

  const handleRunCustomCharge = useCallback(
    async (payload: ChargePayload | ProbePreset, asAttack = true): Promise<AuditEvent> => {
      if (!state) throw new Error('State unavailable');
      setBusyAction('custom');
      setActionError(null);
      try {
        setBaselineMode(false);
        const res = typeof payload === 'string'
          ? await runRuleProbe(state, payload)
          : await runCustomProbe(state, payload, asAttack);
        if (typeof payload === 'string') res.event.preset = payload;
        setState(res.state);
        if (res.event.verdict !== 'unavailable') {
          setPulseSeq((prev) => ({
            ...prev,
            allowed: asAttack ? prev.allowed : prev.allowed + 1,
            attack: asAttack ? prev.attack + 1 : prev.attack,
          }));
        }
        return res.event;
      } finally {
        setBusyAction(null);
      }
    },
    [state]
  );

  if (!state) {
    return (
      <div className="app-shell">
        <main className="main-container">
          <p className="loading-note">Loading OrbitCap Stellar Testnet policy state…</p>
        </main>
      </div>
    );
  }

  const ratio =
    state.policy.rollingCapXlm > 0 ? state.rollingSpentXlm / state.policy.rollingCapXlm : 0;
  const clampedRatio = Math.min(1, Math.max(0.03, ratio));
  const budgetRiskClass =
    ratio >= 1 ? 'is-critical' : ratio >= 0.8 ? 'is-warning' : 'is-normal';

  const modeLabel =
    state.mode === 'signed'
      ? 'Live Signed Testnet'
      : state.mode === 'edge-rpc'
        ? 'Live Testnet RPC'
        : 'Offline Local Check';

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="top-bar-inner">
          <div className="brand-cluster">
            <span className="brand-wordmark">
              <OrbitLogoIcon />
              <span>OrbitCap</span>
            </span>
            <span className="preview-chip" role="status" data-live={state.mode !== 'preview' && state.stateKnown !== false}
              title={state.network.network}>
              {modeLabel}
            </span>
            {state.network.ledgerSequence > 0 && (
              <span className="network-meta tabular-val">
                Ledger #{state.network.ledgerSequence.toLocaleString()}
              </span>
            )}
          </div>

          <div className="primary-tablist" role="tablist" aria-label="OrbitCap views">
            {TABS.map((tab, idx) => (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                id={`tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className="nav-tab"
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="header-cta-slot">
            {state.frozen ? (
              <span className="frozen-header-badge" role="status">
                <LockIcon />
                <span>{state.freezeTxHash ? 'Frozen on-chain' : 'Frozen (Local)'}</span>
              </span>
            ) : (
              <button
                type="button"
                aria-label="Compare the same payment"
                className={activeTab === 'arena' ? 'btn btn-primary' : 'btn btn-outline'}
                onClick={() => {
                  setActiveTab('arena');
                  setBaselineMode(false);
                  setCompareFocusSeq((n) => n + 1);
                }}
              >
                <span className="compare-long">Compare the same payment</span>
                <span className="compare-short">Compare</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="main-container">
        <section className="hero-strip" aria-label="Treasury status summary">
          <h1 className="hero-headline">{activeTab === 'arena'
            ? <>A valid signature. <span>A blocked payment.</span></>
            : activeTab === 'policy' ? 'Policy Rules' : 'Audit Feed'}</h1>

          <div className="kpi-cluster">
            <div className="kpi-item kpi-budget">
              <span className="kpi-label">Rolling budget</span>
              <span className="kpi-value tabular-val">
                {state.stateKnown === false
                  ? 'Unknown (offline)'
                  : `${formatXlm(state.rollingSpentXlm).replace(' XLM', '')} / ${formatXlm(state.policy.rollingCapXlm)}`}
              </span>
              <div
                className="budget-meter-track"
                role="progressbar"
                aria-label="Rolling spend budget usage"
                aria-valuenow={state.stateKnown === false ? 0 : Math.round(ratio * 100)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`budget-meter-fill ${budgetRiskClass}`}
                  style={{ transform: `scaleX(${state.stateKnown === false ? 0 : clampedRatio})` }}
                />
              </div>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Per-tx cap</span>
              <span className="kpi-value tabular-val">
                {state.stateKnown === false ? 'Unknown' : formatXlm(state.policy.maxPerTxXlm)}
              </span>
            </div>

            <div className="kpi-item">
              <span className="kpi-label">Status</span>
              <span
                className={`kpi-status ${state.frozen ? 'is-frozen' : 'is-active'}`}
                role="status"
              >
                {state.stateKnown === false ? (
                  <span>Unknown</span>
                ) : (
                  <>
                    {state.frozen ? <LockIcon /> : <CheckCircleIcon />}
                    <span>{state.frozen ? 'Frozen' : 'Active'}</span>
                  </>
                )}
              </span>
            </div>
          </div>
        </section>

        {actionError && (
          <p className="field-error" role="alert">
            {actionError}
          </p>
        )}

        <div
          role="tabpanel"
          aria-labelledby="tab-arena"
          hidden={activeTab !== 'arena'}
        >
          {activeTab === 'arena' && (
            <FirewallArena
              state={state}
              busyAction={busyAction}
              pulseSeq={pulseSeq}
              baselineMode={baselineMode}
              onToggleBaseline={setBaselineMode}
              onRunAllowed={handleRunAllowed}
              onRunAttack={handleRunAttack}
              onRunProbe={handleRunCustomCharge}
              onFreeze={handleFreeze}
              onUnfreeze={handleUnfreeze}
              onApplyPolicy={handleApplyPolicy}
              onUndoPolicy={handleUndoPolicy}
              canUndoPolicy={policyHistory.length > 0}
              onOpenPolicyTab={() => setActiveTab('policy')}
              compareFocusTrigger={compareFocusSeq}
            />
          )}
        </div>

        <div
          role="tabpanel"
          aria-labelledby="tab-policy"
          hidden={activeTab !== 'policy'}
        >
          {activeTab === 'policy' && (
            <PolicyRulesView
              state={state}
              busyAction={busyAction}
              canUndoPolicy={policyHistory.length > 0}
              onApplyPolicy={handleApplyPolicy}
              onUndoPolicy={handleUndoPolicy}
              onRunCustomCharge={handleRunCustomCharge}
              onRunProbe={handleRunCustomCharge}
              onNavigateArena={() => setActiveTab('arena')}
            />
          )}
        </div>

        <div
          role="tabpanel"
          aria-labelledby="tab-audit"
          hidden={activeTab !== 'audit'}
        >
          {activeTab === 'audit' && <AuditFeedView events={state.events} />}
        </div>
      </main>
    </div>
  );
}

export default App;
