import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { remoteInfo } from '../../src/usage/remote.js';
import { imagePrompt } from '../../src/images.js';
import { NativeBridge } from '../../src/native.js';
import { CursorTransport } from '../../src/transport.js';
import { RuntimeSession } from '../../src/runtime.js';
import { defineAdapter } from '../../src/adapter.js';
import { createRequestDiagnostics } from '../../src/request-diagnostics.js';
import { buildCursorPrompt } from '../../src/request-context.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

test('remoteInfo with tree-shaken Zod named imports constructs and validates all 13 remote methods', () => {
  const entries = Object.entries(remoteInfo.methods);
  assert.equal(entries.length, 13);
  for (const [, method] of entries) {
    assert.ok(method.input().create());
    assert.ok(method.input({ strict: true }).create());
    assert.ok(method.result.create());
  }
  const connSchema = remoteInfo.methods['cursorIntegrationUsage/setConnectionSettings'].input({ strict: true }).create();
  assert.deepEqual(connSchema.parse({ patch: { port: '7890', agentHttpProtocol: 'http2', proxyAgentRetries: false } }), {
    patch: { port: '7890', agentHttpProtocol: 'http2', proxyAgentRetries: false },
  });
  assert.throws(() => connSchema.parse({ patch: { agentHttpProtocol: 'http3' } }));
  assert.throws(() => connSchema.parse({ patch: {}, extra: true }));
  const catSchema = remoteInfo.methods['cursorIntegrationUsage/getModelCatalog'].input({ strict: true }).create();
  assert.deepEqual(catSchema.parse({ request: { ref: 'acct-1' } }), { request: { ref: 'acct-1' } });
  assert.throws(() => catSchema.parse({ request: {} }));
});

test('imagePrompt reads and base64-encodes duplicate attachmentIds only once per request', async () => {
  let reads = 0;
  const payload = Buffer.from('duplicate-png-bytes');
  const ref = { attachmentId: 'att-dup-1', mediaType: 'image/png', width: 100, height: 80 };
  const result = await imagePrompt({
    messages: [
      { role: 'user', content: [{ type: 'image', attachment: ref }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }, { type: 'image', attachment: ref }] },
    ],
  }, {
    attachments: {
      async readImage() {
        reads++;
        return { data: payload };
      },
    },
    offloadedImageText: () => '[offloaded]',
  });
  assert.equal(reads, 1);
  assert.equal(result.images.length, 2);
  assert.equal(result.images[0].data, payload.toString('base64'));
  assert.equal(result.images[1].data, payload.toString('base64'));
  assert.equal(result.messages[0].content[0].sdkImage, 1);
  assert.equal(result.messages[1].content[1].sdkImage, 2);
});

test('NativeBridge.results single-pass index preserves duplicate toolCallId, extra result, and mismatch rejection', async () => {
  const events = [];
  const bridge = new NativeBridge([{ name: 'read', parameters: { type: 'object' } }], () => true, e => events.push(e));
  const p1 = bridge.customTools.read.execute({ path: 'a.txt' });
  const p2 = bridge.customTools.read.execute({ path: 'b.txt' });
  const [c1, c2] = events;
  const makeCall = c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments });
  const makeRes = (c, text) => ({ role: 'tool', toolCallId: c.id, content: [{ type: 'text', text }] });

  // Duplicate tool-call ID across assistant messages must be rejected (must not overwrite in Map).
  assert.throws(() => bridge.results([
    { role: 'assistant', content: [makeCall(c1)] },
    { role: 'assistant', content: [makeCall(c1), makeCall(c2)] },
    makeRes(c1, 'A'),
    makeRes(c2, 'B'),
  ], [c1.id, c2.id]), { code: 'TOOL_RESULT_MISMATCH' });

  // Duplicate tool result must be rejected.
  assert.throws(() => bridge.results([
    { role: 'assistant', content: [makeCall(c1), makeCall(c2)] },
    makeRes(c1, 'A1'),
    makeRes(c1, 'A2'),
    makeRes(c2, 'B'),
  ], [c1.id, c2.id]), { code: 'TOOL_RESULT_MISMATCH' });

  // Unexpected extra tool result must be rejected.
  assert.throws(() => bridge.results([
    { role: 'assistant', content: [makeCall(c1), makeCall(c2)] },
    makeRes(c1, 'A'),
    makeRes(c2, 'B'),
    { role: 'tool', toolCallId: 'stray-id', content: [{ type: 'text', text: 'X' }] },
  ], [c1.id, c2.id]), { code: 'TOOL_RESULT_MISMATCH' });

  // Prevalidated batch reuse via resume(messages, ids, batch) resolves cleanly.
  const validHistory = [
    { role: 'assistant', content: [makeCall(c1), makeCall(c2)] },
    makeRes(c1, 'A'),
    makeRes(c2, 'B'),
  ];
  const batch = bridge.results(validHistory, [c1.id, c2.id]);
  bridge.resume(validHistory, [c1.id, c2.id], batch);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.content[0].text, 'A');
  assert.equal(r2.content[0].text, 'B');
  bridge.close();
});

