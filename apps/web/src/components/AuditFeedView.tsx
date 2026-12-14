import { useMemo, useState } from 'react';
import type { AuditEvent, ErrorCode, EventVerdict } from '../types';
import { formatXlm, provenanceLabel, stellarTxUrl, truncateAddress } from '../api';
import { CheckCircleIcon, ExternalLinkIcon, LockIcon, ShieldBlockIcon } from './Icons';

interface AuditFeedViewProps {
  events: AuditEvent[];
}

type VerdictFilter = 'all' | 'settled' | 'preview' | 'blocked' | 'governance';

function isGovernance(verdict: EventVerdict): boolean {
  return verdict === 'frozen' || verdict === 'unfrozen' || verdict === 'policy_updated';
}

function formatVerdictLabel(evt: AuditEvent): string {
  switch (evt.verdict) {
    case 'settled':
      return 'Settled';
    case 'preview_allowed':
      return 'Preview allowed';
    case 'local_allowed':
      return 'Local allowed';
    case 'unavailable':
      return 'Unavailable';
    case 'blocked':
      return 'Blocked';
    case 'frozen':
      return 'Frozen';
    case 'unfrozen':
      return 'Unfrozen';
    case 'policy_updated':
      return 'Policy updated';
  }
}

function formatClock(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatAuditCsv(filteredEvents: AuditEvent[]): string {
  const headers = [
    'timestamp',
    'ledger',
    'provenance',
    'verdict',
    'endpoint',
    'merchant',
    'destination',
    'amount_xlm',
    'moved_xlm',
    'error_code',
    'error_name',
    'tx_hash',
    'mode',
  ];
  const rows = filteredEvents.map((e) =>
    [
      e.timestamp,
      e.ledger,
      e.provenance,
      e.verdict,
      e.endpoint,
      e.merchantLabel,
      e.destination,
      e.amountXlm.toFixed(7).replace(/\.?0+$/, ''),
      e.movedXlm.toFixed(7).replace(/\.?0+$/, ''),
      e.errorCode ?? '',
      e.errorName ?? '',
      e.txHash ?? '',
      e.mode,
    ]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(',')
  );
  return [headers.join(','), ...rows].join('\n');
}

export function AuditFeedView({ events }: AuditFeedViewProps) {
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>('all');
  const [codeFilter, setCodeFilter] = useState<string>('all');
  const [search, setSearch] = useState('');

  const filteredEvents = useMemo(() => {
    const query = search.trim().toLowerCase();
    return events.filter((evt) => {
      if (
        verdictFilter === 'settled' &&
        !(evt.verdict === 'settled' && evt.provenance === 'on_chain_tx')
      ) {
        return false;
      }
      if (
        verdictFilter === 'preview' &&
        evt.provenance !== 'live_rpc_preview' &&
        evt.provenance !== 'local_policy_check' &&
        evt.provenance !== 'rpc_unavailable'
      ) {
        return false;
      }
      if (verdictFilter === 'blocked' && evt.verdict !== 'blocked') return false;
      if (verdictFilter === 'governance' && !isGovernance(evt.verdict)) return false;
      if (codeFilter !== 'all' && evt.errorCode !== codeFilter) return false;
      if (!query) return true;
      return (
        evt.title.toLowerCase().includes(query) ||
        evt.merchantLabel.toLowerCase().includes(query) ||
        evt.destination.toLowerCase().includes(query) ||
        provenanceLabel(evt.provenance).toLowerCase().includes(query) ||
        (evt.errorCode ?? '').toLowerCase().includes(query) ||
        (evt.errorName ?? '').toLowerCase().includes(query) ||
        (evt.txHash ?? '').toLowerCase().includes(query)
      );
    });
  }, [events, verdictFilter, codeFilter, search]);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(filteredEvents, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'orbitcap-audit-feed.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportCsv = () => {
    const csv = formatAuditCsv(filteredEvents);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'orbitcap-audit-feed.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const errorCodes: ErrorCode[] = ['#4101', '#4102', '#4103', '#4104', '#4105'];

  return (
    <section className="audit-section" aria-label="On-Chain Audit Feed">
      <div className="audit-toolbar">
        <div className="filter-pills" role="group" aria-label="Filter by verdict">
          {(
            [
              ['all', 'All'],
              ['settled', 'On-Chain Settled'],
              ['preview', 'Preview / Local'],
              ['blocked', 'Blocked'],
              ['governance', 'Governance'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`switch-btn ${verdictFilter === id ? 'is-active' : ''}`}
              onClick={() => setVerdictFilter(id)}
              aria-pressed={verdictFilter === id}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="audit-controls-right">
          <select
            aria-label="Filter by Soroban error code"
            className="text-input compact-select"
            value={codeFilter}
            onChange={(e) => setCodeFilter(e.target.value)}
          >
            <option value="all">All error codes</option>
            {errorCodes.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>

          <input
            type="search"
            className="text-input compact-search"
            placeholder="Search address, code, tx"
            aria-label="Search audit events"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />

          <button type="button" className="btn btn-outline" onClick={exportCsv}>
            Export CSV
          </button>
          <button type="button" className="btn btn-outline" onClick={exportJson}>
            Export JSON
          </button>
        </div>
      </div>

      <div
        className="table-wrapper"
        role="region"
        aria-labelledby="audit-table-caption"
        tabIndex={0}
      >
        <table className="audit-table">
          <caption id="audit-table-caption" className="sr-only">
            Soroban policy enforcement and governance event ledger
          </caption>
          <thead>
            <tr>
              <th scope="col">Event</th>
              <th scope="col">Verdict</th>
              <th scope="col">Destination</th>
              <th scope="col">Amount</th>
              <th scope="col">Error code</th>
              <th scope="col">Provenance / Proof</th>
            </tr>
          </thead>
          <tbody>
            {filteredEvents.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-table-cell">
                  No events match the current filter.
                </td>
              </tr>
            ) : (
              filteredEvents.map((evt) => {
                const txUrl = stellarTxUrl(evt.txHash);
                return (
                  <tr key={evt.id}>
                    <th scope="row" className="row-head-cell">
                      <span className="row-event-title">{evt.title}</span>
                      <span className="row-event-sub">
                        {evt.endpoint} ({formatClock(evt.timestamp)})
                      </span>
                    </th>
                    <td data-label="Verdict">
                      <span
                        className={`table-verdict ${
                          evt.verdict === 'settled' ||
                          evt.verdict === 'preview_allowed' ||
                          evt.verdict === 'local_allowed'
                            ? 'is-settled'
                            : evt.verdict === 'blocked' ||
                                evt.verdict === 'frozen' ||
                                evt.verdict === 'unavailable'
                              ? 'is-blocked'
                              : 'is-neutral'
                        }`}
                      >
                        {evt.verdict === 'settled' ||
                        evt.verdict === 'preview_allowed' ||
                        evt.verdict === 'local_allowed' ? (
                          <CheckCircleIcon />
                        ) : evt.verdict === 'frozen' ? (
                          <LockIcon />
                        ) : evt.verdict === 'blocked' || evt.verdict === 'unavailable' ? (
                          <ShieldBlockIcon />
                        ) : null}
                        <span>{formatVerdictLabel(evt)}</span>
                      </span>
                    </td>
                    <td data-label="Destination">
                      <span className="row-merchant">{evt.merchantLabel}</span>
                      <span className="mono-meta" title={evt.destination}>
                        {truncateAddress(evt.destination, 6, 4)}
                      </span>
                    </td>
                    <td data-label="Amount" className="tabular-val">
                      <span>{formatXlm(evt.amountXlm)}</span>
                      <span className="row-event-sub">
                        {formatXlm(evt.movedXlm)} moved
                      </span>
                    </td>
                    <td data-label="Error code">
                      {evt.errorCode ? (
                        <span className="mono-meta code-crimson">
                          {evt.errorCode} {evt.errorName}
                        </span>
                      ) : evt.verdict === 'unavailable' ? (
                        <span className="mono-meta code-crimson">
                          {evt.errorName || 'RPC unavailable'}
                        </span>
                      ) : (
                        <span className="mono-meta">None</span>
                      )}
                    </td>
                    <td data-label="Provenance / Proof">
                      <div className="cell-stack">
                        <span className="provenance-label">{provenanceLabel(evt.provenance)}</span>
                        <span className="tabular-val row-event-sub">
                          Ledger #{evt.ledger.toLocaleString()}
                        </span>
                        {txUrl && evt.txHash && evt.provenance === 'on_chain_tx' ? (
                          <a
                            href={txUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="tx-proof-link"
                          >
                            <span className="mono-meta">{truncateAddress(evt.txHash, 5, 4)}</span>
                            <ExternalLinkIcon />
                          </a>
                        ) : (
                          <span className="mono-meta">
                            {evt.provenance === 'local_policy_check'
                              ? '0 RPC calls'
                              : evt.provenance === 'rpc_unavailable'
                                ? 'No state change'
                                : 'Read-only RPC'}
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
