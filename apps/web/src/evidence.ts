import deploymentManifest from '../../../deployments/testnet.json' with { type: 'json' };
import proofPins from '../../../deployments/proof-pins.json' with { type: 'json' };
import {
  VERIFIER_WASM_HASH,
  assertReport,
  buildJudgeReceipt,
  classify,
  isReportStale,
  type ExpectedPins,
  type JudgeReceipt,
  type Level,
  type Report,
  type TxRow,
} from '../../../packages/testnet-rpc/report.ts';
import { API_BASE, isRealContractId, isRealTxHash } from './api.ts';
import type { ComparisonScenario } from './types.ts';

export type ProofBundle = Report;
export type { JudgeReceipt, Level, Report, TxRow };
export { assertReport, buildJudgeReceipt, classify, isReportStale };

export interface WirePayment {
  verified: boolean;
  reason: string | null;
  source: string;
  manifestId?: string;
  provider?: 'rpc' | 'horizon' | 'saved' | 'none';
  result?: 'live' | 'anchored' | 'captured' | 'missing' | 'conflict' | 'na';
  trace?: 'live' | 'anchored' | 'captured' | 'missing' | 'conflict' | 'na';
  headerHash?: string | null;
  hash: string;
  ledger: number | null;
  invocation: null | {
    account: string;
    recipient: string;
    amount: string;
    fn: string;
    authEntry: {
      type: string;
      nonce: string;
      externalId: string;
      signatureExpirationLedger: number;
    };
  };
  credentialType: string;
  receipt: { method: string; status: string; reference: string; timestamp: string };
  receiptHeader: string;
}

export interface InspectedWire {
  header: string;
  challengeId: string | null;
  challengeExpires: string | null;
  challengeExternalId: string | null;
  amount: string;
  recipient: string;
  currency: string;
  payment: WirePayment;
  sourceLabel: string;
}

export interface ComparisonRowView {
  key: 'allowed' | 'rogue' | 'over' | 'freeze' | 'postFreeze' | 'unfreeze';
  label: string;
  hash: string;
  ledger: number;
  manifestStatus: 'SUCCESS' | 'FAILED';
  manifestCode: number | null;
  checked: boolean;
  verifiedLive: boolean;
  stale: boolean;
  status: 'SUCCESS' | 'FAILED' | 'UNAVAILABLE';
  code: number | null;
  rootHash: string | null;
  originLabel: string;
  resultEvidence: TxRow['result'] | null;
  traceEvidence: TxRow['trace'] | null;
  eventEvidence: TxRow['event'] | null;
  cfoSignature: boolean | null;
  agentSignature: boolean | null;
  nonce: string | null;
  expirationLedger: number | null;
  feeStroops: string | null;
}

export interface ComparisonSummary {
  scenario: ComparisonScenario;
  checked: boolean;
  stale: boolean;
  sameRootVerified: boolean;
  allowedRootHash: string | null;
  postFreezeRootHash: string | null;
  rogueRootHash: string | null;
  originLabel: string;
  rows: Record<'allowed' | 'rogue' | 'over' | 'freeze' | 'postFreeze' | 'unfreeze', ComparisonRowView>;
}

const EXPECTED_PINS: ExpectedPins = {
  manifestId: proofPins.manifestId,
  witnessSha256: proofPins.witnessSha256,
  account: deploymentManifest.account,
  policy: deploymentManifest.policy,
  verifier: deploymentManifest.verifier,
  token: deploymentManifest.token,
  accountHash: deploymentManifest.accountHash,
  policyHash: deploymentManifest.policyHash,
  verifierHash: VERIFIER_WASM_HASH,
  policyBaseline: {
    cfo: deploymentManifest.cfo,
    token: deploymentManifest.token,
    merchant: deploymentManifest.merchant,
    ruleId: deploymentManifest.ruleId,
    periodLedgers: 120,
    maxPerTx: '5000000',
    rollingLimit: '50000000',
    frozen: false,
  },
  headers: proofPins.headers as ReadonlyArray<{
    key: 'allowed' | 'rogue' | 'over' | 'freeze' | 'postFreeze' | 'unfreeze';
    hash: string;
    ledger: number;
    headerHash: string;
  }>,
};

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(API_BASE + path, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Testnet evidence is unavailable.');
  return response.json() as Promise<T>;
}