test('RuntimeSession watchdog reuses Timeout via refresh and respects pause during pending tools and reconnect', async () => {
  const transport = {
    timeoutMs: 60000,
    now: Date.now,
    onPath() {},
    retire() {},
    isCurrentEpoch: () => true,
    check() {},
    trackRetirement: p => p,
  };
  const session = new RuntimeSession(transport, {
    apiKey: 'fake',
    model: { id: 'test' },
    messages: [msg('user', 'hi')],
    tools: [{ name: 't', parameters: { type: 'object' } }],
    validate: () => true,
  });
  try {
    session.activity();
    const firstTimer = session.watchdog;
    assert.ok(firstTimer);
    let refreshes = 0;
    const origRefresh = firstTimer.refresh.bind(firstTimer);
    firstTimer.refresh = () => { refreshes++; return origRefresh(); };
    session.activity();
    session.activity();
    assert.equal(session.watchdog, firstTimer);
    assert.equal(refreshes, 2);

    // Reconnecting must pause (clear) watchdog, and connected must re-arm.
    session.onConnectionStateChange({ state: 'reconnecting', attempt: 1 });
    assert.equal(session.watchdog, undefined);
    session.onConnectionStateChange({ state: 'connected' });
    assert.ok(session.watchdog);
    assert.notEqual(session.watchdog, firstTimer);

    // Pending host tool execution must pause watchdog.
    const pending = session.bridge.customTools.t.execute({});
    void pending.catch(() => {});
    session.activity();
    assert.equal(session.watchdog, undefined);
  } finally {
    clearTimeout(session.watchdog);
    session.watchdog = undefined;
    session.bridge.close();
  }
});

