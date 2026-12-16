import { useEffect, useRef, useState } from 'react';
import { formatStroopsExact, stellarContractUrl, stellarTxUrl, truncateAddress } from '../api';
import { inspectPayment, verifyChain, type ProofBundle } from '../evidence';
import { CheckCircleIcon, ExternalLinkIcon } from './Icons';

const labels: Record<string, string> = {
  account: 'Smart account', policy: 'Spend policy', verifier: 'Ed25519 verifier', token: 'Native XLM',
  allowed: 'MPP payment', rogue: 'Unlisted merchant', over: 'Over cap',
  freeze: 'Freeze', postFreeze: 'After freeze', unfreeze: 'Unfreeze',
};

function useEvidence<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState(false);
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);

  async function run() {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setResult(null);
    setError(false);
    try {
      const value = await load(AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]));
      if (!controller.signal.aborted) setResult(value);
    } catch {
      if (!controller.signal.aborted) setError(true);
    }
  }
  return { result, error, run, cancel: () => current.current?.abort() };
}

function exportBundle(proof: ProofBundle) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(proof, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `orbitcap-testnet-${proof.ledger ?? 'unverified'}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ProofResults({ proof }: { proof: ProofBundle }) {
  const { policy, contracts, transactions } = proof;
  const state = policy.state;
  return (
    <>
      <p className={proof.verified ? 'evidence-pass' : 'evidence-caution'} role="status">
        {proof.verified ? <><CheckCircleIcon /> All checks passed</> : 'Verification incomplete'}
        {proof.ledger && <span title={proof.checkedAt}>Ledger #{proof.ledger.toLocaleString()}</span>}
      </p>
      <h3>Contracts ({contracts.filter(c => c.verified).length}/4)</h3>
      <ul className="proof-list">
        {contracts.map(c => (
          <li key={c.key}>
            <a href={stellarContractUrl(c.address) ?? undefined} target="_blank" rel="noreferrer">
              {labels[c.key]} <ExternalLinkIcon />
            </a>
            {c.reason ? <span className="evidence-caution">{c.reason}</span> :
              <span className="mono-meta" title={c.codeHash ?? c.address}>
                {c.codeHash ? `SHA-256 ${truncateAddress(c.codeHash, 6, 4)}` : 'Built-in SAC'}
              </span>}
          </li>
        ))}
      </ul>
      <h3>Live policy</h3>
      {policy.reason && <p className="evidence-caution">{policy.reason}</p>}
      {state && (
        <p>
          {state.frozen ? 'Frozen' : 'Active'} with {formatStroopsExact(state.maxPerTx)} XLM per call.
          {' '}{formatStroopsExact(state.remaining)} of {formatStroopsExact(state.rollingLimit)} XLM
          available over {state.periodLedgers} ledgers.
        </p>
      )}
      <h3>Recorded transactions ({transactions.filter(t => t.verified).length}/6)</h3>
      <ul className="proof-list">
        {transactions.map(tx => (
          <li key={tx.key}>
            <a href={stellarTxUrl(tx.hash) ?? undefined} target="_blank" rel="noreferrer">
              {labels[tx.key]} <ExternalLinkIcon />
            </a>
            {tx.reason ? <span className="evidence-caution">{tx.reason}</span> :
              <span className="mono-meta">{tx.code ? <><span className="proof-blocked">Blocked </span>#{tx.code}</> : 'Success'} / {tx.ledger}</span>}
          </li>
        ))}
      </ul>
      <p className="evidence-note">A recorded refusal matches only when the policy returns the expected error code.</p>
    </>
  );
}

function WireResults({ trace }: { trace: Awaited<ReturnType<typeof inspectPayment>> }) {
  const { payment } = trace;
  const call = payment.invocation;
  return (
    <ol className="wire-steps">
      <li>
        <h3>HTTP 402 <code>WWW-Authenticate</code></h3>
        <p>Fresh Stellar charge for {formatStroopsExact(trace.amount)} XLM to {truncateAddress(trace.recipient)}.</p>
        <details><summary>Show challenge header</summary><code>{trace.header}</code></details>
      </li>
      <li>
        <h3>Soroban auth entry</h3>
        {payment.verified && call ? (
          <>
            <p>Recorded {call.fn}() at ledger #{payment.ledger}. This payment used an earlier challenge.</p>
            <details>
              <summary>Show decoded authorization</summary>
              <code>{JSON.stringify(call, null, 2)}</code>
            </details>
          </>
        ) : <p className="evidence-caution">{payment.reason || 'Authorization unavailable.'}</p>}
      </li>
      <li>
        <h3><code>Payment-Receipt</code> for a <code>signedHash</code> credential</h3>
        <p>
          The saved merchant receipt references{' '}
          <a href={stellarTxUrl(payment.hash) ?? undefined} target="_blank" rel="noreferrer">
            {truncateAddress(payment.hash, 8, 6)} <ExternalLinkIcon />
          </a>.
          {payment.verified ? ' The RPC envelope hash matches.' : ' RPC match unconfirmed.'}
        </p>
        <details>
          <summary>Show recorded receipt and encoded header</summary>
          <code>{JSON.stringify(payment.receipt, null, 2)}</code>
          <code>{payment.receiptHeader}</code>
        </details>
      </li>
    </ol>
  );
}

export function EvidenceTools() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const wire = useEvidence(inspectPayment);
  const checks = useEvidence(verifyChain);

  return (
    <div className="evidence-tools">
      <div className="evidence-actions">
        <button
          className="wire-toggle" type="button" aria-label="HTTP 402 MPP Wire Inspector"
          aria-expanded={expanded} aria-controls="mpp-wire"
          onClick={() => {
            if (expanded) wire.cancel();
            else void wire.run();
            setExpanded(!expanded);
          }}
        >
          <span aria-hidden="true">{expanded ? '−' : '+'}</span> 402 MPP Wire Inspector
        </button>
        <button
          className="btn btn-outline" type="button" aria-haspopup="dialog"
          onClick={() => { dialog.current?.showModal(); void checks.run(); }}
        >
          Verify chain proofs
        </button>
      </div>
      <section id="mpp-wire" aria-label="MPP wire trace" hidden={!expanded}>
        {expanded && (wire.result ? <WireResults trace={wire.result} /> : wire.error ? (
          <p role="alert">Could not read the payment trace.
            <button className="inline-trigger" type="button" onClick={wire.run}>Retry inspector</button>
          </p>
        ) : <p role="status">Reading the challenge and recorded payment…</p>)}
      </section>
      <dialog className="proof-dialog" ref={dialog} aria-labelledby="proof-heading" onClose={checks.cancel}>
        <div className="proof-heading">
          <h2 id="proof-heading" className="pane-title">Stellar Testnet proofs</h2>
          <button type="button" className="inline-trigger" onClick={() => dialog.current?.close()}>Close</button>
        </div>
        <div className="proof-content">
          {checks.result ? <ProofResults proof={checks.result} /> : checks.error ? (
            <p role="alert">Verification unavailable. Check the connection and try again.</p>
          ) : <p role="status">Reading contract code, policy state and six transaction envelopes…</p>}
        </div>
        <div className="proof-footer">
          <button className="btn btn-outline" type="button" onClick={checks.run}
            disabled={!checks.result && !checks.error}>Recheck</button>
          <button className="btn btn-charcoal" type="button" disabled={!checks.result}
            onClick={() => checks.result && exportBundle(checks.result)}>Export JSON</button>
        </div>
      </dialog>
    </div>
  );
}
