import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeBridge, bridgeIdentity, historyIdentity } from '../../src/native.js';
import { defineAdapter } from '../../src/adapter.js';
import { recoverFilePlan, fileToolGuidance } from '../../src/file-workflow.js';
import { summarizeCheckpoint } from '../../src/usage/dock-model.js';

function tool(name, ...required) {
  return { name, description: 'Host ' + name, parameters: {
    type: 'object', required, properties: Object.fromEntries(required.map(k => [k, { type: 'string' }])),
  } };
}
const write = tool('write', 'file_path', 'content');
const edit = tool('edit', 'file_path', 'old_string', 'new_string');
const read = tool('read', 'file_path');
const tools = [write, edit, read];
const message = (role, text) => ({ role, content: [{ type: 'text', text }] });
const marker = name => '<!-- DSH_PENDING_' + name + ' -->';
const a = marker('FIRST'), b = marker('SECOND');
const file = '/remote/private.html';
const create = (content, file_path = file) => ({ file_path, content });
const replace = (old_string, new_string, file_path = file) => ({ file_path, old_string, new_string });

function harness(history = [], plan) {
  const emitted = [];
  const bridge = new NativeBridge(tools, () => true, e => emitted.push(e));
  bridge.beginRun(plan);
  async function submit(name, args, isError = false) {
    const work = bridge.customTools[name].execute(args);
    const call = emitted.at(-1);
    assert.deepEqual(JSON.parse(call.arguments), args);
    const assistant = { role: 'assistant', content: [call], source: { replayState: {
      response: { protocol: 'cursor-native-v1', continuation: 'suspended' },
    } } };
    const result = { ...message('tool', isError ? 'rejected' : 'ok'), toolCallId: call.id, isError };
    history.push(assistant, result);
    bridge.resume(history, [call.id]);
    return work;
  }
  return { bridge, submit, history, emitted, stats: () => bridge.snapshotStats().fileWrites };
}

test('guidance leaves host tools, identity, unrelated names and unsupported schemas intact', () => {
  const before = structuredClone(tools);
  const identity = bridgeIdentity({ tools, messages: [] });
  const { bridge } = harness();
  assert.match(bridge.customTools.write.description, /Host write.*\n.*skeleton/);
  assert.match(bridge.customTools.edit.description, /unique exact context.*verify syntax/);
  assert.equal(bridge.customTools.read.description, read.description);
  assert.equal(bridge.customTools.edit.inputSchema, edit.parameters);
  assert.deepEqual(tools, before);
  assert.equal(bridgeIdentity({ tools, messages: [] }), identity);
  bridge.setTools([write]);
  assert.match(bridge.customTools.write.description, /overwrites/);
  assert.doesNotMatch(bridge.customTools.write.description, /per edit|skeleton/);
  const unrecognized = [tool('write', 'data'), tool('edit', 'body'), read];
  assert.equal(fileToolGuidance(unrecognized), unrecognized);
  bridge.setTools(tools);
  assert.equal(bridge.customTools.write.description.match(/skeleton/g).length, 1);
});

test('small and large ordinary writes remain one unchanged call, even with HTML and Unicode', async () => {
  const { submit, stats, emitted } = harness();
  for (const kb of [10, 50, 100, 300]) {
    const text = '<html>页面😀' + 'a'.repeat(1024 * kb) + '</html>';
    const result = await submit('write', create(text));
    assert.deepEqual(result.content, [{ type: 'text', text: 'ok' }]);
  }
  await submit('write', create('const DSH_PENDING_STATE = 1;'));
  assert.equal(emitted.length, 5);
  assert.deepEqual(stats(), { confirmed: 5, failed: 0, remaining: 0 });
});

test('tracks staged edits per path, with duplicate markers, failed edits and overwrite reconciliation', async () => {
  const { submit, stats, history, bridge } = harness();
  await submit('write', create(a + a + b));
  await submit('write', create(a, 'second'));
  assert.equal(stats().remaining, 4);
  const rejected = await submit('edit', replace(a, 'bad'), true);
  assert.equal(rejected.isError, true);
  assert.deepEqual(stats(), { confirmed: 2, failed: 1, remaining: 4 });
  await submit('edit', replace(a, 'ok'));
  assert.equal(stats().remaining, 3);
  const response = await submit('write', create('complete'));
  assert.match(response.content.at(-1).text, /1 pending/);
  const done = await submit('edit', replace(a, 'done', 'second'));
  assert.match(done.content.at(-1).text, /verify the actual file/);
  assert.equal(stats().remaining, 0);
  assert.equal(history.at(-1).content.length, 1);
  assert.doesNotMatch(JSON.stringify(bridge.snapshotStats()), /private|remote|SECOND/);
  bridge.beginRun();
  assert.equal(stats(), undefined);
  assert.equal(bridge.fileSections.size, 0);
});

