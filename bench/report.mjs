import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function summarizeArm(armId, runs) {
  const executed = runs.filter(r => r.status !== 'skipped' && r.status !== 'unavailable');
  const passed = executed.filter(r => r.passed).length;
  const totalTools = executed.reduce((n, r) => n + (r.metrics?.toolCallsTotal ?? 0), 0);
  const failedTools = executed.reduce((n, r) => n + (r.metrics?.toolCallsFailed ?? 0), 0);
  const avgWallMs = executed.length
    ? Math.round(executed.reduce((n, r) => n + (r.metrics?.wallTimeMs ?? 0), 0) / executed.length)
    : 0;
  const totalDshSteps = executed.reduce((n, r) => n + (r.metrics?.dshSteps ?? 0), 0);
  const totalPromptChars = executed.reduce((n, r) => n + (r.metrics?.promptCharsTotal ?? 0), 0);
  const totalBilledTokens = executed.reduce((n, r) => {
    const b = r.metrics?.billed ?? {};
    return n + (b.inputTokens ?? 0) + (b.outputTokens ?? 0) + (b.cacheReadTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  }, 0);
  const maxBatchSize = executed.reduce((m, r) => Math.max(m, r.metrics?.maxBatchSize ?? 0), 0);
  const nativeReuses = executed.reduce((n, r) => n + (r.metrics?.nativeReuseCount ?? 0), 0);
  const nativeResumes = executed.reduce((n, r) => n + (r.metrics?.nativeResumeCount ?? 0), 0);
  const semanticRebuilds = executed.reduce((n, r) => n + (r.metrics?.semanticRebuildCount ?? 0), 0);
  const manualInterventions = executed.reduce((n, r) => n + (r.metrics?.manualInterventions ?? 0), 0);

  return {
    arm: armId,
    scenariosExecuted: executed.length,
    scenariosPassed: passed,
    passRate: executed.length ? Number(((passed / executed.length) * 100).toFixed(1)) : null,
    manualInterventions,
    toolCallsTotal: totalTools,
    toolCallSuccessRate: totalTools ? Number((((totalTools - failedTools) / totalTools) * 100).toFixed(1)) : null,
    totalDshSteps,
    maxBatchSize,
    avgWallMs,
    totalPromptChars,
    totalBilledTokens,
    recoveryBreakdown: { nativeReuses, nativeResumes, semanticRebuilds },
  };
}

export function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# IntegrationBench Comparative Report');
  lines.push('');
  lines.push(`- **Generated At**: ${report.generatedAt}`);
  lines.push(`- **Execution Mode**: \`${report.mode}\`${report.mode === 'mock' ? ' (deterministic harness verification — NOT real-model intelligence claims)' : ' (live model execution)'}`);
  lines.push(`- **Model**: \`${report.config.model}\` (reasoning effort: \`${report.config.reasoningEffort ?? 'default'}\`)`);
  lines.push(`- **Budget**: requests ${report.budget.requests}/${report.budget.maxRequests}, tokens ${report.budget.totalTokens}/${report.budget.maxTokens}, est. USD $${report.budget.estimatedUsd.toFixed(4)}/$${report.budget.maxUsd.toFixed(2)}`);
  lines.push('');

  lines.push('## Arm Summary');
  lines.push('');
  lines.push('| Arm | Pass Rate | Passed/Total | DSH Steps | Max Parallel Batch | Prompt Chars | Native Reuse / Resume / Rebuild | Avg Wall (ms) | Manual Interventions |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: |');
  for (const s of report.summary) {
    const rate = s.passRate === null ? 'N/A' : `${s.passRate}%`;
    const rec = `${s.recoveryBreakdown.nativeReuses} / ${s.recoveryBreakdown.nativeResumes} / ${s.recoveryBreakdown.semanticRebuilds}`;
    lines.push(`| \`${s.arm}\` | ${rate} | ${s.scenariosPassed}/${s.scenariosExecuted} | ${s.totalDshSteps} | ${s.maxBatchSize} | ${s.totalPromptChars.toLocaleString()} | ${rec} | ${s.avgWallMs} | ${s.manualInterventions} |`);
  }
  lines.push('');

  lines.push('## Per-Scenario Results');
  lines.push('');
  lines.push('| Scenario | Arm | Status | Assertions | DSH Steps | Max Batch | Prompt Chars | Recovery Modes | Wall (ms) |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | --- | ---: |');
  for (const run of report.runs) {
    const passedA = (run.assertions ?? []).filter(a => a.passed).length;
    const totalA = (run.assertions ?? []).length;
    const modes = (run.recoveryModes ?? []).join(', ') || '—';
    lines.push(`| \`${run.scenarioId}\` | \`${run.arm}\` | ${run.status} | ${passedA}/${totalA} | ${run.metrics?.dshSteps ?? 0} | ${run.metrics?.maxBatchSize ?? 0} | ${(run.metrics?.promptCharsTotal ?? 0).toLocaleString()} | ${modes} | ${run.metrics?.wallTimeMs ?? 0} |`);
  }
  lines.push('');

  if (report.unverifiedCapabilities?.length) {
    lines.push('## Unverified Capabilities (Requires Live Credentials)');
    lines.push('');
    for (const item of report.unverifiedCapabilities) lines.push(`- ${item}`);
    lines.push('');
  }
  return lines.join('\n');
}

export async function writeReportFiles(outDir, report) {
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, 'latest.json');
  const mdPath = join(outDir, 'latest.md');
  await writeFile(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  await writeFile(mdPath, renderMarkdownReport(report), 'utf8');
  return { jsonPath, mdPath };
}
