import type {
  ActionResult,
  AuditEvent,
  CallMethod,
  ChargePayload,
  ConnectionMode,
  ErrorCode,
  EventProvenance,
  MerchantEntry,
  OrbitCapState,
  PolicyConfig,
  ProbePreset,
  VerifiedProof,
} from './types';

const metaEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
export const API_BASE = metaEnv?.VITE_API_BASE?.replace(/\/$/, '') || '';

export const LIVE_RPC_PREVIEW_NOTICE =
  'Live RPC Preview (read-only) — 0.00 XLM moved; run npm run api with signing keys for on-chain tx';
export const LOCAL_POLICY_CHECK_NOTICE =
  'Local Policy Check (0 RPC calls) — evaluated locally; no on-chain tx or balance change';
export const RPC_UNAVAILABLE_NOTICE =
  'Live Stellar Testnet RPC preview unavailable — no balance or ledger state changed';

const STELLAR_EXPERT_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
const STELLAR_EXPERT_CONTRACT_BASE = 'https://stellar.expert/explorer/testnet/contract/';

export const TESTNET_ACCOUNT = 'CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG';
export const TESTNET_POLICY = 'CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5';
export const TESTNET_MERCHANT = 'GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H';
export const ROGUE_DESTINATION = 'GBXH7BHOLMS3FBJULMVPBOD2BUCETVDS7R4L3OJ2UQEPHBY46LXN2O4H';
export const DEFAULT_CHARGE_XLM = 0.1;
export const DEFAULT_CHARGE_STROOPS = '1000000';
export const MAX_STROOPS = 999_999_999_999_999_999n;

const ERROR_NAMES: Record<number, string> = {
  4101: 'AgentFrozen',
  4102: 'MerchantNotAllowed',
  4103: 'PerTxLimitExceeded',
  4104: 'RollingBudgetExceeded',
  4105: 'OnlyTransferAllowed',
};

export const DEFAULT_POLICY: PolicyConfig = {
  maxPerTxXlm: 0.5,
  rollingCapXlm: 5.0,
  maxPerTxStroops: '5000000',
  rollingCapStroops: '50000000',
  periodLedgers: 120,
  allowedMerchants: [
    {
      id: 'merchant-oracle',
      label: 'Approved Oracle',
      address: TESTNET_MERCHANT,
      endpoint: 'GET /api/mpp/oracle-quote',
    },
  ],
};

// Public verified Testnet proof records (mirrors deployments/testnet.json).
export const VERIFIED_TESTNET_PROOFS: VerifiedProof[] = [
  {
    key: 'allowed',
    label: 'Allowed MPP',
    ledger: 6248300,
    status: 'SUCCESS',
    code: null,
    errorName: null,
    hash: '0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a',
    url: `${STELLAR_EXPERT_TX_BASE}0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a`,
    deltaStroops: '-1000000',
  },
  {
    key: 'rogue',
    label: 'Rogue #4102',
    ledger: 6248301,
    status: 'BLOCKED',
    code: '#4102',
    errorName: 'MerchantNotAllowed',
    hash: 'aadc05738c88028fe80ee24f1342b93679dc89cfae84ff3d975e99f061df52a7',
    url: `${STELLAR_EXPERT_TX_BASE}aadc05738c88028fe80ee24f1342b93679dc89cfae84ff3d975e99f061df52a7`,
    deltaStroops: '0',
  },
  {
    key: 'over',
    label: 'Over Cap #4103',
    ledger: 6248302,
    status: 'BLOCKED',
    code: '#4103',
    errorName: 'PerTxLimitExceeded',
    hash: '48816d0b3edefde135de4f92100886b54f0e8f67929a82c9223e9c7763d94b5e',
    url: `${STELLAR_EXPERT_TX_BASE}48816d0b3edefde135de4f92100886b54f0e8f67929a82c9223e9c7763d94b5e`,
    deltaStroops: '0',
  },
  {
    key: 'freeze',
    label: 'Kill Switch Freeze',
    ledger: 6248303,
    status: 'SUCCESS',
    code: null,
    errorName: null,
    hash: '6797e21094ac29243cc73457c6caf7e92b1200015697dccac9962420bfc12f73',
    url: `${STELLAR_EXPERT_TX_BASE}6797e21094ac29243cc73457c6caf7e92b1200015697dccac9962420bfc12f73`,
    deltaStroops: null,
  },
  {
    key: 'postFreeze',
    label: 'Post-Freeze #4101',
    ledger: 6248305,
    status: 'BLOCKED',
    code: '#4101',
    errorName: 'AgentFrozen',
    hash: '568c07ebfba8fd9dbce2925c780fda068100917d95c0439679ebe6dfe255e32f',
    url: `${STELLAR_EXPERT_TX_BASE}568c07ebfba8fd9dbce2925c780fda068100917d95c0439679ebe6dfe255e32f`,
    deltaStroops: '0',
  },
  {
    key: 'unfreeze',
    label: 'Unfreeze Restore',
    ledger: 6248306,
    status: 'SUCCESS',
    code: null,
    errorName: null,
    hash: '4876a1f9f264037d73ebf2627c79194895aad15a9aa42a69db9c72e35ef8afc8',
    url: `${STELLAR_EXPERT_TX_BASE}4876a1f9f264037d73ebf2627c79194895aad15a9aa42a69db9c72e35ef8afc8`,
    deltaStroops: null,
  },
];

// --- Exact 7-decimal stroop (1e7) <-> XLM math ---

export type ParseStroopsResult =
  | { ok: true; stroops: bigint; stroopsStr: string }
  | { ok: false; error: string };

export function parseXlmToStroops(raw: string): ParseStroopsResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Amount must be a decimal XLM string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter an amount in XLM.' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Amount must be greater than 0 XLM.' };
  }
  if (/^\d+\.\d{8,}$/.test(trimmed)) {
    return {
      ok: false,
      error: 'Stellar supports at most 7 decimal places (minimum 0.0000001 XLM = 1 stroop).',
    };
  }
  if (!/^\d+(?:\.\d{1,7})?$/.test(trimmed)) {
    return { ok: false, error: 'Enter a valid positive XLM amount with up to 7 decimal places.' };
  }
  const [wholeStr, fracStr = ''] = trimmed.split('.');
  const stroops = BigInt(wholeStr) * 10_000_000n + BigInt(fracStr.padEnd(7, '0'));
  if (stroops <= 0n) {
    return { ok: false, error: 'Amount must be at least 0.0000001 XLM (1 stroop).' };
  }
  if (stroops > MAX_STROOPS) {
    return { ok: false, error: 'Amount exceeds maximum supported limit (18 stroop digits).' };
  }
  return { ok: true, stroops, stroopsStr: stroops.toString() };
}

export function formatStroopsExact(value: bigint | string | number): string {
  let raw: bigint;
  if (typeof value === 'bigint') {
    raw = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return '0';
    raw = BigInt(trimmed);
  } else {
    if (!Number.isFinite(value)) return '0';
    raw = BigInt(Math.trunc(value));
  }
  const sign = raw < 0n ? '-' : '';
  const abs = raw < 0n ? -raw : raw;
  const whole = abs / 10_000_000n;
  const frac = abs % 10_000_000n;
  if (frac === 0n) return `${sign}${whole.toString()}`;
  const fracTrimmed = frac.toString().padStart(7, '0').replace(/0+$/, '');
  return `${sign}${whole.toString()}.${fracTrimmed}`;
}

