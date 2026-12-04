import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmAdapter, LlmError, offloadedImageText } from '@deepseek-ai/dsh-llm';
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate';
import { defineAdapter } from '../../src/adapter.js';
import { newDirectory, publish } from '../../src/checkpoints.js';
import { extractSurfaceMessages, installCursorContextMeter } from '../../src/context.js';
import { agentSessionIdentity, historyIdentity, sessionConfigIdentity, stableHistory } from '../../src/native.js';
import { createPool } from '../../src/pool.js';
import { CursorTransport } from '../../src/transport.js';
import { makeVerifiedCheckpointMeta, seedPublishedCheckpoint, wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';
import { normalizeAccount } from '../../src/usage/account.js';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text, replayState) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...(replayState ? { source: { replayState } } : {}),
});
const systemMsg = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    p50: Number(s[Math.floor(s.length * 0.5)].toFixed(2)),
    p95: Number(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(2)),
    max: Number(s.at(-1).toFixed(2)),
  };
}

test('Adv-09.1: realistic tokenMeter.measure() + canReuseNative latency when non-surface events increment session.seq', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-final-perf-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => ({}) });
  t.after(() => transport.close());

  const msgCount = 2500;
  const payloadBytesPerMsg = 6000;
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [{ name: 'read_file', parameters: { type: 'object' } }] };
  const chunkText = 'X'.repeat(payloadBytesPerMsg);
  const events = [{ seq: 0, type: 'request/header', data: { header } }];
  const nodes = [];
  const messages = [];
  for (let i = 1; i <= msgCount; i++) {
    const isUser = i % 2 === 1;
    const msg = isUser
      ? { role: 'user', content: [{ type: 'text', text: `U${i}:${chunkText}` }] }
      : { role: 'assistant', content: [{ type: 'text', text: `A${i}:${chunkText}` }] };
    messages.push(msg);
    nodes.push({ seq: i, tokens: Math.ceil(payloadBytesPerMsg / 4), heuristicTokens: Math.ceil(payloadBytesPerMsg / 4) });
    events.push({
      seq: i,
      type: isUser ? 'user/message' : 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: msg,
        ...(!isUser && i === msgCount ? {
          stream: [{
            chunk: {
              type: 'finish',
              replayState: {
                response: {
                  protocol: 'cursor-native-v1',
                  accountRef: 'acct-a',
                  sdkContext: { promptTokens: 200000, outputTokens: 500, uncachedInputTokens: 1000, cacheReadTokens: 199000, cacheWriteTokens: 0 },
                },
              },
            },
          }],
        } : {}),
      },
    });
  }

  const sessionId = 'sess-final-perf';
  const session = {
    id: sessionId,
    requestHeader: () => header,
    get seq() { return events.length; },
    eventAt: i => events[i],
  };

  const cfgId = sessionConfigIdentity({ model: { id: 'claude' }, tools: header.tools, messages, sessionId });
  for (let k = 0; k < 9; k++) {
    const d = await newDirectory(root, sessionId);
    await publish(d, makeVerifiedCheckpointMeta({
      agentId: 'old-' + k,
      accountRef: 'acct-a',
      baseModelId: 'claude',
      configIdentity: 'mismatch-' + k,
      committedLength: 10,
      committed: 'bad',
    }));
  }
  const goodDir = await newDirectory(root, sessionId);
  await publish(goodDir, makeVerifiedCheckpointMeta({
    agentId: 'good-agent',
    accountRef: 'acct-a',
    baseModelId: 'claude',
    configIdentity: cfgId,
    committedLength: stableHistory(messages).length,
    committed: historyIdentity(stableHistory(messages)),
  }));

  const baseMeter = {
    measure: () => ({
      baseline: { kind: 'estimated', tokens: msgCount * 1500 },
      totalTokens: msgCount * 1500,
      surfaceTokens: msgCount * 1500,
      surfaceDeltaTokens: 0,
      nodes,
    }),
  };

  const dispose = installCursorContextMeter(baseMeter, () => 200, {
    canReuseNative: ({ session: s, sessionId: sid, accountRef, model, header: hdr, nodes: n }) => {
      const probeMessages = extractSurfaceMessages(s, n, offloadedImageText);
      if (!probeMessages) return false;
      const configIdentity = sessionConfigIdentity({ model: { id: model.split('@')[0] }, tools: hdr?.tools ?? [], messages: probeMessages, sessionId: sid });
      return Boolean(transport.hasReusableNativeState(sid, {
        accountRef,
        baseModelId: model.split('@')[0],
        configIdentity,
        messages: probeMessages,
        allowExactLength: true,
        requireAccountMatch: Boolean(accountRef),
        excludeContinuation: true,
      }));
    },
  });
  t.after(dispose);

  const nonSurfaceTypes = ['turn/start', 'step/start', 'request/context', 'step/end', 'turn/end'];
  const heapBefore = process.memoryUsage().heapUsed;
  const times = [];
  for (let i = 0; i < 10; i++) {
    // Append a realistic non-surface event before each measure() call (session.seq advances, nodes unchanged)
    events.push({ seq: events.length, type: nonSurfaceTypes[i % nonSurfaceTypes.length], data: {} });
    const t0 = performance.now();
    const res = baseMeter.measure(session);
    times.push(performance.now() - t0);
    assert.equal(res.baseline.kind, 'usage');
  }
  const heapAfter = process.memoryUsage().heapUsed;
  const s = stats(times);
  const heapDeltaMB = Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2));
  console.log('[Perf Adv-09.1] non-surface seq-advancing measure()+canReuseNative (2500 msgs, ~14.3MB):', JSON.stringify({ ...s, heapDeltaMB }));

  assert.ok(s.p50 < 50, `Expected p50 < 50ms when only non-surface events arrive, got p50=${s.p50}ms p95=${s.p95}ms max=${s.max}ms`);
});

