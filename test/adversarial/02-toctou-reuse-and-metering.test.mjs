import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmAdapter, LlmError, offloadedImageText } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { newDirectory, publish } from '../../src/checkpoints.js';
import { extractSurfaceMessages, installCursorContextMeter } from '../../src/context.js';
import { agentSessionIdentity, historyIdentity, sessionConfigIdentity, stableHistory } from '../../src/native.js';
import { CursorTransport } from '../../src/transport.js';
import { makeVerifiedCheckpointMeta, seedPublishedCheckpoint, wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text, replayState) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...(replayState ? { source: { replayState } } : {}),
});
const systemMsg = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });

test('Adv-02.1: TOCTOU checkpoint resume miss reroutes to best account, resets context metering on overflow, and preserves Step-1 failover', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-toctou-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const committedMsgs = [systemMsg('Sys'), user('Hello'), assistant('Hi')];
  const cfgId = sessionConfigIdentity({
    model: { id: 'claude' },
    tools: [{ name: 'read_file' }],
    messages: committedMsgs,
    sessionId: 'sess-toctou',
  });
  const cpDir = await newDirectory(root, 'sess-toctou');
  await seedPublishedCheckpoint(cpDir, {
    agentId: 'agent-corrupt',
    accountRef: 'acct-a',
    configIdentity: cfgId,
    agentIdentity: agentSessionIdentity({
      apiKey: 'key-acct-a',
      model: { id: 'claude' },
      tools: [{ name: 'read_file' }],
      messages: committedMsgs,
      sessionId: 'sess-toctou',
    }),
    baseModelId: 'claude',
    committedLength: stableHistory(committedMsgs).length,
    committed: historyIdentity(stableHistory(committedMsgs)),
  });

  // Scenario A: Agent.resume fails on acct-a; reroutes to acct-b; acct-b hits CONVERSATION_TOO_LONG ->
  // verify DSH receives CONTEXT_WINDOW_EXCEEDED AND next tokenMeter.measure() switches to DSH logical!
  const resumedKeys = [];
  const createdKeys = [];
  let failAcctBWith = 'context_too_long'; // or 'rate_limit'

  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      resume: async (_id, opts) => {
        resumedKeys.push(opts.apiKey);
        throw new Error('corrupt checkpoint store');
      },
      create: async opts => {
        createdKeys.push(opts.apiKey);
        return {
          agentId: 'new-' + opts.apiKey,
          async send() {
            return {
              async *stream() {
                if (opts.apiKey === 'key-acct-b' && failAcctBWith === 'context_too_long') {
                  throw Object.assign(new Error('CONVERSATION_TOO_LONG'), {
                    displayInfo: { inferenceRequestErrorType: 'CONVERSATION_TOO_LONG' },
                  });
                }
                if (opts.apiKey === 'key-acct-b' && failAcctBWith === 'rate_limit') {
                  throw Object.assign(new Error('429 rate limited'), { name: 'RateLimitError', status: 429, retryAfterMs: 30000 });
                }
                yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok from ' + opts.apiKey }] } };
              },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  });

  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => transport.close());

  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [{ name: 'read_file' }] };
  const meterEvents = [
    { type: 'request/header', data: { header } },
    {
      type: 'assistant/message',
      data: {
        stream: [{
          chunk: {
            type: 'finish',
            replayState: {
              response: {
                protocol: 'cursor-native-v1',
                accountRef: 'acct-a',
                sdkContext: { promptTokens: 40000, outputTokens: 2000, uncachedInputTokens: 5000, cacheReadTokens: 35000, sdkSummaries: 1 },
              },
            },
          },
        }],
      },
    },
  ];
  const meterSession = {
    id: 'sess-toctou',
    requestHeader: () => header,
    get seq() { return meterEvents.length; },
    eventAt: i => meterEvents[i],
  };
  let planned = 'acct-a';
  const baseMeter = {
    measure: () => ({ baseline: { kind: 'estimated', tokens: 185000 }, totalTokens: 185000, surfaceTokens: 183000, surfaceDeltaTokens: 0 }),
  };
  const disposeMeter = installCursorContextMeter(baseMeter, () => 2000, {
    canReuseNative: ({ sessionId, accountRef, model }) => {
      if (accountRef && planned && planned !== accountRef) return false;
      return Boolean(transport.hasReusableNativeState(sessionId, { baseModelId: model.split('@')[0] }));
    },
  });
  t.after(disposeMeter);

  // Pre-turn: checkpoint exists on disk for acct-a -> predicts native reuse (42,000 SDK physical)
  assert.equal(baseMeter.measure(meterSession).totalTokens, 42000);

  const Adapter = defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-b',
    transport,
    plannedAccount: () => 'acct-b',
    canonicalModelId: m => m.split('@')[0],
    routeAccount: async (_m, _s, _p, _pv, _sid, binding) => {
      const ref = binding?.nativeReusable && binding.sessionAccountRef === 'acct-a' ? 'acct-a' : 'acct-b';
      return { ref, key: 'key-' + ref };
    },
    failoverAccount: async (_m, _s, skip) => {
      if (!skip.has('acct-c')) return { ref: 'acct-c', key: 'key-acct-c' };
      return undefined;
    },
    validate: () => true,
    retryDelayMs: 0,
  });

  const prevAst = assistant('Hi', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-a', networkRoute: 'proxy' } });
  const reqMsgs = [systemMsg('Sys'), user('Hello'), prevAst, user('Next turn')];

  const evA = [];
  for await (const e of new Adapter().stream({
    model: 'claude',
    sessionId: 'sess-toctou',
    tools: [{ name: 'read_file', description: 'r', parameters: { type: 'object' } }],
    messages: reqMsgs,
  })) evA.push(e);

  const finA = evA.at(-1);
  assert.deepEqual(resumedKeys, ['key-acct-a']);
  assert.deepEqual(createdKeys, ['key-acct-b']);
  assert.equal(finA.reason.kind, 'error');
  assert.equal(finA.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  // Corrupt checkpoint directory must have been removed so next measure() sees NO reusable state -> 185,000 DSH logical!
  assert.equal(baseMeter.measure(meterSession).totalTokens, 185000);

  // Sub-case B: Recreate corrupt checkpoint, now acct-b fails with 429 RateLimitError -> should STILL failover to acct-c!
  resumedKeys.length = 0;
  createdKeys.length = 0;
  failAcctBWith = 'rate_limit';
  const cpDir2 = await newDirectory(root, 'sess-toctou');
  await seedPublishedCheckpoint(cpDir2, {
    agentId: 'agent-corrupt-2',
    accountRef: 'acct-a',
    configIdentity: cfgId,
    agentIdentity: agentSessionIdentity({
      apiKey: 'key-acct-a',
      model: { id: 'claude' },
      tools: [{ name: 'read_file' }],
      messages: committedMsgs,
      sessionId: 'sess-toctou',
    }),
    baseModelId: 'claude',
    committedLength: stableHistory(committedMsgs).length,
    committed: historyIdentity(stableHistory(committedMsgs)),
  });

  const evB = [];
  for await (const e of new Adapter().stream({
    model: 'claude',
    sessionId: 'sess-toctou',
    tools: [{ name: 'read_file', description: 'r', parameters: { type: 'object' } }],
    messages: reqMsgs,
  })) evB.push(e);

  const finB = evB.at(-1);
  assert.equal(finB.reason.kind, 'stop');
  assert.deepEqual(resumedKeys, ['key-acct-a']);
  assert.deepEqual(createdKeys, ['key-acct-b', 'key-acct-c']);
  assert.equal(finB.replayState.response.accountRef, 'acct-c');
  await transport.close();
});

