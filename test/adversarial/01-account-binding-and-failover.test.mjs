import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm';
import { defineAdapter } from '../../src/adapter.js';
import { createPool } from '../../src/pool.js';
import { CursorTransport } from '../../src/transport.js';
import { wrapMockSdk } from '../helpers/sdk-checkpoint-fixture.mjs';
import { sessionConfigIdentity } from '../../src/native.js';
import { normalizeAccount } from '../../src/usage/account.js';

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const systemMsg = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });

const makeRow = (id, { api = 100, auto = 100, onDemand = 0, status = 'ready', active = false, includeOnDemand = true } = {}) => ({
  id,
  label: id,
  active,
  account: {
    status,
    error: status === 'error' ? 'transient poll error' : null,
    fetchedAt: Date.parse('2026-12-02T08:00:00Z'),
    data: status === 'empty' ? null : {
      membership: 'enterprise',
      periodStart: '2026-11-23T00:00:00Z',
      periodEnd: '2026-12-23T00:00:00Z',
      meters: [
        { key: 'api', label: 'API', unit: 'percent', used: api, limit: 100, remaining: Math.max(0, 100 - api), percent: api },
        { key: 'auto', label: 'Auto', unit: 'percent', used: auto, limit: 100, remaining: Math.max(0, 100 - auto), percent: auto },
        ...(includeOnDemand ? [{
          key: 'onDemand',
          label: 'On-Demand',
          unit: 'usd',
          used: onDemand * 6,
          limit: 600,
          remaining: Math.max(0, (100 - onDemand) * 6),
          percent: onDemand,
        }] : []),
      ],
    },
  },
});

