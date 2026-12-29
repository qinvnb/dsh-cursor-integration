import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileProgress } from '../../src/file-progress.js';
import { createRequestDiagnostics } from '../../src/request-diagnostics.js';
import { RuntimeSession } from '../../src/runtime.js';
import { CursorTransport } from '../../src/transport.js';

function schema(name, ...required) {
  return { name, parameters: { type: 'object', required, properties: Object.fromEntries(
    required.map(field => [field, { type: 'string' }])) } };
}
const write = schema('write', 'file_path', 'content');
const edit = schema('edit', 'file_path', 'old_string', 'new_string');
const tools = [write, edit, schema('other', 'file_path', 'content')];
const delta = (callId, toolName, text, type = 'partial-tool-call') => ({
  type, callId, modelCallId: 'private-model-call',
  toolCall: { type: 'mcp', args: {
    providerIdentifier: 'custom-user-tools', toolName,
    args: { file_path: 'private-path', [toolName === 'write' ? 'content' : 'new_string']: text },
  } },
});
const bridge = () => ({ tools, sdkCalls: new Map(), stats: {} });

test('file progress counts observed partials separately from text growth and bounds sampling', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const tracker = createFileProgress(bridge());
  const samples = [];
  const sink = { fileProgress: fields => samples.push(fields) };
  const content = 'private-content'.repeat(20480);
  const partial = delta('private-id', 'write', content);
  // A partial may be the first event. Logging must never stringify the payload.
  partial.toolCall.args.args.toJSON = () => assert.fail('serialized partial');
  tracker.onDelta(partial, sink);
  now = 9000;
  tracker.onDelta(delta('private-id', 'write', '', 'tool-call-started'), sink);
  assert.equal(samples.length, 0);
  now = 10000;
  for (let i = 0; i < 1000; i++) tracker.onDelta(partial, sink);
  now = 11000;
  assert.equal(samples.length, 1);
  assert.deepEqual(tracker.snapshot(), {
    pending: 1, dispatched: 0, confirmed: 0, failed: 0, remaining: 0, rejected: 0, partialUpdates: 1001,
    maxGenerationMs: 11000, lastUpdateAgeMs: 1000, lastGrowthAgeMs: 11000,
  });
  now = 12000;
  tracker.onDelta(delta('private-id', 'write', content + '!'), sink);
  assert.equal(tracker.snapshot().lastGrowthAgeMs, 0);
  for (let i = 0; i < 60; i++) {
    now += 20000;
    tracker.onDelta(partial, sink);
  }
  assert.equal(samples.length, 30);
  assert.doesNotMatch(JSON.stringify(samples), /private/);
});

test('retries keep interrupted generations only until replay or replacement can be identified', t => {
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const tracker = createFileProgress(bridge());
  tracker.onDelta(delta('first', 'write', 'w'));
  tracker.onRetry();
  assert.equal(tracker.snapshot().pending, 1);
  now += 1500;
  tracker.onDelta(delta('first', 'write', 'wr'));
  assert.equal(tracker.snapshot().maxGenerationMs, 1500);
  tracker.onRetry();
  now += 300;
  tracker.onDelta(delta('replacement', 'edit', 'e'));
  tracker.onDelta(delta('first', 'write', 'late'));
  tracker.onDelta(delta('replacement', 'write', 'wrong tool'));
  tracker.onDelta(delta('wrong', 'edit', undefined, 'tool-call-completed'));
  assert.equal(tracker.snapshot().pending, 1);
  assert.equal(tracker.snapshot().partialUpdates, 3);
  tracker.onBridge({ type: 'tool-call', name: 'edit' });
  assert.equal(tracker.snapshot().pending, 0);
  assert.equal(tracker.snapshot().maxGenerationMs, 1800);
  tracker.onDelta(delta('later', 'write', 'a'));
  tracker.onDelta({ type: 'model-call-completed', modelCallId: 'different' });
  assert.equal(tracker.snapshot().pending, 1);
  tracker.onDelta({ type: 'model-call-completed', modelCallId: 'private-model-call' });
  assert.equal(tracker.snapshot().pending, 0);
});

test('tracker ignores unrelated MCP providers, native channels, absent DSH schemas and settled callbacks', () => {
  assert.equal(createFileProgress({ tools: [schema('write', 'target', 'content')] }), undefined);
  const fake = bridge();
  fake.sdkCalls.set('settled', {});
  const tracker = createFileProgress(fake);
  const other = delta('ref', 'write', 'private');
  other.toolCall.args.providerIdentifier = 'other';
  for (const update of [
    other, delta('settled', 'write'), delta('x', 'other'), delta('', 'edit'),
    { type: 'partial-tool-call', callId: 'x', toolCall: { type: 'write', args: {} } },
  ]) tracker.onDelta(update);
  assert.equal(tracker.snapshot(), undefined);
  tracker.onDelta(delta('x', 'edit', 'new'));
  tracker.onDelta(delta('x', 'edit', undefined, 'tool-call-completed'));
  tracker.onDelta(delta('x', 'edit', 'stale'));
  assert.equal(tracker.snapshot().pending, 0);
  assert.equal(tracker.snapshot().partialUpdates, 1);
  assert.equal(tracker.snapshot().confirmed, 0);
});