test('Adv-02.2: idle agent activate() fails when disk marker deleted (both requireNativeReuse=true and single-account fallback)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-idle-enoent-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let creates = 0;
  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => {
        creates++;
        return {
          agentId: `agent-${creates}-${opts.apiKey}`,
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  });

  // Sub-case A: requireNativeReuse=true (bound acct-a, best acct-b), idle marker deleted on disk
  const trA = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => trA.close());

  let best = 'acct-a';
  const adapterA = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: trA,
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
  for await (const e of adapterA.stream({ model: 'claude', sessionId: 'sess-enoent-a', messages: m1, tools: [] })) r1.push(e);

  // Delete the idle-<pid>-*.json marker from disk while session is cached in trA.idle!
  const dirs = await readdir(root);
  assert.equal(dirs.length, 1);
  const cpFiles = await readdir(join(root, dirs[0]));
  for (const f of cpFiles) if (f.startsWith('idle-')) await unlink(join(root, dirs[0], f));

  best = 'acct-b';
  const m2 = [...m1, assistant('ok', r1.at(-1).replayState), user('T2')];
  const r2 = [];
  for await (const e of adapterA.stream({ model: 'claude', sessionId: 'sess-enoent-a', messages: m2, tools: [] })) r2.push(e);
  assert.equal(r2.at(-1).reason.kind, 'stop');
  assert.equal(r2.at(-1).replayState.response.accountRef, 'acct-b');

  // Sub-case B: single-account (requireNativeReuse=false), idle marker deleted on disk ->
  // MUST fall back cleanly to semantic_rebuild rather than failing with ENOENT!
  const rootB = await mkdtemp(join(tmpdir(), 'dsh-adv-idle-enoent-b-'));
  t.after(() => rm(rootB, { recursive: true, force: true }));
  const trB = new CursorTransport({ checkpointRoot: rootB, loadSDK: async () => sdk });
  t.after(() => trB.close());

  const adapterB = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: trB,
    plannedAccount: () => 'acct-a',
    canonicalModelId: m => m.split('@')[0],
    routeAccount: async () => ({ ref: 'acct-a', key: 'key-acct-a' }),
    validate: () => true,
  }))();

  const rb1 = [];
  for await (const e of adapterB.stream({ model: 'claude', sessionId: 'sess-enoent-b', messages: m1, tools: [] })) rb1.push(e);
  const dirsB = await readdir(rootB);
  const cpFilesB = await readdir(join(rootB, dirsB[0]));
  for (const f of cpFilesB) if (f.startsWith('idle-')) await unlink(join(rootB, dirsB[0], f));

  const mb2 = [...m1, assistant('ok', rb1.at(-1).replayState), user('T2')];
  const rb2 = [];
  for await (const e of adapterB.stream({ model: 'claude', sessionId: 'sess-enoent-b', messages: mb2, tools: [] })) rb2.push(e);
  const finB2 = rb2.at(-1);
  assert.equal(
    finB2.reason.kind,
    'stop',
    `Expected fallback to semantic_rebuild on ENOENT beginTurn, got failure: ${JSON.stringify(finB2.reason)}`,
  );
  await trA.close();
  await trB.close();
});

