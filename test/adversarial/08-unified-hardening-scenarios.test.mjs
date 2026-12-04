import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { LlmAdapter, LlmError, offloadedImageText } from '@deepseek-ai/dsh-llm';
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate';
import { configuredSelection, defineAdapter } from '../../src/adapter.js';
import { newDirectory, publish } from '../../src/checkpoints.js';
import { buildCompactionPrompt, compactionMaxPromptChars, estimateCompactionTokens } from '../../src/compaction-prompt.js';
import { installCursorContextMeter } from '../../src/context.js';
import { agentSessionIdentity, historyIdentity, sessionConfigIdentity, stableHistory } from '../../src/native.js';
import { createPool } from '../../src/pool.js';
import { CursorTransport } from '../../src/transport.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text, replayState) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...(replayState ? { source: { replayState } } : {}),
});
const systemMsg = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });

function raceTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`TIMED_OUT (${ms}ms): ${label}`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

test('Adv-08.1: native reuse failure re-checks logical context budget before semantic rebuild (both cross-account 200k->8k and same-account fallback)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-budget-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bigCatalog = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '200k' }] }], variants: [] }];
  const smallCatalog = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '8k' }] }], variants: [] }];

  const largeHistory = [systemMsg('Sys'), user('A'.repeat(140000)), assistant('Ack')];
  const makeCheckpoint = async (sid, acct, apiKey) => {
    const dir = await newDirectory(root, sid);
    await publish(dir, {
      agentId: 'corrupt-' + sid,
      accountRef: acct,
      configIdentity: sessionConfigIdentity({ model: { id: 'm' }, tools: [], messages: largeHistory, sessionId: sid }),
      agentIdentity: agentSessionIdentity({ apiKey, model: { id: 'm' }, tools: [], messages: largeHistory, sessionId: sid }),
      baseModelId: 'm',
      committedLength: stableHistory(largeHistory).length,
      committed: historyIdentity(stableHistory(largeHistory)),
    });
  };

  let createCalls = 0;
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async ({ apiKey }) => apiKey === 'key-big' ? bigCatalog : smallCatalog } },
    Agent: {
      resume: async () => { throw new Error('corrupt store'); },
      create: async () => {
        createCalls++;
        throw new Error('Agent.create must NOT be called when semantic rebuild overflows target window!');
      },
    },
  };

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());

  // Sub-case A: Cross-account reroute (200k acct-big -> 8k acct-small) with 140k-char history
  await makeCheckpoint('sess-cross-ovf', 'acct-big', 'key-big');
  const adapterCross = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-small',
    transport: tr,
    plannedAccount: () => 'acct-small',
    canonicalModelId: m => m.split('@')[0],
    routeAccount: async (_m, _s, _p, _pv, _sid, binding) => {
      const ref = binding?.nativeReusable && binding.sessionAccountRef === 'acct-big' ? 'acct-big' : 'acct-small';
      return { ref, key: ref === 'acct-big' ? 'key-big' : 'key-small', models: ref === 'acct-big' ? bigCatalog : smallCatalog };
    },
    validate: () => true,
  }))();

  const evA = [];
  for await (const e of adapterCross.stream({
    model: 'm',
    sessionId: 'sess-cross-ovf',
    messages: [...largeHistory.slice(0, -1), assistant('Ack', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-big' } }), user('Next')],
    tools: [],
  })) evA.push(e);

  assert.equal(createCalls, 0, 'Oversized semantic rebuild on 8k destination account must fail fast before Agent.create');
  assert.equal(evA.at(-1).reason.kind, 'error');
  assert.equal(evA.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');

  // Sub-case B: Same-account fallback (bound === defaultBest on 8k account, requireNativeReuse=false)
  await makeCheckpoint('sess-same-ovf', 'acct-small', 'key-small');
  const adapterSame = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-small',
    transport: tr,
    plannedAccount: () => 'acct-small',
    canonicalModelId: m => m.split('@')[0],
    routeAccount: async () => ({ ref: 'acct-small', key: 'key-small', models: smallCatalog }),
    validate: () => true,
  }))();

  const evB = [];
  for await (const e of adapterSame.stream({
    model: 'm',
    sessionId: 'sess-same-ovf',
    messages: [...largeHistory.slice(0, -1), assistant('Ack', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-small' } }), user('Next')],
    tools: [],
  })) evB.push(e);

  assert.equal(createCalls, 0, 'Same-account reuse fallback must ALSO block oversized semantic rebuild before Agent.create');
  assert.equal(evB.at(-1).reason.kind, 'error');
  assert.equal(evB.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
});

test('Adv-08.2: per-account full model capability validation refuses incompatible binding and clamps explicit @context window metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-cap-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const catA = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '8k' }] }], variants: [] }];
  const catB = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '8k' }, { value: '200k' }] }], variants: [] }];

  // 1) Explicit @context=8k with profile.contextWindow=150000 MUST report 8000, not 150000!
  const sel8k = configuredSelection('m@context=8k', catB, { contextWindow: 150000 });
  assert.equal(sel8k.capacity, 8000);

  // 2) Account A only offers 8k; Account B offers 200k. Even when session has reusable checkpoint on A,
  //    requesting m@context=200k must reject binding to A and route directly to B!
  const rows = [
    { id: 'acct-a', label: 'A', active: true, account: { status: 'ready', fetchedAt: Date.now(), data: { meters: [{ key: 'api', unit: 'percent', used: 10, limit: 100, remaining: 90, percent: 10 }] } } },
    { id: 'acct-b', label: 'B', active: false, account: { status: 'ready', fetchedAt: Date.now(), data: { meters: [{ key: 'api', unit: 'percent', used: 50, limit: 100, remaining: 50, percent: 50 }] } } },
  ];
  const pool = createPool({
    accounts: { list: () => rows.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rows }) },
    resolve: async ref => 'key-' + ref,
    catalog: async key => key === 'key-acct-a' ? catA : catB,
  });
  t.after(() => pool.close());
  await pool.refresh();

  const committed = [systemMsg('Sys'), user('Hi'), assistant('Ok')];
  const cpDir = await newDirectory(root, 'sess-cap');
  await publish(cpDir, {
    agentId: 'agent-a',
    accountRef: 'acct-a',
    configIdentity: sessionConfigIdentity({ model: { id: 'm' }, tools: [], messages: committed, sessionId: 'sess-cap' }),
    agentIdentity: agentSessionIdentity({ apiKey: 'key-acct-a', model: { id: 'm' }, tools: [], messages: committed, sessionId: 'sess-cap' }),
    baseModelId: 'm',
    committedLength: stableHistory(committed).length,
    committed: historyIdentity(stableHistory(committed)),
  });

  const usedKeys = [];
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async ({ apiKey }) => apiKey === 'key-acct-a' ? catA : catB } },
    Agent: {
      create: async opts => {
        usedKeys.push(opts.apiKey);
        return {
          agentId: 'created-' + opts.apiKey,
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 20, outputTokens: 5 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  };

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({ contextWindow: 150000 }),
    credential: async () => 'key-acct-a',
    transport: tr,
    routeAccount: pool.route,
    plannedAccount: pool.plannedRef,
    canonicalModelId: pool.canonicalId,
    validate: () => true,
  }))();

  const resolved200k = await adapter.resolveModel('cursor', 'm@context=200k');
  assert.equal(resolved200k.context.contextWindow, 150000);
  const resolved8k = await adapter.resolveModel('cursor', 'm@context=8k');
  assert.equal(resolved8k.context.contextWindow, 8000);

  const ev = [];
  for await (const e of adapter.stream({
    model: 'm@context=200k',
    sessionId: 'sess-cap',
    messages: [systemMsg('Sys'), user('Hi'), assistant('Ok', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-a' } }), user('Need 200k')],
    tools: [],
  })) ev.push(e);

  assert.equal(ev.at(-1).reason.kind, 'stop');
  assert.equal(ev.at(-1).replayState.response.accountRef, 'acct-b');
  assert.deepEqual(usedKeys, ['key-acct-b']);
});

