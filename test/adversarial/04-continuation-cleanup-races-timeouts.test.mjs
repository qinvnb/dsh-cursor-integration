import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { CursorTransport } from '../../src/transport.js';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });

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

test('Adv-04.1: cross-route zombie continuation cleanup (proxy -> direct) and empty retry unpinning', async t => {
  const makeSdk = label => ({
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => ({
        agentId: 'agent-' + label,
        async send() {
          return {
            async *stream() {
              if (label === 'proxy') {
                await opts.local.customTools.work.execute({ x: 1 }, { toolCallId: 'sdk-cross-1' });
              }
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done-' + label }] } };
            },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 50, outputTokens: 10 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });

  const proxyTransport = new CursorTransport({ networkScope: fn => fn(), loadSDK: async () => makeSdk('proxy'), timeoutMs: 5000 });
  const directTransport = new CursorTransport({ loadSDK: async () => makeSdk('direct'), timeoutMs: 5000 });
  t.after(async () => { await proxyTransport.close(); await directTransport.close(); });

  let routeMode = 'proxy';
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    transport: proxyTransport,
    directTransport,
    preferredRoute: () => routeMode,
    validate: () => true,
  }))();

  // Step 1 on proxy emits tool-call and suspends continuation in proxyTransport.continuations
  const step1 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-cross', messages: [user('go')], tools: [{ name: 'work', parameters: { type: 'object' } }] })) step1.push(e);
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');
  assert.equal(proxyTransport.hasActiveContinuation('sess-cross'), true);

  // Mid-turn auxiliary compaction on direct (or proxy) must NOT abort proxy's continuation
  routeMode = 'direct';
  for await (const _ of adapter.stream({ model: 'claude', sessionId: 'sess-cross', purpose: 'compaction', messages: [user('compact')], tools: [] })) {}
  assert.equal(proxyTransport.hasActiveContinuation('sess-cross'), true);

  // Next normal turn (e.g. post-compaction new user message) routes to direct -> MUST abort proxyTransport's zombie continuation!
  const step2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-cross', messages: [user('compacted summary'), user('continue')], tools: [] })) step2.push(e);
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(proxyTransport.hasActiveContinuation('sess-cross'), false, 'Cross-route non-continuation turn must abort proxy continuation');
  assert.equal(proxyTransport.continuations.size, 0);
});

test('Adv-04.2: hung RuntimeSession stream must NOT deadlock transport.close() after abortSessionContinuations timeout', async t => {
  let rejectNever;
  const hungSdk = {
    JsonlLocalAgentStore: class {},
    Agent: {
      create: async opts => ({
        agentId: 'agent-hung',
        async send() {
          return {
            async *stream() {
              // Emit a tool call and block forever ignoring abort
              opts.local.customTools.work.execute({ a: 1 }, { toolCallId: 'hung-t1' }).catch(() => {});
              await new Promise((_, rej) => { rejectNever = rej; });
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  };

  const transport = new CursorTransport({ loadSDK: async () => hungSdk, timeoutMs: 60000 });
  t.after(() => {
    rejectNever?.(new Error('cleanup'));
    transport.sessions.clear();
  });

  // Start Step 1 until continuation token is yielded
  const it = transport.stream({
    apiKey: 'k',
    model: { id: 'claude', params: [] },
    sessionId: 'sess-hung',
    prompt: 'go',
    messages: [user('go')],
    tools: [{ name: 'work', parameters: { type: 'object' } }],
    validate: () => true,
  });

  const got = [];
  for await (const ev of it) {
    got.push(ev);
  }
  assert.ok(got.some(e => e.type === 'continuation'));
  assert.equal(transport.hasActiveContinuation('sess-hung'), true);

  // 1) abortSessionContinuations with 50ms timeout returns promptly
  const t0 = performance.now();
  const count = await raceTimeout(transport.abortSessionContinuations('sess-hung', { timeoutMs: 50 }), 500, 'abortSessionContinuations');
  assert.equal(count, 1);
  assert.ok(performance.now() - t0 < 300);

  // 2) Now transport.close() is called (e.g. plugin unload / DSH shutdown) — must NOT deadlock on the hung session in this.sessions!
  await raceTimeout(
    transport.close(),
    1500,
    'transport.close() deadlocked waiting forever on hung RuntimeSession in this.sessions!',
  );
});

test('Adv-04.3: request.signal cancellation during acquire() must NOT block for full 5000ms abortSessionContinuations timeout', async t => {
  const transport = new CursorTransport({ loadSDK: async () => ({}), timeoutMs: 5000 });
  t.after(() => {
    transport.continuations.clear();
    transport.retirements.clear();
  });

  const ctrlHung = new AbortController();
  transport.continuations.set('tok-hung', {
    sessionId: 'sess-sig',
    ended: false,
    controller: ctrlHung,
    bridge: { close: () => {} },
    done: new Promise(() => {}), // never settles
    dispose: async () => {},
  });

  const reqController = new AbortController();
  setTimeout(() => reqController.abort(), 30).unref();

  const t0 = performance.now();
  await raceTimeout(
    assert.rejects(async () => {
      for await (const _ of transport.stream({
        apiKey: 'k',
        model: { id: 'claude', params: [] },
        sessionId: 'sess-sig',
        prompt: 'new',
        messages: [user('new')],
        tools: [],
        signal: reqController.signal,
      })) {}
    }, { code: 'ABORTED' }),
    1000,
    'stream() hung instead of honouring request.signal abort!',
  );
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 400, `acquire() ignored request.signal during abortSessionContinuations and blocked ${Math.round(elapsed)}ms`);
});

test('Adv-04.4: concurrency races — parallel abortSessionContinuations, duplicate continue(), and identityChanged rebuild vs abort', async t => {
  let execCount = 0;
  let releaseTool;
  let settleFirstStream;
  let disposeCount = 0;

  const sdk = {
    JsonlLocalAgentStore: class {},
    Agent: {
      create: async opts => ({
        agentId: 'agent-race',
        async send() {
          return {
            async *stream() {
              execCount++;
              if (execCount === 1) {
                const res = await opts.local.customTools.work.execute({ v: 1 }, { toolCallId: 'race-t1' });
                // Hold stream open slightly after resume or until signaled
                await new Promise(r => { settleFirstStream = r; setTimeout(r, 20).unref(); });
                yield { type: 'assistant', message: { content: [{ type: 'text', text: res.content[0].text }] } };
              } else {
                yield { type: 'assistant', message: { content: [{ type: 'text', text: 'rebuilt' }] } };
              }
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => { disposeCount++; },
      }),
    },
  };

  const transport = new CursorTransport({ loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => transport.close());

  const m1 = [user('go')];
  const req1 = { apiKey: 'k', model: { id: 'claude', params: [] }, sessionId: 'sess-race', prompt: 'go', messages: m1, tools: [{ name: 'work', parameters: { type: 'object' } }], validate: () => true };
  const ev1 = [];
  for await (const e of transport.stream(req1)) ev1.push(e);
  const token = ev1.find(e => e.type === 'continuation').token;
  const call = ev1.find(e => e.type === 'tool-call');

  // 1) Concurrent continue() with the SAME token: first succeeds, second rejects CONTINUATION_BUSY
  const m2 = [...m1, { role: 'assistant', content: [call] }, { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'ok' }] }];
  const contReq = { ...req1, continuation: token, messages: m2, prompt: 'continue' };
  const p1 = (async () => { const out = []; for await (const e of transport.stream(contReq)) out.push(e); return out; })();
  const p2 = (async () => { const out = []; for await (const e of transport.stream(contReq)) out.push(e); return out; })();

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
  const rejected = [r1, r2].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent continuation call must succeed');
  assert.equal(rejected.length, 1, 'Second concurrent continuation call must be rejected');
  assert.equal(rejected[0].reason.code, 'CONTINUATION_BUSY');

  // 2) Parallel abortSessionContinuations(sessionId) idempotency
  const hungCtrl = new AbortController();
  let hungDisposed = 0;
  transport.continuations.set('tok-par', {
    sessionId: 'sess-par',
    ended: false,
    controller: hungCtrl,
    bridge: { close: () => {} },
    done: delay(30),
    dispose: async () => { hungDisposed++; },
  });
  const [cA, cB, cC] = await Promise.all([
    transport.abortSessionContinuations('sess-par', { timeoutMs: 500 }),
    transport.abortSessionContinuations('sess-par', { timeoutMs: 500 }),
    transport.abortSessionContinuations('sess-par', { timeoutMs: 500 }),
  ]);
  assert.equal(cA + cB + cC, 1, 'Only one parallel abort call should detach the entry');
  assert.equal(hungDisposed, 1);
});
