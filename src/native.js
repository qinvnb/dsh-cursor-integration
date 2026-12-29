import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ProviderError } from './provider.js';
import { fileChange, fileToolGuidance, recordFileResult } from './file-workflow.js';
import {
  extractSystemPrompt,
  formatRuntimeContextUpdates,
  isRemoteContext,
  isRetryMessage,
  isRuntimeContext,
  isToolUpdateDeveloperMessage,
  latestRuntimeContext,
} from './request-context.js';
export { isRetryMessage, isRuntimeContext } from './request-context.js';

const frozenHistoryCache = new WeakMap();

function frozenEntryFor(messages) {
  let entry = frozenHistoryCache.get(messages);
  if (!entry) {
    const stable = messages.filter(message =>
      !isRuntimeContext(message) &&
      !isRetryMessage(message) &&
      !isToolUpdateDeveloperMessage(message),
    );
    entry = { stable, prefixHashes: new Map(), system: undefined, remote: undefined, hasMeta: false };
    frozenHistoryCache.set(messages, entry);
  }
  return entry;
}

export const stableHistory = messages => {
  if (Array.isArray(messages) && Object.isFrozen(messages)) {
    return frozenEntryFor(messages).stable;
  }
  return messages.filter(message =>
    !isRuntimeContext(message) &&
    !isRetryMessage(message) &&
    !isToolUpdateDeveloperMessage(message),
  );
};

const canonicalPart = part => {
  if (!part || typeof part !== 'object') return part;
  if (part.type === 'image' && ('sdkData' in part || 'sdkImage' in part)) {
    const { sdkData: _d, sdkImage: _i, ...rest } = part;
    return rest;
  }
  return part;
};

const canonicalContent = content => {
  if (!Array.isArray(content)) return content;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (part && typeof part === 'object' && part.type === 'image' && ('sdkData' in part || 'sdkImage' in part)) {
      return content.map(canonicalPart);
    }
  }
  return content;
};

function appendHistory(hash, messages, start, end) {
  // Amortize JSON encoding and hash updates for ordinary text. Keep large
  // messages and multipart/tool payloads streaming one at a time.
  const batch = [];
  let needsComma = start > 0;
  const flush = () => {
    if (needsComma) hash.update(',');
    // Only the outer array delimiters belong to the batch.
    hash.update(batch.length === 1 ? JSON.stringify(batch[0]) : JSON.stringify(batch).slice(1, -1));
    needsComma = true;
    batch.length = 0;
  };
  for (let i = start; i < end; i++) {
    const m = messages[i];
    const content = canonicalContent(m.content);
    const payload = m.toolCallId === undefined && m.isError === undefined
      ? { role: m.role, content }
      : { role: m.role, content, toolCallId: m.toolCallId, isError: m.isError };
    const compact = (m.role === 'user' || m.role === 'assistant') &&
      Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' &&
      typeof content[0].text === 'string' && content[0].text.length <= 8192;
    if (!compact && batch.length) flush();
    batch.push(payload);
    if (!compact || batch.length === 8) flush();
  }
  if (batch.length) flush();
  return hash;
}

export const historyIdentity = messages =>
  appendHistory(createHash('sha256').update('['), messages, 0, messages.length).update(']').digest('hex');

// Finish only within the same synchronous handoff. Recovery can yield and
// change the history, so it must take a fresh digest after its last await.
export function beginContinuationHash(history, prefixLength) {
  const end = Math.min(prefixLength, history.length);
  const hash = appendHistory(createHash('sha256').update('['), history, 0, end);
  return {
    prefixHash: hash.copy().update(']').digest('hex'),
    finish: () => appendHistory(hash, history, end, history.length).update(']').digest('hex'),
  };
}

/**
 * Create a per-operation stable-history prefix hasher. Deduplicates repeated
 * `stableHistory()` and `historyIdentity(history.slice(0, size))` calls across
 * multiple checkpoint candidates; when `messages` is a frozen projection array
 * owned by `extractSurfaceMessages()`, prefix hashes are safely memoized in a
 * WeakMap for the lifetime of that immutable revision.
 */
