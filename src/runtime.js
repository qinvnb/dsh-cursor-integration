import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { bounded, ProviderError, summarizeUsage } from './provider.js';
import { NativeBridge, agentSessionIdentity, bridgeIdentity, sessionConfigIdentity, stableHistory } from './native.js';
import { newDirectory, publish, finishTurn, beginTurn, releaseCompleted, removeDirectory, retireSessionCheckpoints } from './checkpoints.js';
import { CHECKPOINT_STORE_VERSION, verifyCommittedCheckpoint, verifyResumeCheckpoint } from './checkpoint-store.js';
import { sdkOutputReader } from './tool-output.js';
import {
  buildCursorPrompt,
  extractSystemPrompt,
  extractWorkspacePath,
  isRemoteContext,
  latestRuntimeContext,
} from './request-context.js';
import { sdkCreateDiagnostic, describeNetworkFailure, describeRunFailure, isAgentNotFound } from './network.js';
import { extractSingleCallContextTokens, normalizeSdkUsage } from './usage/normalize.js';
import { createFileProgress } from './file-progress.js';

function isBridgeCustomTool(toolCall, customTools) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  if (toolCall.type === 'mcp') {
    const args = toolCall.args;
    if (args?.providerIdentifier === 'custom-user-tools') return true;
    const name = args?.toolName ?? args?.name;
    if (typeof name === 'string') {
      if (Object.hasOwn(customTools, name)) return true;
      if (name.startsWith('custom-user-tools-')) return true;
    }
  }
  if (typeof toolCall.name === 'string') {
    if (Object.hasOwn(customTools, toolCall.name)) return true;
    if (toolCall.name.startsWith('custom-user-tools-')) return true;
  }
  return false;
}