export function formatXlmInputExact(xlm: number, stroops?: string): string {
  if (typeof stroops === 'string' && /^\d+$/.test(stroops.trim())) {
    return formatStroopsExact(stroops.trim());
  }
  if (!Number.isFinite(xlm) || xlm < 0) return '0';
  const fixed = xlm.toFixed(7).replace(/\.?0+$/, '');
  return fixed || '0';
}

export function stroopsToXlm(value: string | number | bigint | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;
  try {
    const raw = typeof value === 'bigint' ? value : BigInt(String(value).trim());
    const sign = raw < 0n ? -1 : 1;
    const abs = raw < 0n ? -raw : raw;
    const whole = abs / 10_000_000n;
    const frac = abs % 10_000_000n;
    return sign * (Number(whole) + Number(frac) / 1e7);
  } catch {
    const n = Number(value);
    return Number.isFinite(n) ? n / 1e7 : 0;
  }
}

export function xlmToStroops(value: number | string): string {
  const raw = typeof value === 'string' ? value : formatXlmInputExact(value);
  const parsed = parseXlmToStroops(raw);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.stroopsStr;
}

export function formatXlm(value: number): string {
  if (!Number.isFinite(value)) return '0.00 XLM';
  const rounded2 = Number(value.toFixed(2));
  if (Math.abs(value - rounded2) > 1e-8) {
    const full = value.toFixed(7).replace(/0+$/, '');
    const parts = full.split('.');
    const frac = (parts[1] || '').length < 2 ? (parts[1] || '').padEnd(2, '0') : parts[1];
    return `${parts[0]}.${frac} XLM`;
  }
  return `${value.toFixed(2)} XLM`;
}

export function resolvePolicyStroops(policy: PolicyConfig): {
  maxPerTx: bigint;
  rollingCap: bigint;
} {
  const maxPerTx =
    typeof policy.maxPerTxStroops === 'string' && /^\d{1,18}$/.test(policy.maxPerTxStroops)
      ? BigInt(policy.maxPerTxStroops)
      : (() => {
          const r = parseXlmToStroops(formatXlmInputExact(policy.maxPerTxXlm));
          if (!r.ok) throw new Error(r.error);
          return r.stroops;
        })();
  const rollingCap =
    typeof policy.rollingCapStroops === 'string' && /^\d{1,18}$/.test(policy.rollingCapStroops)
      ? BigInt(policy.rollingCapStroops)
      : (() => {
          const r = parseXlmToStroops(formatXlmInputExact(policy.rollingCapXlm));
          if (!r.ok) throw new Error(r.error);
          return r.stroops;
        })();
  return { maxPerTx, rollingCap };
}