test('lazy request token estimate preserves dshEstimatedTokens calibration and degraded continuation rebuild budget preflight', async () => {
  const catalog = [{ id: 'test', parameters: [{ id: 'context', values: [{ value: '32k' }] }], variants: [] }];
  let toolTrigger;
  const sdk = wrapMockSdk({
    Agent: {
      create: async opts => ({
        agentId: 'agent-lazy-est',
        send: async (_prompt, sendOpts) => ({
          supports: () => false,
          status: 'running',
          async *stream() {
            if (toolTrigger) {
              const fn = toolTrigger;
              toolTrigger = undefined;
              await fn(opts.local.customTools);
            }
            sendOpts.onDelta?.({ update: { type: 'model-call-completed', modelCallId: 'mc-1', usage: { inputTokens: 6000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } } });
            yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
          },
          wait: async () => ({ status: 'finished', result: 'ok' }),
        }),
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });
  const transport = new CursorTransport({ loadSDK: async () => sdk, timeoutMs: 5000 });
  const Adapter = defineAdapter({
    LlmAdapter: class {},
    credential: async () => 'fake-key',
    profile: () => ({}),
    transport: Object.assign(transport, { catalog: async () => catalog }),
    validate: () => true,
  });
  try {
    // 1. Non-continuation single-call turn still backfills dshEstimatedTokens via lazy getter.
    const events = [];
    for await (const e of new Adapter().stream({
      model: 'test',
      sessionId: 'sess-lazy-est',
      messages: [msg('user', 'word '.repeat(2000))],
    })) events.push(e);
    const finish = events.find(e => e.type === 'finish');
    const resp = finish.replayState.response;
    assert.equal(finish.reason.kind, 'stop');
    assert.ok(Number.isSafeInteger(resp.sdkContext?.dshEstimatedTokens) && resp.sdkContext.dshEstimatedTokens > 0);

    // 2. Degraded continuation rebuild still enforces checkSemanticRebuildBudget via lazy getter.
    toolTrigger = async customTools => { await customTools.read.execute({ path: 'x' }); };
    const step1 = [];
    const m1 = [msg('user', 'run tool')];
    for await (const e of new Adapter().stream({
      model: 'test',
      sessionId: 'sess-lazy-cont',
      messages: m1,
      tools: [{ name: 'read', parameters: { type: 'object' } }],
    })) step1.push(e);
    const callBlock = step1.find(e => e.type === 'block-end' && e.block.type === 'tool-call').block;
    const step1Resp = step1.find(e => e.type === 'finish').replayState.response;
    assert.ok(step1Resp.continuation);
    // Force config change mid-tool with huge tool output that exceeds 32k context window.
    const step2 = [];
    for await (const e of new Adapter().stream({
      model: 'test',
      sessionId: 'sess-lazy-cont',
      system: 'changed system prompt triggers semantic rebuild',
      tools: [{ name: 'read', parameters: { type: 'object' } }],
      messages: [
        ...m1,
        { role: 'assistant', content: [callBlock], source: { replayState: { response: step1Resp } } },
        { role: 'tool', toolCallId: callBlock.id, content: [{ type: 'text', text: 'X'.repeat(200000) }] },
      ],
    })) step2.push(e);
    const step2Finish = step2.find(e => e.type === 'finish');
    assert.equal(step2Finish.reason.kind, 'error');
    assert.equal(step2Finish.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  } finally {
    await transport.close();
  }
});

test('records checkpointVerifyMs timing on reuse/resume and checkpoint_seal event in request-diagnostics without secrets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-batch1-timing-'));
  const diagDir = await mkdtemp(join(tmpdir(), 'dsh-batch1-diag-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(diagDir, { recursive: true, force: true });
  });
  const diagnostics = createRequestDiagnostics({ directory: diagDir });
  let turnNo = 0;
  const sdk = wrapMockSdk({
    Agent: {
      create: async () => ({
        agentId: 'agent-timing-1',
        send: async () => {
          const n = ++turnNo;
          return {
            supports: () => false,
            status: 'running',
            async *stream() {
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'reply-' + n }] } };
            },
            wait: async () => ({ status: 'finished', result: 'reply-' + n }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });
  const transport = new CursorTransport({
    checkpointRoot: root,
    requestDiagnostics: diagnostics,
    loadSDK: async () => sdk,
    timeoutMs: 5000,
  });
  try {
    const m1 = [msg('user', 'secret-user-turn-1')];
    for await (const e of transport.stream({
      apiKey: 'secret-api-key',
      model: { id: 'test' },
      sessionId: 'sess-timing-1',
      messages: m1,
      prompt: buildCursorPrompt({ messages: m1 }),
      tools: [],
    })) void e;

    const m2 = [msg('user', 'secret-user-turn-1'), msg('assistant', 'reply-1'), msg('user', 'secret-user-turn-2')];
    const turn2Events = [];
    for await (const e of transport.stream({
      apiKey: 'secret-api-key',
      model: { id: 'test' },
      sessionId: 'sess-timing-1',
      messages: m2,
      prompt: buildCursorPrompt({ messages: m2 }),
      tools: [],
    })) turn2Events.push(e);
    assert.ok(turn2Events.some(e => e.type === 'timing' && e.stage === 'checkpointVerifyMs' && e.ms >= 0));
    assert.ok(turn2Events.some(e => e.type === 'timing' && e.stage === 'checkpointBeginTurnMs' && e.ms >= 0));
  } finally {
    await transport.close();
    await diagnostics.close();
  }
  const raw = await readFile(join(diagDir, 'request-diagnostics.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /secret-api-key|secret-user-turn/);
  const sealRows = raw.trim().split('\n').map(JSON.parse).filter(r => r.event === 'checkpoint_seal');
  assert.equal(sealRows.length, 2);
  for (const row of sealRows) {
    assert.equal(row.verified, true);
    assert.ok(Number.isSafeInteger(row.ms) && row.ms >= 0);
    assert.ok(Number.isSafeInteger(row.verifyMs) && row.verifyMs >= 0);
    assert.ok(Number.isSafeInteger(row.markerMs) && row.markerMs >= 0);
  }
});
