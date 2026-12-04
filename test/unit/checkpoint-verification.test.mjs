import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { AgentNotFoundError, UnknownAgentError } from '@cursor/sdk';
import { CursorTransport } from '../../src/transport.js';
import { checkpointRoot, newDirectory, publish, claim, hasUsableCheckpointSync, sweep } from '../../src/checkpoints.js';
import {
  CHECKPOINT_STORE_VERSION,
  openCheckpointStore,
  verifyCommittedCheckpoint,
  verifyResumeCheckpoint,
} from '../../src/checkpoint-store.js';
import { buildCursorPrompt } from '../../src/request-context.js';
import { commitMockCheckpoint, encodeConversationStateRoot, wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });

test('openCheckpointStore uses official SqliteLocalAgentStore with persistRunEvents:false and refuses silent downgrade', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sqlite-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Official SQLite store opens cleanly with persistRunEvents: false
  const store = await openCheckpointStore(dir);
  assert.equal(store.storeVersion, CHECKPOINT_STORE_VERSION);
  assert.equal(store.persistRunEvents, false);
  const committed = await commitMockCheckpoint(store, {
    agentId: 'agent-sqlite-1',
    cwd: dir,
    promptText: 'Turn 1',
    assistantText: 'Reply 1',
  });
  const check = await verifyCommittedCheckpoint(store, {
    agentId: 'agent-sqlite-1',
    runId: committed.runId,
    requestId: committed.requestId,
    expectedPromptText: 'Turn 1',
    expectedAssistantText: 'Reply 1',
  });
  assert.equal(check.ok, true);
  await store.dispose();

  // Verify SQLite files exist on disk and handles are released so rm works
  const stateFiles = await readdir(join(dir, 'state'));
  assert.ok(stateFiles.includes('index.db'), `Expected SQLite index.db, got ${JSON.stringify(stateFiles)}`);

  // 2. When official SqliteLocalAgentStore is unavailable, refuse silent fallback to JsonlLocalAgentStore
  await assert.rejects(
    () => openCheckpointStore(dir, { loadSqliteStore: async () => ({}) }),
    { code: 'CURSOR_STORE_UNAVAILABLE' },
  );
});

