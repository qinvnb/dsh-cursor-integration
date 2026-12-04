import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { offloadedImageText } from '@deepseek-ai/dsh-llm';
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate';
import { newDirectory, publish } from '../../src/checkpoints.js';
import { extractSurfaceMessages, installCursorContextMeter } from '../../src/context.js';
import { historyIdentity, sessionConfigIdentity, stableHistory } from '../../src/native.js';
import { buildCursorPrompt } from '../../src/request-context.js';
import { CursorTransport } from '../../src/transport.js';
import { makeVerifiedCheckpointMeta } from '../helpers/sdk-checkpoint-fixture.mjs';

function buildLongSession(msgCount, payloadBytesPerMsg) {
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [{ name: 'read_file', parameters: { type: 'object' } }] };
  const chunkText = 'X'.repeat(payloadBytesPerMsg);
  const events = [{ seq: 0, type: 'request/header', data: { header } }];
  const nodes = [];
  const messages = [];
  for (let i = 1; i <= msgCount; i++) {
    const isUser = i % 2 === 1;
    const msg = isUser
      ? { role: 'user', content: [{ type: 'text', text: `U${i}:${chunkText}` }] }
      : { role: 'assistant', content: [{ type: 'text', text: `A${i}:${chunkText}` }] };
    messages.push(msg);
    nodes.push({ seq: i, tokens: Math.ceil(payloadBytesPerMsg / 4), heuristicTokens: Math.ceil(payloadBytesPerMsg / 4) });
    events.push({
      seq: i,
      type: isUser ? 'user/message' : 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: msg,
        ...(!isUser && i === msgCount ? {
          stream: [{
            chunk: {
              type: 'finish',
              replayState: {
                response: {
                  protocol: 'cursor-native-v1',
                  accountRef: 'acct-a',
                  sdkContext: { promptTokens: 200000, outputTokens: 500, uncachedInputTokens: 1000, cacheReadTokens: 199000, cacheWriteTokens: 0 },
                },
              },
            },
          }],
        } : {}),
      },
    });
  }
  return { header, events, nodes, messages };
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    p50: Number(s[Math.floor(s.length * 0.5)].toFixed(2)),
    p95: Number(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))].toFixed(2)),
    max: Number(s.at(-1).toFixed(2)),
  };
}

test('Adv-06.1: long-history tokenMeter.measure() + canReuseNative latency and memory across 200 / 1000 / 2500 msgs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-perf-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => ({}) });
  t.after(() => transport.close());

  const scenarios = [
    { msgCount: 200, bytes: 5000 },   // ~1 MB
    { msgCount: 1000, bytes: 5000 },  // ~5 MB
    { msgCount: 2500, bytes: 6000 },  // ~15 MB
  ];

  const report = [];
  for (const sc of scenarios) {
    const { header, events, nodes, messages } = buildLongSession(sc.msgCount, sc.bytes);
    const sessionId = `sess-perf-${sc.msgCount}`;
    const session = {
      id: sessionId,
      requestHeader: () => header,
      get seq() { return events.length; },
      eventAt: i => events[i],
    };

    // Setup 10 disk checkpoints (9 older + 1 matching) to test disk scan + JSON parse + SHA-256
    const cfgId = sessionConfigIdentity({ model: { id: 'claude' }, tools: header.tools, messages, sessionId });
    for (let k = 0; k < 9; k++) {
      const d = await newDirectory(root, sessionId);
      await publish(d, makeVerifiedCheckpointMeta({
        agentId: 'old-' + k,
        accountRef: 'acct-a',
        baseModelId: 'claude',
        configIdentity: 'mismatch-' + k,
        committedLength: 10,
        committed: 'bad',
      }));
    }
    const goodDir = await newDirectory(root, sessionId);
    await publish(goodDir, makeVerifiedCheckpointMeta({
      agentId: 'good-agent',
      accountRef: 'acct-a',
      baseModelId: 'claude',
      configIdentity: cfgId,
      committedLength: stableHistory(messages).length,
      committed: historyIdentity(stableHistory(messages)),
    }));

    const baseMeter = {
      measure: () => ({
        baseline: { kind: 'estimated', tokens: sc.msgCount * 1250 },
        totalTokens: sc.msgCount * 1250,
        surfaceTokens: sc.msgCount * 1250,
        surfaceDeltaTokens: 0,
        nodes,
      }),
    };

    const dispose = installCursorContextMeter(baseMeter, () => 200, {
      canReuseNative: ({ session: s, sessionId: sid, accountRef, model, header: hdr, nodes: n }) => {
        const probeMessages = extractSurfaceMessages(s, n, offloadedImageText);
        const configIdentity = probeMessages
          ? sessionConfigIdentity({ model: { id: model.split('@')[0] }, tools: hdr?.tools ?? [], messages: probeMessages, sessionId: sid })
          : undefined;
        return Boolean(transport.hasReusableNativeState(sid, {
          accountRef,
          baseModelId: model.split('@')[0],
          configIdentity,
          messages: probeMessages,
          allowExactLength: true,
          requireAccountMatch: Boolean(accountRef),
          excludeContinuation: true,
        }));
      },
    });

    const heapBefore = process.memoryUsage().heapUsed;
    const times = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = baseMeter.measure(session);
      times.push(performance.now() - t0);
      assert.equal(res.baseline.kind, 'usage');
    }
    const heapAfter = process.memoryUsage().heapUsed;
    dispose();

    const s = stats(times);
    report.push({
      msgs: sc.msgCount,
      approxMB: ((sc.msgCount * sc.bytes) / (1024 * 1024)).toFixed(1),
      ...s,
      heapDeltaMB: ((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2),
    });
  }

  console.log('[Perf Adv-06.1] repeated measure()+canReuseNative:', JSON.stringify(report));
  const largest = report.at(-1);
  assert.ok(
    largest.p95 < 50,
    `Sync tokenMeter.measure() + canReuseNative on ~15MB history exceeded 50ms budget: p50=${largest.p50}ms p95=${largest.p95}ms max=${largest.max}ms`,
  );
});