test('Adv-08.3: hard-exhausted accounts reject normal new requests while keeping pinned continuations, unknown quota, and expired-period cache safe', async t => {
  const models = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  let nowMs = Date.parse('2026-12-02T08:05:00Z');
  let rows = [
    {
      id: 'acct-a', label: 'A', active: true,
      account: {
        status: 'ready', fetchedAt: nowMs,
        data: {
          periodStart: '2026-11-23T00:00:00Z', periodEnd: '2026-12-23T00:00:00Z',
          meters: [
            { key: 'api', unit: 'percent', used: 100, limit: 100, remaining: 0, percent: 100 },
            { key: 'onDemand', unit: 'usd', used: 600, limit: 600, remaining: 0, percent: 100 },
          ],
        },
      },
    },
    {
      id: 'acct-b', label: 'B', active: false,
      account: {
        status: 'ready', fetchedAt: nowMs,
        data: {
          periodStart: '2026-11-23T00:00:00Z', periodEnd: '2026-12-23T00:00:00Z',
          meters: [{ key: 'api', unit: 'percent', used: 100, limit: 100, remaining: 0, percent: 100 }], // no onDemand -> hard exhausted
        },
      },
    },
  ];
  const pool = createPool({
    accounts: { list: () => rows.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rows }) },
    resolve: async ref => 'key-' + ref,
    catalog: async () => models,
    now: () => new Date(nowMs),
  });
  t.after(() => pool.close());
  await pool.refresh();

  // 1) Normal new request MUST be rejected when all accounts are provably hard-exhausted
  await assert.rejects(() => pool.route('claude'), { code: 'CURSOR_RATE_LIMITED' });
  // 2) Pinned tool continuation MUST still succeed so in-flight tool results are delivered safely!
  const pinned = await pool.route('claude', undefined, 'acct-a');
  assert.equal(pinned.ref, 'acct-a');
  // 3) Preview (resolveModel) MUST still succeed!
  const preview = await pool.route('claude', undefined, undefined, true);
  assert.ok(preview.ref);

  // 4) Adding an account with UNKNOWN quota (pending/no data) -> allowed to route rather than treated as exhausted
  rows = [
    ...rows,
    { id: 'acct-unknown', label: 'U', active: false, account: { status: 'pending', fetchedAt: null, data: null } },
  ];
  await pool.refresh();
  const chosenUnknown = await pool.route('claude');
  assert.equal(chosenUnknown.ref, 'acct-unknown');

  // 5) Billing period rolls over + poll errors (cache expired by periodEnd <= now) -> must NOT stay permanently locked out!
  rows = [
    { id: 'acct-a', label: 'A', active: true, account: { status: 'error', fetchedAt: nowMs, data: null } },
  ];
  nowMs = Date.parse('2026-12-24T00:00:00Z'); // past periodEnd 2026-12-23
  await pool.refresh();
  const afterRollover = await pool.route('claude');
  assert.equal(afterRollover.ref, 'acct-a');
});