test('Adv-01.1: same-tier quota reordering (onDemand & Included) keeps native session bound end-to-end across idle & restart, without polluting new sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-bind-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const models = [
    { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', parameters: [], variants: [] },
    { id: 'composer-2', displayName: 'Composer 2', parameters: [], variants: [] },
  ];

  let rows = [
    makeRow('acct-a', { api: 100, auto: 20, onDemand: 30, active: true }),
    makeRow('acct-b', { api: 100, auto: 80, onDemand: 50 }),
    makeRow('acct-c', { api: 100, auto: 90, onDemand: 60 }),
  ];

  const pool = createPool({
    accounts: {
      list: () => rows.map(({ id, label, active }) => ({ id, label, active })),
      all: async () => ({ accounts: rows }),
      close: () => {},
    },
    resolve: async ref => `key-${ref}`,
    catalog: async () => models,
    now: () => new Date('2026-12-02T08:05:00Z'),
  });
  t.after(() => pool.close());
  await pool.refresh();

  let creates = 0;
  let resumes = 0;
  const keysUsed = [];
  const makeSdk = () => wrapMockSdk({
    Cursor: { models: { list: async () => models } },
    Agent: {
      create: async opts => {
        creates++;
        keysUsed.push(opts.apiKey);
        return {
          agentId: 'agent-bound-1',
          async send() {
            keysUsed.push(opts.apiKey);
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
      resume: async (_id, opts) => {
        resumes++;
        keysUsed.push(opts.apiKey);
        return {
          agentId: 'agent-bound-1',
          async send() {
            return {
              async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'resumed' }] } }; },
              wait: async () => ({ status: 'finished', usage: { inputTokens: 120, outputTokens: 20 } }),
            };
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    },
  });

  let transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => makeSdk() });
  const buildAdapter = tr => new (defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: tr,
    routeAccount: pool.route,
    plannedAccount: pool.plannedRef,
    canonicalModelId: pool.canonicalId,
    reportAccountFailure: pool.reportFailure,
    failoverAccount: pool.failover,
    validate: () => true,
  }))();

  // Turn 1: new session picks acct-a (lowest onDemand 30%)
  const t1Msgs = [systemMsg('Sys'), user('Turn 1')];
  const turn1 = [];
  for await (const e of buildAdapter(transport).stream({ model: 'gemini-4-neon', sessionId: 'sess-rebind', messages: t1Msgs, tools: [] })) turn1.push(e);
  const fin1 = turn1.at(-1);
  assert.equal(fin1.replayState.response.accountRef, 'acct-a');
  assert.equal(creates, 1);

  // Mutate quotas drastically within onDemand tier: acct-a jumps to 92%, acct-b drops to 15%
  rows = [
    makeRow('acct-a', { api: 100, auto: 20, onDemand: 92, active: true }),
    makeRow('acct-b', { api: 100, auto: 80, onDemand: 15 }),
    makeRow('acct-c', { api: 100, auto: 90, onDemand: 25 }),
  ];
  await pool.refresh();
  assert.equal(pool.plannedRef('gemini-4-neon'), 'acct-b', 'New session must follow rank() to acct-b');

  // Turn 2 (live idle): existing session MUST stay bound to acct-a and reuse agent!
  const t2Msgs = [...t1Msgs, { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { replayState: fin1.replayState } }, user('Turn 2')];
  const turn2 = [];
  for await (const e of buildAdapter(transport).stream({ model: 'gemini-4-neon', sessionId: 'sess-rebind', messages: t2Msgs, tools: [] })) turn2.push(e);
  const fin2 = turn2.at(-1);
  assert.equal(fin2.replayState.response.accountRef, 'acct-a');
  assert.equal(fin2.replayState.response.lifecycle.recoveryMode, 'native_reuse');
  assert.equal(creates, 1);
  assert.equal(pool.plannedRef('gemini-4-neon'), 'acct-b', 'Binding must not pollute global sticky for new sessions');

  // Close transport -> seal checkpoint -> simulate restart -> Turn 3 must STILL bind acct-a & resume checkpoint!
  await transport.close();
  transport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => makeSdk() });
  t.after(() => transport.close());

  const t3Msgs = [...t2Msgs, { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { replayState: fin2.replayState } }, user('Turn 3')];
  const turn3 = [];
  for await (const e of buildAdapter(transport).stream({ model: 'gemini-4-neon', sessionId: 'sess-rebind', messages: t3Msgs, tools: [] })) turn3.push(e);
  const fin3 = turn3.at(-1);
  assert.equal(fin3.replayState.response.accountRef, 'acct-a');
  assert.equal(fin3.replayState.response.lifecycle.recoveryMode, 'native_checkpoint_resume');
  assert.equal(resumes, 1);
  assert.equal(creates, 1);

  // Also verify quotaCategory isolation: composer-2 uses 'auto' meter (acct-a auto=20%, acct-b auto=80%),
  // while both in 'included' tier (<100%), even if acct-a jumps to auto=95% vs acct-b auto=5%
  rows = [
    makeRow('acct-a', { api: 100, auto: 95, onDemand: 92 }),
    makeRow('acct-b', { api: 100, auto: 5, onDemand: 15 }),
  ];
  await pool.refresh();
  assert.equal(pool.plannedRef('composer-2'), 'acct-b');
  assert.equal(pool.plannedRef('composer-2', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-a');
  await transport.close();
});

