import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { buildCompactionPrompt, compactionMaxPromptChars } from '../../src/compaction-prompt.js';
import { createCompactionStatus, createCursorContextRoute, installCursorContextMeter } from '../../src/context.js';
import { isPrunedHistory } from '../../src/native.js';
import { CursorTransport } from '../../src/transport.js';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const pruneMarker = '\n\n[... tool result middle pruned ...]\n\n';

test('Adv-03.1: mid-turn compaction/prune during continuation must NOT corrupt calibration factor via shrunk dshEstimatedTokens', async t => {
  const bigToolText = 'A'.repeat(200000); // ~50,000 DSH estimated tokens
  const prunedToolText = 'A'.repeat(1000) + pruneMarker + 'A'.repeat(1000); // ~500 DSH estimated tokens

  let step = 0;
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => ({
        agentId: 'agent-prune-cal',
        async send(_p, sendOpts) {
          return {
            async *stream() {
              await sendOpts.onDelta?.({
                update: {
                  type: 'model-call-completed',
                  modelCallId: 'mc-1',
                  usage: { inputTokens: 60000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
                },
              });
              await opts.local.customTools.work.execute({}, { toolCallId: 'sdk-t1' });
              // Resumed after host tool execution (and mid-turn DSH pruning!)
              await sendOpts.onDelta?.({
                update: {
                  type: 'model-call-completed',
                  modelCallId: 'mc-2',
                  usage: { inputTokens: 61000, outputTokens: 150, cacheReadTokens: 59000, cacheWriteTokens: 0 },
                },
              });
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done after prune' }] } };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  };

  const transport = new CursorTransport({ loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => transport.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    transport,
    validate: () => true,
  }))();

  // Step 1: unpruned 60K-token history -> tool call handoff
  const priorToolResult = { role: 'tool', toolCallId: 'old-call', content: [{ type: 'text', text: bigToolText }] };
  const m1 = [user('start'), priorToolResult, user('run work')];
  const s1 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-prune-cal', messages: m1, tools: [{ name: 'work', parameters: { type: 'object' } }] })) s1.push(e);
  const fin1 = s1.at(-1);
  assert.equal(fin1.reason.kind, 'tool-calls');
  const callBlock = s1.find(e => e.type === 'block-end' && e.block.type === 'tool-call').block;

  // Step 2: DSH runs mid-turn compaction/prune on priorToolResult (shrinking options.messages from ~50K to ~500 tokens!)
  const prunedPrior = { ...priorToolResult, content: [{ type: 'text', text: prunedToolText }] };
  const m2 = [
    user('start'),
    prunedPrior,
    user('run work'),
    { role: 'assistant', content: [callBlock], source: { replayState: fin1.replayState } },
    { role: 'tool', toolCallId: callBlock.id, content: [{ type: 'text', text: 'work done' }] },
  ];
  const s2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-prune-cal', messages: m2, tools: [{ name: 'work', parameters: { type: 'object' } }] })) s2.push(e);
  const fin2 = s2.at(-1);
  assert.equal(fin2.reason.kind, 'stop');

  // Now feed this session into installCursorContextMeter, followed by DSH compaction/summary!
  // On a 1.0x English ASCII session (50K est -> 60K real = ~1.2x), mid-turn prune shrank options.messages to ~600 est
  // while SDK physical promptTokens stayed 61,000! If adapter recorded dshEstimatedTokens=~600 or if calibration
  // sampled seq 4 with dshEstimatedTokens < 4000, check what happens if prior history was 20K tokens (>4000) after prune:
  const events = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'cursor', model: 'claude' }, tools: [] } } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: { role: 'user', content: [{ type: 'text', text: 'A'.repeat(200000) }] } } },
    { seq: 2, type: 'compaction/prune', data: { shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1], shadowedTokenCount: 40000 } },
    { seq: 3, type: 'tool/result', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 1 }, data: { message: prunedPrior } },
    {
      seq: 4,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        stream: [{ chunk: { type: 'finish', replayState: fin2.replayState } }],
      },
    },
    { seq: 5, type: 'compaction/summary', data: {} },
    { seq: 6, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 4 }, data: { message: user('summary') } },
  ];

  // Test realistic case where pruned history STILL has >= 4000 DSH tokens (e.g. 20K left after pruning 80K):
  const finPrunedLarge = structuredClone(fin2);
  finPrunedLarge.replayState.response.sdkContext.promptTokens = 102000;
  finPrunedLarge.replayState.response.sdkContext.dshEstimatedTokens = 25000; // shrunk from 100K -> 25K by mid-turn prune!
  events[4].data.stream[0].chunk.replayState = finPrunedLarge.replayState;

  const session = {
    id: 'sess-prune-cal-2',
    requestHeader: () => events[0].data.header,
    get seq() { return events.length; },
    eventAt: i => events[i],
  };
  const meter = {
    measure: () => ({
      baseline: { kind: 'estimated', tokens: 20000 },
      totalTokens: 20000,
      surfaceTokens: 20000,
      surfaceDeltaTokens: 0,
      nodes: [{ seq: 6, tokens: 20000 }],
    }),
  };
  const dispose = installCursorContextMeter(meter, () => 0, { canReuseNative: () => false });
  t.after(dispose);

  const afterCompaction = meter.measure(session);
  // True density was ~1.0x (100K vs 100K). Mid-turn prune shrank DSH logical from 100K->25K while SDK kept 102K!
  // Calibration must NOT sample a continuation turn whose history was pruned mid-turn (would spike factor to 3.5x -> 70,000!).
  assert.ok(
    afterCompaction.totalTokens < 30000,
    `Mid-turn pruned continuation must not corrupt calibration factor to 3.5x (got ${afterCompaction.totalTokens} instead of ~20000)`,
  );
});

