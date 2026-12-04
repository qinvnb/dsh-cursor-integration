import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { z } from 'zod';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { newDirectory, publish } from '../../src/checkpoints.js';
import { buildCompactionPrompt, compactionMaxPromptChars } from '../../src/compaction-prompt.js';
import { createCursorContextRoute, installCursorContextMeter } from '../../src/context.js';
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
const runtimeSnap = text => ({
  role: 'user',
  source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'working-directory:current', text }] },
  content: [{ type: 'text', text }],
});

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

test('Adv-07.1: native reuse failure rerouting to account with smaller contextWindow & cursorContextRoute update', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-small-cw-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bigCatalog = [{
    id: 'claude',
    displayName: 'Claude',
    parameters: [{ id: 'context', values: [{ value: '200k' }, { value: '1m' }] }],
    variants: [],
  }];
  const smallCatalog = [{
    id: 'claude',
    displayName: 'Claude',
    parameters: [{ id: 'context', values: [{ value: '200k' }] }],
    variants: [],
  }];

  const committed = [systemMsg('Sys'), user('Hello'), assistant('Hi')];
  const cpDir = await newDirectory(root, 'sess-small-cw');
  await publish(cpDir, {
    agentId: 'agent-1m',
    accountRef: 'acct-big',
    configIdentity: sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: committed, sessionId: 'sess-small-cw' }),
    agentIdentity: agentSessionIdentity({ apiKey: 'key-big', model: { id: 'claude' }, tools: [], messages: committed, sessionId: 'sess-small-cw' }),
    baseModelId: 'claude',
    committedLength: stableHistory(committed).length,
    committed: historyIdentity(stableHistory(committed)),
  });

  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async ({ apiKey }) => apiKey === 'key-big' ? bigCatalog : smallCatalog } },
    Agent: {
      resume: async () => { throw new Error('corrupt checkpoint'); },
      create: async opts => ({
        agentId: 'new-' + opts.apiKey,
        async send() {
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 10 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  };

  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => transport.close());

  // Sub-case A: configured contextWindow=500000 (> 200k on acct-small)
  const adapterCapped = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({ contextWindow: 500000 }),
    credential: async () => 'key-small',
    transport,
    plannedAccount: () => 'acct-small',
    canonicalModelId: m => m.split('@')[0],
    routeAccount: async (_m, _s, _p, _pv, _sid, binding) => {
      const ref = binding?.nativeReusable && binding.sessionAccountRef === 'acct-big' ? 'acct-big' : 'acct-small';
      return { ref, key: ref === 'acct-big' ? 'key-big' : 'key-small', models: ref === 'acct-big' ? bigCatalog : smallCatalog };
    },
    validate: () => true,
  }))();

  const evA = [];
  for await (const e of adapterCapped.stream({
    model: 'claude',
    sessionId: 'sess-small-cw',
    messages: [systemMsg('Sys'), user('Hello'), assistant('Hi', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-big' } }), user('Next')],
    tools: [],
  })) evA.push(e);
  const finA = evA.at(-1);
  // Record actual behavior when configured contextWindow exceeds alternate account's 200k catalog!
  assert.equal(finA.reason.kind, 'stop', `Switching to smaller 200k account with profile.contextWindow=500000 failed: ${JSON.stringify(finA.reason)}`);

  // Sub-case B: cursorContextRoute projection when switching to smaller 200k account without profile.contextWindow
  const routeProj = createCursorContextRoute(z);
  let rState = routeProj.init();
  rState = routeProj.apply(rState, { type: 'request/header', data: { header: { config: { provider: 'cursor', model: 'claude' } } } });
  rState = routeProj.apply(rState, { type: 'request/context', data: { contextWindow: 1000000 } });
  rState = routeProj.apply(rState, {
    type: 'assistant/message',
    data: {
      stream: [{
        chunk: {
          type: 'finish',
          replayState: {
            response: {
              protocol: 'cursor-native-v1',
              accountRef: 'acct-small',
              model: { id: 'claude', maxMode: false, contextWindow: 200000 },
            },
          },
        },
      }],
    },
  });
  assert.equal(rState.contextWindow, 200000, 'cursorContextRoute should update contextWindow when switched account has smaller contextWindow');
});

