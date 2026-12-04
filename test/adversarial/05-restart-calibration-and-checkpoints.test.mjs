import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { hasUsableCheckpointSync, newDirectory, publish, sweep, claim } from '../../src/checkpoints.js';
import { installCursorContextMeter } from '../../src/context.js';
import { agentSessionIdentity, historyIdentity, sessionConfigIdentity, stableHistory } from '../../src/native.js';
import { createPool } from '../../src/pool.js';
import { CursorTransport } from '../../src/transport.js';
import { makeVerifiedCheckpointMeta, seedPublishedCheckpoint, wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text, replayState) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  ...(replayState ? { source: { replayState } } : {}),
});
const systemMsg = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });
const runtimeSnap = text => ({
  role: 'user',
  source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'working-directory:current', text }] },
  content: [{ type: 'text', text }],
});

const makeMsgEvent = (seq, promptTokens, extra = {}, recoveryMode = 'native_reuse') => ({
  seq,
  type: 'assistant/message',
  surfaceOp: 'append',
  data: {
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    stream: [{
      chunk: {
        type: 'finish',
        replayState: {
          response: {
            protocol: 'cursor-native-v1',
            accountRef: 'acct-a',
            lifecycle: { action: 'reuse', recoveryMode },
            ...(promptTokens !== null ? {
              sdkContext: {
                promptTokens,
                outputTokens: 200,
                uncachedInputTokens: 1000,
                cacheReadTokens: Math.max(0, promptTokens - 1000),
                cacheWriteTokens: 0,
                ...extra,
              },
            } : {}),
          },
        },
      },
    }],
  },
});

test('Adv-05.1: calibration EWMA, [1.0, 3.5] clamp, 3999/4000 threshold, and exact restart recovery across compaction & semantic_rebuild', () => {
  const header = { config: { provider: 'cursor', model: 'claude' }, tools: [] };
  const events = [
    { seq: 0, type: 'request/header', data: { header } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { message: user('u1') } },
    // 1) Under 4000 baseline (3999) -> MUST be ignored!
    makeMsgEvent(2, 12000, { dshEstimatedTokens: 3999 }),
    // 2) Exact 4000 baseline with 0.6x -> clamped to 1.0
    makeMsgEvent(3, 2400, { dshEstimatedTokens: 4000 }),
    // 3) 2.8x -> EWMA: 1.0 * 0.3 + 2.8 * 0.7 = 2.26
    makeMsgEvent(4, 28000, { dshEstimatedTokens: 10000 }),
    // 4) 4.2x -> clamped 3.5 -> EWMA: 2.26 * 0.3 + 3.5 * 0.7 = 0.678 + 2.45 = 3.128
    makeMsgEvent(5, 42000, { dshEstimatedTokens: 10000 }),
    // 5) SDK auto-summary sets hasSdkSummarySinceCompaction = true
    makeMsgEvent(6, null, { sdkSummaries: 1 }),
    // 6) Compaction summary clears hasSdkSummarySinceCompaction while preserving 3.128 factor!
    { seq: 7, type: 'compaction/summary', data: {} },
    { seq: 8, type: 'user/message', surfaceOp: { kind: 'replace', startSeq: 1, endSeq: 6 }, data: { message: user('summary') } },
  ];

  const session = {
    id: 'sess-cal-restart',
    requestHeader: () => header,
    get seq() { return events.length; },
    eventAt: i => events[i],
  };

  let raw = {
    baseline: { kind: 'estimated', tokens: 10000 },
    totalTokens: 10000,
    surfaceTokens: 10000,
    surfaceDeltaTokens: 0,
    nodes: [{ seq: 8, tokens: 10000 }],
  };

  const meterLive = { measure: () => raw };
  const d1 = installCursorContextMeter(meterLive, () => 0, { canReuseNative: () => false });
  const rLive = meterLive.measure(session);
  d1();

  // Brand new meter (empty WeakMap) after simulated DSH restart
  const meterRestarted = { measure: () => raw };
  const d2 = installCursorContextMeter(meterRestarted, () => 0, { canReuseNative: () => false });
  const rRestart = meterRestarted.measure(session);
  d2();

  const expectedFactor = (1.0 * 0.3 + 2.8 * 0.7) * 0.3 + 3.5 * 0.7; // 3.128
  assert.equal(rLive.totalTokens, Math.round(10000 * expectedFactor));
  assert.equal(rRestart.totalTokens, rLive.totalTokens, 'Restarted meter must recover exact EWMA calibration factor');

  // Verify semantic_rebuild also resets hasSdkSummarySinceCompaction
  events.push(makeMsgEvent(9, null, { sdkSummaries: 1 }));
  events.push(makeMsgEvent(10, 20000, { dshEstimatedTokens: 10000 }, 'semantic_rebuild'));
  const meterAfterRebuild = { measure: () => raw };
  const d3 = installCursorContextMeter(meterAfterRebuild, () => 0, { canReuseNative: () => false });
  const rRebuild = meterAfterRebuild.measure(session);
  d3();
  const factorAfterRebuild = expectedFactor * 0.3 + 2.0 * 0.7; // 2.3384
  assert.equal(rRebuild.totalTokens, Math.round(10000 * factorAfterRebuild));
});

