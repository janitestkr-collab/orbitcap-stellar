import { MerchantBuilder } from './MerchantBuilder'
import { useEffect, useRef, useState } from 'react';
import type {
  AuditEvent,
  CallMethod,
  ChargePayload,
  MerchantEntry,
  OrbitCapState,
  PolicyActionOutcome,
  PolicyConfig,
} from '../types';
import {
  DEFAULT_CHARGE_XLM,
  DEFAULT_POLICY,
  formatStroopsExact,
  formatXlm,
  formatXlmInputExact,
  getRollingCapTrigger,
  isSandboxOverlayActive,
  parseXlmToStroops,
  provenanceLabel,
  resolvePolicyStroops,
  stellarTxUrl,
  stroopsToXlm,
  truncateAddress,
} from '../api';
import { CheckCircleIcon, CopyIcon, ExternalLinkIcon, ShieldBlockIcon } from './Icons';

interface PolicyRulesViewProps {
  state: OrbitCapState;
  busyAction: string | null;
  canUndoPolicy: boolean;
  onApplyPolicy: (nextPolicy: PolicyConfig) => Promise<PolicyActionOutcome>;
  onUndoPolicy: () => Promise<PolicyActionOutcome>;
  onRunCustomCharge: (payload: ChargePayload, asAttack: boolean) => Promise<AuditEvent>;
  onRunProbe: (preset: 'frozen' | 'rolling') => Promise<AuditEvent>;
  onNavigateArena: () => void;
}

function resultHeadline(event: AuditEvent): string {
  if (event.verdict === 'unavailable') return 'RPC Preview Unavailable';
  const label = provenanceLabel(event.provenance);
  if (event.verdict === 'settled' && event.provenance === 'on_chain_tx') {
    return `Settled on-chain (${formatXlm(event.amountXlm)})`;
  }
  if (event.verdict === 'preview_allowed' || event.verdict === 'local_allowed') {
    return `Allowed (${formatXlm(event.amountXlm)}) · ${label}`;
  }
  if (event.provenance === 'on_chain_tx') {
    return `Blocked on-chain (${event.errorCode || '#4102'})`;
  }
  return `Blocked (${event.errorCode || '#4102'}) · ${label}`;
}

export function buildPolicySignature(policy: PolicyConfig, frozen: boolean): string {
  const { maxPerTx, rollingCap } = resolvePolicyStroops(policy);
  const allowlist = policy.allowedMerchants
    .map((m) => `${m.label.trim()}|${m.address.trim().toUpperCase()}`)
    .join(',');
  return `${frozen ? '1' : '0'}:${maxPerTx.toString()}:${rollingCap.toString()}:${policy.periodLedgers}:${allowlist}`;
}