test('recovery does not replay, import unconfirmed writes, or activate a stale plan without a matching replacement', async () => {
  const initial = harness([message('user', 'create report')]);
  await initial.submit('write', create(a + b));
  await initial.submit('edit', replace(a, 'failed'), true);
  const history = [...initial.history, message('user', 'continue')];
  const before = historyIdentity(history);
  const plan = recoverFilePlan(history, tools);
  assert.equal(plan.get(file).size, 2);
  const followup = harness([], plan);
  assert.equal(followup.emitted.length, 0);
  await followup.submit('edit', replace(a, 'attempt'), true);
  assert.equal(followup.stats().confirmed, 0);
  const response = await followup.submit('edit', replace(a, 'first section'));
  assert.match(response.content.at(-1).text, /1 pending/);
  assert.deepEqual(followup.stats(), { confirmed: 1, failed: 1, remaining: 1 });
  await followup.submit('edit', replace(b, 'second section'));
  assert.equal(followup.stats().remaining, 0);
  assert.equal(plan.get(file).size, 2);
  assert.equal(historyIdentity(history), before);
  const unrelated = harness([], recoverFilePlan(history, tools));
  await unrelated.submit('write', create('unrelated'));
  assert.equal(unrelated.stats().remaining, 0);
  const rejected = structuredClone(history);
  rejected[2].isError = true;
  assert.equal(recoverFilePlan(rejected, tools).size, 0);
  const ambiguous = structuredClone(history);
  ambiguous.splice(3, 0, structuredClone(ambiguous[2]));
  assert.equal(recoverFilePlan(ambiguous, tools).size, 0);
  assert.equal(recoverFilePlan([...history, message('assistant', 'done')], tools), undefined);
  assert.equal(recoverFilePlan(history, [read]), undefined);
});

test('only unfinished exchanges get a conditional recovery reminder, leaving the live request and remote boundary intact', async () => {
  const initial = harness([message('user', 'make a file')]);
  await initial.submit('write', create(a + b));
  const history = [...initial.history, message('user', 'continue')];
  let request;
  const Adapter = defineAdapter({
    LlmAdapter: class {}, credential: async () => 'test', profile: () => ({}),
    transport: {
      catalog: async () => [{ id: 'test', parameters: [], variants: [] }],
      async *stream(value) { request = value; yield { type: 'text', text: 'done' }; },
    },
  });
  const adapter = new Adapter();
  const run = async (messages, extra = {}) => {
    const events = await Array.fromAsync(adapter.stream({
      model: 'test', messages, tools, system: 'This session runs in a Remote SSH workspace.', ...extra,
    }));
    assert.equal(events.at(-1).reason.kind, 'stop');
    return request;
  };
  const resumed = await run(history);
  assert.match(resumed.prompt, /inspect the actual file/);
  assert.match(resumed.prompt, /remote SSH Linux/);
  assert.match(resumed.prompt, /<dsh_live_user_request>\ncontinue/);
  assert.equal(resumed.filePlan.get(file).size, 2);
  assert.doesNotMatch((await run([message('user', 'fresh')])).prompt, /continuing interrupted file/);
  assert.doesNotMatch((await run(history, { purpose: 'title' })).prompt, /continuing interrupted file/);
  const retry = { role: 'user', content: [], source: { kind: 'retry' } };
  assert.match((await run([...initial.history, retry])).prompt, /Preserve user changes/);
});

test('the dock flags unresolved staged writes and keeps ordinary checkpoint statuses unchanged', () => {
  const warning = summarizeCheckpoint('文件待核对 · 仍有 2 处模块标记未确认替换，请检查文件后再交付。');
  assert.equal(warning.short, '文件待核对');
  assert.equal(warning.icon, 'warning');
  assert.equal(summarizeCheckpoint('复用当前会话').tone, 'normal');
});
