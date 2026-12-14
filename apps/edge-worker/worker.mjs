// Zero-key Cloudflare Edge Worker for OrbitCap (Stellar Testnet live Soroban RPC).
// Reads live on-chain policy state, contract events, and executes live Soroban
// `orbitcap-policy::preview` simulations without holding any private signing keys.

const DEFAULT_RPC_URL = 'https://soroban-testnet.stellar.org';
const STELLAR_TX_BASE = 'https://stellar.expert/explorer/testnet/tx/';

const ERRORS = {
  4101: 'AgentFrozen',
  4102: 'MerchantNotAllowed',
  4103: 'PerTxLimitExceeded',
  4104: 'RollingBudgetExceeded',
  4105: 'OnlyTransferAllowed',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};

// Public Testnet deployment manifest (mirrors deployments/testnet.json; zero secrets).
const DEPLOYMENT = {
  network: 'testnet',
  token: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  accountHash: 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1',
  verifier: 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4',
  policyHash: '746f8cab944ee6b3528f2b4be7efec4a738ca10d73dbc40e92737cc2e753d415',
  ruleId: 0,
  cfo: 'GBXH7BHOLMS3FBJULMVPBOD2BUCETVDS7R4L3OJ2UQEPHBY46LXN2O4H',
  agent: 'GB6IXKPKRZIIHWXAY2CV6DEE6OQENKESXBC3DSNINOXMPWO4SMAHK7DP',
  merchant: 'GCIZYDW4BZZ64OIVXWBQTY6SNAZUGMYKGD2WJ2KPR3MXIOEAO2FZAR5H',
  rogue: 'GBXH7BHOLMS3FBJULMVPBOD2BUCETVDS7R4L3OJ2UQEPHBY46LXN2O4H',
  policy: 'CDQ2NHBZ64T6RNNTQHAKUMNMJR2XMUFM2QX7C6TVG4S44344BPFHE5G5',
  account: 'CA6L7PE4C2CFD2P77MKSGUQPHQQFRJ3ATABTM34L6JHRMUPLOERS4EYG',
  proofs: {
    allowed: {
      scenario: 'allowed',
      hash: '0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a',
      ledger: 6248300,
      status: 'SUCCESS',
      url: 'https://stellar.expert/explorer/testnet/tx/0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a',
      delta: '-1000000',
      mode: 'signedHash',
      receipt: {
        method: 'stellar',
        reference: '0b407d84509701311b2f47c8356695f3c54b27480ef07182d15b9e92ff44088a',
        status: 'success',
        timestamp: '2026-12-14T16:19:13.227Z',
      },
      quote: {
        ledger: 6248300,
        closeTime: '1797265153',
        network: 'testnet',
      },
    },
    rogue: {
      scenario: 'rogue',
      code: 4102,
      error: 'MerchantNotAllowed',
      status: 'BLOCKED',
      delta: '0',
      ledger: 6248301,
      hash: 'aadc05738c88028fe80ee24f1342b93679dc89cfae84ff3d975e99f061df52a7',
      url: 'https://stellar.expert/explorer/testnet/tx/aadc05738c88028fe80ee24f1342b93679dc89cfae84ff3d975e99f061df52a7',
      mode: 'failed-transaction',
    },
    over: {
      scenario: 'over',
      code: 4103,
      error: 'PerTxLimitExceeded',
      status: 'BLOCKED',
      delta: '0',
      ledger: 6248302,
      hash: '48816d0b3edefde135de4f92100886b54f0e8f67929a82c9223e9c7763d94b5e',
      url: 'https://stellar.expert/explorer/testnet/tx/48816d0b3edefde135de4f92100886b54f0e8f67929a82c9223e9c7763d94b5e',
      mode: 'failed-transaction',
    },
    freeze: {
      hash: '6797e21094ac29243cc73457c6caf7e92b1200015697dccac9962420bfc12f73',
      ledger: 6248303,
      status: 'SUCCESS',
      url: 'https://stellar.expert/explorer/testnet/tx/6797e21094ac29243cc73457c6caf7e92b1200015697dccac9962420bfc12f73',
      value: null,
    },
    postFreeze: {
      scenario: 'allowed',
      code: 4101,
      error: 'AgentFrozen',
      status: 'BLOCKED',
      delta: '0',
      ledger: 6248305,
      hash: '568c07ebfba8fd9dbce2925c780fda068100917d95c0439679ebe6dfe255e32f',
      url: 'https://stellar.expert/explorer/testnet/tx/568c07ebfba8fd9dbce2925c780fda068100917d95c0439679ebe6dfe255e32f',
      mode: 'failed-transaction',
    },
    unfreeze: {
      hash: '4876a1f9f264037d73ebf2627c79194895aad15a9aa42a69db9c72e35ef8afc8',
      ledger: 6248306,
      status: 'SUCCESS',
      url: 'https://stellar.expert/explorer/testnet/tx/4876a1f9f264037d73ebf2627c79194895aad15a9aa42a69db9c72e35ef8afc8',
      value: null,
    },
  },
};

