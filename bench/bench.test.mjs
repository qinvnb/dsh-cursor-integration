import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BudgetExceededError, BudgetGuard } from './budget.mjs';
import { runIntegrationBench } from './run.mjs';
import { safeWorkspacePath, sanitizeTestPattern } from './runners.mjs';
import { SCENARIOS } from './scenarios.mjs';

test('IntegrationBench covers all 13 required benchmark scenarios', () => {
  assert.equal(SCENARIOS.length, 13);
  const ids = new Set(SCENARIOS.map(s => s.id));
  for (const required of [
    'single-turn-reasoning',
    'single-file-bugfix',
    'multi-file-engineering',
    'large-scale-refactor',
    'sequential-tool-chain',
    'parallel-tool-calls',
    'long-context-needle',
    'post-compaction-continuation',
    'process-restart-recovery',
    'cross-account-recovery',
    'multimodal-input',
    'ssh-remote-simulation',
    'long-horizon-autonomous',
  ]) {
    assert.ok(ids.has(required), `Missing required scenario ${required}`);
  }
});

test('BudgetGuard enforces hard request, token, and USD limits', () => {
  const guard = new BudgetGuard({ maxRequests: 2, maxUsd: 0.01, maxTokens: 5000 });
  guard.checkCanStart('req1');
  guard.recordRequest({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 });
  guard.checkCanStart('req2');
  guard.recordRequest({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.throws(() => guard.checkCanStart('req3'), BudgetExceededError);

  const usdGuard = new BudgetGuard({ maxRequests: 100, maxUsd: 0.05 });
  usdGuard.recordRequest({ inputTokens: 1000, outputTokens: 100 }, 10); // 10 cents = $0.10 > $0.05
  assert.throws(() => usdGuard.checkCanStart('over-usd'), BudgetExceededError);
});

test('Live mode refuses to run without explicit --allow-spend flag', async () => {
  await assert.rejects(
    runIntegrationBench({ mode: 'live', allowSpend: false, arms: ['D'], scenarios: 'single-turn-reasoning', model: 'composer-2.5', maxUsd: 1, maxRequests: 5, maxTokens: 100000, timeoutMs: 30000, outDir: null }),
    /allow-spend/,
  );
});

test('Mock comparative run compares Arm C (baseline v0.1.38) vs Arm D (optimized) across all 13 scenarios and proves structural gains', async t => {
  const outDir = await mkdtemp(join(tmpdir(), 'dsh-bench-report-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const report = await runIntegrationBench({
    mode: 'mock',
    arms: ['C', 'D'],
    scenarios: 'all',
    model: 'composer-2.5',
    effort: 'high',
    maxUsd: 5,
    maxRequests: 500,
    maxTokens: 10_000_000,
    timeoutMs: 30_000,
    baselineRef: 'v0.1.38',
    allowSpend: false,
    outDir,
  });

  const armC = report.summary.find(s => s.arm === 'C:dsh-baseline');
  const armD = report.summary.find(s => s.arm === 'D:dsh-optimized');
  assert.ok(armC && armD);
  assert.equal(armD.scenariosExecuted, 13);
  assert.equal(armD.scenariosPassed, 13, 'Optimized Arm D must pass all 13 deterministic scenarios');
  assert.ok(armD.maxBatchSize >= 6, `Arm D must batch parallel tool calls (got ${armD.maxBatchSize})`);
  assert.ok(armD.totalDshSteps < armC.totalDshSteps, `Arm D DSH steps (${armD.totalDshSteps}) must be strictly fewer than Arm C (${armC.totalDshSteps})`);
  assert.ok(armD.totalPromptChars < armC.totalPromptChars, `Arm D prompt chars (${armD.totalPromptChars}) must be strictly smaller than Arm C (${armC.totalPromptChars})`);
  assert.ok(armD.recoveryBreakdown.nativeReuses > armC.recoveryBreakdown.nativeReuses, 'Arm D must natively reuse follow-up multimodal session without rebuilding');

  const md = await readFile(join(outDir, 'latest.md'), 'utf8');
  assert.match(md, /IntegrationBench Comparative Report/);
  assert.match(md, /Unverified Capabilities/);
});

test('safeWorkspacePath blocks cross-drive/UNC/parent escapes while allowing valid dot-prefixed filenames, and sanitizeTestPattern blocks CLI flag injection', () => {
  const ws = process.platform === 'win32' ? 'C:\\Temp\\bench-ws' : '/tmp/bench-ws';
  assert.ok(safeWorkspacePath(ws, 'sub/file.mjs').endsWith('file.mjs'));
  assert.ok(safeWorkspacePath(ws, '..valid-name.txt').endsWith('..valid-name.txt'));
  assert.throws(() => safeWorkspacePath(ws, '../escape.txt'), /escapes workspace/);
  assert.throws(() => safeWorkspacePath(ws, 'a/../../escape.txt'), /escapes workspace/);
  if (process.platform === 'win32') {
    assert.throws(() => safeWorkspacePath(ws, 'D:\\secret.txt'), /escapes workspace/);
    assert.throws(() => safeWorkspacePath(ws, '\\\\server\\share\\secret.txt'), /escapes workspace/);
  } else {
    assert.throws(() => safeWorkspacePath(ws, '/etc/passwd'), /escapes workspace/);
  }

  assert.equal(sanitizeTestPattern(undefined), '*.test.mjs');
  assert.equal(sanitizeTestPattern('math.test.mjs'), 'math.test.mjs');
  assert.throws(() => sanitizeTestPattern('--eval=process.exit(1)'), /Disallowed/);
  assert.throws(() => sanitizeTestPattern('-r'), /Disallowed/);
  assert.throws(() => sanitizeTestPattern('../outside.test.mjs'), /escapes workspace/);
  assert.throws(() => sanitizeTestPattern('D:\\outside.test.mjs'), /escapes workspace/);
});