export async function verifyChain(signal: AbortSignal, nowMs?: number): Promise<Report> {
  const raw = await readJson<unknown>('/api/verify-proofs', signal);
  return assertReport(raw, EXPECTED_PINS, nowMs);
}

function decodeHeader(encoded: string) {
  return JSON.parse(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')));
}

export function txOriginLabel(
  row: Pick<TxRow, 'provider' | 'result' | 'verified'> | null,
  stale = false
): string {
  if (!row) return 'Unavailable';
  if (stale) return 'Stale · recheck';
  if (row.verified && row.provider === 'rpc') return 'RPC now';
  if (row.provider === 'horizon' && row.result === 'anchored') return 'Horizon + saved trace';
  if (row.provider === 'saved' && row.result === 'captured') return 'Offline copy';
  return 'Unavailable';
}

export async function inspectPayment(signal: AbortSignal): Promise<InspectedWire> {
  const [quote, payment] = await Promise.all([
    fetch(API_BASE + '/api/mpp/oracle-quote', { signal, cache: 'no-store' }),
    readJson<WirePayment>('/api/mpp/wire', signal),
  ]);
  const header = quote.headers.get('WWW-Authenticate');
  const request = header?.match(/\brequest="([\w-]+)"/)?.[1];
  const challengeId = header?.match(/\bid="([^"]+)"/)?.[1] ?? null;
  const challengeExpires = header?.match(/\bexpires="([^"]+)"/)?.[1] ?? null;
  if (
    quote.status !== 402 ||
    !header?.startsWith('Payment ') ||
    !header.includes('method="stellar"') ||
    !header.includes('intent="charge"') ||
    !request
  ) {
    throw new Error('Missing Stellar charge challenge.');
  }
  const terms = decodeHeader(request);
  const receipt = decodeHeader(payment.receiptHeader);
  const invocation = payment.invocation;

  // Guard against any leaked secret/credential material in response
  const rawSerialized = JSON.stringify(payment);
  if (/sourceSignature|secretKey|envelopeXdr/i.test(rawSerialized)) {
    throw new Error('Inconsistent MPP payment evidence.');
  }

  const archivedAnchored = !payment.verified && payment.provider === 'horizon' && payment.result === 'anchored';

  if (
    terms.methodDetails?.network !== 'stellar:testnet' ||
    !terms.methodDetails?.credentialTypes?.includes('signedHash') ||
    terms.amount !== '1000000' ||
    terms.currency !== deploymentManifest.token ||
    terms.recipient !== deploymentManifest.merchant ||
    !isRealContractId(terms.currency) ||
    !/^[GC][A-Z2-7]{55}$/.test(terms.recipient) ||
    payment.source !== 'recorded-payment' ||
    payment.credentialType !== 'signedHash' ||
    !isRealTxHash(payment.hash) ||
    payment.hash !== deploymentManifest.proofs.allowed.hash ||
    receipt.reference !== payment.hash ||
    payment.receipt.reference !== payment.hash ||
    receipt.status !== 'success' ||
    receipt.method !== 'stellar' ||
    receipt.timestamp !== payment.receipt.timestamp ||
    payment.receipt.method !== receipt.method ||
    payment.receipt.status !== receipt.status ||
    ((payment.verified || archivedAnchored) &&
      (!invocation?.authEntry ||
        invocation.fn !== 'transfer' ||
        invocation.account !== deploymentManifest.account ||
        invocation.recipient !== deploymentManifest.merchant ||
        invocation.amount !== '1000000' ||
        invocation.authEntry.type !== 'sorobanCredentialsAddressV2' ||
        !payment.ledger ||
        invocation.authEntry.signatureExpirationLedger < payment.ledger))
  ) {
    throw new Error('Inconsistent MPP payment evidence.');
  }

  const sourceLabel = payment.verified
    ? 'Recorded payment · RPC now'
    : archivedAnchored
      ? 'Historical payment · Horizon + saved trace'
      : 'Recorded payment · unconfirmed';

  return {
    header,
    challengeId,
    challengeExpires,
    challengeExternalId: typeof terms.externalId === 'string' ? terms.externalId : null,
    amount: String(terms.amount),
    recipient: String(terms.recipient),
    currency: String(terms.currency),
    payment,
    sourceLabel,
  };
}

