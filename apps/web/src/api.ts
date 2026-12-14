import type {
  ActionResult,
  AuditEvent,
  CallMethod,
  ChargePayload,
  ConnectionMode,
  ErrorCode,
  MerchantEntry,
  OrbitCapState,
  PolicyConfig,
  VerifiedProof,
} from './types';

export const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, '') || '';

export const EDGE_SIMULATION_NOTICE =
  'Edge RPC Simulation — run npm run api locally for signed Testnet tx';

const STELLAR_EXPERT_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';
const STELLAR_EXPERT_CONTRACT_BASE = 'https://stellar.expert/explorer/testnet/contract/';

export const TESTNET_ACCOUNT = 'CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG';
export const TESTNET_POLICY = 'CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5';
export const TESTNET_MERCHANT = 'GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H';
export const ROGUE_DESTINATION = 'GBXH7BHOLMS3FBJULMVPBOD2BUCETVDS7R4L3OJ2UQEPHBY46LXN2O4H';
export const DEFAULT_CHARGE_XLM = 0.1;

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

// --- Exact stroop (1e7) <-> XLM math ---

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
  const normalized = (typeof value === 'number' ? value.toFixed(7) : String(value)).trim();
  const match = normalized.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return '1';
  const whole = BigInt(match[1]);
  const fracStr = (match[2] || '').slice(0, 7).padEnd(7, '0');
  const stroops = whole * 10_000_000n + BigInt(fracStr);
  return (stroops > 0n ? stroops : 1n).toString();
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
      errorName: typeof item.error === 'string' ? item.error : code ? ERROR_NAMES[Number(code.slice(1))] : null,
      hash: String(item.hash),
      url: typeof item.url === 'string' ? item.url : `${STELLAR_EXPERT_TX_BASE}${String(item.hash)}`,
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
    verdict: blocked ? 'blocked' : 'settled',
    title: blocked
      ? scenario === 'rogue'
        ? 'Rogue Exfil Attempt'
        : scenario === 'over'
          ? 'Per-Tx Cap Breach Blocked'
          : 'Charge Blocked On-Chain'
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
    movedXlm: blocked ? 0 : amountXlm,
    latencyMs: blocked ? 150 : 5100,
    errorCode: code,
    errorName:
      typeof raw.error === 'string' ? raw.error : code ? ERROR_NAMES[Number(code.slice(1))] : null,
    txHash: hash,
    method: 'transfer',
    mode,
  };
}