test('Adv-08.4: post-SDK-summary native reuse preserves calibration boundary parity AND legacy logs calibrate identically across restart + compaction', async t => {
  // Part A: SDK auto-summarized in Turn 1 -> Turn 2 is native_reuse on same agent (sdkSummaries=0 in Turn 2!)
  // Turn 2 must carry sdkSummarized=true and MUST NOT write mismatched dshEstimatedTokens!
  let sendNum = 0;
  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async () => ({
        agentId: 'agent-sdk-sum',
        async send(_p, sendOpts) {
          sendNum++;
          return {
            async *stream() {
              if (sendNum === 1) {
                yield { type: 'summary', status: 'running' };
                yield { type: 'summary', status: 'completed' };
                await sendOpts.onDelta?.({ update: { type: 'model-call-completed', modelCallId: 'mc-1', usage: { inputTokens: 30000, outputTokens: 200 } } });
              } else {
                await sendOpts.onDelta?.({ update: { type: 'model-call-completed', modelCallId: 'mc-2', usage: { inputTokens: 32000, outputTokens: 200 } } });
              }
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'reply-' + sendNum }] } };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });
  const tr = new CursorTransport({ loadSDK: async () => sdk });
  t.after(() => tr.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    transport: tr,
    validate: () => true,
  }))();

  const m1 = [user('X'.repeat(400000))]; // 100K DSH est tokens
  const s1 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-sum-parity', messages: m1, tools: [] })) s1.push(e);
  const fin1 = s1.at(-1);
  assert.equal(fin1.replayState.response.sdkContext.sdkSummarized, true);
  assert.equal(fin1.replayState.response.sdkContext.dshEstimatedTokens, undefined);

  const m2 = [...m1, assistant('reply-1', fin1.replayState), user('Follow-up')];
  const s2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-sum-parity', messages: m2, tools: [] })) s2.push(e);
  const fin2 = s2.at(-1);
  assert.equal(fin2.replayState.response.lifecycle.recoveryMode, 'native_reuse');
  assert.equal(fin2.replayState.response.sdkContext.sdkSummarized, true);
  assert.equal(fin2.replayState.response.sdkContext.dshEstimatedTokens, undefined, 'Post-SDK-summary native_reuse must NOT pair 32K physical prompt with 100K DSH history');

  // Part B: Legacy log (no dshEstimatedTokens) produces IDENTICAL post-compaction estimate hot vs after restart!
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const bigUserMsg = user('中'.repeat(40000)); // estimateMessage ~10,008 tokens
  const estU = estimateMessage(bigUserMsg);
  const events = [
    { seq: 0, type: 'request/header', data: { header } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: bigUserMsg } },
    {
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: assistant('ok'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', sdkContext: { promptTokens: estU * 3, outputTokens: 100 } } } } }],
      },
    },
  ];
  const session = { id: 'sess-legacy-det', requestHeader: () => header, get seq() { return events.length; }, eventAt: i => events[i] };

  let raw = { baseline: { kind: 'estimated', tokens: estU + 10 }, totalTokens: estU + 10, surfaceTokens: estU + 10, surfaceDeltaTokens: 0, nodes: [{ seq: 1, tokens: estU, heuristicTokens: estU }, { seq: 2, tokens: 10, heuristicTokens: 10 }] };
  const meterHot = { measure: () => raw };
  const dHot = installCursorContextMeter(meterHot, () => 0, { canReuseNative: () => false });
  meterHot.measure(session); // learns 3.0x before compaction

  events.push(
    { seq: 3, type: 'compaction/summary', data: { shadowedTokenCount: estU + 10 } },
    { seq: 4, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 2 }, data: { message: user('summary') } },
  );
  raw = { baseline: { kind: 'estimated', tokens: 8000 }, totalTokens: 8000, surfaceTokens: 8000, surfaceDeltaTokens: 0, nodes: [{ seq: 4, tokens: 8000, heuristicTokens: 8000 }] };
  const hotPostCompact = meterHot.measure(session);
  dHot();

  const meterRestarted = { measure: () => raw };
  const dRes = installCursorContextMeter(meterRestarted, () => 0, { canReuseNative: () => false });
  const restartPostCompact = meterRestarted.measure(session);
  dRes();

  assert.equal(hotPostCompact.totalTokens, 24000);
  assert.equal(restartPostCompact.totalTokens, hotPostCompact.totalTokens, 'Legacy log calibration must NOT drift across restart + compaction');
});