test('Adv-09.2: end-to-end immutable user/message + image/offload event + stream-only assistant + TokenMeter nodes without node.images', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-final-offload-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const imgAttachment = { attachmentId: 'img-99', mediaType: 'image/png', width: 640, height: 480 };
  const events = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'cursor', model: 'claude' }, tools: [] } } },
    // Original immutable user/message WITHOUT part.offloaded!
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [{ type: 'text', text: 'Analyze' }, { type: 'image', attachment: imgAttachment }] } } },
    // Stream-only assistant/message (no data.message)
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { stream: [{ chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'First pass' } } }] } },
    // Separate image/offload event targeting seq 1 image index 0
    { seq: 3, type: 'image/offload', data: { targets: [{ seq: 1, imageIndexes: [0] }] } },
    { seq: 4, type: 'user/message', surfaceOp: 'append', data: { message: user('Continue') } },
    { seq: 5, type: 'assistant/message', surfaceOp: 'append', data: { stream: [{ chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'Second pass' } } }] } },
  ];
  const session = {
    id: 'sess-offload-e2e',
    get seq() { return events.length; },
    eventAt: i => events[i],
  };
  // TokenMeter.measure() nodes have NO node.images field!
  const nodesWithoutImages = [
    { seq: 1, tokens: 30, heuristicTokens: 30 },
    { seq: 2, tokens: 10, heuristicTokens: 10 },
    { seq: 4, tokens: 10, heuristicTokens: 10 },
    { seq: 5, tokens: 10, heuristicTokens: 10 },
  ];

  const extracted = extractSurfaceMessages(session, nodesWithoutImages, offloadedImageText);
  assert.ok(Array.isArray(extracted) && extracted.length === 4);
  assert.deepEqual(extracted[0].content[1], { type: 'text', text: offloadedImageText(imgAttachment) });
  assert.deepEqual(extracted[1], { role: 'assistant', content: [{ type: 'text', text: 'First pass' }] });

  // Verify checkpoint sealed from Turn 2's offloaded history matches extractSurfaceMessages() under requireAccountMatch=true
  const cpDir = await newDirectory(root, 'sess-offload-e2e');
  await publish(cpDir, makeVerifiedCheckpointMeta({
    agentId: 'agent-offload',
    accountRef: 'acct-a',
    baseModelId: 'claude',
    configIdentity: sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: extracted, sessionId: 'sess-offload-e2e' }),
    committedLength: stableHistory(extracted).length,
    committed: historyIdentity(stableHistory(extracted)),
  }));

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => ({}) });
  t.after(() => tr.close());

  const reusable = tr.hasReusableNativeState('sess-offload-e2e', {
    accountRef: 'acct-a',
    baseModelId: 'claude',
    configIdentity: sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: extracted, sessionId: 'sess-offload-e2e' }),
    messages: extracted,
    allowExactLength: true,
    requireAccountMatch: true,
    excludeContinuation: true,
  });
  assert.equal(reusable, 'checkpoint');
});