test('Adv-01.2: Included > onDemand and hard-exhaustion guardrails under transient usage-poll error (cached data retained)', async t => {
  const models = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  let rows = [
    makeRow('acct-a', { api: 20, onDemand: 0, active: true }),
    makeRow('acct-b', { api: 10, onDemand: 0 }),
  ];

  const pool = createPool({
    accounts: {
      list: () => rows.map(({ id, label, active }) => ({ id, label, active })),
      all: async () => ({ accounts: rows }),
      close: () => {},
    },
    resolve: async ref => `key-${ref}`,
    catalog: async () => models,
    now: () => new Date('2026-12-02T08:05:00Z'),
  });
  t.after(() => pool.close());
  await pool.refresh();

  // Normal Included > onDemand check
  rows = [
    makeRow('acct-a', { api: 100, onDemand: 40 }),
    makeRow('acct-b', { api: 20, onDemand: 0 }),
  ];
  await pool.refresh();
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-b');

  // Sub-case A: Both acct-a (20% included) and acct-b (10% included) are in Included tier.
  // Next poll returns status: 'error' with data: null for acct-a; rebuild() merges cached data (api: 20%),
  // keeping status: 'error' in snapshot.byId!
  rows = [
    makeRow('acct-a', { api: 20, onDemand: 0 }),
    makeRow('acct-b', { api: 10, onDemand: 0 }),
  ];
  await pool.refresh();
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-a');

  rows = [
    makeRow('acct-a', { status: 'empty' }),
    makeRow('acct-b', { api: 10, onDemand: 0 }),
  ];
  await pool.refresh();
  assert.equal(
    pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }),
    'acct-a',
    'Transient poll error on acct-a (with cached Included=20% data) must NOT falsely break binding to acct-b!',
  );

  // Sub-case B: acct-a hits 100% api AND 100% onDemand, then transient error happens on acct-a.
  rows = [
    makeRow('acct-a', { api: 100, onDemand: 100 }),
    makeRow('acct-b', { api: 100, onDemand: 40 }),
  ];
  await pool.refresh();
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-b');
  rows = [
    makeRow('acct-a', { status: 'empty' }),
    makeRow('acct-b', { api: 100, onDemand: 40 }),
  ];
  await pool.refresh();
  assert.equal(
    pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }),
    'acct-b',
    'Transient poll error on hard-exhausted acct-a (with cached 100%/100% data) must NOT trap session on acct-a!',
  );

  // Sub-case C: acct-a is on onDemand (api=100%, onDemand=40%), acct-b had api=10% then transient error.
  rows = [
    makeRow('acct-a', { api: 100, onDemand: 40 }),
    makeRow('acct-b', { api: 10, onDemand: 0 }),
  ];
  await pool.refresh();
  rows = [
    makeRow('acct-a', { api: 100, onDemand: 40 }),
    makeRow('acct-b', { status: 'empty' }),
  ];
  await pool.refresh();
  assert.equal(
    pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }),
    'acct-b',
    'Transient poll error on Included acct-b (with cached api=10% data) must still prioritize Included acct-b over onDemand acct-a!',
  );
});

test('Adv-01.3: hard exhaustion when bound account has no onDemand meter (onDemand disabled)', async t => {
  const models = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  // Verify normalizeAccount omits onDemand when disabled
  const parsed = normalizeAccount({
    membershipType: 'pro',
    individualUsage: {
      plan: { enabled: true, apiPercentUsed: 100, autoPercentUsed: 0 },
      onDemand: { enabled: false, used: 0, limit: 0 },
    },
  });
  assert.equal(parsed.meters.some(m => m.key === 'onDemand'), false);

  const rows = [
    makeRow('acct-a', { api: 100, includeOnDemand: false }),
    makeRow('acct-b', { api: 100, onDemand: 20 }),
  ];
  const pool = createPool({
    accounts: {
      list: () => rows.map(({ id, label, active }) => ({ id, label, active })),
      all: async () => ({ accounts: rows }),
      close: () => {},
    },
    resolve: async ref => `key-${ref}`,
    catalog: async () => models,
    now: () => new Date('2026-12-02T08:05:00Z'),
  });
  t.after(() => pool.close());
  await pool.refresh();

  assert.equal(pool.plannedRef('claude'), 'acct-b', 'rank() knows acct-b has onDemand capacity while acct-a does not');
  // Without an onDemand meter on acct-a (e.g., Pro account with spend limit disabled),
  // included=100% means acct-a has NO remaining capacity!
  assert.equal(
    pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }),
    'acct-b',
    'Bound account with included=100% and disabled/absent onDemand meter should switch to acct-b with known capacity!',
  );
});