test('Adv-08.5: 8K compaction density safety, image binary stripping with task metadata preservation, and bounded overflow retry', async t => {
  // 1) 8K window with 1024 output reserve + CJK history
  const msgs8k = [
    user('GOAL: fix auth regression'),
    ...Array.from({ length: 15 }, (_, i) => [
      assistant('分析' + i + '：' + '中'.repeat(1500)),
      user('指令' + i + '：' + '文'.repeat(1000)),
    ]).flat(),
    user('Summarize cleanly.'),
  ];
  const built8k = buildCompactionPrompt({ messages: msgs8k, maxTokens: 1024, contextWindow: 8000 });
  assert.ok(built8k.text.length <= compactionMaxPromptChars(8000, 1024) + 200, `8K prompt too long: ${built8k.text.length}`);
  assert.ok(estimateCompactionTokens(built8k.text) <= 6500, `8K density-aware token estimate overflowed: ${estimateCompactionTokens(built8k.text)}`);
  assert.match(built8k.text, /GOAL: fix auth regression/);

  // 2) Adapter strips image binaries during compaction while preserving task metadata AND retries once with 50% cap on CURSOR_CONTEXT_TOO_LONG!
  const seenPrompts = [];
  const seenImages = [];
  let calls = 0;
  let attachmentReads = 0;
  const Adapter = defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    attachments: () => ({
      readImage: async () => { attachmentReads++; return { data: Buffer.from('PNG') }; },
    }),
    offloadedImageText,
    transport: {
      catalog: async () => [{ id: 'small', parameters: [{ id: 'context', values: [{ value: '16k' }] }], variants: [] }],
      async *stream(req) {
        calls++;
        const p = typeof req.prompt === 'function' ? req.prompt() : req.prompt;
        const text = typeof p === 'string' ? p : p.text;
        seenPrompts.push(text);
        seenImages.push(req.images);
        if (calls === 1) {
          throw Object.assign(new Error('CONVERSATION_TOO_LONG'), { displayInfo: { inferenceRequestErrorType: 'CONVERSATION_TOO_LONG' } });
        }
        yield { type: 'text', text: 'compact summary ok' };
      },
    },
  });

  const imgAttachment = { attachmentId: 'shot-42', mediaType: 'image/png', width: 1280, height: 720 };
  const evs = [];
  for await (const e of new Adapter().stream({
    model: 'small',
    purpose: 'compaction',
    maxTokens: 2048,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Inspect screenshot of failing checkout' }, { type: 'image', attachment: imgAttachment }] },
      assistant('Details: ' + 'D'.repeat(25000)),
      user('Summarize key state'),
    ],
    tools: [],
  })) evs.push(e);

  assert.equal(evs.at(-1).reason.kind, 'stop');
  assert.equal(calls, 2, 'Compaction should retry once with halved budget on CURSOR_CONTEXT_TOO_LONG');
  assert.equal(attachmentReads, 0, 'Compaction must NOT read/upload raw image binaries');
  assert.deepEqual(seenImages[0], []);
  assert.match(seenPrompts[0], /shot-42/, 'Compaction prompt must preserve key image metadata placeholder');
  assert.ok(seenPrompts[1].length < seenPrompts[0].length, `Retry prompt (${seenPrompts[1].length}) must be strictly smaller than attempt 1 (${seenPrompts[0].length})`);
});

