import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentNotFoundError, UnknownAgentError } from '@cursor/sdk';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { createPool } from '../../src/pool.js';
import { CursorTransport } from '../../src/transport.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const catalog = [{
  id: 'model', parameters: [{ id: 'context', values: [{ value: '8k' }, { value: '64k' }] }], variants: [],
}];
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text, finish) => ({
  role: 'assistant', content: [{ type: 'text', text }], ...(finish ? { source: { replayState: finish.replayState } } : {}),
});
const textEvent = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const finished = async () => ({ id: 'run', status: 'finished' });
const account = { ref: 'a', key: 'test-key', models: catalog };

function adapterFor(transport, overrides = {}) {
  const Adapter = defineAdapter({
    LlmAdapter, LlmError, transport, profile: () => ({}), routeAccount: async () => account,
    plannedAccount: () => account.ref, validate: () => true, retryDelayMs: 0, ...overrides,
  });
  return new Adapter();
}

async function collect(adapter, messages, options = {}) {
  const events = [];
  for await (const event of adapter.stream({ model: 'model', sessionId: 'session', messages, ...options })) events.push(event);
  return events;
}

function gate() {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  return { entered, enter, wait, release };
}

function textSdk(send, create = () => {}) {
  return wrapMockSdk({
    Agent: { create: async options => {
      await create(options);
      return {
        agentId: 'agent',
        async send(prompt) {
          send(prompt);
          return { async *stream() { yield textEvent('ok'); }, wait: finished };
        },
        async [Symbol.asyncDispose]() {},
      };
    } },
  });
}

test('a turn delayed before routing cannot overwrite the newer binding or idle state', async t => {
  const credentials = gate();
  let resolveCount = 0;
  const pool = createPool({
    accounts: { list: () => [{ id: 'a', active: true }] }, catalog: async () => catalog,
    resolve: async () => {
      if (++resolveCount === 1) {
        credentials.enter();
        await credentials.wait;
      }
      return account.key;
    },
  });
  const sends = [];
  const transport = new CursorTransport({ loadSDK: async () => ({
    ...textSdk(prompt => sends.push(prompt)), Cursor: { models: { list: async () => catalog } },
  }) });
  t.after(async () => { credentials.release(); pool.close(); await transport.close(); });
  const adapter = adapterFor(transport, { routeAccount: pool.route, plannedAccount: pool.plannedRef });
  const first = collect(adapter, [user('older')]);
  await credentials.entered;
  const second = await collect(adapter, [user('newer')]);
  const idle = transport.idle.get('session');
  const binding = pool.session('session');
  credentials.release();
  assert.equal((await first).at(-1).reason.kind, 'aborted');
  assert.equal(second.at(-1).reason.kind, 'stop');
  assert.ok(idle);
  assert.equal(transport.idle.get('session'), idle);
  assert.equal(pool.session('session'), binding);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /newer/);
});

test('routing fails closed after repeated selection changes and removal of a pinned credential', async () => {
  let rows = [{ id: 'a', active: true }, { id: 'b' }];
  let changed = 0;
  const pool = createPool({
    accounts: { list: () => rows }, catalog: async () => catalog,
    resolve: async ref => {
      changed++;
      pool.choose(ref === 'a' ? 'b' : 'a');
      return 'captured-' + ref;
    },
  });
  await assert.rejects(pool.route('model', undefined, undefined, false, 'churn'), { code: 'ACCOUNT_ROUTE_CHANGED' });
  assert.equal(changed, 3);
  assert.equal(pool.session('churn'), undefined);
  pool.close();

  const credentials = gate();
  const pinned = createPool({
    accounts: { list: () => rows }, catalog: async () => catalog,
    resolve: async () => { credentials.enter(); await credentials.wait; return account.key; },
  });
  const resolving = pinned.route('model', undefined, 'a', false, 'handoff');
  await credentials.entered;
  rows = rows.filter(row => row.id !== 'a');
  credentials.release();
  await assert.rejects(resolving, { code: 'MISSING_CREDENTIAL' });
  assert.equal(pinned.session('handoff'), undefined);
  pinned.close();
});

