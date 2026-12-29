import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { createRequestDiagnostics } from '../../src/request-diagnostics.js';
import { CursorTransport } from '../../src/transport.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const file = '/private-workspace/private-report.html';
const marker = '<!-- DSH_PENDING_HEADER -->';
const skeleton = { file_path: file, content: '<html><body>' + marker + '</body></html>' };
const patch = { file_path: file, old_string: marker, new_string: '<header>private-heading</header>' };
const privateValues = /private-|DSH_PENDING_HEADER|<html>|<header>/;
const tool = (name, required) => ({
  name, description: 'DSH ' + name,
  parameters: { type: 'object', required, properties: Object.fromEntries(required.map(k => [k, { type: 'string' }])) },
});
const tools = [tool('write', ['file_path', 'content']), tool('edit', ['file_path', 'old_string', 'new_string'])];
const message = (role, text) => ({ role, content: [{ type: 'text', text }] });

async function fixture(t, stream) {
  const directory = await mkdtemp(join(tmpdir(), 'cursor-file-flow-'));
  const diagnostics = createRequestDiagnostics({ directory });
  const state = { sends: 0, paths: [], prompts: [], faults: [], messages: [message('user', 'private-task')] };
  const sdk = wrapMockSdk({ Agent: { create: async () => ({
    async send(prompt, options) {
      state.sends++;
      state.prompts.push(prompt);
      return {
        stream: () => stream(options),
        wait: async () => ({ status: 'finished', result: 'done' }),
      };
    },
    async [Symbol.asyncDispose]() {},
  }) } });
  class ObservedTransport extends CursorTransport {
    async *stream(request) {
      try { yield* super.stream(request); }
      catch (error) { state.faults.push(error); throw error; }
    }
  }
  const transport = new ObservedTransport({
    requestDiagnostics: diagnostics, loadSDK: async () => sdk, maxNoProgressStreamRetries: 1,
    onPath: (_, label) => state.paths.push(label),
  });
  t.after(async () => {
    await transport.close();
    await diagnostics.close();
    await rm(directory, { recursive: true, force: true });
  });
  const Adapter = defineAdapter({
    LlmAdapter, LlmError, transport, profile: () => ({}), retryDelayMs: 0, validate: () => true,
    routeAccount: async () => ({ ref: 'account-a', key: 'private-key', models: [{ id: 'test' }] }),
  });
  const adapter = new Adapter();
  state.step = async () => {
    const request = { sessionId: 'private-session', model: 'test', tools, messages: [...state.messages] };
    const copy = structuredClone(request);
    const events = await Array.fromAsync(adapter.stream(request));
    assert.deepEqual(request, copy);
    const finish = events.at(-1);
    assert.equal(finish.type, 'finish');
    assert.doesNotMatch(JSON.stringify(finish), privateValues);
    const blocks = events.filter(e => e.type === 'block-end').map(e => e.block);
    return { finish, blocks };
  };
  state.confirm = async (name, args) => {
    const { finish, blocks } = await state.step();
    assert.equal(finish.reason.kind, 'tool-calls');
    assert.equal(blocks.length, 1);
    const [call] = blocks;
    assert.equal(call.name, name);
    assert.deepEqual(JSON.parse(call.arguments), args);
    state.messages.push(
      { role: 'assistant', content: blocks, source: { replayState: finish.replayState } },
      { ...message('tool', 'private-result'), toolCallId: call.id, isError: false },
    );
  };
  state.result = async () => {
    await diagnostics.close();
    const log = await readFile(join(directory, 'request-diagnostics.jsonl'), 'utf8');
    assert.doesNotMatch(log, privateValues);
    const results = log.trim().split('\n').map(JSON.parse).filter(row => row.event === 'turn_result');
    assert.equal(results.length, 1);
    return results[0];
  };
  return state;
}

test('interrupted file argument generation survives the retry-budget abort without executing a partial write', async t => {
  const f = await fixture(t, async function* (options) {
    options.onDelta({ update: {
      type: 'partial-tool-call', callId: 'private-call', modelCallId: 'private-model-call',
      toolCall: { type: 'mcp', args: { providerIdentifier: 'custom-user-tools', toolName: 'write', args: skeleton } },
    } });
    options.local.onConnectionStateChange({ state: 'reconnecting', attempt: 1 });
    yield { type: 'thinking', text: 'late output' };
  });
  const { finish, blocks } = await f.step();
  assert.equal(finish.reason.failure.code, 'STREAM_CLOSED');
  assert.match(finish.reason.failure.message, /文件工具参数生成/);
  assert.doesNotMatch(finish.reason.failure.message, /已确认/);
  assert.deepEqual(blocks, []);
  assert.equal(f.sends, 1);
  assert.equal(f.faults[0].code, 'CURSOR_RETRY_EXHAUSTED');
  assert.equal(f.faults[0].meta.fileProgress.pending, 1);
  const { fileProgress } = await f.result();
  assert.equal(fileProgress.partialUpdates, 1);
  assert.equal(fileProgress.dispatched, 0);
  assert.equal(fileProgress.confirmed, 0);
});

