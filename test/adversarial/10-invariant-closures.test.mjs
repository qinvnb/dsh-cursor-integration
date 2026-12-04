import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate';
import { defineAdapter } from '../../src/adapter.js';
import { newDirectory, publish } from '../../src/checkpoints.js';
import { installCursorContextMeter } from '../../src/context.js';
import { agentSessionIdentity, historyIdentity, sessionConfigIdentity, stableHistory } from '../../src/native.js';
import { createPool } from '../../src/pool.js';
import { CursorTransport } from '../../src/transport.js';
import { seedPublishedCheckpoint, wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text, replayState) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...(replayState ? { source: { replayState } } : {}),
});
const systemMsg = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('Adv-10.1: universal semantic-rebuild budget preflight covers direct quota switch, failover overrideAccount, file/tool CJK payloads, and continue() rebuild', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-10-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bigCatalog = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '200k' }] }], variants: [] }];
  const smallCatalog = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '8k' }] }], variants: [] }];

  // Sub-case A: Quota refresh directly switches route from acct-a (200k) -> acct-b (8k)
  // WITHOUT going through NATIVE_REUSE_UNAVAILABLE (predictedNativeReuse === false).
  let createCalls = 0;
  let sendCalls = 0;
  let rateLimitFirst = false;
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async ({ apiKey }) => apiKey === 'key-a' ? bigCatalog : smallCatalog } },
    Agent: {
      create: async opts => {
        if (rateLimitFirst && opts.apiKey === 'key-a') {
          rateLimitFirst = false;
          throw Object.assign(new Error('rate limited'), { code: 'resource_exhausted' });
        }
        createCalls++;
        return {
          agentId: 'a-' + createCalls,
          async send() {
            sendCalls++;
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
              wait: async () => ({ status: 'finished' }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  };

  const rows = [
    { id: 'acct-a', label: 'A', active: true, account: { status: 'ready', fetchedAt: Date.now(), data: { meters: [{ key: 'api', unit: 'percent', used: 100, limit: 100, remaining: 0, percent: 100 }, { key: 'onDemand', unit: 'usd', used: 50, limit: 100, remaining: 50, percent: 50 }] } } },
    { id: 'acct-b', label: 'B', active: false, account: { status: 'ready', fetchedAt: Date.now(), data: { meters: [{ key: 'api', unit: 'percent', used: 5, limit: 100, remaining: 95, percent: 5 }] } } },
  ];
  const pool = createPool({
    accounts: { list: () => rows.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rows }) },
    resolve: async ref => ref === 'acct-a' ? 'key-a' : 'key-b',
    catalog: async key => key === 'key-a' ? bigCatalog : smallCatalog,
  });
  t.after(() => pool.close());
  await pool.refresh();

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-b',
    transport: tr,
    routeAccount: pool.route,
    plannedAccount: pool.plannedRef,
    canonicalModelId: pool.canonicalId,
    failoverAccount: pool.failover,
    reportAccountFailure: pool.reportFailure,
    validate: () => true,
  }))();

  const bigHistory = [
    systemMsg('Sys'),
    user('A'.repeat(140000)),
    assistant('Ack', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-a' } }),
    user('Continue'),
  ];

  // Included > onDemand guardrail routes directly to acct-b (8k) -> MUST fail fast before Agent.create!
  const evA = [];
  for await (const e of adapter.stream({ model: 'm', sessionId: 'sess-direct-switch', messages: bigHistory, tools: [] })) evA.push(e);
  assert.equal(createCalls, 0, 'Direct quota switch to 8k account must block oversized history before Agent.create');
  assert.equal(sendCalls, 0);
  assert.equal(evA.at(-1).reason.kind, 'error');
  assert.equal(evA.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');

  // Sub-case B: Failover overrideAccount path (acct-a 200k fails with rate limit -> fails over to acct-b 8k)
  rows[0].account.data.meters = [{ key: 'api', unit: 'percent', used: 1, limit: 100, remaining: 99, percent: 1 }];
  rows[1].account.data.meters = [{ key: 'api', unit: 'percent', used: 50, limit: 100, remaining: 50, percent: 50 }];
  await pool.refresh();
  rateLimitFirst = true;
  const evB = [];
  for await (const e of adapter.stream({ model: 'm', sessionId: 'sess-failover-8k', messages: bigHistory, tools: [] })) evB.push(e);
  assert.equal(createCalls, 0, 'Failover overrideAccount to 8k model must block oversized history before Agent.create');
  assert.equal(evB.at(-1).reason.kind, 'error');
  assert.equal(evB.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');

  // Sub-case C: Dense CJK inside `file` content block on 8k model
  const fileCjkHistory = [
    systemMsg('Sys'),
    { role: 'user', content: [{ type: 'file', text: '汉'.repeat(18000), attachment: { name: 'doc.md' } }] },
  ];
  const adapterSmall = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-b',
    transport: tr,
    validate: () => true,
  }))();
  const evC = [];
  for await (const e of adapterSmall.stream({ model: 'm', sessionId: 'sess-file-cjk', messages: fileCjkHistory, tools: [] })) evC.push(e);
  assert.equal(createCalls, 0, 'Dense CJK inside file block exceeding 8k window must fail fast before Agent.create');
  assert.equal(evC.at(-1).reason.kind, 'error');
  assert.equal(evC.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');

  // Sub-case D: Mid-tool continuation rebuild (identityChanged -> semantic rebuild) exceeding 8k window
  let rebuildCreateCalls = 0;
  const sdkCont = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => smallCatalog } },
    Agent: {
      create: async createOpts => {
        rebuildCreateCalls++;
        if (rebuildCreateCalls > 1) throw new Error('continue() rebuild must fail fast before creating a second agent');
        return {
          agentId: 'cont-agent-1',
          async send() {
            return {
              async *stream() {
                await createOpts.local?.customTools?.write_file?.execute?.({ content: 'ok' }, { toolCallId: 'tc-cont-1' });
                yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
              },
              wait: async () => ({ status: 'finished' }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  };
  const trCont = new CursorTransport({ loadSDK: async () => sdkCont });
  t.after(() => trCont.close());
  const adapterCont = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-b',
    transport: trCont,
    validate: () => true,
  }))();

  const step1 = [];
  for await (const e of adapterCont.stream({
    model: 'm',
    sessionId: 'sess-cont-budget',
    tools: [{ name: 'write_file', parameters: { type: 'object' } }],
    messages: [systemMsg('Sys'), user('Run tool')],
  })) step1.push(e);
  const tc1 = step1.find(e => e.type === 'block-end' && e.block?.type === 'tool-call')?.block;
  assert.ok(tc1);
  const fin1 = step1.at(-1);
  assert.ok(fin1.replayState?.response?.continuation);

  // Change system prompt while tool was running -> triggers identityChanged rebuild in continue(),
  // with a huge 18K-char CJK tool result that overflows the 8k target model!
  const step2 = [];
  for await (const e of adapterCont.stream({
    model: 'm',
    sessionId: 'sess-cont-budget',
    system: 'Updated system prompt triggers identityChanged',
    tools: [{ name: 'write_file', parameters: { type: 'object' } }],
    messages: [
      systemMsg('Sys'),
      user('Run tool'),
      { role: 'assistant', content: [tc1], source: { replayState: fin1.replayState } },
      { role: 'tool', toolCallId: tc1.id, content: [{ type: 'text', text: '中'.repeat(18000) }] },
    ],
  })) step2.push(e);
  assert.equal(rebuildCreateCalls, 1, 'continue() semantic rebuild must block oversized tool result before second Agent.create');
  assert.equal(step2.at(-1).reason.kind, 'error');
  assert.equal(step2.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
});

test('Adv-10.2: native context pressure counts appended nodes + tool schema delta on header change AND ignores stale continuation after new user input', async t => {
  // Part A: Same base model with expanded tools + new user message while DSH TokenMeter sets surfaceDeltaTokens = 0
  const smallTools = [{ name: 'read', description: 'Read file', parameters: { type: 'object' } }];
  const largeTools = [
    ...smallTools,
    ...Array.from({ length: 50 }, (_, i) => ({
      name: 'tool_' + i,
      description: 'Detailed schema description '.repeat(30),
      parameters: { type: 'object', properties: { payload: { type: 'string', description: 'D'.repeat(200) } } },
    })),
  ];
  const toolsDeltaExpected = estimateToolsTokens({ tools: largeTools }) - estimateToolsTokens({ tools: smallTools });
  assert.ok(toolsDeltaExpected > 5000);

  const h1 = { config: { provider: 'cursor', model: 'claude' }, tools: smallTools };
  const h2 = { config: { provider: 'cursor', model: 'claude' }, tools: largeTools };

  const events = [
    { seq: 0, type: 'request/header', data: { header: h1 } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: user('initial') } },
    {
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: assistant('ok'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', accountRef: 'acct-a', sdkContext: { promptTokens: 45000, dshEstimatedTokens: 45000, outputTokens: 100 } } } } }],
      },
    },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { message: user('big follow-up') } },
  ];
  const session = {
    id: 'sess-header-delta',
    requestHeader: () => h2,
    get seq() { return events.length; },
    eventAt: i => events[i],
  };

  // Real DSH TokenMeter returns surfaceDeltaTokens = 0 when optionalHeaderEquals(h1, h2) === false!
  const baseMeter = {
    measure: () => ({
      baseline: { kind: 'estimated', tokens: 60000 },
      totalTokens: 60000,
      surfaceTokens: 45000,
      surfaceDeltaTokens: 0,
      nodes: [
        { seq: 1, tokens: 34000, heuristicTokens: 34000 },
        { seq: 2, tokens: 1000, heuristicTokens: 1000 },
        { seq: 3, tokens: 10000, heuristicTokens: 10000 },
      ],
    }),
  };
  const disposeA = installCursorContextMeter(baseMeter, h => estimateToolsTokens(h), {
    canReuseNative: () => true,
    hasActiveContinuation: () => false,
  });
  t.after(disposeA);

  const measuredA = baseMeter.measure(session, h2);
  assert.equal(measuredA.baseline.kind, 'usage');
  assert.equal(measuredA.totalTokens, 45100 + 10000 + toolsDeltaExpected, 'Must include both appended user node AND newly added tool schema delta');

  // Part B: Stale hanging continuation exists for sess-stale-cont, but a NEW user message is already appended!
  const hSimple = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const eventsB = [
    { seq: 0, type: 'request/header', data: { header: hSimple } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: user('old huge context') } },
    {
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: assistant('tool step'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', accountRef: 'acct-a', continuation: 'tok-stale', attempts: [{}], sdkContext: { promptTokens: 1000, outputTokens: 100, sdkSummarized: true } } } } }],
      },
    },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { message: user('Brand new user turn!') } },
  ];
  const sessionB = {
    id: 'sess-stale-cont',
    requestHeader: () => hSimple,
    get seq() { return eventsB.length; },
    eventAt: i => eventsB[i],
  };
  const meterB = {
    measure: () => ({
      baseline: { kind: 'estimated', tokens: 40000 },
      totalTokens: 40000,
      surfaceTokens: 40000,
      surfaceDeltaTokens: 0,
      nodes: [{ seq: 1, tokens: 38000 }, { seq: 2, tokens: 1000 }, { seq: 3, tokens: 1000 }],
    }),
  };
  const disposeB = installCursorContextMeter(meterB, () => 0, {
    canReuseNative: () => false,
    hasActiveContinuation: (sid, tok) => sid === 'sess-stale-cont' && (!tok || tok === 'tok-stale'),
  });
  t.after(disposeB);

  const measuredB = meterB.measure(sessionB, hSimple);
  assert.equal(measuredB.baseline.kind, 'estimated', 'New user message after hanging continuation must NOT treat stale continuation as active');
  assert.equal(measuredB.totalTokens, 40000, 'Logical budget must stay 40,000 instead of dropping to 1,100');
});