test('real amnesia cases: stalled checkpoint, pending_tool_calls, and truncated final assistant all fail closed and recover from DSH history', async t => {
  const cases = [
    {
      name: 'stalled latestCheckpoint (4374edf3 / 79050035 / b4880971)',
      fault: () => ({ skipAdvancePointer: true }),
      expectedDetail: 'checkpoint_not_advanced',
    },
    {
      name: 'mid-turn pending_tool_calls (4374edf3 T4 / 213dce55 / b1a14e21)',
      fault: () => ({ pendingToolCalls: ['{"id":"1","role":"assistant","content":[{"type":"tool-call"}]}'] }),
      expectedDetail: 'pending_tool_calls_present',
    },
    {
      name: 'final message stuck on tool role instead of assistant (0761e447 / e5316f9c)',
      fault: () => ({ overrideFinalMessage: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't1', result: 'ok' }] } }),
      expectedDetail: 'final_message_not_assistant',
    },
    {
      name: 'wrong turn request_id in committed turn blob',
      fault: () => ({ wrongRequestId: 'req-from-previous-turn' }),
      expectedDetail: 'turn_request_id_mismatch',
    },
    {
      name: 'committed prompt boundary does not match sent prompt',
      fault: () => ({ overrideUserText: 'stale turn prompt' }),
      expectedDetail: 'turn_prompt_boundary_mismatch',
    },
    {
      name: 'unclosed tool-call inside current-turn delta',
      fault: ctx => ({
        toolCalls: [{ id: 'tc-open', name: 'work' }],
        unclosedToolCallId: 'tc-open',
      }),
      expectedDetail: 'unclosed_tool_calls_in_delta',
    },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async st => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-amnesia-case-'));
      let creates = 0;
      let sends = 0;
      const prompts = [];
      const degradations = [];

      const sdk = wrapMockSdk({
        Agent: {
          create: async options => {
            const id = `agent-${++creates}`;
            return {
              agentId: id,
              async send(prompt) {
                const n = ++sends;
                prompts.push(typeof prompt === 'string' ? prompt : prompt.text);
                return {
                  async *stream() {
                    if (n === 2 && tc.name.includes('unclosed tool-call')) {
                      await options.local.customTools.work.execute({}, { toolCallId: 'tc-open' });
                    }
                    yield { type: 'assistant', message: { content: [{ type: 'text', text: `answer-${n}` }] } };
                  },
                  wait: async () => ({ status: 'finished' }),
                };
              },
              async [Symbol.asyncDispose]() {},
            };
          },
        },
      }, {
        onBeforeCommit: ctx => (sends === 2 ? tc.fault(ctx) : undefined),
      });

      const transport = new CursorTransport({
        checkpointRoot: root,
        loadSDK: async () => sdk,
        requestDiagnostics: {
          run: (_s, _r, fn) => fn({
            lifecycle() {},
            degradation(d) { degradations.push(d); },
            result() {},
          }),
        },
      });
      st.after(async () => {
        await transport.close();
        await rm(root, { recursive: true, force: true });
      });

      const tools = tc.name.includes('unclosed tool-call') ? [{ name: 'work', parameters: {} }] : [];
      const runTurn = async (messages, extra = {}) => {
        const events = [];
        for await (const e of transport.stream({
          apiKey: 'k',
          sessionId: 'sess-amnesia',
          model: { id: 'gemini-4-neon' },
          tools,
          validate: () => true,
          messages,
          prompt: () => buildCursorPrompt({ messages }),
          ...extra,
        })) events.push(e);
        return events;
      };

      // Turn 1: healthy commit -> enters idle & verified checkpoint
      const m1 = [msg('user', 'FACT_TURN_1')];
      await runTurn(m1);
      assert.equal(creates, 1);
      assert.ok(transport.idle.has('sess-amnesia'));

      // Turn 2: reuses agent-1 natively, then hits injected SDK checkpoint fault during commit
      const m2 = [...m1, msg('assistant', 'answer-1'), msg('user', 'FACT_TURN_2')];
      let ev2 = await runTurn(m2);
      const tcEv = ev2.find(e => e.type === 'tool-call');
      let m2Final = m2;
      if (tcEv) {
        const tok = ev2.find(e => e.type === 'continuation').token;
        m2Final = [...m2, { role: 'assistant', content: [tcEv] }, { role: 'tool', toolCallId: tcEv.id, content: [{ type: 'text', text: 'tool-done' }] }];
        ev2 = await runTurn(m2Final, { continuation: tok });
      }
      // Fault MUST be caught at seal() -> NOT cached in idle, NO dirty checkpoint kept!
      assert.equal(transport.idle.has('sess-amnesia'), false, 'Corrupt checkpoint must never enter idle cache');
      assert.ok(
        degradations.some(d => d.kind === 'checkpoint_verification_failed' && d.detail.startsWith(tc.expectedDetail)),
        `Expected degradation ${tc.expectedDetail}, got ${JSON.stringify(degradations)}`,
      );

      // Turn 3: MUST automatically rebuild from authoritative DSH history (containing BOTH FACT_TURN_1 and FACT_TURN_2!)
      const m3 = [...m2Final, msg('assistant', 'answer-2'), msg('user', 'FOLLOW_UP_TURN_3')];
      const ev3 = await runTurn(m3);
      assert.equal(creates, 2, 'Turn 3 must create a clean rebuilt agent instead of reusing stale checkpoint');
      assert.equal(ev3.find(e => e.type === 'lifecycle')?.recoveryMode, 'semantic_rebuild');
      assert.match(prompts.at(-1), /FACT_TURN_1/, 'Rebuilt prompt must preserve Turn 1 context');
      assert.match(prompts.at(-1), /FACT_TURN_2/, 'Rebuilt prompt must preserve Turn 2 context');
      assert.match(prompts.at(-1), /FOLLOW_UP_TURN_3/, 'Rebuilt prompt must include Turn 3 query');
    });
  }
});