test('Adv-01.4: cooldown expiry, catalog drop, manual choose/release, and proxy->direct route switch preservation', async t => {
  const modelsAll = [{ id: 'claude', displayName: 'Claude', parameters: [], variants: [] }];
  let nowMs = Date.parse('2026-12-02T08:00:00Z');
  let acctACatalog = modelsAll;
  const rows = [
    makeRow('acct-a', { api: 100, onDemand: 50, active: true }),
    makeRow('acct-b', { api: 100, onDemand: 40 }),
  ];

  const pool = createPool({
    accounts: {
      list: () => rows.map(({ id, label, active }) => ({ id, label, active })),
      all: async () => ({ accounts: rows }),
      close: () => {},
    },
    resolve: async ref => `key-${ref}`,
    catalog: async key => key === 'key-acct-a' ? acctACatalog : modelsAll,
    now: () => new Date(nowMs),
  });
  t.after(() => pool.close());
  await pool.refresh();

  // 1) Cooldown with retryAfterMs and recovery after cooldown expires
  pool.reportFailure('acct-a', 'CURSOR_RATE_LIMITED', { retryAfterMs: 45000 });
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-b');
  nowMs += 46000;
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-a', 'Account should become eligible again after cooldown expires');

  // 2) Model dropped from acct-a catalog -> breaks binding to acct-b
  acctACatalog = [];
  await pool.refresh();
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-b');

  // Restore acct-a catalog
  acctACatalog = modelsAll;
  await pool.refresh();
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-a');

  // 3) Manual choose & un-choose
  pool.choose('acct-b');
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-b');
  pool.choose(undefined);
  assert.equal(pool.plannedRef('claude', { sessionAccountRef: 'acct-a', nativeReusable: true }), 'acct-a');

  // 4) Route switch (proxy -> direct) with live idle agent in proxyTransport.idle + checkpoint on shared checkpointRoot
  const root = await mkdtemp(join(tmpdir(), 'dsh-adv-route-sw-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const events = [];
  const makeSdk = label => wrapMockSdk({
    Cursor: { models: { list: async () => modelsAll } },
    Agent: {
      create: async opts => ({
        agentId: `agent-${label}`,
        async send() {
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: label }] } }; },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
      resume: async (id, _opts) => ({
        agentId: id,
        async send() {
          return {
            async *stream() { yield { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }; },
            wait: async () => ({ status: 'finished', usage: { inputTokens: 100, outputTokens: 20 } }),
          };
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    },
  });

  const proxyTransport = new CursorTransport({ checkpointRoot: root, networkScope: fn => fn(), loadSDK: async () => makeSdk('proxy') });
  const directTransport = new CursorTransport({ checkpointRoot: root, loadSDK: async () => makeSdk('direct') });
  t.after(async () => { await proxyTransport.close(); await directTransport.close(); });

  let routeMode = 'proxy';
  const Adapter = defineAdapter({
    LlmAdapter, LlmError,
    profile: () => ({}),
    credential: async () => 'key-acct-a',
    transport: proxyTransport,
    directTransport,
    preferredRoute: () => routeMode,
    routeAccount: pool.route,
    plannedAccount: pool.plannedRef,
    canonicalModelId: pool.canonicalId,
    reportAccountFailure: pool.reportFailure,
    failoverAccount: pool.failover,
    validate: () => true,
  });
  const adapter = new Adapter();

  // Turn 1 pinned to acct-a on proxy (e.g. choose acct-a then release)
  pool.choose('acct-a');
  const m1 = [systemMsg('Sys'), user('T1')];
  const r1 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-rsw', messages: m1, tools: [] })) r1.push(e);
  pool.choose(undefined);
  const fin1 = r1.at(-1);
  assert.equal(fin1.replayState.response.accountRef, 'acct-a');
  assert.equal(fin1.replayState.response.networkRoute, 'proxy');

  // Now preferredRoute switches proxy -> direct while proxyTransport.idle holds the live session + idle-<pid> marker!
  routeMode = 'direct';
  const m2 = [...m1, { role: 'assistant', content: [{ type: 'text', text: 'proxy' }], source: { replayState: fin1.replayState } }, user('T2')];
  const r2 = [];
  for await (const e of adapter.stream({ model: 'claude', sessionId: 'sess-rsw', messages: m2, tools: [] })) r2.push(e);
  const fin2 = r2.at(-1);
  // Check whether acct-a binding & checkpoint resume survive a route check preference switch (proxy -> direct)
  assert.equal(fin2.replayState.response.networkRoute, 'direct');
  assert.equal(
    fin2.replayState.response.accountRef,
    'acct-a',
    'Switching route preference (proxy -> direct) should still preserve session account binding via disk checkpoint!',
  );
  assert.equal(
    fin2.replayState.response.lifecycle.recoveryMode,
    'native_checkpoint_resume',
    'Switching route preference (proxy -> direct) should resume disk checkpoint on directTransport!',
  );
  await proxyTransport.close();
  await directTransport.close();
});