test('Adv-09.3: live idle agent throwing AgentNotFoundError/UnknownAgentError on first frame of stream() with requireNativeReuse=true', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-final-stream-notfound-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const createdOn = [];
  let sendCount = 0;
  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => {
        createdOn.push(opts.apiKey);
        return {
          agentId: 'agent-' + createdOn.length,
          async send() {
            sendCount++;
            const currentSend = sendCount;
            return {
              async *stream() {
                if (currentSend === 2 && opts.apiKey === 'key-acct-a') {
                  // Realistic async stream error on first frame (before any visible output)
                  throw Object.assign(new Error('agent not found in backend'), { name: 'UnknownAgentError', code: 'agent_not_found' });
                }
                yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok-' + opts.apiKey }] } };
              },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 50, outputTokens: 10 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  });

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());
  let best = 'acct-a';
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: tr,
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
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-stream-nf', messages: m1, tools: [] })) r1.push(e);

  best = 'acct-b';
  const m2 = [...m1, assistant('ok-key-acct-a', r1.at(-1).replayState), user('T2')];
  const r2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-stream-nf', messages: m2, tools: [] })) r2.push(e);
  const fin2 = r2.at(-1);

  assert.equal(fin2.reason.kind, 'stop', `Expected TOCTOU reroute to acct-b when stream() throws UnknownAgentError on first frame, got ${JSON.stringify(fin2.reason)}`);
  assert.equal(fin2.replayState.response.accountRef, 'acct-b');
  await tr.close();
});

test('Adv-09.4: classifyQuota treats onDemand enabled with $0 spend limit (limit:0, percent:null) as hard_exhausted', async t => {
  const models = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  const dataZeroCap = normalizeAccount({
    membershipType: 'pro',
    individualUsage: {
      plan: { enabled: true, apiPercentUsed: 100, autoPercentUsed: 0 },
      onDemand: { enabled: true, used: 0, limit: 0 },
    },
  });
  const odMeter = dataZeroCap.meters.find(m => m.key === 'onDemand');
  assert.equal(odMeter?.limit, 0);
  assert.equal(odMeter?.percent, null);

  let rows = [
    { id: 'acct-a', label: 'A', active: true, account: { status: 'ready', fetchedAt: Date.now(), data: dataZeroCap } },
    {
      id: 'acct-b', label: 'B', active: false,
      account: {
        status: 'ready', fetchedAt: Date.now(),
        data: {
          meters: [
            { key: 'api', unit: 'percent', used: 100, limit: 100, remaining: 0, percent: 100 },
            { key: 'onDemand', unit: 'usd', used: 20, limit: 100, remaining: 80, percent: 20 },
          ],
        },
      },
    },
  ];

  const pool = createPool({
    accounts: { list: () => rows.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rows }) },
    resolve: async ref => 'key-' + ref,
    catalog: async () => models,
  });
  t.after(() => pool.close());
  await pool.refresh();

  assert.equal(
    pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }),
    'acct-b',
    'Bound account with included=100% and $0 onDemand limit must switch to acct-b!',
  );

  // When only acct-a exists, normal route() must reject as hard_exhausted
  rows = [rows[0]];
  await pool.refresh();
  await assert.rejects(
    () => pool.route('claude'),
    { code: 'CURSOR_RATE_LIMITED' },
    'Single account with included=100% and $0 onDemand cap must reject as CURSOR_RATE_LIMITED',
  );
});