test('pre-resume & pre-idle integrity checks catch on-disk SQLite drift and reject legacy unverified JSONL checkpoints', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-drift-legacy-'));

  // 1. Legacy JSONL checkpoint (no storeVersion / verified proof) is cleanly rejected without migration
  const legacyDir = await newDirectory(root, 'sess-legacy');
  await publish(legacyDir, {
    agentId: 'legacy-agent',
    accountRef: 'acct-a',
    baseModelId: 'gemini-4-neon',
    committedLength: 2,
    committed: 'legacy-hash',
  });
  assert.equal(hasUsableCheckpointSync(root, 'sess-legacy'), false, 'Legacy unverified checkpoint must not be reported reusable');
  let missCode;
  const legacyClaim = await claim(root, 'sess-legacy', () => true, (_m, code) => { missCode = code; });
  assert.equal(legacyClaim, undefined);
  assert.equal(missCode, 'checkpoint_store_incompatible');

  // 2. Tampering on-disk SQLite root between restarts is caught BEFORE Agent.resume()
  let creates = 0;
  let resumes = 0;
  const prompts = [];
  const sdk = wrapMockSdk({
    Agent: {
      create: async () => ({
        agentId: `agent-${++creates}`,
        async send(prompt) {
          prompts.push(typeof prompt === 'string' ? prompt : prompt.text);
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
            wait: async () => ({ status: 'finished' }),
          };
        },
        async [Symbol.asyncDispose]() {},
      }),
      resume: async () => {
        resumes++;
        throw new Error('Agent.resume must not run when verifyResumeCheckpoint detects on-disk corruption');
      },
    },
  });

  const t1 = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  const m1 = [msg('user', 'ORIGINAL_CONTEXT')];
  for await (const _ of t1.stream({ apiKey: 'k', sessionId: 'sess-tamper', model: { id: 'm' }, messages: m1, prompt: () => buildCursorPrompt({ messages: m1 }) })) {}
  await t1.close();

  // Corrupt the SQLite store on disk by pointing latestCheckpoint to a drifted blob
  const dirs = (await readdir(root)).filter(d => d !== legacyDir.split(/[\\/]/).pop());
  assert.equal(dirs.length, 1);
  const cpDir = join(root, dirs[0]);
  const store = await openCheckpointStore(cpDir);
  const ag = await store.agents.get({ agentId: 'agent-1' });
  const corruptRoot = encodeConversationStateRoot({ rootMsgBlobIds: [], turnBlobIds: [], pendingToolCalls: ['dangling'] });
  const fakeId = 'f'.repeat(64);
  await store.checkpoints.create({ agentId: 'agent-1', blobId: fakeId, data: corruptRoot });
  await store.agents.update({ agent: { ...ag, latestCheckpoint: { schemaVersion: 1, rootBlobId: fakeId } } });
  await store.dispose();

  const t2 = new CursorTransport({ checkpointRoot: root, loadSDK: async () => sdk });
  t.after(async () => {
    await t2.close();
    await rm(root, { recursive: true, force: true });
  });
  const m2 = [...m1, msg('assistant', 'ok'), msg('user', 'AFTER_TAMPER')];
  const ev2 = [];
  for await (const e of t2.stream({ apiKey: 'k', sessionId: 'sess-tamper', model: { id: 'm' }, messages: m2, prompt: () => buildCursorPrompt({ messages: m2 }) })) ev2.push(e);

  assert.equal(resumes, 0, 'Corrupt SQLite checkpoint must be rejected before SDK Agent.resume');
  assert.equal(creates, 2, 'Must fall back cleanly to semantic_rebuild');
  assert.equal(ev2.find(e => e.type === 'lifecycle')?.recoveryMode, 'semantic_rebuild');
  assert.match(prompts.at(-1), /ORIGINAL_CONTEXT/);
  assert.match(prompts.at(-1), /AFTER_TAMPER/);
});

