import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { prepareImagePrompt } from '../../src/images.js';
import { defineAdapter, modelSelection, configuredSelection, catalogMetadata } from '../../src/adapter.js';
import { CursorTransport } from '../../src/transport.js';
import { NativeBridge, createHistoryHasher } from '../../src/native.js';
import { createAccountReader } from '../../src/usage/account.js';
import { createLocalReader } from '../../src/usage/local.js';
import { createToolValidator } from '../../src/validation.js';
import { usageFormat } from '../../src/usage/normalize.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

test('prepareImagePrompt enforces bounded concurrency and lazily hydrates historical images on resolveAll', async () => {
  let inFlight = 0, maxInFlight = 0;
  const reads = [];
  const refs = Array.from({ length: 8 }, (_, i) => ({
    attachmentId: 'img-' + i,
    mediaType: 'image/png',
    width: 10,
    height: 10,
  }));
  const messages = [
    { role: 'user', content: refs.slice(0, 6).map(attachment => ({ type: 'image', attachment })) },
    msg('assistant', 'seen'),
    { role: 'user', content: refs.slice(6).map(attachment => ({ type: 'image', attachment })) },
  ];
  const services = {
    attachments: {
      async readImage(ref) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        reads.push(ref.attachmentId);
        await new Promise(r => setTimeout(r, 15));
        inFlight--;
        return { data: Buffer.from('bytes-' + ref.attachmentId) };
      },
    },
    offloadedImageText: () => '[offloaded]',
  };
  // Eagerly resolve only messages at index >= 2 (the follow-up user turn).
  const prepared = await prepareImagePrompt({ messages }, services, { eagerFromIndex: 2, concurrency: 3 });
  assert.deepEqual(reads.sort(), ['img-6', 'img-7']);
  assert.equal(prepared.images[0], undefined);
  assert.equal(prepared.images[6].data, Buffer.from('bytes-img-6').toString('base64'));
  assert.equal(prepared.transportMessages[2].content[0].sdkData.data, Buffer.from('bytes-img-6').toString('base64'));

  // resolveAll hydrates the remaining 6 historical images with concurrency capped at 3.
  await prepared.resolveAll();
  assert.equal(reads.length, 8);
  assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `Expected maxInFlight in [2,3], got ${maxInFlight}`);
  for (let i = 0; i < 8; i++) {
    assert.equal(prepared.images[i].data, Buffer.from('bytes-img-' + i).toString('base64'));
  }
  // Second resolveAll is a no-op.
  await prepared.resolveAll();
  assert.equal(reads.length, 8);
});

test('adapter skips historical image reads on native_reuse but hydrates them cleanly on semantic_rebuild fallback', async () => {
  const readsById = new Map();
  const sentPrompts = [];
  const catalog = [{ id: 'test', parameters: [{ id: 'context', values: [{ value: '32k' }] }], variants: [] }];
  let creates = 0;
  const sdk = wrapMockSdk({
    Agent: {
      create: async () => ({
        agentId: 'agent-lazy-img-' + (++creates),
        send: async prompt => {
          sentPrompts.push(prompt);
          return {
            supports: () => false,
            status: 'running',
            async *stream() {
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'reply-' + sentPrompts.length }] } };
            },
            wait: async () => ({ status: 'finished', result: 'reply-' + sentPrompts.length }),
          };
        },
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
    routeAccount: async () => ({ ref: 'acct-1', key: 'fake-key', models: catalog, assertCurrent() {} }),
    attachments: () => ({
      async readImage(ref) {
        readsById.set(ref.attachmentId, (readsById.get(ref.attachmentId) ?? 0) + 1);
        return { data: Buffer.from('img-data-' + ref.attachmentId) };
      },
    }),
    offloadedImageText: () => '[offloaded]',
  });
  const adapter = new Adapter();
  const img1 = { attachmentId: 'hist-1', mediaType: 'image/png', width: 20, height: 20 };
  const img2 = { attachmentId: 'follow-2', mediaType: 'image/png', width: 20, height: 20 };
  try {
    // Turn 1 (fresh): reads hist-1 once.
    const m1 = [{ role: 'user', content: [{ type: 'text', text: 'turn 1' }, { type: 'image', attachment: img1 }] }];
    const e1 = [];
    for await (const e of adapter.stream({ model: 'test', sessionId: 'sess-lazy-img', messages: m1 })) e1.push(e);
    const r1 = e1.find(e => e.type === 'finish').replayState.response;
    assert.equal(readsById.get('hist-1'), 1);

    // Turn 2 (native_reuse): reads ONLY follow-2, does NOT re-read hist-1!
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'reply-1' }], source: { replayState: { response: r1 } } },
      { role: 'user', content: [{ type: 'text', text: 'turn 2' }, { type: 'image', attachment: img2 }] },
    ];
    const e2 = [];
    for await (const e of adapter.stream({ model: 'test', sessionId: 'sess-lazy-img', messages: m2 })) e2.push(e);
    const r2 = e2.find(e => e.type === 'finish').replayState.response;
    assert.equal(creates, 1);
    assert.equal(readsById.get('hist-1'), 1, 'Historical image must NOT be re-read on native_reuse');
    assert.equal(readsById.get('follow-2'), 1);
    assert.equal(sentPrompts[1].images.length, 1);
    assert.equal(sentPrompts[1].images[0].data, Buffer.from('img-data-follow-2').toString('base64'));

    // Turn 3 (forced semantic_rebuild via system prompt change): lazily hydrates hist-1 and follow-2!
    const m3 = [
      ...m2,
      { role: 'assistant', content: [{ type: 'text', text: 'reply-2' }], source: { replayState: { response: r2 } } },
      msg('user', 'turn 3 after system change'),
    ];
    const e3 = [];
    for await (const e of adapter.stream({ model: 'test', sessionId: 'sess-lazy-img', system: 'changed system prompt', messages: m3 })) e3.push(e);
    assert.equal(creates, 2);
    assert.equal(readsById.get('hist-1'), 2, 'Semantic rebuild must lazily hydrate historical image hist-1');
    assert.equal(readsById.get('follow-2'), 2, 'Semantic rebuild must lazily hydrate historical image follow-2');
    assert.equal(sentPrompts[2].images.length, 2);
    assert.equal(sentPrompts[2].images[0].data, Buffer.from('img-data-hist-1').toString('base64'));
    assert.equal(sentPrompts[2].images[1].data, Buffer.from('img-data-follow-2').toString('base64'));
  } finally {
    await transport.close();
  }
});

