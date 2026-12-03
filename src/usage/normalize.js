// Cursor SDK (>=1.0.40, including 1.5.3) reports inclusive prompt input
// (inputTokens includes cacheReadTokens + cacheWriteTokens). Keep DSH's four rails disjoint.
export const usageFormat = 'cursor-exclusive-v1';

export function normalizeSdkUsage(sample) {
  if (!sample || typeof sample !== 'object') throw Error('Invalid SDK usage');
  const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
  const out = Object.fromEntries(fields.map(key => [key, sample[key] ?? 0]));
  if (Object.values(out).some(value => !Number.isSafeInteger(value) || value < 0)) throw Error('Invalid SDK usage');
  const cached = out.cacheReadTokens + out.cacheWriteTokens;
  if (!Number.isSafeInteger(cached) || out.inputTokens < cached) throw Error('Unrecognized SDK input accounting');
  out.inputTokens -= cached;
  if (sample.reasoningTokens !== undefined) {
    if (!Number.isSafeInteger(sample.reasoningTokens) || sample.reasoningTokens < 0) throw Error('Invalid SDK usage');
    out.reasoningTokens = sample.reasoningTokens;
  }
  return out;
}

/**
 * Extract single-model-call context occupancy from SDK `model-call-completed` usage.
 * In Cursor SDK 1.5+, `inputTokens` on `model-call-completed` is the exact whole prompt
 * for that single model invocation (cache reads and writes included).
 */
export function extractSingleCallContextTokens(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const promptTokens = sample.inputTokens;
  const outputTokens = sample.outputTokens ?? 0;
  const cacheReadTokens = sample.cacheReadTokens ?? 0;
  const cacheWriteTokens = sample.cacheWriteTokens ?? 0;
  const reasoningTokens = sample.reasoningTokens;
  if (!Number.isSafeInteger(promptTokens) || promptTokens < 0) return null;
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) return null;
  if (!Number.isSafeInteger(cacheReadTokens) || cacheReadTokens < 0) return null;
  if (!Number.isSafeInteger(cacheWriteTokens) || cacheWriteTokens < 0) return null;
  if (reasoningTokens !== undefined && (!Number.isSafeInteger(reasoningTokens) || reasoningTokens < 0)) return null;
  if (promptTokens < cacheReadTokens + cacheWriteTokens) return null;
  return {
    promptTokens,
    uncachedInputTokens: promptTokens - cacheReadTokens - cacheWriteTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}