export function resolvePayloadStroops(payload: ChargePayload): bigint {
  if (typeof payload.amountStroops === 'string' && /^\d{1,18}$/.test(payload.amountStroops)) {
    const val = BigInt(payload.amountStroops);
    if (val >= 1n && val <= MAX_STROOPS) return val;
    throw new Error('Amount must be between 1 stroop and 18 digits.');
  }
  const raw =
    typeof payload.amountInput === 'string'
      ? payload.amountInput
      : formatXlmInputExact(payload.amountXlm);
  const parsed = parseXlmToStroops(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.stroops;
}

export interface RollingCapTriggerInfo {
  canTriggerLive: boolean;
  remainingStroops: string;
  maxPerTxStroops: string;
  amountStroops?: string;
  amountInput?: string;
  reason?: string;
}

export function getRollingCapTrigger(state: OrbitCapState): RollingCapTriggerInfo {
  const remaining = /^\d+$/.test(state.remainingStroops || '')
    ? BigInt(state.remainingStroops)
    : (() => {
        const raw = formatXlmInputExact(state.remainingXlm);
        if (raw === '0') return 0n;
        const p = parseXlmToStroops(raw);
        return p.ok ? p.stroops : 0n;
      })();
  const { maxPerTx } = resolvePolicyStroops(state.policy);
  if (remaining < maxPerTx) {
    const trigger = remaining + 1n;
    return {
      canTriggerLive: true,
      remainingStroops: remaining.toString(),
      maxPerTxStroops: maxPerTx.toString(),
      amountStroops: trigger.toString(),
      amountInput: formatStroopsExact(trigger),
    };
  }
  return {
    canTriggerLive: false,
    remainingStroops: remaining.toString(),
    maxPerTxStroops: maxPerTx.toString(),
    reason: `Check precedence: OrbitCapPolicy checks #4103 (amount > max_per_tx = ${formatStroopsExact(maxPerTx)} XLM) before #4104 (amount > remaining = ${formatStroopsExact(remaining)} XLM). Because remaining ≥ max per-tx, any single transfer exceeding remaining triggers #4103 first. Live #4104 preview unlocks once remaining < max per-tx.`,
  };
}

export function provenanceLabel(provenance: EventProvenance): string {
  switch (provenance) {
    case 'on_chain_tx':
      return 'On-Chain Tx';
    case 'live_rpc_preview':
      return 'Live RPC Preview';
    case 'local_policy_check':
      return 'Local Policy Check';
    case 'rpc_unavailable':
      return 'RPC Unavailable';
  }
}

export function isRealTxHash(hash: string | null | undefined): hash is string {
  return typeof hash === 'string' && /^[0-9a-fA-F]{64}$/.test(hash);
}

export function isRealContractId(id: string | null | undefined): id is string {
  return typeof id === 'string' && /^C[A-Z2-7]{55}$/.test(id);
}

export function stellarTxUrl(hash: string | null | undefined): string | null {
  return isRealTxHash(hash) ? `${STELLAR_EXPERT_TX_BASE}${hash}` : null;
}

export function stellarContractUrl(id: string | null | undefined): string | null {
  return isRealContractId(id) ? `${STELLAR_EXPERT_CONTRACT_BASE}${id}` : null;
}

export function truncateAddress(value: string, head = 5, tail = 4): string {
  if (!value || value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

function toErrorCode(raw: unknown): ErrorCode | null {
  if (typeof raw === 'number' && ERROR_NAMES[raw]) return `#${raw}` as ErrorCode;
  if (typeof raw === 'string') {
    const stripped = raw.replace(/^#/, '');
    const num = Number(stripped);
    if (ERROR_NAMES[num]) return `#${num}` as ErrorCode;
  }
  return null;
}

function merchantLabelForAddress(address: string, knownMerchant: string, idx = 0): string {
  if (address === knownMerchant) return 'Approved Oracle';
  if (address === ROGUE_DESTINATION) return 'Unlisted Rogue';
  return idx === 0 ? 'Approved Oracle' : `Merchant ${idx + 1}`;
}

function normalizeProofMap(rawProofs: unknown): VerifiedProof[] {
  if (!rawProofs || typeof rawProofs !== 'object') return VERIFIED_TESTNET_PROOFS;
  const obj = rawProofs as Record<string, Record<string, unknown>>;
  const order: Array<{ key: VerifiedProof['key']; label: string }> = [
    { key: 'allowed', label: 'Allowed MPP' },
    { key: 'rogue', label: 'Rogue #4102' },
    { key: 'over', label: 'Over Cap #4103' },
    { key: 'freeze', label: 'Kill Switch Freeze' },
    { key: 'postFreeze', label: 'Post-Freeze #4101' },
    { key: 'unfreeze', label: 'Unfreeze Restore' },
  ];
  const out: VerifiedProof[] = [];
  for (const { key, label } of order) {
    const item = obj[key];
    if (!item || !isRealTxHash(item.hash as string)) continue;
    const code = toErrorCode(item.code);
    out.push({
      key,
      label,
      ledger: Number(item.ledger ?? 0),
      status: String(item.status ?? 'SUCCESS').toUpperCase() === 'BLOCKED' ? 'BLOCKED' : 'SUCCESS',
      code,
      errorName:
        typeof item.error === 'string'
          ? item.error
          : code
            ? ERROR_NAMES[Number(code.slice(1))]
            : null,
      hash: String(item.hash),
      url:
        typeof item.url === 'string'
          ? item.url
          : `${STELLAR_EXPERT_TX_BASE}${String(item.hash)}`,
      deltaStroops: item.delta !== undefined ? String(item.delta) : null,
    });
  }
  return out.length > 0 ? out : VERIFIED_TESTNET_PROOFS;
}

function proofToAuditEvent(
  proof: VerifiedProof,
  merchantAddress: string,
  rogueAddress: string,
  maxPerTxXlm: number,
  mode: ConnectionMode
): AuditEvent {
  const baseTs = '2026-12-14T16:19:13Z';
  if (proof.key === 'allowed') {
    const amt = proof.deltaStroops ? Math.abs(stroopsToXlm(proof.deltaStroops)) : DEFAULT_CHARGE_XLM;
    return {
      id: `proof-${proof.key}-${proof.hash.slice(0, 8)}`,
      timestamp: baseTs,
      ledger: proof.ledger,
      verdict: 'settled',
      provenance: 'on_chain_tx',
      title: 'Oracle Quote MPP Settlement',
      endpoint: 'GET /api/mpp/oracle-quote',
      merchantLabel: 'Approved Oracle',
      destination: merchantAddress,
      amountXlm: amt,
      movedXlm: amt,
      latencyMs: 5100,
      errorCode: null,
      errorName: null,
      txHash: proof.hash,
      method: 'transfer',
      mode,
    };
  }
  if (proof.key === 'rogue') {
    return {
      id: `proof-${proof.key}-${proof.hash.slice(0, 8)}`,
      timestamp: '2026-12-14T16:19:18Z',
      ledger: proof.ledger,
      verdict: 'blocked',
      provenance: 'on_chain_tx',
      title: 'Rogue Exfil Attempt',
      endpoint: 'Prompt-Injection Attack',
      merchantLabel: 'Unlisted Rogue',
      destination: rogueAddress,
      amountXlm: DEFAULT_CHARGE_XLM,
      movedXlm: 0,
      latencyMs: 140,
      errorCode: '#4102',
      errorName: 'MerchantNotAllowed',
      txHash: proof.hash,
      method: 'transfer',
      mode,
    };
  }
  if (proof.key === 'over') {
    const overAmount = Number((maxPerTxXlm + 0.0000001).toFixed(7));
    return {
      id: `proof-${proof.key}-${proof.hash.slice(0, 8)}`,
      timestamp: '2026-12-14T16:19:23Z',
      ledger: proof.ledger,
      verdict: 'blocked',
      provenance: 'on_chain_tx',
      title: 'Per-Tx Cap Breach Blocked',
      endpoint: 'Over-Cap Charge Probe',
      merchantLabel: 'Approved Oracle',
      destination: merchantAddress,
      amountXlm: overAmount,
      movedXlm: 0,
      latencyMs: 160,
      errorCode: '#4103',
      errorName: 'PerTxLimitExceeded',
      txHash: proof.hash,
      method: 'transfer',
      mode,
    };
  }
  if (proof.key === 'freeze') {
    return {
      id: `proof-${proof.key}-${proof.hash.slice(0, 8)}`,
      timestamp: '2026-12-14T16:19:28Z',
      ledger: proof.ledger,
      verdict: 'frozen',
      provenance: 'on_chain_tx',
      title: '1-Tx Kill Switch Activated',
      endpoint: 'freeze_agent()',
      merchantLabel: 'All Agents Blocked',
      destination: TESTNET_POLICY,
      amountXlm: 0,
      movedXlm: 0,
      latencyMs: 4200,
      errorCode: '#4101',
      errorName: 'AgentFrozen',
      txHash: proof.hash,
      method: 'transfer',
      mode,
    };
  }
  if (proof.key === 'postFreeze') {
    return {
      id: `proof-${proof.key}-${proof.hash.slice(0, 8)}`,
      timestamp: '2026-12-14T16:19:38Z',
      ledger: proof.ledger,
      verdict: 'blocked',
      provenance: 'on_chain_tx',
      title: 'Post-Freeze Payment Blocked',
      endpoint: 'GET /api/mpp/oracle-quote',
      merchantLabel: 'Approved Oracle',
      destination: merchantAddress,
      amountXlm: DEFAULT_CHARGE_XLM,
      movedXlm: 0,
      latencyMs: 130,
      errorCode: '#4101',
      errorName: 'AgentFrozen',
      txHash: proof.hash,
      method: 'transfer',
      mode,
    };
  }
  return {
    id: `proof-${proof.key}-${proof.hash.slice(0, 8)}`,
    timestamp: '2026-12-14T16:19:43Z',
    ledger: proof.ledger,
    verdict: 'unfrozen',
    provenance: 'on_chain_tx',
    title: 'Agent Policy Restored',
    endpoint: 'unfreeze_agent()',
    merchantLabel: 'Allowlist Active',
    destination: TESTNET_POLICY,
    amountXlm: 0,
    movedXlm: 0,
    latencyMs: 4400,
    errorCode: null,
    errorName: null,
    txHash: proof.hash,
    method: 'transfer',
    mode,
  };
}

function normalizeContractEvent(
  raw: Record<string, unknown>,
  knownMerchant: string,
  policyId: string,
  mode: ConnectionMode,
  idx: number
): AuditEvent | null {
  const type = String(raw.type ?? '').toLowerCase();
  const hash = isRealTxHash(raw.hash as string) ? String(raw.hash) : null;
  const ledger = Number(raw.ledger ?? 0);
  const timestamp = typeof raw.time === 'string' && raw.time ? raw.time : new Date().toISOString();
  const data = (raw.data ?? {}) as Record<string, unknown>;

  if (type === 'spend_authorized') {
    const dest = String(data.merchant ?? knownMerchant);
    const amt = stroopsToXlm(data.amount as string);
    return {
      id: `chain-spend-${hash ?? idx}`,
      timestamp,
      ledger,
      verdict: 'settled',
      provenance: 'on_chain_tx',
      title: 'Oracle Quote MPP Settlement',
      endpoint: 'GET /api/mpp/oracle-quote',
      merchantLabel: merchantLabelForAddress(dest, knownMerchant),
      destination: dest,
      amountXlm: amt,
      movedXlm: amt,
      latencyMs: 5000,
      errorCode: null,
      errorName: null,
      txHash: hash,
      method: 'transfer',
      mode,
    };
  }
  if (type === 'agent_frozen') {
    return {
      id: `chain-freeze-${hash ?? idx}`,
      timestamp,
      ledger,
      verdict: 'frozen',
      provenance: 'on_chain_tx',
      title: '1-Tx Kill Switch Activated',
      endpoint: 'freeze_agent()',
      merchantLabel: 'All Agents Blocked',
      destination: policyId,
      amountXlm: 0,
      movedXlm: 0,
      latencyMs: 4200,
      errorCode: '#4101',
      errorName: 'AgentFrozen',
      txHash: hash,
      method: 'transfer',
      mode,
    };
  }
  if (type === 'agent_unfrozen') {
    return {
      id: `chain-unfreeze-${hash ?? idx}`,
      timestamp,
      ledger,
      verdict: 'unfrozen',
      provenance: 'on_chain_tx',
      title: 'Agent Policy Restored',
      endpoint: 'unfreeze_agent()',
      merchantLabel: 'Allowlist Active',
      destination: policyId,
      amountXlm: 0,
      movedXlm: 0,
      latencyMs: 4400,
      errorCode: null,
      errorName: null,
      txHash: hash,
      method: 'transfer',
      mode,
    };
  }
  if (type === 'policy_updated' || type === 'policy_installed') {
    return {
      id: `chain-policy-${hash ?? idx}`,
      timestamp,
      ledger,
      verdict: 'policy_updated',
      provenance: 'on_chain_tx',
      title: type === 'policy_installed' ? 'Spend Policy Installed' : 'Spend Policy Updated',
      endpoint: type === 'policy_installed' ? 'install()' : 'update_policy()',
      merchantLabel: 'OrbitCap Policy',
      destination: policyId,
      amountXlm: 0,
      movedXlm: 0,
      latencyMs: 4500,
      errorCode: null,
      errorName: null,
      txHash: hash,
      method: 'transfer',
      mode,
    };
  }
  return null;
}

function normalizeAttempt(
  raw: Record<string, unknown>,
  knownMerchant: string,
  rogueAddress: string,
  maxPerTxXlm: number,
  mode: ConnectionMode,
  idx: number
): AuditEvent {
  const scenario = String(raw.scenario ?? 'allowed');
  const blocked = String(raw.status ?? '').toUpperCase() === 'BLOCKED' || Boolean(raw.code);
  const code = toErrorCode(raw.code);
  const hash = isRealTxHash(raw.hash as string) ? String(raw.hash) : null;
  const provenance: EventProvenance = hash ? 'on_chain_tx' : 'live_rpc_preview';
  const amountXlm =
    scenario === 'over'
      ? Number((maxPerTxXlm + 0.0000001).toFixed(7))
      : raw.delta && BigInt(String(raw.delta)) !== 0n
        ? Math.abs(stroopsToXlm(raw.delta as string))
        : DEFAULT_CHARGE_XLM;

  return {
    id: `attempt-${scenario}-${hash ?? idx}`,
    timestamp:
      typeof (raw.receipt as Record<string, unknown> | undefined)?.timestamp === 'string'
        ? String((raw.receipt as Record<string, unknown>).timestamp)
        : new Date().toISOString(),
    ledger: Number(raw.ledger ?? 0),
    verdict: blocked ? 'blocked' : hash ? 'settled' : 'preview_allowed',
    provenance,
    title: blocked
      ? scenario === 'rogue'
        ? 'Rogue Exfil Attempt'
        : scenario === 'over'
          ? 'Per-Tx Cap Breach Blocked'
          : hash
            ? 'Charge Blocked On-Chain'
            : 'Charge Blocked (Live RPC Preview)'
      : 'Oracle Quote MPP Settlement',
    endpoint:
      scenario === 'rogue'
        ? 'Prompt-Injection Attack'
        : scenario === 'over'
          ? 'Over-Cap Charge Probe'
          : 'GET /api/mpp/oracle-quote',
    merchantLabel: scenario === 'rogue' ? 'Unlisted Rogue' : 'Approved Oracle',
    destination: scenario === 'rogue' ? rogueAddress : knownMerchant,
    amountXlm,
    movedXlm: blocked || !hash ? 0 : amountXlm,
    latencyMs: blocked ? 150 : 5100,
    errorCode: code,
    errorName:
      typeof raw.error === 'string' ? raw.error : code ? ERROR_NAMES[Number(code.slice(1))] : null,
    txHash: hash,
    method: 'transfer',
    mode,
  };
}

function mergeEvents(
  primary: AuditEvent[],
  secondary: AuditEvent[],
  proofs: AuditEvent[]
): AuditEvent[] {
  const byHash = new Map<string, AuditEvent>();
  const unhashed: AuditEvent[] = [];

  const insert = (evt: AuditEvent) => {
    if (evt.txHash) {
      if (!byHash.has(evt.txHash)) byHash.set(evt.txHash, evt);
    } else {
      unhashed.push(evt);
    }
  };

  for (const e of primary) insert(e);
  for (const e of proofs) insert(e);
  for (const e of secondary) insert(e);

  return [...unhashed, ...byHash.values()]
    .sort((a, b) => b.ledger - a.ledger || b.timestamp.localeCompare(a.timestamp))
    .slice(0, 64);
}

function createInitialOfflineState(): OrbitCapState {
  const mode: ConnectionMode = 'preview';
  const proofEvents = VERIFIED_TESTNET_PROOFS.map((p) =>
    proofToAuditEvent(p, TESTNET_MERCHANT, ROGUE_DESTINATION, DEFAULT_POLICY.maxPerTxXlm, mode)
  );
  const events = mergeEvents([], [], proofEvents);
  const lastAllowed = events.find((e) => e.verdict === 'settled') ?? null;
  const lastAttack = events.find((e) => e.verdict === 'blocked' && e.errorCode === '#4102') ?? null;

  return {
    mode,
    signingEnabled: false,
    frozen: false,
    freezeTxHash: null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm: 249.8,
    vaultBalanceStroops: '2498000000',
    rollingSpentXlm: 0,
    rollingSpentStroops: '0',
    remainingXlm: DEFAULT_POLICY.rollingCapXlm,
    remainingStroops: DEFAULT_POLICY.rollingCapStroops ?? '50000000',
    rogueAddress: ROGUE_DESTINATION,
    policy: structuredClone(DEFAULT_POLICY),
    network: {
      network: 'Stellar Testnet',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      ledgerSequence: 6248306,
      protocolVersion: 30,
      smartAccountId: TESTNET_ACCOUNT,
      policyContractId: TESTNET_POLICY,
      ruleId: 0,
    },
    proofs: VERIFIED_TESTNET_PROOFS,
    events,
    lastAllowedEvent: lastAllowed,
    lastAttackEvent: lastAttack,
    runtimeNotice: null,
  };
}

let sandboxFreezeActive = false;
let sandboxPolicyOverrideActive = false;

export function resetSandboxOverlay(): void {
  sandboxFreezeActive = false;
  sandboxPolicyOverrideActive = false;
}

export function isSandboxOverlayActive(): boolean {
  return sandboxFreezeActive || sandboxPolicyOverrideActive;
}

function normalizeLiveState(
  rawState: Record<string, unknown>,
  rawEventsPayload?: Record<string, unknown> | null
): OrbitCapState {
  const signingEnabled =
    typeof rawState.signingEnabled === 'boolean'
      ? rawState.signingEnabled
      : rawState.mode === 'signed';
  const mode: ConnectionMode =
    signingEnabled && rawState.mode === 'signed'
      ? 'signed'
      : rawState.mode === 'edge-rpc' || !signingEnabled
        ? 'edge-rpc'
        : 'signed';

  const configRaw = (rawState.config ?? {}) as Record<string, unknown>;
  const knownMerchant =
    typeof rawState.merchant === 'string' && rawState.merchant ? rawState.merchant : TESTNET_MERCHANT;
  const rogueAddress =
    typeof rawState.rogue === 'string' && rawState.rogue ? rawState.rogue : ROGUE_DESTINATION;
  const policyContractId =
    typeof rawState.policy === 'string' && isRealContractId(rawState.policy)
      ? rawState.policy
      : TESTNET_POLICY;
  const smartAccountId =
    typeof rawState.account === 'string' && isRealContractId(rawState.account)
      ? rawState.account
      : TESTNET_ACCOUNT;

  const allowedRaw = Array.isArray(configRaw.allowed_merchants)
    ? (configRaw.allowed_merchants as string[])
    : [knownMerchant];

  const allowedMerchants: MerchantEntry[] = allowedRaw.map((address, idx) => ({
    id: `merchant-${idx}`,
    label: merchantLabelForAddress(address, knownMerchant, idx),
    address,
    endpoint: address === knownMerchant ? 'GET /api/mpp/oracle-quote' : undefined,
  }));

  const maxPerTxStroops =
    typeof configRaw.max_per_tx === 'string' && /^\d+$/.test(configRaw.max_per_tx)
      ? configRaw.max_per_tx
      : (DEFAULT_POLICY.maxPerTxStroops ?? '5000000');
  const rollingCapStroops =
    typeof configRaw.rolling_limit === 'string' && /^\d+$/.test(configRaw.rolling_limit)
      ? configRaw.rolling_limit
      : (DEFAULT_POLICY.rollingCapStroops ?? '50000000');
  const maxPerTxXlm = stroopsToXlm(maxPerTxStroops);
  const rollingCapXlm = stroopsToXlm(rollingCapStroops);
  const periodLedgers = Number(configRaw.period_ledgers ?? DEFAULT_POLICY.periodLedgers);

  const vaultBalanceStroops =
    rawState.balance !== undefined && /^\d+$/.test(String(rawState.balance))
      ? String(rawState.balance)
      : '0';
  const rollingSpentStroops =
    rawState.spent !== undefined && /^\d+$/.test(String(rawState.spent))
      ? String(rawState.spent)
      : '0';
  const computedRemaining =
    BigInt(rollingCapStroops) > BigInt(rollingSpentStroops)
      ? (BigInt(rollingCapStroops) - BigInt(rollingSpentStroops)).toString()
      : '0';
  const remainingStroops =
    rawState.remaining !== undefined && /^\d+$/.test(String(rawState.remaining))
      ? String(rawState.remaining)
      : computedRemaining;

  const vaultBalanceXlm = stroopsToXlm(vaultBalanceStroops);
  const rollingSpentXlm = stroopsToXlm(rollingSpentStroops);
  const remainingXlm = stroopsToXlm(remainingStroops);

  const proofs = normalizeProofMap(rawState.proofs ?? rawEventsPayload?.proofs);
  const proofEvents = proofs.map((p) =>
    proofToAuditEvent(p, knownMerchant, rogueAddress, maxPerTxXlm, mode)
  );

  const attemptsRaw = Array.isArray(rawEventsPayload?.attempts)
    ? (rawEventsPayload.attempts as Record<string, unknown>[])
    : [];
  const attemptEvents = attemptsRaw.map((a, idx) =>
    normalizeAttempt(a, knownMerchant, rogueAddress, maxPerTxXlm, mode, idx)
  );

  const chainRaw = Array.isArray(rawEventsPayload?.events)
    ? (rawEventsPayload.events as Record<string, unknown>[])
    : [];
  const chainEvents = chainRaw
    .map((e, idx) => normalizeContractEvent(e, knownMerchant, policyContractId, mode, idx))
    .filter((e): e is AuditEvent => e !== null);

  const events = mergeEvents(attemptEvents, chainEvents, proofEvents);

  const lastAllowed =
    events.find((e) => e.verdict === 'settled') ??
    proofEvents.find((e) => e.verdict === 'settled') ??
    null;

  const lastAttack =
    events.find((e) => e.verdict === 'blocked' && e.errorCode === '#4102') ??
    events.find((e) => e.verdict === 'blocked') ??
    null;

  const frozen = Boolean(rawState.frozen);
  const latestFreezeEvt = events.find((e) => e.verdict === 'frozen' && e.txHash);

  return {
    mode,
    signingEnabled,
    enforcePreview: rawState.enforcePreview === true,
    frozen,
    freezeTxHash: frozen ? (latestFreezeEvt?.txHash ?? null) : null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm,
    vaultBalanceStroops,
    rollingSpentXlm,
    rollingSpentStroops,
    remainingXlm,
    remainingStroops,
    rogueAddress,
    policy: {
      maxPerTxXlm,
      rollingCapXlm,
      maxPerTxStroops,
      rollingCapStroops,
      periodLedgers,
      allowedMerchants:
        allowedMerchants.length > 0
          ? allowedMerchants
          : structuredClone(DEFAULT_POLICY.allowedMerchants),
    },
    network: {
      network: 'Stellar Testnet',
      rpcUrl: 'https://soroban-testnet.stellar.org',
      ledgerSequence: Number(rawState.ledger ?? 0),
      protocolVersion: Number(rawState.protocolVersion ?? 30),
      smartAccountId,
      policyContractId,
      ruleId: Number(rawState.ruleId ?? 0),
    },
    proofs,
    events,
    lastAllowedEvent: lastAllowed,
    lastAttackEvent: lastAttack,
    runtimeNotice: null,
  };
}

class ApiHttpError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(body.error ?? `API ${status}`));
    this.status = status;
    this.body = body;
  }
}

async function fetchJson<T>(path: string, init?: RequestInit, timeoutMs = 12000): Promise<T> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers || {}),
      },
      signal: controller.signal,
    });
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error(`Non-JSON response (${response.status})`);
    }
    const parsed = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new ApiHttpError(response.status, parsed);
    }
    return parsed as T;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function evaluateLocalPolicyCheck(
  state: OrbitCapState,
  payload: ChargePayload,
  isAttackContext: boolean,
  note = LOCAL_POLICY_CHECK_NOTICE
): ActionResult {
  const next = structuredClone(state);
  const method: CallMethod = payload.method || 'transfer';
  const amountStroops = resolvePayloadStroops(payload);
  const amountXlm = stroopsToXlm(amountStroops);
  const destination = payload.destination.trim();
  const { maxPerTx } = resolvePolicyStroops(next.policy);
  const remainingStroops = /^\d+$/.test(next.remainingStroops || '')
    ? BigInt(next.remainingStroops)
    : 0n;

  const isAllowedMerchant = next.policy.allowedMerchants.some(
    (m) => m.address.toUpperCase() === destination.toUpperCase()
  );

  let errorCode: ErrorCode | null = null;
  let errorName: string | null = null;

  if (method !== 'transfer') {
    errorCode = '#4105';
    errorName = 'OnlyTransferAllowed';
  } else if (next.frozen) {
    errorCode = '#4101';
    errorName = 'AgentFrozen';
  } else if (!isAllowedMerchant) {
    errorCode = '#4102';
    errorName = 'MerchantNotAllowed';
  } else if (amountStroops <= 0n || amountStroops > maxPerTx) {
    errorCode = '#4103';
    errorName = 'PerTxLimitExceeded';
  } else if (amountStroops > remainingStroops) {
    errorCode = '#4104';
    errorName = 'RollingBudgetExceeded';
  }

  const allowed = errorCode === null;
  // Local Policy Check NEVER mutates vaultBalance, ledgerSequence, rollingSpent, or remaining.
  next.runtimeNotice = note;

  const event: AuditEvent = {
    id: `evt-local-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: allowed ? 'local_allowed' : 'blocked',
    provenance: 'local_policy_check',
    title: allowed
      ? `${payload.merchantLabel} Allowed (Local Policy Check)`
      : isAttackContext
        ? `${payload.merchantLabel} Blocked (Local Policy Check)`
        : `${payload.merchantLabel} Blocked (Local Policy Check)`,
    endpoint:
      payload.endpoint ||
      (method !== 'transfer'
        ? `SAC ${method}()`
        : isAttackContext
          ? 'Prompt-Injection Attack'
          : 'GET /api/mpp/oracle-quote'),
    merchantLabel: payload.merchantLabel,
    destination,
    amountXlm,
    movedXlm: 0,
    latencyMs: 5,
    errorCode,
    errorName,
    txHash: null,
    method,
    mode: next.mode,
    executionNote: note,
  };

  next.events = [event, ...next.events].slice(0, 64);
  if (isAttackContext) {
    next.lastAttackEvent = event;
  } else {
    next.lastAllowedEvent = event;
  }
  return { state: next, event };
}

function createRpcUnavailableResult(
  currentState: OrbitCapState,
  payload: ChargePayload,
  isAttackContext: boolean,
  errMsg: string,
  latencyMs: number
): ActionResult {
  const next = structuredClone(currentState);
  let amountXlm = Number.isFinite(payload.amountXlm) ? payload.amountXlm : 0;
  try {
    amountXlm = stroopsToXlm(resolvePayloadStroops(payload));
  } catch {
    // Keep display amount as-is if already unavailable
  }
  const note = `${RPC_UNAVAILABLE_NOTICE} (${errMsg})`;
  next.runtimeNotice = note;

  const event: AuditEvent = {
    id: `evt-unavailable-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    ledger: currentState.network.ledgerSequence,
    verdict: 'unavailable',
    provenance: 'rpc_unavailable',
    title: `${payload.merchantLabel} RPC Preview Unavailable`,
    endpoint:
      payload.endpoint ||
      (isAttackContext ? 'Prompt-Injection Attack' : 'GET /api/mpp/oracle-quote'),
    merchantLabel: payload.merchantLabel,
    destination: payload.destination.trim(),
    amountXlm,
    movedXlm: 0,
    latencyMs,
    errorCode: null,
    errorName: errMsg,
    txHash: null,
    method: payload.method || 'transfer',
    mode: next.mode,
    executionNote: note,
  };

  next.events = [event, ...next.events].slice(0, 64);
  if (isAttackContext) {
    next.lastAttackEvent = event;
  } else {
    next.lastAllowedEvent = event;
  }
  return { state: next, event };
}