test('Adv-02.3: live idle agent send() fails non-transiently (AgentNotFoundError) when requireNativeReuse=true', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-send-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const createdOn = [];
  let sendCount = 0;
  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => {
        createdOn.push(opts.apiKey);
        return {
          agentId: 'a-' + createdOn.length,
          async send() {
            sendCount++;
            if (sendCount === 2 && opts.apiKey === 'key-acct-a') {
              throw Object.assign(new Error('agent missing in store'), { name: 'AgentNotFoundError', code: 'agent_not_found' });
            }
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok-' + opts.apiKey }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  });

  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => transport.close());
  let best = 'acct-a';
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport,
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
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-sendfail', messages: m1, tools: [] })) r1.push(e);

  best = 'acct-b';
  const m2 = [...m1, assistant('ok-key-acct-a', r1.at(-1).replayState), user('T2')];
  const r2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-sendfail', messages: m2, tools: [] })) r2.push(e);
  const fin2 = r2.at(-1);
  assert.equal(fin2.reason.kind, 'stop', `Expected TOCTOU reroute to acct-b when live idle send() fails, got ${JSON.stringify(fin2.reason)}`);
  assert.equal(fin2.replayState.response.accountRef, 'acct-b');
  await transport.close();
});

test('Adv-02.4: transient failure during Agent.resume preserves checkpoint and verifies Step-1 retry behavior', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-resume-transient-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const committedMsgs = [systemMsg('Sys'), user('Hello'), assistant('Hi')];
  const cfgId = sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: committedMsgs, sessionId: 'sess-rtrans' });
  const cpDir = await newDirectory(root, 'sess-rtrans');
  await seedPublishedCheckpoint(cpDir, {
    agentId: 'agent-good',
    accountRef: 'acct-a',
    configIdentity: cfgId,
    agentIdentity: agentSessionIdentity({ apiKey: 'key-acct-a', model: { id: 'claude' }, tools: [], messages: committedMsgs, sessionId: 'sess-rtrans' }),
    baseModelId: 'claude',
    committedLength: stableHistory(committedMsgs).length,
    committed: historyIdentity(stableHistory(committedMsgs)),
  });

  let resumeCalls = 0;
  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      resume: async () => {
        resumeCalls++;
        if (resumeCalls === 1) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        return {
          agentId: 'agent-good',
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'resumed after retry' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
      create: async () => { throw new Error('Should not create new agent when checkpoint transient failure can retry!'); },
    },
  });

  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => transport.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport,
    routeAccount: async () => ({ ref: 'acct-a', key: 'key-acct-a' }),
    validate: () => true,
    retryDelayMs: 0,
  }))();

  const ev = [];
  for await (const e of adapter.stream({
    model: 'claude',
    sessionId: 'sess-rtrans',
    messages: [...committedMsgs, user('Next')],
    tools: [],
  })) ev.push(e);

  // Checkpoint must be preserved on disk regardless
  const files = await readdir(cpDir);
  assert.ok(files.some(f => f.startsWith('ready-')) || files.some(f => f.startsWith('idle-')), 'Checkpoint must be preserved after transient resume error');
  assert.equal(ev.at(-1).reason.kind, 'stop', `Expected Step-1 transient CURSOR_RESUME_FAILED to retry once and succeed, got ${JSON.stringify(ev.at(-1).reason)}`);
  await transport.close();
});