for (const region of [false, true]) {
  test((region ? 'regional refusal' : 'connection reset') + ' after confirmed write does not replay the tool', async t => {
    const f = await fixture(t, async function* (options) {
      await options.local.customTools.write.execute(skeleton);
      if (region) throw new Error('This model provider is not supported in your region.');
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    });
    await f.confirm('write', skeleton);
    for (let i = 0; i < 2; i++) {
      const { finish, blocks } = await f.step();
      assert.deepEqual(blocks, []);
      const { code, message } = finish.reason.failure;
      if (region) {
        assert.equal(code, 'CURSOR_REGION_RESTRICTED');
        assert.match(message, /当前地区/);
        assert.doesNotMatch(message, /文件操作|按模块/);
      } else {
        assert.equal(code, 'TRANSPORT');
        assert.match(message, /已确认 1 次写入或编辑成功/);
        assert.match(message, /先核对当前文件/);
      }
    }
    assert.equal(f.sends, 1);
    const { fileProgress } = await f.result();
    assert.equal(fileProgress.confirmed, 1);
    assert.equal(fileProgress.dispatched, 1);
  });
}

for (const completed of [false, true]) {
  test('staged HTML delivery ' + (completed ? 'clears a confirmed edit' : 'warns about an unresolved marker'), async t => {
    const notes = [];
    const f = await fixture(t, async function* (options) {
      const { write, edit } = options.local.customTools;
      notes.push((await write.execute(skeleton)).content.at(-1).text);
      if (completed) notes.push((await edit.execute(patch)).content.at(-1).text);
      yield { type: 'assistant', message: message('assistant', 'done') };
    });
    await f.confirm('write', skeleton);
    if (completed) await f.confirm('edit', patch);
    assert.equal(f.paths.some(p => p.includes('文件待核对')), false);
    const { finish, blocks } = await f.step();
    assert.equal(finish.reason.kind, 'stop');
    assert.deepEqual(blocks, message('assistant', 'done').content);
    assert.match(notes[0], /1 pending section/);
    if (completed) assert.match(notes[1], /verify the actual file/);
    const warnings = f.paths.filter(p => p.includes('文件待核对'));
    assert.equal(warnings.length, completed ? 0 : 1);
    if (!completed) assert.match(warnings[0], /1 处/);
    assert.doesNotMatch(JSON.stringify(f.paths), privateValues);
    assert.equal(f.sends, 1);
    const { fileProgress } = await f.result();
    assert.equal(fileProgress.remaining, completed ? 0 : 1);
    assert.equal(fileProgress.confirmed, completed ? 2 : 1);
  });
}

test('after a dropped connection, a new turn recovers remaining sections only after a confirmed matching edit', async t => {
  const initial = { file_path: file, content: marker + '\n<!-- DSH_PENDING_FOOTER -->' };
  let writes = 0;
  const f = await fixture(t, async function* (options) {
    const { write, edit } = options.local.customTools;
    if (f.sends === 1) {
      writes++;
      await write.execute(initial);
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    }
    await edit.execute(patch);
    yield { type: 'assistant', message: message('assistant', 'done') };
  });
  await f.confirm('write', initial);
  assert.equal((await f.step()).finish.reason.failure.code, 'TRANSPORT');
  f.messages.push(message('user', 'Continue the interrupted file.'));
  await f.confirm('edit', patch);
  const { finish } = await f.step();
  assert.equal(finish.reason.kind, 'stop');
  assert.equal(writes, 1);
  assert.equal(f.sends, 2);
  assert.match(f.prompts[1], /inspect the actual file/);
  assert.match(f.paths.at(-1), /文件待核对.*1 处/);
  const upstream = finish.replayState.response.attempts.at(-1).upstream;
  assert.equal(upstream.fileProgress.confirmed, 1);
  assert.equal(upstream.fileProgress.remaining, 1);
});
