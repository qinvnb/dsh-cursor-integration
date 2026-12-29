import { ProviderError } from './provider.js';

function safePrimitive(value) {
  if (typeof value === 'string') return value.length > 80 ? value.slice(0, 77) + '...' : value;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return undefined;
}

function summarizeIssue(error) {
  const issue = {
    field: error.instancePath || '/',
    rule: error.keyword,
  };
  const params = error.params ?? {};
  if (error.keyword === 'required' && typeof params.missingProperty === 'string') {
    issue.requiredField = params.missingProperty;
  } else if (error.keyword === 'type' && typeof params.type === 'string') {
    issue.expectedType = params.type;
  } else if (error.keyword === 'additionalProperties' && typeof params.additionalProperty === 'string') {
    issue.additionalProperty = params.additionalProperty;
  } else if (error.keyword === 'enum' && Array.isArray(params.allowedValues)) {
    const allowed = params.allowedValues.slice(0, 20).map(safePrimitive).filter(v => v !== undefined);
    if (allowed.length) issue.allowedValues = allowed;
  } else if (error.keyword === 'const') {
    const expected = safePrimitive(params.allowedValue);
    if (expected !== undefined) issue.expectedValue = expected;
  } else if (['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'].includes(error.keyword) && typeof params.limit === 'number') {
    issue.limit = params.limit;
  } else if (error.keyword === 'pattern' && typeof params.pattern === 'string') {
    issue.pattern = params.pattern.length > 120 ? params.pattern.slice(0, 117) + '...' : params.pattern;
  }
  return issue;
}

/** Cache compiled schemas; publish actionable schema constraints, never argument values. */
export function createToolValidator(Ajv, { maxEntries = 256 } = {}) {
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  const limit = Math.max(1, Number.isSafeInteger(maxEntries) ? maxEntries : 256);
  const validators = new Map();
  const validate = (schema, args) => {
    validate.errors = [];
    const key = JSON.stringify(schema);
    if (typeof key !== 'string') {
      throw new ProviderError('INVALID_TOOL_SCHEMA', 'Native tool schema could not be compiled; no argument values were logged');
    }
    let entry = validators.get(key);
    if (entry) {
      validators.delete(key);
      validators.set(key, entry);
    } else {
      // Compile from a detached clone so Ajv's internal reference cache cannot
      // return a stale validator if the caller mutates a schema object in place.
      const detachedSchema = JSON.parse(key);
      let fn;
      try { fn = ajv.compile(detachedSchema); } catch {
        throw new ProviderError('INVALID_TOOL_SCHEMA', 'Native tool schema could not be compiled; no argument values were logged');
      }
      while (validators.size >= limit) {
        const oldestKey = validators.keys().next().value;
        const evicted = validators.get(oldestKey);
        validators.delete(oldestKey);
        try { ajv.removeSchema(evicted.schema); } catch {}
      }
      entry = { fn, schema: detachedSchema };
      validators.set(key, entry);
    }
    const validator = entry.fn;
    const valid = validator(args) === true;
    if (!valid) {
      const seen = new Set();
      const issues = [];
      for (const error of validator.errors ?? []) {
        const summary = summarizeIssue(error);
        const sig = JSON.stringify(summary);
        if (seen.has(sig)) continue;
        seen.add(sig);
        issues.push(summary);
        if (issues.length >= 8) break;
      }
      validate.errors = issues;
    }
    return valid;
  };
  validate.errors = [];
  return validate;
}