test('Adv-05.2: duplicate runtime-context snapshots in options.messages skew adapter dshEstimatedTokens', async t => {
  const sdk = {
    JsonlLocalAgentStore: class {},
    Cursor: { models: { list: async () => [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }] } },
    Agent: {
      create: async () => ({
        agentId: 'agent-rt-dup',
        async send() {
          return {
            async *stream({} = {}) {
              // Noop
            },
            wait: async () => ({ status: 'finished' }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  };
  // Custom send that emits model-call-completed
  sdk.Agent.create = async () => ({
    agentId: 'agent-rt-dup',
    async send(_p, sendOpts) {
      return {
        async *stream() {
          await sendOpts.onDelta?.({
            update: { type: 'model-call-completed', modelCallId: 'm1', usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 } },
          });
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } };
        },
        wait: async () => ({ status: 'finished' }),
      };
    },
    [Symbol.asyncDispose]: async () => {},
  });

  const transport = new CursorTransport({ loadSDK: async () => sdk });
  t.after(() => transport.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'k',
    transport,
    validate: () => true,
  }))();

  const bigSnap = 'Current working directory: "/repo". ' + 'R'.repeat(8000); // ~2000 tokens each
  const baseMsgs = [runtimeSnap(bigSnap), user('hello')];
  const dupMsgs = [runtimeSnap(bigSnap), runtimeSnap(bigSnap), runtimeSnap(bigSnap), runtimeSnap(bigSnap), runtimeSnap(bigSnap), user('hello')];

  const rBase = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 's-rt-1', messages: baseMsgs, tools: [] })) rBase.push(e);
  const rDup = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 's-rt-2', messages: dupMsgs, tools: [] })) rDup.push(e);

  const estBase = rBase.at(-1).replayState.response.sdkContext.dshEstimatedTokens;
  const estDup = rDup.at(-1).replayState.response.sdkContext.dshEstimatedTokens;
  assert.equal(estDup, estBase, `adapter.js estimateRequestTokens must compact duplicate runtime-context snapshots (got ${estDup} vs compacted ${estBase})`);
});

test('Adv-05.3: crash recovery (idle-<deadPid>) & sweep() cleanup of stale busy/claim.lock', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-crash-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Find a guaranteed-nonexistent PID
  let deadPid = 99999999;
  while (true) {
    try { process.kill(deadPid, 0); deadPid += 123; }
    catch (err) { if (err.code === 'ESRCH') break; deadPid += 123; }
  }

  const msgs = [systemMsg('Sys'), user('Hello'), assistant('Hi')];
  const cfgId = sessionConfigIdentity({ model: { id: 'claude' }, tools: [], messages: msgs, sessionId: 'sess-crash' });
  const cpDir = await newDirectory(root, 'sess-crash');
  // Remove busy-<currentPid> and write idle-<deadPid>-... marker simulating process crash
  for (const f of await readdir(cpDir)) if (f.startsWith('busy-')) await rm(join(cpDir, f));
  await writeFile(
    join(cpDir, `idle-${deadPid}-${Date.now()}-11111111-1111-1111-1111-111111111111.json`),
    JSON.stringify(makeVerifiedCheckpointMeta({
      agentId: 'agent-crashed-idle',
      accountRef: 'acct-a',
      configIdentity: cfgId,
      agentIdentity: agentSessionIdentity({ apiKey: 'key-a', model: { id: 'claude' }, tools: [], messages: msgs, sessionId: 'sess-crash' }),
      baseModelId: 'claude',
      committedLength: stableHistory(msgs).length,
      committed: historyIdentity(stableHistory(msgs)),
    })),
  );

  // Also create stale busy-<deadPid> and stale claim.lock directories that sweep() must purge
  const staleBusyDir = await newDirectory(root, 'sess-stale-busy');
  for (const f of await readdir(staleBusyDir)) if (f.startsWith('busy-')) await rm(join(staleBusyDir, f));
  await writeFile(join(staleBusyDir, `busy-${deadPid}`), '');

  const staleLockDir = await newDirectory(root, 'sess-stale-lock');
  await writeFile(join(staleLockDir, 'claim.lock'), String(deadPid));

  await sweep(root);

  const remaining = await readdir(root);
  assert.equal(remaining.length, 1, 'sweep() must purge crashed busy and stale claim.lock dirs while keeping healthy idle-<deadPid>');
  assert.equal(
    hasUsableCheckpointSync(root, 'sess-crash', {
      accountRef: 'acct-a',
      baseModelId: 'claude',
    }),
    true,
    'idle-<deadPid> checkpoint must be usable after crash restart',
  );
});