test('Adv-03.2: same-model reasoningEffort or dynamic tools change after SDK auto-summary must preserve SDK physical budget', t => {
  const header1 = { config: { provider: 'cursor', model: 'claude', reasoningEffort: 'medium' }, tools: [{ name: 'read_file' }] };
  const header2Effort = { config: { provider: 'cursor', model: 'claude', reasoningEffort: 'high' }, tools: [{ name: 'read_file' }] };
  const header3Tools = { config: { provider: 'cursor', model: 'claude', reasoningEffort: 'medium' }, tools: [{ name: 'read_file' }, { name: 'edit_file' }] };

  const events = [
    { type: 'request/header', data: { header: header1 } },
    {
      type: 'assistant/message',
      data: {
        stream: [{
          chunk: {
            type: 'finish',
            replayState: {
              response: {
                protocol: 'cursor-native-v1',
                accountRef: 'acct-a',
                sdkContext: {
                  promptTokens: 40000,
                  uncachedInputTokens: 5000,
                  outputTokens: 2000,
                  cacheReadTokens: 35000,
                  cacheWriteTokens: 0,
                  sdkSummaries: 1,
                },
              },
            },
          },
        }],
      },
    },
  ];
  const session = {
    id: 'sess-effort-tools',
    requestHeader: () => header1,
    get seq() { return events.length; },
    eventAt: i => events[i],
  };
  const meter = {
    measure: () => ({
      baseline: { kind: 'estimated', tokens: 185000 },
      totalTokens: 185000,
      surfaceTokens: 183000,
      surfaceDeltaTokens: 500,
    }),
  };
  const dispose = installCursorContextMeter(meter, () => 2000, { canReuseNative: () => true });
  t.after(dispose);

  // @cursor/sdk@1.5.3 natively reuses the same agent across reasoningEffort and dynamic tools updates on the same base model!
  const withNewEffort = meter.measure(session, header2Effort);
  assert.equal(withNewEffort.baseline.kind, 'usage', 'Changing reasoningEffort on same base model preserves native reuse & SDK physical anchor');
  assert.equal(withNewEffort.totalTokens, 42500);

  const withNewTools = meter.measure(session, header3Tools);
  assert.equal(withNewTools.baseline.kind, 'usage', 'Adding tools dynamically on same base model preserves native reuse & SDK physical anchor');
  assert.equal(withNewTools.totalTokens, 42500);
});