// --- Minimal zero-dependency Stellar StrKey + XDR codec (Workers-native) ---

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i += 1) {
  BASE32_MAP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

const VERSION_BYTES = {
  G: 6 << 3, // 48  ed25519PublicKey
  C: 2 << 3, // 16  contract
  M: 12 << 3, // 96  med25519PublicKey
  W: 22 << 3, // 176 muxedContract
};

function crc16xmodem(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    let code = ((crc >>> 8) & 0xff) ^ bytes[i];
    code ^= code >>> 4;
    crc = ((crc << 8) & 0xffff) ^ code ^ ((code << 5) & 0xffff) ^ ((code << 12) & 0xffff);
  }
  return crc;
}

function base32Decode(str) {
  if (!str || typeof str !== 'string') throw new Error('Invalid strkey');
  const out = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    if (ch >= 128 || BASE32_MAP[ch] < 0) throw new Error('Invalid strkey character');
    value = (value << 5) | BASE32_MAP[ch];
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function base32Encode(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function decodeStrKey(str) {
  const raw = base32Decode(str);
  if (raw.length < 35) throw new Error('Strkey too short');
  const data = raw.subarray(0, raw.length - 2);
  const checksum = raw[raw.length - 2] | (raw[raw.length - 1] << 8);
  if (crc16xmodem(data) !== checksum) throw new Error('Invalid strkey checksum');
  const version = data[0];
  const payload = data.subarray(1);
  return { version, payload };
}

function encodeStrKey(versionByte, payload) {
  const body = new Uint8Array(1 + payload.length + 2);
  body[0] = versionByte;
  body.set(payload, 1);
  const crc = crc16xmodem(body.subarray(0, 1 + payload.length));
  body[1 + payload.length] = crc & 0xff;
  body[2 + payload.length] = (crc >>> 8) & 0xff;
  return base32Encode(body);
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

class XdrWriter {
  constructor() {
    this.chunks = [];
  }
  u32(val) {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, val >>> 0, false);
    this.chunks.push(buf);
  }
  u64(val) {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(val)), false);
    this.chunks.push(buf);
  }
  i64(val) {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigInt64(0, BigInt.asIntN(64, BigInt(val)), false);
    this.chunks.push(buf);
  }
  fixed(bytes) {
    this.chunks.push(bytes);
  }
  str(text) {
    const bytes = new TextEncoder().encode(text);
    this.u32(bytes.length);
    this.chunks.push(bytes);
    const pad = (4 - (bytes.length % 4)) % 4;
    if (pad) this.chunks.push(new Uint8Array(pad));
  }
  scAddress(strkey) {
    const { version, payload } = decodeStrKey(strkey);
    if (version === VERSION_BYTES.G && payload.length === 32) {
      this.u32(0); // SC_ADDRESS_TYPE_ACCOUNT
      this.u32(0); // PUBLIC_KEY_TYPE_ED25519
      this.fixed(payload);
    } else if (version === VERSION_BYTES.C && payload.length === 32) {
      this.u32(1); // SC_ADDRESS_TYPE_CONTRACT
      this.fixed(payload);
    } else if (version === VERSION_BYTES.M && payload.length === 40) {
      this.u32(2); // SC_ADDRESS_TYPE_MUXED_ACCOUNT (id first, then ed25519)
      this.fixed(payload.subarray(32, 40));
      this.fixed(payload.subarray(0, 32));
    } else if (version === VERSION_BYTES.W && payload.length === 40) {
      this.u32(5); // SC_ADDRESS_TYPE_MUXED_CONTRACT (id first, then contract)
      this.fixed(payload.subarray(32, 40));
      this.fixed(payload.subarray(0, 32));
    } else {
      throw new Error('Unsupported Stellar address');
    }
  }
  scValAddress(strkey) {
    this.u32(18); // SCV_ADDRESS
    this.scAddress(strkey);
  }
  scValU32(n) {
    this.u32(3); // SCV_U32
    this.u32(n);
  }
  scValI128(strAmount) {
    const n = BigInt(strAmount);
    const lo = BigInt.asUintN(64, n);
    const hi = BigInt.asIntN(64, n >> 64n);
    this.u32(10); // SCV_I128
    this.i64(hi);
    this.u64(lo);
  }
  bytes() {
    let total = 0;
    for (const c of this.chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }
}

class XdrReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }
  u32() {
    const v = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }
  i32() {
    const v = this.view.getInt32(this.offset, false);
    this.offset += 4;
    return v;
  }
  u64() {
    const v = this.view.getBigUint64(this.offset, false);
    this.offset += 8;
    return v;
  }
  i64() {
    const v = this.view.getBigInt64(this.offset, false);
    this.offset += 8;
    return v;
  }
  fixed(len) {
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }
  opaque() {
    const len = this.u32();
    const slice = this.fixed(len);
    const pad = (4 - (len % 4)) % 4;
    this.offset += pad;
    return slice;
  }
  str() {
    return new TextDecoder().decode(this.opaque());
  }
  scAddress() {
    const kind = this.u32();
    if (kind === 0) {
      const keyType = this.u32();
      if (keyType !== 0) throw new Error('Unsupported account key type');
      return encodeStrKey(VERSION_BYTES.G, this.fixed(32));
    }
    if (kind === 1) {
      return encodeStrKey(VERSION_BYTES.C, this.fixed(32));
    }
    if (kind === 2 || kind === 5) {
      const idBytes = this.fixed(8);
      const keyBytes = this.fixed(32);
      const payload = new Uint8Array(40);
      payload.set(keyBytes, 0);
      payload.set(idBytes, 32);
      return encodeStrKey(kind === 2 ? VERSION_BYTES.M : VERSION_BYTES.W, payload);
    }
    throw new Error(`Unsupported ScAddress type ${kind}`);
  }
  scVal() {
    const type = this.u32();
    switch (type) {
      case 0:
        return this.u32() !== 0; // SCV_BOOL
      case 1:
        return null; // SCV_VOID
      case 2: {
        const errType = this.u32();
        const code = this.u32();
        return { type: errType === 0 ? 'contract' : `err_${errType}`, code };
      }
      case 3:
        return this.u32(); // SCV_U32
      case 4:
        return this.i32(); // SCV_I32
      case 5:
        return this.u64().toString(); // SCV_U64
      case 6:
        return this.i64().toString(); // SCV_I64
      case 7:
      case 8:
        return this.u64().toString(); // TIMEPOINT / DURATION
      case 9: {
        const hi = this.u64();
        const lo = this.u64();
        return ((hi << 64n) | lo).toString();
      }
      case 10: {
        const hi = this.i64();
        const lo = this.u64();
        return ((hi << 64n) | lo).toString();
      }
      case 13:
        return toBase64(this.opaque()); // SCV_BYTES
      case 14:
      case 15:
        return this.str(); // SCV_STRING / SCV_SYMBOL
      case 16: {
        const present = this.u32();
        if (!present) return [];
        const len = this.u32();
        const arr = [];
        for (let i = 0; i < len; i += 1) arr.push(this.scVal());
        return arr;
      }
      case 17: {
        const present = this.u32();
        if (!present) return {};
        const len = this.u32();
        const obj = {};
        for (let i = 0; i < len; i += 1) {
          const k = this.scVal();
          const v = this.scVal();
          obj[String(k)] = v;
        }
        return obj;
      }
      case 18:
        return this.scAddress(); // SCV_ADDRESS
      default:
        throw new Error(`Unsupported ScVal type ${type}`);
    }
  }
}

