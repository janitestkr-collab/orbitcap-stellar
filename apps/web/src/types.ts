export type TabId = 'arena' | 'policy' | 'audit';

export type ConnectionMode = 'signed' | 'edge-rpc' | 'preview';

export type ErrorCode = '#4101' | '#4102' | '#4103' | '#4104' | '#4105';

export type EventProvenance =
  | 'on_chain_tx'
  | 'recorded_unchecked'
  | 'live_rpc_preview'
  | 'local_policy_check'
  | 'rpc_unavailable';

export type EventVerdict =
  | 'settled'
  | 'preview_allowed'
  | 'local_allowed'
  | 'blocked'
  | 'unavailable'
  | 'frozen'
  | 'unfrozen'
  | 'policy_updated';

export type CallMethod = 'transfer' | 'approve' | 'transfer_from' | 'burn';
export type ProbePreset = 'frozen' | 'rogue' | 'over' | 'rolling' | Exclude<CallMethod, 'transfer'>;
export type ComparisonScenario = 'same-payment' | 'change-recipient' | 'add-one-stroop' | 'ask-approval';

export interface MerchantEntry {
  id: string;
  label: string;
  address: string;
  muxedId?: string;
  endpoint?: string;
}

export interface PolicyConfig {
  maxPerTxXlm: number;
  rollingCapXlm: number;
  maxPerTxStroops?: string;
  rollingCapStroops?: string;
  periodLedgers: number;
  allowedMerchants: MerchantEntry[];
}

export interface PolicyActionOutcome {
  ok: boolean;
  error?: string;
}

export interface VerifiedProof {
  key: 'allowed' | 'rogue' | 'over' | 'freeze' | 'postFreeze' | 'unfreeze';
  label: string;
  ledger: number;
  status: 'SUCCESS' | 'BLOCKED';
  code: ErrorCode | null;
  errorName: string | null;
  hash: string;
  url: string;
  deltaStroops: string | null;
  origin?: 'recorded_unchecked' | 'rpc' | 'horizon' | 'saved';
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  ledger: number;
  verdict: EventVerdict;
  provenance: EventProvenance;
  title: string;
  endpoint: string;
  merchantLabel: string;
  destination: string;
  amountXlm: number;
  movedXlm: number;
  latencyMs: number;
  errorCode: ErrorCode | null;
  errorName: string | null;
  txHash: string | null;
  method: CallMethod;
  preset?: ProbePreset;
  mode: ConnectionMode;
  executionNote?: string | null;
}

export interface NetworkInfo {
  network: string;
  rpcUrl: string;
  ledgerSequence: number;
  protocolVersion: number;
  smartAccountId: string | null;
  policyContractId: string | null;
  ruleId: number;
}

export interface OrbitCapState {
  mode: ConnectionMode;
  signingEnabled: boolean;
  enforcePreview?: boolean;
  stateKnown?: boolean;
  manifestId?: string;
  frozen: boolean;
  freezeTxHash: string | null;
  outflowSinceFreezeXlm: number;
  vaultBalanceXlm: number;
  vaultBalanceStroops: string;
  rollingSpentXlm: number;
  rollingSpentStroops: string;
  remainingXlm: number;
  remainingStroops: string;
  rogueAddress: string;
  policy: PolicyConfig;
  network: NetworkInfo;
  proofs: VerifiedProof[];
  events: AuditEvent[];
  lastAllowedEvent: AuditEvent | null;
  lastAttackEvent: AuditEvent | null;
  runtimeNotice: string | null;
}

export interface ChargePayload {
  endpoint?: string;
  merchantLabel: string;
  destination: string;
  amountXlm: number;
  amountStroops?: string;
  amountInput?: string;
  method?: CallMethod;
}

export interface ActionResult {
  state: OrbitCapState;
  event: AuditEvent;
}