test('Adv-07.2: quota snapshot mutates while pool.route() awaits resolve() and during adapter routing', async t => {
  const models = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  const makeRow = (id, api, onDemand) => ({
    id, label: id, active: id === 'acct-a',
    account: {
      status: 'ready', fetchedAt: Date.now(),
      data: {
        membership: 'enterprise', periodStart: '2026-11-23T00:00:00Z', periodEnd: '2026-12-23T00:00:00Z',
        meters: [
          { key: 'api', unit: 'percent', used: api, limit: 100, remaining: Math.max(0, 100 - api), percent: api },
          { key: 'onDemand', unit: 'usd', used: onDemand * 6, limit: 600, remaining: Math.max(0, (100 - onDemand) * 6), percent: onDemand },
        ],
      },
    },
  });

  let rows = [makeRow('acct-a', 10, 0), makeRow('acct-b', 50, 0)];
  let releaseResolveA;
  const resolveAPending = new Promise(r => { releaseResolveA = r; });
  let blockResolveOnce = false;

  const pool = createPool({
    accounts: {
      list: () => rows.map(({ id, label, active }) => ({ id, label, active })),
      all: async () => ({ accounts: rows }),
    },
    resolve: async ref => {
      if (ref === 'acct-a' && blockResolveOnce) {
        blockResolveOnce = false;
        await resolveAPending;
      }
      return rows.some(r => r.id === ref) ? 'key-' + ref : undefined;
    },
    catalog: async () => models,
  });
  t.after(() => pool.close());
  await pool.refresh();

  // Sub-case A: Start pool.route() when acct-a is best; while resolve('acct-a') is suspended,
  // refresh() updates acct-a to hard-exhausted (100%/100%) and acct-b to 5% included!
  blockResolveOnce = true;
  const routePromise = pool.route('claude', undefined, undefined, false, 'sess-mutate');
  await delay(10);
  rows = [makeRow('acct-a', 100, 100), makeRow('acct-b', 5, 0)];
  await pool.refresh();
  releaseResolveA();
  const chosen = await routePromise;

  assert.equal(
    chosen.ref,
    'acct-b',
    `pool.route() returned stale exhausted acct-a (${chosen.ref}) even though snapshot updated mid-route to make acct-b best!`,
  );

  // Sub-case B: adapter.stream() TOCTOU between routeAccount() returning bound acct-a (when best===acct-a)
  // and adapter.js:429 calling plannedAccount() after pool.refresh() flips best to acct-b!
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-route-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  rows = [makeRow('acct-a', 20, 0), makeRow('acct-b', 50, 0)];
  blockResolveOnce = false;
  await pool.refresh();

  const tr = new CursorTransport({
    checkpointRoot: root,
    loadSDK: async () => ({
      JsonlLocalAgentStore: class {},
      Cursor: { models: { list: async () => models } },
      Agent: {
        create: async opts => ({
          agentId: 'agent-' + opts.apiKey,
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 10, outputTokens: 5 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        }),
      },
    }),
  });
  t.after(() => tr.close());

  let turn = 0;
  let routedRefs = [];
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: tr,
    plannedAccount: pool.plannedRef,
    canonicalModelId: pool.canonicalId,
    routeAccount: async (model, sig, pinned, preview, sid, binding) => {
      const res = await pool.route(model, sig, pinned, preview, sid, binding);
      routedRefs.push(res.ref);
      if (turn === 2 && routedRefs.length === 2) {
        // Flip best to acct-b AFTER routeAccount returned acct-a!
        rows = [makeRow('acct-a', 100, 40), makeRow('acct-b', 5, 0)];
        await pool.refresh();
      }
      return res;
    },
    validate: () => true,
  }))();

  turn = 1;
  const m1 = [systemMsg('Sys'), user('T1')];
  const s1 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-race-best', messages: m1, tools: [] })) s1.push(e);
  turn = 2;
  const m2 = [...m1, assistant('ok', s1.at(-1).replayState), user('T2')];
  const s2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-race-best', messages: m2, tools: [] })) s2.push(e);
  assert.equal(s2.at(-1).reason.kind, 'stop');
  assert.deepEqual(routedRefs, ['acct-a', 'acct-a', 'acct-b']);
  assert.equal(s2.at(-1).replayState.response.accountRef, 'acct-b', 'Included quota takes priority even after route() returns');
});