function decodeScValBase64(b64) {
  return new XdrReader(fromBase64(b64)).scVal();
}

function buildReadOnlyTxXdr(sourceAccountG, contractId, fnName, encodeArgs) {
  const { version, payload } = decodeStrKey(sourceAccountG);
  if (version !== VERSION_BYTES.G || payload.length !== 32) {
    throw new Error('Invalid source account');
  }
  const w = new XdrWriter();
  w.u32(2); // ENVELOPE_TYPE_TX
  // Transaction
  w.u32(0); // KEY_TYPE_ED25519
  w.fixed(payload);
  w.u32(100); // fee
  w.i64(0n); // seqNum (0 is accepted by Soroban simulateTransaction)
  w.u32(0); // PRECOND_NONE
  w.u32(0); // MEMO_NONE
  w.u32(1); // 1 operation
  // Operation
  w.u32(0); // sourceAccount = None
  w.u32(24); // INVOKE_HOST_FUNCTION
  w.u32(0); // HOST_FUNCTION_TYPE_INVOKE_CONTRACT
  w.scAddress(contractId);
  w.str(fnName);
  encodeArgs(w);
  w.u32(0); // auth[] empty
  w.u32(0); // tx ext v0
  w.u32(0); // signatures[] empty
  return toBase64(w.bytes());
}

