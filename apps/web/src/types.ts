export type TabId = 'arena' | 'policy' | 'audit';

export type ConnectionMode = 'signed' | 'edge-rpc' | 'preview';

export type ErrorCode = '#4101' | '#4102' | '#4103' | '#4104' | '#4105';

export type EventVerdict = 'settled' | 'blocked' | 'frozen' | 'unfrozen' | 'policy_updated';

export type CallMethod = 'transfer' | 'approve' | 'transfer_from';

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
  periodLedgers: number;
  allowedMerchants: MerchantEntry[];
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
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  ledger: number;
  verdict: EventVerdict;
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
  frozen: boolean;
  freezeTxHash: string | null;
  outflowSinceFreezeXlm: number;
  vaultBalanceXlm: number;
  rollingSpentXlm: number;
  remainingXlm: number;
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
  method?: CallMethod;
}

export interface ActionResult {
  state: OrbitCapState;
  event: AuditEvent;
}