test('account authorization is checked again after SDK Agent.create and before send', async t => {
  let rows = [{ id: 'a', active: true }];
  const creating = gate();
  const pool = createPool({
    accounts: { list: () => rows, all: async () => ({ accounts: rows.map(row => ({ ...row, account: { status: 'pending' } })) }) },
    resolve: async () => account.key, catalog: async () => catalog,
  });
  await pool.refresh();
  let sends = 0;
  const sdk = textSdk(() => sends++, async () => { creating.enter(); await creating.wait; });
  const transport = new CursorTransport({ loadSDK: async () => sdk });
  t.after(async () => { creating.release(); pool.close(); await transport.close(); });
  const request = collect(adapterFor(transport, { routeAccount: pool.route }), [user('start')]);
  await creating.entered;
  rows = [];
  creating.release();
  const result = (await request).at(-1);
  assert.equal(result.reason.failure.code, 'MISSING_CREDENTIAL');
  assert.equal(sends, 0);
  assert.equal(transport.idle.size, 0);
});

test('a catalog window change on the same account forces a new budget check', async t => {
  const creating = gate();
  const rows = [{ id: 'a', active: true, account: { status: 'pending' } }];
  let models = catalog;
  const pool = createPool({
    accounts: { list: () => rows, all: async () => ({ accounts: rows }) },
    resolve: async () => account.key, catalog: async () => models,
  });
  await pool.refresh();
  let creates = 0;
  let sends = 0;
  const sdk = textSdk(() => sends++, async () => {
    if (++creates === 1) { creating.enter(); await creating.wait; }
  });
  const transport = new CursorTransport({ loadSDK: async () => sdk });
  t.after(async () => { creating.release(); pool.close(); await transport.close(); });
  const request = collect(adapterFor(transport, { routeAccount: pool.route }), [user('中'.repeat(18000))]);
  await creating.entered;
  models = [{ ...catalog[0], parameters: [{ id: 'context', values: [{ value: '8k' }] }] }];
  await pool.refresh();
  creating.release();
  assert.equal((await request).at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(creates, 1);
  assert.equal(sends, 0);
});

test('small-window rebuild prices the escaped prompt and effective explicit system instructions', async t => {
  let creates = 0;
  const sends = [];
  const transport = new CursorTransport({ loadSDK: async () => textSdk(prompt => sends.push(prompt), () => creates++) });
  t.after(() => transport.close());
  const adapter = adapterFor(transport);
  const cases = [
    { messages: [user('<message>'.repeat(2680)), assistant('ack'), user('update')] },
    { messages: [{ ...user('short'), role: 'system' }, user('go')], system: '中文'.repeat(10000) },
  ];
  for (const { messages, system } of cases) {
    const events = await collect(adapter, messages, { model: 'model@context=8k', system });
    assert.equal(events.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  }
  assert.equal(creates, 0);
  assert.equal(sends.length, 0);
  const control = await collect(adapter, [user('<message>short</message>')], { model: 'model@context=8k' });
  assert.equal(control.at(-1).reason.kind, 'stop');
  assert.equal(creates, 1);
  assert.match(sends[0], /&lt;message>/);
});

test('an overflowing continuation retains its handoff for a larger-window retry', async t => {
  let agents = 0;
  let toolCalls = 0;
  let nativeResults = 0;
  let recoveryPrompt;
  const transport = new CursorTransport({
    loadSDK: async () => ({
      JsonlLocalAgentStore: class {},
      Agent: { create: async options => {
        const first = ++agents === 1;
        return {
          agentId: String(agents),
          async send(prompt) {
            if (!first) recoveryPrompt = prompt;
            return {
              async *stream() {
                if (first) {
                  toolCalls++;
                  await options.local.customTools.work.execute({}, { toolCallId: 'work' });
                  nativeResults++;
                }
                yield textEvent('ok');
              },
              wait: finished,
            };
          },
          async [Symbol.asyncDispose]() {},
        };
      } },
    }),
  });
  t.after(() => transport.close());
  const adapter = adapterFor(transport);
  const tools = [{ name: 'work', parameters: { type: 'object' } }];
  const first = await collect(adapter, [user('run tool')], { model: 'model@context=8k', tools });
  const { replayState } = first.at(-1);
  const call = first.find(event => event.type === 'block-end' && event.block.type === 'tool-call').block;
  const token = replayState.response.continuation;
  const complete = [
    user('run tool'), { role: 'assistant', content: [call], source: { replayState } },
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: '中'.repeat(18000) }] },
  ];
  const overflow = await collect(adapter, complete, { model: 'model@context=8k', tools, system: 'changed' });
  assert.equal(overflow.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(agents, 1);
  assert.equal(transport.hasActiveContinuation('session', token), true);
  const recovered = await collect(adapter, complete, { model: 'model@context=64k', tools, system: 'changed' });
  assert.equal(recovered.at(-1).reason.kind, 'stop');
  assert.equal(agents, 2);
  assert.equal(toolCalls, 1);
  assert.equal(nativeResults, 0);
  assert.match(recoveryPrompt, /Persisted tool results.*authoritative/);
  assert.equal(transport.hasActiveContinuation('session', token), false);
});