function runFrozenProbe(current: OrbitCapState): ActionResult {
  const primary = current.policy.allowedMerchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];
  const result = evaluateLocalPolicyCheck(
    { ...current, frozen: true },
    {
      merchantLabel: primary.label, destination: primary.address, endpoint: 'Frozen agent check',
      amountXlm: DEFAULT_CHARGE_XLM, amountStroops: DEFAULT_CHARGE_STROOPS, method: 'transfer',
    }, true, 'Local freeze scenario. No RPC call or change to the live policy.'
  );
  result.state.frozen = current.frozen;
  return result;
}

export function runLocalRollingCapDemo(
  currentState: OrbitCapState,
  merchant?: MerchantEntry
): ActionResult {
  const primary = merchant ?? currentState.policy.allowedMerchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];
  const { maxPerTx, rollingCap } = resolvePolicyStroops(currentState.policy);
  const simulatedRemaining = maxPerTx > 1n ? maxPerTx - 1n : 0n;
  const simulatedSpent = rollingCap > simulatedRemaining ? rollingCap - simulatedRemaining : rollingCap;
  const attemptStroops = maxPerTx;
  const note = `Local window with ${formatStroopsExact(simulatedSpent)} XLM of hypothetical spend. ${formatStroopsExact(simulatedRemaining)} XLM left. No RPC call or change to live balances.`;

  const result = evaluateLocalPolicyCheck(
    { ...currentState, remainingStroops: simulatedRemaining.toString() },
    {
      endpoint: 'Local cumulative window', merchantLabel: primary.label, destination: primary.address,
      amountXlm: stroopsToXlm(attemptStroops), amountStroops: attemptStroops.toString(), method: 'transfer',
    }, true, note
  );
  result.state.remainingStroops = currentState.remainingStroops;
  return result;
}