test('long session with 500 referenced history blobs hydrates only the root on reuse checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-long-sqlite-'));
  const store = await openCheckpointStore(root);
  const release = store.retainAgent('agent-long'); // The live SDK agent keeps this hold through idle reuse.
  t.after(async () => {
    await release();
    await store.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const initialHistory = Array.from({ length: 500 }, (_, i) => i + ':' + 'x'.repeat(10 * 1024));
  const get = store.checkpoints.get;
  let reads = 0;
  store.checkpoints.get = input => { reads++; return get(input); };
  let previous = null;
  const verifyDurations = [];
  const resumeCheckDurations = [];
  for (let turn = 1; turn <= 12; turn++) {
    const hasTools = turn % 3 === 0;
    const commit = await commitMockCheckpoint(store, {
      agentId: 'agent-long',
      cwd: root,
      promptText: `Turn ${turn} prompt`,
      assistantText: `Turn ${turn} reply`,
      toolCalls: hasTools ? [{ id: `t-${turn}-1`, name: 'read' }, { id: `t-${turn}-2`, name: 'grep' }] : [],
      initialHistory: turn === 1 ? initialHistory : [],
    });

    const startReads = reads;
    const t0 = performance.now();
    const res = await verifyCommittedCheckpoint(store, {
      agentId: 'agent-long',
      runId: commit.runId,
      requestId: commit.requestId,
      previous,
      expectedPromptText: `Turn ${turn} prompt`,
      expectedAssistantText: `Turn ${turn} reply`,
      expectedHadTools: hasTools,
    });
    verifyDurations.push(performance.now() - t0);
    assert.equal(res.ok, true, `Turn ${turn} verification failed: ${JSON.stringify(res)}`);

    assert.ok(res.proof.sdkRootMsgCount >= 503);
    assert.ok(reads - startReads <= 10, 'Sealing must not hydrate historical message bodies');

    const beforeResume = reads;
    const t1 = performance.now();
    const pre = await verifyResumeCheckpoint(store, 'agent-long', res.proof);
    resumeCheckDurations.push(performance.now() - t1);
    assert.equal(pre.ok, true, `Turn ${turn} resume check failed: ${JSON.stringify(pre)}`);
    assert.equal(reads - beforeResume, 1, 'Pre-resume reads the root and scans only the blob index');
    previous = res.proof;
  }

  const median = arr => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const p50VerifyMs = median(verifyDurations);
  const p50ResumeMs = median(resumeCheckDurations);
  assert.ok(p50VerifyMs < 30, `Expected checkpoint seal p50 < 30ms with referenced history, got ${p50VerifyMs.toFixed(2)}ms`);
  assert.ok(p50ResumeMs < 25, `Expected resume check p50 < 25ms with referenced history, got ${p50ResumeMs.toFixed(2)}ms`);

  // Also verify sweep() accurately accounts for SQLite directory sizes without errors
  await sweep(root);
});

