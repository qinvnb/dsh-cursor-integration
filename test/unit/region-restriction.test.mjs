import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter, toDshFailure } from '../../src/adapter.js';
import { describeCatalogFailure, describeRunFailure, retryBootstrapRequest } from '../../src/network.js';
import { createRequestDiagnostics } from '../../src/request-diagnostics.js';
import { CursorTransport } from '../../src/transport.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const code = 'CURSOR_REGION_RESTRICTED';
const upstream = 'Model not available\nThis model provider is not supported in your region. Visit https://example.com/private for more information.';
const message = (role, text) => ({ role, content: [{ type: 'text', text }] });
const input = { sessionId: 'example', model: 'test', messages: [message('user', 'hello')] };
const request = { ...input, model: { id: 'test' }, apiKey: 'fixture', prompt: 'hello' };

function checkFailure(failure) {
  assert.equal(failure.code, code);
  assert.match(failure.message, /当前地区/);
  assert.match(failure.message, /切换.*模型/);
  assert.doesNotMatch(failure.message, /private|example\.com|Model not available|重试/);
  return true;
}

test('region refusals take priority over auth, quota and transient errors without exposing upstream text', () => {
  for (const error of [
    upstream, { code: 'UNSUPPORTED_REGION' }, { displayInfo: { inferenceRequestErrorType: 'UNSUPPORTED_REGION' } },
    { status: 403, cause: { message: upstream } }, { code: 'ECONNRESET', isRetryable: true, cause: upstream },
    { status: 429, message: '[permission_denied] UNSUPPORTED_REGION' },
    { displayInfo: { detail: 'This model is not available in your region.' } },
  ]) {
    for (const failure of [describeRunFailure(error, 'error'), describeCatalogFailure(error)]) {
      checkFailure(failure);
      assert.equal(failure.meta.isRetryable, false);
      assert.ok(failure.facts.includes('UNSUPPORTED_REGION'));
    }
  }
  checkFailure(toDshFailure('CONTINUATION_FAILED', 'private', code));
});

test('ambiguous availability, plain permission, cancellation and transport errors keep their classes', () => {
  assert.equal(describeRunFailure('Model not available', 'error').code, 'SDK_RUN_FAILED');
  assert.equal(describeRunFailure('Region selection is not supported', 'error').code, 'SDK_RUN_FAILED');
  assert.equal(describeRunFailure({ status: 403 }, 'error').code, 'CURSOR_AUTH_FAILED');
  assert.equal(describeRunFailure({ code: 'ECONNRESET' }, 'error').code, 'CURSOR_CONNECTION_RESET');
  assert.equal(describeRunFailure(upstream, 'cancelled').code, 'ABORTED');
});

test('bootstrap does not repeat a regional denial wrapped in a reset', async () => {
  let calls = 0;
  await assert.rejects(retryBootstrapRequest(async () => {
    calls++;
    throw Object.assign(new Error(upstream), { code: 'ECONNRESET' });
  }, 'catalog'), checkFailure);
  assert.equal(calls, 1);
});

for (const phase of ['create', 'send', 'stream', 'wait']) {
  test('regional denial at ' + phase + ' reaches the chat once, without account failover, cooldown or raw diagnostics', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'cursor-region-'));
    const diagnostics = createRequestDiagnostics({ directory });
    const seen = { creates: 0, sends: 0, reports: 0, failovers: 0 };
    const denial = Object.assign(new Error(upstream), { status: 403, code: 'ECONNRESET' });
    const sdk = { Agent: { create: async () => {
      seen.creates++;
      if (phase === 'create') throw denial;
      return {
        async send() {
          seen.sends++;
          if (phase === 'send') throw denial;
          return {
            async *stream() { if (phase === 'stream') throw denial; },
            async wait() { return { status: 'error', error: { message: upstream } }; },
          };
        },
        async [Symbol.asyncDispose]() {},
      };
    } } };
    const transport = new CursorTransport({ loadSDK: async () => sdk, requestDiagnostics: diagnostics });
    t.after(async () => {
      await transport.close();
      await diagnostics.close();
      await rm(directory, { recursive: true, force: true });
    });
    const Adapter = defineAdapter({
      LlmAdapter, LlmError, transport, profile: () => ({}), retryDelayMs: 0,
      routeAccount: async () => ({ ref: 'a', key: 'fixture', models: [{ id: 'test' }] }),
      reportAccountFailure: () => { seen.reports++; },
      failoverAccount: () => { seen.failovers++; },
    });
    const adapter = new Adapter();
    const events = await Array.fromAsync(adapter.stream(input));
    const finish = events.at(-1);
    assert.equal(finish.reason.kind, 'error');
    checkFailure(finish.reason.failure);
    assert.equal(adapter.providerRetryPolicy().retryableCodes.includes(code), false);
    assert.equal(finish.replayState.response.attempts.length, 1);
    assert.deepEqual(seen, { creates: 1, sends: phase === 'create' ? 0 : 1, reports: 0, failovers: 0 });
    await diagnostics.close();
    const log = await readFile(join(directory, 'request-diagnostics.jsonl'), 'utf8');
    assert.doesNotMatch(log, /private|example\.com|unrecognizedSummary/);
    const result = log.trim().split('\n').map(JSON.parse).find(row => row.event === 'turn_result');
    assert.equal(result.code, code);
    assert.ok(result.facts.includes('UNSUPPORTED_REGION'));
  });
}

