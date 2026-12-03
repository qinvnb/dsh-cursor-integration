#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BudgetExceededError, BudgetGuard } from './budget.mjs';
import { renderMarkdownReport, summarizeArm, writeReportFiles } from './report.mjs';
import {
  prepareBaselineSnapshot,
  runCursorCliArm,
  runDirectSdkArm,
  runDshPluginArm,
} from './runners.mjs';
import { SCENARIOS, selectScenarios } from './scenarios.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv) {
  const out = {
    list: false,
    mode: 'mock',
    arms: ['C', 'D'],
    scenarios: 'all',
    model: 'composer-2.5',
    effort: undefined,
    maxUsd: 2.0,
    maxRequests: 30,
    maxTokens: 2_000_000,
    timeoutMs: 180_000,
    baselineDir: undefined,
    baselineRef: 'v0.1.38',
    allowSpend: false,
    outDir: join(REPO_ROOT, 'bench', 'results'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') out.list = true;
    else if (arg === '--allow-spend') out.allowSpend = true;
    else if (arg === '--mode') out.mode = argv[++i];
    else if (arg === '--arms') out.arms = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (arg === '--scenarios') out.scenarios = argv[++i];
    else if (arg === '--model') out.model = argv[++i];
    else if (arg === '--effort') out.effort = argv[++i];
    else if (arg === '--max-usd') out.maxUsd = Number(argv[++i]);
    else if (arg === '--max-requests') out.maxRequests = Number(argv[++i]);
    else if (arg === '--max-tokens') out.maxTokens = Number(argv[++i]);
    else if (arg === '--timeout-ms') out.timeoutMs = Number(argv[++i]);
    else if (arg === '--baseline-dir') out.baselineDir = resolve(argv[++i]);
    else if (arg === '--baseline-ref') out.baselineRef = argv[++i];
    else if (arg === '--out') out.outDir = resolve(argv[++i]);
  }
  return out;
}

export async function runIntegrationBench(options) {
  if (!['mock', 'live'].includes(options.mode)) {
    throw new Error(`Unsupported --mode "${options.mode}". Use "mock" or "live".`);
  }
  const apiKey = process.env.CURSOR_API_KEY?.trim();
  const secondaryApiKey = process.env.CURSOR_API_KEY_ALT?.trim();
  if (options.mode === 'live') {
    if (!options.allowSpend) {
      throw new Error('Live model evaluation requires explicit --allow-spend flag to protect against accidental API charges.');
    }
    if (!apiKey) {
      throw new Error('Live model evaluation requires CURSOR_API_KEY in the environment.');
    }
  }

  const scenarios = selectScenarios(options.scenarios);
  if (!scenarios.length) throw new Error(`No scenarios matched filter "${options.scenarios}".`);

  const budget = new BudgetGuard({
    maxUsd: options.maxUsd,
    maxRequests: options.maxRequests,
    maxTokens: options.maxTokens,
    timeoutMs: options.timeoutMs,
  });

  let tempBaselineDir;
  let baselineDir = options.baselineDir;
  if (options.arms.includes('C') && !baselineDir) {
    tempBaselineDir = await prepareBaselineSnapshot(REPO_ROOT, options.baselineRef);
    baselineDir = tempBaselineDir;
  }

  const runs = [];
  let budgetHalted = false;
  try {
    for (const scenario of scenarios) {
      for (const arm of options.arms) {
        if (budgetHalted) {
          runs.push({ arm, scenarioId: scenario.id, status: 'skipped', passed: false, note: 'Skipped after budget limit', assertions: [], metrics: {} });
          continue;
        }
        const workspaceDir = await mkdtemp(join(tmpdir(), `dsh-bench-ws-${arm}-${scenario.id}-`));
        try {
          await scenario.setup(workspaceDir);
          let result;
          if (arm === 'A') {
            result = await runCursorCliArm({ scenario, workspaceDir, mode: options.mode, model: options.model, budget });
          } else if (arm === 'B') {
            result = await runDirectSdkArm({ scenario, workspaceDir, mode: options.mode, model: options.model, reasoningEffort: options.effort, apiKey, secondaryApiKey, budget });
          } else if (arm === 'C') {
            result = await runDshPluginArm({
              armId: 'C:dsh-baseline',
              pluginDir: baselineDir,
              scenario,
              workspaceDir,
              mode: options.mode,
              model: options.model,
              reasoningEffort: options.effort,
              apiKey,
              secondaryApiKey,
              budget,
            });
          } else if (arm === 'D') {
            result = await runDshPluginArm({
              armId: 'D:dsh-optimized',
              pluginDir: REPO_ROOT,
              scenario,
              workspaceDir,
              mode: options.mode,
              model: options.model,
              reasoningEffort: options.effort,
              apiKey,
              secondaryApiKey,
              budget,
            });
          } else {
            throw new Error(`Unknown arm "${arm}". Supported: A, B, C, D.`);
          }
          runs.push(result);
        } catch (error) {
          if (error instanceof BudgetExceededError) {
            budgetHalted = true;
            runs.push({ arm, scenarioId: scenario.id, status: 'budget_exceeded', passed: false, error: error.message, assertions: [], metrics: {} });
          } else {
            throw error;
          }
        } finally {
          await rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  } finally {
    if (tempBaselineDir) await rm(tempBaselineDir, { recursive: true, force: true }).catch(() => {});
  }

  const armIds = [...new Set(runs.map(r => r.arm))];
  const summary = armIds.map(id => summarizeArm(id, runs.filter(r => r.arm === id)));
  const unverifiedCapabilities = options.mode === 'mock'
    ? [
        'Live upstream Cursor model intelligence, reasoning quality, and latency across Arms A/B/C/D (requires CURSOR_API_KEY and --mode live --allow-spend).',
        'Real Cursor server-side KV cache hit ratio and real billing quota deduction.',
        'Real Cursor headless CLI (`agent`) Arm A behavior against live models.',
        'Live Remote SSH devbox execution with real network latency and spilled large-output files.',
      ]
    : [];

  const report = {
    generatedAt: new Date().toISOString(),
    mode: options.mode,
    config: {
      model: options.model,
      reasoningEffort: options.effort ?? null,
      arms: options.arms,
      scenarios: scenarios.map(s => s.id),
      baselineRef: options.baselineDir ? options.baselineDir : options.baselineRef,
    },
    budget: budget.snapshot(),
    summary,
    runs,
    unverifiedCapabilities,
  };

  if (options.outDir) await writeReportFiles(options.outDir, report);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) {
    console.log(`IntegrationBench Scenarios (${SCENARIOS.length}):`);
    for (const s of SCENARIOS) {
      console.log(`  - ${s.id} [${s.category}] — ${s.name}`);
    }
    process.exit(0);
  }
  const report = await runIntegrationBench(opts);
  console.log(renderMarkdownReport(report));
}