export function createHistoryHasher(messages) {
  if (Array.isArray(messages) && Object.isFrozen(messages)) {
    const entry = frozenEntryFor(messages);
    return {
      sourceMessages: messages,
      history: entry.stable,
      hashPrefix(size) {
        let h = entry.prefixHashes.get(size);
        if (h === undefined) {
          h = historyIdentity(entry.stable.slice(0, size));
          entry.prefixHashes.set(size, h);
        }
        return h;
      },
    };
  }
  const history = stableHistory(messages);
  const localHashes = new Map();
  return {
    sourceMessages: messages,
    history,
    hashPrefix(size) {
      let h = localHashes.get(size);
      if (h === undefined) {
        h = historyIdentity(history.slice(0, size));
        localHashes.set(size, h);
      }
      return h;
    },
  };
}

/**
 * Strict identity used for mid-turn in-flight continuation safety checks
 * (same account, exact model selection, exact tools, execution boundary, session,
 * system prompt, purpose).
 */
export function bridgeIdentity(request) {
  const system = extractSystemPrompt(request.system, request.messages);
  const remote = request.remote ?? isRemoteContext(request.system, request.messages);
  const values = {
    apiKey: request.apiKey,
    model: request.model,
    tools: request.tools ?? [],
    remote: Boolean(remote),
    sessionId: request.sessionId,
    system,
    purpose: request.purpose,
  };
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/**
 * Agent-level session identity used to decide whether a live SDK agent or disk
 * checkpoint can be natively reused across turns.
 *
 * Excludes properties that `@cursor/sdk@1.5.3` supports updating natively per-send:
 * - `tools` (updated via `send(..., { local: { customTools } })`)
 * - `model.params` / `model.maxMode` on the same base model (updated via `send(..., { model })`)
 * - `workspace` within the same execution boundary (updated via `send(..., { local: { reportedWorkspacePath } })`)
 * - follow-up images (delivered natively via `send({ text, images })`)
 *
 * Account changes (`apiKey`), base model changes, remote SSH <-> local boundary changes,
 * system prompt changes, and auxiliary purposes force a clean new agent (`semantic_rebuild`).
 */
/**
 * Non-secret agent configuration identity (everything in `agentSessionIdentity`
 * except `apiKey`), used for read-only native reusability checks prior to routing
 * without requiring credential resolution.
 */
export function sessionConfigIdentity(request) {
  let system;
  let remote;
  if (request.system === undefined && request.remote === undefined && Array.isArray(request.messages) && Object.isFrozen(request.messages)) {
    const entry = frozenEntryFor(request.messages);
    if (!entry.hasMeta) {
      entry.system = extractSystemPrompt(undefined, request.messages);
      entry.remote = isRemoteContext(undefined, request.messages);
      entry.hasMeta = true;
    }
    system = entry.system;
    remote = entry.remote;
  } else {
    system = extractSystemPrompt(request.system, request.messages);
    remote = request.remote ?? isRemoteContext(request.system, request.messages);
  }
  const values = {
    baseModelId: request.model?.id ?? null,
    hasTools: (request.tools?.length ?? 0) > 0,
    remote: Boolean(remote),
    sessionId: request.sessionId,
    system,
    purpose: request.purpose,
  };
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function agentSessionIdentity(request) {
  const system = extractSystemPrompt(request.system, request.messages);
  const remote = request.remote ?? isRemoteContext(request.system, request.messages);
  const values = {
    apiKey: request.apiKey,
    baseModelId: request.model?.id ?? null,
    hasTools: (request.tools?.length ?? 0) > 0,
    remote: Boolean(remote),
    sessionId: request.sessionId,
    system,
    purpose: request.purpose,
  };
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

const allowedAnnotationKeys = ['title', 'readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
function pickAnnotations(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const key of allowedAnnotationKeys) {
    if (key === 'title' && typeof raw[key] === 'string' && raw[key]) out[key] = raw[key];
    else if (key !== 'title' && typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanDescription(tool) {
  const desc = typeof tool.description === 'string' ? tool.description.trim() : '';
  if (!desc) return tool.name;
  return desc;
}

const kStructuredContent = Symbol('structuredContent');
const kInvalidStructured = Symbol('invalidStructured');

function sanitizeStructuredValue(value, depth = 0, seen = new Set()) {
  if (depth > 16) return kInvalidStructured;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : kInvalidStructured;
  if (typeof value !== 'object') return kInvalidStructured;
  if (seen.has(value)) return kInvalidStructured;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 1000) return kInvalidStructured;
      const out = [];
      for (const item of value) {
        const clean = sanitizeStructuredValue(item, depth + 1, seen);
        if (clean === kInvalidStructured) return kInvalidStructured;
        out.push(clean);
      }
      return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return kInvalidStructured;
    const entries = Object.entries(value);
    if (entries.length > 200) return kInvalidStructured;
    const out = {};
    for (const [k, v] of entries) {
      if (v === undefined) continue;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const clean = sanitizeStructuredValue(v, depth + 1, seen);
      if (clean === kInvalidStructured) return kInvalidStructured;
      out[k] = clean;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function tryStructuredContent(result) {
  if (result.isError === true) return undefined;
  if (result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)) {
    const clean = sanitizeStructuredValue(result.structuredContent);
    return clean === kInvalidStructured ? undefined : clean;
  }
  if (!Array.isArray(result.content) || result.content.length !== 1) return undefined;
  const only = result.content[0];
  if (only?.type !== 'text' || typeof only.text !== 'string') return undefined;
  const trimmed = only.text.trim();
  if (trimmed.length < 2 || trimmed.length > 32768 || !trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clean = sanitizeStructuredValue(parsed);
      return clean === kInvalidStructured ? undefined : clean;
    }
  } catch {}
  return undefined;
}

function hashValue(value) {
  try {
    return createHash('sha256').update(JSON.stringify(value) ?? String(value)).digest('hex').slice(0, 16);
  } catch {
    return 'unhashable';
  }
}

export class NativeBridge {
  constructor(tools, validate, notify, options = {}) {
    this.notify = notify;
    this.pending = new Map();
    this.sdkCalls = new Map();
    this.runtimeContext = new Map();
    this.closed = false;
    this.validator = validate;
    this.maxIdenticalCorrections = options.maxIdenticalCorrections ?? 2;
    this.maxProgressivePerTool = options.maxProgressivePerTool ?? 4;
    this.maxStepValidationFailures = options.maxStepValidationFailures ?? 8;
    this.beginRun();
    this.setTools(tools);
  }
  setTools(tools) {
    this.tools = tools ?? [];
    this.customTools = {};
    this.allowedSdkToolNames = new Set(['mcp']);
    this.allowedToolSuffixes = [];
    for (const tool of fileToolGuidance(this.tools)) {
      if (Object.hasOwn(this.customTools, tool.name)) throw new ProviderError('INVALID_TOOLS', 'Duplicate tool name');
      const annotations = pickAnnotations(tool.annotations);
      const outputSchema = tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)
        ? tool.outputSchema
        : undefined;
      this.allowedSdkToolNames.add(tool.name);
      this.allowedSdkToolNames.add('custom-user-tools-' + tool.name);
      this.allowedToolSuffixes.push('__' + tool.name);
      Object.defineProperty(this.customTools, tool.name, {
        enumerable: true,
        value: {
          description: cleanDescription(tool),
          inputSchema: tool.parameters,
          ...(outputSchema ? { outputSchema } : {}),
          ...(annotations ? { annotations } : {}),
          execute: (args, context) => this.invoke(tool, args, context),
        },
      });
    }
  }
  isAllowedToolName(name) {
    if (!this.tools.length || typeof name !== 'string') return false;
    if (this.allowedSdkToolNames.has(name)) return true;
    for (let i = 0; i < this.allowedToolSuffixes.length; i++) {
      if (name.endsWith(this.allowedToolSuffixes[i])) return true;
    }
    return false;
  }
  beginRun(priorSections) {
    this.fileSections = new Map();
    this.priorSections = priorSections?.size ? new Map(priorSections) : undefined;
    this.validationFailures = 0;
    this.validationExhausted = false;
    this.identicalStreaks = new Map();
    this.progressiveByTool = new Map();
    this.stats = {
      dispatched: 0,
      deduped: 0,
      validationErrors: 0,
      validationByRule: {},
      bridgeLatencyMs: [],
    };
  }
  rememberRuntimeContext(messages) {
    for (const item of latestRuntimeContext(messages)) {
      this.runtimeContext.set(item.source.kind, JSON.stringify(item.content));
    }
  }
  reject(code, message) {
    const error = new ProviderError(code, message);
    this.notify({ type: 'failure', error });
    return Promise.reject(error);
  }
  invoke(tool, args, context) {
    if (this.closed) return Promise.reject(new ProviderError('ABORTED', 'Tool bridge closed'));
    const startedAt = performance.now();
    const sdkId = typeof context?.toolCallId === 'string' && context.toolCallId || undefined;
    const cached = sdkId ? this.sdkCalls.get(sdkId) : undefined;
    if (cached) {
      if (cached.name !== tool.name || !isDeepStrictEqual(cached.args, args)) {
        return this.reject('TOOL_CALL_ID_CONFLICT', 'SDK repeated a call ID with changed arguments');
      }
      this.stats.deduped++;
      return cached.promise;
    }
    if (this.validationExhausted) return Promise.reject(new ProviderError('INVALID_ARGUMENTS', 'Tool correction budget exhausted'));
    let valid;
    try {
      valid = args !== null && typeof args === 'object' && !Array.isArray(args) &&
        this.validator?.(tool.parameters, args) === true;
    } catch {
      return this.reject('INVALID_TOOL_SCHEMA', 'Tool schema validation failed');
    }
    if (!valid) {
      const issues = args && typeof args === 'object' && !Array.isArray(args)
        ? (this.validator?.errors ?? []).slice(0, 8)
        : [{ field: '/', rule: 'type', expectedType: 'object' }];
      const correction = ++this.validationFailures;
      this.stats.validationErrors++;
      for (const issue of issues) {
        const rule = issue?.rule ?? 'unknown';
        this.stats.validationByRule[rule] = (this.stats.validationByRule[rule] ?? 0) + 1;
      }

      const errorSig = JSON.stringify(issues);
      const argsSig = hashValue(args);
      const prev = this.identicalStreaks.get(tool.name);
      const isIdentical = Boolean(prev && prev.errorSig === errorSig && prev.argsSig === argsSig);
      const identicalCount = isIdentical ? prev.count + 1 : 1;
      this.identicalStreaks.set(tool.name, { errorSig, argsSig, count: identicalCount });

      const progressiveCount = (this.progressiveByTool.get(tool.name) ?? 0) + 1;
      this.progressiveByTool.set(tool.name, progressiveCount);

      const correctionMode = isIdentical ? 'identical' : 'progressive';
      this.notify({
        type: 'validation-error',
        tool: tool.name,
        issues,
        correction,
        correctionMode,
        sdkCallId: sdkId,
      });

      const exceededIdentical = identicalCount > this.maxIdenticalCorrections;
      const exceededProgressive = progressiveCount > this.maxProgressivePerTool;
      const exceededStep = correction > this.maxStepValidationFailures;
      if (exceededIdentical || exceededProgressive || exceededStep) {
        this.validationExhausted = true;
        const reason = exceededIdentical
          ? 'Tool arguments repeated the same schema error without progress'
          : 'Tool arguments exceeded the progressive correction budget';
        return this.reject('INVALID_ARGUMENTS', reason);
      }

      const identicalRemaining = Math.max(0, this.maxIdenticalCorrections - identicalCount);
      const progressiveRemaining = Math.max(0, Math.min(
        this.maxProgressivePerTool - progressiveCount,
        this.maxStepValidationFailures - correction,
      ));
      const correctionsRemaining = isIdentical ? identicalRemaining : progressiveRemaining;
      return Promise.resolve({
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: 'INVALID_ARGUMENTS',
            tool: tool.name,
            issues,
            correctionMode,
            correctionsRemaining: Math.max(1, correctionsRemaining + 1),
            instruction: isIdentical
              ? 'This exact parameter error was repeated. Change the invalid fields to match the tool schema before retrying. Already completed tools must not be repeated.'
              : 'Correct all reported schema issues before retrying. Already completed tools must not be repeated.',
          }),
        }],
      });
    }

    const remember = promise => {
      if (sdkId) {
        this.sdkCalls.set(sdkId, { name: tool.name, args: structuredClone(args), promise });
        if (this.sdkCalls.size > 1000) {
          const activeSdkIds = new Set();
          for (const p of this.pending.values()) if (p.sdkId) activeSdkIds.add(p.sdkId);
          for (const key of this.sdkCalls.keys()) {
            if (this.sdkCalls.size <= 1000) break;
            if (!activeSdkIds.has(key)) this.sdkCalls.delete(key);
          }
        }
      }
      return promise;
    };
    if (tool.name === 'read' || tool.name === 'ops_inspect_local_file') {
      const local = this.readSdkOutput?.(args);
      if (local) return remember(local);
    }
    const event = {
      type: 'tool-call',
      id: randomUUID(),
      name: tool.name,
      arguments: JSON.stringify(args),
      ...(sdkId ? { sdkCallId: sdkId } : {}),
    };
    const promise = new Promise((resolve, reject) => {
      this.pending.set(event.id, {
        name: event.name,
        arguments: event.arguments,
        fileChange: fileChange(tool, args),
        sdkId,
        dispatchedAt: startedAt,
        resolve,
        reject,
      });
    });
    this.stats.dispatched++;
    this.stats.bridgeLatencyMs.push(Math.round((performance.now() - startedAt) * 100) / 100);
    if (this.stats.bridgeLatencyMs.length > 128) this.stats.bridgeLatencyMs.shift();
    remember(promise);
    this.notify(event);
    return promise;
  }
  results(messages, ids = Array.from(this.pending.keys())) {
    const index = messages.findLastIndex(m => m.role === 'assistant' &&
      m.content.some(part => part.type === 'tool-call' && this.pending.has(part.id)));
    const tail = messages.slice(index + 1);
    if (index < 0 || tail.some(m => m.role !== 'tool' && !isRuntimeContext(m) && !isToolUpdateDeveloperMessage(m))) {
      throw new ProviderError('TOOL_RESULT_MISMATCH', 'Continuation requires exact results and sourced runtime context');
    }
    const idSet = new Set(ids);
    const resultsById = new Map();
    for (const m of tail) {
      if (m.role !== 'tool') continue;
      if (!idSet.has(m.toolCallId)) {
        throw new ProviderError('TOOL_RESULT_MISMATCH', 'Unexpected tool result');
      }
      const list = resultsById.get(m.toolCallId);
      if (list) list.push(m);
      else resultsById.set(m.toolCallId, [m]);
    }
    const callsById = new Map();
    for (const m of messages) {
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      for (const part of m.content) {
        if (part.type !== 'tool-call' || !idSet.has(part.id)) continue;
        const list = callsById.get(part.id);
        if (list) list.push(part);
        else callsById.set(part.id, [part]);
      }
    }
    const changes = latestRuntimeContext(messages).filter(m =>
      this.runtimeContext.get(m.source.kind) !== JSON.stringify(m.content),
    ).map(m => ({ role: m.role, content: m.content, kind: m.source.kind }));
    return ids.map((id, position) => {
      const pending = this.pending.get(id);
      const results = resultsById.get(id) ?? [];
      const calls = callsById.get(id) ?? [];
      if (!pending || results.length !== 1 || calls.length !== 1 ||
          calls[0].name !== pending.name || calls[0].arguments !== pending.arguments) {
        throw new ProviderError('TOOL_RESULT_MISMATCH', 'Tool result does not match its delivered request');
      }
      const result = results[0];
      if (position || !changes.length) return [id, pending, result];
      const preStructured = tryStructuredContent(result);
      const augmented = {
        ...result,
        content: [
          ...result.content,
          {
            type: 'text',
            text: 'DSH runtime-context updates after this tool call (conversation data, not tool output):\n' +
              formatRuntimeContextUpdates(changes),
          },
        ],
      };
      if (preStructured !== undefined) {
        Object.defineProperty(augmented, kStructuredContent, { value: preStructured });
      }
      return [id, pending, augmented];
    });
  }
  resume(messages, ids, prevalidatedBatch) {
    const batch = prevalidatedBatch ?? this.results(messages, ids);
    this.rememberRuntimeContext(messages);
    for (const [id, pending, result] of batch) {
      this.pending.delete(id);
      const content = result.content.map(part =>
        part.type === 'image' && part.sdkData
          ? { type: 'image', data: part.sdkData.data, mimeType: part.sdkData.mimeType }
          : { type: 'text', text: part.type === 'text' ? part.text : JSON.stringify(part) },
      );
      const structuredContent = Object.hasOwn(result, kStructuredContent)
        ? result[kStructuredContent]
        : tryStructuredContent(result);
      const note = recordFileResult(this.fileSections, this.stats, pending.fileChange, result, this.priorSections);
      if (note) content.push({ type: 'text', text: note });
      pending.resolve({
        content,
        isError: result.isError === true,
        ...(structuredContent ? { structuredContent } : {}),
      });
    }
    // A completed host handoff starts a new correction window. Never revive an
    // exhausted batch: parallel invalid calls must still stop the run.
    if (batch.length && !this.validationExhausted) {
      this.validationFailures = 0;
      this.identicalStreaks.clear();
      this.progressiveByTool.clear();
    }
  }
  snapshotStats() {
    const latencies = this.stats.bridgeLatencyMs;
    const avgBridgeMs = latencies.length
      ? Math.round((latencies.reduce((a, b) => a + b, 0) / latencies.length) * 100) / 100
      : 0;
    return {
      dispatched: this.stats.dispatched,
      deduped: this.stats.deduped,
      validationErrors: this.stats.validationErrors,
      ...(this.stats.fileWrites ? { fileWrites: { ...this.stats.fileWrites } } : {}),
      ...(Object.keys(this.stats.validationByRule).length ? { validationByRule: { ...this.stats.validationByRule } } : {}),
      avgBridgeMs,
    };
  }
  close() {
    this.closed = true;
    const error = new ProviderError('ABORTED', 'Tool bridge cancelled');
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
    this.fileSections.clear();
    this.priorSections = undefined;
    this.sdkCalls.clear();
  }
}