const LABELS: Record<'allowed' | 'rogue' | 'over' | 'freeze' | 'postFreeze' | 'unfreeze', string> = {
  allowed: 'Before freeze · Allowed',
  rogue: 'Different recipient · #4102',
  over: 'Over per-tx cap · #4103',
  freeze: 'CFO 1-tx freeze',
  postFreeze: 'After freeze · #4101',
  unfreeze: 'CFO unfreeze',
};

export function comparisonFrom(
  report: Report | null,
  scenario: ComparisonScenario,
  nowMs = Date.now()
): ComparisonSummary {
  const keys = ['allowed', 'rogue', 'over', 'freeze', 'postFreeze', 'unfreeze'] as const;
  const rows = {} as ComparisonSummary['rows'];
  const reportStale = Boolean(report && isReportStale(report, nowMs));

  for (const key of keys) {
    const tx = report?.transactions.find((t) => t.key === key) ?? null;
    const manifestRow = deploymentManifest.proofs[key];
    const manifestStatus: 'SUCCESS' | 'FAILED' = manifestRow.status === 'BLOCKED' ? 'FAILED' : 'SUCCESS';
    const manifestCode: number | null = 'code' in manifestRow ? manifestRow.code : null;
    const hasVerifiedResult = Boolean(
      tx &&
        !reportStale &&
        (tx.result === 'live' || tx.result === 'anchored' || tx.result === 'captured')
    );
    const verifiedLive = Boolean(tx && !reportStale && tx.verified && tx.provider === 'rpc');

    rows[key] = {
      key,
      label: LABELS[key],
      hash: hasVerifiedResult && tx ? tx.hash : manifestRow.hash,
      ledger: hasVerifiedResult && tx && tx.ledger !== null ? tx.ledger : manifestRow.ledger,
      manifestStatus,
      manifestCode,
      checked: hasVerifiedResult,
      verifiedLive,
      stale: reportStale,
      status: hasVerifiedResult && tx ? tx.status : 'UNAVAILABLE',
      code: hasVerifiedResult && tx ? tx.code : null,
      rootHash: hasVerifiedResult && tx ? tx.rootHash : null,
      originLabel: tx ? txOriginLabel(tx, reportStale) : 'Unchecked manifest record',
      resultEvidence: hasVerifiedResult && tx ? tx.result : null,
      traceEvidence: hasVerifiedResult && tx ? tx.trace : null,
      eventEvidence: hasVerifiedResult && tx ? tx.event : null,
      cfoSignature: hasVerifiedResult && tx ? tx.cfoSignature : null,
      agentSignature: hasVerifiedResult && tx ? tx.agentSignature : null,
      nonce: hasVerifiedResult && tx ? tx.invocation?.authEntry?.nonce ?? null : null,
      expirationLedger:
        hasVerifiedResult && tx ? tx.invocation?.authEntry?.signatureExpirationLedger ?? null : null,
      feeStroops: hasVerifiedResult && tx ? tx.feeStroops : null,
    };
  }

  const allowedTx = report?.transactions.find((t) => t.key === 'allowed') ?? null;
  const postFreezeTx = report?.transactions.find((t) => t.key === 'postFreeze') ?? null;
  const sameRootVerified = Boolean(
    report &&
      !reportStale &&
      report.sameRoot === true &&
      allowedTx?.rootHash &&
      postFreezeTx?.rootHash &&
      allowedTx.rootHash === postFreezeTx.rootHash &&
      allowedTx.cfoSignature === true &&
      postFreezeTx.cfoSignature === true &&
      allowedTx.agentSignature === true &&
      postFreezeTx.agentSignature === true
  );

  return {
    scenario,
    checked: Boolean(report && !reportStale),
    stale: reportStale,
    sameRootVerified,
    allowedRootHash: rows.allowed.rootHash,
    postFreezeRootHash: rows.postFreeze.rootHash,
    rogueRootHash: rows.rogue.rootHash,
    originLabel: allowedTx ? txOriginLabel(allowedTx, reportStale) : 'Unchecked manifest record',
    rows,
  };
}