test('Adv-05.4: cold-restart aliased model (sonnet-latest -> claude-4.5-sonnet) BEFORE pool.refresh() finishes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-cold-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const catalog = [{
    id: 'claude-4.5-sonnet',
    displayName: 'Claude 4.5 Sonnet',
    aliases: ['sonnet-latest'],
    parameters: [],
    variants: [],
  }];
  const rows = [
    {
      id: 'acct-a',
      label: 'acct-a',
      active: true,
      account: {
        status: 'ready',
        fetchedAt: Date.now(),
        data: {
          membership: 'enterprise',
          periodStart: '2026-11-23T00:00:00Z',
          periodEnd: '2026-12-23T00:00:00Z',
          meters: [{ key: 'api', unit: 'percent', used: 50, limit: 100, remaining: 50, percent: 50 }],
        },
      },
    },
    {
      id: 'acct-b',
      label: 'acct-b',
      active: false,
      account: {
        status: 'ready',
        fetchedAt: Date.now(),
        data: {
          membership: 'enterprise',
          periodStart: '2026-11-23T00:00:00Z',
          periodEnd: '2026-12-23T00:00:00Z',
          meters: [{ key: 'api', unit: 'percent', used: 10, limit: 100, remaining: 90, percent: 10 }],
        },
      },
    },
  ];

  // 1) Pre-restart: seal checkpoint under canonical id 'claude-4.5-sonnet' on acct-a
  const committed = [systemMsg('Sys'), user('Hi'), assistant('Hello')];
  const cpDir = await newDirectory(root, 'sess-alias-cold');
  await seedPublishedCheckpoint(cpDir, {
    agentId: 'agent-alias-1',
    accountRef: 'acct-a',
    configIdentity: sessionConfigIdentity({ model: { id: 'claude-4.5-sonnet' }, tools: [], messages: committed, sessionId: 'sess-alias-cold' }),
    agentIdentity: agentSessionIdentity({ apiKey: 'key-acct-a', model: { id: 'claude-4.5-sonnet' }, tools: [], messages: committed, sessionId: 'sess-alias-cold' }),
    baseModelId: 'claude-4.5-sonnet',
    committedLength: stableHistory(committed).length,
    committed: historyIdentity(stableHistory(committed)),
  });

  // 2) Cold restart: createPool with loadDefaults + loadUsageCache, BEFORE pool.refresh() runs!
  const usageCache = {
    version: 1,
    updatedAt: Date.now(),
    accounts: {
      'acct-a': { fetchedAt: Date.now(), data: rows[0].account.data },
      'acct-b': { fetchedAt: Date.now(), data: rows[1].account.data },
    },
  };
  const coldPool = createPool({
    accounts: { list: () => rows.map(({ id, label, active }) => ({ id, label, active })), all: async () => ({ accounts: rows }) },
    resolve: async id => 'key-' + id,
    catalog: async () => catalog,
    loadDefaults: () => ({ 'claude-4.5-sonnet': 'acct-b' }),
    loadUsageCache: () => usageCache,
  });
  t.after(() => coldPool.close());

  let resumed = 0;
  const sdk = wrapMockSdk({
    Cursor: { models: { list: async () => catalog } },
    Agent: {
      resume: async () => {
        resumed++;
        return {
          agentId: 'agent-alias-1',
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'resumed cold' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 10 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
      create: async () => ({
        agentId: 'agent-fresh-cold',
        async send() {
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'fresh cold' }] } }; },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 10 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });

  const tr = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(() => tr.close());
  const adapter = new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: tr,
    routeAccount: coldPool.route,
    plannedAccount: coldPool.plannedRef,
    canonicalModelId: coldPool.canonicalId,
    validate: () => true,
  }))();

  const ev = [];
  for await (const e of adapter.stream({
    model: 'sonnet-latest',
    sessionId: 'sess-alias-cold',
    messages: [systemMsg('Sys'), user('Hi'), assistant('Hello', { response: { protocol: 'cursor-native-v1', accountRef: 'acct-a' } }), user('Follow-up')],
    tools: [],
  })) ev.push(e);

  const fin = ev.at(-1);
  assert.equal(resumed, 1, 'Cold restart before pool.refresh() must resolve alias and resume checkpoint on acct-a');
  assert.equal(fin.replayState.response.accountRef, 'acct-a');
  assert.equal(fin.replayState.response.lifecycle.recoveryMode, 'native_checkpoint_resume');
  await tr.close();
});