test('Adv-02.5: extractSurfaceMessages with TokenMeter node shape (no node.images), stream-only assistant, and empty nodes guard', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-surface-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const imgAttachment = { attachmentId: 'img-1', mediaType: 'image/png', width: 10, height: 10 };
  const offloadedPart = { type: 'text', text: offloadedImageText(imgAttachment) };
  // Real TokenMeter.measure() returns nodes of shape { seq, tokens, heuristicTokens } (NO node.images property!)
  // AND DSH session events store assistant text in data.stream (no data.message) and user content directly or via data.message.
  const events = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'cursor', model: 'claude' }, tools: [] } } },
    { seq: 1, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', attachment: imgAttachment, offloaded: true }] } } },
    { seq: 2, type: 'assistant/message', data: { stream: [{ chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'I see it' } } }] } },
  ];
  const session = {
    id: 'sess-surf',
    get seq() { return events.length; },
    eventAt: i => events[i],
  };

  // Real TokenMeter nodes (NO node.images)
  const nodesFromTokenMeter = [
    { seq: 1, tokens: 20, heuristicTokens: 20 },
    { seq: 2, tokens: 10, heuristicTokens: 10 },
  ];
  const extracted = extractSurfaceMessages(session, nodesFromTokenMeter, offloadedImageText);
  assert.ok(Array.isArray(extracted), 'extractSurfaceMessages must return array');
  assert.equal(extracted.length, 2, 'Must preserve both user/message (with offloaded image projected) AND stream-only assistant/message');
  assert.deepEqual(extracted[0].content[1], offloadedPart, 'Offloaded image in user/message must be projected to offloadedImageText even when node.images is absent');
  assert.equal(extracted[1].role, 'assistant', 'Stream-only assistant/message must be reconstructed');

  // Verify empty/missing nodes does not falsely match a rewritten history checkpoint
  const cpDir = await newDirectory(root, 'sess-surf');
  const originalMsgs = [user('Original before compaction'), { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] }];
  await publish(cpDir, makeVerifiedCheckpointMeta({
    agentId: 'agent-old',
    accountRef: 'acct-a',
    configIdentity: sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: originalMsgs, sessionId: 'sess-surf' }),
    baseModelId: 'claude',
    committedLength: stableHistory(originalMsgs).length,
    committed: historyIdentity(stableHistory(originalMsgs)),
  }));

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => ({}) });
  t.after(() => tr.close());
  // Simulate extractSurfaceMessages returning undefined when nodes is empty/undefined
  const probeMessages = extractSurfaceMessages(session, undefined, offloadedImageText);
  assert.equal(
    tr.hasReusableNativeState('sess-surf', {
      accountRef: 'acct-a',
      baseModelId: 'claude',
      configIdentity: undefined,
      messages: probeMessages,
      allowExactLength: true,
      requireAccountMatch: true,
      excludeContinuation: true,
    }),
    null,
    'Missing probeMessages / configIdentity must NOT falsely report reusable native state!',
  );
});
