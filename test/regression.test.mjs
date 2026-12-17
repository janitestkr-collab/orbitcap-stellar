import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

import { start as startLocalApi, stroops as serverStroops } from '../apps/api/server.ts';
import edgeWorker from '../apps/edge-worker/worker.mjs';
import { TransportError, readHorizon, readRpc } from '../packages/testnet-rpc/client.ts';
import {
  DEFAULT_POLICY,
  ROGUE_DESTINATION,
  TESTNET_ACCOUNT,
  TESTNET_MERCHANT,
  TESTNET_POLICY,
  formatStroopsExact,
  formatXlmInputExact,
  getRollingCapTrigger,
  parseXlmToStroops,
  resetSandboxOverlay,
  runAllowedCharge,
  runAttackSimulation,
  runCustomProbe,
  runLocalRollingCapDemo,
  updatePolicy,
  xlmToStroops,
} from '../apps/web/src/api.ts';

const webRequire = createRequire(new URL('../apps/web/package.json', import.meta.url));
const esbuild = webRequire('esbuild');
const React = webRequire('react');
const { renderToStaticMarkup } = webRequire('react-dom/server');

async function loadTsxModule(relPath) {
  const abs = resolve(process.cwd(), relPath);
  const built = await esbuild.build({
    entryPoints: [abs],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    external: ['react', 'react-dom', 'react/jsx-runtime'],
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', built.outputFiles[0].text);
  fn(webRequire, mod, mod.exports);
  return mod.exports;
}

function makeTestState(overrides = {}) {
  return {
    mode: 'edge-rpc',
    signingEnabled: false,
    frozen: false,
    freezeTxHash: null,
    outflowSinceFreezeXlm: 0,
    vaultBalanceXlm: 249.8,
    vaultBalanceStroops: '2498000000',
    rollingSpentXlm: 0,
    rollingSpentStroops: '0',
    remainingXlm: 5.0,
    remainingStroops: '50000000',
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
    proofs: [],
    events: [],
    lastAllowedEvent: null,
    lastAttackEvent: null,
    runtimeNotice: null,
    ...overrides,
  };
}

test('P1-1: Local API starts cleanly in edge-rpc mode when signing keys are absent', async () => {
  const missingKeys = resolve(process.cwd(), '.local/__nonexistent_keys_regression__.json');
  const { app, base, mode, signingEnabled } = await startLocalApi(0, { keysPath: missingKeys });
  try {
    assert.equal(mode, 'edge-rpc');
    assert.equal(signingEnabled, false);

    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'edge-rpc');
    assert.equal(health.signingEnabled, false);

    // Signing endpoints return 501 instead of crashing
    const chargeRes = await fetch(`${base}/api/charge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'allowed' }),
    });
    assert.equal(chargeRes.status, 501);
    const chargeBody = await chargeRes.json();
    assert.equal(chargeBody.signingEnabled, false);

    const policyRes = await fetch(`${base}/api/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowed_merchants: [TESTNET_MERCHANT],
        max_per_tx: '5000000',
        rolling_limit: '50000000',
      }),
    });
    assert.equal(policyRes.status, 501);
  } finally {
    app.close();
  }
});