test('Adv-03.3: combined SDK auto-summary + multi-tool intermediate steps + multi-replacement prune + DSH compaction/summary', t => {
  const header = { config: { provider: 'cursor', model: 'gemini-4-neon' }, tools: [{ name: 'read_file' }] };
  const makeMsg = (seq, promptTokens, extra = {}) => ({
    seq,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: 'step' }] },
      stream: [{
        chunk: {
          type: 'finish',
          replayState: {
            response: {
              protocol: 'cursor-native-v1',
              accountRef: 'acct-a',
              ...(promptTokens !== null || Object.keys(extra).length ? {
                sdkContext: {
                  ...(promptTokens !== null ? {
                    promptTokens,
                    outputTokens: 500,
                    uncachedInputTokens: 1000,
                    cacheReadTokens: Math.max(0, promptTokens - 1000),
                    cacheWriteTokens: 0,
                  } : {}),
                  ...extra,
                },
              } : {}),
            },
          },
        },
      }],
    },
  });

  // 1) Initial dense CJK turn (2.5x ratio)
  const events = [
    { seq: 0, type: 'request/header', data: { header } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: user('中文任务一') } },
    makeMsg(2, 25000, { dshEstimatedTokens: 10000 }),
    // 2) SDK auto-summarized on step 3 -> clears promptTokens, sdkSummaries: 1
    makeMsg(3, null, { sdkSummaries: 1 }),
    { seq: 4, type: 'tool/result', surfaceOp: 'append', data: { message: { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'r1' }] } } },
  ];
  const session = {
    id: 'sess-combo',
    requestHeader: () => header,
    get seq() { return events.length; },
    eventAt: i => events[i],
  };
  let rawResult = {
    baseline: { kind: 'estimated', tokens: 120000 },
    totalTokens: 120000,
    surfaceTokens: 118000,
    surfaceDeltaTokens: 500,
    nodes: [{ seq: 1, tokens: 100000 }, { seq: 2, tokens: 17000 }, { seq: 4, tokens: 1000 }],
  };
  let activeCont = true;
  const meter = { measure: () => rawResult };
  const dispose = installCursorContextMeter(meter, () => 2000, {
    canReuseNative: () => activeCont,
    hasActiveContinuation: () => activeCont,
  });
  t.after(dispose);

  // Immediately after SDK summary before post-summary prompt sample: must NOT reach back to seq 2!
  const rightAfterSummary = meter.measure(session);
  assert.equal(rightAfterSummary.baseline.kind, 'estimated');
  assert.equal(rightAfterSummary.totalTokens, 120000 * 2.5);

  // 3) Step 5 emits post-summary promptTokens = 32,000; then Step 6 is intermediate multi-tool without sdkContext;
  //    then DSH prunes 2 old tool results in a row!
  events.push(
    makeMsg(5, 32000),
    { seq: 6, type: 'tool/result', surfaceOp: 'append', data: { message: { role: 'tool', toolCallId: 't2', content: [{ type: 'text', text: 'r2' }] } } },
    makeMsg(7, null), // intermediate tool step without sdkContext
    { seq: 8, type: 'compaction/prune', data: { shadowedRange: { start: 1, end: 1 }, shadowedSeqs: [1], shadowedTokenCount: 40000 } },
    { seq: 9, type: 'tool/result', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 1 }, data: { message: { role: 'tool', toolCallId: 'old-a', content: [{ type: 'text', text: '[p1]' }] } } },
    { seq: 10, type: 'compaction/prune', data: { shadowedRange: { start: 4, end: 4 }, shadowedSeqs: [4], shadowedTokenCount: 500 } },
    { seq: 11, type: 'tool/result', surfaceOp: { kind: 'replace', startSeq: 4, endSeq: 4 }, data: { message: { role: 'tool', toolCallId: 'old-b', content: [{ type: 'text', text: '[p2]' }] } } },
    { seq: 12, type: 'tool/result', surfaceOp: 'append', data: { message: { role: 'tool', toolCallId: 't3', content: [{ type: 'text', text: 'r3' }] } } },
  );
  rawResult = {
    baseline: { kind: 'estimated', tokens: 60000 },
    totalTokens: 60000,
    surfaceTokens: 58000,
    surfaceDeltaTokens: -60000,
    nodes: [
      { seq: 9, tokens: 100 },
      { seq: 11, tokens: 100 },
      { seq: 6, tokens: 400 },
      { seq: 7, tokens: 400 },
      { seq: 12, tokens: 400 },
    ],
  };

  const combo = meter.measure(session);
  assert.equal(combo.baseline.kind, 'usage', 'Must preserve SDK anchor across intermediate step + prune');
  // Baseline = 32000 + 500 = 32500. Post-anchor non-prune nodes: seq 6 (400), seq 7 (400), seq 11 (400) -> 1200 * 2.5 = 3000.
  // NOTE: seq 10 is a replace op without an immediately preceding compaction/prune at seq 9!
  assert.equal(combo.totalTokens, 32500 + 3000, 'Must exclude ALL surface replacement events (not only seq-1 === compaction/prune)');
});

test('Adv-03.4: tool result literally containing the prune marker before middle-pruning', () => {
  const before = {
    role: 'tool',
    toolCallId: 'call-literal-marker',
    content: [{ type: 'text', text: 'PREFIX_' + 'X'.repeat(80) + pruneMarker + 'Y'.repeat(80) + '_SUFFIX' }],
  };
  const after = {
    role: 'tool',
    toolCallId: 'call-literal-marker',
    content: [{ type: 'text', text: 'PREFIX_' + pruneMarker + '_SUFFIX' }],
  };
  assert.equal(
    isPrunedHistory([before], [after]),
    true,
    'isPrunedHistory should recognize valid middle pruning even if the original tool output literally contained the marker string',
  );
});