test('a regional denial after tool submission stays terminal without replaying the completed tool', async t => {
  let submissions = 0;
  const sdk = { Agent: { create: async options => ({
    send: async () => ({
      async *stream() {
        await options.local.customTools.work.execute({});
        submissions++;
      },
      wait: async () => ({ status: 'error', error: upstream }),
    }),
    async [Symbol.asyncDispose]() {},
  }) } };
  const transport = new CursorTransport({ loadSDK: async () => sdk });
  t.after(() => transport.close());
  const initial = { ...request, tools: [{ name: 'work', parameters: {} }], validate: () => true };
  const events = await Array.fromAsync(transport.stream(initial));
  const call = events.find(e => e.type === 'tool-call');
  const next = { ...initial, continuation: events.find(e => e.type === 'continuation').token,
    messages: [...input.messages, { role: 'assistant', content: [call] },
      { ...message('tool', 'done'), toolCallId: call.id }] };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(Array.fromAsync(transport.stream(next)), error => {
      checkFailure(toDshFailure(error.code, error.message, error.causeCode));
      assert.match(error.message, /工具/);
      return true;
    });
  }
  assert.equal(submissions, 1);
});

test('a region refusal during host execution cannot silently start another run on the same model', async t => {
  const gate = Promise.withResolvers();
  let creates = 0;
  const sdk = { Agent: { create: async options => {
    creates++;
    return {
      send: async () => ({
        async *stream() {
          options.local.customTools.work.execute({}).catch(() => {});
          await gate.promise;
          throw new Error(upstream);
        },
        wait: async () => ({ status: 'finished' }),
      }),
      async [Symbol.asyncDispose]() {},
    };
  } } };
  const transport = new CursorTransport({ loadSDK: async () => sdk });
  t.after(() => transport.close());
  const initial = { ...request, tools: [{ name: 'work', parameters: {} }], validate: () => true };
  const events = await Array.fromAsync(transport.stream(initial));
  const call = events.find(e => e.type === 'tool-call');
  const continuation = events.find(e => e.type === 'continuation').token;
  const session = transport.continuations.get(continuation);
  gate.resolve();
  await session.done;
  const next = { ...initial, continuation, messages: [...input.messages, { role: 'assistant', content: [call] },
    { ...message('tool', 'done'), toolCallId: call.id }] };
  await assert.rejects(Array.fromAsync(transport.stream(next)), checkFailure);
  assert.equal(creates, 1);
});

test('regional refusal on resume preserves the checkpoint without falling back to a fresh send', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cursor-region-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let creates = 0, resumes = 0;
  const agent = {
    agentId: 'test',
    send: async () => ({
      async *stream() { yield { type: 'assistant', message: message('assistant', 'ok') }; },
      wait: async () => ({ status: 'finished' }),
    }),
    async [Symbol.asyncDispose]() {},
  };
  const sdk = wrapMockSdk({ Agent: {
    create: async () => { creates++; return agent; },
    resume: async () => { if (++resumes === 1) throw new Error(upstream); return agent; },
  } });
  async function send(req) {
    const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
    try { return await Array.fromAsync(transport.stream(req)); }
    finally { await transport.close(); }
  }
  await send(request);
  const followup = { ...request, messages: [...input.messages, message('assistant', 'ok'), message('user', 'next')] };
  await assert.rejects(send(followup), checkFailure);
  assert.equal(creates, 1);
  await send(followup);
  assert.equal(resumes, 2);
  assert.equal(creates, 1);
});