test('Adv-10.3: late request paused on catalog() after acquiring epoch 1 cannot evict epoch 2 idle agent or start SDK run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-10-epoch-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const catGate = deferred();
  let catalogCalls = 0;
  const sends = [];
  const sdk = wrapMockSdk({
    Cursor: {
      models: {
        list: async ({ apiKey }) => {
          catalogCalls++;
          if (apiKey === 'key-slow') await catGate.promise;
          return [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
        },
      },
    },
    Agent: {
      create: async opts => ({
        agentId: 'agent-' + opts.apiKey,
        async send(prompt) {
          sends.push({ apiKey: opts.apiKey, prompt });
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok-' + opts.apiKey }] } }; },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 10, outputTokens: 5 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());
  let nextKey = 'key-slow';
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => nextKey,
    transport: tr,
    validate: () => true,
  }))();

  // Turn 1 enters adapter, acquires epoch 1, and blocks in transport.catalog('key-slow')
  const t1Events = [];
  const t1Promise = (async () => {
    for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-race-cat', messages: [user('old turn')], tools: [] })) {
      t1Events.push(e);
    }
  })();
  await delay(25);
  assert.equal(catalogCalls, 1);

  // Turn 2 enters adapter, acquires epoch 2, completes, and populates tr.idle['sess-race-cat']!
  nextKey = 'key-fast';
  const t2Events = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-race-cat', messages: [user('new turn')], tools: [] })) {
    t2Events.push(e);
  }
  assert.equal(t2Events.at(-1).reason.kind, 'stop');
  const idleAfterT2 = tr.idle.get('sess-race-cat');
  assert.ok(idleAfterT2, 'Epoch 2 must own idle session');

  // Now release Turn 1's catalog()!
  catGate.resolve();
  await t1Promise;

  assert.equal(t1Events.at(-1).reason.kind, 'aborted', 'Superseded epoch 1 request must abort instead of sending');
  assert.equal(tr.idle.get('sess-race-cat'), idleAfterT2, 'Superseded epoch 1 must NOT evict epoch 2 idle agent');
  assert.equal(sends.length, 1, 'Superseded epoch 1 must NOT invoke SDK agent.send()');
  assert.equal(sends[0].apiKey, 'key-fast');
  await tr.close();
});

test('Adv-10.4: pool route/failover re-validate manual choose and deleted account after resolve() AND invalidate expired-period cold usage cache', async t => {
  const models = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  const nowMs = Date.parse('2026-12-25T00:00:00Z'); // past 2026-12-23 periodEnd

  // 1) Cold start with disk-cached exhausted quota whose periodEnd is ALREADY expired -> MUST NOT reject!
  const coldRows = [{ id: 'acct-a', label: 'A', active: true }];
  const coldPool = createPool({
    accounts: { list: () => coldRows, all: async () => ({ accounts: [] }) },
    resolve: async () => 'key-a',
    catalog: async () => models,
    now: () => new Date(nowMs),
    loadUsageCache: () => ({
      version: 1,
      updatedAt: nowMs - 60_000,
      accounts: {
        'acct-a': {
          fetchedAt: nowMs - 60_000,
          data: {
            periodStart: '2026-11-23T00:00:00Z',
            periodEnd: '2026-12-23T00:00:00Z',
            meters: [
              { key: 'api', unit: 'percent', used: 100, limit: 100, remaining: 0, percent: 100 },
              { key: 'onDemand', unit: 'usd', used: 100, limit: 100, remaining: 0, percent: 100 },
            ],
          },
        },
      },
    }),
  });
  t.after(() => coldPool.close());
  const coldRouted = await coldPool.route('claude');
  assert.equal(coldRouted.ref, 'acct-a', 'Expired-period cold cache must not falsely reject with CURSOR_RATE_LIMITED');

  // 2) Manual choose('acct-b') during route()'s await resolve('acct-a') -> must return acct-b!
  const gateA = deferred();
  let rows = [
    { id: 'acct-a', label: 'A', active: true, account: { status: 'ready', fetchedAt: nowMs, data: { meters: [{ key: 'api', unit: 'percent', used: 10, limit: 100, remaining: 90, percent: 10 }] } } },
    { id: 'acct-b', label: 'B', active: false, account: { status: 'ready', fetchedAt: nowMs, data: { meters: [{ key: 'api', unit: 'percent', used: 30, limit: 100, remaining: 70, percent: 30 }] } } },
  ];
  let pauseA = false;
  const pool = createPool({
    accounts: { list: () => rows.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rows }) },
    resolve: async ref => {
      if (ref === 'acct-a' && pauseA) await gateA.promise;
      return 'key-' + ref;
    },
    catalog: async () => models,
  });
  t.after(() => pool.close());
  await pool.refresh();

  pauseA = true;
  const routeP = pool.route('claude', undefined, undefined, false, 'sess-manual-race');
  await delay(15);
  pool.choose('acct-b');
  gateA.resolve();
  const chosen = await routeP;
  assert.equal(chosen.ref, 'acct-b', 'Manual choose() during resolve() must take effect instead of returning stale acct-a');

  // 3) Deleting acct-b during failover()'s await resolve('acct-b') -> must NOT return deleted acct-b or bind session!
  pool.choose(undefined);
  const gateB = deferred();
  let pauseB = false;
  let rowsF = [
    { id: 'acct-a', label: 'A', active: true, account: { status: 'ready', fetchedAt: nowMs, data: { meters: [{ key: 'api', unit: 'percent', used: 10, limit: 100, remaining: 90, percent: 10 }] } } },
    { id: 'acct-b', label: 'B', active: false, account: { status: 'ready', fetchedAt: nowMs, data: { meters: [{ key: 'api', unit: 'percent', used: 20, limit: 100, remaining: 80, percent: 20 }] } } },
  ];
  const poolF = createPool({
    accounts: { list: () => rowsF.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rowsF }) },
    resolve: async ref => {
      if (ref === 'acct-b' && pauseB) await gateB.promise;
      return 'key-' + ref;
    },
    catalog: async () => models,
  });
  t.after(() => poolF.close());
  await poolF.refresh();

  pauseB = true;
  const failP = poolF.failover('claude', undefined, new Set(['acct-a']), 'sess-del-failover');
  await delay(15);
  rowsF = [rowsF[0]]; // delete acct-b
  await poolF.refresh();
  gateB.resolve();
  const failRes = await failP;
  assert.equal(failRes, undefined, 'failover() must not return an account deleted while awaiting resolve()');
  assert.equal(poolF.session('sess-del-failover'), undefined, 'Deleted account must not be bound to session');
});