test('native recovery distinguishes SDK error contracts and preserves already-reported usage', async t => {
  const scenarios = [
    ['generic unknown', () => { throw new UnknownAgentError('unclassified error', { isRetryable: false }); }, finished, 'SERVER'],
    ['thrown not-found', () => { throw new AgentNotFoundError('agent missing'); }, finished, undefined],
    ['terminal not-found', () => {}, async () => ({ id: 'run', status: 'error', error: { code: 'agent_not_found', message: 'agent missing' } }), undefined],
    ['usage before rate limit', () => ({ type: 'usage', usage: { inputTokens: 10000, outputTokens: 5 } }),
      async () => ({ id: 'run', status: 'error', error: { code: 'resource_exhausted', message: 'rate limit' } }), 'RATE_LIMIT'],
    ['usage in failed wait', () => {}, async () => ({
      id: 'run', status: 'error', error: { code: 'agent_not_found', message: 'agent missing' },
      usage: { inputTokens: 10000, outputTokens: 5 },
    }), 'SERVER'],
  ];
  for (const [name, beforeWait, wait, failure] of scenarios) {
    await t.test(name, async st => {
      let creates = 0;
      let sends = 0;
      let failovers = 0;
      const transport = new CursorTransport({
        loadSDK: async () => wrapMockSdk({
          Agent: { create: async () => ({
            agentId: String(++creates),
            async send() {
              const simulateFailure = ++sends === 2;
              return {
                async *stream() {
                  if (!simulateFailure) yield textEvent('ok');
                  else {
                    const event = beforeWait();
                    if (event) yield event;
                  }
                },
                wait: simulateFailure ? wait : finished,
              };
            },
            async [Symbol.asyncDispose]() {},
          }) },
        }),
      });
      st.after(() => transport.close());
      const adapter = adapterFor(transport, {
        failoverAccount: async () => { failovers++; return { ...account, ref: 'b', key: 'alternate' }; },
      });
      const original = [user('first')];
      const first = await collect(adapter, original);
      const second = await collect(adapter, [...original, assistant('ok', first.at(-1)), user('next')]);
      if (failure) {
        assert.equal(second.at(-1).reason.failure.code, failure);
        assert.equal(creates, 1);
        assert.equal(sends, 2);
      } else {
        assert.equal(second.at(-1).reason.kind, 'stop');
        assert.equal(creates, 2);
        assert.equal(sends, 3);
      }
      assert.equal(failovers, 0);
      const usage = second.filter(event => event.type === 'usage');
      assert.equal(usage.length, name.startsWith('usage') ? 1 : 0);
      if (usage.length) assert.equal(usage[0].usage.inputTokens, 10000);
    });
  }
});

test('a disk-resumed Agent that reports terminal not-found reroutes before sending a rebuild', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lifecycle-checkpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = new CursorTransport({ checkpointRoot: root, loadSDK: async () => textSdk(() => {}) });
  const first = await collect(adapterFor(original), [user('first')]);
  await original.close();
  let resumed = 0;
  let created = 0;
  const rebuilt = [];
  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => {
    const sdk = textSdk(prompt => rebuilt.push(prompt), () => created++);
    sdk.Agent.resume = async () => {
      resumed++;
      return {
        agentId: 'agent',
        async send() {
          return {
            async *stream() {},
            wait: async () => ({ id: 'run', status: 'error', error: { code: 'agent_not_found', message: 'missing' } }),
          };
        },
        async [Symbol.asyncDispose]() {},
      };
    };
    return sdk;
  } });
  t.after(() => transport.close());
  const second = await collect(adapterFor(transport), [user('first'), assistant('ok', first.at(-1)), user('next')]);
  assert.equal(second.at(-1).reason.kind, 'stop');
  assert.equal(resumed, 1);
  assert.equal(created, 1);
  assert.equal(rebuilt.length, 1);
  assert.match(rebuilt[0], /first/);
  await transport.close();
});