test('Adv-09.5: checkSemanticRebuildBudget accounts for dense CJK inside tool-call arguments during 200k->8k fallback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-final-cjk-tc-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bigCatalog = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '200k' }] }], variants: [] }];
  const smallCatalog = [{ id: 'm', displayName: 'M', parameters: [{ id: 'context', values: [{ value: '8k' }] }], variants: [] }];

  // 18,000 Chinese chars inside tool-call arguments: ~4,500 heuristic tokens (< 7,200 limit),
  // yet ~20,700 dense CJK tokens (> 8K target model window)!
  const cjkToolArgs = JSON.stringify({ content: '中'.repeat(18000) });
  const history = [
    systemMsg('Sys'),
    user('Write file'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1', name: 'write_file', arguments: cjkToolArgs }] },
    { role: 'tool', toolCallId: 'tc-1', content: [{ type: 'text', text: 'ok' }] },
    assistant('Saved'),
  ];

  const dir = await newDirectory(root, 'sess-cjk-tc');
  await seedPublishedCheckpoint(dir, {
    agentId: 'agent-big',
    accountRef: 'acct-big',
    configIdentity: sessionConfigIdentity({ model: { id: 'm' }, tools: [{ name: 'write_file' }], messages: history, sessionId: 'sess-cjk-tc' }),
    agentIdentity: agentSessionIdentity({ apiKey: 'key-big', model: { id: 'm' }, tools: [{ name: 'write_file' }], messages: history, sessionId: 'sess-cjk-tc' }),
    baseModelId: 'm',
    committedLength: stableHistory(history).length,
    committed: historyIdentity(stableHistory(history)),
  });

  let createCalls = 0;
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async ({ apiKey }) => apiKey === 'key-big' ? bigCatalog : smallCatalog } },
    Agent: {
      resume: async () => { throw new Error('corrupt'); },
      create: async () => {
        createCalls++;
        throw new Error('Agent.create must not be called on 8k model with 20k CJK tool-call payload!');
      },
    },
  };

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());
  const adapter = new (defineAdapter({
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

  const ev = [];
  for await (const e of adapter.stream({
    model: 'm',
    sessionId: 'sess-cjk-tc',
    tools: [{ name: 'write_file', parameters: { type: 'object' } }],
    messages: [...history.slice(0, -1), assistant('Saved', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-big' } }), user('Next')],
  })) ev.push(e);

  assert.equal(createCalls, 0, 'Dense CJK tool-call arguments exceeding 8K window must fail fast before Agent.create');
  assert.equal(ev.at(-1).reason.kind, 'error');
  assert.equal(ev.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
});

test('Adv-09.6: legacy log (no dshEstimatedTokens) calibration across 2 compaction/summary events lacking shadowedTokenCount', () => {
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const msgU1 = user('中'.repeat(40000)); // ~10,008 est
  const estU1 = estimateMessage(msgU1);
  const msgU2 = user('文'.repeat(32000)); // ~8,008 est
  const estU2 = estimateMessage(msgU2);

  const sum1Msg = user('sum1');
  const estSum1 = estimateMessage(sum1Msg);
  const events = [
    { seq: 0, type: 'request/header', data: { header } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: msgU1 } },
    {
      seq: 2, type: 'assistant/message', surfaceOp: 'append',
      data: {
        message: assistant('ok1'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', sdkContext: { promptTokens: estU1 * 3, outputTokens: 50 } } } } }],
      },
    },
    // Compaction 1 WITHOUT shadowedTokenCount (realistic null/missing edge)
    { seq: 3, type: 'compaction/summary', data: {} },
    { seq: 4, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 2 }, data: { message: sum1Msg } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', data: { message: msgU2 } },
    {
      seq: 6, type: 'assistant/message', surfaceOp: 'append',
      data: {
        message: assistant('ok2'),
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', sdkContext: { promptTokens: (estSum1 + estU2) * 3, outputTokens: 50 } } } } }],
      },
    },
    { seq: 7, type: 'compaction/summary', data: {} },
    { seq: 8, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 4, endSeq: 6 }, data: { message: user('sum2') } },
  ];

  const session = { id: 'sess-legacy-2comp', requestHeader: () => header, get seq() { return events.length; }, eventAt: i => events[i] };

  // Hot incremental run
  let raw = { baseline: { kind: 'estimated', tokens: estU1 + 10 }, totalTokens: estU1 + 10, surfaceTokens: estU1 + 10, surfaceDeltaTokens: 0, nodes: [{ seq: 1, tokens: estU1, heuristicTokens: estU1 }, { seq: 2, tokens: 10, heuristicTokens: 10 }] };
  const meterHot = { measure: () => raw };
  const dHot = installCursorContextMeter(meterHot, () => 0, { canReuseNative: () => false });
  // Simulate incremental measures at seq 3, then seq 7, then seq 9
  const origSeq = Object.getOwnPropertyDescriptor(session, 'seq');
  let curLen = 3;
  Object.defineProperty(session, 'seq', { get: () => curLen, configurable: true });
  meterHot.measure(session);
  curLen = 7;
  raw = { baseline: { kind: 'estimated', tokens: estU2 + 100 }, totalTokens: estU2 + 100, surfaceTokens: estU2 + 100, surfaceDeltaTokens: 0, nodes: [{ seq: 4, tokens: estSum1, heuristicTokens: estSum1 }, { seq: 5, tokens: estU2, heuristicTokens: estU2 }, { seq: 6, tokens: 10, heuristicTokens: 10 }] };
  meterHot.measure(session);
  curLen = 9;
  raw = { baseline: { kind: 'estimated', tokens: 8000 }, totalTokens: 8000, surfaceTokens: 8000, surfaceDeltaTokens: 0, nodes: [{ seq: 8, tokens: 8000, heuristicTokens: 8000 }] };
  const hotRes = meterHot.measure(session);
  dHot();

  // Cold restart at seq 9
  Object.defineProperty(session, 'seq', origSeq);
  const meterCold = { measure: () => raw };
  const dCold = installCursorContextMeter(meterCold, () => 0, { canReuseNative: () => false });
  const coldRes = meterCold.measure(session);
  dCold();

  assert.equal(hotRes.totalTokens, 24000, `Hot calibration should learn 3.0x -> 24000 (got ${hotRes.totalTokens})`);
  assert.equal(coldRes.totalTokens, hotRes.totalTokens, `Cold restart drifted vs hot (${coldRes.totalTokens} vs ${hotRes.totalTokens})`);
});