test('NativeBridge.isAllowedToolName prebuilt index matches mcp, exact, custom-user-tools prefix, and __ suffix', () => {
  const bridge = new NativeBridge([{ name: 'run_code', parameters: { type: 'object' } }], () => true, () => {});
  assert.equal(bridge.isAllowedToolName('mcp'), true);
  assert.equal(bridge.isAllowedToolName('run_code'), true);
  assert.equal(bridge.isAllowedToolName('custom-user-tools-run_code'), true);
  assert.equal(bridge.isAllowedToolName('mcp__custom__run_code'), true);
  assert.equal(bridge.isAllowedToolName('other_tool'), false);
  assert.equal(bridge.isAllowedToolName(null), false);
  bridge.setTools([]);
  assert.equal(bridge.isAllowedToolName('mcp'), false);
  assert.equal(bridge.isAllowedToolName('run_code'), false);
  bridge.close();
});

test('request-scoped historyHasher exposes sourceMessages and avoids recomputation across probe and acquire', () => {
  const messages = [msg('user', 'hello'), msg('assistant', 'world'), msg('user', 'next')];
  const hasher = createHistoryHasher(messages);
  assert.equal(hasher.sourceMessages, messages);
  const h1 = hasher.hashPrefix(2);
  const h2 = hasher.hashPrefix(2);
  assert.equal(h1, h2);
});

test('static catalog normalization cache produces consistent results across repeated modelSelection and configuredSelection calls', () => {
  const models = [
    {
      id: 'claude-4.5-sonnet',
      displayName: 'Claude 4.5 Sonnet',
      aliases: ['sonnet'],
      parameters: [
        { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
        { id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'high' }] },
        { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] },
      ],
      variants: [
        { isDefault: true, isMaxMode: false, params: [{ id: 'context', value: '200k' }, { id: 'reasoning_effort', value: 'low' }, { id: 'fast', value: 'false' }] },
        { isDefault: false, isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'true' }] },
      ],
    },
  ];
  const meta = catalogMetadata(models[0]);
  assert.equal(meta.maxContext, 1000000);
  assert.equal(meta.fastSupported, true);
  assert.equal(meta.maxModeSupported, true);
  assert.equal(meta.reasoning.defaultEffort, 'low');
  const s1 = modelSelection('sonnet', models, 'high', true, 500000);
  const s2 = modelSelection('sonnet', models, 'high', true, 500000);
  assert.deepEqual(s1, s2);
  assert.equal(s1.id, 'claude-4.5-sonnet');
  assert.equal(s1.maxMode, true);
  const c1 = configuredSelection('sonnet', models, { contextWindow: 200000 }, 'low');
  assert.equal(c1.capacity, 200000);
  assert.equal(c1.aliased, true);
});

