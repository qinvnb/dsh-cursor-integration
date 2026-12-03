export class ProviderError extends Error {
  constructor(code, message, facts, causeCode, meta) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    if (Array.isArray(facts) && facts.length) this.facts = [...facts];
    if (causeCode !== undefined) this.causeCode = causeCode;
    if (meta && typeof meta === 'object') this.meta = { ...meta };
  }
}

export function findCatalogModel(identifier, catalog) {
  if (typeof identifier !== 'string' || !identifier || !Array.isArray(catalog)) return undefined;
  const exact = catalog.find(item => item.id === identifier);
  if (exact) return { model: exact, aliased: false };
  const aliased = catalog.find(item => Array.isArray(item.aliases) && item.aliases.includes(identifier));
  if (aliased) return { model: aliased, aliased: true };
  return undefined;
}

export function resolveVariant(identifier, catalog) {
  const syntax = /^([^@]+)(?:@(.+))?$/;
  const match = typeof identifier === 'string' && syntax.exec(identifier);
  if (!match) throw new ProviderError('INVALID_MODEL', 'Invalid model identifier');
  const found = findCatalogModel(match[1], catalog);
  if (!found) throw new ProviderError('UNKNOWN_MODEL', 'Model is absent from the account catalog');
  const { model, aliased } = found;
  const parameters = {};
  let maxMode;
  for (const assignment of match[2]?.split(',') ?? []) {
    const pair = /^([^=]+)=([^=]+)$/.exec(assignment);
    const key = pair?.[1], value = pair?.[2];
    if (!pair || ['__proto__', 'constructor', 'prototype'].includes(key)) {
      throw new ProviderError('INVALID_PARAMETER', 'Unknown, duplicate or invalid model parameter');
    }
    if (key === 'maxMode') {
      if (maxMode !== undefined || !['true', 'false'].includes(value)) {
        throw new ProviderError('INVALID_PARAMETER', 'Unknown, duplicate or invalid model parameter');
      }
      maxMode = value === 'true';
      continue;
    }
    const definition = model.parameters?.find(item => item.id === key);
    if (Object.hasOwn(parameters, key) || !definition?.values?.some(item => String(item) === value)) {
      throw new ProviderError('INVALID_PARAMETER', 'Unknown, duplicate or invalid model parameter');
    }
    parameters[key] = value;
  }
  const suffixParts = Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + '=' + value);
  if (maxMode !== undefined) suffixParts.push('maxMode=' + maxMode);
  const suffix = suffixParts.join(',');
  return {
    id: model.id,
    requestedId: match[1],
    aliased,
    parameters,
    ...(maxMode !== undefined ? { maxMode } : {}),
    variant: model.id + (suffix ? '@' + suffix : ''),
  };
}

export async function bounded(operation, options = {}) {
  const { signal, timeoutMs = 30000, lateCleanup = async () => {} } = options;
  // null delegates the deadline to the caller's activity watchdog; cancellation remains active.
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) {
    throw new ProviderError('CONFIG', 'Invalid operation timeout');
  }
  if (signal?.aborted) throw new ProviderError('ABORTED', 'Request cancelled');
  let expired = false, cancel, timeout;
  const work = Promise.resolve().then(() => {
    if (signal?.aborted) throw new ProviderError('ABORTED', 'Request cancelled');
    return operation();
  });
  const interrupt = new Promise((_, reject) => {
    cancel = () => {
      expired = true;
      reject(new ProviderError('ABORTED', 'Request cancelled'));
    };
    if (timeoutMs !== null) timeout = setTimeout(() => {
      expired = true;
      reject(new ProviderError('TIMEOUT', 'Operation timed out'));
    }, timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
  });
  work.then(value => expired ? lateCleanup(value) : undefined, () => {})
    .catch(() => {});
  try { return await Promise.race([work, interrupt]); }
  finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

export function summarizeUsage(samples) {
  const billing = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let reasoningTokens = 0, hasReasoning = false;
  let contextInputTokens;
  for (const sample of samples) {
    for (const field of Object.keys(billing)) {
      const value = sample[field] ?? 0;
      if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(billing[field] + value)) {
        throw new ProviderError('USAGE', 'Invalid usage count');
      }
      billing[field] += value;
    }
    if (sample.reasoningTokens !== undefined) {
      const value = sample.reasoningTokens;
      if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(reasoningTokens + value)) {
        throw new ProviderError('USAGE', 'Invalid usage count');
      }
      reasoningTokens += value;
      hasReasoning = true;
    }
    if (sample.singleTurn && sample.inputTokens !== undefined) {
      contextInputTokens = Math.max(contextInputTokens ?? 0, sample.inputTokens);
    }
  }
  if (hasReasoning) billing.reasoningTokens = reasoningTokens;
  return { billing, contextInputTokens };
}