test('Adv-05.5: multiple checkpoints on disk (corrupt, expired, older vs newer committedLength)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-multi-cp-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const u1 = user('U1');
  const a1 = assistant('A1');
  const u2 = user('U2');
  const a2 = assistant('A2');
  const u3 = user('U3');
  const msgs2 = [u1, a1];
  const msgs4 = [u1, a1, u2, a2];
  const fullMsgs = [u1, a1, u2, a2, u3];

  // Corrupt dir
  const corruptDir = await newDirectory(root, 'sess-multi');
  for (const f of await readdir(corruptDir)) if (f.startsWith('busy-')) await rm(join(corruptDir, f));
  await writeFile(join(corruptDir, `ready-${Date.now()}-00000000-0000-0000-0000-000000000001.json`), '{bad json');

  // Expired dir
  const expiredDir = await newDirectory(root, 'sess-multi');
  for (const f of await readdir(expiredDir)) if (f.startsWith('busy-')) await rm(join(expiredDir, f));
  await writeFile(
    join(expiredDir, `ready-1-00000000-0000-0000-0000-000000000002.json`),
    JSON.stringify({ agentId: 'expired', committedLength: 2, committed: historyIdentity(stableHistory(msgs2)) }),
  );

  // Older valid checkpoint (committedLength: 2) AND newer valid checkpoint (committedLength: 4)
  // Note: fullMsgs is [u1, a1, u2, a2, u3] — if suffix is [u2, u3] (not all user!), msgs2 won't match here;
  // so use consecutive user turns [u1, u2, u3] so BOTH committedLength=1 and committedLength=2 match suffix.every(user)!
  const userChain = [user('U1'), user('U2'), user('U3')];
  const olderDir = await newDirectory(root, 'sess-multi-2');
  for (const f of await readdir(olderDir)) if (f.startsWith('busy-')) await rm(join(olderDir, f));
  await writeFile(
    join(olderDir, `ready-10000000000000-00000000-0000-0000-0000-000000000003.json`),
    JSON.stringify({ agentId: 'older-len-1', committedLength: 1, committed: historyIdentity(userChain.slice(0, 1)) }),
  );
  // Wait? ready-10000000000000 would be expired if Date.now() is ~1.79e12; use Date.now() - 10000 vs Date.now()!
  await rm(join(olderDir, `ready-10000000000000-00000000-0000-0000-0000-000000000003.json`));
  const tOld = Date.now() - 10000;
  const tNew = Date.now();
  await writeFile(
    join(olderDir, `ready-${tOld}-00000000-0000-0000-0000-000000000003.json`),
    JSON.stringify(makeVerifiedCheckpointMeta({ agentId: 'older-len-1', committedLength: 1, committed: historyIdentity(userChain.slice(0, 1)) })),
  );

  const newerDir = await newDirectory(root, 'sess-multi-2');
  for (const f of await readdir(newerDir)) if (f.startsWith('busy-')) await rm(join(newerDir, f));
  await writeFile(
    join(newerDir, `ready-${tNew}-00000000-0000-0000-0000-000000000004.json`),
    JSON.stringify(makeVerifiedCheckpointMeta({ agentId: 'newer-len-2', committedLength: 2, committed: historyIdentity(userChain.slice(0, 2)) })),
  );

  // Also valid dir for sess-multi alongside corrupt & expired
  const validDir = await newDirectory(root, 'sess-multi');
  await publish(validDir, makeVerifiedCheckpointMeta({ agentId: 'valid-agent', committedLength: 2, committed: historyIdentity(stableHistory(msgs2)) }));

  const claimedValid = await claim(root, 'sess-multi', data => data.committed === historyIdentity(stableHistory(msgs2)));
  assert.equal(claimedValid?.agentId, 'valid-agent', 'claim() must skip corrupt & expired dirs and claim valid checkpoint');

  const claimedNewest = await claim(root, 'sess-multi-2', data =>
    data.committed === historyIdentity(userChain.slice(0, data.committedLength)),
  );
  assert.equal(claimedNewest?.agentId, 'newer-len-2', 'claim() should deterministically pick newest checkpoint when multiple match');
});