test('createAccountReader remembers proxy route, skips duplicate retry on 401/429, resets on key change, and re-probes direct after interval', async () => {
  let clock = 1000;
  let currentKey = 'key-a';
  let directFails = true;
  let httpStatus = 200;
  const routes = [];
  const reader = createAccountReader({
    credential: async () => currentKey,
    proxyUrl: 'http://127.0.0.1:7890',
    now: () => clock,
    directProbeIntervalMs: 60000,
    fetchImpl: async (url, opts) => {
      const viaProxy = opts.dispatcher?.constructor?.name === 'ProxyAgent';
      routes.push(viaProxy ? 'proxy' : 'direct');
      if (!viaProxy && directFails) throw new Error('ECONNREFUSED');
      if (httpStatus !== 200) {
        return { ok: false, status: httpStatus, body: { cancel: async () => {} } };
      }
      if (url.includes('exchange_user_api_key')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'tok-' + currentKey }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({ individualUsage: { plan: { autoPercentUsed: 10, apiPercentUsed: 20 } } }),
      };
    },
  });
  try {
    // 1. First poll: direct fails -> falls back to proxy on exchange; usage-summary goes directly to proxy!
    const r1 = await reader.get();
    assert.equal(r1.status, 'ready');
    assert.deepEqual(routes, ['direct', 'proxy', 'proxy']);

    // 2. Second poll within probe interval: goes directly to proxy with zero direct timeout wait.
    routes.length = 0;
    clock += 10000;
    const r2 = await reader.get();
    assert.equal(r2.status, 'ready');
    assert.deepEqual(routes, ['proxy']);

    // 3. HTTP 429 must NOT trigger a duplicate fallback request on the alternate route.
    routes.length = 0;
    httpStatus = 429;
    const r3 = await reader.get();
    assert.equal(r3.status, 'error');
    assert.deepEqual(routes, ['proxy']);

    // 4. Key change resets route memory back to direct first.
    routes.length = 0;
    httpStatus = 200;
    currentKey = 'key-b';
    const r4 = await reader.get();
    assert.equal(r4.status, 'ready');
    assert.deepEqual(routes, ['direct', 'proxy', 'proxy']);

    // 5. After directProbeIntervalMs elapses and direct recovers, switches back to direct.
    routes.length = 0;
    directFails = false;
    clock += 61000;
    const r5 = await reader.get();
    assert.equal(r5.status, 'ready');
    assert.deepEqual(routes, ['direct']);
  } finally {
    await reader.close();
  }
});

test('createLocalReader scans uncached sessions with bounded concurrency and preserves error accounting', async () => {
  let inFlight = 0, maxInFlight = 0;
  const records = Array.from({ length: 10 }, (_, i) => ({ header: { id: 's-' + i, updatedAt: 1000 + i } }));
  const query = {
    listSessions: async () => records,
    readSession: async id => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 15));
      inFlight--;
      if (id === 's-4') throw new Error('corrupt session');
      return {
        events: [
          { type: 'request/header', time: 1000, data: { header: { config: { provider: 'cursor', model: 'test' } } } },
          {
            type: 'assistant/message',
            time: 2000,
            data: {
              usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
              stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { usageFormat } } } }],
            },
          },
        ],
      };
    },
  };
  const reader = createLocalReader(query, () => 5000, { concurrency: 3 });
  const stats = await reader.get();
  assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `Expected maxInFlight in [2,3], got ${maxInFlight}`);
  assert.equal(stats.scannedSessions, 9);
  assert.equal(stats.skippedSessions, 1);
  assert.equal(stats.all.calls, 9);
  assert.equal(stats.all.totalTokens, 135);
});

test('createToolValidator compiles from detached schema clones (immune to in-place mutation) and evicts via LRU', () => {
  const validate = createToolValidator(Ajv, { maxEntries: 3 });
  const mutable = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  assert.equal(validate(mutable, { a: 'hello' }), true);
  assert.equal(validate(mutable, { a: 42 }), false);

  // Mutate the exact same schema object reference in place: must NOT serve stale Ajv validator!
  mutable.properties.a.type = 'number';
  assert.equal(validate(mutable, { a: 42 }), true);
  assert.equal(validate(mutable, { a: 'hello' }), false);

  // LRU eviction works smoothly past maxEntries without breaking validation.
  for (let i = 0; i < 6; i++) {
    const s = { type: 'object', properties: { ['k' + i]: { type: 'number' } }, required: ['k' + i] };
    assert.equal(validate(s, { ['k' + i]: i }), true);
    assert.equal(validate(s, { ['k' + i]: 'bad' }), false);
  }
});