test('Adv-07.3: same SDK model call spanning multiple DSH tool steps must NOT duplicate sdkContext.promptTokens or skew calibration', async t => {
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => ({
        agentId: 'agent-one-mc',
        async send(_p, sendOpts) {
          return {
            async *stream() {
              // Single model-call-completed emits promptTokens=80000 BEFORE/AROUND two sequential DSH tool handoffs
              // (or Step 2 finishes from the already-emitted text without another model call!)
              await sendOpts.onDelta?.({
                update: {
                  type: 'model-call-completed',
                  modelCallId: 'mc-single',
                  usage: { inputTokens: 80000, outputTokens: 500, cacheReadTokens: 70000, cacheWriteTokens: 0 },
                },
              });
              await opts.local.customTools.toolA.execute({ x: 1 }, { toolCallId: 'sdk-a' });
              // Suppose Step 2 emits NO new model-call-completed (or emits text from same call / cached response)
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'final answer without 2nd model call' }] } };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  };

  const tr = new CursorTransport({ loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => tr.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    transport: tr,
    validate: () => true,
  }))();

  // Step 1
  const m1 = [user('A'.repeat(32000))]; // ~8000 est tokens
  const s1 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-1mc', messages: m1, tools: [{ name: 'toolA', parameters: { type: 'object' } }] })) s1.push(e);
  const fin1 = s1.at(-1);
  assert.equal(fin1.replayState.response.sdkContext.promptTokens, 80000);
  const call1 = s1.find(e => e.type === 'block-end' && e.block.type === 'tool-call').block;

  // Step 2: toolA returns 20,000 tokens (80,000 chars), NO new model-call-completed in Step 2!
  const m2 = [
    ...m1,
    { role: 'assistant', content: [call1], source: { replayState: fin1.replayState } },
    { role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'R'.repeat(80000) }] },
  ];
  const s2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-1mc', messages: m2, tools: [{ name: 'toolA', parameters: { type: 'object' } }] })) s2.push(e);
  const fin2 = s2.at(-1);

  assert.equal(fin2.reason.kind, 'stop');
  assert.equal(fin2.replayState.response.sdkContext, undefined, 'Step 2 without any model-call-completed must NOT carry stale sdkContext');

  // Feed both into installCursorContextMeter to check whether toolA result is dropped or double-counted!
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [{ name: 'toolA' }] };
  const events = [
    { seq: 0, type: 'request/header', data: { header } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: m1[0] } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [call1] }, stream: [{ chunk: fin1 }] } },
    { seq: 3, type: 'tool/result', surfaceOp: 'append', data: { message: m2[2] } },
    { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'final' }] }, stream: [{ chunk: fin2 }] } },
  ];
  const session = { id: 'sess-1mc', requestHeader: () => header, get seq() { return events.length; }, eventAt: i => events[i] };
  const meter = {
    measure: () => ({
      baseline: { kind: 'estimated', tokens: 28000 },
      totalTokens: 28000,
      surfaceTokens: 28000,
      surfaceDeltaTokens: 0,
      nodes: [{ seq: 1, tokens: 8000 }, { seq: 2, tokens: 20 }, { seq: 3, tokens: 20000 }, { seq: 4, tokens: 20 }],
    }),
  };
  const dispose = installCursorContextMeter(meter, () => 0, { canReuseNative: () => true });
  t.after(dispose);

  const measured = meter.measure(session);
  // Step 1 promptTokens=80,000 + output=500, plus toolA 20,000 * factor!
  assert.ok(measured.totalTokens >= 100000, `Expected >=100,500 tokens including toolA 20K result, got ${measured.totalTokens}`);
});

