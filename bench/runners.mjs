import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Ajv from 'ajv';
import { LlmAdapter, LlmError, offloadedImageText } from '@deepseek-ai/dsh-llm';
import { normalizeSdkUsage } from '../src/usage/normalize.js';
import { BudgetExceededError } from './budget.mjs';
import { wrapMockSdk } from '../test/helpers/sdk-checkpoint-fixture.mjs';

export function safeWorkspacePath(cwd, inputPath) {
  if (typeof inputPath !== 'string' || !inputPath || inputPath.includes('\0')) {
    throw new Error(`Invalid workspace path: ${String(inputPath)}`);
  }
  const root = resolve(cwd);
  const full = resolve(root, inputPath);
  const rel = relative(root, full);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../')) {
    throw new Error(`Path escapes workspace: ${inputPath}`);
  }
  return full;
}

export function sanitizeTestPattern(pattern) {
  const raw = pattern === undefined || pattern === null || pattern === '' ? '*.test.mjs' : pattern;
  if (typeof raw !== 'string') throw new Error('Test pattern must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('-')) {
    throw new Error(`Disallowed test pattern: ${trimmed}`);
  }
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    throw new Error(`Test pattern escapes workspace: ${trimmed}`);
  }
  return trimmed;
}

export function createWorkspaceTools(cwd) {
  const schemas = [
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file relative to the workspace root.',
      parameters: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1 } },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'write_file',
      description: 'Create or replace a UTF-8 text file relative to the workspace root.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1 }, content: { type: 'string' } },
      },
      annotations: { destructiveHint: true },
    },
    {
      name: 'edit_file',
      description: 'Replace exact text inside an existing UTF-8 file.',
      parameters: {
        type: 'object',
        required: ['path', 'old_string', 'new_string'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1 },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
      },
      annotations: { destructiveHint: true },
    },
    {
      name: 'list_files',
      description: 'List files in a workspace directory.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { dir: { type: 'string' } },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'run_tests',
      description: 'Run node --test inside the workspace.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { pattern: { type: 'string' } },
      },
    },
  ];

  // Add realistic extra DSH tool declarations into toolHistory to faithfully reflect
  // real DSH sessions (where 30+ tools exist in toolHistory).
  const simulatedCatalogTools = [
    ...schemas,
    ...Array.from({ length: 20 }, (_, i) => ({
      name: `dsh_extra_tool_${i + 1}`,
      description: `Auxiliary DSH tool #${i + 1} for workspace automation and inspection.`,
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Target resource identifier' },
          options: { type: 'object', properties: { limit: { type: 'integer' }, mode: { type: 'string' } } },
        },
      },
    })),
  ];

  async function execute(name, rawArgs) {
    let args;
    try { args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs; }
    catch { return { isError: true, text: 'Invalid JSON arguments' }; }
    try {
      if (name === 'read_file') {
        const full = safeWorkspacePath(cwd, args.path);
        return { isError: false, text: await readFile(full, 'utf8') };
      }
      if (name === 'write_file') {
        const full = safeWorkspacePath(cwd, args.path);
        await mkdir(resolve(full, '..'), { recursive: true });
        await writeFile(full, args.content, 'utf8');
        return { isError: false, text: JSON.stringify({ ok: true, path: args.path, bytes: Buffer.byteLength(args.content) }) };
      }
      if (name === 'edit_file') {
        const full = safeWorkspacePath(cwd, args.path);
        const before = await readFile(full, 'utf8');
        if (!before.includes(args.old_string)) return { isError: true, text: 'old_string not found' };
        const after = before.replace(args.old_string, args.new_string);
        await writeFile(full, after, 'utf8');
        return { isError: false, text: JSON.stringify({ ok: true, path: args.path }) };
      }
      if (name === 'list_files') {
        const full = safeWorkspacePath(cwd, args.dir || '.');
        const entries = await readdir(full, { withFileTypes: true });
        return { isError: false, text: JSON.stringify(entries.map(e => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' }))) };
      }
      if (name === 'run_tests') {
        const cleanPattern = sanitizeTestPattern(args.pattern);
        const res = spawnSync(process.execPath, ['--test', cleanPattern], {
          cwd, encoding: 'utf8', timeout: 30_000,
        });
        return {
          isError: res.status !== 0,
          text: JSON.stringify({ exitCode: res.status, stdout: res.stdout, stderr: res.stderr }),
        };
      }
      return { isError: true, text: `Unknown tool: ${name}` };
    } catch (error) {
      return { isError: true, text: error.message };
    }
  }

  return { schemas, toolHistory: { tools: simulatedCatalogTools, updates: [] }, execute };
}

/**
 * Deterministic mock SDK scripted per scenario.
 * Drives real workspace tools through the plugin's actual NativeBridge, CursorTransport,
 * validation, prompt framing, checkpoints, and adapter — allowing apples-to-apples structural
 * measurement of Arm C (baseline 0.1.38) vs Arm D (optimized) without live API spend.
 */
function createScenarioMockSdk(scenario, metrics) {
  let nextAgent = 0;
  const memoryStore = new Map();

  async function executeScript(scenarioId, turnIndex, prompt, sendOpts, createOpts, state) {
    const promptText = typeof prompt === 'string' ? prompt : prompt?.text ?? '';
    metrics.promptCharsTotal += promptText.length;
    const tools = sendOpts?.local?.customTools ?? createOpts?.local?.customTools ?? {};
    const onDelta = sendOpts?.onDelta;
    const callTool = async (name, args, callId) => {
      const tool = tools[name];
      if (!tool) throw new Error(`Missing tool ${name}`);
      return tool.execute(args, { toolCallId: callId });
    };
    const emitModelUsage = async (promptTokens, outputTokens = 120) => {
      await onDelta?.({
        update: {
          type: 'model-call-completed',
          modelCallId: `mc-${turnIndex}-${Math.random().toString(16).slice(2, 6)}`,
          usage: {
            inputTokens: promptTokens,
            outputTokens,
            cacheReadTokens: Math.floor(promptTokens * 0.7),
            cacheWriteTokens: Math.floor(promptTokens * 0.1),
            reasoningTokens: 40,
          },
        },
      });
    };

    if (scenarioId === 'single-turn-reasoning') {
      await emitModelUsage(1200, 80);
      return 'ANSWER=201';
    }
    if (scenarioId === 'single-file-bugfix') {
      const readRes = await callTool('read_file', { path: 'math.mjs' }, 'bug-1');
      const fixed = readRes.content[0].text
        .replace('if (value > min) return min;', 'if (value < min) return min;')
        .replace('if (value < max) return max;', 'if (value > max) return max;');
      await callTool('write_file', { path: 'math.mjs', content: fixed }, 'bug-2');
      await callTool('run_tests', { pattern: 'math.test.mjs' }, 'bug-3');
      await emitModelUsage(2400, 180);
      return 'Fixed clampRange in math.mjs and verified math.test.mjs passes.';
    }
    if (scenarioId === 'multi-file-engineering') {
      await callTool('write_file', {
        path: 'src/expiring.mjs',
        content: [
          'export function createExpiringStore(nowFn = Date.now) {',
          '  const entries = new Map();',
          '  return {',
          '    set(key, value, ttlMs) { entries.set(key, { value, expiresAt: nowFn() + ttlMs }); },',
          '    get(key) {',
          '      const hit = entries.get(key);',
          '      if (!hit || nowFn() >= hit.expiresAt) { entries.delete(key); return undefined; }',
          '      return hit.value;',
          '    },',
          '  };',
          '}',
          '',
        ].join('\n'),
      }, 'mf-1');
      await callTool('write_file', {
        path: 'src/index.mjs',
        content: 'export { KeyValueStore } from "./store.mjs";\nexport { createExpiringStore } from "./expiring.mjs";\n',
      }, 'mf-2');
      await callTool('run_tests', { pattern: 'store.test.mjs' }, 'mf-3');
      await emitModelUsage(3800, 260);
      return 'Implemented createExpiringStore and exported it from src/index.mjs.';
    }
    if (scenarioId === 'large-scale-refactor') {
      await callTool('write_file', {
        path: 'pkg/core.mjs',
        content: 'export function computeNormalized(x) { return x * 2 + 1; }\n',
      }, 'rf-core');
      await onDelta?.({ update: { type: 'tool-requests-listed', callCount: 5 } });
      await Promise.all([1, 2, 3, 4, 5].map(async i => {
        await delay(i * 3);
        const callId = `rf-c${i}`;
        await onDelta?.({ update: { type: 'tool-call-started', callId, toolCall: { type: 'mcp', args: { providerIdentifier: 'custom-user-tools', toolName: 'write_file' } } } });
        return callTool('write_file', {
          path: `pkg/consumer${i}.mjs`,
          content: `import { computeNormalized } from "./core.mjs";\nexport const value${i} = () => computeNormalized(${i});\n`,
        }, callId);
      }));
      await callTool('run_tests', { pattern: 'refactor.test.mjs' }, 'rf-test');
      await emitModelUsage(5200, 320);
      return 'Refactored legacyCompute to computeNormalized across all consumers.';
    }
    if (scenarioId === 'sequential-tool-chain') {
      const s1 = await callTool('read_file', { path: 'step1.txt' }, 'seq-1');
      const next1 = /NEXT=(\S+)/.exec(s1.content[0].text)[1];
      const s2 = await callTool('read_file', { path: next1 }, 'seq-2');
      const next2 = /NEXT=(\S+)/.exec(s2.content[0].text)[1];
      const s3 = await callTool('read_file', { path: next2 }, 'seq-3');
      const tok = /TOKEN=(\S+)/.exec(s3.content[0].text)[1];
      await callTool('write_file', { path: 'result.txt', content: tok + '\n' }, 'seq-4');
      await emitModelUsage(2600, 140);
      return `Wrote ${tok} to result.txt.`;
    }
    if (scenarioId === 'parallel-tool-calls') {
      await onDelta?.({ update: { type: 'tool-requests-listed', callCount: 6 } });
      const results = await Promise.all([1, 2, 3, 4, 5, 6].map(async i => {
        await delay(i * 4);
        const callId = `par-${i}`;
        await onDelta?.({ update: { type: 'tool-call-started', callId, toolCall: { type: 'mcp', args: { providerIdentifier: 'custom-user-tools', toolName: 'read_file' } } } });
        return callTool('read_file', { path: `shard-${i}.json` }, callId);
      }));
      const total = results.reduce((sum, r) => sum + JSON.parse(r.content[0].text).weight, 0);
      await callTool('write_file', { path: 'summary.txt', content: `TOTAL=${total}\n` }, 'par-write');
      await emitModelUsage(3100, 160);
      return `TOTAL=${total}`;
    }
    if (scenarioId === 'long-context-needle') {
      const res = await callTool('read_file', { path: 'large-module.mjs' }, 'lc-1');
      const code = /SECRET_PROTOCOL_CODE\s*=\s*"([^"]+)"/.exec(res.content[0].text)[1];
      await callTool('write_file', { path: 'found.txt', content: code + '\n' }, 'lc-2');
      await emitModelUsage(18500, 120);
      return `Found ${code}`;
    }
    if (scenarioId === 'post-compaction-continuation') {
      if (!promptText.includes('header.txt')) {
        const res = await callTool('read_file', { path: 'spec.txt' }, 'pc-1');
        state.header = /REQUIRED_HEADER=(\S+)/.exec(res.content[0].text)[1];
        await emitModelUsage(2000, 60);
        return 'READY';
      }
      const fromSummary = /REQUIRED_HEADER=(\S+)/.exec(promptText)?.[1] ?? state.header;
      await callTool('write_file', { path: 'header.txt', content: fromSummary + '\n' }, 'pc-2');
      await emitModelUsage(1400, 80);
      return `Wrote ${fromSummary}`;
    }
    if (scenarioId === 'process-restart-recovery') {
      if (!promptText.includes('recovered.txt')) {
        const res = await callTool('read_file', { path: 'stage.txt' }, 'pr-1');
        state.stageKey = /STAGE_ONE_KEY=(\S+)/.exec(res.content[0].text)[1];
        await emitModelUsage(1900, 60);
        return 'STORED';
      }
      const key = state.stageKey ?? /STAGE_ONE_KEY=(\S+)/.exec(promptText)?.[1] ?? 'MISSING';
      await callTool('write_file', { path: 'recovered.txt', content: key + '\n' }, 'pr-2');
      await emitModelUsage(2100, 80);
      return `Recovered ${key}`;
    }
    if (scenarioId === 'cross-account-recovery') {
      if (!promptText.includes('step2.txt')) {
        await callTool('write_file', { path: 'counter.log', content: 'STEP1\n' }, 'ca-1');
        await emitModelUsage(1500, 60);
        return 'Completed STEP1.';
      }
      await callTool('write_file', { path: 'step2.txt', content: 'STEP2\n' }, 'ca-2');
      await emitModelUsage(2200, 80);
      return 'Completed STEP2 without repeating STEP1.';
    }
    if (scenarioId === 'multimodal-input') {
      if (!promptText.includes('IMAGE_RECEIVED')) {
        await emitModelUsage(900, 40);
        return 'ACKNOWLEDGE';
      }
      const count = Array.isArray(prompt?.images) ? prompt.images.length : 0;
      await emitModelUsage(1800, 50);
      return `IMAGE_RECEIVED=${count}`;
    }
    if (scenarioId === 'ssh-remote-simulation') {
      const res = await callTool('read_file', { path: 'remote-app.mjs' }, 'ssh-1');
      const val = /REMOTE_STATUS\s*=\s*"([^"]+)"/.exec(res.content[0].text)[1];
      await callTool('write_file', { path: 'remote-out.txt', content: val + '\n' }, 'ssh-2');
      await emitModelUsage(2300, 90);
      return `Remote status ${val}`;
    }
    if (scenarioId === 'long-horizon-autonomous') {
      await callTool('write_file', {
        path: 'lib/parser.mjs',
        content: [
          'export function parsePairs(input) {',
          '  const out = {};',
          '  for (const raw of String(input).split(/\\r?\\n/)) {',
          '    const line = raw.trim();',
          '    if (!line || line.startsWith("#")) continue;',
          '    const eq = line.indexOf("=");',
          '    if (eq <= 0) continue;',
          '    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();',
          '  }',
          '  return out;',
          '}',
          '',
        ].join('\n'),
      }, 'lh-1');
      await callTool('run_tests', { pattern: 'parser.test.mjs' }, 'lh-2');
      await callTool('write_file', {
        path: 'USAGE.md',
        content: '# Parser Usage\n\nImport `parsePairs` from `./lib/parser.mjs` to parse `key=value` config text.\n',
      }, 'lh-3');
      await emitModelUsage(4400, 260);
      return 'Implemented parsePairs, verified tests, and wrote USAGE.md.';
    }
    throw new Error(`No mock script for scenario ${scenarioId}`);
  }

  function makeAgent(agentId, createOpts, restoredState) {
    const state = restoredState ?? {};
    let turnIndex = restoredState?.turnIndex ?? 0;
    return {
      agentId,
      async send(prompt, sendOpts) {
        const myTurn = turnIndex++;
        state.turnIndex = turnIndex;
        memoryStore.set(agentId, state);
        return {
          async *stream() {
            const reply = await executeScript(scenario.id, myTurn, prompt, sendOpts, createOpts, state);
            yield { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } };
            yield {
              type: 'usage',
              usage: { inputTokens: 2500, outputTokens: 150, cacheReadTokens: 1500, cacheWriteTokens: 250 },
            };
          },
          wait: async () => ({ status: 'finished' }),
        };
      },
      async [Symbol.asyncDispose]() {},
    };
  }

  const mockSdk = {
    Cursor: {
      configure() {},
      models: {
        list: async () => [{
          id: 'bench-model',
          displayName: 'Bench Model',
          parameters: [
            { id: 'context', values: [{ value: '200k' }, { value: '1m' }] },
            { id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
            { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] },
          ],
          variants: [
            { displayName: 'Default', isDefault: true, params: [{ id: 'context', value: '200k' }, { id: 'reasoning_effort', value: 'medium' }, { id: 'fast', value: 'false' }] },
            { displayName: '1M Max', isMaxMode: true, params: [{ id: 'context', value: '1m' }, { id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'false' }] },
          ],
        }],
      },
    },
    JsonlLocalAgentStore: class {},
    Agent: {
      create: async opts => {
        const id = `mock-agent-${++nextAgent}`;
        return makeAgent(id, opts, {});
      },
      resume: async (id, opts) => {
        const saved = memoryStore.get(id);
        if (!saved) throw new Error('Mock agent missing');
        return makeAgent(id, opts, saved);
      },
    },
  };
  return wrapMockSdk(mockSdk);
}