test('parallel file calls count validation, deduplication and host confirmations independently across handoffs', async t => {
  const transport = new CursorTransport();
  const session = new RuntimeSession(transport, {
    tools, messages: [], model: { id: 'mock' }, validate: (_schema, args) => !args.invalid,
  });
  t.after(async () => { session.controller.abort(); await transport.close(); });
  session.produce = async () => {};
  session.launch();
  await session.done;
  const send = session.buildSendOptions();
  const emit = update => send.onDelta({ update });
  emit(delta('one', 'write', '<html>'));
  emit(delta('two', 'edit', 'sample'));
  emit(delta('three', 'write', 'invalid'));
  const { write: w, edit: e } = session.bridge.customTools;
  const writeArgs = { file_path: 'private-path', content: '<!-- DSH_PENDING_PRIVATE -->' };
  const calls = [
    w.execute(writeArgs, { toolCallId: 'one' }),
    w.execute(writeArgs, { toolCallId: 'one' }),
    e.execute({ file_path: 'other', old_string: 'a', new_string: 'b' }, { toolCallId: 'two' }),
  ];
  assert.equal((await w.execute({ invalid: true }, { toolCallId: 'three' })).isError, true);
  emit(delta('one', 'write', 'late replay'));
  const summary = () => session.buildTurnSummary({}, {}, performance.now(), 'finished').fileProgress;
  assert.equal(summary().pending, 0);
  assert.equal(summary().dispatched, 2);
  assert.equal(summary().rejected, 1);
  assert.equal(summary().confirmed, 0);
  const emitted = session.queue.filter(e => e.type === 'tool-call');
  session.beginStep();
  session.bridge.resume([
    { role: 'assistant', content: emitted },
    ...emitted.map((call, i) => ({ role: 'tool', toolCallId: call.id, isError: i === 1, content: [] })),
  ]);
  await Promise.all(calls);
  assert.equal(summary().confirmed, 1);
  assert.equal(summary().failed, 1);
  assert.equal(summary().remaining, 1);
  session.launch();
  await session.done;
  emit(delta('stale', 'write', 'old run'));
  assert.equal(summary(), undefined);
  const single = w.execute(writeArgs, { toolCallId: 'no-delta' });
  assert.equal(summary().dispatched, 1);
  assert.equal(summary().confirmed, 0);
  session.bridge.close();
  await assert.rejects(single, { code: 'ABORTED' });
});

test('interrupted file generation appears in turn diagnostics without names, arguments, identifiers or paths', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cursor-file-progress-'));
  const diagnostics = createRequestDiagnostics({ directory });
  const sdk = { Agent: { create: async () => ({
    send: async (_text, opts) => ({
      async *stream() {
        opts.onDelta({ update: delta('private-id', 'write', 'private-content') });
        opts.local.onConnectionStateChange({ state: 'reconnecting', attempt: 1 });
        opts.local.onConnectionStateChange({ state: 'connected' });
        opts.onDelta({ update: delta('private-id', 'write', 'private-content') });
        opts.local.onConnectionStateChange({ state: 'reconnecting', attempt: 2 });
      },
      wait: async () => ({ status: 'finished' }),
    }),
    async [Symbol.asyncDispose]() {},
  }) } };
  const transport = new CursorTransport({ loadSDK: async () => sdk, requestDiagnostics: diagnostics });
  t.after(async () => { await transport.close(); await diagnostics.close(); await rm(directory, { recursive: true, force: true }); });
  await assert.rejects(Array.fromAsync(transport.stream({
    sessionId: 'private-session', model: { id: 'mock' }, apiKey: 'private-key', prompt: 'private-prompt',
    tools, messages: [], validate: () => true,
  })), { code: 'CURSOR_RETRY_EXHAUSTED' });
  await transport.close();
  await diagnostics.run('private', 'direct', turn => {
    turn.fileProgress({ pending: 4, raw: 'private-payload', rejected: -1, confirmed: 'private' });
    turn.result('finished', 'wait', {}, { status: 'finished' }, undefined, undefined, {
      fileProgress: { maxGenerationMs: 9000, remaining: 3, dispatched: 1.5, callId: 'private-id' },
    });
  });
  await diagnostics.close();
  const raw = await readFile(join(directory, 'request-diagnostics.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /private|callId|payload/);
  const rows = raw.trim().split('\n').map(JSON.parse);
  const failed = rows.find(row => row.event === 'turn_result' && row.status === 'error');
  assert.equal(failed.fileProgress.pending, 1);
  assert.equal(failed.fileProgress.partialUpdates, 2);
  assert.equal(failed.fileProgress.dispatched, 0);
  assert.equal(failed.fileProgress.confirmed, 0);
  assert.deepEqual(rows.at(-1).fileProgress, { maxGenerationMs: 9000, remaining: 3 });
  assert.equal(rows.at(-2).pending, 4);
  assert.equal(rows.at(-2).rejected, undefined);
});