test('accepts clean Claude terminal assistant carried in pending_tool_calls[0] without tool-call parts while rejecting dangling tool-calls', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-claude-pending-'));
  const store = await openCheckpointStore(dir);
  t.after(async () => {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  // Clean Claude tool-turn completion: root_prompt_messages_json ends on role:tool,
  // while pending_tool_calls[0] holds the completed assistant reply (zero tool-call parts).
  const turn1 = await commitMockCheckpoint(store, {
    agentId: 'agent-claude',
    cwd: dir,
    promptText: 'Inspect repo',
    assistantText: 'All done on Claude',
    toolCalls: [{ id: 'tc-1', name: 'read_file' }],
    overrideFinalMessage: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'tc-1', result: 'content' }] },
    pendingToolCalls: [JSON.stringify({ id: '1', role: 'assistant', content: [{ type: 'reasoning', text: 'Done' }, { type: 'text', text: 'All done on Claude' }] })],
  });

  const v1 = await verifyCommittedCheckpoint(store, {
    agentId: 'agent-claude',
    runId: turn1.runId,
    requestId: turn1.requestId,
    expectedPromptText: 'Inspect repo',
    expectedAssistantText: 'All done on Claude',
    expectedHadTools: true,
  });
  assert.equal(v1.ok, true, `Expected clean Claude pending_tool_calls[0] reply to pass, got ${JSON.stringify(v1)}`);
  assert.equal((await store.loadCheckpoint('agent-claude')).pendingToolCalls.length, 1);
  const terminalBlob = await store.checkpoints.get({ agentId: 'agent-claude', blobId: turn1.finalBlobId });
  assert.equal(JSON.parse(Buffer.from(terminalBlob).toString('utf8')).role, 'tool');

  const pre1 = await verifyResumeCheckpoint(store, 'agent-claude', v1.proof);
  assert.equal(pre1.ok, true);

  // Real dangling tool-call inside pending_tool_calls[0] MUST still be rejected!
  const turn2 = await commitMockCheckpoint(store, {
    agentId: 'agent-claude',
    cwd: dir,
    promptText: 'Next step',
    assistantText: 'Should fail',
    overrideFinalMessage: { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'tc-2', result: 'r' }] },
    pendingToolCalls: [JSON.stringify({ id: '1', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'tc-dangling', toolName: 'edit', args: {} }] })],
  });
  const v2 = await verifyCommittedCheckpoint(store, {
    agentId: 'agent-claude',
    runId: turn2.runId,
    requestId: turn2.requestId,
    previous: v1.proof,
    expectedPromptText: 'Next step',
    expectedAssistantText: 'Should fail',
    expectedHadTools: true,
  });
  assert.equal(v2.ok, false);
  assert.equal(v2.reason, 'pending_tool_calls_present');
});

test('checkpoint rejects a partial reply and an unclosed call before the last 64 messages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-tool-chain-'));
  const store = await openCheckpointStore(root);
  t.after(async () => {
    await store.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const final = 'All of the final reply must survive including its last character.';
  const tools = Array.from({ length: 40 }, (_, i) => ({ id: 'call-' + i }));
  const cases = [
    ['partial', { overrideFinalMessage: { role: 'assistant', content: final.at(-1) } }, 'final_assistant_text_mismatch'],
    ['dangling', { unclosedToolCallId: tools[0].id }, 'unclosed_tool_calls_in_delta'],
    ['complete', {}, undefined],
  ];
  for (const [agentId, options, reason] of cases) {
    const c = await commitMockCheckpoint(store, { agentId, cwd: root, assistantText: final, toolCalls: tools, ...options });
    assert.ok(c.rootMsgCount > 64);
    const result = await verifyCommittedCheckpoint(store, {
      agentId, runId: c.runId, requestId: c.requestId, expectedAssistantText: final, expectedHadTools: true,
    });
    assert.equal(result.ok, !reason, agentId);
    assert.equal(result.reason, reason);
  }
});