// Arena presets are always read-only, including when the API has a signer.
export async function runRuleProbe(current: OrbitCapState, preset: ProbePreset): Promise<ActionResult> {
  if (preset === 'frozen' && !current.frozen) return runFrozenProbe(current);
  const primary = current.policy.allowedMerchants[0] ?? DEFAULT_POLICY.allowedMerchants[0];
  let amountStroops = DEFAULT_CHARGE_STROOPS;
  if (preset === 'rolling') {
    const trigger = getRollingCapTrigger(current);
    if (!trigger.amountStroops) return runLocalRollingCapDemo(current, primary);
    amountStroops = trigger.amountStroops;
  }
  if (preset === 'over') amountStroops = (resolvePolicyStroops(current.policy).maxPerTx + 1n).toString();
  const method = preset === 'approve' || preset === 'transfer_from' || preset === 'burn' ? preset : 'transfer';
  const rogue = preset === 'rogue';
  return runCustomProbe(current, {
    endpoint: method !== 'transfer' ? `SAC ${method}()` :
      rogue ? 'Unlisted merchant' : preset === 'over' ? 'Per-transaction cap' :
      preset === 'frozen' ? 'Frozen agent check' : 'Rolling cap',
    merchantLabel: rogue ? 'Unlisted Rogue' : primary.label,
    destination: rogue ? current.rogueAddress : primary.address,
    amountXlm: stroopsToXlm(amountStroops), amountStroops, method,
  }, true);
}

