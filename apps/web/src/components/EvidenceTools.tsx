import { useEffect, useRef, useState } from 'react';
import { formatStroopsExact, stellarContractUrl, stellarTxUrl, truncateAddress } from '../api';
import {
  buildJudgeReceipt,
  inspectPayment,
  isReportStale,
  verifyChain,
  type InspectedWire,
  type Report,
} from '../evidence';
import { CheckCircleIcon, CopyIcon, ExternalLinkIcon, ShieldBlockIcon } from './Icons';

const LABELS: Record<string, string> = {
  account: 'Smart account',
  policy: 'Spend policy',
  verifier: 'Ed25519 verifier',
  token: 'Native XLM',
  allowed: 'MPP payment',
  rogue: 'Unlisted merchant',
  over: 'Over cap',
  freeze: 'Freeze',
  postFreeze: 'After freeze',
  unfreeze: 'Unfreeze',
};

interface EvidenceToolsProps {
  onReport?: (report: Report | null) => void;
  onVerifyingChange?: (loading: boolean) => void;
  openModalSignal?: number;
}

function useEvidence<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const current = useRef<AbortController | null>(null);
  const reqId = useRef(0);

  useEffect(() => () => current.current?.abort(), []);

  async function run(): Promise<T | null> {
    current.current?.abort();
    reqId.current += 1;
    const myId = reqId.current;
    const controller = new AbortController();
    current.current = controller;
    setResult(null);
    setError(null);
    setLoading(true);
    try {
      const value = await load(AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]));
      if (reqId.current === myId && !controller.signal.aborted) {
        setResult(value);
        setLoading(false);
        return value;
      }
      return null;
    } catch (err) {
      if (reqId.current === myId && !controller.signal.aborted) {
        setError(err instanceof Error ? err.message : 'Verification unavailable.');
        setLoading(false);
      }
      return null;
    }
  }

  function cancel() {
    current.current?.abort();
    reqId.current += 1;
    setLoading(false);
  }

  return { result, error, loading, run, cancel };
}