test('a disk claim cannot reuse a sealed root with a missing earlier blob or changed bytes under the same ID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const fault of ['missing', 'overwritten']) {
    const directory = await newDirectory(root, fault);
    const agentId = 'agent-' + fault;
    const store = await openCheckpointStore(directory);
    const c = await commitMockCheckpoint(store, { agentId, cwd: directory, initialHistory: ['historical fact'] });
    const result = await verifyCommittedCheckpoint(store, { agentId, runId: c.runId, expectedAssistantText: 'ok' });
    assert.equal(result.ok, true);
    await store.dispose();
    await publish(directory, { agentId, storeVersion: CHECKPOINT_STORE_VERSION, verified: result.proof });
    const altered = await openCheckpointStore(directory);
    try {
      if (fault === 'missing') {
        await altered.checkpoints.delete({ filter: { agentIds: [agentId], blobIds: [c.rootMsgBlobIds[1]] } });
      } else {
        const replaced = [...c.rootMsgBlobIds];
        replaced[1] = c.rootMsgBlobIds[0];
        const data = encodeConversationStateRoot({ rootMsgBlobIds: replaced, turnBlobIds: [c.turnBlobId] });
        await altered.checkpoints.update({ agentId, blobId: c.rootBlobId, data });
      }
    } finally { await altered.dispose(); }
    const saved = await claim(root, fault, () => true);
    assert.equal(saved.directory, directory);
    const resumedStore = await openCheckpointStore(saved.directory);
    try {
      const check = await verifyResumeCheckpoint(resumedStore, agentId, saved.metadata.verified);
      assert.equal(check.reason, fault === 'missing' ? 'checkpoint_inventory_drifted' : 'checkpoint_blob_corrupt');
    } finally { await resumedStore.dispose(); }
  }
});

test('a summary archive must exist along with its referenced messages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-archive-'));
  const store = await openCheckpointStore(root);
  t.after(async () => {
    await store.dispose();
    await rm(root, { recursive: true, force: true });
  });
  for (const fault of ['archive', 'archived-message']) {
    const agentId = 'agent-' + fault;
    const first = await commitMockCheckpoint(store, { agentId, cwd: root, promptText: 'important prior fact' });
    const second = await commitMockCheckpoint(store, { agentId, cwd: root, promptText: 'summary turn', sdkSummarized: true });
    const input = { agentId, runId: second.runId, sdkSummarized: true, expectedAssistantText: 'ok' };
    const checked = await verifyCommittedCheckpoint(store, input);
    assert.equal(checked.ok, true);
    const blobId = fault === 'archive' ? second.archiveBlobIds[0] : first.rootMsgBlobIds[1];
    await store.checkpoints.delete({ filter: { agentIds: [agentId], blobIds: [blobId] } });
    const check = await verifyCommittedCheckpoint(store, input);
    assert.equal(check.reason, fault === 'archive' ? 'summary_archive_missing' : 'summary_archive_reference_missing');
    assert.equal((await verifyResumeCheckpoint(store, agentId, checked.proof)).reason, 'checkpoint_inventory_drifted');
  }
});

