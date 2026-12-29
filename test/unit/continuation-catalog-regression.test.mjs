import test from 'node:test';
import assert from 'node:assert/strict';
import { configuredSelection, modelSelection, preparePoolCatalog } from '../../src/adapter.js';
import { historyIdentity } from '../../src/native.js';
import { RuntimeSession } from '../../src/runtime.js';
import { CursorTransport } from '../../src/transport.js';

function pendingHandoff(t) {
  const transport = new CursorTransport({ timeoutMs: 5000 });
  const request = {
    sessionId: 's', apiKey: 'test', model: { id: 'first' }, prompt: 'hello',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'demo', parameters: {} }], validate: () => true,
  };
  const session = new RuntimeSession(transport, request);
  transport.sessions.add(session);
  t.after(() => transport.close());
  const result = session.bridge.customTools.demo.execute({ id: 1 });
  result.catch(() => {});
  const call = session.queue.shift();
  session.prefix = request.messages;
  session.prefixHash = historyIdentity(session.prefix);
  session.pendingCalls = [call];
  session.token = 'handoff';
  transport.continuations.set(session.token, session);
  const next = {
    ...request, continuation: session.token,
    messages: [...request.messages, { role: 'assistant', content: [call] },
      { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'ok' }] }],
  };
  const gate = Promise.withResolvers();
  const rebuild = { ...next, model: { id: 'changed' }, resolveAllImages: () => gate.promise };
  return { transport, session, next, result, gate, rebuild };
}

test('image preflight owns the handoff exclusively and a failed read allows exactly one retry', async t => {
  const { transport, session, next, result, gate, rebuild } = pendingHandoff(t);
  const first = transport.continue(rebuild);
  const concurrent = transport.continue(next).then(() => 'accepted', error => error.code);
  gate.reject(new Error('image unavailable'));
  await assert.rejects(first, /image unavailable/);
  assert.equal(await concurrent, 'CONTINUATION_BUSY');
  assert.equal(session.ended, false);
  assert.equal(session.controller.signal.aborted, false);
  assert.equal(await transport.continue(next), session);
  assert.equal((await result).content[0].text, 'ok');
  await assert.rejects(transport.continue(next), { code: 'CONTINUATION_BUSY' });
});

test('expired handoff during image loading cannot close the session or perform a rebuild', async t => {
  const { transport, session, gate, rebuild } = pendingHandoff(t);
  let preflights = 0;
  const first = transport.continue({ ...rebuild, checkSemanticRebuildBudget() { preflights++; } });
  transport.expire(rebuild.continuation);
  gate.resolve();
  await assert.rejects(first, { code: 'ABORTED' });
  assert.equal(session.controller.signal.aborted, false);
  assert.equal(preflights, 0);
  assert.equal(transport.continuations.size, 0);
});

test('a rejected rebuild budget preserves the existing handoff and its expiry timer', async t => {
  const { transport, session, next, gate, rebuild } = pendingHandoff(t);
  const timer = session.handoffTimer = setTimeout(() => transport.expire(next.continuation), 30000);
  timer.unref();
  gate.resolve();
  await assert.rejects(transport.continue({
    ...rebuild, checkSemanticRebuildBudget() { throw new Error('over budget'); },
  }), /over budget/);
  assert.equal(session.handoffTimer, timer);
  assert.equal(session.recoveryTimer, undefined);
  assert.equal(session.ended, false);
  assert.equal(await transport.continue(next), session);
});

test('catalog index follows nested capability changes even under a shallow-frozen array', () => {
  const models = Object.freeze([{ id: 'test', parameters: [
    { id: 'context', values: [{ value: '200k' }] },
    { id: 'reasoning_effort', values: [{ value: 'high' }] },
  ] }]);
  assert.equal(configuredSelection('test', models, {}, 'high').capacity, 200000);
  models[0].parameters[0].values[0].value = '8k';
  models[0].parameters[1].values = [{ value: 'low' }];
  assert.equal(configuredSelection('test', models, {}).capacity, 8000);
  assert.throws(() => modelSelection('test', models, 'high'), { code: 'INVALID_PARAMETER' });
  assert.equal(configuredSelection('test', models, {}, 'low').capacity, 8000);
});

test('replacing an entry without changing catalog length invalidates old IDs and aliases', () => {
  const models = [{ id: 'first', aliases: ['alias'] }];
  assert.equal(modelSelection('alias', models).id, 'first');
  models[0] = { id: 'second', aliases: ['alias'] };
  assert.equal(modelSelection('alias', models).id, 'second');
  assert.throws(() => modelSelection('first', models), { code: 'UNKNOWN_MODEL' });
});

test('pool snapshot is deeply immutable and isolated from editable transport copies', async t => {
  const models = [{ id: 'test', variants: [{ params: [{ id: 'context', value: '8k' }] }] }];
  const transport = new CursorTransport({ loadSDK: async () => ({ Cursor: { models: { list: async () => models } } }) });
  t.after(() => transport.close());
  const snapshot = preparePoolCatalog(await transport.catalog('test'));
  assert.equal(configuredSelection('test', snapshot, {}).capacity, 8000);
  assert.throws(() => { snapshot[0].variants[0].params[0].value = '64k'; }, TypeError);
  const editable = await transport.catalog('test');
  editable[0].variants[0].params[0].value = '64k';
  assert.equal(configuredSelection('test', editable, {}).capacity, 64000);
  assert.equal(configuredSelection('test', snapshot, {}).capacity, 8000);
});