test('P1-2: RPC preview failure returns unavailable (never settled, zero balance/ledger mutation)', async () => {
  resetSandboxOverlay();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('ECONNREFUSED simulated RPC outage');
  };
  try {
    const initial = makeTestState({ mode: 'edge-rpc' });
    const payload = {
      merchantLabel: 'Approved Oracle',
      destination: TESTNET_MERCHANT,
      amountXlm: 0.1,
      amountStroops: '1000000',
      method: 'transfer',
    };

    const customRes = await runCustomProbe(initial, payload, false);
    assert.equal(customRes.event.verdict, 'unavailable');
    assert.equal(customRes.event.provenance, 'rpc_unavailable');
    assert.equal(customRes.event.movedXlm, 0);
    assert.equal(customRes.state.vaultBalanceXlm, initial.vaultBalanceXlm);
    assert.equal(customRes.state.vaultBalanceStroops, initial.vaultBalanceStroops);
    assert.equal(customRes.state.network.ledgerSequence, initial.network.ledgerSequence);
    assert.equal(customRes.state.remainingXlm, initial.remainingXlm);
    assert.equal(customRes.state.rollingSpentXlm, initial.rollingSpentXlm);

    const allowedRes = await runAllowedCharge(initial, payload);
    assert.equal(allowedRes.event.verdict, 'unavailable');
    assert.equal(allowedRes.event.movedXlm, 0);
    assert.equal(allowedRes.state.vaultBalanceXlm, initial.vaultBalanceXlm);
    assert.equal(allowedRes.state.network.ledgerSequence, initial.network.ledgerSequence);

    const attackRes = await runAttackSimulation(initial, {
      ...payload,
      merchantLabel: 'Unlisted Rogue',
      destination: ROGUE_DESTINATION,
    });
    assert.equal(attackRes.event.verdict, 'unavailable');
    assert.equal(attackRes.event.movedXlm, 0);
    assert.equal(attackRes.state.network.ledgerSequence, initial.network.ledgerSequence);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P1-2: Live RPC Preview never mutates balance/ledger; approve #4105 is strictly Local Policy Check (0 RPC)', async () => {
  resetSandboxOverlay();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({
        status: 'ALLOWED',
        remaining: '49000000',
        ledger: 6249000,
        mode: 'preview',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    const initial = makeTestState({ mode: 'edge-rpc' });

    // 1. Live RPC Preview Allowed
    const previewRes = await runCustomProbe(
      initial,
      {
        merchantLabel: 'Approved Oracle',
        destination: TESTNET_MERCHANT,
        amountXlm: 0.1,
        amountStroops: '1000000',
        method: 'transfer',
      },
      false
    );
    assert.equal(fetchCalls, 1);
    assert.equal(previewRes.event.verdict, 'preview_allowed');
    assert.equal(previewRes.event.provenance, 'live_rpc_preview');
    assert.equal(previewRes.event.movedXlm, 0);
    assert.equal(previewRes.state.vaultBalanceXlm, initial.vaultBalanceXlm);
    assert.equal(previewRes.state.network.ledgerSequence, initial.network.ledgerSequence);
    assert.equal(previewRes.state.remainingXlm, initial.remainingXlm);

    // 2. Approve #4105 must make ZERO RPC calls and be labeled Local Policy Check
    fetchCalls = 0;
    const approveRes = await runCustomProbe(
      initial,
      {
        merchantLabel: 'Approved Oracle',
        destination: TESTNET_MERCHANT,
        amountXlm: 0.1,
        amountStroops: '1000000',
        method: 'approve',
      },
      true
    );
    assert.equal(fetchCalls, 0);
    assert.equal(approveRes.event.verdict, 'blocked');
    assert.equal(approveRes.event.errorCode, '#4105');
    assert.equal(approveRes.event.provenance, 'local_policy_check');
    assert.equal(approveRes.event.movedXlm, 0);
    assert.equal(approveRes.state.vaultBalanceXlm, initial.vaultBalanceXlm);
    assert.equal(approveRes.state.network.ledgerSequence, initial.network.ledgerSequence);
    assert.ok(!String(approveRes.event.executionNote).includes('Edge RPC Simulation'));
    assert.ok(!String(approveRes.event.title).includes('Blocked on-chain'));

    // 3. AuditFeed CSV separates provenance and never writes fake 'rpc-preview' for local checks
    const { formatAuditCsv } = await loadTsxModule('apps/web/src/components/AuditFeedView.tsx');
    const csv = formatAuditCsv([previewRes.event, approveRes.event]);
    const [headerLine, row1, row2] = csv.split('\n');
    assert.ok(headerLine.includes('provenance'));
    assert.ok(row1.includes('"live_rpc_preview"'));
    assert.ok(row1.includes('"preview_allowed"'));
    assert.ok(row2.includes('"local_policy_check"'));
    assert.ok(!row2.includes('"rpc-preview"'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P1-3: #4104 Rolling Cap preset checks remaining < max_per_tx and uses exact remainingStroops + 1n', () => {
  // Default state: remaining (5.00) >= max_per_tx (0.50) -> cannot trigger live #4104 (#4103 fires first)
  const defaultState = makeTestState({
    remainingXlm: 5.0,
    remainingStroops: '50000000',
  });
  const blockedByPrecedence = getRollingCapTrigger(defaultState);
  assert.equal(blockedByPrecedence.canTriggerLive, false);
  assert.match(blockedByPrecedence.reason ?? '', /#4103/);
  assert.match(blockedByPrecedence.reason ?? '', /#4104/);

  // Optional local cumulative demo returns local_policy_check #4104 without mutating state
  const localDemo = runLocalRollingCapDemo(defaultState);
  assert.equal(localDemo.event.errorCode, '#4104');
  assert.equal(localDemo.event.provenance, 'local_policy_check');
  assert.equal(localDemo.event.movedXlm, 0);
  assert.equal(localDemo.state.vaultBalanceXlm, defaultState.vaultBalanceXlm);
  assert.equal(localDemo.state.network.ledgerSequence, defaultState.network.ledgerSequence);
  assert.equal(localDemo.state.remainingStroops, defaultState.remainingStroops);

  // When remaining < max_per_tx (e.g. 0.30 XLM < 0.50 XLM), live trigger is exact remaining + 1 stroop
  const lowRemainingState = makeTestState({
    remainingXlm: 0.3,
    remainingStroops: '3000000',
    rollingSpentXlm: 4.7,
    rollingSpentStroops: '47000000',
  });
  const liveTrigger = getRollingCapTrigger(lowRemainingState);
  assert.equal(liveTrigger.canTriggerLive, true);
  assert.equal(liveTrigger.amountStroops, '3000001');
  assert.equal(liveTrigger.amountInput, '0.3000001');
});

test('P1-4: Strict 7-decimal stroop parsing never clamps sub-stroop inputs and preserves exact precision', async () => {
  // Valid exact 7-decimal cases
  assert.deepEqual(parseXlmToStroops('0.0000001'), { ok: true, stroops: 1n, stroopsStr: '1' });
  assert.deepEqual(parseXlmToStroops('0.1234567'), {
    ok: true,
    stroops: 1234567n,
    stroopsStr: '1234567',
  });
  assert.deepEqual(parseXlmToStroops('5'), { ok: true, stroops: 50000000n, stroopsStr: '50000000' });

  // Rejected cases (MUST NOT clamp to 1 stroop!)
  for (const invalid of [
    '0',
    '0.0',
    '0.0000000',
    '-0.1',
    '0.00000001', // 8 decimals
    '1.00000001',
    '100000000000', // 19 stroop digits (> 18 digits)
    '1e-7',
    'abc',
    '',
    '0.',
    '.5',
  ]) {
    const res = parseXlmToStroops(invalid);
    assert.equal(res.ok, false, `Expected '${invalid}' to be rejected`);
    assert.throws(() => xlmToStroops(invalid), `Expected xlmToStroops('${invalid}') to throw`);
  }

  // Exact formatting roundtrip loses 0 stroops
  assert.equal(formatStroopsExact(1234567n), '0.1234567');
  assert.equal(formatStroopsExact('1'), '0.0000001');
  assert.equal(formatStroopsExact('50000000'), '5');
  assert.equal(formatXlmInputExact(0.1234567), '0.1234567');
  const roundtrip = parseXlmToStroops(formatXlmInputExact(0.1234567));
  assert.equal(roundtrip.ok, true);
  if (roundtrip.ok) assert.equal(roundtrip.stroops, 1234567n);

  // React SSR check: PolicyRulesView renders 0.1234567 without truncating to 0.12
  const { PolicyRulesView } = await loadTsxModule('apps/web/src/components/PolicyRulesView.tsx');
  const preciseState = makeTestState({
    policy: {
      ...DEFAULT_POLICY,
      maxPerTxXlm: 0.1234567,
      rollingCapXlm: 5.7654321,
      maxPerTxStroops: undefined,
      rollingCapStroops: undefined,
    },
  });
  const html = renderToStaticMarkup(
    React.createElement(PolicyRulesView, {
      state: preciseState,
      busyAction: null,
      canUndoPolicy: false,
      onApplyPolicy: async () => ({ ok: true }),
      onUndoPolicy: async () => ({ ok: true }),
      onRunCustomCharge: async () => {
        throw new Error('not called');
      },
      onRunLocalRollingDemo: () => {
        throw new Error('not called');
      },
      onNavigateArena: () => {},
    })
  );
  assert.ok(html.includes('value="0.1234567"'), 'PolicyRulesView must preserve 0.1234567 in edit input');
  assert.ok(html.includes('value="5.7654321"'), 'PolicyRulesView must preserve 5.7654321 in edit input');
});

test('P1-5: Policy save and undo failure propagate error and preserve undo history without success message', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: 'Testnet submission rejected' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });

  try {
    const signedState = makeTestState({ mode: 'signed', signingEnabled: true });
    // updatePolicy must reject in signed mode when PUT /api/policy fails
    await assert.rejects(
      () =>
        updatePolicy(signedState, {
          ...DEFAULT_POLICY,
          maxPerTxXlm: 0.75,
          maxPerTxStroops: '7500000',
        }),
      /Testnet submission rejected/
    );

    // Verify exact App.tsx & PolicyRulesView.tsx outcome contract:
    // history is pushed/popped ONLY after updatePolicy resolves, and policySavedNotice only on outcome.ok
    const appSrc = readFileSync(resolve(process.cwd(), 'apps/web/src/App.tsx'), 'utf8');
    const policySrc = readFileSync(
      resolve(process.cwd(), 'apps/web/src/components/PolicyRulesView.tsx'),
      'utf8'
    );
    const applyBlock = appSrc.slice(
      appSrc.indexOf('const handleApplyPolicy'),
      appSrc.indexOf('const handleUndoPolicy')
    );
    assert.ok(
      applyBlock.indexOf('await updatePolicy') < applyBlock.indexOf('setPolicyHistory'),
      'handleApplyPolicy must only push history after updatePolicy succeeds'
    );
    assert.ok(applyBlock.includes('return { ok: true }'));
    assert.ok(applyBlock.includes('return { ok: false, error }'));

    const undoBlock = appSrc.slice(
      appSrc.indexOf('const handleUndoPolicy'),
      appSrc.indexOf('const handleRunCustomCharge')
    );
    assert.ok(
      undoBlock.indexOf('await updatePolicy') < undoBlock.indexOf('setPolicyHistory(rest)'),
      'handleUndoPolicy must only pop history after updatePolicy succeeds'
    );
    assert.ok(undoBlock.includes('return { ok: true }'));
    assert.ok(undoBlock.includes('return { ok: false, error }'));

    assert.ok(
      policySrc.includes('if (outcome.ok)') && policySrc.includes('setPolicySavedNotice(null)'),
      'PolicyRulesView must only display success notice when outcome.ok is true'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P2-1: Edge Worker and Local API strictly reject non-string numeric amount (parity)', async () => {
  // Local server stroops() validator unit check
  assert.throws(() => serverStroops(1000000), /Expected positive stroop string/);
  assert.equal(serverStroops('1000000'), '1000000');

  // Local API HTTP check (no-keys mode still exposes /api/preview)
  const missingKeys = resolve(process.cwd(), '.local/__nonexistent_keys_p2__.json');
  const { app, base } = await startLocalApi(0, { keysPath: missingKeys });
  const originalFetch = globalThis.fetch;

  try {
    const invalidPayloads = [
      { merchant: TESTNET_MERCHANT, amount: 1000000 }, // numeric integer (the exact R1 P2-1 bug)
      { merchant: TESTNET_MERCHANT, amount: '0' },
      { merchant: TESTNET_MERCHANT, amount: '-100' },
      { merchant: TESTNET_MERCHANT, amount: '1.5' },
      { merchant: TESTNET_MERCHANT, amount: '1000000000000000000' }, // 19 digits
      { merchant: TESTNET_MERCHANT, amount: null },
    ];

    for (const payload of invalidPayloads) {
      // Local API
      const localRes = await originalFetch(`${base}/api/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(
        localRes.status,
        400,
        `Local API should return 400 for amount=${JSON.stringify(payload.amount)}`
      );

      // Edge Worker
      const edgeReq = new Request('https://orbitcap.example/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const edgeRes = await edgeWorker.fetch(edgeReq, {});
      assert.equal(
        edgeRes.status,
        400,
        `Edge Worker should return 400 for amount=${JSON.stringify(payload.amount)}`
      );
    }

    // Non-object JSON body rejected with 400 on both
    for (const rawBody of ['[]', 'null']) {
      const localRes = await originalFetch(`${base}/api/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      assert.equal(localRes.status, 400);

      const edgeRes = await edgeWorker.fetch(
        new Request('https://orbitcap.example/api/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        }),
        {}
      );
      assert.equal(edgeRes.status, 400);
    }

    // Edge Worker /api/health reports signingEnabled: false
    const edgeHealthRes = await edgeWorker.fetch(new Request('https://orbitcap.example/api/health'), {});
    const edgeHealth = await edgeHealthRes.json();
    assert.equal(edgeHealth.signingEnabled, false);
    assert.equal(edgeHealth.mode, 'edge-rpc');
  } finally {
    app.close();
    globalThis.fetch = originalFetch;
  }
});

test('P2-2: PolicyRulesView clears stale preview result on input change and surfaces builder field errors', () => {
  const src = readFileSync(resolve(process.cwd(), 'apps/web/src/components/PolicyRulesView.tsx'), 'utf8');
  assert.ok(src.includes('const clearBuilderFeedback = () =>'), 'clearBuilderFeedback helper exists');
  assert.ok(src.includes('setTestResult(null);'), 'Clears stale testResult');
  assert.ok(src.includes('setBuilderError(null);'), 'Clears stale builderError');
  // Every builder input calls clearBuilderFeedback() onChange
  const builderSection = src.slice(src.indexOf('Live Soroban Preview Builder'));
  const clearCalls = (builderSection.match(/clearBuilderFeedback\(\)/g) ?? []).length;
  assert.ok(
    clearCalls >= 4,
    `Expected all 4 builder inputs (amount, method, destination, label) to call clearBuilderFeedback(), found ${clearCalls}`
  );
  // Invalid submit sets builderError and renders it with role="alert"
  assert.ok(src.includes('setBuilderError(`Amount: ${parsedAmount.error}`)'));
  assert.ok(src.includes('{builderError && ('));
  // R2 P2: Input sequence version guard discards delayed responses when input changed in-flight
  assert.ok(src.includes('builderInputSeqRef'), 'builderInputSeqRef tracks input version');
  assert.ok(src.includes('if (builderInputSeqRef.current !== submitSeq) return;'), 'Stale in-flight response discarded');
});

test('R2-P1: Local policy override survives local freeze->unfreeze without falling back to live chain cap', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    throw new Error('Unexpected live RPC call while local policy override is active');
  };

  try {
    const api = await loadTsxModule('apps/web/src/api.ts');
    api.resetSandboxOverlay();
    const baseState = makeTestState({ mode: 'edge-rpc', signingEnabled: false });

    // 1. Apply local 0.05 XLM per-tx override
    const overridden = await api.updatePolicy(baseState, {
      ...baseState.policy,
      maxPerTxXlm: 0.05,
      maxPerTxStroops: '500000',
    });
    assert.equal(api.isSandboxOverlayActive(), true);
    assert.equal(overridden.state.policy.maxPerTxStroops, '500000');

    // 2. Freeze then unfreeze locally
    const frozen = await api.freezeAgent(overridden.state);
    assert.equal(frozen.state.frozen, true);
    const unfrozen = await api.unfreezeAgent(frozen.state);
    assert.equal(unfrozen.state.frozen, false);
    assert.equal(api.isSandboxOverlayActive(), true, 'Local policy override must stay active after unfreeze');

    // 3. Probe 0.10 XLM against allowed merchant -> MUST block with #4103 locally with 0 RPC calls
    const probe = await api.runCustomProbe(
      unfrozen.state,
      {
        amountXlm: 0.1,
        amountStroops: '1000000',
        amountInput: '0.10',
        destination: baseState.policy.allowedMerchants[0].address,
        merchantLabel: 'Approved Oracle',
        method: 'transfer',
      },
      true
    );
    assert.equal(fetchCount, 0, 'Must NOT call live RPC when local policy override is displayed');
    assert.equal(probe.event.provenance, 'local_policy_check');
    assert.equal(probe.event.errorCode, '#4103');
    assert.equal(probe.event.verdict, 'blocked');
    api.resetSandboxOverlay();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('R3-P1: Policy signature stays stable across cloned preview/error states and changes on policy or freeze updates', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const { buildPolicySignature } = await loadTsxModule('apps/web/src/components/PolicyRulesView.tsx');
    const api = await loadTsxModule('apps/web/src/api.ts');
    api.resetSandboxOverlay();
    const baseState = makeTestState({ mode: 'edge-rpc', signingEnabled: false });
    const baseSig = buildPolicySignature(baseState.policy, baseState.frozen);

    // 1. Live RPC 200 ALLOWED returns a cloned state.policy with unchanged values -> identical signature
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ status: 'ALLOWED', ledger: 6249100, remaining: '49000000' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const allowedRes = await api.runCustomProbe(
      baseState,
      {
        amountXlm: 0.1,
        amountStroops: '1000000',
        amountInput: '0.10',
        destination: baseState.policy.allowedMerchants[0].address,
        merchantLabel: 'Approved Oracle',
        method: 'transfer',
      },
      false
    );
    assert.notEqual(allowedRes.state.policy, baseState.policy, 'State is deep-cloned on preview');
    assert.equal(
      buildPolicySignature(allowedRes.state.policy, allowedRes.state.frozen),
      baseSig,
      'Allowed preview must preserve policy signature so verdict stays rendered'
    );

    // 2. Live RPC 200 BLOCKED #4102 -> identical signature
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ status: 'BLOCKED', code: 4102, error: 'MerchantNotAllowed', ledger: 6249101 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const blockedRes = await api.runCustomProbe(
      baseState,
      {
        amountXlm: 0.1,
        amountStroops: '1000000',
        amountInput: '0.10',
        destination: baseState.rogueAddress,
        merchantLabel: 'Unlisted Rogue',
        method: 'transfer',
      },
      true
    );
    assert.equal(
      buildPolicySignature(blockedRes.state.policy, blockedRes.state.frozen),
      baseSig,
      'Blocked preview must preserve policy signature so verdict stays rendered'
    );

    // 3. Simulated RPC 503 Unavailable -> identical signature (Retry button must stay rendered)
    globalThis.fetch = async () => new Response('Service Unavailable', { status: 503 });
    const errRes = await api.runCustomProbe(
      baseState,
      {
        amountXlm: 0.1,
        amountStroops: '1000000',
        amountInput: '0.10',
        destination: baseState.policy.allowedMerchants[0].address,
        merchantLabel: 'Approved Oracle',
        method: 'transfer',
      },
      false
    );
    assert.equal(errRes.event.verdict, 'unavailable');
    assert.equal(
      buildPolicySignature(errRes.state.policy, errRes.state.frozen),
      baseSig,
      'RPC 503 error must preserve policy signature so Retry preview button stays rendered'
    );

    // 4. Local #4104 rolling demo -> identical signature
    const rollingDemo = api.runLocalRollingCapDemo(baseState);
    assert.equal(
      buildPolicySignature(rollingDemo.state.policy, rollingDemo.state.frozen),
      baseSig,
      'Local #4104 demo must preserve policy signature'
    );

    // 5. Real policy edit OR freeze MUST change policy signature (clears stale results)
    const updated = await api.updatePolicy(baseState, {
      ...baseState.policy,
      maxPerTxXlm: 0.05,
      maxPerTxStroops: '500000',
    });
    const updatedSig = buildPolicySignature(updated.state.policy, updated.state.frozen);
    assert.notEqual(updatedSig, baseSig, 'Policy edit must change policy signature');

    // Subsequent local #4103 probe under updated policy keeps updatedSig
    const local4103 = await api.runCustomProbe(
      updated.state,
      {
        amountXlm: 0.1,
        amountStroops: '1000000',
        amountInput: '0.10',
        destination: baseState.policy.allowedMerchants[0].address,
        merchantLabel: 'Approved Oracle',
        method: 'transfer',
      },
      true
    );
    assert.equal(local4103.event.errorCode, '#4103');
    assert.equal(
      buildPolicySignature(local4103.state.policy, local4103.state.frozen),
      updatedSig,
      'Local #4103 check must keep updated policy signature so verdict stays rendered'
    );

    const frozen = await api.freezeAgent(updated.state);
    assert.notEqual(
      buildPolicySignature(frozen.state.policy, frozen.state.frozen),
      updatedSig,
      'Freeze state change must change policy signature'
    );
    api.resetSandboxOverlay();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P2-transport: readRpc and readHorizon enforce redirect:manual, reject 3xx/opaqueredirect without retry, keep opaque status undefined, and cancel discarded bodies', async () => {
  const makeStream = (tracker, mode = 'ok') =>
    new ReadableStream({
      start() {},
      cancel() {
        tracker.cancelled += 1;
        if (mode === 'reject') return Promise.reject(new Error('cancel failed'));
      },
    });

  const makeMockResponse = ({ status, type = 'basic', body = null, jsonValue = null }) => ({
    status,
    type,
    ok: status >= 200 && status < 300,
    headers: new Headers({ location: 'https://evil.example/leak' }),
    body,
    json: async () => jsonValue,
  });

  const paths = [
    {
      name: 'readRpc',
      invoke: (fetchImpl) => readRpc('getNetwork', {}, { fetch: fetchImpl, callTimeoutMs: 1000 }),
      okPayload: {
        jsonrpc: '2.0',
        id: 1,
        result: { passphrase: 'Test SDF Network ; September 2015', protocolVersion: 30 },
      },
    },
    {
      name: 'readHorizon',
      invoke: (fetchImpl) => readHorizon('/', { fetch: fetchImpl, callTimeoutMs: 1000 }),
      okPayload: { horizon_version: '2.0.0' },
    },
  ];

  for (const p of paths) {
    for (const code of [300, 301, 302, 307, 308]) {
      let calls = 0;
      const tracker = { cancelled: 0 };
      const mode = code === 307 ? 'reject' : 'ok';
      await assert.rejects(
        () =>
          p.invoke(async (_url, init) => {
            calls += 1;
            assert.equal(init?.redirect, 'manual', `${p.name} must pass redirect:manual`);
            return makeMockResponse({ status: code, body: code === 308 ? null : makeStream(tracker, mode) });
          }),
        (err) => {
          assert.ok(err instanceof TransportError);
          assert.equal(err.code, 'REDIRECT_BLOCKED');
          assert.equal(err.status, code);
          assert.equal(err.retryable, false);
          assert.ok(!err.message.includes('evil.example'));
          return true;
        }
      );
      assert.equal(calls, 1, `${p.name} must not retry HTTP ${code}`);
      assert.equal(tracker.cancelled, code === 308 ? 0 : 1, `${p.name} must cancel HTTP ${code} body`);
    }

    let opaqueCalls = 0;
    const opaqueTracker = { cancelled: 0 };
    await assert.rejects(
      () =>
        p.invoke(async (_url, init) => {
          opaqueCalls += 1;
          assert.equal(init?.redirect, 'manual');
          return makeMockResponse({
            status: 0,
            type: 'opaqueredirect',
            body: {
              cancel() {
                opaqueTracker.cancelled += 1;
                throw new Error('sync cancel error');
              },
            },
          });
        }),
      (err) => {
        assert.ok(err instanceof TransportError);
        assert.equal(err.code, 'REDIRECT_BLOCKED');
        assert.equal(err.status, undefined, `${p.name} opaqueredirect must leave status undefined`);
        assert.equal(err.retryable, false);
        return true;
      }
    );
    assert.equal(opaqueCalls, 1);
    assert.equal(opaqueTracker.cancelled, 1);

    for (const transient of [429, 503]) {
      let calls = 0;
      const tracker = { cancelled: 0 };
      const res = await p.invoke(async (_url, init) => {
        calls += 1;
        assert.equal(init?.redirect, 'manual');
        if (calls === 1) {
          return makeMockResponse({ status: transient, body: makeStream(tracker, transient === 503 ? 'reject' : 'ok') });
        }
        return makeMockResponse({ status: 200, jsonValue: p.okPayload });
      });
      assert.equal(calls, 2, `${p.name} must retry HTTP ${transient} once`);
      assert.equal(tracker.cancelled, 1, `${p.name} must cancel discarded HTTP ${transient} body`);
      assert.ok(res && typeof res === 'object');
    }

    let errCalls = 0;
    const errTracker = { cancelled: 0 };
    await assert.rejects(() =>
      p.invoke(async () => {
        errCalls += 1;
        return makeMockResponse({ status: 404, body: makeStream(errTracker) });
      })
    );
    assert.equal(errCalls, 1);
    assert.equal(errTracker.cancelled, 1);
  }
});