export class RuntimeSession {
  constructor(transport, request, { saved, workspace, workspacePath, reason, reasonCode, recoveryMode, retireBeforeMs, epoch } = {}) {
    this.transport = transport;
    this.request = request;
    this.saved = saved;
    this.workspace = workspace;
    this.workspacePath = workspacePath ?? extractWorkspacePath(request.messages);
    this.reason = reason;
    this.reasonCode = reasonCode;
    this.recoveryMode = recoveryMode ?? (saved ? 'native_checkpoint_resume' : 'fresh');
    this.retireBeforeMs = retireBeforeMs;
    this.epoch = epoch;
    this.sessionId = request.sessionId;
    this.accountRef = request.diagnosticsMeta?.accountRef ?? request.accountRef ?? null;
    this.identity = bridgeIdentity(request);
    this.configIdentity = sessionConfigIdentity(request);
    this.agentIdentity = agentSessionIdentity(request);
    this.remote = isRemoteContext(request.system, request.messages);
    this.lastSentModel = structuredClone(request.model);
    this.lastSentToolsFingerprint = JSON.stringify(request.tools ?? []);
    this.controller = new AbortController();
    this.bridge = new NativeBridge(request.tools ?? [], request.validate, event => this.emit(event));
    this.queue = [];
    this.pendingCalls = [];
    this.closed = false;
    this.completed = false;
    this.ended = false;
    this.reconnecting = false;
    this.consecutiveRetries = 0;
    this.lastRetryAttempt = 0;
    this.noProgressStreamRetries = 0;
    this.sawStreamOutputSinceProgress = false;
    this.retryWindowStartedAt = undefined;
    this.retryBudgetTimer = undefined;
    this.retryBudgetExceeded = false;
    this.retryStopReason = undefined;
    this.stepToolListing = undefined;
    this.modelCallCount = 0;
    this.lastModelCallContext = undefined;
    this.sdkSummaryCount = 0;
    this.sdkSummaryFallbackCount = 0;
    this.stepModelCallCount = 0;
    this.stepLastModelCallContext = undefined;
    this.stepLastModelCallId = undefined;
    this.stepSdkSummaryCount = 0;
    this.stepSdkSummaryFallbackCount = 0;
    this.sdkSummarized = Boolean(saved?.metadata?.sdkSummarized);
    this.sdkSummaryActive = false;
    this.parallelBatches = 0;
    this.maxBatchSize = 0;
    this.pendingSendOverrides = undefined;
    this.activeDiagnostics = undefined;
    this.lastDiagnostics = undefined;
    this.store = undefined;
    this.verifiedCheckpoint = undefined;
    this.lastTurnPromptText = undefined;
    this.lastTurnRunId = undefined;
    this.lastTurnRequestId = undefined;
    this.lastTurnHadSdkSummary = false;
    this.activeRun = undefined;
    this.activeStream = undefined;
    this.handoffTimer = undefined;
    this.controller.signal.addEventListener('abort', () => {
      this.bridge.close();
      try { Promise.resolve(this.activeStream?.return?.()).catch(() => {}); } catch {}
      this.cancelRun(this.activeRun);
    }, { once: true });
    this.done = Promise.resolve();
  }
  isCurrentEpoch() {
    return this.transport.isCurrentEpoch ? this.transport.isCurrentEpoch(this) : true;
  }
  assertCurrentRequest(request = this.request) {
    this.transport.check(request.apiKey, request.signal);
    if (!this.isCurrentEpoch()) {
      throw new ProviderError('ABORTED', 'Session was superseded by a newer turn', ['superseded_session_epoch']);
    }
    request.assertRouteCurrent?.();
  }
  beginStep() {
    this.stepModelCallCount = 0;
    this.stepLastModelCallContext = undefined;
    this.stepLastModelCallId = undefined;
    this.stepSdkSummaryCount = 0;
    this.stepSdkSummaryFallbackCount = 0;
    this.clearStepToolListing();
  }
  recordToolBatch(count, expected, coalesceMs) {
    this.parallelBatches++;
    if (count > this.maxBatchSize) this.maxBatchSize = count;
    this.activeDiagnostics?.toolBatch?.({ count, expected, coalesceMs });
  }
  path(text) {
    if (!this.request.purpose && this.isCurrentEpoch()) this.transport.onPath(this.sessionId, text);
    this.emit({ type: 'path', label: text });
  }
  emit(event) {
    if (event.type === 'tool-call' || event.type === 'validation-error') this.fileProgress?.onBridge(event);
    if (event.type === 'tool-call') {
      this.resetRetryBudget();
      this.activity();
    } else if (event.type === 'validation-error' && this.stepToolListing) {
      this.stepToolListing.validationRejected++;
      if (event.sdkCallId) this.stepToolListing.bridgeStartedIds.delete(event.sdkCallId);
    }
    this.queue.push(event);
    this.wake?.();
    this.wake = undefined;
  }
  async take() {
    while (!this.queue.length) await new Promise(resolve => { this.wake = resolve; });
    return this.queue.shift();
  }
  waitForQueueOrTimeout(ms) {
    if (this.queue.length || this.ended || this.controller.signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        this.controller.signal.removeEventListener('abort', done);
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      this.wake = done;
      this.controller.signal.addEventListener('abort', done, { once: true });
      timer = setTimeout(done, Math.max(1, ms));
      timer.unref?.();
    });
  }
  expectedParallelBridgeCalls(currentCount) {
    const listing = this.stepToolListing;
    if (!listing) return currentCount;
    const announced = listing.bridgeStartedIds.size;
    const fromTotal = Math.max(0, listing.total - listing.nonBridgeStartedIds.size - listing.validationRejected);
    return Math.max(currentCount, announced, fromTotal);
  }
  clearStepToolListing() {
    this.stepToolListing = undefined;
  }
  options() { return { signal: this.controller.signal, timeoutMs: this.transport.timeoutMs }; }
  bindSignal(signal) {
    this.detach?.();
    if (!signal) { this.detach = undefined; return; }
    const cancel = () => this.controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    this.detach = () => signal.removeEventListener('abort', cancel);
    if (signal.aborted) cancel();
  }
  reportUsage(sample) {
    try { this.emit({ type: 'usage', ...summarizeUsage([normalizeSdkUsage(sample)]) }); }
    catch { this.emit({ type: 'usage-unavailable' }); }
  }
  activity() {
    // DSH owns tool execution and its cancellation; SDK reconnect owns its own retry budget.
    if (this.closed || this.controller.signal.aborted || this.bridge.pending.size || this.reconnecting) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      return;
    }
    const timeoutMs = this.transport.timeoutMs;
    if (this.watchdog && this.watchdogDelay === timeoutMs && typeof this.watchdog.refresh === 'function') {
      this.watchdog.refresh();
      return;
    }
    clearTimeout(this.watchdog);
    this.watchdogDelay = timeoutMs;
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      this.timedOut = true;
      this.controller.abort();
    }, timeoutMs);
  }
  pauseRetryWindow() {
    clearTimeout(this.retryBudgetTimer);
    this.retryBudgetTimer = undefined;
    this.retryWindowStartedAt = undefined;
  }
  resetRetryBudget(resetAttempt = false) {
    this.consecutiveRetries = 0;
    this.noProgressStreamRetries = 0;
    this.sawStreamOutputSinceProgress = false;
    if (resetAttempt) {
      this.lastRetryAttempt = 0;
      this.retryStopReason = undefined;
    }
    this.pauseRetryWindow();
  }
  tripRetryBudget(reason = 'retry_budget_exceeded') {
    if (this.closed || this.controller.signal.aborted) return;
    this.retryBudgetExceeded = true;
    this.retryStopReason = reason;
    this.pauseRetryWindow();
    this.path(reason === 'no_progress_retry_loop' ? '连续重连无有效进展，已自动止损' : '自动重连超时止损');
    this.controller.abort();
  }
  retryExhaustedError() {
    const reason = this.retryStopReason ?? 'retry_budget_exceeded';
    return new ProviderError(
      'CURSOR_RETRY_EXHAUSTED',
      reason === 'no_progress_retry_loop'
        ? 'Cursor auto-reconnect stopped after repeated retries streamed output without completing a step.'
        : 'Cursor auto-reconnect stopped after reaching the retry budget without progress.',
      [reason],
    );
  }
  onSdkRetry(attemptNumber) {
    if (this.closed || this.controller.signal.aborted) return;
    if (Number.isSafeInteger(attemptNumber) && attemptNumber > 0) {
      if (attemptNumber <= this.lastRetryAttempt) return;
      this.lastRetryAttempt = attemptNumber;
    } else {
      this.lastRetryAttempt++;
    }
    this.fileProgress?.onRetry();
    this.consecutiveRetries++;
    if (this.sawStreamOutputSinceProgress) {
      this.noProgressStreamRetries++;
      this.sawStreamOutputSinceProgress = false;
    }
    this.path('连接波动，正在第 ' + this.consecutiveRetries + ' 次自动重连…');
    const noProgressLimit = this.transport.maxNoProgressStreamRetries;
    if (Number.isFinite(noProgressLimit) && noProgressLimit > 0 && this.noProgressStreamRetries >= noProgressLimit) {
      this.tripRetryBudget('no_progress_retry_loop');
      return;
    }
    const limit = this.transport.maxConsecutiveSdkRetries;
    if (Number.isFinite(limit) && limit > 0 && this.consecutiveRetries > limit) {
      this.tripRetryBudget('retry_budget_exceeded');
      return;
    }
    const windowMs = this.transport.maxRetryWindowMs;
    if (this.retryWindowStartedAt === undefined && Number.isFinite(windowMs) && windowMs > 0) {
      this.retryWindowStartedAt = this.transport.now();
      this.retryBudgetTimer = setTimeout(() => this.tripRetryBudget('retry_budget_exceeded'), windowMs);
      this.retryBudgetTimer.unref?.();
    }
  }
  onConnectionStateChange(state, diagnostics) {
    if (this.closed || this.controller.signal.aborted || !state) return;
    diagnostics?.connectionState?.(state);
    if (state.state === 'reconnecting') {
      this.reconnecting = true;
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      this.onSdkRetry(state.attempt);
    } else if (state.state === 'connected') {
      this.reconnecting = false;
      this.pauseRetryWindow();
      this.activity();
      if (this.consecutiveRetries > 0) this.path('已重新建立连接，等待模型响应…');
    }
  }
  onSdkResponseHeaders(http, grpc) {
    if (this.closed || this.controller.signal.aborted) return;
    if (!Number.isInteger(http) || http < 200 || http >= 300) return;
    if (grpc !== undefined && grpc !== 0) return;
    this.pauseRetryWindow();
    if (this.consecutiveRetries > 0) this.path('已重新建立连接，等待模型响应…');
  }
  onSdkDelta(update, diagnostics) {
    if (this.closed || this.controller.signal.aborted || !update || typeof update !== 'object') return;
    this.fileProgress?.onDelta(update, diagnostics);
    if (update.type === 'model-call-completed') {
      const ctxUsage = extractSingleCallContextTokens(update.usage);
      if (ctxUsage) {
        const modelCallId = typeof update.modelCallId === 'string' && update.modelCallId ? update.modelCallId : undefined;
        const enriched = {
          ...ctxUsage,
          ...(modelCallId ? { modelCallId } : {}),
          ...(this.sdkSummarized ? { sdkSummarized: true } : {}),
        };
        this.modelCallCount++;
        this.stepModelCallCount++;
        this.lastModelCallContext = enriched;
        this.stepLastModelCallContext = enriched;
        this.stepLastModelCallId = modelCallId;
        diagnostics?.modelCallUsage?.(ctxUsage);
        this.emit({ type: 'model-call-usage', modelCallId, context: enriched });
      }
      this.resetRetryBudget();
      this.activity();
      return;
    }
    if (update.type === 'tool-requests-listed') {
      const total = Number.isSafeInteger(update.callCount) && update.callCount > 0 ? update.callCount : 0;
      this.stepToolListing = {
        total,
        validationRejected: 0,
        bridgeStartedIds: new Set(),
        nonBridgeStartedIds: new Set(),
      };
      this.activity();
      return;
    }
    if (update.type === 'tool-call-started') {
      if (!this.stepToolListing) {
        this.stepToolListing = { total: 0, validationRejected: 0, bridgeStartedIds: new Set(), nonBridgeStartedIds: new Set() };
      }
      if (typeof update.callId === 'string' && update.callId) {
        if (isBridgeCustomTool(update.toolCall, this.bridge.customTools)) {
          this.stepToolListing.bridgeStartedIds.add(update.callId);
        } else {
          this.stepToolListing.nonBridgeStartedIds.add(update.callId);
        }
      }
      this.pauseRetryWindow();
      this.sawStreamOutputSinceProgress = true;
      this.activity();
      return;
    }
    if (update.type === 'partial-tool-call') {
      this.pauseRetryWindow();
      this.sawStreamOutputSinceProgress = true;
      this.activity();
      return;
    }
  }
  handleSdkSummary(status, fallback, diagnostics) {
    if (status === 'running') {
      if (this.sdkSummaryActive) return;
      this.sdkSummaryActive = true;
      this.path('Cursor SDK 正在自动压缩上下文…');
      diagnostics?.sdkCompaction?.({ status: 'running' });
      this.emit({ type: 'sdk-summary', status: 'running' });
      this.activity();
      return;
    }
    this.sdkSummaryActive = false;
    if (status === 'completed') {
      this.sdkSummarized = true;
      this.sdkSummaryCount++;
      this.stepSdkSummaryCount++;
      if (fallback) {
        this.sdkSummaryFallbackCount++;
        this.stepSdkSummaryFallbackCount++;
      }
      this.lastModelCallContext = undefined;
      this.stepLastModelCallContext = undefined;
      this.stepLastModelCallId = undefined;
      this.resetRetryBudget();
    }
    diagnostics?.sdkCompaction?.({ status, fallback: Boolean(fallback) });
    this.emit({ type: 'sdk-summary', status, fallback: Boolean(fallback) });
    this.activity();
  }
  async allocate() {
    this.allocating = (async () => {
      if (this.transport.checkpointRoot) {
        const persistent = Boolean(this.sessionId && !this.request.purpose);
        try {
          this.directory = await newDirectory(this.transport.checkpointRoot, persistent ? this.sessionId : randomUUID());
          this.persistent = persistent;
          return;
        } catch {}
      }
      this.directory = await mkdtemp(join(tmpdir(), 'dsh-integration-'));
      this.persistent = false;
    })();
    await this.allocating;
  }
  sdkOptions(sdk, diagnostics) {
    const r = this.request;
    const effectiveSystem = extractSystemPrompt(r.system, r.messages);
    return {
      apiKey: r.apiKey,
      model: r.model,
      ...(this.transport.replaceSystemPrompt ? { systemPrompt: effectiveSystem?.trim() || 'You are an AI assistant.' } : {}),
      tools: this.bridge.tools.length ? ['mcp'] : [],
      mcpServers: {},
      local: {
        cwd: this.directory,
        ...(this.workspacePath ? { reportedWorkspacePath: this.workspacePath } : {}),
        settingSources: [],
        customTools: this.bridge.customTools,
        enableAgentRetries: Boolean(this.transport.enableAgentRetries ||
          (this.transport.networkRoute === 'proxy' && r.purpose === 'compaction')),
        onConnectionStateChange: state => this.onConnectionStateChange(state, diagnostics),
        store: this.store,
      },
    };
  }
  async openStoreFor(directory, sdk) {
    const work = Promise.resolve().then(() => {
      this.assertCurrentRequest();
      return this.transport.openStore(directory, { sdk });
    });
    this.openingStore = work;
    void work.catch(() => {});
    const store = await bounded(() => work, this.options());
    if (this.disposing || this.controller.signal.aborted) throw new ProviderError('ABORTED', 'Request cancelled');
    this.store = store;
    this.openingStore = undefined;
  }
  async verifyCheckpoint(agentId, proof, signal = this.controller.signal) {
    const store = this.store;
    return bounded(() => {
      this.verifying = verifyResumeCheckpoint(store, agentId, proof);
      return this.verifying;
    }, { ...this.options(), signal });
  }
  async closeResource(close, timeoutCode, onDeferred, deadline) {
    const completion = Promise.resolve().then(close).then(() => true, () => false);
    const closed = deadline
      ? await Promise.race([completion, deadline])
      : await bounded(() => completion, { timeoutMs: this.transport.disposeTimeoutMs }).catch(() => false);
    if (closed) return { completion };
    try { this.transport.onCleanupDeferred(timeoutCode); } catch {}
    try { void Promise.resolve(onDeferred?.()).catch(() => {}); } catch {}
    return { completion };
  }
  incremental(messages, stable = false) {
    const suffix = stable ? stableHistory(messages) : messages;
    const suffixImages = [];
    const renumberedSuffix = suffix.map(message => {
      if (!Array.isArray(message.content)) return message;
      let changed = false;
      const content = message.content.map(part => {
        if (part.type !== 'image' || part.offloaded) return part;
        const data = part.sdkData ?? (Number.isSafeInteger(part.sdkImage) && this.request.images?.[part.sdkImage - 1]);
        if (!data) return part;
        suffixImages.push(data);
        changed = true;
        return { ...part, sdkImage: suffixImages.length };
      });
      return changed ? { ...message, content } : message;
    });
    const text = buildCursorPrompt({
      messages: [...renumberedSuffix, ...latestRuntimeContext(this.request.messages)],
      remote: isRemoteContext(this.request.system, this.request.messages),
      hasImages: suffixImages.length > 0,
      append: true,
      fileRecovery: this.request.fileRecovery,
      previousRuntimeContext: this.bridge.runtimeContext.size ? this.bridge.runtimeContext : undefined,
    });
    return suffixImages.length ? { text, images: suffixImages } : text;
  }
  cancelRun(run, late = false) {
    try {
      if (this.cancellingRun || !run?.supports?.('cancel') || (!late && run.status !== 'running')) return;
      this.cancellingRun = Promise.resolve().then(() => run.cancel()).catch(() => {});
      this.drainingRun = this.cancellingRun.then(() => this.waitingRun ?? run.wait()).catch(() => {});
    } catch {}
  }
  async retireResources({ directory, agent, store, publishCompleted, cancellingRun, drainingRun, deadline }) {
    const agentClose = agent && await this.closeResource(
      () => typeof agent[Symbol.asyncDispose] === 'function' ? agent[Symbol.asyncDispose]() : agent.close?.(),
      'AGENT_DISPOSE_TIMEOUT',
      () => agent.close?.(),
      deadline,
    );
    if (cancellingRun) await Promise.race([cancellingRun, deadline]);
    const storeClose = store && await this.closeResource(() => store.dispose(), 'STORE_DISPOSE_TIMEOUT', undefined, deadline);
    // A timeout starts the fallback, while the generation stays owned until
    // the underlying operations have settled.
    const [agentClosed, storeClosed] = await Promise.all([agentClose?.completion, storeClose?.completion, drainingRun]);
    if (!directory || agentClosed === false || storeClosed === false || await publishCompleted?.()) return;
    await removeDirectory(directory, this.transport.onCleanupDeferred);
  }
  async boundedAgentAcquire(operation) {
    const work = Promise.resolve().then(() => {
      this.assertCurrentRequest();
      return operation();
    });
    this.acquiringAgent = work;
    void work.catch(() => {});
    try {
      const agent = await bounded(() => work, this.options());
      if (this.disposing || this.controller.signal.aborted) throw new ProviderError('ABORTED', 'Request cancelled');
      this.agent = agent;
      this.acquiringAgent = undefined;
    } catch (error) {
      // A deadline or abort can leave a handle to close before releasing its store.
      if (!this.disposing && !['ABORTED', 'TIMEOUT'].includes(error?.code)) this.acquiringAgent = undefined;
      throw error;
    }
  }
  async connect(timing, diagnostics) {
    if (this.agent) return;
    if (this.saved) {
      this.directory = this.saved.directory;
      this.persistent = true;
      this.checkpoint = this.saved.metadata;
    } else await this.allocate();
    this.assertCurrentRequest();
    let start = performance.now(), sdk;
    try { sdk = await bounded(this.transport.loadSDK, this.options()); }
    finally { timing('sdkLoadMs', start); }
    this.assertCurrentRequest();
    start = performance.now();
    if (this.saved) {
      this.path('正在恢复检查点');
      const rejectSavedCheckpoint = async (reason, reasonCode, detail) => {
        this.checkpoint = undefined;
        this.verifiedCheckpoint = undefined;
        this.reason = reason;
        this.reasonCode = reasonCode;
        this.recoveryMode = 'semantic_rebuild';
        diagnostics?.degradation?.({ kind: 'semantic_rebuild_fallback', detail: detail ?? reasonCode });
        const cleanup = this.retireResources({ directory: this.directory, store: this.store });
        this.transport.trackRetirement(cleanup).catch(() => {});
        this.store = undefined;
        this.openingStore = undefined;
        this.directory = undefined;
        await bounded(() => cleanup, { timeoutMs: this.transport.disposeTimeoutMs, signal: this.controller.signal }).catch(() => {});
        this.assertCurrentRequest();
        if (this.request.requireNativeReuse) {
          throw new ProviderError('NATIVE_REUSE_UNAVAILABLE', this.reason, [this.reasonCode]);
        }
        await this.request.resolveAllImages?.(this.controller.signal);
        this.assertCurrentRequest();
        this.request.checkSemanticRebuildBudget?.(this.reasonCode);
        await this.allocate();
      };
      try {
        await this.openStoreFor(this.directory, sdk);
        const verifyStart = performance.now();
        const resumeCheck = await this.verifyCheckpoint(this.saved.agentId, this.saved.metadata?.verified);
        timing('checkpointVerifyMs', verifyStart);
        if (!resumeCheck.ok) {
          await rejectSavedCheckpoint('检查点完整性校验未通过', 'checkpoint_unverified', `checkpoint_unverified:${resumeCheck.reason}`);
        } else {
          const resumeStart = performance.now();
          try { await this.boundedAgentAcquire(() => sdk.Agent.resume(this.saved.agentId, this.sdkOptions(sdk, diagnostics))); }
          finally { timing('agentResumeMs', resumeStart); }
        }
      } catch (error) {
        if (this.controller.signal.aborted || error instanceof ProviderError) {
          if (error instanceof ProviderError && ['ACCOUNT_ROUTE_CHANGED', 'CURSOR_RATE_LIMITED', 'CURSOR_REGION_RESTRICTED', 'MISSING_CREDENTIAL', 'NATIVE_REUSE_UNAVAILABLE'].includes(error.code)) throw error;
          this.checkpoint = undefined;
          this.verifiedCheckpoint = undefined;
          throw error;
        }
        const facts = sdkCreateDiagnostic(error);
        const classified = describeRunFailure(error, 'error');
        if (classified.code === 'CURSOR_REGION_RESTRICTED') {
          this.path('当前地区不支持所选模型，检查点已保留');
          throw classified;
        }
        if (classified.code === 'CURSOR_AUTH_FAILED') {
          this.path('恢复认证失败，检查点已保留');
          throw new ProviderError('CURSOR_AUTH_FAILED', 'Cursor Agent.resume failed (' + facts.join(', ') + ')', classified.facts, undefined, classified.meta);
        }
        const transientCodes = new Set([
          'CURSOR_RATE_LIMITED', 'CURSOR_SERVICE_FAILED', 'CURSOR_NETWORK_TIMEOUT',
          'CURSOR_CONNECTION_RESET', 'CURSOR_CONNECTION_UNAVAILABLE', 'CURSOR_CONNECTION_STALLED',
        ]);
        if (transientCodes.has(classified.code)) {
          this.path('恢复暂时失败，检查点已保留');
          const resumeCode = classified.code === 'CURSOR_RATE_LIMITED' ? 'CURSOR_RATE_LIMITED' : 'CURSOR_RESUME_FAILED';
          throw new ProviderError(resumeCode, 'Cursor Agent.resume failed (' + facts.join(', ') + ')', classified.facts, classified.code, classified.meta);
        }
        await rejectSavedCheckpoint('SDK 无法恢复原检查点', 'sdk_resume_failed', 'sdk_resume_failed');
      }
      if (this.agent) {
        this.checkpoint = undefined;
        this.verifiedCheckpoint = this.saved.metadata?.verified;
        this.recoveryMode = 'native_checkpoint_resume';
        this.lastSentModel = structuredClone(this.request.model);
        this.lastSentToolsFingerprint = JSON.stringify(this.request.tools ?? []);
        this.path('已从检查点恢复');
        diagnostics?.lifecycle?.({
          action: 'resume',
          recoveryMode: 'native_checkpoint_resume',
          reasonCode: 'checkpoint_matched',
          hasImages: stableHistory(this.request.messages).slice(this.saved.committedLength).some(m => m.content?.some(p => p.type === 'image' && !p.offloaded)),
        });
        this.emit({ type: 'lifecycle', action: 'resume', recoveryMode: 'native_checkpoint_resume', reasonCode: 'checkpoint_matched' });
        this.prompt = this.incremental(stableHistory(this.request.messages).slice(this.saved.committedLength), true);
        timing('sdkResumeMs', start);
      }
    }
    if (isRemoteContext(this.request.system, this.request.messages)) this.bridge.readSdkOutput = sdkOutputReader(this.directory);
    if (this.agent) return;
    this.assertCurrentRequest();
    const rebuilding = Boolean(this.sessionId && !this.request.purpose && (
      ['history_rewritten', 'identity_changed', 'execution_boundary_changed', 'sdk_resume_failed', 'checkpoint_unverified', 'checkpoint_store_incompatible', 'idle_checkpoint_unverified', 'unresolved_image_input'].includes(this.reasonCode) ||
      this.request.messages.some(m => ['assistant', 'tool'].includes(m.role))
    ));
    this.recoveryMode = rebuilding ? 'semantic_rebuild' : 'fresh';
    this.path(rebuilding ? '正在重建 · ' + this.reason : '正在新建会话');
    await this.openStoreFor(this.directory, sdk);
    const createStart = performance.now();
    try {
      await this.boundedAgentAcquire(() => sdk.Agent.create(this.sdkOptions(sdk, diagnostics)));
    } catch (error) {
      if (error instanceof ProviderError || this.controller.signal.aborted) throw error;
      const facts = sdkCreateDiagnostic(error);
      const classified = describeRunFailure(error, 'error');
      if (classified.code === 'CURSOR_REGION_RESTRICTED') throw classified;
      const code = classified.code !== 'SDK_RUN_FAILED' ? classified.code : 'CURSOR_SDK_ERROR';
      this.path((rebuilding ? '重建失败 · ' : '新建失败 · ') + facts.join(', '));
      throw Object.assign(
        new ProviderError(code, 'Cursor Agent.create failed (' + facts.join(', ') + ')', classified.facts, undefined, classified.meta),
        { cause: error },
      );
    } finally {
      timing('agentCreateMs', createStart);
    }
    this.lastSentModel = structuredClone(this.request.model);
    this.lastSentToolsFingerprint = JSON.stringify(this.request.tools ?? []);
    timing('sdkCreateMs', start);
    this.path(rebuilding ? '本轮按历史重建 · ' + this.reason : '本轮新建会话');
    diagnostics?.lifecycle?.({
      action: rebuilding ? 'rebuild' : 'create',
      recoveryMode: this.recoveryMode,
      reasonCode: this.reasonCode ?? (rebuilding ? 'semantic_rebuild' : 'new_session'),
    });
    this.emit({
      type: 'lifecycle',
      action: rebuilding ? 'rebuild' : 'create',
      recoveryMode: this.recoveryMode,
      reasonCode: this.reasonCode ?? (rebuilding ? 'semantic_rebuild' : 'new_session'),
      reason: this.reason,
    });
    if (rebuilding && this.reasonCode === 'history_rewritten' && this.transport.checkpointRoot && this.sessionId) {
      const cutoff = this.retireBeforeMs ?? this.transport.now();
      const job = retireSessionCheckpoints(
        this.transport.checkpointRoot,
        this.sessionId,
        this.directory,
        this.transport.onCleanupDeferred,
        cutoff,
      ).catch(() => {});
      this.transport.trackRetirement?.(job);
    }
  }
  async activate(request, suffix, { workspace, workspacePath, epoch } = {}) {
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    clearTimeout(this.handoffTimer);
    this.handoffTimer = undefined;
    if (epoch !== undefined) this.epoch = epoch;
    const verifyStart = performance.now();
    const idleCheck = await this.verifyCheckpoint(this.agent?.agentId, this.verifiedCheckpoint, request.signal);
    const checkpointVerifyMs = Math.round(performance.now() - verifyStart);
    if (!idleCheck.ok) {
      this.checkpoint = undefined;
      this.verifiedCheckpoint = undefined;
      throw new ProviderError('NATIVE_REUSE_UNAVAILABLE', 'Idle checkpoint failed verification', ['idle_checkpoint_unverified', idleCheck.reason]);
    }
    let checkpointBeginTurnMs;
    if (this.marker) {
      try {
        const beginStart = performance.now();
        await beginTurn(this.directory, this.marker);
        checkpointBeginTurnMs = Math.round(performance.now() - beginStart);
        this.marker = undefined;
      } catch (error) {
        this.marker = undefined;
        this.checkpoint = undefined;
        this.verifiedCheckpoint = undefined;
        if (error?.code === 'ENOENT') {
          throw new ProviderError('NATIVE_REUSE_UNAVAILABLE', 'Idle checkpoint marker missing', ['idle_marker_missing']);
        }
        throw error;
      }
    }
    this.assertCurrentRequest(request);
    this.bindSignal(request.signal);
    this.checkpoint = undefined;
    this.request = request;
    this.accountRef = request.diagnosticsMeta?.accountRef ?? request.accountRef ?? this.accountRef ?? null;
    this.identity = bridgeIdentity(request);
    this.configIdentity = sessionConfigIdentity(request);
    this.agentIdentity = agentSessionIdentity(request);
    const nextWorkspacePath = workspacePath ?? extractWorkspacePath(request.messages);
    const updatedWorkspace = nextWorkspacePath !== this.workspacePath;
    this.workspace = workspace;
    this.workspacePath = nextWorkspacePath;

    const nextToolsFp = JSON.stringify(request.tools ?? []);
    const updatedTools = nextToolsFp !== this.lastSentToolsFingerprint;
    if (updatedTools) {
      this.bridge.setTools(request.tools ?? []);
      this.lastSentToolsFingerprint = nextToolsFp;
    }

    const updatedModel = !isDeepStrictEqual(request.model, this.lastSentModel);
    if (updatedModel) this.lastSentModel = structuredClone(request.model);

    this.pendingSendOverrides = {
      updatedModel,
      updatedTools,
      updatedWorkspace,
      hasImages: suffix.some(m => m.content?.some(p => p.type === 'image' && !p.offloaded)),
    };
    this.recoveryMode = 'native_reuse';
    this.reason = undefined;
    this.reasonCode = 'native_reuse';
    this.queue = [];
    this.token = undefined;
    this.pendingTimings = {
      checkpointVerifyMs,
      ...(checkpointBeginTurnMs !== undefined ? { checkpointBeginTurnMs } : {}),
    };
    this.prompt = this.incremental(suffix);
    this.path('复用当前会话');
    this.launch();
  }
  launch() {
    this.ended = false;
    this.completed = false;
    this.reconnecting = false;
    this.retryBudgetExceeded = false;
    this.modelCallCount = 0;
    this.lastModelCallContext = undefined;
    this.sdkSummaryCount = 0;
    this.sdkSummaryFallbackCount = 0;
    this.sdkSummaryActive = false;
    this.parallelBatches = 0;
    this.maxBatchSize = 0;
    this.beginStep();
    this.resetRetryBudget(true);
    this.bridge.beginRun(this.request.filePlan);
    this.fileProgress = createFileProgress(this.bridge);
    const diagnostics = this.transport.requestDiagnostics;
    const produce = turn => this.transport.networkScope(() => this.produce(turn));
    const hooks = { onRetry: count => this.onSdkRetry(count), onResponseHeaders: (http, grpc) => this.onSdkResponseHeaders(http, grpc) };
    const meta = this.request.diagnosticsMeta;
    this.done = (diagnostics
      ? diagnostics.run(this.sessionId, this.transport.networkRoute, produce, this.transport.agentHttpProtocol, hooks, meta)
      : produce()).finally(() => {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      this.resetRetryBudget();
      this.detach?.();
    });
    // The host can be running a long tool before it awaits this producer again.
    void this.done.catch(() => {});
  }
  buildSendOptions(diagnostics) {
    const overrides = this.pendingSendOverrides;
    const fileProgress = this.fileProgress;
    this.pendingSendOverrides = undefined;
    const local = {
      ...(this.bridge.tools.length || overrides?.updatedTools ? { customTools: this.bridge.customTools } : {}),
      ...(this.workspacePath ? { reportedWorkspacePath: this.workspacePath } : {}),
      onConnectionStateChange: state => this.onConnectionStateChange(state, diagnostics),
    };
    return {
      ...(overrides?.updatedModel ? { model: this.request.model } : {}),
      onDelta: ({ update }) => {
        if (fileProgress === this.fileProgress) this.onSdkDelta(update, diagnostics);
      },
      local,
    };
  }
  async produce(diagnostics) {
    this.activeDiagnostics = diagnostics;
    this.lastDiagnostics = diagnostics;
    this.lastTurnPromptText = undefined;
    this.lastTurnRunId = undefined;
    this.lastTurnRequestId = undefined;
    this.lastTurnHadSdkSummary = false;
    this.lastTurnResultText = undefined;
    this.lastTurnStreamText = undefined;
    let finalSdkText = '';
    const start = performance.now(), counts = {}, timings = {};
    let run, stream, reported = false, phase = 'connect', result, wasExistingAgent = false, emittedVisibleContent = false;
    const timing = (stage, since) => {
      const ms = Math.round(performance.now() - since);
      timings[stage] = ms; this.emit({ type: 'timing', stage, ms });
    };
    if (this.pendingTimings) {
      for (const [stage, ms] of Object.entries(this.pendingTimings)) {
        timings[stage] = ms;
        this.emit({ type: 'timing', stage, ms });
      }
      this.pendingTimings = undefined;
    }
    const meta = this.request.diagnosticsMeta;
    if (meta?.accountSwitch) diagnostics?.accountSwitch?.(meta.accountSwitch);
    for (const deg of meta?.degradations ?? []) diagnostics?.degradation?.(deg);
    this.activity();
    try {
      wasExistingAgent = Boolean(this.agent);
      const reuseOverrides = this.pendingSendOverrides;
      try { await this.connect(timing, diagnostics); }
      finally { timing('connectMs', start); }
      const prepareStart = performance.now();
      if (wasExistingAgent) {
        diagnostics?.lifecycle?.({
          action: 'reuse',
          recoveryMode: 'native_reuse',
          reasonCode: 'native_reuse',
          updatedTools: Boolean(reuseOverrides?.updatedTools),
          updatedModel: Boolean(reuseOverrides?.updatedModel),
          updatedWorkspace: Boolean(reuseOverrides?.updatedWorkspace),
          hasImages: Boolean(reuseOverrides?.hasImages),
        });
        this.emit({
          type: 'lifecycle',
          action: 'reuse',
          recoveryMode: 'native_reuse',
          reasonCode: 'native_reuse',
          updatedTools: Boolean(reuseOverrides?.updatedTools),
          updatedModel: Boolean(reuseOverrides?.updatedModel),
          updatedWorkspace: Boolean(reuseOverrides?.updatedWorkspace),
          hasImages: Boolean(reuseOverrides?.hasImages),
        });
      }
      this.bridge.rememberRuntimeContext(this.request.messages);
      const prompt = this.prompt ?? (typeof this.request.prompt === 'function' ? this.request.prompt() : this.request.prompt);
      this.lastTurnPromptText = typeof prompt === 'string' ? prompt : (typeof prompt?.text === 'string' ? prompt.text : '');
      const sendOptions = this.buildSendOptions(diagnostics);
      timing('prepareSendMs', prepareStart);
      const stage = performance.now();
      phase = 'send';
      this.waitingRun = undefined;
      this.sending = Promise.resolve().then(() => {
        this.assertCurrentRequest();
        diagnostics?.sendStart?.();
        return this.agent.send(prompt, sendOptions);
      });
      void this.sending.catch(() => {});
      run = await bounded(() => this.sending, this.options());
      if (this.disposing || this.controller.signal.aborted) throw new ProviderError('ABORTED', 'Request cancelled');
      this.activeRun = run;
      this.sending = undefined;
      this.lastTurnRunId = run?.id ?? null;
      this.lastTurnRequestId = run?.requestId ?? null;
      timing('sdkSendMs', stage);
      phase = 'stream';
      this.activity();
      stream = run.stream();
      this.activeStream = stream;
      let first = false, content = false, firstText = false, firstReasoning = false;
      for (;;) {
        const next = await bounded(() => stream.next(), { signal: this.controller.signal, timeoutMs: null });
        this.activity();
        if (next.done) break;
        const event = next.value;
        if (!first) { timing('firstSDKEventMs', start); first = true; }
        const hasThinking = event.type === 'thinking' && Boolean(event.text);
        const hasText = event.type === 'assistant' && event.message.content.some(part => part.type === 'text' && part.text);
        const visible = hasThinking || hasText;
        if (visible) emittedVisibleContent = true;
        if (event.type === 'tool_call' && event.status === 'completed') {
          this.resetRetryBudget();
        } else if (visible || event.type === 'tool_call') {
          this.pauseRetryWindow();
          this.sawStreamOutputSinceProgress = true;
        }
        if (hasReasoningNeeded(firstReasoning, hasThinking)) { firstReasoning = true; timing('firstReasoningMs', start); }
        if (!firstText && hasText) { firstText = true; timing('firstTextMs', start); }
        if (!content && visible) {
          content = true; timing('firstContentMs', start);
          diagnostics?.firstContent?.(timings.firstContentMs);
        }
        const kind = ['assistant', 'thinking', 'usage', 'tool_call', 'system', 'status', 'user', 'summary'].includes(event.type) ? event.type : 'other';
        counts[kind] = (counts[kind] ?? 0) + 1;
        const names = event.type === 'tool_call' ? [event.name] : event.type === 'assistant'
          ? event.message.content.filter(part => part.type === 'tool_use').map(part => part.name) : [];
        for (const name of names) {
          if (!this.bridge.isAllowedToolName(name)) throw new ProviderError('NATIVE_TOOL_BLOCKED', 'SDK requested an unregistered native tool channel');
        }
        if (event.type === 'thinking') this.emit({ type: 'reasoning', text: event.text });
        if (event.type === 'tool_call') finalSdkText = '';
        if (event.type === 'assistant') for (const part of event.message.content) {
          if (part.type === 'text') {
            finalSdkText += part.text;
            this.emit({ type: 'text', text: part.text });
          }
        }
        if (event.type === 'summary') {
          this.handleSdkSummary(event.status, Boolean(event.fallback), diagnostics);
        }
        if (event.type === 'usage') {
          reported = true;
          this.reportUsage(event.usage);
        }
      }
      phase = 'wait';
      result = await bounded(() => {
        this.waitingRun = Promise.resolve(run.wait());
        return this.waitingRun;
      }, this.options());
      const turnSummary = this.buildTurnSummary(counts, timings, start, result.status);
      this.emit({ type: 'diagnostic', summary: turnSummary });
      if (!reported && result.usage) {
        reported = true;
        this.reportUsage(result.usage);
      }
      if (result.status !== 'finished') throw describeRunFailure(result.error, result.status);
      this.lastTurnRunId ??= result.id ?? null;
      this.lastTurnRequestId ??= result.requestId ?? null;
      this.lastTurnHadSdkSummary = this.sdkSummaryCount > 0;
      this.lastTurnResultText = result.result;
      this.lastTurnStreamText = finalSdkText;
      this.completed = true;
      diagnostics?.result('finished', phase, run, result, undefined, undefined, {
        timings,
        fileProgress: turnSummary.fileProgress,
        sdkPromptTokens: this.lastModelCallContext?.promptTokens,
        modelCallCount: this.modelCallCount,
        sdkSummaries: this.sdkSummaryCount,
        toolCallsDispatched: this.bridge.stats.dispatched,
        parallelBatches: this.parallelBatches,
        maxBatchSize: this.maxBatchSize,
      });
    } catch (error) {
      if (!reported && run?.usage) {
        reported = true;
        this.reportUsage(run.usage);
      }
      const failStatus = this.retryBudgetExceeded ? 'error' : this.controller.signal.aborted ? 'cancelled' : 'error';
      const failedSummary = this.buildTurnSummary(counts, timings, start, failStatus);
      this.emit({ type: 'diagnostic', summary: failedSummary });
      const zeroSideEffects = !emittedVisibleContent && !reported &&
        this.modelCallCount === 0 &&
        this.bridge.stats.dispatched === 0 &&
        (counts.tool_call ?? 0) === 0;
      const lostNativeState = (wasExistingAgent || this.recoveryMode === 'native_checkpoint_resume') &&
        (phase === 'send' || phase === 'stream' || result?.status === 'error') &&
        zeroSideEffects &&
        !this.controller.signal.aborted &&
        (this.store?.integrityFailure || isAgentNotFound(error) || isAgentNotFound(result?.error));
      const failure = lostNativeState
        ? new ProviderError('NATIVE_REUSE_UNAVAILABLE', 'Native SDK state is no longer available',
          [this.store?.integrityFailure ? 'checkpoint_blob_corrupt' : 'sdk_agent_not_found'])
        : this.retryBudgetExceeded
          ? this.retryExhaustedError()
          : this.timedOut ? new ProviderError('TIMEOUT', 'Cursor call timed out') :
            describeNetworkFailure(error, 'Cursor model request') ?? error;
      diagnostics?.result(this.retryBudgetExceeded ? 'error' : this.timedOut ? 'timeout' : this.controller.signal.aborted ? 'cancelled' : 'error', phase, run, result, failure, error, {
        timings,
        fileProgress: failedSummary.fileProgress,
        sdkPromptTokens: this.lastModelCallContext?.promptTokens,
        modelCallCount: this.modelCallCount,
        sdkSummaries: this.sdkSummaryCount,
        toolCallsDispatched: this.bridge.stats.dispatched,
        parallelBatches: this.parallelBatches,
        maxBatchSize: this.maxBatchSize,
      });
      this.emit({ type: 'failure', error: failure });
    } finally {
      this.activeDiagnostics = undefined;
      this.activeRun = undefined;
      this.activeStream = undefined;
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      this.resetRetryBudget();
      this.ended = true;
      this.reconnecting = false;
      this.detach?.();
      try { Promise.resolve(stream?.return?.()).catch(() => {}); } catch {}
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      const token = this.token;
      if (token && this.transport.continuations.get(token) === this) {
        this.recoveryTimer = setTimeout(() => this.transport.expire(token), this.transport.timeoutMs);
        this.recoveryTimer.unref?.();
      }
      if (!this.completed) {
        this.cancelRun(run);
        await this.dispose();
      }
      this.emit({ type: 'done' });
    }
  }
  buildTurnSummary(counts, timings, start, rawStatus) {
    const status = ['finished', 'cancelled', 'error'].includes(rawStatus) ? rawStatus : 'unknown';
    const fileProgress = this.fileProgress?.snapshot();
    return {
      status,
      ...(fileProgress ? { fileProgress } : {}),
      eventCounts: counts,
      timings: { ...timings, runWallMs: Math.round(performance.now() - start) },
      ...(this.stepModelCallCount > 0 || this.stepLastModelCallContext || this.stepSdkSummaryCount > 0 ? {
        sdkContext: {
          ...(this.stepLastModelCallContext ?? {}),
          ...(this.stepLastModelCallId ? { modelCallId: this.stepLastModelCallId } : {}),
          modelCallCount: this.stepModelCallCount,
          ...(this.stepSdkSummaryCount > 0 ? { sdkSummaries: this.stepSdkSummaryCount } : {}),
          ...(this.stepSdkSummaryFallbackCount > 0 ? { sdkSummaryFallbacks: this.stepSdkSummaryFallbackCount } : {}),
          ...(this.sdkSummarized ? { sdkSummarized: true } : {}),
        },
      } : {}),
      toolBridge: {
        ...this.bridge.snapshotStats(),
        parallelBatches: this.parallelBatches,
        maxBatchSize: this.maxBatchSize,
      },
    };
  }
  async seal(committed, fingerprint, { assistantText = '' } = {}) {
    if (!this.agent?.agentId || !this.store || !this.isCurrentEpoch()) {
      this.checkpoint = undefined;
      this.verifiedCheckpoint = undefined;
      return { verified: false, reason: 'session_not_sealable' };
    }
    const sealStart = performance.now();
    const check = await verifyCommittedCheckpoint(this.store, {
      agentId: this.agent.agentId,
      runId: this.lastTurnRunId,
      requestId: this.lastTurnRequestId,
      previous: this.verifiedCheckpoint ?? null,
      expectedPromptText: this.lastTurnPromptText,
      expectedAssistantText: this.lastTurnStreamText === this.lastTurnResultText ? this.lastTurnStreamText : assistantText,
      expectedHadTools: this.bridge.stats.dispatched > 0,
      sdkSummarized: this.lastTurnHadSdkSummary,
    });
    const verifyMs = Math.round(performance.now() - sealStart);
    if (this.disposing || this.controller.signal.aborted || !this.isCurrentEpoch()) {
      return { verified: false, reason: 'session_not_sealable' };
    }
    if (!check.ok) {
      const ms = Math.round(performance.now() - sealStart);
      this.lastSealTiming = { ms, verifyMs, verified: false, reason: check.reason };
      this.lastDiagnostics?.checkpointSeal?.(this.lastSealTiming);
      this.checkpoint = undefined;
      this.verifiedCheckpoint = undefined;
      this.lastDiagnostics?.degradation?.({
        kind: 'checkpoint_verification_failed',
        detail: check.detail ? `${check.reason}:${check.detail}` : check.reason,
      });
      this.path('检查点未通过一致性校验，下轮将按历史重建');
      return { verified: false, reason: check.reason, detail: check.detail };
    }
    this.committedLength = committed.length;
    this.committed = fingerprint;
    this.verifiedCheckpoint = check.proof;
    if (!this.persistent) {
      const ms = Math.round(performance.now() - sealStart);
      this.lastSealTiming = { ms, verifyMs, verified: true };
      this.lastDiagnostics?.checkpointSeal?.(this.lastSealTiming);
      return { verified: true, proof: check.proof };
    }
    this.checkpoint = {
      storeVersion: CHECKPOINT_STORE_VERSION,
      verified: check.proof,
      agentId: this.agent.agentId,
      identity: this.identity,
      configIdentity: this.configIdentity,
      agentIdentity: this.agentIdentity,
      accountRef: this.accountRef,
      baseModelId: this.request.model?.id ?? null,
      workspace: this.workspace,
      workspacePath: this.workspacePath,
      remote: this.remote,
      committedLength: committed.length,
      committed: fingerprint,
      ...(this.sdkSummarized ? { sdkSummarized: true } : {}),
    };
    const markerStart = performance.now();
    this.marker = await finishTurn(this.directory, this.checkpoint).catch(() => undefined);
    const markerMs = Math.round(performance.now() - markerStart);
    const ms = Math.round(performance.now() - sealStart);
    this.lastSealTiming = { ms, verifyMs, markerMs, verified: true };
    this.lastDiagnostics?.checkpointSeal?.(this.lastSealTiming);
    return { verified: true, proof: check.proof };
  }
  async dispose() {
    if (this.disposing) return this.disposing;
    const expired = Promise.withResolvers();
    const retirement = (async () => {
      clearTimeout(this.watchdog); this.watchdog = undefined; clearTimeout(this.idleTimer); clearTimeout(this.recoveryTimer); clearTimeout(this.handoffTimer);
      this.handoffTimer = undefined;
      this.resetRetryBudget();
      this.bridge.close();
      try { Promise.resolve(this.activeStream?.return?.()).catch(() => {}); } catch {}
      this.cancelRun(this.activeRun);
      await this.allocating?.catch(() => {});
      await this.verifying?.catch(() => {});
      await this.sealing?.catch(() => {});
      const agent = this.agent ?? await this.acquiringAgent?.catch(() => {});
      const store = this.store ?? await this.openingStore?.catch(() => {});
      this.cancelRun(await this.sending?.catch(() => {}), true);
      await this.retireResources({
        directory: this.directory, agent, store, deadline: expired.promise,
        cancellingRun: this.cancellingRun, drainingRun: this.drainingRun,
        publishCompleted: async () => {
          if (!this.checkpoint || this.superseded) return false;
          try {
            if (this.marker) await releaseCompleted(this.directory, this.marker);
            else await publish(this.directory, this.checkpoint);
            return true;
          } catch { return false; }
        },
      });
    })();
    this.transport.trackRetirement(retirement).catch(() => {});
    this.disposing = bounded(() => retirement, { timeoutMs: this.transport.disposeTimeoutMs }).catch(() => {
      expired.resolve(false);
    }).finally(() => {
      this.closed = true;
      this.transport.retire(this);
    });
    return this.disposing;
  }
}

function hasReasoningNeeded(already, hasThinking) {
  return !already && hasThinking;
}
