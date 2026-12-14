import { useEffect, useState } from 'react';
import type {
  AuditEvent,
  CallMethod,
  ChargePayload,
  MerchantEntry,
  OrbitCapState,
  PolicyConfig,
} from '../types';
import {
  DEFAULT_CHARGE_XLM,
  DEFAULT_POLICY,
  EDGE_SIMULATION_NOTICE,
  formatXlm,
  stellarTxUrl,
  truncateAddress,
} from '../api';
import { CheckCircleIcon, CopyIcon, ExternalLinkIcon, ShieldBlockIcon } from './Icons';

interface PolicyRulesViewProps {
  state: OrbitCapState;
  busyAction: string | null;
  canUndoPolicy: boolean;
  onApplyPolicy: (nextPolicy: PolicyConfig) => Promise<void>;
  onUndoPolicy: () => void;
  onRunCustomCharge: (payload: ChargePayload, asAttack: boolean) => Promise<AuditEvent>;
  onNavigateArena: () => void;
}

export function PolicyRulesView({
  state,
  busyAction,
  canUndoPolicy,
  onApplyPolicy,
  onUndoPolicy,
  onRunCustomCharge,
  onNavigateArena,
}: PolicyRulesViewProps) {
  const [maxPerTx, setMaxPerTx] = useState(state.policy.maxPerTxXlm.toFixed(2));
  const [rollingCap, setRollingCap] = useState(state.policy.rollingCapXlm.toFixed(2));
  const [periodLedgers, setPeriodLedgers] = useState(String(state.policy.periodLedgers));
  const [merchants, setMerchants] = useState<MerchantEntry[]>(state.policy.allowedMerchants);

  const [newLabel, setNewLabel] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySavedNotice, setPolicySavedNotice] = useState<string | null>(null);

  const [testAmount, setTestAmount] = useState(DEFAULT_CHARGE_XLM.toFixed(2));
  const [testDestination, setTestDestination] = useState(state.rogueAddress);
  const [testMerchantLabel, setTestMerchantLabel] = useState('Unlisted Rogue');
  const [testMethod, setTestMethod] = useState<CallMethod>('transfer');
  const [testResult, setTestResult] = useState<AuditEvent | null>(null);
  const [copiedQuickstart, setCopiedQuickstart] = useState(false);

  useEffect(() => {
    setMaxPerTx(state.policy.maxPerTxXlm.toFixed(2));
    setRollingCap(state.policy.rollingCapXlm.toFixed(2));
    setPeriodLedgers(String(state.policy.periodLedgers));
    setMerchants(state.policy.allowedMerchants);
  }, [state.policy]);

  const handleAddMerchant = () => {
    const label = newLabel.trim();
    const address = newAddress.trim().toUpperCase();
    if (!label) {
      setPolicyError('Enter a merchant label before adding.');
      return;
    }
    if (!/^[WMGC][A-Z2-7]{55,68}$/.test(address)) {
      setPolicyError('Merchant address must be a valid Stellar strkey starting with G, C, M, or W.');
      return;
    }
    if (merchants.some((m) => m.address.toUpperCase() === address)) {
      setPolicyError('That merchant address is already on the allowlist.');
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
  };

  const handleRemoveMerchant = (id: string) => {
    setMerchants((prev) => prev.filter((m) => m.id !== id));
  };

  const handleResetDefaults = () => {
    setMaxPerTx(DEFAULT_POLICY.maxPerTxXlm.toFixed(2));
    setRollingCap(DEFAULT_POLICY.rollingCapXlm.toFixed(2));
    setPeriodLedgers(String(state.policy.periodLedgers));
    setMerchants(structuredClone(DEFAULT_POLICY.allowedMerchants));
    setPolicyError(null);
    setPolicySavedNotice('Restored default Testnet spend guardrails.');
  };

  const handleAutoFix = () => {
    const parsedPerTx = Number(maxPerTx);
    const safePerTx =
      Number.isFinite(parsedPerTx) && parsedPerTx > 0 ? Math.min(parsedPerTx, 2.5) : 0.5;
    const parsedRolling = Number(rollingCap);
    const safeRolling =
      Number.isFinite(parsedRolling) && parsedRolling >= safePerTx ? parsedRolling : safePerTx * 10;
    const safeMerchants =
      merchants.length > 0 ? merchants : structuredClone(DEFAULT_POLICY.allowedMerchants);

    setMaxPerTx(safePerTx.toFixed(2));
    setRollingCap(safeRolling.toFixed(2));
    setPeriodLedgers(String(state.policy.periodLedgers));
    setMerchants(safeMerchants);
    setPolicyError(null);
    setPolicySavedNotice('Normalized limits so rolling cap and allowlist stay valid.');
  };

  const handleExportPolicyJson = () => {
    const payload: PolicyConfig = {
      maxPerTxXlm: Number(maxPerTx) || DEFAULT_POLICY.maxPerTxXlm,
      rollingCapXlm: Number(rollingCap) || DEFAULT_POLICY.rollingCapXlm,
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
    const parsedPerTx = Number(maxPerTx);
    const parsedRolling = Number(rollingCap);

    if (!Number.isFinite(parsedPerTx) || parsedPerTx <= 0) {
      setPolicyError('Max per-tx must be greater than 0 XLM.');
      return;
    }
    if (!Number.isFinite(parsedRolling) || parsedRolling < parsedPerTx) {
      setPolicyError('Rolling window cap must be at least Max per-tx.');
      return;
    }
    if (merchants.length === 0) {
      setPolicyError('Allowlist requires at least one merchant address.');
      return;
    }

    setPolicyError(null);
    await onApplyPolicy({
      maxPerTxXlm: Number(parsedPerTx.toFixed(7)),
      rollingCapXlm: Number(parsedRolling.toFixed(7)),
      periodLedgers: state.policy.periodLedgers,
      allowedMerchants: merchants,
    });
    setPolicySavedNotice(
      state.mode === 'signed'
        ? 'Spend policy updated on Stellar Testnet.'
        : EDGE_SIMULATION_NOTICE
    );
  };

  const applyPreset = (preset: 'allowed' | 'rogue' | 'pertx' | 'rolling' | 'method') => {
    const primary = merchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];
    if (preset === 'allowed') {
      setTestAmount(DEFAULT_CHARGE_XLM.toFixed(2));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('transfer');
    } else if (preset === 'rogue') {
      setTestAmount(DEFAULT_CHARGE_XLM.toFixed(2));
      setTestDestination(state.rogueAddress);
      setTestMerchantLabel('Unlisted Rogue');
      setTestMethod('transfer');
    } else if (preset === 'pertx') {
      setTestAmount((state.policy.maxPerTxXlm + 0.01).toFixed(2));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('transfer');
    } else if (preset === 'rolling') {
      const triggerAmount = Math.max(state.remainingXlm + 0.1, state.policy.rollingCapXlm + 0.1);
      setTestAmount(triggerAmount.toFixed(2));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('transfer');
    } else {
      setTestAmount(DEFAULT_CHARGE_XLM.toFixed(2));
      setTestDestination(primary.address);
      setTestMerchantLabel(primary.label);
      setTestMethod('approve');
    }
  };

  const handleRunBuilder = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(testAmount);
    if (!Number.isFinite(amount) || amount <= 0) return;
    const isAllowedDest = state.policy.allowedMerchants.some(
      (m) => m.address.toUpperCase() === testDestination.trim().toUpperCase()
    );
    const asAttack =
      !isAllowedDest ||
      testMethod !== 'transfer' ||
      amount > state.policy.maxPerTxXlm ||
      state.rollingSpentXlm + amount > state.policy.rollingCapXlm;

    const event = await onRunCustomCharge(
      {
        amountXlm: Number(amount.toFixed(7)),
        destination: testDestination.trim(),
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
    setTestResult(event);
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

  return (
    <section className="policy-layout" aria-label="Policy Rules and Custom Sandbox">
      <form className="policy-editor-pane" onSubmit={handleSubmitPolicy} noValidate>
        <div className="pane-header">
          <h2 className="pane-title">Edit Spend Policy</h2>
          <div className="utility-bar" role="group" aria-label="Policy utilities">
            <button
              type="button"
              className="utility-link"
              onClick={onUndoPolicy}
              disabled={!canUndoPolicy}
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

        <div className="field-grid-3">
          <div className="form-field">
            <label htmlFor="policy-max-tx" className="field-label">
              Max per-tx (XLM)
            </label>
            <input
              id="policy-max-tx"
              type="number"
              step="0.1"
              min="0.01"
              className="text-input tabular-val"
              value={maxPerTx}
              onChange={(e) => setMaxPerTx(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor="policy-rolling-cap" className="field-label">
              Rolling window cap (XLM)
            </label>
            <input
              id="policy-rolling-cap"
              type="number"
              step="0.5"
              min="0.1"
              className="text-input tabular-val"
              value={rollingCap}
              onChange={(e) => setRollingCap(e.target.value)}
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
              : state.mode === 'signed'
                ? 'Update Policy On-Chain'
                : 'Simulate Policy Update'}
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

          <div className="preset-strip" role="group" aria-label="Test payment presets">
            <button type="button" className="preset-chip" onClick={() => applyPreset('allowed')}>
              Allowed {formatXlm(DEFAULT_CHARGE_XLM)}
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
            <button type="button" className="preset-chip" onClick={() => applyPreset('method')}>
              Approve #4105
            </button>
          </div>

          <div className="field-grid-2">
            <div className="form-field">
              <label htmlFor="builder-amount" className="field-label">
                Amount (XLM)
              </label>
              <input
                id="builder-amount"
                type="number"
                step="0.05"
                min="0.0000001"
                className="text-input tabular-val"
                value={testAmount}
                onChange={(e) => setTestAmount(e.target.value)}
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
                onChange={(e) => setTestMethod(e.target.value as CallMethod)}
              >
                <option value="transfer">transfer (allowed by policy)</option>
                <option value="approve">approve (blocked #4105)</option>
                <option value="transfer_from">transfer_from (blocked #4105)</option>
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
              onChange={(e) => setTestDestination(e.target.value)}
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
              onChange={(e) => setTestMerchantLabel(e.target.value)}
            />
          </div>

          <button type="submit" className="btn btn-charcoal btn-full" disabled={busyAction !== null}>
            {busyAction === 'custom'
              ? 'Simulating on Soroban Testnet…'
              : 'Simulate via Soroban preview()'}
          </button>

          {testResult && (
            <div
              className={`verdict-box ${
                testResult.verdict === 'settled' ? 'verdict-box-green' : 'verdict-box-crimson'
              }`}
              role="status"
              aria-live="polite"
            >
              <div className="verdict-head">
                {testResult.verdict === 'settled' ? <CheckCircleIcon /> : <ShieldBlockIcon />}
                <span>
                  {testResult.verdict === 'settled'
                    ? `Allowed (${formatXlm(testResult.amountXlm)})`
                    : `Blocked on-chain (${testResult.errorCode || '#4102'})`}
                </span>
              </div>
              <div className="verdict-sub verdict-sub-stack">
                {testResult.verdict === 'settled' ? (
                  resultTxUrl && testResult.txHash ? (
                    <a
                      href={resultTxUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="tx-proof-link"
                    >
                      <span className="mono-meta">
                        tx {truncateAddress(testResult.txHash, 6, 4)}
                      </span>
                      <ExternalLinkIcon />
                    </a>
                  ) : (
                    <span className="mono-meta">
                      {testResult.executionNote || 'Live Soroban RPC simulation'} (Ledger #
                      {testResult.ledger.toLocaleString()})
                    </span>
                  )
                ) : (
                  <>
                    <span className="mono-meta">
                      {testResult.errorName} (0.00 XLM moved)
                    </span>
                    <span className="mono-meta">
                      {testResult.executionNote || 'Live Soroban RPC simulation'}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}
        </form>

        <div className="quickstart-box">
          <div className="quickstart-head">
            <span className="field-label">60s judge verification CLI</span>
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
            <code>npm run demo:judge</code>
          </pre>
        </div>
      </div>
    </section>
  );
}