// --- Soroban JSON-RPC helpers ---

async function sorobanRpc(rpcUrl, method, params) {
  const payload = { jsonrpc: '2.0', id: 1, method };
  if (params !== undefined) payload.params = params;
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(`Soroban RPC HTTP ${response.status}`);
  }
  const data = await response.json();
  if (data.error) {
    throw new Error(data.error.message || 'Soroban RPC error');
  }
  return data.result;
}

function extractContractErrorCode(sim) {
  const msg = typeof sim?.error === 'string' ? sim.error : '';
  const match = msg.match(/(?:Contract, #|Error\(Contract, #)(410[1-5])/);
  if (match) return Number(match[1]);
  return undefined;
}

async function simulateCall(rpcUrl, contractId, fnName, encodeArgs) {
  const txXdr = buildReadOnlyTxXdr(DEPLOYMENT.cfo, contractId, fnName, encodeArgs);
  const sim = await sorobanRpc(rpcUrl, 'simulateTransaction', { transaction: txXdr });
  const latestLedger = Number(sim?.latestLedger ?? 0);
  if (sim?.error) {
    const code = extractContractErrorCode(sim);
    const err = new Error(sim.error);
    err.code = code;
    err.latestLedger = latestLedger;
    throw err;
  }
  const retXdr = sim?.results?.[0]?.xdr;
  if (!retXdr) throw new Error('Missing simulation return XDR');
  return {
    value: decodeScValBase64(retXdr),
    ledger: latestLedger,
  };
}

function parseStroops(value) {
  if (typeof value !== 'string' || !/^\d{1,18}$/.test(value) || BigInt(value) < 1n) {
    throw new Error('Expected positive stroop string');
  }
  return BigInt(value).toString();
}

async function readLiveState(rpcUrl) {
  const [latest, policyRes, balanceRes] = await Promise.all([
    sorobanRpc(rpcUrl, 'getLatestLedger'),
    simulateCall(rpcUrl, DEPLOYMENT.policy, 'state', (w) => {
      w.u32(2);
      w.scValAddress(DEPLOYMENT.account);
      w.scValU32(DEPLOYMENT.ruleId);
    }),
    simulateCall(rpcUrl, DEPLOYMENT.token, 'balance', (w) => {
      w.u32(1);
      w.scValAddress(DEPLOYMENT.account);
    }),
  ]);

  const rawState = policyRes.value;
  const config = rawState.config;
  const spent = BigInt(rawState.spent ?? 0);
  const rollingLimit = BigInt(config.rolling_limit ?? 0);
  const remaining = rollingLimit > spent ? rollingLimit - spent : 0n;

  return {
    ...DEPLOYMENT,
    mode: 'edge-rpc',
    signingEnabled: false,
    ledger: Number(latest?.sequence ?? policyRes.ledger ?? 0),
    protocolVersion: Number(latest?.protocolVersion ?? 30),
    balance: String(balanceRes.value),
    config: {
      allowed_merchants: Array.isArray(config.allowed_merchants) ? config.allowed_merchants : [],
      cfo: String(config.cfo),
      max_per_tx: String(config.max_per_tx),
      period_ledgers: Number(config.period_ledgers),
      rolling_limit: String(config.rolling_limit),
      token: String(config.token),
    },
    frozen: Boolean(rawState.frozen),
    spent: spent.toString(),
    remaining: remaining.toString(),
  };
}

async function readLiveEvents(rpcUrl) {
  const latest = await sorobanRpc(rpcUrl, 'getLatestLedger');
  const latestSeq = Number(latest?.sequence ?? 0);
  const startLedger = Math.max(latestSeq - 10000, 1);
  const res = await sorobanRpc(rpcUrl, 'getEvents', {
    startLedger,
    filters: [{ type: 'contract', contractIds: [DEPLOYMENT.policy] }],
    pagination: { limit: 100 },
  });
  const list = Array.isArray(res?.events) ? res.events : [];
  const decoded = [];
  for (const e of list) {
    try {
      const topics = Array.isArray(e.topic) ? e.topic.map(decodeScValBase64) : [];
      const account = topics[1];
      const ruleId = topics[2];
      if (account !== DEPLOYMENT.account || Number(ruleId) !== DEPLOYMENT.ruleId) continue;
      decoded.push({
        type: String(topics[0] ?? 'event'),
        account,
        ruleId: Number(ruleId),
        ledger: Number(e.ledger ?? 0),
        time: String(e.ledgerClosedAt ?? ''),
        hash: String(e.txHash ?? ''),
        url: e.txHash ? `${STELLAR_TX_BASE}${e.txHash}` : null,
        data: typeof e.value === 'string' ? decodeScValBase64(e.value) : e.value ?? null,
      });
    } catch {
      // Skip malformed external event entries cleanly.
    }
  }
  return {
    events: decoded.reverse(),
    attempts: [],
    proofs: DEPLOYMENT.proofs,
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    },
  });
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readBoundedJson(request, maxBytes = 8192) {
  const reader = request.body?.getReader();
  if (!reader) return {};
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      const err = new Error('Body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  const text = new TextDecoder().decode(merged);
  return JSON.parse(text || '{}');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const rpcUrl = env?.SOROBAN_RPC_URL || DEFAULT_RPC_URL;

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return jsonResponse({
        ok: true,
        mode: 'edge-rpc',
        signingEnabled: false,
        network: 'testnet',
        account: DEPLOYMENT.account,
        policy: DEPLOYMENT.policy,
      });
    }

    if (url.pathname === '/api/state' && request.method === 'GET') {
      try {
        return jsonResponse(await readLiveState(rpcUrl));
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : 'Unable to reach Stellar Testnet RPC' },
          502
        );
      }
    }

    if (url.pathname === '/api/events' && request.method === 'GET') {
      try {
        return jsonResponse(await readLiveEvents(rpcUrl));
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : 'Unable to read Testnet events' },
          502
        );
      }
    }

    if (url.pathname === '/api/preview' && request.method === 'POST') {
      try {
        const contentType = request.headers.get('content-type')?.split(';')[0] || '';
        if (contentType !== 'application/json') {
          return jsonResponse({ error: 'JSON required' }, 415);
        }
        const body = await readBoundedJson(request, 8192);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return jsonResponse({ error: 'Expected JSON object' }, 400);
        }
        const merchant = typeof body.merchant === 'string' ? body.merchant.trim() : '';
        if (!/^[GCMW][A-Z2-7]{55,68}$/.test(merchant)) {
          return jsonResponse({ error: 'Invalid Stellar merchant address' }, 400);
        }
        // Validate strkey checksum before hitting RPC.
        decodeStrKey(merchant);
        const stroopAmount = parseStroops(body.amount);
        const result = await simulateCall(rpcUrl, DEPLOYMENT.policy, 'preview', (w) => {
          w.u32(4);
          w.scValAddress(DEPLOYMENT.account);
          w.scValU32(DEPLOYMENT.ruleId);
          w.scValAddress(merchant);
          w.scValI128(stroopAmount);
        });
        return jsonResponse({
          status: 'ALLOWED',
          remaining: String(result.value),
          ledger: result.ledger,
          mode: 'preview',
        });
      } catch (err) {
        const code = err?.code;
        if (code && ERRORS[code]) {
          return jsonResponse({
            status: 'BLOCKED',
            code,
            error: ERRORS[code],
            ledger: err.latestLedger ?? 0,
            mode: 'preview',
          });
        }
        const status = err?.status === 413 ? 413 : 400;
        return jsonResponse(
          { error: err instanceof Error ? err.message : 'Preview simulation failed' },
          status
        );
      }
    }

    if (url.pathname.startsWith('/api/')) {
      return jsonResponse(
        {
          error: 'Edge RPC mode is read-and-simulate only. Run `npm run api` locally for signed Testnet transactions.',
          mode: 'edge-rpc',
        },
        url.pathname === '/api/charge' ||
          url.pathname === '/api/freeze' ||
          url.pathname === '/api/unfreeze' ||
          url.pathname === '/api/policy'
          ? 501
          : 404
      );
    }

    if (env?.ASSETS) {
      let assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404 && request.method === 'GET' && !url.pathname.includes('.')) {
        assetRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
      }
      return withSecurityHeaders(assetRes);
    }

    return jsonResponse({ error: 'Not found' }, 404);
  },
};
