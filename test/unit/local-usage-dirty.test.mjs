import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalReader } from '../../src/usage/local.js';
import { usageFormat } from '../../src/usage/normalize.js';

function fixture() {
  const time = new Date(2026, 5, 15, 23, 59, 30).getTime();
  const state = {
    now: time, records: [{header: {id: 'a', revision: 1}}],
    reads: [], writes: [], disk: null, tokens: 10,
  };
  const query = {
    async listSessions() { return state.records; },
    async readSession(id) {
      state.reads.push(id);
      if (state.readFailure === id) throw Error('read failed');
      return {events: [
        {type: 'request/header', data: {header: {config: {provider: 'cursor', model: 'm'}}}},
        {type: 'assistant/message', time, data: {
          usage: {inputTokens: state.tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, extra: 'drop'},
          message: {source: {replayState: {response: {usageFormat}}}},
        }},
      ]};
    },
  };
  state.open = () => createLocalReader(query, () => state.now, {
    loadCache: () => state.disk,
    saveCache(value) {
      state.writes.push(value);
      if (state.writeFailure) throw Error('write failed');
      state.disk = structuredClone(value);
    },
  });
  state.tick = () => { state.now += 60_001; };
  return state;
}

test('unchanged usage refreshes day, billing cycle and checkedAt without rewriting the cache, including after restart', async () => {
  const f = fixture();
  const reader = f.open();
  const initial = await reader.get();
  assert.equal(initial.today.totalTokens, 10);
  assert.equal(initial.cycle.totalTokens, 10);
  assert.equal(f.writes.length, 1);
  assert.ok(!('extra' in f.disk.sessions.a.calls[0].usage));
  f.tick();
  const nextDay = await reader.get();
  assert.equal(nextDay.today.totalTokens, 0);
  assert.equal(nextDay.cycle.totalTokens, 10);
  assert.equal(nextDay.checkedAt, f.now);
  const nextCycle = await reader.get({periodStart: new Date(f.now).toISOString()});
  assert.equal(nextCycle.cycle.totalTokens, 0);
  assert.equal(nextCycle.all.totalTokens, 10);
  f.tick();
  const reopened = f.open();
  assert.equal(reopened.peek().checkedAt, initial.checkedAt);
  assert.equal((await reopened.get()).checkedAt, f.now);
  assert.deepEqual(f.reads, ['a']);
  assert.equal(f.writes.length, 1);
});

test('changed fingerprints, replacement and deletion persist once each, reordering does not', async () => {
  const f = fixture();
  f.records.push({header: {id: 'b', revision: 1}});
  const reader = f.open();
  await reader.get();
  f.tick();
  f.records.reverse();
  await reader.get();
  assert.equal(f.writes.length, 1);
  f.tick();
  f.records[1].header.revision++;
  await reader.get();
  assert.equal(f.writes.length, 2);
  assert.notEqual(f.writes[0].sessions.a.fp, f.disk.sessions.a.fp);
  f.tick();
  f.records[1].header.id = 'c';
  await reader.get();
  assert.equal(f.writes.length, 3);
  assert.deepEqual(Object.keys(f.disk.sessions).sort(), ['b', 'c']);
  f.tick();
  f.records.length = 0;
  assert.equal((await reader.get()).all.calls, 0);
  assert.deepEqual(f.disk.sessions, {});
  f.tick();
  await reader.get();
  assert.equal(f.writes.length, 4);
  assert.deepEqual(f.reads, ['a', 'b', 'a', 'c']);
});

test('unversioned sessions are always read and only changes to persisted usage trigger saves', async () => {
  const f = fixture();
  delete f.records[0].header.revision;
  await f.open().get();
  f.tick();
  const reader = f.open();
  await reader.get();
  assert.equal(f.writes.length, 1);
  f.tick();
  f.tokens = 20;
  assert.equal((await reader.get()).all.totalTokens, 20);
  assert.equal(f.writes.length, 2);
  assert.equal(f.disk.sessions.a.calls[0].usage.inputTokens, 20);
  assert.deepEqual(f.reads, ['a', 'a', 'a']);
});

test('read errors keep the prior fingerprint on disk and retry without reporting stale usage', async () => {
  const f = fixture();
  const reader = f.open();
  await reader.get();
  f.tick();
  f.records[0].header.revision++;
  f.readFailure = 'a';
  const skipped = await reader.get();
  assert.equal(skipped.skippedSessions, 1);
  assert.equal(skipped.all.calls, 0);
  assert.equal(f.writes.length, 1);
  f.tick();
  f.readFailure = null;
  f.tokens = 30;
  assert.equal((await reader.get()).all.totalTokens, 30);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.reads, ['a', 'a', 'a']);
});

test('a failed write retries on the next scan even when all session fingerprints match', async () => {
  const f = fixture();
  const reader = f.open();
  f.writeFailure = true;
  assert.equal((await reader.get()).all.totalTokens, 10);
  assert.equal(f.disk, null);
  f.tick();
  f.writeFailure = false;
  await reader.get();
  assert.equal(f.disk.updatedAt, f.now);
  f.tick();
  await reader.get();
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.reads, ['a']);
});