test('Adv-07.4: continuation hang, signal abort during identityChanged rebuild, stale onPath pollution, and slow cache() ordering', async t => {
  // Sub-case A: Stale aborted continuation emitting late path() must NOT overwrite newer turn's path(sessionId)!
  const paths = new Map();
  let triggerLatePath;
  const sdkA = wrapMockSdk({
    Agent: {
      create: async opts => ({
        agentId: 'a-path',
        async send() {
          return {
            async *stream() {
              if (opts.local.customTools.work) {
                opts.local.customTools.work.execute({}, { toolCallId: 'p1' }).catch(() => {});
                await new Promise(r => { triggerLatePath = r; });
              }
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });
  const trA = new CursorTransport({
    loadSDK: async () => sdkA,
    onPath: (sid, label) => paths.set(sid, label),
    timeoutMs: 5000,
  });
  t.after(async () => {
    triggerLatePath?.();
    await trA.close();
  });

  const it1 = trA.stream({ apiKey: 'k', model: { id: 'm', params: [] }, sessionId: 'sess-path', prompt: 'p1', messages: [user('p1')], tools: [{ name: 'work', parameters: {} }], validate: () => true });
  for await (const _ of it1) {}

  // Start Turn 2 (aborts Turn 1 continuation, starts new session and sets path='本轮新建会话')
  for await (const _ of trA.stream({ apiKey: 'k', model: { id: 'm', params: [] }, sessionId: 'sess-path', prompt: 'p2', messages: [user('p2')], tools: [] })) {}
  const pathAfterTurn2 = paths.get('sess-path');
  assert.equal(pathAfterTurn2, '本轮新建会话');

  // Now old dead session finishes unwinding and calls onPath or fails
  triggerLatePath();
  await delay(20);
  assert.equal(paths.get('sess-path'), '本轮新建会话', 'Dead aborted continuation must NOT overwrite newer turn path!');

  // Sub-case B: continue() with identityChanged=true waiting on hung session.done MUST respect request.signal!
  const trB = new CursorTransport({ loadSDK: async () => ({}), timeoutMs: 5000 });
  t.after(() => { trB.continuations.clear(); trB.sessions.clear(); });

  const ctrlOld = new AbortController();
  trB.continuations.set('tok-hang-done', {
    sessionId: 'sess-hang-done',
    ended: false,
    busy: false,
    identity: 'old-identity',
    prefix: [user('go')],
    prefixHash: historyIdentity([user('go')]),
    pendingCalls: [{ id: 'c1', name: 'work', arguments: '{}' }],
    controller: ctrlOld,
    bridge: { close: () => {} },
    done: new Promise(() => {}), // hung forever!
    dispose: async () => {},
  });

  const reqAbort = new AbortController();
  setTimeout(() => reqAbort.abort(), 40).unref();
  await raceTimeout(
    assert.rejects(async () => {
      for await (const _ of trB.stream({
        apiKey: 'k',
        model: { id: 'new-model', params: [] },
        sessionId: 'sess-hang-done',
        continuation: 'tok-hang-done',
        messages: [user('go'), { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'work', arguments: '{}' }] }, { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }],
        tools: [],
        prompt: 'recover',
        signal: reqAbort.signal,
      })) {}
    }, { code: 'ABORTED' }),
    1000,
    'continue() identityChanged hung forever awaiting old session.done despite request.signal abort!',
  );
});

test('Adv-07.5: compaction summary request self-overflow on small contextWindow (16K / 32K CJK & custom maxPromptChars)', () => {
  // Pure CJK history: 1 token ≈ 1–1.2 Chinese chars (2x-3x denser than ASCII 4 chars/token!)
  const cjkMsgs = [
    user('初始目标：重构分布式锁'),
    ...Array.from({ length: 12 }, (_, i) => [
      assistant(`第${i}轮分析：` + '中'.repeat(3000)),
      user(`第${i}轮指令：` + '文'.repeat(2000)),
    ]).flat(),
    user('请生成简洁的会话摘要：' + '要'.repeat(4000)),
  ];

  // 1) Small 16K context window with maxTokens=4096 -> available input tokens = 16000 - 4096 - 8000 = ~3904 tokens!
  //    compactionMaxPromptChars(16000, 4096) currently clamps Math.max(40000, ...) -> 40,000 chars (~35K-40K CJK tokens > 16K)!
  const max16k = compactionMaxPromptChars(16000, 4096);
  const built16k = buildCompactionPrompt({ messages: cjkMsgs, maxTokens: 4096, contextWindow: 16000 });
  console.log(`[Compaction 16K] maxPromptChars=${max16k}, promptChars=${built16k.text.length}`);
  assert.ok(max16k <= 24000, `16K contextWindow budget should be <=24K chars, got ${max16k}`);
  assert.ok(built16k.text.length <= max16k + 2000, `16K compaction prompt (${built16k.text.length}) overflows budget (${max16k})`);

  // 2) Small 32K context window with 4000-char instruction (repeated TWICE in prompt!)
  const max32k = compactionMaxPromptChars(32000, 8192);
  const built32k = buildCompactionPrompt({ messages: cjkMsgs, maxTokens: 8192, contextWindow: 32000 });
  console.log(`[Compaction 32K] maxPromptChars=${max32k}, promptChars=${built32k.text.length}`);
  assert.ok(built32k.text.length <= max32k + 2000, `32K compaction prompt (${built32k.text.length}) overflows budget (${max32k})`);

  // 3) Explicit maxPromptChars < 4000 must still trigger hard-fit pass!
  const builtSmallCustom = buildCompactionPrompt({ messages: cjkMsgs, maxTokens: 1000, maxPromptChars: 3000 });
  assert.ok(builtSmallCustom.text.length <= 12000, `Explicit maxPromptChars=3000 skipped hard-fit pass and produced ${builtSmallCustom.text.length} chars`);
});

test('Adv-07.6: local <-> SSH workspace transition boundaries (turn-to-turn, mid-tool continuation, and checkpoint resume)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-ssh-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const localSnap = runtimeSnap('Current working directory: "C:\\\\repo".');
  const sshSnap = runtimeSnap('Current working directory: "/home/devbox/.dsh/remote-ssh/workspaces/12345678-1234-1234-1234-123456789abc".');

  let creates = 0;
  let resumes = 0;
  const seenRemote = [];
  const sdk = wrapMockSdk({
    Agent: {
      create: async opts => {
        creates++;
        return {
          agentId: 'a-ssh-' + creates,
          async send() {
            return {
              async *stream() {
                if (creates === 1) {
                  await opts.local.customTools.work.execute({ x: 1 }, { toolCallId: 'ssh-t1' });
                }
                yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
              },
              wait: async () => ({ status: 'finished' }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
      resume: async id => {
        resumes++;
        return {
          agentId: id,
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'resumed-ssh' }] } }; },
              wait: async () => ({ status: 'finished' }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  });

  // Sub-case A: Mid-tool continuation switching Local -> SSH via runtime-context snapshot ONLY (same system, model, tools)!
  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => tr.close());

  const req1 = {
    apiKey: 'k',
    model: { id: 'claude', params: [] },
    sessionId: 'sess-ssh-mid',
    messages: [localSnap, user('run')],
    prompt: 'run',
    tools: [{ name: 'work', parameters: {} }],
    validate: () => true,
  };
  const s1 = [];
  for await (const e of tr.stream(req1)) s1.push(e);
  const tok = s1.find(e => e.type === 'continuation').token;
  const call = s1.find(e => e.type === 'tool-call');

  const req2 = {
    ...req1,
    continuation: tok,
    messages: [
      sshSnap, // Execution boundary shifted Local -> Remote SSH mid-tool!
      user('run'),
      { role: 'assistant', content: [call] },
      { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'done' }] },
    ],
    prompt: 'continue in ssh',
  };
  const s2 = [];
  for await (const e of tr.stream(req2)) s2.push(e);
  const lc2 = s2.find(e => e.type === 'lifecycle');
  assert.equal(
    lc2?.recoveryMode,
    'semantic_rebuild',
    `Mid-tool Local -> SSH execution boundary change MUST force semantic_rebuild (got ${JSON.stringify(lc2)}, creates=${creates})`,
  );

  // Sub-case B: Turn-to-turn SSH -> Local forces execution_boundary_changed rebuild
  const trTurn = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => trTurn.close());
  const beforeCreates = creates;
  const mSsh = [sshSnap, user('ssh turn')];
  for await (const _ of trTurn.stream({ apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-ssh-turn', messages: mSsh, prompt: 'ssh', tools: [] })) {}
  const mLocal = [localSnap, user('ssh turn'), assistant('ok'), user('local turn')];
  const sLocal = [];
  for await (const e of trTurn.stream({ apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-ssh-turn', messages: mLocal, prompt: 'local', tools: [] })) sLocal.push(e);
  assert.equal(creates, beforeCreates + 2, 'SSH -> Local turn transition must create new agent');
  assert.equal(sLocal.find(e => e.type === 'lifecycle')?.reasonCode, 'execution_boundary_changed');

  // Sub-case C: Restart + native_checkpoint_resume in SSH mode re-attaches readSdkOutput!
  const mSsh2 = [sshSnap, user('ssh cp 1')];
  for await (const _ of trTurn.stream({ apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-ssh-cp', messages: mSsh2, prompt: 'ssh1', tools: [] })) {}
  await trTurn.close();

  const trRestart = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => trRestart.close());
  const sRes = [];
  for await (const e of trRestart.stream({
    apiKey: 'k',
    model: { id: 'claude', params: [] },
    sessionId: 'sess-ssh-cp',
    messages: [sshSnap, user('ssh cp 1'), assistant('ok'), user('ssh cp 2')],
    prompt: 'ssh2',
    tools: [],
  })) sRes.push(e);
  assert.equal(resumes, 1);
  assert.equal(sRes.find(e => e.type === 'lifecycle')?.recoveryMode, 'native_checkpoint_resume');
  await tr.close();
  await trRestart.close();
});