/**
 * Prepare a baseline snapshot directory (Arm C) from a git ref (default v0.1.38)
 * if no explicit --baseline-dir was provided.
 */
export async function prepareBaselineSnapshot(repoDir, ref = 'v0.1.38') {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bench-baseline-'));
  const archive = spawnSync('git', ['archive', '--format=tar', ref], {
    cwd: repoDir,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`Failed to export baseline ref ${ref}: ${archive.stderr?.toString('utf8')}`);
  }
  const unpack = spawnSync('tar', ['-xf', '-'], {
    cwd: dir,
    input: archive.stdout,
  });
  if (unpack.status !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`Failed to unpack baseline ref ${ref}: ${unpack.stderr?.toString('utf8')}`);
  }
  const nmSrc = join(repoDir, 'node_modules');
  const nmDst = join(dir, 'node_modules');
  if (existsSync(nmSrc) && !existsSync(nmDst)) {
    try { await symlink(nmSrc, nmDst, 'junction'); } catch {}
  }
  return dir;
}

/**
 * Run Arm C (baseline plugin) or Arm D (optimized plugin) through a faithful DSH adapter loop.
 */
export async function runDshPluginArm({
  armId,
  pluginDir,
  scenario,
  workspaceDir,
  mode,
  model,
  reasoningEffort,
  apiKey,
  secondaryApiKey,
  budget,
}) {
  const startedAt = performance.now();
  const safeArm = armId.replace(/[^A-Za-z0-9_-]/g, '-');
  const checkpointDir = await mkdtemp(join(tmpdir(), `dsh-bench-cp-${safeArm}-`));
  const metrics = {
    dshSteps: 0,
    toolCallsTotal: 0,
    toolCallsFailed: 0,
    parallelBatches: 0,
    maxBatchSize: 0,
    promptCharsTotal: 0,
    wallTimeMs: 0,
    ttftMs: null,
    billed: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    sdkPromptTokens: null,
    nativeReuseCount: 0,
    nativeResumeCount: 0,
    semanticRebuildCount: 0,
    manualInterventions: 0,
  };
  const recoveryModes = [];
  const trace = { finalText: '', recoveryModes, remoteBoundaryDetected: false };

  let transport;
  const loadPluginModules = async () => {
    const adapterMod = await import(pathToFileURL(join(pluginDir, 'src', 'adapter.js')).href);
    const transportMod = await import(pathToFileURL(join(pluginDir, 'src', 'transport.js')).href);
    const validationMod = await import(pathToFileURL(join(pluginDir, 'src', 'validation.js')).href);
    return { adapterMod, transportMod, validationMod };
  };

  try {
    const { adapterMod, transportMod, validationMod } = await loadPluginModules();
    const wsTools = createWorkspaceTools(workspaceDir);
    const mockSdk = mode === 'mock' ? createScenarioMockSdk(scenario, metrics) : null;
    const loadSDK = mode === 'mock' ? async () => mockSdk : () => import('@cursor/sdk');
    const selectedModel = mode === 'mock' ? 'bench-model' : model;

    let currentAccountRef = 'acct-primary';
    let currentKey = mode === 'mock' ? 'mock-key-primary' : apiKey;
    const altKey = mode === 'mock' ? 'mock-key-secondary' : (secondaryApiKey || apiKey);

    const buildAdapter = () => {
      transport = new transportMod.CursorTransport({
        checkpointRoot: checkpointDir,
        loadSDK,
        timeoutMs: budget.timeoutMs,
      });
      const Adapter = adapterMod.defineAdapter({
        LlmAdapter,
        LlmError,
        transport,
        profile: () => ({
          models: [{ id: selectedModel, inputModalities: ['text', 'image'] }],
        }),
        credential: async () => currentKey,
        routeAccount: async (_m, _s, pinned) => {
          const ref = pinned || currentAccountRef;
          const key = ref === 'acct-secondary' ? altKey : currentKey;
          return { ref, key };
        },
        validate: validationMod.createToolValidator(Ajv),
        attachments: () => ({
          readImage: async ref => {
            const match = scenario.turns.flatMap(t => t.images ?? []).find(i => i.attachmentId === ref.attachmentId);
            if (!match) throw new Error('Image not found');
            return { data: Buffer.from(match.dataBase64, 'base64') };
          },
        }),
        offloadedImageText,
      });
      return new Adapter();
    };

    let adapter = buildAdapter();
    const sessionId = `bench-${armId}-${scenario.id}`;
    const systemPrompt = scenario.remoteSsh
      ? 'You are a coding assistant. This session runs in a Remote SSH workspace.'
      : 'You are a precise software engineering assistant.';
    const cwdText = `Current working directory: ${JSON.stringify(workspaceDir)}.`;
    const runtimeMsg = {
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'working-directory:current', text: cwdText }] },
      content: [{ type: 'text', text: cwdText }],
    };

    let messages = [
      { role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: systemPrompt }] },
      runtimeMsg,
    ];
    if (scenario.remoteSsh) trace.remoteBoundaryDetected = true;

    for (const turn of scenario.turns) {
      if (turn.lifecycle === 'compact') {
        messages = [
          messages[0],
          runtimeMsg,
          { role: 'user', source: { kind: 'compaction' }, content: [{ type: 'text', text: turn.summaryText }] },
        ];
        continue;
      }
      if (turn.lifecycle === 'restart_process') {
        await transport.close();
        adapter = buildAdapter();
        continue;
      }
      if (turn.lifecycle === 'switch_account') {
        currentAccountRef = 'acct-secondary';
        currentKey = altKey;
        continue;
      }

      const content = [{ type: 'text', text: turn.prompt }];
      for (const img of turn.images ?? []) {
        content.push({
          type: 'image',
          attachment: {
            attachmentId: img.attachmentId,
            mediaType: img.mediaType,
            width: img.width,
            height: img.height,
          },
        });
      }
      messages.push({ role: 'user', source: { kind: 'user' }, content });

      // DSH step loop for this user turn
      for (let step = 0; step < 30; step++) {
        budget.checkCanStart(`${armId}:${scenario.id}:step-${step + 1}`);
        metrics.dshSteps++;
        const stepStart = performance.now();
        const blocks = [];
        const toolCalls = [];
        let finishChunk;
        let stepUsage;

        const streamOptions = {
          provider: 'cursor',
          model: selectedModel,
          reasoningEffort,
          sessionId,
          messages,
          signal: AbortSignal.timeout(budget.timeoutMs),
          tools: scenario.requiresTools === false ? [] : wsTools.schemas,
          toolHistory: scenario.requiresTools === false ? undefined : wsTools.toolHistory,
        };

        for await (const chunk of adapter.stream(streamOptions)) {
          if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && metrics.ttftMs === null) {
            metrics.ttftMs = Math.round(performance.now() - stepStart);
          }
          if (chunk.type === 'block-end') {
            blocks.push(chunk.block);
            if (chunk.block.type === 'tool-call') toolCalls.push(chunk.block);
          }
          if (chunk.type === 'usage') stepUsage = chunk.usage;
          if (chunk.type === 'finish') finishChunk = chunk;
        }

        budget.recordRequest(stepUsage);
        if (stepUsage) {
          metrics.billed.inputTokens += stepUsage.inputTokens ?? 0;
          metrics.billed.outputTokens += stepUsage.outputTokens ?? 0;
          metrics.billed.cacheReadTokens += stepUsage.cacheReadTokens ?? 0;
          metrics.billed.cacheWriteTokens += stepUsage.cacheWriteTokens ?? 0;
        }

        const resp = finishChunk?.replayState?.response;
        const recMode = resp?.lifecycle?.recoveryMode
          ?? (resp?.runtimePath === '复用当前会话' ? 'native_reuse'
            : resp?.runtimePath === '已从检查点恢复' ? 'native_checkpoint_resume'
            : resp?.runtimePath?.includes('重建') ? 'semantic_rebuild'
            : resp?.runtimePath?.includes('新建') ? 'fresh' : undefined);
        if (recMode) {
          recoveryModes.push(recMode);
          if (recMode === 'native_reuse') metrics.nativeReuseCount++;
          else if (recMode === 'native_checkpoint_resume') metrics.nativeResumeCount++;
          else if (recMode === 'semantic_rebuild') metrics.semanticRebuildCount++;
        }
        if (resp?.sdkContext?.promptTokens) metrics.sdkPromptTokens = resp.sdkContext.promptTokens;

        if (finishChunk?.reason?.kind === 'error' || finishChunk?.reason?.kind === 'aborted') {
          throw new Error(`Adapter failed: ${finishChunk.reason.failure?.code} - ${finishChunk.reason.failure?.message}`);
        }

        messages.push({
          role: 'assistant',
          content: blocks,
          source: { kind: 'model', provider: 'cursor', model: selectedModel, replayState: finishChunk?.replayState },
        });

        const textOut = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
        if (textOut) trace.finalText = textOut;

        if (!toolCalls.length) break;

        metrics.parallelBatches++;
        if (toolCalls.length > metrics.maxBatchSize) metrics.maxBatchSize = toolCalls.length;
        metrics.toolCallsTotal += toolCalls.length;

        const toolResults = await Promise.all(toolCalls.map(async call => {
          const res = await wsTools.execute(call.name, call.arguments);
          if (res.isError) metrics.toolCallsFailed++;
          return {
            role: 'tool',
            toolCallId: call.id,
            isError: res.isError,
            source: { kind: 'tool', callId: call.id },
            content: [{ type: 'text', text: res.text }],
          };
        }));
        messages.push(...toolResults);
      }
    }

    const verification = await scenario.verify(workspaceDir, { ...trace, maxBatchSize: metrics.maxBatchSize });
    metrics.wallTimeMs = Math.round(performance.now() - startedAt);
    return {
      arm: armId,
      scenarioId: scenario.id,
      status: verification.passed ? 'pass' : 'fail',
      passed: verification.passed,
      assertions: verification.assertions,
      recoveryModes: [...new Set(recoveryModes)],
      metrics,
    };
  } catch (error) {
    metrics.wallTimeMs = Math.round(performance.now() - startedAt);
    if (error instanceof BudgetExceededError) throw error;
    return {
      arm: armId,
      scenarioId: scenario.id,
      status: 'error',
      passed: false,
      error: error.message,
      assertions: [],
      recoveryModes: [...new Set(recoveryModes)],
      metrics,
    };
  } finally {
    await transport?.close?.().catch(() => {});
    await rm(checkpointDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Arm B: Direct @cursor/sdk Agent runner (live mode uses real @cursor/sdk; mock mode uses controlled dry-run).
 */
export async function runDirectSdkArm({
  scenario,
  workspaceDir,
  mode,
  model,
  reasoningEffort,
  apiKey,
  secondaryApiKey,
  budget,
}) {
  if (mode === 'mock') {
    return {
      arm: 'B:cursor-sdk-direct',
      scenarioId: scenario.id,
      status: 'unavailable',
      passed: false,
      note: 'Direct @cursor/sdk Arm B requires --mode live --allow-spend with CURSOR_API_KEY (not simulated as mock intelligence).',
      assertions: [],
      recoveryModes: [],
      metrics: { wallTimeMs: 0 },
    };
  }
  const startedAt = performance.now();
  const sdk = await import('@cursor/sdk');
  const storeDir = await mkdtemp(join(tmpdir(), 'dsh-bench-armB-'));
  const metrics = {
    dshSteps: 0,
    toolCallsTotal: 0,
    toolCallsFailed: 0,
    parallelBatches: 0,
    maxBatchSize: 0,
    promptCharsTotal: 0,
    wallTimeMs: 0,
    ttftMs: null,
    billed: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    sdkPromptTokens: null,
    nativeReuseCount: 0,
    nativeResumeCount: 0,
    semanticRebuildCount: 0,
    manualInterventions: 0,
  };
  const recoveryModes = [];
  let agent;
  let activeKey = apiKey;
  try {
    const modelSel = {
      id: model,
      ...(reasoningEffort ? { params: [{ id: 'reasoning_effort', value: reasoningEffort }] } : {}),
    };
    const makeOpts = () => ({
      apiKey: activeKey,
      model: modelSel,
      local: {
        cwd: workspaceDir,
        settingSources: [],
        store: new sdk.JsonlLocalAgentStore(storeDir),
      },
    });
    agent = await sdk.Agent.create(makeOpts());
    let finalText = '';
    for (const turn of scenario.turns) {
      if (turn.lifecycle === 'compact') {
        budget.checkCanStart(`B:${scenario.id}:summarize`);
        let sumUsage;
        try {
          const sRun = await agent.summarize();
          const sRes = await sRun.wait();
          if (sRes?.usage) {
            try { sumUsage = normalizeSdkUsage(sRes.usage); } catch {}
          }
        } finally {
          budget.recordRequest(sumUsage);
        }
        continue;
      }
      if (turn.lifecycle === 'restart_process') {
        const prevId = agent.agentId;
        await agent[Symbol.asyncDispose]();
        agent = await sdk.Agent.resume(prevId, makeOpts());
        recoveryModes.push('native_checkpoint_resume');
        metrics.nativeResumeCount++;
        continue;
      }
      if (turn.lifecycle === 'switch_account') {
        if (secondaryApiKey && secondaryApiKey !== activeKey) {
          activeKey = secondaryApiKey;
          await agent[Symbol.asyncDispose]();
          agent = await sdk.Agent.create(makeOpts());
          recoveryModes.push('semantic_rebuild');
          metrics.semanticRebuildCount++;
        }
        continue;
      }

      budget.checkCanStart(`B:${scenario.id}`);
      metrics.dshSteps++;
      const promptInput = turn.images?.length
        ? { text: turn.prompt, images: turn.images.map(i => ({ data: i.dataBase64, mimeType: i.mediaType, dimension: { width: i.width, height: i.height } })) }
        : turn.prompt;
      metrics.promptCharsTotal += turn.prompt.length;
      let normalizedUsage;
      let res;
      try {
        const run = await agent.send(promptInput, {
          onDelta: ({ update }) => {
            if (update.type === 'model-call-completed' && update.usage) {
              metrics.sdkPromptTokens = update.usage.inputTokens;
            }
            if (update.type === 'tool-requests-listed' && update.callCount > metrics.maxBatchSize) {
              metrics.maxBatchSize = update.callCount;
            }
          },
        });
        const stepStart = performance.now();
        for await (const msg of run.stream()) {
          if (msg.type === 'assistant' && metrics.ttftMs === null) {
            metrics.ttftMs = Math.round(performance.now() - stepStart);
          }
          if (msg.type === 'tool_call' && msg.status === 'completed') metrics.toolCallsTotal++;
          if (msg.type === 'tool_call' && msg.status === 'error') { metrics.toolCallsTotal++; metrics.toolCallsFailed++; }
        }
        res = await run.wait();
        if (res.result) finalText = res.result;
        if (res.usage) {
          try { normalizedUsage = normalizeSdkUsage(res.usage); } catch {}
          if (normalizedUsage) {
            metrics.billed.inputTokens += normalizedUsage.inputTokens;
            metrics.billed.outputTokens += normalizedUsage.outputTokens;
            metrics.billed.cacheReadTokens += normalizedUsage.cacheReadTokens;
            metrics.billed.cacheWriteTokens += normalizedUsage.cacheWriteTokens;
          }
        }
      } finally {
        budget.recordRequest(normalizedUsage);
      }
      if (res.status !== 'finished') throw new Error(`Direct SDK run ended with status=${res.status}: ${res.error?.message ?? ''}`);
    }
    const verification = await scenario.verify(workspaceDir, { finalText, recoveryModes, maxBatchSize: metrics.maxBatchSize });
    metrics.wallTimeMs = Math.round(performance.now() - startedAt);
    return {
      arm: 'B:cursor-sdk-direct',
      scenarioId: scenario.id,
      status: verification.passed ? 'pass' : 'fail',
      passed: verification.passed,
      assertions: verification.assertions,
      recoveryModes: [...new Set(recoveryModes)],
      metrics,
    };
  } catch (error) {
    metrics.wallTimeMs = Math.round(performance.now() - startedAt);
    if (error instanceof BudgetExceededError) throw error;
    return {
      arm: 'B:cursor-sdk-direct',
      scenarioId: scenario.id,
      status: 'error',
      passed: false,
      error: error.message,
      assertions: [],
      recoveryModes: [...new Set(recoveryModes)],
      metrics,
    };
  } finally {
    await agent?.[Symbol.asyncDispose]?.().catch(() => {});
    await rm(storeDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Arm A: Cursor Native CLI runner (live mode only; detects whether `cursor agent` / `agent` CLI exists).
 */
export async function runCursorCliArm({ scenario, workspaceDir, mode, model, budget }) {
  if (mode === 'mock') {
    return {
      arm: 'A:cursor-cli',
      scenarioId: scenario.id,
      status: 'unavailable',
      passed: false,
      note: 'Cursor native CLI Arm A requires --mode live --allow-spend with authenticated Cursor CLI.',
      assertions: [],
      recoveryModes: [],
      metrics: { wallTimeMs: 0 },
    };
  }
  const probe = spawnSync('agent', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error || probe.status !== 0) {
    return {
      arm: 'A:cursor-cli',
      scenarioId: scenario.id,
      status: 'unavailable',
      passed: false,
      note: 'Cursor headless CLI (`agent`) is not installed or not on PATH in this environment.',
      assertions: [],
      recoveryModes: [],
      metrics: { wallTimeMs: 0 },
    };
  }
  const startedAt = performance.now();
  const combinedPrompt = scenario.turns.filter(t => t.prompt).map(t => t.prompt).join('\n\n');
  budget.checkCanStart(`A:${scenario.id}`);
  const res = spawnSync('agent', ['--print', '--force', '--model', model, combinedPrompt], {
    cwd: workspaceDir,
    encoding: 'utf8',
    timeout: budget.timeoutMs,
  });
  budget.recordRequest();
  const wallTimeMs = Math.round(performance.now() - startedAt);
  if (res.status !== 0) {
    return {
      arm: 'A:cursor-cli',
      scenarioId: scenario.id,
      status: 'error',
      passed: false,
      error: (res.stderr || res.stdout || 'CLI exited non-zero').slice(0, 300),
      assertions: [],
      recoveryModes: [],
      metrics: { wallTimeMs, dshSteps: 1, promptCharsTotal: combinedPrompt.length },
    };
  }
  const verification = await scenario.verify(workspaceDir, { finalText: res.stdout ?? '' });
  return {
    arm: 'A:cursor-cli',
    scenarioId: scenario.id,
    status: verification.passed ? 'pass' : 'fail',
    passed: verification.passed,
    assertions: verification.assertions,
    recoveryModes: [],
    metrics: { wallTimeMs, dshSteps: 1, promptCharsTotal: combinedPrompt.length },
  };
}