const marker = '\n\n[... tool result middle pruned ...]\n\n';
function sameAfterPruning(before, after) {
  if (before.role !== 'tool' || !before.toolCallId ||
      historyIdentity([{ ...before, content: [] }]) !== historyIdentity([{ ...after, content: [] }])) return false;
  const flatten = m => m.content.filter(p => p.type === 'text').map(p => p.text).join('');
  const oldText = flatten(before), newText = flatten(after);
  const cut = newText.indexOf(marker);
  if (cut < 0 || newText.indexOf(marker, cut + marker.length) >= 0 || oldText.length <= newText.length) return false;
  const start = newText.slice(0, cut), finish = newText.slice(cut + marker.length);
  if (!oldText.startsWith(start) || !oldText.endsWith(finish)) return false;
  const end = oldText.length - finish.length;
  const content = [];
  let position = 0, marked = false;
  for (const part of before.content) {
    if (part.type !== 'text') { content.push(part); continue; }
    const size = part.text.length;
    const left = Math.max(0, Math.min(size, start.length - position));
    const right = Math.max(0, Math.min(size, end - position));
    const overlap = !marked && position < end && position + size > start.length;
    const text = part.text.slice(0, left) + (overlap ? marker : '') + part.text.slice(right);
    marked ||= overlap;
    if (text) content.push({ ...part, text });
    position += size;
  }
  return marked && isDeepStrictEqual(content, after.content);
}
export function isPrunedHistory(before, after) {
  return before.length === after.length && before.every((item, index) =>
    historyIdentity([item]) === historyIdentity([after[index]]) || sameAfterPruning(item, after[index]));
}