function mergeEvents(primary: AuditEvent[], secondary: AuditEvent[], proofs: AuditEvent[]): AuditEvent[] {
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
    frozen: false,
    freezeTxHash: null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm: 249.8,
    rollingSpentXlm: 0,
    remainingXlm: DEFAULT_POLICY.rollingCapXlm,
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

let sandboxOverlayActive = false;

function normalizeLiveState(
  rawState: Record<string, unknown>,
  rawEventsPayload?: Record<string, unknown> | null
): OrbitCapState {
  const mode: ConnectionMode =
    rawState.mode === 'signed'
      ? 'signed'
      : rawState.mode === 'edge-rpc'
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

  const maxPerTxXlm = stroopsToXlm(configRaw.max_per_tx as string) || DEFAULT_POLICY.maxPerTxXlm;
  const rollingCapXlm = stroopsToXlm(configRaw.rolling_limit as string) || DEFAULT_POLICY.rollingCapXlm;
  const periodLedgers = Number(configRaw.period_ledgers ?? DEFAULT_POLICY.periodLedgers);
  const vaultBalanceXlm = stroopsToXlm(rawState.balance as string);
  const rollingSpentXlm = stroopsToXlm(rawState.spent as string);
  const remainingXlm =
    rawState.remaining !== undefined
      ? stroopsToXlm(rawState.remaining as string)
      : Math.max(0, rollingCapXlm - rollingSpentXlm);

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
    frozen,
    freezeTxHash: frozen ? (latestFreezeEvt?.txHash ?? null) : null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm,
    rollingSpentXlm,
    remainingXlm,
    rogueAddress,
    policy: {
      maxPerTxXlm,
      rollingCapXlm,
      periodLedgers,
      allowedMerchants: allowedMerchants.length > 0 ? allowedMerchants : structuredClone(DEFAULT_POLICY.allowedMerchants),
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
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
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
    window.clearTimeout(timer);
  }
}

function evaluateLocalSandbox(
  state: OrbitCapState,
  payload: ChargePayload,
  isAttackContext: boolean,
  note: string | null
): ActionResult {
  const next = structuredClone(state);
  next.network.ledgerSequence += 1;
  const method: CallMethod = payload.method || 'transfer';
  const amount = Math.max(0, Number(payload.amountXlm) || 0);
  const destination = payload.destination.trim();
  const isAllowedMerchant = next.policy.allowedMerchants.some(
    (m) => m.address.toUpperCase() === destination.toUpperCase()
  );

  let errorCode: ErrorCode | null = null;
  let errorName: string | null = null;

  if (next.frozen) {
    errorCode = '#4101';
    errorName = 'AgentFrozen';
  } else if (method !== 'transfer') {
    errorCode = '#4105';
    errorName = 'OnlyTransferAllowed';
  } else if (!isAllowedMerchant) {
    errorCode = '#4102';
    errorName = 'MerchantNotAllowed';
  } else if (amount <= 0 || amount > next.policy.maxPerTxXlm) {
    errorCode = '#4103';
    errorName = 'PerTxLimitExceeded';
  } else if (next.rollingSpentXlm + amount > next.policy.rollingCapXlm) {
    errorCode = '#4104';
    errorName = 'RollingBudgetExceeded';
  }

  const settled = errorCode === null;
  if (settled) {
    next.rollingSpentXlm = Number((next.rollingSpentXlm + amount).toFixed(7));
    next.remainingXlm = Number(Math.max(0, next.policy.rollingCapXlm - next.rollingSpentXlm).toFixed(7));
    next.vaultBalanceXlm = Number(Math.max(0, next.vaultBalanceXlm - amount).toFixed(7));
  }
  if (note) next.runtimeNotice = note;

  const event: AuditEvent = {
    id: `evt-sim-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: settled ? 'settled' : 'blocked',
    title: settled
      ? `${payload.merchantLabel} MPP Settlement`
      : isAttackContext
        ? 'Rogue Exfil Attempt'
        : `${payload.merchantLabel} Blocked`,
    endpoint: payload.endpoint || (isAttackContext ? 'Prompt-Injection Attack' : 'GET /api/mpp/oracle-quote'),
    merchantLabel: payload.merchantLabel,
    destination,
    amountXlm: amount,
    movedXlm: settled ? amount : 0,
    latencyMs: settled ? 180 : 120,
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

async function executeLivePreviewRpc(
  currentState: OrbitCapState,
  payload: ChargePayload,
  isAttackContext: boolean
): Promise<ActionResult> {
  const started = performance.now();
  const method: CallMethod = payload.method || 'transfer';
  const note = currentState.mode === 'edge-rpc' ? EDGE_SIMULATION_NOTICE : 'Live Testnet Soroban RPC preview';

  if (method !== 'transfer') {
    return evaluateLocalSandbox(currentState, payload, isAttackContext, note);
  }

  // If the user applied local-only sandbox overrides in Edge RPC mode, evaluate against them.
  if (currentState.mode === 'edge-rpc' && sandboxOverlayActive) {
    return evaluateLocalSandbox(currentState, payload, isAttackContext, EDGE_SIMULATION_NOTICE);
  }

  const raw = await fetchJson<Record<string, unknown>>('/api/preview', {
    method: 'POST',
    body: JSON.stringify({
      merchant: payload.destination.trim(),
      amount: xlmToStroops(payload.amountXlm),
    }),
  });

  const latencyMs = Math.max(40, Math.round(performance.now() - started));
  const next = structuredClone(currentState);
  const ledger = Number(raw.ledger ?? next.network.ledgerSequence);
  if (ledger > 0) next.network.ledgerSequence = ledger;

  const allowed = String(raw.status ?? '').toUpperCase() === 'ALLOWED';
  const errorCode = allowed ? null : toErrorCode(raw.code);
  const errorName = allowed
    ? null
    : typeof raw.error === 'string'
      ? raw.error
      : errorCode
        ? ERROR_NAMES[Number(errorCode.slice(1))]
        : 'PolicyRejected';

  if (allowed && raw.remaining !== undefined) {
    next.remainingXlm = stroopsToXlm(raw.remaining as string);
  }
  if (currentState.mode === 'edge-rpc') {
    next.runtimeNotice = EDGE_SIMULATION_NOTICE;
  }

  const event: AuditEvent = {
    id: `evt-rpc-preview-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: allowed ? 'settled' : 'blocked',
    title: allowed
      ? `${payload.merchantLabel} RPC Preview Allowed`
      : isAttackContext
        ? 'Rogue Exfil Blocked (Live RPC)'
        : `${payload.merchantLabel} Blocked (Live RPC)`,
    endpoint: payload.endpoint || (isAttackContext ? 'Prompt-Injection Attack' : 'GET /api/mpp/oracle-quote'),
    merchantLabel: payload.merchantLabel,
    destination: payload.destination.trim(),
    amountXlm: payload.amountXlm,
    movedXlm: 0,
    latencyMs,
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

export async function getOrbitCapState(): Promise<OrbitCapState> {
  try {
    const [rawState, rawEvents] = await Promise.all([
      fetchJson<Record<string, unknown>>('/api/state', undefined, 12000),
      fetchJson<Record<string, unknown>>('/api/events', undefined, 12000).catch(() => null),
    ]);
    sandboxOverlayActive = false;
    return normalizeLiveState(rawState, rawEvents);
  } catch {
    return createInitialOfflineState();
  }
}

export async function runAllowedCharge(
  currentState: OrbitCapState,
  payload: ChargePayload
): Promise<ActionResult> {
  if (currentState.mode === 'signed') {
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
    try {
      return await executeLivePreviewRpc(currentState, payload, false);
    } catch {
      return evaluateLocalSandbox(currentState, payload, false, EDGE_SIMULATION_NOTICE);
    }
  }

  return evaluateLocalSandbox(currentState, payload, false, 'Offline preview');
}

export async function runAttackSimulation(
  currentState: OrbitCapState,
  payload: ChargePayload
): Promise<ActionResult> {
  if (currentState.mode === 'signed') {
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
    try {
      return await executeLivePreviewRpc(currentState, payload, true);
    } catch {
      return evaluateLocalSandbox(currentState, payload, true, EDGE_SIMULATION_NOTICE);
    }
  }

  return evaluateLocalSandbox(currentState, payload, true, 'Offline preview');
}

export async function runCustomProbe(
  currentState: OrbitCapState,
  payload: ChargePayload,
  asAttack: boolean
): Promise<ActionResult> {
  if (currentState.mode === 'signed' || currentState.mode === 'edge-rpc') {
    try {
      return await executeLivePreviewRpc(currentState, payload, asAttack);
    } catch (err) {
      if (err instanceof ApiHttpError && err.status === 400) {
        return evaluateLocalSandbox(
          currentState,
          payload,
          asAttack,
          currentState.mode === 'edge-rpc' ? EDGE_SIMULATION_NOTICE : err.message
        );
      }
      return evaluateLocalSandbox(
        currentState,
        payload,
        asAttack,
        currentState.mode === 'edge-rpc' ? EDGE_SIMULATION_NOTICE : 'Offline preview'
      );
    }
  }
  return evaluateLocalSandbox(currentState, payload, asAttack, 'Offline preview');
}

export async function freezeAgent(currentState: OrbitCapState): Promise<ActionResult> {
  if (currentState.mode === 'signed') {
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
  sandboxOverlayActive = true;
  next.frozen = true;
  next.freezeTxHash = null;
  next.outflowSinceFreezeXlm = 0;
  next.network.ledgerSequence += 1;
  const note = next.mode === 'edge-rpc' ? EDGE_SIMULATION_NOTICE : 'Offline preview';
  next.runtimeNotice = note;
  const event: AuditEvent = {
    id: `evt-sim-freeze-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: 'frozen',
    title: '1-Tx Kill Switch Activated',
    endpoint: 'freeze_agent()',
    merchantLabel: 'All Agents Blocked',
    destination: next.network.policyContractId ?? TESTNET_POLICY,
    amountXlm: 0,
    movedXlm: 0,
    latencyMs: 180,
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
  if (currentState.mode === 'signed') {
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
  sandboxOverlayActive = false;
  next.frozen = false;
  next.freezeTxHash = null;
  next.network.ledgerSequence += 1;
  const note = next.mode === 'edge-rpc' ? EDGE_SIMULATION_NOTICE : 'Offline preview';
  next.runtimeNotice = note;
  const event: AuditEvent = {
    id: `evt-sim-unfreeze-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: 'unfrozen',
    title: 'Agent Policy Restored',
    endpoint: 'unfreeze_agent()',
    merchantLabel: 'Allowlist Active',
    destination: next.network.policyContractId ?? TESTNET_POLICY,
    amountXlm: 0,
    movedXlm: 0,
    latencyMs: 160,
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
  if (currentState.mode === 'signed') {
    const started = performance.now();
    const res = await fetchJson<Record<string, unknown>>(
      '/api/policy',
      {
        method: 'PUT',
        body: JSON.stringify({
          allowed_merchants: policy.allowedMerchants.map((m) => m.address),
          max_per_tx: xlmToStroops(policy.maxPerTxXlm),
          rolling_limit: xlmToStroops(policy.rollingCapXlm),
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
      title: 'Spend Policy Updated',
      endpoint: 'update_policy()',
      merchantLabel: `${policy.allowedMerchants.length} merchants`,
      destination: `${formatXlm(policy.maxPerTxXlm)} / ${formatXlm(policy.rollingCapXlm)}`,
      amountXlm: policy.maxPerTxXlm,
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
  sandboxOverlayActive = true;
  next.policy = structuredClone(policy);
  next.remainingXlm = Math.max(0, Number((policy.rollingCapXlm - next.rollingSpentXlm).toFixed(7)));
  next.network.ledgerSequence += 1;
  const note = next.mode === 'edge-rpc' ? EDGE_SIMULATION_NOTICE : 'Offline preview';
  next.runtimeNotice = note;
  const event: AuditEvent = {
    id: `evt-sim-policy-${Date.now()}`,
    timestamp: new Date().toISOString(),
    ledger: next.network.ledgerSequence,
    verdict: 'policy_updated',
    title: 'Spend Policy Updated',
    endpoint: 'update_policy()',
    merchantLabel: `${policy.allowedMerchants.length} merchants`,
    destination: `${formatXlm(policy.maxPerTxXlm)} / ${formatXlm(policy.rollingCapXlm)}`,
    amountXlm: policy.maxPerTxXlm,
    movedXlm: 0,
    latencyMs: 140,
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
