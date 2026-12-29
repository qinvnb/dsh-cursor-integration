import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beginContinuationHash, historyIdentity, stableHistory } from '../../src/native.js';
import { RuntimeSession } from '../../src/runtime.js';
import { CursorTransport } from '../../src/transport.js';

test('continuation digests retain the canonical JSON format at all split points', () => {
  const canonical = [
    { role: 'user', content: [{ type: 'text', text: '汉字\n😀' }, { type: 'image', id: 'i' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 't', name: 'demo', arguments: '{}' }] },
    { role: 'tool', content: [{ type: 'text', text: 'ok' }], toolCallId: 't', isError: false },
    { role: 'tool', content: [], toolCallId: 'next', isError: true },
    ...Array.from({ length: 19 }, (_, i) => ({
      role: i % 2 ? 'user' : 'assistant',
      content: [{ type: 'text', text: i + '"\\\n文😀' }],
    })),
    { role: 'user', content: [{ type: 'text', text: 'a'.repeat(8193) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'end' }] },
  ];
  const actual = structuredClone(canonical);
  actual[0].content[1].sdkData = { data: 'temporary' };
  actual[0].content[1].sdkImage = 2;
  actual[2].extra = 'host metadata';
  const digest = messages => createHash('sha256').update(JSON.stringify(messages)).digest('hex');
  for (let length = 0; length <= actual.length; length++) {
    const history = actual.slice(0, length);
    const expected = canonical.slice(0, length);
    assert.equal(historyIdentity(history), digest(expected));
    for (let end = 0; end <= length + 1; end++) {
      const hash = beginContinuationHash(history, end);
      assert.equal(hash.prefixHash, digest(expected.slice(0, end)));
      assert.equal(hash.finish(), digest(expected));
    }
  }
});

function handoff(t) {
  const transport = new CursorTransport({ timeoutMs: 5000 });
  t.after(() => transport.close());
  const base = {
    apiKey: 'test', sessionId: 's', model: { id: 'demo' }, prompt: 'hello',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'demo', parameters: {} }], validate: () => true,
  };
  const session = new RuntimeSession(transport, base);
  transport.sessions.add(session);
  const output = session.bridge.customTools.demo.execute({});
  output.catch(() => {});
  const call = session.queue.shift();
  session.prefix = base.messages;
  session.prefixHash = historyIdentity(session.prefix);
  session.pendingCalls = [call];
  session.token = 'pending';
  transport.continuations.set(session.token, session);
  const request = {
    ...base, continuation: session.token,
    messages: [
      ...structuredClone(base.messages),
      { role: 'user', source: { kind: 'retry' }, content: [] },
      { role: 'assistant', content: [call] },
      { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'ok' }] },
    ],
  };
  return { transport, session, request, output };
}

test('native handoff serializes the prefix once and binds retries to the complete stable history', async t => {
  const { transport, session, request, output } = handoff(t);
  let serializations = 0;
  const part = request.messages[0].content[0];
  part.toJSON = () => { serializations++; return { type: part.type, text: part.text }; };
  assert.equal(await transport.continue(request), session);
  assert.equal(serializations, 1);
  assert.equal((await output).content[0].text, 'ok');
  delete part.toJSON;
  assert.equal(session.submission.entry.history, historyIdentity(stableHistory(request.messages)));
  await assert.rejects(transport.continue(request), { code: 'CONTINUATION_BUSY' });
  request.messages.at(-1).content[0].text = 'different';
  await assert.rejects(transport.continue(request), { code: 'CONTINUATION_IDENTITY_MISMATCH' });
});

test('invalid results are rejected before encoding the suffix and leave the handoff available', async t => {
  const { transport, session, request } = handoff(t);
  const wrong = { role: 'tool', toolCallId: 'other', content: [{ toJSON: () => assert.fail('unexpected hash') }] };
  await assert.rejects(transport.continue({ ...request, messages: [...request.messages, wrong] }),
    { code: 'TOOL_RESULT_MISMATCH' });
  assert.equal(transport.submitted.size, 0);
  assert.equal(await transport.continue(request), session);
});

test('recovery rehashes the mutable prefix after asynchronous image preflight', async t => {
  const { transport, request } = handoff(t);
  request.model = { id: 'other' };
  request.resolveAllImages = async () => {
    await Promise.resolve();
    request.messages[0].content.push({ type: 'image', id: 'resolved', sdkImage: 1 });
  };
  transport.start = () => ({});
  const recovered = await transport.continue(request);
  assert.equal(recovered.submission.entry.history, historyIdentity(stableHistory(request.messages)));
  await assert.rejects(transport.continue(request), { code: 'CONTINUATION_BUSY' });
  request.messages[0].content.pop();
  await assert.rejects(transport.continue(request), { code: 'CONTINUATION_IDENTITY_MISMATCH' });
});
