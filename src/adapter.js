import { setTimeout as delay } from 'node:timers/promises';
import { estimateMessage, estimateSystemMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate';
import { ProviderError, findCatalogModel, resolveVariant, summarizeUsage } from './provider.js';
import { prepareImagePrompt } from './images.js';
import { buildCursorPrompt, compactRuntimeContext, extractSystemPrompt, isRemoteContext, isRuntimeContext } from './request-context.js';
import { buildCompactionPrompt, compactionMaxPromptChars, estimateCompactionTokens } from './compaction-prompt.js';
import { getSessionCalibrationFactor } from './context.js';
import { describeRunFailure, REGION_MESSAGE } from './network.js';
import { createHistoryHasher, sessionConfigIdentity } from './native.js';
import { CURSOR_SDK_VERSION } from './sdk-transport.js';
import { fileRecoveryAdvice, fileToolGuidance, recoverFilePlan } from './file-workflow.js';

function compactionImagePlaceholder(part, offloadedImageText) {
  if (part?.attachment && typeof offloadedImageText === 'function') {
    try { return { type: 'text', text: offloadedImageText(part.attachment) }; } catch {}
  }
  const ref = part?.attachment;
  const meta = [
    ref?.mediaType,
    Number.isFinite(ref?.width) && Number.isFinite(ref?.height) ? `${ref.width}x${ref.height}` : undefined,
    ref?.attachmentId,
  ].filter(Boolean).join(', ');
  return { type: 'text', text: meta ? `[image omitted during compaction: ${meta}]` : '[image omitted during compaction]' };
}

function projectCompactionMessages(messages, offloadedImageText) {
  return messages.map(m => {
    if (!Array.isArray(m?.content) || !m.content.some(p => p?.type === 'image')) return m;
    return {
      ...m,
      content: m.content.map(p => p?.type === 'image' ? compactionImagePlaceholder(p, offloadedImageText) : p),
    };
  });
}

function estimateRequestTokens(options) {
  let total = estimateToolsTokens({ tools: fileToolGuidance(options.tools ?? []) });
  for (const message of options.messages ?? []) {
    if (message?.role === 'system') continue;
    try {
      const tokens = estimateMessage(message);
      if (Number.isSafeInteger(tokens) && tokens > 0) total += tokens;
    } catch {}
  }
  const system = extractSystemPrompt(options.system, options.messages);
  if (system) {
    try {
      total += estimateSystemMessage({ role: 'system', content: [{ type: 'text', text: system }] });
    } catch {}
  }
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

function estimateRenderedInputTokens(prompt, system, tools) {
  tools = fileToolGuidance(tools);
  const text = typeof prompt === 'string' ? prompt : prompt.text;
  const imageTokens = typeof prompt === 'string' ? 0 : (prompt.images?.length ?? 0) * 256;
  const toolTokens = tools.length
    ? Math.max(estimateToolsTokens({ tools }), estimateCompactionTokens(JSON.stringify(tools)))
    : 0;
  return estimateCompactionTokens(text) + estimateCompactionTokens(system) + imageTokens + toolTokens;
}

function parameters(model) {
  const grouped = new Map();
  for (const p of model?.parameters ?? []) grouped.set(p.id, { ...p, values: [...(p.values ?? [])] });
  for (const variant of model?.variants ?? []) for (const pair of variant.params) {
    const p = grouped.get(pair.id) ?? { id: pair.id, values: [] };
    if (!p.values.some(v => v.value === pair.value)) p.values.push({ value: pair.value, displayName: pair.value });
    grouped.set(pair.id, p);
  }
  return Array.from(grouped.values());
}

function reasoningFromDefs(definitions) {
  for (const id of ['reasoning_effort', 'effort', 'reasoning', 'thinking']) {
    const definition = definitions.find(p => p.id === id && p.values.length);
    if (definition) return definition;
  }
}

function reasoning(entry) {
  return reasoningFromDefs(parameters(entry));
}

function defaultVariantOf(entry) {
  return (entry?.variants ?? []).find(v => v.isDefault);
}

function contextChoicesFromDefs(definitions) {
  const definition = definitions.find(p => p.id === 'context');
  return (definition?.values ?? []).flatMap(item => {
    const m = /^(\d+(?:\.\d+)?)([km])?$/i.exec(item.value);
    const tokens = m ? Number(m[1]) * ({ k: 1000, m: 1000000 }[m[2]?.toLowerCase()] ?? 1) : NaN;
    return Number.isSafeInteger(tokens) && tokens > 0 ? [{ value: item.value, tokens }] : [];
  }).sort((a, b) => a.tokens - b.tokens);
}

export function contextChoices(entry) {
  return contextChoicesFromDefs(parameters(entry));
}

const catalogIndexCache = new WeakMap();

// Only the account pool owns these snapshots and merged catalogs. Other callers
// can edit their catalogs, including nested variants in a frozen array.
export function preparePoolCatalog(models) {
  if (catalogIndexCache.has(models)) return models;
  const seen = new WeakSet();
  function freeze(value) {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  freeze(models);
  catalogIndexCache.set(models, { index: undefined });
  return models;
}

function getCatalogIndex(models) {
  if (!Array.isArray(models)) return null;
  const cached = catalogIndexCache.get(models);
  if (cached?.index) return cached.index;
  const normalizedCatalog = new Array(models.length);
  const byId = new Map();
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    const defs = parameters(m);
    const contexts = contextChoicesFromDefs(defs);
    const reasoningDef = reasoningFromDefs(defs);
    const defaultVariant = defaultVariantOf(m);
    const fastOption = defs.find(p => p.id === 'fast');
    const canFast = ['true', 'false'].every(v => fastOption?.values.some(item => item.value === v));
    const variantParamIds = new Set((m?.variants ?? []).flatMap(v => v.params.map(p => p.id)));
    normalizedCatalog[i] = {
      ...m,
      parameters: defs.map(p => ({ id: p.id, values: p.values.map(v => v.value) })),
    };
    byId.set(m.id, { entry: m, defs, contexts, reasoningDef, defaultVariant, canFast, variantParamIds });
  }
  const index = { catalog: normalizedCatalog, byId };
  if (cached) cached.index = index;
  return index;
}

export function catalogMetadata(model) {
  const defs = parameters(model);
  const control = reasoningFromDefs(defs);
  const defaultVariant = defaultVariantOf(model);
  const defaultEffort = control ? defaultVariant?.params?.find(p => p.id === control.id)?.value : undefined;
  const fastDef = defs.find(p => p.id === 'fast');
  const canFast = ['true', 'false'].every(v => fastDef?.values.some(item => item.value === v));
  const hasMaxMode = (model?.variants ?? []).some(v => v.isMaxMode);
  const aliases = Array.isArray(model?.aliases) && model.aliases.length ? [...model.aliases] : undefined;
  return {
    id: model.id,
    name: model.displayName ?? model.id,
    maxContext: contextChoicesFromDefs(defs).at(-1)?.tokens ?? null,
    reasoning: control ? {
      id: control.id,
      ...(defaultEffort ? { defaultEffort } : {}),
      values: control.values.map(value => ({ id: value.value, name: value.displayName ?? value.value })),
    } : null,
    ...(aliases ? { aliases } : {}),
    ...(canFast ? { fastSupported: true } : {}),
    ...(hasMaxMode ? { maxModeSupported: true } : {}),
  };
}

export function modelSelection(identifier, models, effort, fast, budget, customParams, explicitMaxMode) {
  const index = getCatalogIndex(models);
  const catalog = index ? index.catalog : [];
  const parsed = resolveVariant(identifier, catalog);
  const meta = index?.byId.get(parsed.id);
  const entry = meta?.entry ?? models.find(m => m.id === parsed.id);
  const explicitParams = parsed.parameters;
  const params = { ...explicitParams };
  const defs = meta ? meta.defs : parameters(entry);
  const defaultVariant = meta ? meta.defaultVariant : defaultVariantOf(entry);

  // Apply configured arbitrary default params (without overriding explicit @param assignments).
  if (customParams && typeof customParams === 'object') {
    for (const [key, rawValue] of Object.entries(customParams)) {
      if (rawValue === undefined || rawValue === null || Object.hasOwn(explicitParams, key)) continue;
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      const value = String(rawValue);
      const def = defs.find(p => p.id === key);
      if (!def || !def.values.some(item => item.value === value)) {
        throw new ProviderError('INVALID_PARAMETER', 'Unknown or invalid configured model parameter: ' + key);
      }
      params[key] = value;
    }
  }

  const canFast = meta ? meta.canFast : ['true', 'false'].every(v => defs.find(p => p.id === 'fast')?.values.some(item => item.value === v));
  if (fast && !canFast) throw new ProviderError('INVALID_PARAMETER', 'Fast mode is not offered by this model');
  if (canFast) {
    if (fast !== undefined) {
      params.fast = String(Boolean(fast));
    } else if (params.fast === undefined) {
      const defaultFast = defaultVariant?.params?.find(p => p.id === 'fast')?.value;
      params.fast = defaultFast === 'true' ? 'true' : 'false';
    }
  }

  const requestedMaxMode = explicitMaxMode ?? parsed.maxMode;
  const contexts = meta ? meta.contexts : contextChoicesFromDefs(defs);
  if (contexts.length && !Object.hasOwn(explicitParams, 'context') && (budget !== undefined || !params.context)) {
    const nonMaxContexts = requestedMaxMode === false && (entry.variants?.length ?? 0) > 0
      ? contexts.filter(c => entry.variants.some(v => !v.isMaxMode && v.params.some(p => p.id === 'context' && p.value === c.value)))
      : contexts;
    const pool = nonMaxContexts.length ? nonMaxContexts : contexts;
    const choice = budget === undefined ? pool.at(-1) : (pool.find(c => c.tokens >= budget) ?? pool.at(-1));
    if (!choice) throw new ProviderError('INVALID_PARAMETER', 'Configured context exceeds model capacity');
    params.context = choice.value;
  }

  if (effort !== undefined) {
    const parameter = meta ? meta.reasoningDef : reasoningFromDefs(defs);
    if (!parameter) throw new ProviderError('INVALID_PARAMETER', 'Model has no reasoning control');
    if (explicitParams[parameter.id] && explicitParams[parameter.id] !== effort) {
      throw new ProviderError('INVALID_PARAMETER', 'Conflicting reasoning settings');
    }
    params[parameter.id] = effort;
    resolveVariant(parsed.id + '@' + Object.entries(params).map(([k, v]) => k + '=' + v).join(','), catalog);
  }

  const variantParamIds = meta ? meta.variantParamIds : new Set((entry.variants ?? []).flatMap(v => v.params.map(p => p.id)));
  const relevantParams = Object.entries(params).filter(([key]) => variantParamIds.has(key));
  const compatible = relevantParams.length
    ? (entry.variants ?? []).filter(v =>
        relevantParams.every(([key, value]) => v.params.some(p => p.id === key && p.value === value)))
    : [];
  const requiresMaxMode = compatible.length > 0 && compatible.every(v => v.isMaxMode);
  if (requestedMaxMode === false && requiresMaxMode) {
    throw new ProviderError('INVALID_PARAMETER', 'Selected model variant requires Max Mode');
  }
  const maxMode = requiresMaxMode || requestedMaxMode === true;

  return {
    id: parsed.id,
    params: Object.entries(params).map(([id, value]) => ({ id, value })),
    ...(maxMode ? { maxMode: true } : {}),
  };
}

const configured = (profile, id, canonicalId) =>
  profile.models?.find(m => typeof m === 'object' && m.id === id) ??
  profile.models?.find(m => typeof m === 'object' && m.id === id.split('@')[0]) ??
  (canonicalId ? profile.models?.find(m => typeof m === 'object' && m.id === canonicalId) : undefined);

const displayName = value => /^Cursor(?:\s|$)/i.test(value) ? value : 'Cursor ' + value;

export function configuredSelection(id, models, profile, effort) {
  const baseRequested = id.split('@')[0];
  const found = findCatalogModel(baseRequested, models);
  const custom = configured(profile, id, found?.model.id);
  const budget = custom?.contextWindow ?? profile.contextWindow;
  const selection = modelSelection(id, models, effort, custom?.fast, budget, custom?.params, custom?.maxMode);
  const meta = catalogIndexCache.get(models)?.index?.byId.get(selection.id);
  const entry = meta?.entry ?? models.find(model => model.id === selection.id);
  const context = selection.params.find(parameter => parameter.id === 'context')?.value;
  const choices = meta ? meta.contexts : contextChoices(entry);
  const maxCatalogContext = choices.at(-1)?.tokens ?? null;
  const selectedContextTokens = choices.find(choice => choice.value === context)?.tokens;
  const capacity = selectedContextTokens !== undefined && budget !== undefined
    ? Math.min(budget, selectedContextTokens)
    : (selectedContextTokens ?? budget);
  const aliased = Boolean(found?.aliased);
  return { selection, entry, custom, capacity, maxCatalogContext, aliased, budget, selectedContextTokens };
}

const accountFailureCodes = new Set(['CURSOR_RATE_LIMITED', 'CURSOR_AUTH_FAILED']);
const fileInterruptionCodes = new Set([
  'CURSOR_RETRY_EXHAUSTED', 'CURSOR_CONNECTION_STALLED', 'CURSOR_CONNECTION_RESET',
  'CURSOR_CONNECTION_UNAVAILABLE', 'CURSOR_NETWORK_TIMEOUT', 'TIMEOUT', 'CONTINUATION_TIMEOUT',
  'CURSOR_SERVICE_FAILED', 'SDK_RUN_FAILED',
]);

function fileInterruptionHint(code, cause, progress) {
  if (!progress || !fileInterruptionCodes.has(code === 'CONTINUATION_FAILED' ? cause : code)) return '';
  const count = progress.confirmed;
  const confirmed = Number.isSafeInteger(count) && count > 0 ? '本轮 DSH 已确认 ' + count + ' 次写入或编辑成功。' : '';
  const stage = progress.pending > 0 ? '文件工具参数生成期间请求中断。'
    : progress.dispatched > progress.confirmed + progress.failed ? '部分文件操作结果尚未确认。'
    : confirmed ? '文件操作后的模型响应中断。' : '';
  if (!stage) return '';
  return stage + confirmed + '继续时请先核对当前文件，按模块补齐缺失内容，避免重复覆盖。';
}
const stepOneTransientCodes = new Set([
  'CURSOR_SERVICE_FAILED', 'CURSOR_NETWORK_TIMEOUT', 'CURSOR_CONNECTION_RESET',
  'CURSOR_CONNECTION_UNAVAILABLE', 'CURSOR_CONNECTION_STALLED', 'CURSOR_RESUME_FAILED', 'ACCOUNT_ROUTE_CHANGED',
]);
const nonContinuableContinuationCauses = new Set([
  'INVALID_ARGUMENTS', 'CURSOR_AUTH_FAILED', 'CURSOR_CONTEXT_TOO_LONG', 'CONTEXT_WINDOW_EXCEEDED',
  'CURSOR_MAX_MODE_REQUIRED', 'NATIVE_TOOL_BLOCKED', 'SYSTEM_PROMPT_REJECTED', 'MISSING_CREDENTIAL',
  'INVALID_MODEL', 'UNKNOWN_MODEL', 'INVALID_PARAMETER',
  'TOOL_CALL_ID_CONFLICT', 'INVALID_TOOL_SCHEMA', 'ABORTED',
]);
const dshCodeMap = {
  CURSOR_RATE_LIMITED: 'RATE_LIMIT',
  CURSOR_CONTEXT_TOO_LONG: 'CONTEXT_WINDOW_EXCEEDED',
  TIMEOUT: 'TIMEOUT',
  CURSOR_NETWORK_TIMEOUT: 'TIMEOUT',
  CONTINUATION_TIMEOUT: 'TIMEOUT',
  CURSOR_CONNECTION_RESET: 'TRANSPORT',
  CURSOR_CONNECTION_UNAVAILABLE: 'TRANSPORT',
  CURSOR_RESUME_FAILED: 'TRANSPORT',
  ACCOUNT_ROUTE_CHANGED: 'TRANSPORT',
  CURSOR_CONNECTION_STALLED: 'STREAM_CLOSED',
  CURSOR_RETRY_EXHAUSTED: 'STREAM_CLOSED',
  CURSOR_SERVICE_FAILED: 'SERVER',
  CURSOR_CONTENT_POLICY: 'SERVER',
  CURSOR_SDK_ERROR: 'SERVER',
  SDK_RUN_FAILED: 'SERVER',
  CONTINUATION_IDENTITY_MISMATCH: 'TRANSPORT',
  CONTINUATION_UNAVAILABLE: 'TRANSPORT',
  NATIVE_REUSE_UNAVAILABLE: 'TRANSPORT',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
};

export function toDshFailure(code, message, causeCode) {
  // DSH uses the terminal code for both automatic and manual retry eligibility.
  if (code === 'CURSOR_REGION_RESTRICTED' || (code === 'CONTINUATION_FAILED' && causeCode === 'CURSOR_REGION_RESTRICTED')) {
    return { code: 'CURSOR_REGION_RESTRICTED', message: REGION_MESSAGE +
      (code === 'CONTINUATION_FAILED' ? '工具结果已提交，未重复执行。' : '') };
  }
  let mapped = dshCodeMap[code];
  if (!mapped && code === 'CONTINUATION_FAILED') {
    if (causeCode && nonContinuableContinuationCauses.has(causeCode)) {
      mapped = (causeCode === 'CURSOR_CONTEXT_TOO_LONG' || causeCode === 'CONTEXT_WINDOW_EXCEEDED')
        ? 'CONTEXT_WINDOW_EXCEEDED'
        : 'CONTINUATION_FAILED';
    } else {
      mapped = (causeCode && dshCodeMap[causeCode]) || 'SERVER';
    }
  }
  const finalCode = mapped ?? code;
  const preserved = finalCode !== code && !message.includes(code) ? `${message} (${code})` : message;
  return { code: finalCode, message: preserved };
}

const supportedContentTypes = new Set([
  'text', 'reasoning', 'tool-call', 'image', 'file', 'tool-addition', 'tool-removal',
]);

export function defineAdapter(dependencies) {
  const {
    LlmAdapter, LlmError, profile, credential, transport, routeAccount, preferredRoute, directTransport,
    poolModels, validate, attachments = () => undefined, offloadedImageText,
    reportAccountFailure, failoverAccount, plannedAccount, canonicalModelId, retryDelayMs = 1500,
  } = dependencies;
  return class CursorIntegrationAdapter extends LlmAdapter {
    providerInfo() { return { id: 'cursor', name: 'Cursor' }; }
    providerRetryPolicy() {
      return {
        mode: 'normal',
        maxRetries: 0,
        retryableCodes: ['EMPTY_RESPONSE'],
        initialDelayMs: 500,
        maxDelayMs: 10000,
        jitterRatio: 0.1,
      };
    }
    async account(signal) {
      try { return poolModels ? await poolModels(signal) : await transport.catalog(await credential(), signal); }
      catch (error) {
        if (LlmError && error instanceof ProviderError) throw new LlmError(error.message, error.code);
        throw error;
      }
    }
    async listModels() {
      const models = await this.account();
      const selected = profile().models ?? models.map(m => m.id);
      return selected.filter(m => !(m.id ?? m).includes('@')).flatMap(value => {
        const row = typeof value === 'string' ? { id: value } : value;
        const found = findCatalogModel(row.id, models);
        if (!found) return [];
        const model = found.model;
        try {
          modelSelection(row.id, models, undefined, row.fast, row.contextWindow ?? profile().contextWindow, row.params, row.maxMode);
        } catch {
          return [];
        }
        return [{
          provider: 'cursor',
          id: row.id,
          name: row.name || displayName(model.displayName || row.id),
          ...(row.inputModalities ? { inputModalities: [...row.inputModalities] } : {}),
        }];
      });
    }
    async resolveModel(provider, id, signal) {
      const supportsSelection = catalog => {
        try { configuredSelection(id, catalog, profile()); return true; }
        catch { return false; }
      };
      const route = await routeAccount?.(id, signal, undefined, true, undefined, { supportsSelection });
      const models = route ? route.models ?? await transport.catalog(route.key, signal) : await this.account(signal);
      route?.assertCurrent?.();
      const { entry, custom, capacity } = configuredSelection(id, models, profile());
      const control = reasoning(entry);
      const efforts = control?.values;
      const defaultEffort = control ? defaultVariantOf(entry)?.params?.find(p => p.id === control.id)?.value : undefined;
      return {
        provider,
        id,
        name: custom?.name || displayName(entry.displayName || id),
        ...(custom?.inputModalities ? { inputModalities: [...custom.inputModalities] } : {}),
        ...(capacity ? { context: { contextWindow: capacity } } : {}),
        ...(efforts?.length ? {
          reasoning: {
            efforts: efforts.map(v => ({ id: v.value, name: v.displayName ?? v.value })),
            ...(defaultEffort && efforts.some(v => v.value === defaultEffort) ? { defaultEffort } : {}),
          },
        } : {}),
      };
    }
    async *stream(options) {
      const attempts = [];
      let diagnostics = { timings: {} }, usage = [];
      const started = performance.now();
      let attemptStarted = started, active, index = 0, content = false, tools = 0;
      const timed = async (name, action) => {
        const begin = performance.now();
        try { return await action(); } finally { diagnostics.timings[name] = Math.round(performance.now() - begin); }
      };
      function* flush() {
        if (active) yield { type: 'block-end', index: active.index, block: { type: active.type, text: active.text } };
        active = undefined;
      }
      function* append(event) {
        if (event.type === 'tool-call') {
          yield* flush();
          const at = index++;
          yield { type: 'block-start', index: at, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: at, id: event.id, name: event.name, argumentsDelta: event.arguments };
          yield {
            type: 'block-end',
            index: at,
            block: { type: 'tool-call', id: event.id, name: event.name, arguments: event.arguments },
          };
          tools++; content = true;
        } else if (event.text) {
          if (active?.type !== event.type) {
            yield* flush(); active = { type: event.type, index: index++, text: '' };
            yield { type: 'block-start', index: active.index, blockType: active.type };
          }
          active.text += event.text; content = true;
          yield { type: event.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: active.index, text: event.text };
        }
      }
      const addDegradation = (kind, detail) => {
        diagnostics.degradations ??= [];
        if (!diagnostics.degradations.some(d => d.kind === kind && d.detail === detail)) {
          diagnostics.degradations.push({ kind, ...(detail !== undefined ? { detail } : {}) });
        }
      };
      const response = () => ({
        protocol: 'cursor-native-v1',
        usageFormat: 'cursor-exclusive-v1',
        sdkVersion: CURSOR_SDK_VERSION,
        ...(diagnostics.usageUnavailable ? { usageUnavailable: true } : {}),
        accountRef: diagnostics.accountRef,
        networkRoute: diagnostics.networkRoute,
        ...(diagnostics.path ? { runtimePath: diagnostics.path } : {}),
        ...(diagnostics.lifecycle ? { lifecycle: diagnostics.lifecycle } : {}),
        ...(diagnostics.modelResolution ? { model: diagnostics.modelResolution } : {}),
        ...(diagnostics.sdkContext ? { sdkContext: diagnostics.sdkContext } : {}),
        ...(diagnostics.degradations?.length ? { degradations: diagnostics.degradations } : {}),
        ...(diagnostics.continuation ? { continuation: diagnostics.continuation } : {}),
        attempts: [...attempts, diagnostics],
      });
      try {
        const summary = options.purpose === 'compaction';
        const auxiliary = Boolean(options.purpose);
        if (options.temperature !== undefined || options.stop !== undefined || (!auxiliary && options.maxTokens !== undefined)) {
          throw new ProviderError('UNSUPPORTED_CONTROL', 'Unsupported generation control');
        }
        for (const m of options.messages) for (const part of m.content) {
          if (!supportedContentTypes.has(part.type)) throw new ProviderError('UNSUPPORTED_CONTENT', 'Unsupported content');
        }
        const previousIndex = options.messages.findLastIndex(m => m.role === 'assistant');
        const previous = options.messages[previousIndex]?.source?.replayState?.response;
        const newInput = options.messages.slice(previousIndex + 1).some(m => m.role === 'user' && !isRuntimeContext(m));
        const continuation = !auxiliary && !newInput && previous?.protocol === 'cursor-native-v1' ? previous.continuation : undefined;
        const pinned = continuation && previous.accountRef;
        const sessionId = options.sessionId;
        options.signal?.throwIfAborted();
        let sessionEpoch;
        if (!continuation && !auxiliary && sessionId && transport.syncSessionEpoch) {
          // Order turns before image, credential, and catalog reads. All attempts
          // of the same request retain this epoch.
          sessionEpoch = Math.max(transport.getSessionEpoch?.(sessionId) ?? 0, directTransport?.getSessionEpoch?.(sessionId) ?? 0) + 1;
          transport.syncSessionEpoch(sessionId, sessionEpoch);
          directTransport?.syncSessionEpoch?.(sessionId, sessionEpoch);
        }
        const assertRequestCurrent = () => {
          options.signal?.throwIfAborted();
          transport.assertCurrentEpoch?.(sessionId, sessionEpoch);
          directTransport?.assertCurrentEpoch?.(sessionId, sessionEpoch);
        };
        const compactedMessages = compactRuntimeContext(options.messages);
        const compactedPreviousIndex = compactedMessages.findLastIndex(m => m.role === 'assistant');
        const eagerFromIndex = !summary && (continuation || (!auxiliary && options.sessionId && previous?.accountRef))
          ? Math.max(0, compactedPreviousIndex + 1)
          : 0;
        const prepared = summary
          ? null
          : await timed('prepareMs', () => prepareImagePrompt({ ...options, messages: compactedMessages }, {
              attachments: attachments(), offloadedImageText,
            }, { eagerFromIndex }));
        const projected = prepared ?? { images: [], messages: projectCompactionMessages(compactedMessages, offloadedImageText) };
        assertRequestCurrent();
        const requestTools = options.tools ?? [];
        const messages = prepared ? prepared.transportMessages : projected.messages;
        const filePlan = !auxiliary && !continuation && recoverFilePlan(messages, requestTools);
        const historyHasher = !auxiliary ? createHistoryHasher(messages) : undefined;
        let cachedRequestEstimatedTokens;
        let hasRequestEstimatedTokens = false;
        const getRequestEstimatedTokens = () => {
          if (auxiliary) return undefined;
          if (!hasRequestEstimatedTokens) {
            hasRequestEstimatedTokens = true;
            cachedRequestEstimatedTokens = estimateRequestTokens({ ...options, messages: projected.messages });
          }
          return cachedRequestEstimatedTokens;
        };
        const supportsSelection = catalog => {
          try { configuredSelection(options.model, catalog, profile(), options.reasoningEffort); return true; }
          catch { return false; }
        };
        const routing = { supportsSelection, assertRequestCurrent };
        let overrideAccount;
        let reuseMissRerouted = false;
        let compactionPromptCap;
        let attempt = 0;
        while (attempt < 2) {
          attemptStarted = attempt === 0 && !reuseMissRerouted ? started : performance.now();
          usage = [];
          try {
            assertRequestCurrent();
            let binding = !continuation && !auxiliary && !overrideAccount ? routing : undefined;
            let reuseKind = null;
            let prevChannel;
            let otherPrevChannel;
            if (!continuation && !auxiliary && !overrideAccount && options.sessionId && previous?.accountRef) {
              const prevRef = previous.accountRef;
              if (reuseMissRerouted) {
                binding = { ...routing, sessionAccountRef: prevRef, nativeReusable: false };
              } else {
                const baseModelId = canonicalModelId ? canonicalModelId(options.model) : options.model.split('@')[0];
                const prevRoute = preferredRoute?.(prevRef, options.model) ?? previous.networkRoute ?? 'proxy';
                prevChannel = prevRoute === 'direct' && directTransport ? directTransport : transport;
                otherPrevChannel = directTransport ? (prevChannel === transport ? directTransport : transport) : undefined;
                const probe = {
                  accountRef: prevRef,
                  baseModelId,
                  configIdentity: sessionConfigIdentity({
                    model: { id: baseModelId },
                    tools: requestTools,
                    system: options.system,
                    messages,
                    sessionId: options.sessionId,
                    purpose: options.purpose,
                  }),
                  messages,
                  ...(historyHasher ? { historyHasher } : {}),
                  images: projected.images,
                  peerTransport: otherPrevChannel,
                  allowExactLength: false,
                  requireAccountMatch: true,
                  excludeContinuation: true,
                };
                reuseKind = prevChannel?.hasReusableNativeState?.(options.sessionId, probe) ?? null;
                binding = { ...routing, sessionAccountRef: prevRef, nativeReusable: Boolean(reuseKind) };
              }
            }
            const account = overrideAccount ?? (routeAccount && !(continuation && !pinned)
              ? await timed('poolMs', () => routeAccount(options.model, options.signal, pinned, false, options.purpose ? undefined : options.sessionId, binding))
              : undefined);
            overrideAccount = undefined;
            const defaultBestRef = !continuation && !auxiliary && binding?.nativeReusable && plannedAccount
              ? plannedAccount(options.model, { supportsSelection })
              : undefined;
            const predictedNativeReuse = Boolean(
              binding?.nativeReusable &&
              account?.ref &&
              account.ref === binding.sessionAccountRef,
            );
            const requireNativeReuse = Boolean(
              predictedNativeReuse &&
              defaultBestRef &&
              account.ref !== defaultBestRef,
            );
            const apiKey = account?.key ?? await timed('credentialMs', credential);
            diagnostics.accountRef = account?.ref;
            const assertRouteCurrent = () => {
              assertRequestCurrent();
              account?.assertCurrent?.();
            };
            assertRouteCurrent();
            diagnostics.networkRoute = continuation ? previous.networkRoute ?? 'proxy' : preferredRoute?.(account?.ref, options.model) ?? 'proxy';
            const channel = diagnostics.networkRoute === 'direct' && directTransport ? directTransport : transport;
            const otherChannel = directTransport ? (channel === transport ? directTransport : transport) : undefined;
            if (!continuation && !auxiliary && options.sessionId && reuseKind === 'peer_idle' && otherChannel && account?.ref === previous?.accountRef) {
              // Release the peer idle agent so its disk checkpoint can be claimed on the new route.
              await otherChannel.releaseIdleSession?.(options.sessionId, { signal: options.signal });
              assertRouteCurrent();
            }
            const catalog = account?.models ?? await timed('catalogMs', () => transport.catalog(apiKey, options.signal));
            assertRouteCurrent();
            const resolved = configuredSelection(options.model, catalog, profile(), options.reasoningEffort);
            const { selection, capacity, maxCatalogContext, aliased, budget } = resolved;
            if (sessionEpoch !== undefined && otherChannel) {
              await otherChannel.abortSessionContinuations?.(sessionId, {
                signal: options.signal,
                beforeEpoch: sessionEpoch,
              });
              assertRouteCurrent();
            }

            diagnostics.modelResolution = {
              requested: options.model,
              id: selection.id,
              params: selection.params,
              maxMode: Boolean(selection.maxMode),
              ...(aliased ? { aliased: true } : {}),
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(capacity ? { contextWindow: capacity } : {}),
              ...(maxCatalogContext ? { catalogMaxContext: maxCatalogContext } : {}),
            };
            if (budget !== undefined && maxCatalogContext !== null && budget !== maxCatalogContext) {
              addDegradation('context_window_capped', budget < maxCatalogContext ? `${budget}<${maxCatalogContext}` : `${maxCatalogContext}<${budget}`);
            }
            if (options.maxTokens !== undefined && auxiliary) {
              addDegradation('max_tokens_prompt_guidance', String(options.maxTokens));
            }
            let accountSwitchMeta;
            if (!continuation && previous?.accountRef && diagnostics.accountRef && previous.accountRef !== diagnostics.accountRef) {
              const reason = attempt > 0 ? 'failover' : 'pool_or_manual';
              diagnostics.accountSwitch = { reason, changed: true };
              accountSwitchMeta = { reason, fromAccount: previous.accountRef, toAccount: diagnostics.accountRef };
            }

            let renderedPrompt;
            const prompt = () => {
              if (renderedPrompt !== undefined) return renderedPrompt;
              let text;
              if (summary) {
                const built = buildCompactionPrompt({
                  messages: projected.messages,
                  maxTokens: options.maxTokens,
                  contextWindow: capacity,
                  ...(compactionPromptCap !== undefined ? { maxPromptChars: compactionPromptCap } : {}),
                });
                diagnostics.compaction = { requestedMaxTokens: options.maxTokens, limitMode: 'prompt-guidance', ...built.stats };
                text = built.text;
              } else {
                const base = buildCursorPrompt({
                  messages: projected.messages,
                  system: options.system,
                  includeSystem: !channel.replaceSystemPrompt,
                  fileRecovery: filePlan ? fileRecoveryAdvice : undefined,
                  hasImages: projected.images.length > 0,
                  remote: isRemoteContext(options.system, projected.messages),
                });
                text = auxiliary && options.maxTokens !== undefined
                  ? `Keep your response concise (approximately fewer than ${options.maxTokens} tokens).\n${base}`
                  : base;
              }
              renderedPrompt = !summary && projected.images.length ? { text, images: projected.images } : text;
              return renderedPrompt;
            };
            const checkSemanticRebuildBudget = !auxiliary && capacity > 0
              ? (reasonCode, finalPrompt = prompt(), tools = requestTools) => {
                  const baseEst = tools === requestTools
                    ? (getRequestEstimatedTokens() ?? 0)
                    : (estimateRequestTokens({ ...options, messages: projected.messages, tools }) ?? 0);
                  const factor = Math.max(1.0, getSessionCalibrationFactor(sessionId));
                  const sdkSystem = channel.replaceSystemPrompt && extractSystemPrompt(options.system, projected.messages);
                  const projectedTokens = Math.max(
                    Math.round(baseEst * factor),
                    estimateRenderedInputTokens(finalPrompt, sdkSystem, tools),
                  );
                  const reserve = Math.min(4096, Math.floor(capacity / 2), Math.max(512, Math.floor(capacity * 0.1)));
                  if (projectedTokens > capacity - reserve) {
                    addDegradation('semantic_rebuild_budget_exceeded', `${projectedTokens}>${capacity}:${reasonCode}`);
                    throw new ProviderError(
                      'CURSOR_CONTEXT_TOO_LONG',
                      `Semantic rebuild estimated ${projectedTokens} tokens exceeds target model context window (${capacity})`,
                      ['semantic_rebuild_budget_exceeded', reasonCode],
                    );
                  }
                }
              : undefined;

            if (!channel.lazyPrompt && prepared) {
              await prepared.resolveAll(options.signal);
              assertRouteCurrent();
            }
            const request = {
              apiKey,
              model: selection,
              prompt: channel.lazyPrompt ? prompt : prompt(),
              images: projected.images,
              ...(prepared ? { resolveAllImages: signal => prepared.resolveAll(signal) } : {}),
              ...(historyHasher ? { historyHasher } : {}),
              ...(filePlan ? { fileRecovery: fileRecoveryAdvice, filePlan } : {}),
              signal: options.signal,
              tools: auxiliary ? [] : requestTools,
              validate,
              continuation,
              messages,
              sessionId: options.sessionId,
              purpose: options.purpose,
              system: options.system,
              assertRouteCurrent,
              ...(sessionEpoch !== undefined ? { sessionEpoch } : {}),
              ...(requireNativeReuse ? { requireNativeReuse: true } : {}),
              ...(checkSemanticRebuildBudget ? { checkSemanticRebuildBudget } : {}),
              diagnosticsMeta: {
                attemptStarted,
                adapterReadyAt: performance.now(),
                model: selection.id,
                reasoningEffort: options.reasoningEffort,
                maxMode: Boolean(selection.maxMode),
                contextWindow: capacity,
                catalogMaxContext: maxCatalogContext ?? undefined,
                accountRef: diagnostics.accountRef,
                ...(diagnostics.degradations?.length ? { degradations: [...diagnostics.degradations] } : {}),
                ...(accountSwitchMeta ? { accountSwitch: accountSwitchMeta } : {}),
              },
            };

            let sdkSummaryClearedPrompt = false;
            for await (const event of channel.stream(request)) {
              if (['text', 'reasoning', 'tool-call'].includes(event.type)) yield* append(event);
              if (event.type === 'usage') usage.push(event.billing);
              if (event.type === 'usage-unavailable') {
                diagnostics.usageUnavailable = true;
                addDegradation('usage_unavailable');
              }
              if (event.type === 'path') diagnostics.path = event.label;
              if (event.type === 'lifecycle') {
                diagnostics.lifecycle = {
                  action: event.action,
                  recoveryMode: event.recoveryMode,
                  reasonCode: event.reasonCode,
                  ...(event.updatedTools ? { updatedTools: true } : {}),
                  ...(event.updatedModel ? { updatedModel: true } : {}),
                  ...(event.updatedWorkspace ? { updatedWorkspace: true } : {}),
                  ...(event.hasImages ? { hasImages: true } : {}),
                };
              }
              if (event.type === 'model-call-usage' && event.context) {
                sdkSummaryClearedPrompt = false;
                diagnostics.sdkContext = {
                  ...(diagnostics.sdkContext ?? {}),
                  ...event.context,
                  ...(event.modelCallId ? { modelCallId: event.modelCallId } : {}),
                  modelCallCount: (diagnostics.sdkContext?.modelCallCount ?? 0) + 1,
                };
              }
              if (event.type === 'sdk-summary') {
                if (event.status === 'completed') {
                  sdkSummaryClearedPrompt = true;
                  const nextCtx = { ...(diagnostics.sdkContext ?? {}) };
                  delete nextCtx.promptTokens;
                  delete nextCtx.uncachedInputTokens;
                  delete nextCtx.outputTokens;
                  delete nextCtx.cacheReadTokens;
                  delete nextCtx.cacheWriteTokens;
                  delete nextCtx.reasoningTokens;
                  delete nextCtx.modelCallId;
                  nextCtx.sdkSummaries = (nextCtx.sdkSummaries ?? 0) + 1;
                  nextCtx.sdkSummarized = true;
                  if (event.fallback) nextCtx.sdkSummaryFallbacks = (nextCtx.sdkSummaryFallbacks ?? 0) + 1;
                  diagnostics.sdkContext = nextCtx;
                }
              }
              if (event.type === 'tool-batch') {
                diagnostics.toolBatches ??= [];
                if (diagnostics.toolBatches.length < 16) {
                  diagnostics.toolBatches.push({ count: event.count, expected: event.expected, coalesceMs: event.coalesceMs });
                }
              }
              if (event.type === 'continuation') diagnostics.continuation = event.token;
              if (event.type === 'diagnostic') {
                diagnostics.upstream = event.summary;
                const summaryCtx = event.summary?.sdkContext;
                if (summaryCtx) {
                  const nextCtx = { ...(diagnostics.sdkContext ?? {}) };
                  if (!sdkSummaryClearedPrompt && Number.isSafeInteger(summaryCtx.promptTokens)) {
                    nextCtx.promptTokens = summaryCtx.promptTokens;
                    if (Number.isSafeInteger(summaryCtx.uncachedInputTokens)) nextCtx.uncachedInputTokens = summaryCtx.uncachedInputTokens;
                    if (Number.isSafeInteger(summaryCtx.outputTokens)) nextCtx.outputTokens = summaryCtx.outputTokens;
                    if (Number.isSafeInteger(summaryCtx.cacheReadTokens)) nextCtx.cacheReadTokens = summaryCtx.cacheReadTokens;
                    if (Number.isSafeInteger(summaryCtx.cacheWriteTokens)) nextCtx.cacheWriteTokens = summaryCtx.cacheWriteTokens;
                    if (Number.isSafeInteger(summaryCtx.reasoningTokens)) nextCtx.reasoningTokens = summaryCtx.reasoningTokens;
                    if (typeof summaryCtx.modelCallId === 'string' && summaryCtx.modelCallId) nextCtx.modelCallId = summaryCtx.modelCallId;
                  }
                  if (summaryCtx.sdkSummarized) nextCtx.sdkSummarized = true;
                  if (Number.isSafeInteger(summaryCtx.modelCallCount) && summaryCtx.modelCallCount > (nextCtx.modelCallCount ?? 0)) {
                    nextCtx.modelCallCount = summaryCtx.modelCallCount;
                  }
                  if (Object.keys(nextCtx).length) diagnostics.sdkContext = nextCtx;
                }
              }
              if (event.type === 'timing') {
                diagnostics.timings.transport ??= {};
                diagnostics.timings.transport[event.stage] = event.ms;
              }
              if (event.type === 'validation-error') {
                diagnostics.validationErrors ??= [];
                if (diagnostics.validationErrors.length < 8) diagnostics.validationErrors.push({
                  tool: event.tool, issues: event.issues, correction: event.correction,
                  ...(event.correctionMode ? { correctionMode: event.correctionMode } : {}),
                });
              }
            }
            yield* flush();
            if (!content) throw new ProviderError('EMPTY_RESPONSE', 'Cursor returned no content');
            if (!auxiliary && !continuation && diagnostics.sdkContext &&
              Number.isSafeInteger(diagnostics.sdkContext.promptTokens) &&
              diagnostics.sdkContext.promptTokens > 0 &&
              diagnostics.sdkContext.modelCallCount === 1 &&
              !(diagnostics.sdkContext.sdkSummaries > 0) &&
              diagnostics.sdkContext.sdkSummarized !== true) {
              const requestEstimatedTokens = getRequestEstimatedTokens();
              if (requestEstimatedTokens) {
                diagnostics.sdkContext = {
                  ...diagnostics.sdkContext,
                  dshEstimatedTokens: requestEstimatedTokens,
                };
              }
            }
            diagnostics.timings.requestTotalMs = Math.round(performance.now() - attemptStarted);
            break;
          } catch (rawError) {
            let error = rawError;
            if (!(error instanceof ProviderError) && !options.signal?.aborted) {
              const classified = describeRunFailure(error, 'error');
              if (classified.code !== 'SDK_RUN_FAILED') error = classified;
            }
            const hasExecutedSideEffect = Boolean(
              content ||
              diagnostics.continuation ||
              usage.length ||
              diagnostics.usageUnavailable ||
              (diagnostics.upstream?.toolBridge?.dispatched ?? 0) > 0 ||
              (diagnostics.sdkContext?.modelCallCount ?? 0) > 0,
            );
            if (error instanceof ProviderError && error.code === 'NATIVE_REUSE_UNAVAILABLE' &&
              !reuseMissRerouted && !continuation && !hasExecutedSideEffect && !options.signal?.aborted) {
              reuseMissRerouted = true;
              addDegradation('native_reuse_unavailable_reroute', error.facts?.[0] ?? 'stale_probe');
              diagnostics.timings.requestTotalMs = Math.round(performance.now() - attemptStarted);
              attempts.push(diagnostics);
              diagnostics = { timings: {} };
              continue;
            }
            if (summary && attempt === 0 && !hasExecutedSideEffect && !options.signal?.aborted &&
              error instanceof ProviderError && error.code === 'CURSOR_CONTEXT_TOO_LONG') {
              const prevCap = compactionPromptCap ?? diagnostics.compaction?.maxPromptChars ?? compactionMaxPromptChars(diagnostics.modelResolution?.contextWindow, options.maxTokens);
              compactionPromptCap = Math.max(2000, Math.floor(prevCap * 0.5));
              addDegradation('compaction_overflow_retry', String(compactionPromptCap));
              diagnostics.timings.requestTotalMs = Math.round(performance.now() - attemptStarted);
              attempts.push(diagnostics);
              diagnostics = { timings: {} };
              attempt++;
              continue;
            }
            const accountCode = error instanceof ProviderError
              ? (accountFailureCodes.has(error.code) ? error.code : accountFailureCodes.has(error.causeCode) ? error.causeCode : undefined)
              : undefined;
            if (accountCode && diagnostics.accountRef) {
              reportAccountFailure?.(diagnostics.accountRef, accountCode, error.meta);
            }
            const canRetry = attempt === 0 && !continuation && !hasExecutedSideEffect && !options.signal?.aborted && error instanceof ProviderError;
            if (canRetry && accountFailureCodes.has(error.code) && diagnostics.accountRef) {
              const alternate = await failoverAccount?.(options.model, options.signal, new Set([diagnostics.accountRef]), options.purpose ? undefined : options.sessionId, routing);
              if (alternate) {
                diagnostics.timings.requestTotalMs = Math.round(performance.now() - attemptStarted);
                diagnostics.accountSwitch = { reason: 'failover', code: error.code, toAlternate: true };
                attempts.push(diagnostics);
                diagnostics = { timings: {} };
                overrideAccount = alternate;
                attempt++;
                continue;
              }
            } else if (canRetry && stepOneTransientCodes.has(error.code)) {
              if (error.code !== 'ACCOUNT_ROUTE_CHANGED' && retryDelayMs > 0) {
                await delay(retryDelayMs, undefined, { signal: options.signal });
              }
              diagnostics.timings.requestTotalMs = Math.round(performance.now() - attemptStarted);
              attempts.push(diagnostics);
              diagnostics = { timings: {} };
              attempt++;
              continue;
            }
            throw error;
          }
        }
        if (usage.length) yield { type: 'usage', usage: summarizeUsage(usage).billing };
        yield { type: 'finish', reason: { kind: tools ? 'tool-calls' : 'stop' }, replayState: { response: response() } };
      } catch (error) {
        yield* flush();
        diagnostics.timings.requestTotalMs = Math.round(performance.now() - attemptStarted);
        const code = options.signal?.aborted ? 'ABORTED' : error instanceof ProviderError ? error.code : 'CURSOR_SDK_ERROR';
        const rawMessage = error instanceof ProviderError ? error.message : 'Cursor SDK request failed; diagnostic values were withheld';
        const mapped = toDshFailure(code, rawMessage, error instanceof ProviderError ? error.causeCode : undefined);
        const progress = diagnostics.upstream?.fileProgress ?? error?.meta?.fileProgress;
        const hint = fileInterruptionHint(code, error?.causeCode, progress);
        if (hint) mapped.message = hint + '\n' + mapped.message;
        if (usage.length) yield { type: 'usage', usage: summarizeUsage(usage).billing };
        yield {
          type: 'finish', replayState: { response: response() },
          reason: { kind: code === 'ABORTED' ? 'aborted' : 'error', failure: mapped },
        };
      }
    }
  };
}