test('SDK summary telemetry cannot justify a rewritten checkpoint without stored summary state', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-false-summary-'));
  const store = await openCheckpointStore(directory);
  t.after(async () => {
    await store.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const agentId = 'agent-summary';
  const first = await commitMockCheckpoint(store, { agentId, cwd: directory, promptText: 'Important earlier context' });
  const verified = await verifyCommittedCheckpoint(store, { agentId, runId: first.runId, expectedAssistantText: 'ok' });
  assert.equal(verified.ok, true);
  const second = await commitMockCheckpoint(store, { agentId, cwd: directory, promptText: 'Follow up', sdkSummarized: true });
  const data = encodeConversationStateRoot({ rootMsgBlobIds: second.rootMsgBlobIds, turnBlobIds: [second.turnBlobId] });
  const rootBlobId = createHash('sha256').update(data).digest('hex');
  const ref = { schemaVersion: 1, rootBlobId };
  await store.checkpoints.create({ agentId, blobId: rootBlobId, data });
  const agent = await store.agents.get({ agentId });
  const run = await store.runs.get({ agentId, runId: second.runId });
  await store.agents.update({ agent: { ...agent, latestCheckpoint: ref } });
  await store.runs.update({ run: { ...run, latestCheckpointRef: ref } });
  const check = await verifyCommittedCheckpoint(store, {
    agentId, runId: second.runId, previous: verified.proof, sdkSummarized: true, expectedAssistantText: 'ok',
  });
  assert.equal(check.reason, 'turn_prefix_boundary_mismatch');
});

test('SDK stream summary after a tool handoff preserves isolated disk resume with only the new prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-checkpoint-summary-reuse-'));
  const current = join(root, basename(checkpointRoot));
  assert.notEqual(basename(current), 'checkpoints-v1', 'A rollback must not see the SQLite generations');
  let creates = 0, resumes = 0, sends = 0, completedTools = 0;
  const prompts = [];
  const makeAgent = (agentId, options) => ({
    agentId,
    async send(prompt) {
      const turn = ++sends;
      prompts.push(typeof prompt === 'string' ? prompt : prompt.text);
      const reply = 'answer ' + turn;
      return {
        async *stream() {
          if (turn === 2) {
            await options.local.customTools.read.execute({}, { toolCallId: 'tool-summary' });
            completedTools++;
            yield { type: 'summary', status: 'running' };
            yield { type: 'summary', status: 'completed' };
          }
          yield { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } };
        },
        async wait() { return { status: 'finished', result: reply }; },
      };
    },
    async [Symbol.asyncDispose]() {},
  });
  const sdk = wrapMockSdk({ Agent: {
    async create(options) { return makeAgent('agent-' + ++creates, options); },
    async resume(id, options) { resumes++; return makeAgent(id, options); },
  } }, { onBeforeCommit: ctx => ctx.sdkSummarized ? { archiveCurrentTools: true } : {} });
  const first = new CursorTransport({ checkpointRoot: current, loadSDK: async () => sdk });
  const second = new CursorTransport({ checkpointRoot: current, loadSDK: async () => sdk });
  t.after(async () => {
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  });
  const read = async (transport, messages, continuation) => {
    const events = [];
    for await (const e of transport.stream({
      apiKey: 'k', sessionId: 'summary', model: { id: 'm' }, messages, continuation,
      tools: [{ name: 'read', parameters: {} }], validate: () => true,
      prompt: () => buildCursorPrompt({ messages }),
    })) events.push(e);
    return events;
  };
  const m1 = [msg('user', 'ORIGINAL_SUMMARY_FACT')];
  await read(first, m1);
  const m2 = [...m1, msg('assistant', 'answer 1'), msg('user', 'summarize after tool')];
  const handoff = await read(first, m2);
  const call = handoff.find(e => e.type === 'tool-call');
  const continued = [...m2, { role: 'assistant', content: [call] }, { ...msg('tool', 'read result'), toolCallId: call.id }];
  const events = await read(first, continued, handoff.find(e => e.type === 'continuation').token);
  assert.deepEqual(events.filter(e => e.type === 'sdk-summary').map(e => e.status), ['running', 'completed']);
  assert.ok(first.idle.has('summary'));
  await first.close();
  const m3 = [...continued, msg('assistant', 'answer 2'), msg('user', 'FOLLOW_UP_ONLY')];
  const resumed = await read(second, m3);
  assert.equal(resumed.find(e => e.type === 'lifecycle')?.recoveryMode, 'native_checkpoint_resume');
  assert.deepEqual([creates, resumes, completedTools], [1, 1, 1]);
  assert.match(prompts.at(-1), /FOLLOW_UP_ONLY/);
  assert.doesNotMatch(prompts.at(-1), /ORIGINAL_SUMMARY_FACT/);
});

