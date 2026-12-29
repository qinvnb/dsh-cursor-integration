import test from 'node:test';
import assert from 'node:assert/strict';
import { installCursorContextMeter } from '../../src/context.js';

function fixture(t, { surfaceTokens, summarized = false, active = false }) {
  const header = { config: { provider: 'cursor', model: 'model@high' }, tools: [{ name: 'read' }] };
  const response = {
    accountRef: 'acct',
    continuation: 'handoff',
    sdkContext: {
      promptTokens: 10000, dshEstimatedTokens: 5000, outputTokens: 100,
      cacheReadTokens: 3000, sdkSummaries: summarized ? 1 : 0,
    },
  };
  const events = [
    { type: 'request/header', data: { header } },
    { type: 'assistant/message', data: { message: { source: { replayState: { response } } } } },
    { type: 'tool/result', surfaceOp: 'append' },
  ];
  const session = {
    id: 'meter-session',
    get seq() { return events.length; },
    requestHeader: () => header,
    eventAt: i => events[i],
  };
  const nodes = [{ seq: 1, tokens: 100 }, { seq: 2, tokens: 50 }];
  const meter = { measure: () => ({ surfaceTokens, nodes }) };
  const probes = [];
  let reusable = false;
  t.after(installCursorContextMeter(meter, () => 100, {
    hasActiveContinuation: (id, token) => active && id === session.id && token === 'handoff',
    canReuseNative(args) {
      probes.push(args);
      return reusable;
    },
  }));
  return {
    measure: () => meter.measure(session),
    enableReuse() { reusable = true; },
    expectedProbe: { session, sessionId: session.id, accountRef: 'acct', model: header.config.model, header, nodes },
    probes, events,
  };
}

test('uncompacted SDK usage at or above the calibrated estimate skips native probes', t => {
  // The learned factor is 2. The 50-token tool result brings the anchor to
  // 10,200, exactly the calibrated estimate when surfaceTokens is 5,000.
  for (const surfaceTokens of [4900, 5000]) {
    const f = fixture(t, { surfaceTokens });
    const usage = f.measure();
    assert.equal(usage.baseline.kind, 'usage');
    assert.equal(usage.baseline.usage.inputTokens, 7000);
    assert.equal(usage.baseline.tokens, 10100);
    assert.equal(usage.surfaceDeltaTokens, 100);
    assert.equal(usage.totalTokens, 10200);
    f.enableReuse();
    assert.deepEqual(f.measure(), usage);
    assert.equal(f.probes.length, 0);
  }
});

test('below the calibrated estimate, each measurement probes current native availability once', t => {
  const f = fixture(t, { surfaceTokens: 5001 });
  assert.deepEqual(f.measure().baseline, { kind: 'estimated', tokens: 10202 });
  assert.deepEqual(f.probes, [f.expectedProbe]);
  f.enableReuse();
  assert.equal(f.measure().totalTokens, 10200);
  assert.equal(f.probes.length, 2);
});

test('after SDK summarization even a larger anchor requires confirmed native reuse', t => {
  const f = fixture(t, { surfaceTokens: 5000, summarized: true });
  assert.deepEqual(f.measure().baseline, { kind: 'estimated', tokens: 5100 });
  f.enableReuse();
  assert.equal(f.measure().totalTokens, 10150);
  assert.deepEqual(f.probes, [f.expectedProbe, f.expectedProbe]);
});

test('active handoffs and invalidated anchors never probe native availability', t => {
  for (const summarized of [false, true]) {
    const f = fixture(t, { surfaceTokens: 15000, summarized, active: true });
    assert.equal(f.measure().baseline.kind, 'usage');
    f.events.push({ type: 'compaction/summary' });
    assert.equal(f.measure().baseline.kind, 'estimated');
    assert.equal(f.probes.length, 0);
  }
});