async function executeLivePreviewRpc(
  currentState: OrbitCapState,
  payload: ChargePayload,
  isAttackContext: boolean
): Promise<ActionResult> {
  const started = performance.now();
  const method: CallMethod = payload.method || 'transfer';

  // Older servers only implement preview(account, rule, merchant, amount).
  // Never send a method they would silently treat as an ordinary transfer.
  if (method !== 'transfer' && !currentState.enforcePreview) {
    return evaluateLocalPolicyCheck(
      currentState,
      payload,
      isAttackContext,
      `Local Policy Check (0 RPC calls) — OrbitCapPolicy::enforce() rejects non-transfer SAC ${method}() with #4105 OnlyTransferAllowed.`
    );
  }

  // If the user applied local-only sandbox overrides in Edge RPC mode, evaluate locally with explicit label.
  if (currentState.mode === 'edge-rpc' && isSandboxOverlayActive()) {
    return evaluateLocalPolicyCheck(
      currentState,
      payload,
      isAttackContext,
      'Local Policy Check (0 RPC calls) — evaluated against local sandbox overrides; no on-chain tx.'
    );
  }

  const amountStroops = resolvePayloadStroops(payload);
  const amountXlm = stroopsToXlm(amountStroops);

  try {
    const raw = await fetchJson<Record<string, unknown>>('/api/preview', {
      method: 'POST',
      body: JSON.stringify({
        method,
        merchant: payload.destination.trim(),
        amount: amountStroops.toString(),
      }),
    });

    const latencyMs = Math.max(40, Math.round(performance.now() - started));
    const next = structuredClone(currentState);
    const rpcLedger = Number(raw.ledger ?? 0) || currentState.network.ledgerSequence;

    if (method !== 'transfer' && (
      raw.method !== method || raw.entrypoint !== 'enforce' || raw.status !== 'BLOCKED' ||
      raw.code !== 4105 || raw.error !== 'OnlyTransferAllowed' || !Number.isSafeInteger(raw.ledger) ||
      Number(raw.ledger) < 1
    )) throw new Error('Unconfirmed enforcement result');
    if (raw.status !== 'ALLOWED' && (raw.status !== 'BLOCKED' || !toErrorCode(raw.code))) {
      throw new Error('Invalid preview result');
    }
    const allowed = raw.status === 'ALLOWED';
    const errorCode = allowed ? null : toErrorCode(raw.code);
    const errorName = allowed
      ? null
      : typeof raw.error === 'string'
        ? raw.error
        : errorCode
          ? ERROR_NAMES[Number(errorCode.slice(1))]
          : 'PolicyRejected';

    const previewNote = method !== 'transfer'
      ? `enforce() rejected ${method} at ledger #${rpcLedger}. Read-only RPC, 0.00 XLM moved.`
      : allowed && raw.remaining !== undefined
        ? `Live RPC Preview (read-only) — 0.00 XLM moved; simulated remaining ${formatStroopsExact(String(raw.remaining))} XLM @ Ledger #${rpcLedger.toLocaleString()}`
        : LIVE_RPC_PREVIEW_NOTICE;

    // Live RPC Preview NEVER mutates vaultBalance, ledgerSequence, rollingSpent, or remaining.
    if (currentState.mode === 'edge-rpc') {
      next.runtimeNotice = previewNote;
    }

    const event: AuditEvent = {
      id: `evt-rpc-preview-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      timestamp: new Date().toISOString(),
      ledger: rpcLedger,
      verdict: allowed ? 'preview_allowed' : 'blocked',
      provenance: 'live_rpc_preview',
      title: method !== 'transfer'
        ? `Blocked ${method}()`
        : allowed
          ? `${payload.merchantLabel} Allowed (Live RPC Preview)`
          : `${payload.merchantLabel} Blocked (Live RPC Preview)`,
      endpoint:
        payload.endpoint ||
        (isAttackContext ? 'Prompt-Injection Attack' : 'GET /api/mpp/oracle-quote'),
      merchantLabel: payload.merchantLabel,
      destination: payload.destination.trim(),
      amountXlm,
      movedXlm: 0,
      latencyMs,
      errorCode,
      errorName,
      txHash: null,
      method,
      mode: next.mode,
      executionNote: previewNote,
    };

    next.events = [event, ...next.events].slice(0, 64);
    if (isAttackContext) {
      next.lastAttackEvent = event;
    } else {
      next.lastAllowedEvent = event;
    }
    return { state: next, event };
  } catch (err) {
    const latencyMs = Math.max(20, Math.round(performance.now() - started));
    const errMsg =
      err instanceof Error && err.message ? err.message : 'Unable to reach Stellar Testnet RPC';
    return createRpcUnavailableResult(currentState, payload, isAttackContext, errMsg, latencyMs);
  }
}

export async function getOrbitCapState(): Promise<OrbitCapState> {
  try {
    const [rawState, rawEvents] = await Promise.all([
      fetchJson<Record<string, unknown>>('/api/state', undefined, 12000),
      fetchJson<Record<string, unknown>>('/api/events', undefined, 12000).catch(() => null),
    ]);
    resetSandboxOverlay();
    return normalizeLiveState(rawState, rawEvents);
  } catch {
    return createInitialOfflineState();
  }
}

export async function runAllowedCharge(
  currentState: OrbitCapState,
  payload: ChargePayload
): Promise<ActionResult> {
  if (payload.method && payload.method !== 'transfer') return runCustomProbe(currentState, payload, true);
  if (currentState.mode === 'signed' && currentState.signingEnabled) {
    const started = performance.now();
    const proof = await fetchJson<Record<string, unknown>>(
      '/api/charge',
      {
        method: 'POST',
        body: JSON.stringify({ scenario: 'allowed' }),
      },
      45000
    );
    const latencyMs = Math.max(100, Math.round(performance.now() - started));
    const refreshed = await getOrbitCapState();
    const evt = normalizeAttempt(
      proof,
      refreshed.policy.allowedMerchants[0]?.address ?? TESTNET_MERCHANT,
      refreshed.rogueAddress,
      refreshed.policy.maxPerTxXlm,
      'signed',
      0
    );
    evt.latencyMs = latencyMs;
    refreshed.lastAllowedEvent = evt;
    return { state: refreshed, event: evt };
  }

  if (currentState.mode === 'edge-rpc') {
    return executeLivePreviewRpc(currentState, payload, false);
  }

  return evaluateLocalPolicyCheck(
    currentState,
    payload,
    false,
    'Local Policy Check (offline, 0 RPC calls) — no balance or ledger state changed.'
  );
}

export async function runAttackSimulation(
  currentState: OrbitCapState,
  payload: ChargePayload
): Promise<ActionResult> {
  if (payload.method && payload.method !== 'transfer') return runCustomProbe(currentState, payload, true);
  if (currentState.mode === 'signed' && currentState.signingEnabled) {
    const started = performance.now();
    const isAllowedMerchant = currentState.policy.allowedMerchants.some(
      (m) => m.address.toUpperCase() === payload.destination.trim().toUpperCase()
    );
    const scenario = !isAllowedMerchant ? 'rogue' : 'over';
    const proof = await fetchJson<Record<string, unknown>>(
      '/api/charge',
      {
        method: 'POST',
        body: JSON.stringify({ scenario }),
      },
      45000
    );
    const latencyMs = Math.max(100, Math.round(performance.now() - started));
    const refreshed = await getOrbitCapState();
    const evt = normalizeAttempt(
      proof,
      refreshed.policy.allowedMerchants[0]?.address ?? TESTNET_MERCHANT,
      refreshed.rogueAddress,
      refreshed.policy.maxPerTxXlm,
      'signed',
      0
    );
    evt.latencyMs = latencyMs;
    refreshed.lastAttackEvent = evt;
    return { state: refreshed, event: evt };
  }

  if (currentState.mode === 'edge-rpc') {
    return executeLivePreviewRpc(currentState, payload, true);
  }

  return evaluateLocalPolicyCheck(
    currentState,
    payload,
    true,
    'Local Policy Check (offline, 0 RPC calls) — no balance or ledger state changed.'
  );
}

export async function runCustomProbe(
  currentState: OrbitCapState,
  payload: ChargePayload,
  asAttack: boolean
): Promise<ActionResult> {
  if (currentState.mode === 'signed' || currentState.mode === 'edge-rpc') {
    return executeLivePreviewRpc(currentState, payload, asAttack);
  }
  return evaluateLocalPolicyCheck(
    currentState,
    payload,
    asAttack,
    'Local Policy Check (offline, 0 RPC calls) — no balance or ledger state changed.'
  );
}

export async function freezeAgent(currentState: OrbitCapState): Promise<ActionResult> {
  if (currentState.mode === 'signed' && currentState.signingEnabled) {
    const started = performance.now();
    const res = await fetchJson<Record<string, unknown>>(
      '/api/freeze',
      { method: 'POST', body: JSON.stringify({}) },
      45000
    );
    const latencyMs = Math.max(100, Math.round(performance.now() - started));
    const refreshed = await getOrbitCapState();
    const hash = isRealTxHash(res.hash as string) ? String(res.hash) : refreshed.freezeTxHash;
    refreshed.frozen = true;
    refreshed.freezeTxHash = hash;
    const event: AuditEvent = {
      id: `evt-freeze-${hash ?? Date.now()}`,
      timestamp: new Date().toISOString(),
      ledger: Number(res.ledger ?? refreshed.network.ledgerSequence),
      verdict: 'frozen',
      provenance: 'on_chain_tx',
      title: '1-Tx Kill Switch Activated',
      endpoint: 'freeze_agent()',
      merchantLabel: 'All Agents Blocked',
      destination: refreshed.network.policyContractId ?? TESTNET_POLICY,
      amountXlm: 0,
      movedXlm: 0,
      latencyMs,
      errorCode: '#4101',
      errorName: 'AgentFrozen',
      txHash: hash,
      method: 'transfer',
      mode: 'signed',
    };
    refreshed.events = mergeEvents([event], refreshed.events, []);
    return { state: refreshed, event };
  }

  const next = structuredClone(currentState);
  sandboxFreezeActive = true;
  next.frozen = true;
  next.freezeTxHash = null;
  next.outflowSinceFreezeXlm = 0;
  const note =
    'Local Sandbox Freeze (0 RPC calls) — simulated kill switch locally; run npm run api with signing keys for on-chain freeze_agent().';
  next.runtimeNotice = note;
  const event: AuditEvent = {
    id: `evt-local-freeze-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: 'frozen',
    provenance: 'local_policy_check',
    title: 'Kill Switch Simulated (Local Policy Check)',
    endpoint: 'freeze_agent() [local]',
    merchantLabel: 'All Agents Blocked (Local)',
    destination: next.network.policyContractId ?? TESTNET_POLICY,
    amountXlm: 0,
    movedXlm: 0,
    latencyMs: 5,
    errorCode: '#4101',
    errorName: 'AgentFrozen',
    txHash: null,
    method: 'transfer',
    mode: next.mode,
    executionNote: note,
  };
  next.events = [event, ...next.events].slice(0, 64);
  return { state: next, event };
}

export async function unfreezeAgent(currentState: OrbitCapState): Promise<ActionResult> {
  if (currentState.mode === 'signed' && currentState.signingEnabled) {
    const started = performance.now();
    const res = await fetchJson<Record<string, unknown>>(
      '/api/unfreeze',
      { method: 'POST', body: JSON.stringify({}) },
      45000
    );
    const latencyMs = Math.max(100, Math.round(performance.now() - started));
    const refreshed = await getOrbitCapState();
    const hash = isRealTxHash(res.hash as string) ? String(res.hash) : null;
    refreshed.frozen = false;
    refreshed.freezeTxHash = null;
    const event: AuditEvent = {
      id: `evt-unfreeze-${hash ?? Date.now()}`,
      timestamp: new Date().toISOString(),
      ledger: Number(res.ledger ?? refreshed.network.ledgerSequence),
      verdict: 'unfrozen',
      provenance: 'on_chain_tx',
      title: 'Agent Policy Restored',
      endpoint: 'unfreeze_agent()',
      merchantLabel: 'Allowlist Active',
      destination: refreshed.network.policyContractId ?? TESTNET_POLICY,
      amountXlm: 0,
      movedXlm: 0,
      latencyMs,
      errorCode: null,
      errorName: null,
      txHash: hash,
      method: 'transfer',
      mode: 'signed',
    };
    refreshed.events = mergeEvents([event], refreshed.events, []);
    return { state: refreshed, event };
  }

  const next = structuredClone(currentState);
  sandboxFreezeActive = false;
  next.frozen = false;
  next.freezeTxHash = null;
  const note = sandboxPolicyOverrideActive
    ? 'Local freeze cleared (0 RPC calls) — local policy override remains active.'
    : 'Local Sandbox Restored (0 RPC calls) — local freeze cleared; live RPC preview re-enabled.';
  next.runtimeNotice = note;
  const event: AuditEvent = {
    id: `evt-local-unfreeze-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: 'unfrozen',
    provenance: 'local_policy_check',
    title: 'Agent Restored (Local Policy Check)',
    endpoint: 'unfreeze_agent() [local]',
    merchantLabel: 'Allowlist Active (Local)',
    destination: next.network.policyContractId ?? TESTNET_POLICY,
    amountXlm: 0,
    movedXlm: 0,
    latencyMs: 5,
    errorCode: null,
    errorName: null,
    txHash: null,
    method: 'transfer',
    mode: next.mode,
    executionNote: note,
  };
  next.events = [event, ...next.events].slice(0, 64);
  return { state: next, event };
}

export async function updatePolicy(
  currentState: OrbitCapState,
  policy: PolicyConfig
): Promise<ActionResult> {
  const { maxPerTx, rollingCap } = resolvePolicyStroops(policy);
  if (rollingCap < maxPerTx) {
    throw new Error('Rolling window cap must be at least Max per-tx.');
  }
  const normalizedPolicy: PolicyConfig = {
    ...structuredClone(policy),
    maxPerTxStroops: maxPerTx.toString(),
    rollingCapStroops: rollingCap.toString(),
    maxPerTxXlm: stroopsToXlm(maxPerTx),
    rollingCapXlm: stroopsToXlm(rollingCap),
  };

  if (currentState.mode === 'signed' && currentState.signingEnabled) {
    const started = performance.now();
    const res = await fetchJson<Record<string, unknown>>(
      '/api/policy',
      {
        method: 'PUT',
        body: JSON.stringify({
          allowed_merchants: normalizedPolicy.allowedMerchants.map((m) => m.address),
          max_per_tx: maxPerTx.toString(),
          rolling_limit: rollingCap.toString(),
        }),
      },
      45000
    );
    const latencyMs = Math.max(100, Math.round(performance.now() - started));
    const refreshed = await getOrbitCapState();
    const hash = isRealTxHash(res.hash as string) ? String(res.hash) : null;
    const event: AuditEvent = {
      id: `evt-policy-${hash ?? Date.now()}`,
      timestamp: new Date().toISOString(),
      ledger: Number(res.ledger ?? refreshed.network.ledgerSequence),
      verdict: 'policy_updated',
      provenance: 'on_chain_tx',
      title: 'Spend Policy Updated',
      endpoint: 'update_policy()',
      merchantLabel: `${normalizedPolicy.allowedMerchants.length} merchants`,
      destination: `${formatXlm(normalizedPolicy.maxPerTxXlm)} / ${formatXlm(normalizedPolicy.rollingCapXlm)}`,
      amountXlm: normalizedPolicy.maxPerTxXlm,
      movedXlm: 0,
      latencyMs,
      errorCode: null,
      errorName: null,
      txHash: hash,
      method: 'transfer',
      mode: 'signed',
    };
    refreshed.events = mergeEvents([event], refreshed.events, []);
    return { state: refreshed, event };
  }

  const next = structuredClone(currentState);
  sandboxPolicyOverrideActive = true;
  next.policy = normalizedPolicy;
  const spent = /^\d+$/.test(next.rollingSpentStroops || '')
    ? BigInt(next.rollingSpentStroops)
    : 0n;
  const rem = rollingCap > spent ? rollingCap - spent : 0n;
  next.remainingStroops = rem.toString();
  next.remainingXlm = stroopsToXlm(rem);
  const note =
    'Local Sandbox Policy Updated (0 RPC calls) — local policy override active; no on-chain tx.';
  next.runtimeNotice = note;
  const event: AuditEvent = {
    id: `evt-local-policy-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: 'policy_updated',
    provenance: 'local_policy_check',
    title: 'Spend Policy Updated (Local Policy Check)',
    endpoint: 'update_policy() [local]',
    merchantLabel: `${normalizedPolicy.allowedMerchants.length} merchants`,
    destination: `${formatXlm(normalizedPolicy.maxPerTxXlm)} / ${formatXlm(normalizedPolicy.rollingCapXlm)}`,
    amountXlm: normalizedPolicy.maxPerTxXlm,
    movedXlm: 0,
    latencyMs: 5,
    errorCode: null,
    errorName: null,
    txHash: null,
    method: 'transfer',
    mode: next.mode,
    executionNote: note,
  };
  next.events = [event, ...next.events].slice(0, 64);
  return { state: next, event };
}
