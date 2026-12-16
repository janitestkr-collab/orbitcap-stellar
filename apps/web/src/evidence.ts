import { API_BASE, isRealContractId, isRealTxHash } from './api.ts';

type Check = { verified: boolean; reason: string | null };
export interface ProofBundle {
  schema: string;
  network: string;
  checkedAt: string;
  ledger: number | null;
  verified: boolean;
  contracts: Array<Check & {
    key: string; address: string; hash: string | null; codeHash: string | null;
    expectedHash: string | null; executable: string | null;
  }>;
  policy: Check & {
    state: null | {
      frozen: boolean; maxPerTx: string; rollingLimit: string; remaining: string;
      periodLedgers: number; merchants: string[];
    };
  };
  transactions: Array<Check & {
    key: string; hash: string; status: string; ledger: number | null;
    code: number | null; expectedCode: number | null; expectedLedger: number;
    envelopeHash: string | null; rpcHash?: string;
  }>;
}

interface WirePayment extends Check {
  source: string;
  hash: string;
  ledger: number | null;
  invocation: null | {
    account: string; recipient: string; amount: string; fn: string;
    authEntry: { type: string; nonce: string; externalId: string; signatureExpirationLedger: number };
  };
  credentialType: string;
  receipt: { method: string; status: string; reference: string; timestamp: string };
  receiptHeader: string;
}

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(API_BASE + path, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Testnet evidence is unavailable.');
  return response.json() as Promise<T>;
}

// A green label needs the underlying evidence too. Preserve unverified rows
// with an explicit reason so partial RPC results are still exportable.
function hasEvidence(proof: ProofBundle) {
  const valid = [proof.policy, ...proof.contracts, ...proof.transactions].every(check =>
    check.verified === true ? check.reason === null : check.verified === false && Boolean(check.reason));
  const state = proof.policy.state;
  const validState = state && typeof state.frozen === 'boolean' && Number.isSafeInteger(state.periodLedgers) &&
    [state.maxPerTx, state.rollingLimit, state.remaining].every(value => /^\d+$/.test(value));
  return valid && (validState || (!proof.policy.verified && state === null)) &&
    (!proof.verified || (Number.isSafeInteger(proof.ledger) && Number(proof.ledger) > 0)) &&
    proof.contracts.every(c => isRealContractId(c.address) && (!c.verified || (c.key === 'token'
      ? c.executable === 'contractExecutableStellarAsset' && c.codeHash === null
      : c.executable === 'contractExecutableWasm' && isRealTxHash(c.codeHash) &&
        c.codeHash === c.hash && c.hash === c.expectedHash))) &&
    proof.transactions.every(t => !t.verified || (
      t.envelopeHash === t.hash && t.rpcHash === t.hash && Number.isSafeInteger(t.ledger) &&
      t.ledger === t.expectedLedger &&
      t.code === t.expectedCode && t.status === (t.code === null ? 'SUCCESS' : 'FAILED')));
}

export async function verifyChain(signal: AbortSignal) {
  const proof = await readJson<ProofBundle>('/api/verify-proofs', signal);
  const contracts = ['account', 'policy', 'verifier', 'token'];
  const transactions = ['allowed', 'rogue', 'over', 'freeze', 'postFreeze', 'unfreeze'];
  if (proof.schema !== 'orbitcap.proofs/v1' || proof.network !== 'testnet' ||
      proof.contracts.length !== contracts.length || proof.transactions.length !== transactions.length ||
      !contracts.every(key => proof.contracts.some(c => c.key === key)) ||
      !transactions.every(key => proof.transactions.some(t => t.key === key && isRealTxHash(t.hash))) ||
      !hasEvidence(proof) ||
      proof.verified !== [proof.policy, ...proof.contracts, ...proof.transactions].every(c => c.verified === true)) {
    throw new Error('Incomplete Testnet evidence.');
  }
  return proof;
}

function decodeHeader(encoded: string) {
  return JSON.parse(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')));
}

export async function inspectPayment(signal: AbortSignal) {
  const [quote, payment] = await Promise.all([
    fetch(API_BASE + '/api/mpp/oracle-quote', { signal, cache: 'no-store' }),
    readJson<WirePayment>('/api/mpp/wire', signal),
  ]);
  const header = quote.headers.get('WWW-Authenticate');
  const request = header?.match(/\brequest="([\w-]+)"/)?.[1];
  if (quote.status !== 402 || !header?.startsWith('Payment ') ||
      !header.includes('method="stellar"') || !header.includes('intent="charge"') || !request)
    throw new Error('Missing Stellar charge challenge.');
  const terms = decodeHeader(request);
  const receipt = decodeHeader(payment.receiptHeader);
  const invocation = payment.invocation;
  if (terms.methodDetails?.network !== 'stellar:testnet' ||
      !terms.methodDetails?.credentialTypes?.includes('signedHash') || !/^[1-9]\d*$/.test(terms.amount) ||
      !isRealContractId(terms.currency) || !/^[GC][A-Z2-7]{55}$/.test(terms.recipient) ||
      payment.source !== 'recorded-payment' || payment.credentialType !== 'signedHash' ||
      !isRealTxHash(payment.hash) || receipt.reference !== payment.hash ||
      payment.receipt.reference !== payment.hash || receipt.status !== 'success' ||
      receipt.method !== 'stellar' || receipt.timestamp !== payment.receipt.timestamp ||
      payment.receipt.method !== receipt.method || payment.receipt.status !== receipt.status ||
      (payment.verified && (!invocation?.authEntry || invocation.fn !== 'transfer' ||
        invocation.authEntry.type !== 'sorobanCredentialsAddressV2' || !payment.ledger ||
        invocation.authEntry.signatureExpirationLedger < payment.ledger))) {
    throw new Error('Inconsistent MPP payment evidence.');
  }
  return { header, amount: String(terms.amount), recipient: String(terms.recipient), payment };
}