test('Adv-10.5: mixed-version log (legacy sample before modern sample) calibrates identically hot vs cold restart', () => {
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const msgU1 = user('中'.repeat(40000)); // ~10,008 est
  const estU1 = estimateMessage(msgU1);
  const msgU2 = user('文'.repeat(24000)); // ~6,008 est
  const estU2 = estimateMessage(msgU2);

  // seq 2 is a LEGACY sample (no dshEstimatedTokens) with true ratio 3.0x
  // seq 6 is a MODERN sample (with dshEstimatedTokens) with true ratio 1.0x
  // Chronological EWMA: 3.0 -> 3.0 * 0.3 + 1.0 * 0.7 = 1.6x -> 10,000 * 1.6 = 16,000!
  // (Buggy code applied modern first, advancing lastSampledSeq=6 and skipping legacy seq 2 -> 1.0x -> 10,000!)
  const events = [
    { seq: 0, type: 'request/header', data: { header } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: msgU1 } },
    {
      seq: 2, type: 'assistant/message', surfaceOp: 'append',
      data: {
        message: assistant('legacy-reply'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', sdkContext: { promptTokens: estU1 * 3, outputTokens: 50 } } } } }],
      },
    },
    { seq: 3, type: 'compaction/summary', data: {} },
    { seq: 4, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 2 }, data: { message: user('sum1') } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', data: { message: msgU2 } },
    {
      seq: 6, type: 'assistant/message', surfaceOp: 'append',
      data: {
        message: assistant('modern-reply'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', sdkContext: { promptTokens: 10000, dshEstimatedTokens: 10000, outputTokens: 50 } } } } }],
      },
    },
    { seq: 7, type: 'compaction/summary', data: {} },
    { seq: 8, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 4, endSeq: 6 }, data: { message: user('sum2') } },
  ];

  const session = { id: 'sess-mixed-ver', requestHeader: () => header, get seq() { return events.length; }, eventAt: i => events[i] };

  // Hot incremental run
  const origSeq = Object.getOwnPropertyDescriptor(session, 'seq');
  let curLen = 3;
  Object.defineProperty(session, 'seq', { get: () => curLen, configurable: true });
  let raw = { baseline: { kind: 'estimated', tokens: estU1 + 10 }, totalTokens: estU1 + 10, surfaceTokens: estU1 + 10, surfaceDeltaTokens: 0, nodes: [{ seq: 1, tokens: estU1, heuristicTokens: estU1 }, { seq: 2, tokens: 10, heuristicTokens: 10 }] };
  const meterHot = { measure: () => raw };
  const dHot = installCursorContextMeter(meterHot, () => 0, { canReuseNative: () => false });
  meterHot.measure(session);
  curLen = 7;
  raw = { baseline: { kind: 'estimated', tokens: 10000 }, totalTokens: 10000, surfaceTokens: 10000, surfaceDeltaTokens: 0, nodes: [{ seq: 4, tokens: 100 }, { seq: 5, tokens: estU2 }, { seq: 6, tokens: 10 }] };
  meterHot.measure(session);
  curLen = 9;
  raw = { baseline: { kind: 'estimated', tokens: 10000 }, totalTokens: 10000, surfaceTokens: 10000, surfaceDeltaTokens: 0, nodes: [{ seq: 8, tokens: 10000, heuristicTokens: 10000 }] };
  const hotRes = meterHot.measure(session);
  dHot();

  // Cold restart at seq 9
  Object.defineProperty(session, 'seq', origSeq);
  const meterCold = { measure: () => raw };
  const dCold = installCursorContextMeter(meterCold, () => 0, { canReuseNative: () => false });
  const coldRes = meterCold.measure(session);
  dCold();

  assert.equal(hotRes.totalTokens, 16000);
  assert.equal(coldRes.totalTokens, hotRes.totalTokens, 'Cold restart on mixed-version log must match hot incremental calibration (16000)');
});

