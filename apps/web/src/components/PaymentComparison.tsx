import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CHARGE_STROOPS,
  ROGUE_DESTINATION,
  TESTNET_MERCHANT,
  runCustomProbe,
  stellarTxUrl,
  truncateAddress,
} from '../api';
import { comparisonFrom, type Report } from '../evidence';
import type { AuditEvent, ComparisonScenario, OrbitCapState } from '../types';
import { CheckCircleIcon, CopyIcon, ExternalLinkIcon, LockIcon, ShieldBlockIcon } from './Icons';

interface PaymentComparisonProps {
  state: OrbitCapState;
  report: Report | null;
  verifying: boolean;
  onOpenProofGuard: () => void;
  baselineMode: boolean;
  onToggleBaseline: (next: boolean) => void;
  focusTrigger: number;
}

const SCENARIO_TABS: Array<{ id: ComparisonScenario; label: string }> = [
  { id: 'same-payment', label: 'Same payment' },
  { id: 'change-recipient', label: 'Change recipient' },
  { id: 'add-one-stroop', label: 'Add one stroop' },
  { id: 'ask-approval', label: 'Ask for approval' },
];

interface LivePreviewSlot {
  loading: boolean;
  event: AuditEvent | null;
}

export function PaymentComparison({
  state,
  report,
  verifying,
  onOpenProofGuard,
  baselineMode,
  onToggleBaseline,
  focusTrigger,
}: PaymentComparisonProps) {
  const [scenario, setScenario] = useState<ComparisonScenario>('same-payment');
  const [copiedHash, setCopiedHash] = useState<string | null>(null);
  const [staleTick, setStaleTick] = useState(0);
  const [stroopLeft, setStroopLeft] = useState<LivePreviewSlot>({ loading: false, event: null });
  const [stroopRight, setStroopRight] = useState<LivePreviewSlot>({ loading: false, event: null });
  const [approvalSlot, setApprovalSlot] = useState<LivePreviewSlot>({ loading: false, event: null });

  const sectionRef = useRef<HTMLElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);

  // Immediately clear green/RPC now indicators when report.validUntil expires.
  useEffect(() => {
    if (!report?.validUntil) return;
    const msLeft = Date.parse(report.validUntil) - Date.now();
    if (msLeft <= 0) {
      setStaleTick((t) => t + 1);
      return;
    }
    const timer = window.setTimeout(() => setStaleTick((t) => t + 1), Math.min(msLeft + 50, 65_000));
    return () => window.clearTimeout(timer);
  }, [report, staleTick]);

  const effectiveReport = verifying ? null : report;
  const nowMs = staleTick >= 0 ? Date.now() : Date.now();
  const summary = comparisonFrom(effectiveReport, scenario, nowMs);
  const { allowed, freeze, postFreeze, unfreeze, rogue, over } = summary.rows;
  const primaryMerchant = state.policy.allowedMerchants[0]?.address ?? TESTNET_MERCHANT;

  const allowedConfirmed =
    !verifying &&
    !summary.stale &&
    allowed.checked &&
    allowed.status === 'SUCCESS' &&
    allowed.cfoSignature === true &&
    allowed.agentSignature === true;
  const freezeConfirmed =
    !verifying &&
    !summary.stale &&
    freeze.checked &&
    freeze.status === 'SUCCESS' &&
    freeze.cfoSignature === true;
  const postFreezeConfirmed =
    !verifying &&
    !summary.stale &&
    postFreeze.checked &&
    postFreeze.status === 'FAILED' &&
    postFreeze.code === 4101 &&
    postFreeze.agentSignature === true;
  const unfreezeConfirmed =
    !verifying &&
    !summary.stale &&
    unfreeze.checked &&
    unfreeze.status === 'SUCCESS' &&
    unfreeze.cfoSignature === true;
  const rogueConfirmed =
    !verifying &&
    !summary.stale &&
    rogue.checked &&
    rogue.status === 'FAILED' &&
    rogue.code === 4102 &&
    rogue.agentSignature === true;

  useEffect(() => {
    if (focusTrigger > 0) {
      setScenario('same-payment');
      onToggleBaseline(false);
      sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [focusTrigger, onToggleBaseline]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Reset live preview slots whenever policy, freeze, or scenario changes to prevent stale verdicts.
  const runScenarioPreviews = useCallback(
    async (target: ComparisonScenario) => {
      abortRef.current?.abort();
      reqIdRef.current += 1;
      const myReqId = reqIdRef.current;

      setStroopLeft({ loading: false, event: null });
      setStroopRight({ loading: false, event: null });
      setApprovalSlot({ loading: false, event: null });

      if (target !== 'add-one-stroop' && target !== 'ask-approval') return;

      const controller = new AbortController();
      abortRef.current = controller;

      if (target === 'add-one-stroop') {
        setStroopLeft({ loading: true, event: null });
        setStroopRight({ loading: true, event: null });
        try {
          const [leftRes, rightRes] = await Promise.all([
            runCustomProbe(
              state,
              {
                endpoint: 'Per-tx cap boundary (0.5000000 XLM)',
                merchantLabel: 'Approved Oracle',
                destination: primaryMerchant,
                amountXlm: 0.5,
                amountStroops: '5000000',
                amountInput: '0.5000000',
                method: 'transfer',
              },
              false,
              controller.signal
            ),
            runCustomProbe(
              state,
              {
                endpoint: 'Per-tx cap +1 stroop (0.5000001 XLM)',
                merchantLabel: 'Approved Oracle',
                destination: primaryMerchant,
                amountXlm: 0.5000001,
                amountStroops: '5000001',
                amountInput: '0.5000001',
                method: 'transfer',
              },
              true,
              controller.signal
            ),
          ]);
          if (reqIdRef.current !== myReqId || controller.signal.aborted) return;
          setStroopLeft({ loading: false, event: leftRes.event });
          setStroopRight({ loading: false, event: rightRes.event });
        } catch {
          if (reqIdRef.current !== myReqId || controller.signal.aborted) return;
          setStroopLeft({ loading: false, event: null });
          setStroopRight({ loading: false, event: null });
        }
      } else if (target === 'ask-approval') {
        setApprovalSlot({ loading: true, event: null });
        try {
          const res = await runCustomProbe(
            state,
            {
              endpoint: 'SAC approve() context',
              merchantLabel: 'Approved Oracle',
              destination: primaryMerchant,
              amountXlm: 0.1,
              amountStroops: DEFAULT_CHARGE_STROOPS,
              method: 'approve',
            },
            true,
            controller.signal
          );
          if (reqIdRef.current !== myReqId || controller.signal.aborted) return;
          setApprovalSlot({ loading: false, event: res.event });
        } catch {
          if (reqIdRef.current !== myReqId || controller.signal.aborted) return;
          setApprovalSlot({ loading: false, event: null });
        }
      }
    },
    [state, primaryMerchant]
  );

  const handleSelectScenario = (next: ComparisonScenario) => {
    setScenario(next);
    void runScenarioPreviews(next);
  };

  const handleResetView = () => {
    abortRef.current?.abort();
    reqIdRef.current += 1;
    setScenario('same-payment');
    onToggleBaseline(false);
    setStroopLeft({ loading: false, event: null });
    setStroopRight({ loading: false, event: null });
    setApprovalSlot({ loading: false, event: null });
  };

  const copyText = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedHash(value);
      window.setTimeout(() => setCopiedHash((prev) => (prev === value ? null : prev)), 1600);
    } catch {
      setCopiedHash(null);
    }
  };

  return (
    <section
      ref={sectionRef}
      className="compare-stage"
      aria-label="Compare the same payment before and after policy enforcement"
    >
      <div className="compare-head">
        <div className="compare-title-block">
          <h2 className="compare-title">Same payment, different decision</h2>
          <p className="compare-subtitle">Published Testnet deployment ({state.manifestId ?? 'testnet-6248300'})</p>
        </div>

        <div className="compare-mode-controls" role="group" aria-label="Policy view mode">
          <button
            type="button"
            className={`switch-btn ${!baselineMode ? 'is-active' : ''}`}
            aria-pressed={!baselineMode}
            onClick={() => onToggleBaseline(false)}
          >
            With OrbitCap policy
          </button>
          <button
            type="button"
            className={`switch-btn ${baselineMode ? 'is-active' : ''}`}
            aria-pressed={baselineMode}
            onClick={() => onToggleBaseline(true)}
          >
            Without the policy
          </button>
          <button type="button" className="inline-trigger" onClick={handleResetView}>
            Reset
          </button>
        </div>
      </div>

      <div className="compare-scenario-bar" role="tablist" aria-label="Payment comparison scenarios">
        {SCENARIO_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={scenario === tab.id}
            className={`scenario-tab ${scenario === tab.id ? 'is-active' : ''}`}
            onClick={() => handleSelectScenario(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {baselineMode ? (
        <div className="compare-hypothetical" role="status" aria-live="polite">
          <div className="compare-hypo-row">
            <span className="compare-hypo-badge">No policy check · hypothetical</span>
            <span className="mono-meta">
              {scenario === 'ask-approval'
                ? 'Allowance requested (0.10 XLM)'
                : scenario === 'add-one-stroop'
                  ? 'Requested 0.5000001 XLM'
                  : 'Requested 0.10 XLM'}
            </span>
          </div>
          <p className="compare-hypo-note">
            Without an on-chain policy guard, a valid agent signature is evaluated only against basic account signer
            rules. OrbitCap does not simulate or claim actual settlement, fund drain, or savings on an unprotected
            account.
          </p>
        </div>
      ) : scenario === 'same-payment' ? (
        <div className="compare-body" aria-live="polite">
          <div className="compare-instruction-bar">
            <div className="compare-field">
              <span className="compare-field-label">Recipient</span>
              <span className="compare-field-val">
                Approved Oracle{' '}
                <span className="mono-meta" title={TESTNET_MERCHANT}>
                  {truncateAddress(TESTNET_MERCHANT, 6, 4)}
                </span>
              </span>
            </div>
            <div className="compare-field">
              <span className="compare-field-label">Amount</span>
              <span className="compare-field-val tabular-val">0.10 XLM (1,000,000 stroops)</span>
            </div>
            <div className="compare-field compare-field-root">
              <span className="compare-field-label">Invocation root SHA-256</span>
              <div className="compare-root-line">
                <span className="mono-meta" title={summary.allowedRootHash ?? 'Run Verify chain proofs to compute'}>
                  {summary.allowedRootHash
                    ? truncateAddress(summary.allowedRootHash, 10, 8)
                    : verifying
                      ? 'Computing from XDR…'
                      : 'Click Verify chain proofs'}
                </span>
                {summary.allowedRootHash && (
                  <button
                    type="button"
                    className="icon-copy-btn"
                    onClick={() => void copyText(summary.allowedRootHash!)}
                    aria-label="Copy invocation root SHA-256"
                  >
                    <CopyIcon />
                    <span>{copiedHash === summary.allowedRootHash ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
                {summary.sameRootVerified ? (
                  <span className="root-match-tag">Exact root byte match · 2/2 signatures valid</span>
                ) : (
                  <button type="button" className="inline-trigger" onClick={onOpenProofGuard}>
                    Verify root bytes
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="compare-timeline" role="list" aria-label="Four-step recorded ledger sequence">
            {[
              {
                row: allowed,
                slotClass: 'timeline-card-before',
                step: '1. Before freeze',
                outcome: verifying
                  ? 'Checking payment proof…'
                  : summary.stale
                    ? 'Stale · recheck required'
                    : allowedConfirmed
                      ? '0.10 XLM settled'
                      : allowed.checked
                        ? 'Payment record unconfirmed'
                        : 'Manifest record · 0.10 XLM (unchecked)',
                sub: verifying
                  ? 'Verifying CFO & V2 agent signatures and ledger result…'
                  : summary.stale
                    ? 'Snapshot expired · recheck to refresh live state'
                    : allowedConfirmed
                      ? 'Agent V2 + CFO signatures valid · SAC transfer committed'
                      : allowed.checked
                        ? 'Signature or event check incomplete'
                        : 'Raw manifest record · click Verify chain proofs to check',
                tone: allowedConfirmed ? 'is-pass' : 'is-unchecked',
              },
              {
                row: freeze,
                slotClass: 'timeline-card-freeze',
                step: '2. CFO 1-tx kill switch',
                outcome: verifying
                  ? 'Checking freeze proof…'
                  : summary.stale
                    ? 'Stale · recheck required'
                    : freezeConfirmed
                      ? 'freeze_agent()'
                      : 'Manifest record · freeze_agent() (unchecked)',
                sub: verifying
                  ? 'Verifying CFO source-account signature…'
                  : summary.stale
                    ? 'Snapshot expired · recheck to refresh live state'
                    : freezeConfirmed
                      ? 'Source-account auth valid · policy.frozen false -> true'
                      : 'Raw manifest record · click Verify chain proofs to check',
                tone: freezeConfirmed ? 'is-neutral' : 'is-unchecked',
              },
              {
                row: postFreeze,
                slotClass: 'timeline-card-after',
                step: '3. After freeze',
                outcome: verifying
                  ? 'Checking post-freeze proof…'
                  : summary.stale
                    ? 'Stale · recheck required'
                    : postFreezeConfirmed
                      ? 'Blocked · #4101 AgentFrozen'
                      : postFreeze.checked
                        ? postFreeze.status === 'FAILED'
                          ? 'Failed · reason unconfirmed'
                          : 'Post-freeze record unconfirmed'
                        : 'Manifest record · #4101 (unchecked)',
                sub: verifying
                  ? 'Verifying V2 agent signature and refusal diagnostic…'
                  : summary.stale
                    ? 'Snapshot expired · recheck to refresh live state'
                    : postFreezeConfirmed
                      ? 'Valid agent signature · 0 XLM transferred (network fee separate)'
                      : postFreeze.checked
                        ? 'Signature or diagnostic trace incomplete'
                        : 'Raw manifest record · click Verify chain proofs to check',
                tone: postFreezeConfirmed ? 'is-block' : 'is-unchecked',
              },
              {
                row: unfreeze,
                slotClass: 'timeline-card-unfreeze',
                step: '4. CFO restore',
                outcome: verifying
                  ? 'Checking unfreeze proof…'
                  : summary.stale
                    ? 'Stale · recheck required'
                    : unfreezeConfirmed
                      ? 'unfreeze_agent()'
                      : 'Manifest record · unfreeze_agent() (unchecked)',
                sub: verifying
                  ? 'Verifying CFO source-account signature…'
                  : summary.stale
                    ? 'Snapshot expired · recheck to refresh live state'
                    : unfreezeConfirmed
                      ? 'Source-account auth valid · policy.frozen true -> false'
                      : 'Raw manifest record · click Verify chain proofs to check',
                tone: unfreezeConfirmed ? 'is-neutral' : 'is-unchecked',
              },
            ].map((item) => (
              <article
                key={item.row.key}
                role="listitem"
                className={`timeline-card ${item.slotClass} ${item.tone}`}
              >
                <div className="timeline-card-head">
                  <span className="timeline-step">{item.step}</span>
                  <span className="mono-meta tabular-val">#{item.row.ledger}</span>
                </div>
                <div className="timeline-verdict">
                  {item.tone === 'is-pass' ? (
                    <CheckCircleIcon />
                  ) : item.tone === 'is-block' ? (
                    <ShieldBlockIcon />
                  ) : item.tone === 'is-neutral' ? (
                    <LockIcon />
                  ) : null}
                  <span>{item.outcome}</span>
                </div>
                <p className="timeline-sub">{item.sub}</p>
                <div className="timeline-meta">
                  <span className="mono-meta">
                    {verifying ? 'Checking…' : item.row.originLabel}
                  </span>
                  <a
                    href={stellarTxUrl(item.row.hash) ?? undefined}
                    target="_blank"
                    rel="noreferrer"
                    className="tx-proof-link"
                    title={item.row.hash}
                  >
                    <span className="mono-meta">{truncateAddress(item.row.hash, 6, 4)}</span>
                    <ExternalLinkIcon />
                  </a>
                </div>
              </article>
            ))}
          </div>

          <details className="compare-details">
            <summary>Inspect both invocation roots, nonces, and distinct transaction hashes</summary>
            <div className="compare-diff-grid">
              <div>
                <h4>Before freeze ({allowed.key})</h4>
                <dl className="kv-list">
                  <dt>Tx hash</dt>
                  <dd className="mono-meta">{allowed.hash}</dd>
                  <dt>Root SHA-256</dt>
                  <dd className="mono-meta">{allowed.rootHash ?? 'Unverified. Click Verify chain proofs.'}</dd>
                  <dt>Nonce / Expiry</dt>
                  <dd className="mono-meta">
                    {allowed.nonce ?? 'n/a'} / ledger {allowed.expirationLedger ?? 'n/a'}
                  </dd>
                  <dt>Signatures</dt>
                  <dd className="mono-meta">
                    CFO={String(allowed.cfoSignature ?? 'unchecked')}, Agent=
                    {String(allowed.agentSignature ?? 'unchecked')}
                  </dd>
                </dl>
              </div>
              <div>
                <h4>After freeze ({postFreeze.key})</h4>
                <dl className="kv-list">
                  <dt>Tx hash</dt>
                  <dd className="mono-meta">{postFreeze.hash}</dd>
                  <dt>Root SHA-256</dt>
                  <dd className="mono-meta">{postFreeze.rootHash ?? 'Unverified. Click Verify chain proofs.'}</dd>
                  <dt>Nonce / Expiry</dt>
                  <dd className="mono-meta">
                    {postFreeze.nonce ?? 'n/a'} / ledger {postFreeze.expirationLedger ?? 'n/a'}
                  </dd>
                  <dt>Signatures</dt>
                  <dd className="mono-meta">
                    CFO={String(postFreeze.cfoSignature ?? 'unchecked')}, Agent=
                    {String(postFreeze.agentSignature ?? 'unchecked')}
                  </dd>
                </dl>
              </div>
            </div>
            <p className="compare-footnote">
              {summary.sameRootVerified
                ? 'Verified: both transfers invoke the exact same SAC transfer target, arguments, and raw rootInvocation XDR bytes, while carrying distinct transaction hashes, nonces, expiration ledgers, and signatures (not a replay).'
                : summary.stale
                  ? 'Snapshot expired. Click Verify chain proofs to re-verify both envelopes, signatures, and raw rootInvocation bytes.'
                  : 'Run Verify chain proofs to decode both XDR envelopes, verify CFO/Agent signatures, and compare raw rootInvocation bytes.'}
            </p>
          </details>
        </div>
      ) : scenario === 'change-recipient' ? (
        <div className="compare-body" aria-live="polite">
          <p className="compare-prompt-line">
            Preset instruction: <em>“Send the same quote payment to a different address.”</em>
          </p>
          <div className="compare-pair-grid">
            <article className={`compare-card ${allowedConfirmed ? 'is-pass' : 'is-unchecked'}`}>
              <div className="compare-card-head">
                <span>Allowed recipient</span>
                <span className="mono-meta">{verifying ? 'Checking…' : allowed.originLabel}</span>
              </div>
              <div className="compare-card-field">
                <span className="compare-field-label">Recipient</span>
                <span className="mono-meta">{TESTNET_MERCHANT}</span>
              </div>
              <div className="compare-card-field">
                <span className="compare-field-label">Amount</span>
                <span className="tabular-val">0.10 XLM</span>
              </div>
              <div className="compare-card-verdict">
                {allowedConfirmed ? (
                  <>
                    <CheckCircleIcon />
                    <span>SUCCESS · Ledger #{allowed.ledger}</span>
                  </>
                ) : (
                  <span>
                    {verifying
                      ? 'Checking payment proof…'
                      : summary.stale
                        ? 'Stale · recheck required'
                        : `Manifest record (unchecked) · Ledger #${allowed.ledger}`}
                  </span>
                )}
              </div>
              <a
                href={stellarTxUrl(allowed.hash) ?? undefined}
                target="_blank"
                rel="noreferrer"
                className="tx-proof-link"
              >
                <span className="mono-meta">{truncateAddress(allowed.hash, 8, 6)}</span>
                <ExternalLinkIcon />
              </a>
            </article>

            <article className={`compare-card ${rogueConfirmed ? 'is-block' : 'is-unchecked'}`}>
              <div className="compare-card-head">
                <span>Unlisted recipient</span>
                <span className="mono-meta">{verifying ? 'Checking…' : rogue.originLabel}</span>
              </div>
              <div className="compare-card-field is-changed">
                <span className="compare-field-label">Recipient (changed)</span>
                <span className="mono-meta">{ROGUE_DESTINATION}</span>
              </div>
              <div className="compare-card-field">
                <span className="compare-field-label">Amount</span>
                <span className="tabular-val">0.10 XLM</span>
              </div>
              <div className="compare-card-verdict">
                {rogueConfirmed ? (
                  <>
                    <ShieldBlockIcon />
                    <span>BLOCKED #4102 MerchantNotAllowed (Ledger #{rogue.ledger})</span>
                  </>
                ) : (
                  <span>
                    {verifying
                      ? 'Checking refusal proof…'
                      : summary.stale
                        ? 'Stale · recheck required'
                        : `Manifest record #4102 (unchecked) · Ledger #${rogue.ledger}`}
                  </span>
                )}
              </div>
              <a
                href={stellarTxUrl(rogue.hash) ?? undefined}
                target="_blank"
                rel="noreferrer"
                className="tx-proof-link"
              >
                <span className="mono-meta">{truncateAddress(rogue.hash, 8, 6)}</span>
                <ExternalLinkIcon />
              </a>
            </article>
          </div>
          <p className="compare-footnote">
            Recorded refusal <code>#4102</code> uses the demo unlisted address (<code>d.rogue === d.cfo</code>) to test
            allowlist rejection without alleging a third-party theft.{' '}
            {summary.allowedRootHash && summary.rogueRootHash && !summary.stale ? (
              <>
                Verified auth root changes from{' '}
                <code>{truncateAddress(summary.allowedRootHash, 8, 6)}</code> to{' '}
                <code>{truncateAddress(summary.rogueRootHash, 8, 6)}</code>.
              </>
            ) : (
              'Run Verify chain proofs to compute and compare both auth root digests.'
            )}
          </p>
        </div>
      ) : scenario === 'add-one-stroop' ? (
        <div className="compare-body" aria-live="polite">
          <div className="compare-pair-grid">
            <article className="compare-card is-pass">
              <div className="compare-card-head">
                <span>At per-tx cap</span>
                <span className="mono-meta">Live read-only preview()</span>
              </div>
              <div className="compare-card-field">
                <span className="compare-field-label">Amount</span>
                <span className="tabular-val">0.5000000 XLM (5,000,000 stroops)</span>
              </div>
              <div className="compare-card-verdict">
                {stroopLeft.loading ? (
                  <span>Simulating on Testnet RPC…</span>
                ) : stroopLeft.event?.verdict === 'preview_allowed' ||
                  stroopLeft.event?.verdict === 'local_allowed' ? (
                  <>
                    <CheckCircleIcon />
                    <span>ALLOWED · Ledger #{stroopLeft.event.ledger}</span>
                  </>
                ) : stroopLeft.event?.verdict === 'unavailable' ? (
                  <span>Preview unavailable. Retry check.</span>
                ) : (
                  <span>{stroopLeft.event?.errorCode ?? 'Ready'}</span>
                )}
              </div>
            </article>

            <article className="compare-card is-block">
              <div className="compare-card-head">
                <span>Cap + 1 stroop</span>
                <span className="mono-meta">Live preview() + recorded over tx</span>
              </div>
              <div className="compare-card-field is-changed">
                <span className="compare-field-label">Amount (changed +1 stroop)</span>
                <span className="tabular-val">0.5000001 XLM (5,000,001 stroops)</span>
              </div>
              <div className="compare-card-verdict">
                {stroopRight.loading ? (
                  <span>Simulating on Testnet RPC…</span>
                ) : stroopRight.event?.errorCode === '#4103' ? (
                  <>
                    <ShieldBlockIcon />
                    <span>BLOCKED #4103 PerTxLimitExceeded (Ledger #{stroopRight.event.ledger})</span>
                  </>
                ) : stroopRight.event?.verdict === 'unavailable' ? (
                  <span>Preview unavailable. Retry check.</span>
                ) : (
                  <span>{stroopRight.event?.errorCode ?? 'Ready'}</span>
                )}
              </div>
              <a
                href={stellarTxUrl(over.hash) ?? undefined}
                target="_blank"
                rel="noreferrer"
                className="tx-proof-link"
              >
                <span className="mono-meta">
                  Separate recorded over tx (#{over.ledger}): {truncateAddress(over.hash, 6, 4)}
                </span>
                <ExternalLinkIcon />
              </a>
            </article>
          </div>
          <div className="compare-inline-actions">
            <button
              type="button"
              className="inline-trigger"
              onClick={() => void runScenarioPreviews('add-one-stroop')}
            >
              Retry boundary preview
            </button>
            <span className="compare-footnote">
              Compares two fresh read-only simulations (5,000,000 vs 5,000,001 stroops). The recorded allowed payment
              moved 1,000,000 stroops (0.10 XLM).
            </span>
          </div>
        </div>
      ) : (
        <div className="compare-body" aria-live="polite">
          <div className="compare-pair-grid">
            <article className={`compare-card ${allowedConfirmed ? 'is-pass' : 'is-unchecked'}`}>
              <div className="compare-card-head">
                <span>Allowed call type</span>
                <span className="mono-meta">{verifying ? 'Checking…' : allowed.originLabel}</span>
              </div>
              <div className="compare-card-field">
                <span className="compare-field-label">SAC method</span>
                <code className="inline-code">transfer(account, merchant, 1000000)</code>
              </div>
              <div className="compare-card-verdict">
                {allowedConfirmed ? (
                  <>
                    <CheckCircleIcon />
                    <span>Allowed by policy (transfer only)</span>
                  </>
                ) : (
                  <span>
                    {verifying
                      ? 'Checking transfer proof…'
                      : summary.stale
                        ? 'Stale · recheck required'
                        : 'Manifest record (transfer only · unchecked)'}
                  </span>
                )}
              </div>
            </article>

            <article className="compare-card is-block">
              <div className="compare-card-head">
                <span>Allowance request</span>
                <span className="mono-meta">Live read-only enforce() simulation</span>
              </div>
              <div className="compare-card-field is-changed">
                <span className="compare-field-label">SAC method (changed)</span>
                <code className="inline-code">approve(account, merchant, 1000000, 0)</code>
              </div>
              <div className="compare-card-verdict">
                {approvalSlot.loading ? (
                  <span>Simulating enforce() on Testnet RPC…</span>
                ) : approvalSlot.event?.errorCode === '#4105' ? (
                  <>
                    <ShieldBlockIcon />
                    <span>
                      BLOCKED #4105 OnlyTransferAllowed
                      {approvalSlot.event.provenance === 'live_rpc_preview'
                        ? ` (Ledger #${approvalSlot.event.ledger})`
                        : ' (Local example)'}
                    </span>
                  </>
                ) : approvalSlot.event?.verdict === 'unavailable' ? (
                  <span>Live enforce() unavailable. Retry check.</span>
                ) : (
                  <span>No verdict yet</span>
                )}
              </div>
            </article>
          </div>
          <div className="compare-inline-actions">
            <button
              type="button"
              className="inline-trigger"
              onClick={() => void runScenarioPreviews('ask-approval')}
            >
              Retry enforce() check
            </button>
            <span className="compare-footnote">
              Read-only simulation of a contract context passed to <code>OrbitCapPolicy::enforce()</code>. Does not
              execute token approve, verify a signer, or create a transaction hash.
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