test('Adv-03.5: internal multi-call turn (validation self-correction) skews dshEstimatedTokens vs final promptTokens', async t => {
  // Turn 1: initial request has ~5,000 DSH estimated tokens.
  // Call #1 receives promptTokens=5,000.
  // SDK makes 3 internal self-correction calls where tool errors add 15,000 tokens inside SDK context.
  // Call #2 receives promptTokens=20,000 -> adapter writes BOTH promptTokens=20,000 AND dshEstimatedTokens=5,000!
  // That produces a fake 4.0x (clamped 3.5x) density even though true density was 1.0x!
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async opts => ({
        agentId: 'agent-self-corr',
        async send(_p, sendOpts) {
          return {
            async *stream() {
              await sendOpts.onDelta?.({
                update: {
                  type: 'model-call-completed',
                  modelCallId: 'mc-1',
                  usage: { inputTokens: 5000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
                },
              });
              // Simulate invalid arg rejection inside bridge (no host handoff!)
              await opts.local.customTools.strict.execute({ bad: 'X'.repeat(40000) }, { toolCallId: 'bad-1' });
              await sendOpts.onDelta?.({
                update: {
                  type: 'model-call-completed',
                  modelCallId: 'mc-2',
                  usage: { inputTokens: 20000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 },
                },
              });
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'recovered' }] } };
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  };

  const transport = new CursorTransport({ loadSDK: async () => sdk, timeoutMs: 5000 });
  t.after(() => transport.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    transport,
    validate: (_schema, args) => Boolean(args.ok),
  }))();

  const events = [];
  for await (const e of adapter.stream({
    model: 'claude',
    sessionId: 'sess-selfcorr',
    messages: [user('A'.repeat(20000))], // ~5000 estimated tokens
    tools: [{ name: 'strict', parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } }],
  })) events.push(e);

  const fin = events.at(-1);
  assert.equal(fin.reason.kind, 'stop');
  const ctx = fin.replayState.response.sdkContext;
  // Check whether dshEstimatedTokens is recorded on a multi-call internal turn (modelCallCount > 1)
  // If recorded with promptTokens=20000 & dshEstimatedTokens~5000, calibration will learn 3.5x on a 1.0x ASCII session!
  const ratio = ctx.dshEstimatedTokens ? ctx.promptTokens / ctx.dshEstimatedTokens : 1.0;
  assert.ok(
    ratio <= 1.5,
    `Internal multi-call turn (modelCallCount=${ctx.modelCallCount}) must not pair Call#2 promptTokens=${ctx.promptTokens} with Turn-start dshEstimatedTokens=${ctx.dshEstimatedTokens} (ratio=${ratio.toFixed(2)}x)!`,
  );
});

test('Adv-03.6: buildCompactionPrompt extreme overflow stress (32K / 128K / 200K / undefined)', () => {
  const hugeMessages = [
    user('INITIAL_GOAL: refactor distributed lock'),
    ...Array.from({ length: 30 }, (_, i) => [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'R'.repeat(10000) },
          { type: 'text', text: `STEP_${i}_ANALYSIS ` + 'M'.repeat(15000) },
          { type: 'tool-call', id: `c-${i}`, name: 'run', arguments: JSON.stringify({ cmd: 'echo ' + i, blob: 'Z'.repeat(5000) }) },
        ],
      },
      { role: 'tool', toolCallId: `c-${i}`, isError: i % 5 === 0, content: [{ type: 'text', text: `OUT_${i} ` + 'T'.repeat(12000) }] },
    ]).flat(),
    user('FINAL_INSTRUCTION: summarize concisely'),
  ];

  for (const cw of [32000, 128000, 200000, undefined]) {
    const budget = compactionMaxPromptChars(cw, 8192);
    const built = buildCompactionPrompt({ messages: hugeMessages, maxTokens: 8192, contextWindow: cw });
    assert.ok(built.stats.promptChars <= budget + 2000, `cw=${cw}: promptChars=${built.stats.promptChars} exceeded budget=${budget}`);
    assert.match(built.text, /INITIAL_GOAL: refactor distributed lock/);
    assert.match(built.text, /FINAL_INSTRUCTION: summarize concisely/);
    assert.equal(built.stats.droppedReasoningBlocks, 30);
  }
});