test('Adv-08.6: cross-channel shared Session Epoch prevents stale proxy writeback + SDK agent.close() fallback releases lease when asyncDispose hangs', async t => {
  // Part A: Cross-channel shared Session Epoch (proxy vs direct)
  const sharedEpochs = new Map();
  const paths = new Map();
  let releaseOldProxy;
  let proxyStarted = Promise.withResolvers();
  let proxyStreamReturned = 0;
  let proxyAgentClosed = 0;

  const slowProxySdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async () => ({
        agentId: 'proxy-old',
        async send() {
          return {
            stream() {
              return {
                async next() {
                  await new Promise(r => { releaseOldProxy = r; proxyStarted.resolve(); });
                  return { done: true, value: undefined };
                },
                async return() {
                  proxyStreamReturned++;
                  return { done: true, value: undefined };
                },
              };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        async [Symbol.asyncDispose]() { await new Promise(() => {}); }, // permanently hung asyncDispose!
        close() { proxyAgentClosed++; },
      }),
    },
  };
  const fastDirectSdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async () => ({
        agentId: 'direct-new',
        async send() {
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'direct-ok' }] } }; },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 10, outputTokens: 5 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });

  const proxyTr = new CursorTransport({
    sessionEpochs: sharedEpochs,
    networkScope: fn => fn(),
    onPath: (sid, label) => paths.set(sid, label),
    loadSDK: async () => slowProxySdk,
    timeoutMs: 60000,
  });
  const directTr = new CursorTransport({
    sessionEpochs: sharedEpochs,
    onPath: (sid, label) => paths.set(sid, label),
    loadSDK: async () => fastDirectSdk,
    timeoutMs: 60000,
  });
  t.after(async () => {
    releaseOldProxy?.();
    await raceTimeout(Promise.all([proxyTr.close(), directTr.close()]), 7000, 'transport.close() must remain bounded even with hung asyncDispose');
  });

  // Start Turn 1 on proxy (in-flight, never finishes on its own)
  const pOld = (async () => {
    try {
      for await (const _ of proxyTr.stream({
        apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-xepoch',
        prompt: 'old', messages: [user('old')], tools: [],
      })) {}
    } catch {}
  })();
  await raceTimeout(proxyStarted.promise, 5000, 'Proxy stream did not start');

  // Turn 2 starts on direct -> advances shared epoch -> aborts old proxy run -> writes direct idle!
  const directEpoch = directTr.advanceSessionEpoch('sess-xepoch');
  await proxyTr.abortSessionContinuations('sess-xepoch', { timeoutMs: 80, beforeEpoch: directEpoch });
  for await (const _ of directTr.stream({
    apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-xepoch',
    sessionEpoch: directEpoch, prompt: 'new', messages: [user('new')], tools: [],
  })) {}

  // Let old proxy unwind
  releaseOldProxy?.();
  await pOld;

  assert.equal(proxyStreamReturned >= 1, true, 'Aborted stale stream must call stream.return()');
  assert.equal(proxyTr.idle.has('sess-xepoch'), false, 'Stale proxy run must NOT write idle after direct superseded its epoch');
  assert.equal(directTr.idle.has('sess-xepoch'), true, 'Newer direct run owns idle state');
  assert.equal(paths.get('sess-xepoch'), '本轮新建会话', 'Stale proxy run must NOT overwrite newer direct path');

  // Part B: Hung asyncDispose triggers SDK agent.close() fallback and transport.close() completes cleanly!
  proxyStarted = Promise.withResolvers();
  const hungDisposeTr = new CursorTransport({ loadSDK: async () => slowProxySdk, timeoutMs: 60000 });
  const hungTask = (async () => {
    try {
      for await (const _ of hungDisposeTr.stream({
        apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-hung-dispose',
        prompt: 'go', messages: [user('go')], tools: [],
      })) {}
    } catch {}
  })();
  await raceTimeout(proxyStarted.promise, 5000, 'Hung-dispose stream did not start');
  proxyAgentClosed = 0;
  await raceTimeout(hungDisposeTr.close(), 7000, 'transport.close() deadlocked on hung asyncDispose');
  releaseOldProxy?.();
  await hungTask;
  assert.ok(proxyAgentClosed >= 1, 'Hung asyncDispose() must fall back to SDK agent.close() to release executor lease');
});