function exportBundle(proof: Report) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(proof, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `orbitcap-${proof.manifestId}-${proof.ledger ?? 'offline'}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatDays(ledgers: number | null, dt: number | null): string {
  if (ledgers === null || dt === null || dt <= 0) return '';
  const days = (ledgers * dt) / 86_400;
  return ` · ~${days.toFixed(2)} d`;
}

function levelBannerText(proof: Report, stale: boolean): string {
  if (stale) return 'Stale · recheck';
  switch (proof.level) {
    case 'LIVE':
      return proof.proofSource ?? 'Checked now';
    case 'AT_RISK':
      return 'Checks match · refresh due';
    case 'ARCHIVE':
      return 'Results confirmed · saved diagnostics';
    case 'OFFLINE':
      return 'Offline copy checked · current state unknown';
    case 'CONFLICT':
      return `Conflict detected · ${proof.reason ?? 'evidence mismatch'}`;
    case 'INCOMPLETE':
      return 'Live check incomplete';
  }
}

function ProofResults({
  proof,
  stale,
  onRecheck,
}: {
  proof: Report;
  stale: boolean;
  onRecheck: () => void;
}) {
  const { policy, contracts, dependencies, transactions, health } = proof;
  const state = policy.state;
  const receipt = buildJudgeReceipt(proof);
  const dt = health.rpc?.secondsPerLedger ?? null;
  const [copiedReceipt, setCopiedReceipt] = useState(false);

  const bannerClass =
    !stale && proof.level === 'LIVE'
      ? 'evidence-pass'
      : proof.level === 'CONFLICT'
        ? 'evidence-conflict'
        : 'evidence-caution';

  const copyReceiptJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(receipt, null, 2));
      setCopiedReceipt(true);
      window.setTimeout(() => setCopiedReceipt(false), 1800);
    } catch {
      setCopiedReceipt(false);
    }
  };

  const shortestDep = dependencies.find((d) => d.id === health.shortestKey) ?? null;
  const contractPct =
    health.minLeft !== null && health.minLeft > 0
      ? Math.min(100, Math.max(4, Math.round((health.minLeft / 777_600) * 100)))
      : 0;
  const rpcWindow = health.rpc;
  const rpcPct =
    rpcWindow && rpcWindow.retention > 0 && rpcWindow.margin > 0
      ? Math.min(100, Math.max(4, Math.round((rpcWindow.margin / rpcWindow.retention) * 100)))
      : 0;

  return (
    <div className="proof-guard-body">
      <div className={`proof-banner ${bannerClass}`} role="status" aria-live="polite">
        <div className="proof-banner-main">
          {!stale && proof.level === 'LIVE' ? (
            <CheckCircleIcon />
          ) : proof.level === 'CONFLICT' ? (
            <ShieldBlockIcon />
          ) : null}
          <strong>{levelBannerText(proof, stale)}</strong>
          <span className="mono-meta">[{proof.level}]</span>
        </div>
        <div className="proof-banner-meta">
          {proof.ledger && <span className="mono-meta">Ledger #{proof.ledger.toLocaleString()}</span>}
          <span className="mono-meta">{proof.manifestId}</span>
          {proof.buildCommit && <span className="mono-meta">SHA {proof.buildCommit.slice(0, 7)}</span>}
        </div>
      </div>

      <p className="proof-summary-line">
        <strong>Policy:</strong>{' '}
        {state
          ? `${state.frozen ? 'Frozen' : 'Active'}, ${formatStroopsExact(state.maxPerTx)} XLM/tx, ${formatStroopsExact(state.remaining)}/${formatStroopsExact(state.rollingLimit)} XLM window`
          : policy.reason ?? 'Current policy state unknown'}
      </p>
      <div className="proof-metrics-row mono-meta">
        <span>{receipt.activeKeys}/12 active keys</span>
        <span>{receipt.ledgerResults}/6 ledger results</span>
        <span>{receipt.liveReasons} live / {receipt.savedReasons} saved refusal traces</span>
        <span>{receipt.validAgentSignatures}/4 agent signatures</span>
        <span>{receipt.committedEvents}/3 events</span>
        <span>sameRoot={String(proof.sameRoot)}</span>
      </div>

      <div className="clock-grid" aria-label="Separate contract lifetime and RPC history clocks">
        <div className="clock-card">
          <div className="clock-card-head">
            <span className="clock-title">Contract lifetime</span>
            <span className="mono-meta">
              {health.coversTarget === true
                ? 'Covers target'
                : health.coversTarget === false
                  ? 'Refresh due'
                  : 'Unknown'}
            </span>
          </div>
          <p className="clock-reading tabular-val">
            {health.shortestKey && health.minLeft !== null
              ? `${health.shortestKey} · ${health.minLeft.toLocaleString()} ledgers left${formatDays(health.minLeft, dt)}`
              : 'Storage lifetimes unavailable'}
          </p>
          <div className="clock-meter-track" aria-hidden="true">
            <div className="clock-meter-fill" style={{ width: `${contractPct}%` }} />
          </div>
          <p className="mono-meta">
            {shortestDep?.edgeAt
              ? `Est. expiry ${shortestDep.edgeAt.slice(0, 16).replace('T', ' ')} UTC · Target ${health.targetAt.slice(0, 10)}`
              : `Target ${health.targetAt.slice(0, 10)}`}
          </p>
        </div>

        <div className="clock-card">
          <div className="clock-card-head">
            <span className="clock-title">RPC history</span>
            <span className="mono-meta">
              Horizon:{' '}
              {health.horizon
                ? `#${health.horizon.oldest.toLocaleString()}–#${health.horizon.latest.toLocaleString()}`
                : 'Not queried'}
            </span>
          </div>
          <p className="clock-reading tabular-val">
            {rpcWindow
              ? rpcWindow.margin >= 0
                ? `First payment: ${rpcWindow.margin.toLocaleString()} ledgers to edge${formatDays(rpcWindow.margin, dt)}`
                : 'Outside RPC history (results rechecked on Horizon, reason from saved RPC trace)'
              : 'RPC history window unavailable'}
          </p>
          <div className="clock-meter-track" aria-hidden="true">
            <div className="clock-meter-fill" style={{ width: `${rpcPct}%` }} />
          </div>
          <p className="mono-meta">
            {rpcWindow?.edgeAt
              ? `Est. RPC edge ${rpcWindow.edgeAt.slice(0, 16).replace('T', ' ')} UTC`
              : rpcWindow
                ? `Retention ${rpcWindow.retention.toLocaleString()} ledgers`
                : 'Offline or unreachable'}
          </p>
        </div>
      </div>

      <details className="proof-disclosure">
        <summary>All 12 contract & account dependency keys ({receipt.activeKeys}/12 active)</summary>
        <ul className="proof-list">
          {dependencies.map((dep) => (
            <li key={dep.id}>
              <span className="mono-meta">{dep.id}</span>
              <span className="mono-meta tabular-val">
                {dep.liveUntil !== null ? `liveUntil #${dep.liveUntil.toLocaleString()}` : 'missing'},{' '}
                {dep.left !== null ? `${dep.left.toLocaleString()} left` : 'n/a'} (<strong>{dep.state}</strong>)
              </span>
            </li>
          ))}
        </ul>
      </details>

      <h3>Contracts ({stale ? 0 : contracts.filter((c) => c.verified).length}/4{stale ? ' · stale' : ''})</h3>
      <ul className="proof-list">
        {contracts.map((c) => (
          <li key={c.key}>
            <a href={stellarContractUrl(c.address) ?? undefined} target="_blank" rel="noreferrer">
              {LABELS[c.key]} <ExternalLinkIcon />
            </a>
            {c.reason ? (
              <span className="evidence-caution">{c.reason}</span>
            ) : stale ? (
              <span className="evidence-caution">Stale · recheck</span>
            ) : (
              <span className="mono-meta" title={c.codeHash ?? c.address}>
                {c.codeHash ? `SHA-256 ${truncateAddress(c.codeHash, 6, 4)}` : 'Built-in SAC'}
              </span>
            )}
          </li>
        ))}
      </ul>

      <h3>Recorded transactions ({stale ? 0 : transactions.filter((t) => t.verified).length}/6 checked{stale ? ' · stale' : ''})</h3>
      <ul className="proof-tx-list">
        {transactions.map((tx) => {
          const isPayment = tx.key === 'allowed' || tx.key === 'rogue' || tx.key === 'over' || tx.key === 'postFreeze';
          const sigText = stale
            ? 'Stale snapshot · recheck'
            : tx.cfoSignature === true && (!isPayment || tx.agentSignature === true)
              ? isPayment
                ? 'CFO + Agent sig ok'
                : 'CFO sig ok'
              : 'Sig unchecked';
          return (
            <li key={tx.key} id={`proof-tx-${tx.key}`} className="proof-tx-row">
              <div className="proof-tx-top">
                <a href={stellarTxUrl(tx.hash) ?? undefined} target="_blank" rel="noreferrer">
                  {LABELS[tx.key]} <ExternalLinkIcon />
                </a>
                <span className="mono-meta">
                  {!stale && tx.verified ? (
                    <span className="proof-ok-label">Verified </span>
                  ) : stale && tx.verified ? (
                    <span className="evidence-caution">Stale </span>
                  ) : null}
                  {tx.code ? `#${tx.code}` : tx.status} · #{tx.ledger ?? tx.expectedLedger}
                </span>
              </div>
              <div className="proof-tx-sources mono-meta">
                <span>Signed request: {sigText}</span>
                <span>Ledger result: {stale ? 'stale' : `${tx.result} (${tx.provider})`}</span>
                <span>
                  {tx.expectedStatus === 'FAILED'
                    ? `Policy reason: ${stale ? 'stale' : tx.trace}`
                    : `Committed event: ${stale ? 'stale' : tx.event}`}
                </span>
              </div>
              {tx.reason && (
                <div className="proof-tx-issue">
                  <span className="evidence-caution">{tx.reason}</span>
                  <button type="button" className="inline-trigger" onClick={onRecheck}>
                    Recheck
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <div className="proof-receipt-bar">
        <button type="button" className="btn btn-outline" onClick={() => void copyReceiptJson()}>
          <CopyIcon />
          <span>{copiedReceipt ? 'Receipt copied' : 'Copy judge receipt'}</span>
        </button>
        <details className="offline-recheck-box">
          <summary>Recheck offline (CLI + pinned witness)</summary>
          <p className="mono-meta">Witness SHA-256: {proof.witnessSha256}</p>
          <code className="inline-code">
            npm run --silent verify:proofs -- --offline deployments/witness/testnet-6248300.json --json
          </code>
        </details>
      </div>
    </div>
  );
}

function WireResults({ trace }: { trace: InspectedWire }) {
  const { payment } = trace;
  const call = payment.invocation;
  const showCall = Boolean(call && (payment.verified || (payment.provider === 'horizon' && payment.result === 'anchored')));

  return (
    <ol className="wire-steps">
      <li>
        <h3>
          HTTP 402 <code>WWW-Authenticate</code> (Fresh challenge)
        </h3>
        <p>
          Fresh Stellar charge for {formatStroopsExact(trace.amount)} XLM to {truncateAddress(trace.recipient)}.
          {trace.challengeExpires && ` Expires ${trace.challengeExpires.slice(0, 19).replace('T', ' ')} UTC.`}
        </p>
        <details>
          <summary>Show challenge header</summary>
          <code>{trace.header}</code>
        </details>
      </li>
      <li>
        <h3>Soroban auth entry ({trace.sourceLabel})</h3>
        {showCall && call ? (
          <>
            <p>
              Recorded {call.fn}() at ledger #{payment.ledger}. This historical payment used an earlier challenge (the
              original 402 ID and expiry were not persisted).
            </p>
            <details>
              <summary>Show decoded public authorization</summary>
              <code>{JSON.stringify(call, null, 2)}</code>
            </details>
          </>
        ) : (
          <p className="evidence-caution">{payment.reason || 'Authorization unavailable.'}</p>
        )}
      </li>
      <li>
        <h3>
          <code>Payment-Receipt</code> for a <code>signedHash</code> credential (Off-chain re-serialization)
        </h3>
        <p>
          Saved merchant receipt references{' '}
          <a href={stellarTxUrl(payment.hash) ?? undefined} target="_blank" rel="noreferrer">
            {truncateAddress(payment.hash, 8, 6)} <ExternalLinkIcon />
          </a>
          . {payment.verified ? 'Live RPC envelope hash matches.' : trace.sourceLabel + '.'}
        </p>
        <details>
          <summary>Show saved receipt and re-serialized header</summary>
          <code>{JSON.stringify(payment.receipt, null, 2)}</code>
          <code>{payment.receiptHeader}</code>
        </details>
      </li>
    </ol>
  );
}

export function EvidenceTools({ onReport, onVerifyingChange, openModalSignal }: EvidenceToolsProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [staleTick, setStaleTick] = useState(0);
  const wire = useEvidence(inspectPayment);
  const checks = useEvidence(verifyChain);
  const runChecksRef = useRef(checks.run);
  const hasRunChecksRef = useRef(false);

  const runChecks = () => {
    hasRunChecksRef.current = true;
    return checks.run();
  };

  useEffect(() => {
    runChecksRef.current = runChecks;
  });

  useEffect(() => {
    if (hasRunChecksRef.current) {
      onReport?.(checks.result);
    }
  }, [checks.result, onReport]);

  useEffect(() => {
    if (hasRunChecksRef.current) {
      onVerifyingChange?.(checks.loading);
    }
  }, [checks.loading, onVerifyingChange]);

  useEffect(() => {
    if (openModalSignal && openModalSignal > 0) {
      if (!dialog.current?.open) dialog.current?.showModal();
      void runChecksRef.current();
    }
  }, [openModalSignal]);

  // Periodically check validUntil so an open modal immediately flips to Stale · recheck when expired.
  useEffect(() => {
    if (!checks.result?.validUntil) return;
    const msLeft = Date.parse(checks.result.validUntil) - Date.now();
    if (msLeft <= 0) {
      setStaleTick((t) => t + 1);
      return;
    }
    const timer = window.setTimeout(() => setStaleTick((t) => t + 1), Math.min(msLeft + 50, 65_000));
    return () => window.clearTimeout(timer);
  }, [checks.result, staleTick]);

  const isStale = Boolean(checks.result && staleTick >= 0 && isReportStale(checks.result, Date.now()));

  return (
    <div className="evidence-tools">
      <div className="evidence-actions">
        <button
          className="wire-toggle"
          type="button"
          aria-label="HTTP 402 MPP Wire Inspector"
          aria-expanded={expanded}
          aria-controls="mpp-wire"
          onClick={() => {
            if (expanded) wire.cancel();
            else void wire.run();
            setExpanded(!expanded);
          }}
        >
          <span aria-hidden="true">{expanded ? '−' : '+'}</span> 402 MPP Wire Inspector
        </button>
        <button
          className="btn btn-outline"
          type="button"
          aria-haspopup="dialog"
          onClick={() => {
            dialog.current?.showModal();
            void runChecks();
          }}
        >
          Verify chain proofs
        </button>
      </div>
      <section id="mpp-wire" aria-label="MPP wire trace" hidden={!expanded}>
        {expanded &&
          (wire.result ? (
            <WireResults trace={wire.result} />
          ) : wire.error ? (
            <p role="alert">
              Could not read the payment trace.{' '}
              <button className="inline-trigger" type="button" onClick={() => void wire.run()}>
                Retry inspector
              </button>
            </p>
          ) : (
            <p role="status">Reading the challenge and recorded payment…</p>
          ))}
      </section>
      <dialog
        className="proof-dialog"
        ref={dialog}
        aria-labelledby="proof-heading"
        onClose={checks.cancel}
      >
        <div className="proof-heading">
          <h2 id="proof-heading" className="pane-title">
            Proof Liveness &amp; Expiry Guard
          </h2>
          <button type="button" className="inline-trigger" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        <div className="proof-content">
          {checks.result ? (
            <ProofResults proof={checks.result} stale={isStale} onRecheck={() => void runChecks()} />
          ) : checks.error ? (
            <p role="alert">
              {checks.error}{' '}
              <button className="inline-trigger" type="button" onClick={() => void runChecks()}>
                Recheck
              </button>
            </p>
          ) : (
            <p role="status">
              Reading 12 dependency keys, live policy state, and six signed transaction envelopes…
            </p>
          )}
        </div>
        <div className="proof-footer">
          <button
            className="btn btn-outline"
            type="button"
            onClick={() => void runChecks()}
            disabled={checks.loading}
          >
            {checks.loading ? 'Checking…' : 'Recheck'}
          </button>
          <button
            className="btn btn-charcoal"
            type="button"
            disabled={!checks.result}
            onClick={() => checks.result && exportBundle(checks.result)}
          >
            Export JSON
          </button>
        </div>
      </dialog>
    </div>
  );
}