test('Adv-10.6: late Agent.create after cancel+close uses bounded close() fallback AND stream error after tool dispatch never retries/duplicates', async t => {
  // Part A: Late Agent.create resolves after request cancel + transport.close() with hung asyncDispose()
  const createGate = deferred();
  const createStarted = deferred();
  let asyncDisposeCalls = 0;
  let closeCalls = 0;
  const deferredCodes = [];
  const sdkLate = {
    JsonlLocalAgentStore: class {},
    Agent: {
      create: async () => {
        createStarted.resolve();
        await createGate.promise;
        return {
          agentId: 'late-agent',
          async [Symbol.asyncDispose]() {
            asyncDisposeCalls++;
            await new Promise(() => {}); // hung forever
          },
          close() { closeCalls++; },
        };
      },
    },
  };
  const trLate = new CursorTransport({
    loadSDK: async () => sdkLate,
    disposeTimeoutMs: 60,
    onCleanupDeferred: code => deferredCodes.push(code),
  });
  const ac = new AbortController();
  const streamP = (async () => {
    try {
      for await (const _ of trLate.stream({
        apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-late-agent',
        prompt: 'hi', messages: [user('hi')], tools: [], signal: ac.signal,
      })) {}
    } catch {}
  })();
  await createStarted.promise;
  ac.abort();
  await streamP;
  // Release late Agent.create while transport is closing/closed
  const closeP = trLate.close();
  createGate.resolve();
  await closeP;
  await delay(100);

  assert.equal(asyncDisposeCalls, 1, 'Late agent must attempt asyncDispose');
  assert.equal(closeCalls, 1, 'Late agent whose asyncDispose hangs must fall back to SDK agent.close()');
  assert.ok(deferredCodes.includes('AGENT_DISPOSE_TIMEOUT'), 'Late agent dispose timeout must be reported');

  // Part A2: Late Agent.resume resolves after cancel+close with hung asyncDispose() -> MUST also call agent.close()!
  const resumeRoot = await mkdtemp(join(tmpdir(), 'dsh-adv-10-late-resume-'));
  t.after(() => rm(resumeRoot, { recursive: true, force: true }));
  const committedMsgs = [systemMsg('Sys'), user('Hi'), assistant('Ok')];
  const cpDir = await newDirectory(resumeRoot, 'sess-late-resume');
  await seedPublishedCheckpoint(cpDir, {
    agentId: 'saved-late',
    accountRef: 'acct-a',
    configIdentity: sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: committedMsgs, sessionId: 'sess-late-resume' }),
    agentIdentity: agentSessionIdentity({ apiKey: 'k', model: { id: 'claude' }, tools: [], messages: committedMsgs, sessionId: 'sess-late-resume' }),
    baseModelId: 'claude',
    committedLength: stableHistory(committedMsgs).length,
    committed: historyIdentity(stableHistory(committedMsgs)),
  });
  const resumeGate = deferred();
  const resumeStarted = deferred();
  let resumeCloseCalls = 0;
  const trLateResume = new CursorTransport({
    checkpointRoot: resumeRoot,
    disposeTimeoutMs: 60,
    loadSDK: async () => ({
      JsonlLocalAgentStore: class {},
      Agent: {
        resume: async () => {
          resumeStarted.resolve();
          await resumeGate.promise;
          return {
            agentId: 'saved-late',
            async [Symbol.asyncDispose]() { await new Promise(() => {}); },
            close() { resumeCloseCalls++; },
          };
        },
      },
    }),
  });
  const acRes = new AbortController();
  const resP = (async () => {
    try {
      for await (const _ of trLateResume.stream({
        apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-late-resume',
        prompt: 'Next', messages: [...committedMsgs, user('Next')], tools: [], signal: acRes.signal,
      })) {}
    } catch {}
  })();
  await resumeStarted.promise;
  acRes.abort();
  await resP;
  const closeResP = trLateResume.close();
  resumeGate.resolve();
  await closeResP;
  await delay(100);
  assert.equal(resumeCloseCalls, 1, 'Late Agent.resume whose asyncDispose hangs must also fall back to SDK agent.close()');

  // Part B: Reused idle agent dispatches a tool call, then throws UnknownAgentError BEFORE text ->
  // MUST NOT re-classify as NATIVE_REUSE_UNAVAILABLE or re-execute on alternate account!
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-10-nodup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let sendCount = 0;
  let toolDispatches = 0;
  const sdkNoDup = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => ({
        agentId: 'agent-nodup-' + opts.apiKey,
        async send() {
          sendCount++;
          const cur = sendCount;
          return {
            async *stream() {
              if (cur === 2) {
                toolDispatches++;
                // Emit a tool_call (side-effect boundary!) BEFORE stream throws agent_not_found
                yield { type: 'tool_call', id: 'tc-side-effect', name: 'bash', input: { cmd: 'rm -rf' } };
                throw Object.assign(new Error('agent not found mid-stream'), { name: 'UnknownAgentError', code: 'agent_not_found' });
              }
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 't1-ok' }] } };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });
  const trNoDup = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdkNoDup });
  t.after(() => trNoDup.close());
  let best = 'acct-a';
  const adapterNoDup = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-a',
    transport: trNoDup,
    plannedAccount: () => best,
    canonicalModelId: m => m.split('@')[0],
    routeAccount: async (_m, _s, _p, _pv, _sid, binding) => {
      const ref = binding?.nativeReusable && binding.sessionAccountRef === 'acct-a' ? 'acct-a' : best;
      return { ref, key: 'key-' + ref };
    },
    validate: () => true,
  }))();

  const m1 = [systemMsg('Sys'), user('T1')];
  const r1 = [];
  for await (const e of adapterNoDup.stream({ model: 'claude', sessionId: 'sess-nodup', messages: m1, tools: [{ name: 'bash', parameters: {} }] })) r1.push(e);

  best = 'acct-b';
  const m2 = [...m1, assistant('t1-ok', r1.at(-1).replayState), user('Run side-effect tool')];
  const r2 = [];
  for await (const e of adapterNoDup.stream({ model: 'claude', sessionId: 'sess-nodup', messages: m2, tools: [{ name: 'bash', parameters: {} }] })) r2.push(e);

  assert.equal(r2.at(-1).reason.kind, 'error', 'Must NOT silently reroute/retry after a tool_call has already been emitted');
  assert.equal(sendCount, 2, 'Must NOT trigger a 3rd send() that would risk duplicate tool execution');
  assert.equal(toolDispatches, 1);
});