test('Adv-06.2: readSdkPromptAnchor() quadratic scan O(K*N) with 200 trailing intermediate assistant steps over 5000 events', () => {
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const events = [{ seq: 0, type: 'request/header', data: { header } }];
  for (let i = 1; i <= 4799; i++) {
    events.push({ seq: i, type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [{ type: 'text', text: 'x' }] } } });
  }
  for (let i = 4800; i < 5000; i++) {
    events.push({ seq: i, type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'tool step' }] } } });
  }

  let eventAtCalls = 0;
  const session = {
    id: 'sess-quad-anchor',
    requestHeader: () => header,
    get seq() { return events.length; },
    eventAt: i => { eventAtCalls++; return events[i]; },
  };
  const meter = {
    measure: () => ({ baseline: { kind: 'estimated', tokens: 10000 }, totalTokens: 10000, surfaceTokens: 10000, surfaceDeltaTokens: 0, nodes: [] }),
  };
  const dispose = installCursorContextMeter(meter, () => 0, { canReuseNative: () => true });
  const t0 = performance.now();
  meter.measure(session);
  const elapsed = performance.now() - t0;
  dispose();

  console.log(`[Perf Adv-06.2] readSdkPromptAnchor 5000 events / 200 trailing assistants: eventAtCalls=${eventAtCalls}, ms=${elapsed.toFixed(2)}`);
  assert.ok(
    eventAtCalls < 20000,
    `Quadratic eventAt scan detected in readSdkPromptAnchor(): ${eventAtCalls} calls for 5000 events (${elapsed.toFixed(2)}ms)`,
  );
});

test('Adv-06.3: syncCalibration() cold-restart scan cost on 2000-event legacy session without dshEstimatedTokens', () => {
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const events = [{ seq: 0, type: 'request/header', data: { header } }];
  const nodes = [];
  for (let i = 1; i < 2000; i++) {
    const isAst = i % 5 === 0;
    events.push(isAst ? {
      seq: i,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        stream: [{ chunk: { type: 'finish', replayState: { response: { protocol: 'cursor-native-v1', sdkContext: { promptTokens: 5000 + i * 10, outputTokens: 50 } } } } }],
      },
    } : {
      seq: i,
      type: 'user/message',
      surfaceOp: 'append',
      data: { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    });
    nodes.push({ seq: i, tokens: 20, heuristicTokens: 20 });
  }

  let eventAtCalls = 0;
  const session = {
    id: 'sess-quad-cal',
    requestHeader: () => header,
    get seq() { return events.length; },
    eventAt: i => { eventAtCalls++; return events[i]; },
  };
  const meter = {
    measure: () => ({ baseline: { kind: 'estimated', tokens: 40000 }, totalTokens: 40000, surfaceTokens: 40000, surfaceDeltaTokens: 0, nodes }),
  };
  const dispose = installCursorContextMeter(meter, () => 0, { canReuseNative: () => false });
  const t0 = performance.now();
  meter.measure(session);
  const elapsed = performance.now() - t0;
  dispose();

  console.log(`[Perf Adv-06.3] syncCalibration cold-restart 2000 events (400 assistants): eventAtCalls=${eventAtCalls}, ms=${elapsed.toFixed(2)}`);
  assert.ok(elapsed < 200, `syncCalibration cold-restart took too long: ${elapsed.toFixed(2)}ms`);
});

test('Adv-06.4: full-turn local CPU & heap overhead on 2000-message (~12MB) history', () => {
  const { messages } = buildLongSession(2000, 6000);
  const heapBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  let est = 0;
  for (const m of messages) est += estimateMessage(m);
  const prompt = buildCursorPrompt({ messages });
  const id1 = historyIdentity(stableHistory(messages));
  const id2 = historyIdentity(stableHistory(messages.slice(0, -1)));
  const elapsed = performance.now() - t0;
  const heapAfter = process.memoryUsage().heapUsed;

  console.log(`[Perf Adv-06.4] 2000 msgs (~12MB) full-turn local CPU=${elapsed.toFixed(2)}ms, promptChars=${prompt.length}, est=${est}, heapDeltaMB=${((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)}`);
  assert.ok(id1 !== id2);
  assert.ok(prompt.length > 0);
});