export function PolicyRulesView({
  state,
  busyAction,
  canUndoPolicy,
  onApplyPolicy,
  onUndoPolicy,
  onRunCustomCharge,
  onRunProbe,
  onNavigateArena,
}: PolicyRulesViewProps) {
  const [maxPerTx, setMaxPerTx] = useState(
    formatXlmInputExact(state.policy.maxPerTxXlm, state.policy.maxPerTxStroops)
  );
  const [rollingCap, setRollingCap] = useState(
    formatXlmInputExact(state.policy.rollingCapXlm, state.policy.rollingCapStroops)
  );
  const [periodLedgers, setPeriodLedgers] = useState(String(state.policy.periodLedgers));
  const [merchants, setMerchants] = useState<MerchantEntry[]>(state.policy.allowedMerchants);

  const [newLabel, setNewLabel] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySavedNotice, setPolicySavedNotice] = useState<string | null>(null);

  const [testAmount, setTestAmount] = useState(formatXlmInputExact(DEFAULT_CHARGE_XLM));
  const [testDestination, setTestDestination] = useState(state.rogueAddress);
  const [testMerchantLabel, setTestMerchantLabel] = useState('Unlisted Rogue');
  const [testMethod, setTestMethod] = useState<CallMethod>('transfer');
  const [testResult, setTestResult] = useState<AuditEvent | null>(null);
  const [builderError, setBuilderError] = useState<string | null>(null);
  const [rollingConditionNote, setRollingConditionNote] = useState<string | null>(null);
  const [copiedQuickstart, setCopiedQuickstart] = useState(false);
  const builderInputSeqRef = useRef(0);
  const policySignature = buildPolicySignature(state.policy, state.frozen);
  const prevPolicySigRef = useRef(policySignature);

  useEffect(() => {
    if (prevPolicySigRef.current === policySignature) return;
    prevPolicySigRef.current = policySignature;
    builderInputSeqRef.current += 1;
    setMaxPerTx(formatXlmInputExact(state.policy.maxPerTxXlm, state.policy.maxPerTxStroops));
    setRollingCap(formatXlmInputExact(state.policy.rollingCapXlm, state.policy.rollingCapStroops));
    setPeriodLedgers(String(state.policy.periodLedgers));
    setMerchants(state.policy.allowedMerchants);
    setTestResult(null);
  }, [policySignature, state.policy]);

  const clearBuilderFeedback = () => {
    builderInputSeqRef.current += 1;
    setTestResult(null);
    setBuilderError(null);
    setRollingConditionNote(null);
  };

  const handleAddMerchant = () => {
    const label = newLabel.trim();
    const address = newAddress.trim().toUpperCase();
    if (!label) {
      setPolicyError('Enter a merchant label before adding.');
      setPolicySavedNotice(null);
      return;
    }
    if (!/^[WMGC][A-Z2-7]{55,68}$/.test(address)) {
      setPolicyError('Merchant address must be a valid Stellar strkey starting with G, C, M, or W.');
      setPolicySavedNotice(null);
      return;
    }
    if (merchants.some((m) => m.address.toUpperCase() === address)) {
      setPolicyError('That merchant address is already on the allowlist.');
      setPolicySavedNotice(null);
      return;
    }
    setMerchants([
      ...merchants,
      {
        id: `merchant-${Date.now()}`,
        label,
        address,
      },
    ]);
    setNewLabel('');
    setNewAddress('');
    setPolicyError(null);
    setPolicySavedNotice(null);
  };

  const handleRemoveMerchant = (id: string) => {
    setMerchants((prev) => prev.filter((m) => m.id !== id));
    setPolicySavedNotice(null);
  };

  const handleResetDefaults = () => {
    setMaxPerTx(formatXlmInputExact(DEFAULT_POLICY.maxPerTxXlm, DEFAULT_POLICY.maxPerTxStroops));
    setRollingCap(formatXlmInputExact(DEFAULT_POLICY.rollingCapXlm, DEFAULT_POLICY.rollingCapStroops));
    setPeriodLedgers(String(state.policy.periodLedgers));
    setMerchants(structuredClone(DEFAULT_POLICY.allowedMerchants));
    setPolicyError(null);
    setPolicySavedNotice('Restored default Testnet spend guardrails (not yet applied).');
  };

  const handleAutoFix = () => {
    const parsedPerTx = parseXlmToStroops(maxPerTx);
    const safePerTx = parsedPerTx.ok
      ? Math.min(stroopsToXlm(parsedPerTx.stroops), 2.5)
      : 0.5;
    const parsedRolling = parseXlmToStroops(rollingCap);
    const safeRolling =
      parsedRolling.ok && stroopsToXlm(parsedRolling.stroops) >= safePerTx
        ? stroopsToXlm(parsedRolling.stroops)
        : safePerTx * 10;
    const safeMerchants =
      merchants.length > 0 ? merchants : structuredClone(DEFAULT_POLICY.allowedMerchants);

    setMaxPerTx(formatXlmInputExact(safePerTx));
    setRollingCap(formatXlmInputExact(safeRolling));
    setPeriodLedgers(String(state.policy.periodLedgers));
    setMerchants(safeMerchants);
    setPolicyError(null);
    setPolicySavedNotice('Normalized limits so rolling cap and allowlist stay valid.');
  };

  const handleExportPolicyJson = () => {
    const parsedPerTx = parseXlmToStroops(maxPerTx);
    const parsedRolling = parseXlmToStroops(rollingCap);
    const payload: PolicyConfig = {
      maxPerTxXlm: parsedPerTx.ok ? stroopsToXlm(parsedPerTx.stroops) : DEFAULT_POLICY.maxPerTxXlm,
      rollingCapXlm: parsedRolling.ok
        ? stroopsToXlm(parsedRolling.stroops)
        : DEFAULT_POLICY.rollingCapXlm,
      maxPerTxStroops: parsedPerTx.ok ? parsedPerTx.stroopsStr : DEFAULT_POLICY.maxPerTxStroops,
      rollingCapStroops: parsedRolling.ok
        ? parsedRolling.stroopsStr
        : DEFAULT_POLICY.rollingCapStroops,
      periodLedgers: state.policy.periodLedgers,
      allowedMerchants: merchants,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'orbitcap-policy-config.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSubmitPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setPolicySavedNotice(null);

    const parsedPerTx = parseXlmToStroops(maxPerTx);
    if (!parsedPerTx.ok) {
      setPolicyError(`Max per-tx: ${parsedPerTx.error}`);
      return;
    }
    const parsedRolling = parseXlmToStroops(rollingCap);
    if (!parsedRolling.ok) {
      setPolicyError(`Rolling window cap: ${parsedRolling.error}`);
      return;
    }
    if (parsedRolling.stroops < parsedPerTx.stroops) {
      setPolicyError('Rolling window cap must be at least Max per-tx.');
      return;
    }
    if (merchants.length === 0) {
      setPolicyError('Allowlist requires at least one merchant address.');
      return;
    }

    setPolicyError(null);
    const outcome = await onApplyPolicy({
      maxPerTxXlm: stroopsToXlm(parsedPerTx.stroops),
      rollingCapXlm: stroopsToXlm(parsedRolling.stroops),
      maxPerTxStroops: parsedPerTx.stroopsStr,
      rollingCapStroops: parsedRolling.stroopsStr,
      periodLedgers: state.policy.periodLedgers,
      allowedMerchants: merchants,
    });

    if (outcome.ok) {
      setPolicySavedNotice(
        state.mode === 'signed' && state.signingEnabled
          ? 'Spend policy updated on Stellar Testnet.'
          : 'Local sandbox policy override applied (0 RPC calls; no on-chain tx).'
      );
    } else {
      setPolicySavedNotice(null);
      setPolicyError(outcome.error || 'Policy update failed.');
    }
  };

  const handleUndoClick = async () => {
    setPolicyError(null);
    setPolicySavedNotice(null);
    const outcome = await onUndoPolicy();
    if (outcome.ok) {
      setPolicySavedNotice(
        state.mode === 'signed' && state.signingEnabled
          ? 'Previous spend policy restored on Stellar Testnet.'
          : 'Previous local sandbox policy restored (0 RPC calls).'
      );
    } else {
      setPolicyError(outcome.error || 'Policy undo failed.');
    }
  };

  const applyPreset = (preset: 'allowed' | 'rogue' | 'pertx' | 'rolling' | 'approve' | 'transfer_from') => {
    clearBuilderFeedback();
    const primary = merchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];
    if (preset === 'allowed') {
      setTestAmount(formatXlmInputExact(DEFAULT_CHARGE_XLM));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('transfer');
    } else if (preset === 'rogue') {
      setTestAmount(formatXlmInputExact(DEFAULT_CHARGE_XLM));
      setTestDestination(state.rogueAddress);
      setTestMerchantLabel('Unlisted Rogue');
      setTestMethod('transfer');
    } else if (preset === 'pertx') {
      const { maxPerTx: maxStroops } = resolvePolicyStroops(state.policy);
      setTestAmount(formatStroopsExact(maxStroops + 1n));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('transfer');
    } else if (preset === 'rolling') {
      const trigger = getRollingCapTrigger(state);
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('transfer');
      if (trigger.canTriggerLive && trigger.amountInput) {
        setTestAmount(trigger.amountInput);
        setRollingConditionNote(null);
      } else {
        setRollingConditionNote(
          trigger.reason ||
            'Check precedence: #4103 fires before #4104 while remaining budget >= max per-tx.'
        );
      }
    } else {
      setTestAmount(formatXlmInputExact(DEFAULT_CHARGE_XLM));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod(preset);
    }
  };

  const executeBuilderSubmission = async () => {
    const submitSeq = builderInputSeqRef.current;
    setTestResult(null);
    setBuilderError(null);

    const parsedAmount = parseXlmToStroops(testAmount);
    if (!parsedAmount.ok) {
      setBuilderError(`Amount: ${parsedAmount.error}`);
      return;
    }

    const dest = testDestination.trim();
    if (!/^[GCMW][A-Z2-7]{55,68}$/.test(dest)) {
      setBuilderError('Destination must be a valid Stellar strkey starting with G, C, M, or W.');
      return;
    }

    const isAllowedDest = state.policy.allowedMerchants.some(
      (m) => m.address.toUpperCase() === dest.toUpperCase()
    );
    const { maxPerTx: maxPerTxStroops } = resolvePolicyStroops(state.policy);
    const remainingStroops = /^\d+$/.test(state.remainingStroops || '')
      ? BigInt(state.remainingStroops)
      : 0n;
    const asAttack =
      !isAllowedDest ||
      testMethod !== 'transfer' ||
      parsedAmount.stroops > maxPerTxStroops ||
      parsedAmount.stroops > remainingStroops;

    const event = await onRunCustomCharge(
      {
        amountXlm: stroopsToXlm(parsedAmount.stroops),
        amountStroops: parsedAmount.stroopsStr,
        amountInput: testAmount.trim(),
        destination: dest,
        merchantLabel: testMerchantLabel.trim() || 'Custom Destination',
        endpoint:
          testMethod !== 'transfer'
            ? `SAC ${testMethod}()`
            : asAttack
              ? 'Custom Policy Probe'
              : 'GET /api/mpp/oracle-quote',
        method: testMethod,
      },
      asAttack
    );
    if (builderInputSeqRef.current !== submitSeq) return;
    setTestResult(event);
  };

  const handleRunBuilder = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeBuilderSubmission();
  };

  const runScenario = async (preset: 'frozen' | 'rolling') => {
    applyPreset(preset === 'frozen' ? 'allowed' : 'rolling');
    const submitSeq = builderInputSeqRef.current;
    const evt = await onRunProbe(preset);
    if (builderInputSeqRef.current !== submitSeq) return;
    setTestAmount(formatXlmInputExact(evt.amountXlm));
    setTestResult(evt);
  };

  const handleCopyQuickstart = async () => {
    const snippet = 'npm install && npm run demo:judge';
    try {
      await navigator.clipboard.writeText(snippet);
      setCopiedQuickstart(true);
      window.setTimeout(() => setCopiedQuickstart(false), 1800);
    } catch {
      setCopiedQuickstart(false);
    }
  };

  const resultTxUrl = stellarTxUrl(testResult?.txHash);
  const sandbox = state.mode === 'preview' || (state.mode === 'edge-rpc' && isSandboxOverlayActive());
  const willRunLocalCheck = sandbox || (testMethod !== 'transfer' && !state.enforcePreview);

  return (
    <section className="policy-layout" aria-label="Policy Rules and Custom Sandbox">
      <MerchantBuilder />
      <form className="policy-editor-pane" onSubmit={handleSubmitPolicy} noValidate>
        <div className="pane-header">
          <h2 className="pane-title">Edit Spend Policy</h2>
          <div className="utility-bar" role="group" aria-label="Policy utilities">
            <button
              type="button"
              className="utility-link"
              onClick={handleUndoClick}
              disabled={!canUndoPolicy || busyAction !== null}
            >
              Undo
            </button>
            <button type="button" className="utility-link" onClick={handleResetDefaults}>
              Reset
            </button>
            <button type="button" className="utility-link" onClick={handleAutoFix}>
              Auto-Fix
            </button>
            <button type="button" className="utility-link" onClick={handleExportPolicyJson}>
              Export JSON
            </button>
          </div>
        </div>

        <p className="policy-context">{state.mode === 'signed' && state.signingEnabled
          ? 'Changes apply to the Stellar Testnet policy.'
          : 'Overrides apply to the local sandbox. The deployed contract stays unchanged.'}</p>
        <div className="field-grid-3">
          <div className="form-field">
            <label htmlFor="policy-max-tx" className="field-label">
              Max per-tx (XLM)
            </label>
            <input
              id="policy-max-tx"
              type="text"
              inputMode="decimal"
              className="text-input tabular-val"
              value={maxPerTx}
              onChange={(e) => {
                setMaxPerTx(e.target.value);
                setPolicyError(null);
                setPolicySavedNotice(null);
              }}
            />
          </div>

          <div className="form-field">
            <label htmlFor="policy-rolling-cap" className="field-label">
              Rolling window cap (XLM)
            </label>
            <input
              id="policy-rolling-cap"
              type="text"
              inputMode="decimal"
              className="text-input tabular-val"
              value={rollingCap}
              onChange={(e) => {
                setRollingCap(e.target.value);
                setPolicyError(null);
                setPolicySavedNotice(null);
              }}
            />
          </div>

          <div className="form-field">
            <label htmlFor="policy-period" className="field-label">
              Window (ledgers, fixed)
            </label>
            <input
              id="policy-period"
              type="number"
              className="text-input tabular-val"
              value={periodLedgers}
              readOnly
              title="Immutable after install so expired rolling buckets stay consistent."
            />
          </div>
        </div>

        <div className="merchant-editor">
          <div className="field-label-row">
            <span className="field-label">Allowed merchants (G/C/M/W Stellar strkey)</span>
            <span className="mono-meta">{merchants.length} active</span>
          </div>

          <ul className="merchant-manage-list">
            {merchants.map((merchant) => (
              <li key={merchant.id} className="merchant-manage-row">
                <div className="merchant-manage-info">
                  <span className="merchant-name">{merchant.label}</span>
                  <span className="mono-meta" title={merchant.address}>
                    {truncateAddress(merchant.address, 8, 6)}
                  </span>
                </div>
                <button
                  type="button"
                  className="text-action-btn"
                  onClick={() => handleRemoveMerchant(merchant.id)}
                  disabled={merchants.length <= 1}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>

          <div className="add-merchant-row">
            <input
              type="text"
              className="text-input"
              placeholder="Merchant name"
              aria-label="New merchant name"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
            />
            <input
              type="text"
              className="text-input mono-input"
              placeholder="G…, C…, M…, or W… Stellar address"
              aria-label="New merchant Stellar address"
              value={newAddress}
              onChange={(e) => setNewAddress(e.target.value)}
            />
            <button type="button" className="btn btn-outline" onClick={handleAddMerchant}>
              Add
            </button>
          </div>
        </div>

        {policyError && (
          <p className="field-error" role="alert">
            {policyError}
          </p>
        )}
        {policySavedNotice && !policyError && (
          <p className="field-success" role="status">
            {policySavedNotice}
          </p>
        )}

        <div className="pane-footer-actions">
          <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
            {busyAction === 'policy'
              ? 'Applying policy…'
              : state.mode === 'signed' && state.signingEnabled
                ? 'Update Policy On-Chain'
                : 'Apply Local Policy Override'}
          </button>
          <button type="button" className="btn btn-outline" onClick={onNavigateArena}>
            View in Live Arena
          </button>
        </div>
      </form>

      <div className="policy-sandbox-pane">
        <form className="sandbox-block" onSubmit={handleRunBuilder} noValidate>
          <div className="pane-header">
            <h2 className="pane-title">Live Soroban Preview Builder</h2>
          </div>

          <p className="policy-context">{willRunLocalCheck
            ? 'This check uses local policy rules.'
            : state.mode === 'signed' && state.signingEnabled
              ? 'Signed Testnet mode is enabled.'
              : 'Preview a call against the deployed policy without moving funds.'}</p>
          <div className="preset-strip" role="group" aria-label="Test payment presets">
            <button type="button" className="preset-chip" onClick={() => applyPreset('allowed')}>
              Allowed {formatXlm(DEFAULT_CHARGE_XLM)}
            </button>
            <button type="button" className="preset-chip" disabled={busyAction !== null} onClick={() => void runScenario('frozen')}>
              Frozen #4101{!state.frozen || sandbox ? ' (local)' : ''}
            </button>
            <button type="button" className="preset-chip" onClick={() => applyPreset('rogue')}>
              Rogue Drain #4102
            </button>
            <button type="button" className="preset-chip" onClick={() => applyPreset('pertx')}>
              Over Cap #4103
            </button>
            <button type="button" className="preset-chip" onClick={() => applyPreset('rolling')}>
              Rolling Cap #4104
            </button>
            <button type="button" className="preset-chip" onClick={() => applyPreset('approve')}>
              Approve #4105
            </button>
            <button type="button" className="preset-chip" onClick={() => applyPreset('transfer_from')}>
              Transfer from #4105
            </button>
          </div>

          {rollingConditionNote && (
            <div className="condition-note-box" role="status">
              <p className="condition-note-text">{rollingConditionNote}</p>
              <button
                type="button"
                className="btn btn-outline"
                disabled={busyAction !== null}
                onClick={() => void runScenario('rolling')}
              >
                Local #4104 Demo (0 RPC)
              </button>
            </div>
          )}

          <div className="field-grid-2">
            <div className="form-field">
              <label htmlFor="builder-amount" className="field-label">
                Amount (XLM, up to 7 decimals)
              </label>
              <input
                id="builder-amount"
                type="text"
                inputMode="decimal"
                className="text-input tabular-val"
                value={testAmount}
                onChange={(e) => {
                  setTestAmount(e.target.value);
                  clearBuilderFeedback();
                }}
              />
            </div>

            <div className="form-field">
              <label htmlFor="builder-method" className="field-label">
                Token invocation
              </label>
              <select
                id="builder-method"
                className="text-input"
                value={testMethod}
                onChange={(e) => {
                  setTestMethod(e.target.value as CallMethod);
                  clearBuilderFeedback();
                }}
              >
                <option value="transfer">transfer</option>
                <option value="approve">approve (#4105)</option>
                <option value="transfer_from">transfer_from (#4105)</option>
                <option value="burn">burn (#4105)</option>
              </select>
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="builder-destination" className="field-label">
              Destination address
            </label>
            <input
              id="builder-destination"
              type="text"
              className="text-input mono-input"
              value={testDestination}
              onChange={(e) => {
                setTestDestination(e.target.value);
                clearBuilderFeedback();
              }}
            />
          </div>

          <div className="form-field">
            <label htmlFor="builder-label" className="field-label">
              Merchant label
            </label>
            <input
              id="builder-label"
              type="text"
              className="text-input"
              value={testMerchantLabel}
              onChange={(e) => {
                setTestMerchantLabel(e.target.value);
                clearBuilderFeedback();
              }}
            />
          </div>

          {builderError && (
            <p className="field-error" role="alert">
              {builderError}
            </p>
          )}

          <button type="submit" className="btn btn-charcoal btn-full" disabled={busyAction !== null}>
            {busyAction === 'custom'
              ? 'Simulating on Soroban Testnet…'
              : willRunLocalCheck
                ? 'Run Local Policy Check (0 RPC calls)'
                : testMethod === 'transfer'
                   ? 'Simulate via Soroban preview()'
                   : 'Simulate via Soroban enforce()'}
          </button>

          {testResult && (
            <div
              className={`verdict-box ${
                testResult.verdict === 'unavailable'
                  ? 'verdict-box-unavailable'
                  : testResult.verdict === 'settled' ||
                      testResult.verdict === 'preview_allowed' ||
                      testResult.verdict === 'local_allowed'
                    ? 'verdict-box-green'
                    : 'verdict-box-crimson'
              }`}
              role={testResult.verdict === 'unavailable' ? 'alert' : 'status'}
              aria-live="polite"
            >
              <div className="verdict-head">
                {testResult.verdict === 'settled' ||
                testResult.verdict === 'preview_allowed' ||
                testResult.verdict === 'local_allowed' ? (
                  <CheckCircleIcon />
                ) : (
                  <ShieldBlockIcon />
                )}
                <span>{resultHeadline(testResult)}</span>
              </div>
              <div className="verdict-sub verdict-sub-stack">
                {testResult.verdict === 'unavailable' ? (
                  <>
                    <span className="mono-meta">
                      {testResult.errorName || 'RPC preview unavailable'} (0.00 XLM moved)
                    </span>
                    <button
                      type="button"
                      className="inline-trigger"
                      onClick={() => {
                        void executeBuilderSubmission();
                      }}
                      disabled={busyAction !== null}
                    >
                      Retry preview
                    </button>
                  </>
                ) : testResult.verdict === 'settled' ||
                  testResult.verdict === 'preview_allowed' ||
                  testResult.verdict === 'local_allowed' ? (
                  resultTxUrl && testResult.txHash && testResult.provenance === 'on_chain_tx' ? (
                    <a
                      href={resultTxUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="tx-proof-link"
                    >
                      <span className="mono-meta">
                        On-Chain Tx {truncateAddress(testResult.txHash, 6, 4)}
                      </span>
                      <ExternalLinkIcon />
                    </a>
                  ) : (
                    <span className="mono-meta">
                      {testResult.executionNote || `${provenanceLabel(testResult.provenance)} (0.00 XLM moved)`}
                    </span>
                  )
                ) : (
                  <>
                    <span className="mono-meta">
                      {testResult.errorName} (0.00 XLM moved)
                    </span>
                    <span className="mono-meta">
                      {testResult.executionNote || provenanceLabel(testResult.provenance)}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}
        </form>

        <div className="quickstart-box">
          <div className="quickstart-head">
            <span className="field-label">60s judge verification CLI (zero keys required)</span>
            <button
              type="button"
              className="icon-copy-btn"
              onClick={handleCopyQuickstart}
            >
              <CopyIcon />
              <span>{copiedQuickstart ? 'Copied' : 'Copy command'}</span>
            </button>
          </div>
          <pre className="code-snippet">
            <code>npm install &amp;&amp; npm run demo:judge</code>
          </pre>
        </div>
      </div>
    </section>
  );
}