test('NativeBridge.beginRun resets per-turn stats so native_reuse text turns seal cleanly and zero-side-effect failures still trigger NATIVE_REUSE_UNAVAILABLE', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bridge-stats-reset-'));
  let creates = 0;
  let sends = 0;
  let nextStreamError = null;
  const diagResults = [];
  const sdk = wrapMockSdk({
    Agent: {
      create: async options => {
        const id = `agent-stats-${++creates}`;
        return {
          agentId: id,
          async send() {
            const n = ++sends;
            return {
              async *stream() {
                if (nextStreamError) {
                  const err = nextStreamError;
                  nextStreamError = null;
                  throw err;
                }
                if (n === 1) {
                  await options.local.customTools.read.execute({}, { toolCallId: 'tc-turn-1' });
                }
                yield { type: 'assistant', message: { content: [{ type: 'text', text: `reply-${n}` }] } };
              },
              async wait() { return { status: 'finished', result: `reply-${n}` }; },
            };
          },
          async [Symbol.asyncDispose]() {},
        };
      },
    },
  });

  const transport = new CursorTransport({
    checkpointRoot: root,
    loadSDK: async () => sdk,
    requestDiagnostics: {
      run: (_s, _r, fn) => fn({
        lifecycle() {},
        degradation() {},
        toolBatch() {},
        result(_status, _phase, _run, _res, _fail, _err, summary) { diagResults.push(summary); },
      }),
    },
  });
  t.after(async () => {
    await transport.close();
    await rm(root, { recursive: true, force: true });
  });

  const read = async (messages, extra = {}) => {
    const events = [];
    for await (const e of transport.stream({
      apiKey: 'k', sessionId: 'sess-stats', model: { id: 'm' },
      tools: [{ name: 'read', parameters: {} }], validate: () => true,
      messages, prompt: () => buildCursorPrompt({ messages }),
      ...extra,
    })) events.push(e);
    return events;
  };

  // Turn 1: dispatches 1 tool call and finishes cleanly
  const m1 = [msg('user', 'run a tool')];
  const h1 = await read(m1);
  const tc1 = h1.find(e => e.type === 'tool-call');
  assert.ok(tc1);
  const m1Cont = [...m1, { role: 'assistant', content: [tc1] }, { ...msg('tool', 'ok'), toolCallId: tc1.id }];
  const ev1 = await read(m1Cont, { continuation: h1.find(e => e.type === 'continuation').token });
  assert.equal(ev1.find(e => e.type === 'diagnostic')?.summary?.toolBridge?.dispatched, 1);
  assert.equal(diagResults.at(-1)?.toolCallsDispatched, 1);
  assert.ok(transport.idle.has('sess-stats'));

  // Turn 2: text-only native_reuse turn MUST see dispatched === 0, pass seal() (expectedHadTools === false), and stay cached in idle
  const m2 = [...m1Cont, msg('assistant', 'reply-1'), msg('user', 'text only follow up')];
  const ev2 = await read(m2);
  assert.equal(ev2.find(e => e.type === 'lifecycle')?.recoveryMode, 'native_reuse');
  assert.equal(ev2.find(e => e.type === 'diagnostic')?.summary?.toolBridge?.dispatched, 0);
  assert.equal(diagResults.at(-1)?.toolCallsDispatched, 0);
  assert.ok(transport.idle.has('sess-stats'), 'Text-only native_reuse turn after a tool turn must seal and remain idle-cached');

  // Turn 3: first-frame AgentNotFoundError on native_reuse after Turn 1 dispatched tools MUST see dispatched === 0 -> NATIVE_REUSE_UNAVAILABLE
  nextStreamError = new AgentNotFoundError('agent vanished');
  const m3 = [...m2, msg('assistant', 'reply-2'), msg('user', 'turn 3 should reroute')];
  await assert.rejects(
    read(m3, { requireNativeReuse: true }),
    { code: 'NATIVE_REUSE_UNAVAILABLE' },
  );
  assert.equal(diagResults.at(-1)?.toolCallsDispatched, 0);

  // Turn 4 (rebuilt fresh session) -> Turn 5: generic UnknownAgentError (without agent_not_found) MUST NOT trigger NATIVE_REUSE_UNAVAILABLE
  const m4 = [msg('user', 'fresh turn 4')];
  await read(m4);
  assert.ok(transport.idle.has('sess-stats'));
  nextStreamError = new UnknownAgentError('unclassified error', { isRetryable: false });
  const m5 = [...m4, msg('assistant', 'reply-4'), msg('user', 'turn 5 generic unknown')];
  await assert.rejects(
    read(m5, { requireNativeReuse: true }),
    err => err instanceof UnknownAgentError && err.code !== 'NATIVE_REUSE_UNAVAILABLE',
  );
  assert.equal(diagResults.at(-1)?.toolCallsDispatched, 0);
});
