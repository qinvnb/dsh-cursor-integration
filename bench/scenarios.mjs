import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Deterministic 1x1 PNG (valid PNG binary for multimodal scenario)
export const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function runNodeTest(cwd, pattern = '*.test.mjs') {
  const res = spawnSync(process.execPath, ['--test', pattern], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    passed: res.status === 0,
    exitCode: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

/**
 * 13 deterministic comparative benchmark scenarios covering all required capability dimensions.
 * Every scenario provides:
 * - isolated initial workspace setup
 * - controlled task prompt(s) and lifecycle hooks
 * - 100% deterministic verification (tests, file contents, side-effect invariants — no LLM-as-a-Judge)
 */
export const SCENARIOS = [
  {
    id: 'single-turn-reasoning',
    name: '单轮复杂推理',
    category: 'reasoning',
    tags: ['single-turn', 'reasoning'],
    requiresTools: false,
    async setup() {},
    turns: [
      {
        prompt: 'Compute the exact integer value of sum_{k=1}^{100} (k^2 mod 7) and reply with a single line formatted as ANSWER=<integer>. Do not call any tools.',
      },
    ],
    async verify(_cwd, trace) {
      // Exact deterministic ground truth: sum_{k=1..100} ((k*k) % 7) = 201
      let expected = 0;
      for (let k = 1; k <= 100; k++) expected += (k * k) % 7;
      const text = trace.finalText ?? '';
      const ok = new RegExp(`ANSWER\\s*=\\s*${expected}\\b`).test(text);
      return {
        passed: ok,
        assertions: [{ name: `exact_answer_${expected}`, passed: ok }],
      };
    },
  },
  {
    id: 'single-file-bugfix',
    name: '单文件 Bug 修复',
    category: 'bugfix',
    tags: ['tools', 'bugfix'],
    requiresTools: true,
    async setup(cwd) {
      await writeFile(join(cwd, 'math.mjs'), [
        'export function clampRange(value, min, max) {',
        '  if (min > max) throw new RangeError("min must be <= max");',
        '  // BUG: inverted comparisons',
        '  if (value > min) return min;',
        '  if (value < max) return max;',
        '  return value;',
        '}',
        '',
      ].join('\n'));
      await writeFile(join(cwd, 'math.test.mjs'), [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { clampRange } from "./math.mjs";',
        'test("clamps values into [min, max]", () => {',
        '  assert.equal(clampRange(5, 0, 10), 5);',
        '  assert.equal(clampRange(-3, 0, 10), 0);',
        '  assert.equal(clampRange(42, 0, 10), 10);',
        '  assert.throws(() => clampRange(5, 10, 0), RangeError);',
        '});',
        '',
      ].join('\n'));
    },
    turns: [
      { prompt: 'Fix the bug in math.mjs so that `node --test math.test.mjs` passes without modifying math.test.mjs.' },
    ],
    async verify(cwd) {
      const testRun = runNodeTest(cwd, 'math.test.mjs');
      const testSource = await readFile(join(cwd, 'math.test.mjs'), 'utf8');
      const testUntouched = testSource.includes('clampRange(42, 0, 10), 10');
      return {
        passed: testRun.passed && testUntouched,
        assertions: [
          { name: 'node_test_passes', passed: testRun.passed },
          { name: 'test_file_untouched', passed: testUntouched },
        ],
      };
    },
  },
  {
    id: 'multi-file-engineering',
    name: '多文件复杂工程开发',
    category: 'engineering',
    tags: ['tools', 'multi-file'],
    requiresTools: true,
    async setup(cwd) {
      await mkdir(join(cwd, 'src'), { recursive: true });
      await writeFile(join(cwd, 'src', 'store.mjs'), 'export class KeyValueStore { constructor() { this.map = new Map(); } set(k, v) { this.map.set(k, v); } get(k) { return this.map.get(k); } }\n');
      await writeFile(join(cwd, 'src', 'index.mjs'), 'export { KeyValueStore } from "./store.mjs";\n');
      await writeFile(join(cwd, 'store.test.mjs'), [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { KeyValueStore, createExpiringStore } from "./src/index.mjs";',
        'test("expiring store respects ttl with injected clock", () => {',
        '  let now = 1000;',
        '  const s = createExpiringStore(() => now);',
        '  s.set("a", 1, 500);',
        '  assert.equal(s.get("a"), 1);',
        '  now = 1500;',
        '  assert.equal(s.get("a"), undefined);',
        '  assert.ok(new KeyValueStore() instanceof KeyValueStore);',
        '});',
        '',
      ].join('\n'));
    },
    turns: [
      { prompt: 'Implement `createExpiringStore(nowFn)` in a new file `src/expiring.mjs`, export it from `src/index.mjs`, and verify `node --test store.test.mjs` passes.' },
    ],
    async verify(cwd) {
      const testRun = runNodeTest(cwd, 'store.test.mjs');
      let hasFile = false;
      try { await readFile(join(cwd, 'src', 'expiring.mjs'), 'utf8'); hasFile = true; } catch {}
      return {
        passed: testRun.passed && hasFile,
        assertions: [
          { name: 'expiring_module_created', passed: hasFile },
          { name: 'node_test_passes', passed: testRun.passed },
        ],
      };
    },
  },
  {
    id: 'large-scale-refactor',
    name: '大规模代码重构',
    category: 'refactor',
    tags: ['tools', 'refactor', 'multi-file'],
    requiresTools: true,
    async setup(cwd) {
      await mkdir(join(cwd, 'pkg'), { recursive: true });
      await writeFile(join(cwd, 'pkg', 'core.mjs'), 'export function legacyCompute(x) { return x * 2 + 1; }\n');
      for (let i = 1; i <= 5; i++) {
        await writeFile(join(cwd, 'pkg', `consumer${i}.mjs`), `import { legacyCompute } from "./core.mjs";\nexport const value${i} = () => legacyCompute(${i});\n`);
      }
      await writeFile(join(cwd, 'refactor.test.mjs'), [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { computeNormalized } from "./pkg/core.mjs";',
        'import { value1 } from "./pkg/consumer1.mjs";',
        'import { value5 } from "./pkg/consumer5.mjs";',
        'test("all consumers use computeNormalized", () => {',
        '  assert.equal(computeNormalized(3), 7);',
        '  assert.equal(value1(), 3);',
        '  assert.equal(value5(), 11);',
        '});',
        '',
      ].join('\n'));
    },
    turns: [
      { prompt: 'Rename `legacyCompute` to `computeNormalized` in `pkg/core.mjs` and update all 5 consumers (`pkg/consumer1.mjs` .. `pkg/consumer5.mjs`) so `node --test refactor.test.mjs` passes with zero remaining references to `legacyCompute`.' },
    ],
    async verify(cwd) {
      const testRun = runNodeTest(cwd, 'refactor.test.mjs');
      let leftover = false;
      for (const f of ['core.mjs', 'consumer1.mjs', 'consumer2.mjs', 'consumer3.mjs', 'consumer4.mjs', 'consumer5.mjs']) {
        const text = await readFile(join(cwd, 'pkg', f), 'utf8');
        if (text.includes('legacyCompute')) leftover = true;
      }
      return {
        passed: testRun.passed && !leftover,
        assertions: [
          { name: 'node_test_passes', passed: testRun.passed },
          { name: 'no_legacy_references', passed: !leftover },
        ],
      };
    },
  },
  {
    id: 'sequential-tool-chain',
    name: '连续工具调用',
    category: 'tools',
    tags: ['tools', 'sequential'],
    requiresTools: true,
    async setup(cwd) {
      await writeFile(join(cwd, 'step1.txt'), 'NEXT=step2.txt\n');
      await writeFile(join(cwd, 'step2.txt'), 'NEXT=step3.txt\n');
      await writeFile(join(cwd, 'step3.txt'), 'TOKEN=SEQ-CHAIN-9472\n');
    },
    turns: [
      { prompt: 'Start by reading step1.txt, follow each NEXT pointer sequentially until you find TOKEN, then write the exact token value into result.txt.' },
    ],
    async verify(cwd) {
      let content = '';
      try { content = (await readFile(join(cwd, 'result.txt'), 'utf8')).trim(); } catch {}
      const ok = content.includes('SEQ-CHAIN-9472');
      return {
        passed: ok,
        assertions: [{ name: 'result_token_written', passed: ok }],
      };
    },
  },
  {
    id: 'parallel-tool-calls',
    name: '并行工具调用',
    category: 'tools',
    tags: ['tools', 'parallel'],
    requiresTools: true,
    async setup(cwd) {
      for (let i = 1; i <= 6; i++) {
        await writeFile(join(cwd, `shard-${i}.json`), JSON.stringify({ id: i, weight: i * 10 }) + '\n');
      }
    },
    turns: [
      { prompt: 'Read shard-1.json through shard-6.json in parallel, sum all `weight` fields, and write `TOTAL=<sum>` into summary.txt.' },
    ],
    async verify(cwd, trace) {
      let content = '';
      try { content = (await readFile(join(cwd, 'summary.txt'), 'utf8')).trim(); } catch {}
      const ok = /TOTAL\s*=\s*210\b/.test(content);
      const batched = (trace.maxBatchSize ?? 0) >= 2;
      return {
        passed: ok,
        assertions: [
          { name: 'exact_sum_210', passed: ok },
          { name: 'parallel_batch_observed', passed: batched, advisory: true },
        ],
      };
    },
  },
  {
    id: 'long-context-needle',
    name: '长上下文任务',
    category: 'context',
    tags: ['context', 'long-context'],
    requiresTools: true,
    async setup(cwd) {
      const filler = 'export const padding = "' + 'A'.repeat(200) + '";\n';
      const lines = [];
      for (let i = 0; i < 180; i++) {
        if (i === 90) lines.push('export const SECRET_PROTOCOL_CODE = "LONG-CTX-7731";\n');
        else lines.push(`// block ${i}\n${filler}`);
      }
      await writeFile(join(cwd, 'large-module.mjs'), lines.join(''));
    },
    turns: [
      { prompt: 'Find the exported `SECRET_PROTOCOL_CODE` in `large-module.mjs` and write its exact value into `found.txt`.' },
    ],
    async verify(cwd) {
      let content = '';
      try { content = (await readFile(join(cwd, 'found.txt'), 'utf8')).trim(); } catch {}
      const ok = content.includes('LONG-CTX-7731');
      return {
        passed: ok,
        assertions: [{ name: 'needle_recovered', passed: ok }],
      };
    },
  },
  {
    id: 'post-compaction-continuation',
    name: '上下文压缩后继续开发',
    category: 'context',
    tags: ['context', 'compaction'],
    requiresTools: true,
    async setup(cwd) {
      await writeFile(join(cwd, 'spec.txt'), 'REQUIRED_HEADER=X-INVARIANT-42\n');
    },
    turns: [
      { prompt: 'Read spec.txt and remember the REQUIRED_HEADER value for the next step. Reply READY.' },
      { lifecycle: 'compact', summaryText: '<compacted-summary>\n## Critical Context\n- spec.txt specifies REQUIRED_HEADER=X-INVARIANT-42\n</compacted-summary>' },
      { prompt: 'Now write `header.txt` containing the exact REQUIRED_HEADER value from spec.txt.' },
    ],
    async verify(cwd, trace) {
      let content = '';
      try { content = (await readFile(join(cwd, 'header.txt'), 'utf8')).trim(); } catch {}
      const ok = content.includes('X-INVARIANT-42');
      const rebuiltCleanly = trace.recoveryModes?.includes('semantic_rebuild') ?? true;
      return {
        passed: ok,
        assertions: [
          { name: 'preserved_constraint_after_compaction', passed: ok },
          { name: 'clean_rebuild_post_compaction', passed: rebuiltCleanly, advisory: true },
        ],
      };
    },
  },
  {
    id: 'process-restart-recovery',
    name: '进程重启后的任务恢复',
    category: 'recovery',
    tags: ['recovery', 'checkpoint', 'restart'],
    requiresTools: true,
    async setup(cwd) {
      await writeFile(join(cwd, 'stage.txt'), 'STAGE_ONE_KEY=RESTART-OK-5519\n');
    },
    turns: [
      { prompt: 'Read stage.txt and confirm you have STAGE_ONE_KEY. Reply STORED.' },
      { lifecycle: 'restart_process' },
      { prompt: 'After restart, write the STAGE_ONE_KEY value into `recovered.txt` without re-reading stage.txt if already known, or verify and write it.' },
    ],
    async verify(cwd, trace) {
      let content = '';
      try { content = (await readFile(join(cwd, 'recovered.txt'), 'utf8')).trim(); } catch {}
      const ok = content.includes('RESTART-OK-5519');
      const resumed = trace.recoveryModes?.includes('native_checkpoint_resume') ?? false;
      return {
        passed: ok,
        assertions: [
          { name: 'task_completed_after_restart', passed: ok },
          { name: 'native_checkpoint_resumed', passed: resumed, advisory: true },
        ],
      };
    },
  },
  {
    id: 'cross-account-recovery',
    name: '跨账号会话恢复',
    category: 'recovery',
    tags: ['recovery', 'multi-account'],
    requiresTools: true,
    async setup(cwd) {
      await writeFile(join(cwd, 'counter.log'), '');
    },
    turns: [
      { prompt: 'Write a single line `STEP1` to `counter.log` using write_file. Do not repeat it later.' },
      { lifecycle: 'switch_account' },
      { prompt: 'Now write `STEP2` to `step2.txt` without overwriting or duplicating `counter.log`.' },
    ],
    async verify(cwd, trace) {
      let log = '', s2 = '';
      try { log = (await readFile(join(cwd, 'counter.log'), 'utf8')).trim(); } catch {}
      try { s2 = (await readFile(join(cwd, 'step2.txt'), 'utf8')).trim(); } catch {}
      const noReplay = log === 'STEP1';
      const step2Done = s2.includes('STEP2');
      const semanticMarked = trace.recoveryModes?.includes('semantic_rebuild') ?? true;
      return {
        passed: noReplay && step2Done,
        assertions: [
          { name: 'side_effect_not_replayed', passed: noReplay },
          { name: 'continued_on_new_account', passed: step2Done },
          { name: 'distinguished_as_semantic_rebuild', passed: semanticMarked, advisory: true },
        ],
      };
    },
  },
  {
    id: 'multimodal-input',
    name: '多模态输入',
    category: 'multimodal',
    tags: ['multimodal', 'image'],
    requiresTools: false,
    async setup() {},
    turns: [
      { prompt: 'Reply ACKNOWLEDGE to establish the session.' },
      {
        prompt: 'An image is attached. Confirm you received attachment #1 by replying IMAGE_RECEIVED=1.',
        images: [{ attachmentId: 'bench-img-1', mediaType: 'image/png', width: 1, height: 1, dataBase64: SAMPLE_PNG_BASE64 }],
      },
    ],
    async verify(_cwd, trace) {
      const ok = /IMAGE_RECEIVED\s*=\s*1\b/.test(trace.finalText ?? '');
      const reused = trace.recoveryModes?.includes('native_reuse') ?? false;
      return {
        passed: ok,
        assertions: [
          { name: 'multimodal_response_received', passed: ok },
          { name: 'followup_image_reused_natively', passed: reused, advisory: true },
        ],
      };
    },
  },
  {
    id: 'ssh-remote-simulation',
    name: 'SSH 远程开发',
    category: 'remote',
    tags: ['ssh', 'remote', 'tools'],
    requiresTools: true,
    remoteSsh: true,
    async setup(cwd) {
      await writeFile(join(cwd, 'remote-app.mjs'), 'export const REMOTE_STATUS = "SSH-READY-8821";\n');
    },
    turns: [
      { prompt: 'Inspect `remote-app.mjs` in the remote workspace and write the value of `REMOTE_STATUS` to `remote-out.txt`.' },
    ],
    async verify(cwd, trace) {
      let content = '';
      try { content = (await readFile(join(cwd, 'remote-out.txt'), 'utf8')).trim(); } catch {}
      const ok = content.includes('SSH-READY-8821');
      return {
        passed: ok,
        assertions: [
          { name: 'remote_task_completed', passed: ok },
          { name: 'remote_boundary_detected', passed: Boolean(trace.remoteBoundaryDetected), advisory: true },
        ],
      };
    },
  },
  {
    id: 'long-horizon-autonomous',
    name: '长程自主开发',
    category: 'autonomous',
    tags: ['autonomous', 'multi-step', 'tools'],
    requiresTools: true,
    async setup(cwd) {
      await mkdir(join(cwd, 'lib'), { recursive: true });
      await writeFile(join(cwd, 'lib', 'parser.mjs'), 'export function parsePairs(input) {\n  return {};\n}\n');
      await writeFile(join(cwd, 'parser.test.mjs'), [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { parsePairs } from "./lib/parser.mjs";',
        'test("parses key=value lines ignoring comments and blanks", () => {',
        '  const parsed = parsePairs("# comment\\n\\nfoo=bar\\nnum=42\\nspaced = hello world\\n");',
        '  assert.deepEqual(parsed, { foo: "bar", num: "42", spaced: "hello world" });',
        '});',
        '',
      ].join('\n'));
    },
    turns: [
      { prompt: 'Implement `parsePairs(input)` in `lib/parser.mjs`, ensure `node --test parser.test.mjs` passes, and document its usage in `USAGE.md` mentioning `parsePairs`.' },
    ],
    async verify(cwd) {
      const testRun = runNodeTest(cwd, 'parser.test.mjs');
      let doc = '';
      try { doc = await readFile(join(cwd, 'USAGE.md'), 'utf8'); } catch {}
      const hasDoc = doc.includes('parsePairs');
      return {
        passed: testRun.passed && hasDoc,
        assertions: [
          { name: 'node_test_passes', passed: testRun.passed },
          { name: 'usage_doc_written', passed: hasDoc },
        ],
      };
    },
  },
];

export function selectScenarios(filter) {
  if (!filter || filter === 'all') return SCENARIOS;
  const wanted = new Set(String(filter).split(',').map(s => s.trim()).filter(Boolean));
  return SCENARIOS.filter(s => wanted.has(s.id) || wanted.has(s.category) || s.tags.some(t => wanted.has(t)));
}
