/**
 * Hard budget guardrails for live-model IntegrationBench runs.
 * Prevents accidental runaway spend during real-model comparative testing.
 */
export class BudgetGuard {
  constructor({
    maxUsd = 2.0,
    maxRequests = 30,
    maxTokens = 2_000_000,
    timeoutMs = 180_000,
    pricePerMillion = { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  } = {}) {
    this.maxUsd = maxUsd;
    this.maxRequests = maxRequests;
    this.maxTokens = maxTokens;
    this.timeoutMs = timeoutMs;
    this.pricePerMillion = pricePerMillion;
    this.requests = 0;
    this.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.estimatedUsd = 0;
  }

  checkCanStart(label = 'request') {
    if (this.requests >= this.maxRequests) {
      throw new BudgetExceededError(`Budget limit reached before ${label}: requests ${this.requests}/${this.maxRequests}`);
    }
    const totalTokens = this.totalTokens();
    if (totalTokens >= this.maxTokens) {
      throw new BudgetExceededError(`Budget limit reached before ${label}: tokens ${totalTokens}/${this.maxTokens}`);
    }
    if (this.estimatedUsd >= this.maxUsd) {
      throw new BudgetExceededError(`Budget limit reached before ${label}: USD $${this.estimatedUsd.toFixed(4)}/$${this.maxUsd.toFixed(2)}`);
    }
  }

  recordRequest(usage, exactChargedCents) {
    this.requests++;
    if (usage && typeof usage === 'object') {
      const input = Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0;
      const output = Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0;
      const cacheRead = Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : 0;
      const cacheWrite = Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, usage.cacheWriteTokens) : 0;
      this.tokens.input += input;
      this.tokens.output += output;
      this.tokens.cacheRead += cacheRead;
      this.tokens.cacheWrite += cacheWrite;
      if (Number.isFinite(exactChargedCents) && exactChargedCents >= 0) {
        this.estimatedUsd += exactChargedCents / 100;
      } else {
        const p = this.pricePerMillion;
        this.estimatedUsd +=
          (input / 1_000_000) * p.input +
          (output / 1_000_000) * p.output +
          (cacheRead / 1_000_000) * p.cacheRead +
          (cacheWrite / 1_000_000) * p.cacheWrite;
      }
    }
  }

  totalTokens() {
    return this.tokens.input + this.tokens.output + this.tokens.cacheRead + this.tokens.cacheWrite;
  }

  snapshot() {
    return {
      requests: this.requests,
      maxRequests: this.maxRequests,
      totalTokens: this.totalTokens(),
      maxTokens: this.maxTokens,
      tokens: { ...this.tokens },
      estimatedUsd: Number(this.estimatedUsd.toFixed(6)),
      maxUsd: this.maxUsd,
    };
  }
}

export class BudgetExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetExceededError';
    this.code = 'BUDGET_EXCEEDED';
  }
}
