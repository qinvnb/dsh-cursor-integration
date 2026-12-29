import { createHash, randomUUID } from 'node:crypto';
import { RuntimeSession } from './runtime.js';
import { bounded, ProviderError } from './provider.js';
import { agentSessionIdentity, beginContinuationHash, bridgeIdentity, createHistoryHasher, historyIdentity, stableHistory, isPrunedHistory } from './native.js';
import { claim, hasUsableCheckpointSync, publish } from './checkpoints.js';
import { openCheckpointStore } from './checkpoint-store.js';
import { extractWorkspacePath, isRemoteContext, latestRuntimeContext } from './request-context.js';
import { describeCatalogFailure } from './network.js';

function suffixImagesResolvable(suffix, requestImages) {
  for (const message of suffix) {
    for (const part of message.content ?? []) {
      if (part.type !== 'image' || part.offloaded) continue;
      const hasBytes = Boolean(part.sdkData || (Number.isSafeInteger(part.sdkImage) && requestImages?.[part.sdkImage - 1]));
      if (!hasBytes) return false;
    }
  }
  return true;
}

function raceBounded(promise, { timeoutMs = 5000, signal } = {}) {
  if (signal?.aborted) return Promise.reject(new ProviderError('ABORTED', 'Request cancelled'));
  const target = Promise.resolve(promise);
  let timer;
  let onAbort;
  const racers = [target];
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    racers.push(new Promise(resolve => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }));
  }
  if (signal) {
    racers.push(new Promise((_, reject) => {
      onAbort = () => reject(new ProviderError('ABORTED', 'Request cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
    }));
  }
  return Promise.race(racers).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function matchHistoryBoundary(candidate, hasher, requestImages, { allowExactLength = false, checkImages = true } = {}) {
  const history = hasher.history;
  const size = candidate?.committedLength;
  if (!Number.isSafeInteger(size) || size < 1) {
    return { ok: false, kind: 'append_mismatch' };
  }
  if (size > history.length) {
    return { ok: false, kind: 'rewritten' };
  }
  if (!allowExactLength && size === history.length) {
    return { ok: false, kind: 'append_mismatch' };
  }
  if (candidate.committed !== hasher.hashPrefix(size)) {
    return { ok: false, kind: 'rewritten' };
  }
  const suffix = history.slice(size);
  if (!suffix.every(m => m.role === 'user')) {
    return { ok: false, kind: 'append_mismatch' };
  }
  if (checkImages && !suffixImagesResolvable(suffix, requestImages)) {
    return { ok: false, kind: 'unresolved_image' };
  }
  return { ok: true, suffix };
}

function matchesReusableCandidate(candidate, probe = {}, hasher) {
  if (!candidate || typeof candidate !== 'object') return false;
  const {
    accountRef,
    baseModelId,
    configIdentity,
    messages,
    images,
    allowExactLength = false,
    requireAccountMatch = false,
  } = probe;
  if (requireAccountMatch && (!configIdentity || !Array.isArray(messages))) {
    return false;
  }
  if (accountRef) {
    if (typeof candidate.accountRef === 'string' && candidate.accountRef) {
      if (candidate.accountRef !== accountRef) return false;
    } else if (requireAccountMatch) {
      return false;
    }
  }
  if (configIdentity) {
    if (typeof candidate.configIdentity === 'string' && candidate.configIdentity) {
      if (candidate.configIdentity !== configIdentity) return false;
    } else if (requireAccountMatch) {
      return false;
    } else if (baseModelId) {
      const candidateModelId = candidate.baseModelId ?? candidate.request?.model?.id ?? null;
      if (candidateModelId && candidateModelId !== baseModelId) return false;
    }
  } else if (baseModelId) {
    const candidateModelId = candidate.baseModelId ?? candidate.request?.model?.id ?? null;
    if (candidateModelId && candidateModelId !== baseModelId) return false;
  }
  if (Array.isArray(messages)) {
    const boundary = matchHistoryBoundary(candidate, hasher ?? createHistoryHasher(messages), images, {
      allowExactLength,
      checkImages: images !== undefined,
    });
    if (!boundary.ok) return false;
  }
  return true;
}

export class CursorTransport {
  constructor(options = {}) {
    this.loadSDK = options.loadSDK ?? (() => import('@cursor/sdk'));
    this.loadSqliteStore = options.loadSqliteStore ?? (() => import('@cursor/sdk/sqlite'));
    this.openStore = options.openStore ?? ((directory, opts) => openCheckpointStore(directory, { ...opts, loadSqliteStore: this.loadSqliteStore }));
    this.timeoutMs = options.timeoutMs ?? 1800000;
    this.continuationTTLMs = options.continuationTTLMs ?? Math.max(this.timeoutMs, 4 * 60 * 60 * 1000);
    this.catalogTimeoutMs = options.catalogTimeoutMs ?? 30000;
    this.catalogTTL = options.catalogTTL ?? 300000;
    this.now = options.now ?? Date.now;
    this.networkScope = options.networkScope ?? (action => action());
    this.networkRoute = options.networkScope ? 'proxy' : 'direct';
    this.agentHttpProtocol = options.agentHttpProtocol;
    this.enableAgentRetries = options.enableAgentRetries ?? false;
    this.maxConsecutiveSdkRetries = options.maxConsecutiveSdkRetries ?? 3;
    this.maxNoProgressStreamRetries = options.maxNoProgressStreamRetries ?? 2;
    this.maxRetryWindowMs = options.maxRetryWindowMs ?? 60000;
    this.toolBatchIdleMs = options.toolBatchIdleMs ?? 35;
    this.toolBatchMaxMs = options.toolBatchMaxMs ?? 250;
    this.requestDiagnostics = options.requestDiagnostics;
    this.replaceSystemPrompt = options.replaceSystemPrompt ?? false;
    this.checkpointRoot = options.checkpointRoot;
    this.onPath = options.onPath ?? (() => {});
    this.onCleanupDeferred = options.onCleanupDeferred ?? (() => {});
    this.disposeTimeoutMs = options.disposeTimeoutMs ?? 5000;
    this.sessionEpochs = options.sessionEpochs ?? new Map();
    this.lazyPrompt = true;
    this.closed = false;
    this.catalogs = new Map();
    this.catalogRequests = new Map();
    this.catalogController = new AbortController();
    this.sessions = new Set();
    this.idle = new Map();
    this.continuations = new Map();
    this.submitted = new Map();
    this.retirements = new Set();
  }
  getSessionEpoch(sessionId) {
    return sessionId ? (this.sessionEpochs.get(sessionId) ?? 0) : 0;
  }
  advanceSessionEpoch(sessionId, minEpoch = 0) {
    if (!sessionId) return 0;
    const next = Math.max(this.getSessionEpoch(sessionId), minEpoch) + 1;
    this.sessionEpochs.set(sessionId, next);
    return next;
  }
  syncSessionEpoch(sessionId, epoch) {
    if (!sessionId || !Number.isSafeInteger(epoch)) return;
    if (epoch > this.getSessionEpoch(sessionId)) this.sessionEpochs.set(sessionId, epoch);
  }
  assertCurrentEpoch(sessionId, epoch) {
    if (!sessionId || !Number.isSafeInteger(epoch) || epoch <= 0) return;
    if (this.getSessionEpoch(sessionId) !== epoch) {
      throw new ProviderError('ABORTED', 'Session was superseded by a newer turn', ['superseded_session_epoch']);
    }
  }
  isCurrentEpoch(session) {
    if (!session?.sessionId || session.request?.purpose || !session.epoch) return true;
    return this.sessionEpochs.get(session.sessionId) === session.epoch;
  }
  settleSession(session, { timeoutMs = 5000, signal } = {}) {
    const doneWait = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(2000, Math.max(50, Math.floor(timeoutMs / 2))) : 2000;
    const cleanup = raceBounded(Promise.resolve(session.done).catch(() => {}), { timeoutMs: doneWait })
      .catch(() => {})
      .then(() => session.dispose())
      .catch(() => {});
    this.trackRetirement(cleanup);
    return raceBounded(cleanup, { timeoutMs, signal });
  }
  trackRetirement(promise) {
    const tracked = Promise.resolve(promise).finally(() => this.retirements.delete(tracked));
    this.retirements.add(tracked);
    return tracked;
  }
  check(key, signal) {
    if (this.closed) throw new ProviderError('DISPOSED', 'Transport closed');
    if (typeof key !== 'string' || !key.trim()) throw new ProviderError('MISSING_CREDENTIAL', 'An explicit Cursor credential is required');
    if (signal?.aborted) throw new ProviderError('ABORTED', 'Request cancelled');
  }
  async catalog(apiKey, signal, { refresh = false } = {}) {
    this.check(apiKey, signal);
    const digest = createHash('sha256').update(apiKey).digest('hex');
    const cached = this.catalogs.get(digest);
    if (!refresh && cached?.until > this.now()) return structuredClone(cached.models);
    try {
      let operation = this.catalogRequests.get(digest);
      if (!operation) {
        operation = bounded(() => this.networkScope(async () => {
          const sdk = await this.loadSDK();
          if (this.closed || this.catalogRequests.get(digest) !== operation) throw new ProviderError('ABORTED', 'Catalog query expired');
          return sdk.Cursor.models.list({ apiKey });
        }), { signal: this.catalogController.signal, timeoutMs: this.catalogTimeoutMs }).then(models => {
          if (this.closed) throw new ProviderError('DISPOSED', 'Transport closed');
          this.catalogs.delete(digest);
          this.catalogs.set(digest, { models: structuredClone(models), until: this.now() + this.catalogTTL });
          if (this.catalogs.size > 8) this.catalogs.delete(this.catalogs.keys().next().value);
          return models;
        }).catch(error => {
          const failure = describeCatalogFailure(error);
          if (failure.code === 'CURSOR_AUTH_FAILED') this.catalogs.delete(digest);
          throw failure;
        }).finally(() => { this.catalogRequests.delete(digest); });
        this.catalogRequests.set(digest, operation);
      }
      return structuredClone(await bounded(() => operation, { signal, timeoutMs: null }));
    } catch (error) {
      const failure = describeCatalogFailure(error);
      if (!refresh && !this.closed && !signal?.aborted && this.catalogs.has(digest) &&
        ['TIMEOUT', 'CURSOR_NETWORK_TIMEOUT', 'CURSOR_CONNECTION_RESET', 'CURSOR_CONNECTION_UNAVAILABLE', 'CURSOR_RATE_LIMITED', 'CURSOR_SERVICE_FAILED'].includes(failure.code)) {
        return structuredClone(this.catalogs.get(digest).models);
      }
      throw failure;
    }
  }
  retire(session) { this.sessions.delete(session); }
  expire(token) { this.continuations.delete(token); }
  hasActiveContinuation(sessionId, token) {
    if (!sessionId) return false;
    if (typeof token === 'string' && token) {
      const session = this.continuations.get(token);
      return Boolean(session && session.sessionId === sessionId && !session.ended && !session.controller.signal.aborted && this.isCurrentEpoch(session));
    }
    for (const session of this.continuations.values()) {
      if (session.sessionId === sessionId && !session.ended && !session.controller.signal.aborted && this.isCurrentEpoch(session)) {
        return true;
      }
    }
    return false;
  }
  async releaseIdleSession(sessionId, { timeoutMs = 5000, signal } = {}) {
    if (!sessionId) return false;
    const cached = this.idle.get(sessionId);
    if (!cached) return false;
    this.idle.delete(sessionId);
    clearTimeout(cached.idleTimer);
    cached.idleTimer = undefined;
    // Release the in-memory idle agent cleanly so its disk marker atomically
    // transitions from idle-<pid> to ready-* for cross-channel checkpoint resume.
    await raceBounded(Promise.resolve(cached.dispose()).catch(() => {}), { timeoutMs, signal });
    return true;
  }
  async abortSessionContinuations(sessionId, { timeoutMs = 5000, signal, beforeEpoch } = {}) {
    if (!sessionId) return 0;
    const staleSessions = new Set();
    const detachedTokens = [];
    for (const [token, session] of this.continuations.entries()) {
      if (session.sessionId !== sessionId) continue;
      if (beforeEpoch !== undefined && (session.epoch ?? 0) >= beforeEpoch) continue;
      detachedTokens.push(token);
      staleSessions.add(session);
    }
    for (const session of this.sessions) {
      if (session.sessionId !== sessionId || session.request?.purpose) continue;
      if (this.idle.get(sessionId) === session) continue;
      if (beforeEpoch !== undefined && (session.epoch ?? 0) >= beforeEpoch) continue;
      staleSessions.add(session);
    }
    if (!staleSessions.size) return 0;
    for (const token of detachedTokens) {
      this.continuations.delete(token);
      this.submitted.delete(token);
    }
    const cleanups = [];
    for (const session of staleSessions) {
      // Detach synchronously before awaiting so concurrent callers cannot grab
      // a stale continuation or observe a false-positive active continuation.
      if (session.token && this.continuations.get(session.token) === session) {
        this.continuations.delete(session.token);
        this.submitted.delete(session.token);
      }
      clearTimeout(session.recoveryTimer);
      session.recoveryTimer = undefined;
      clearTimeout(session.handoffTimer);
      session.handoffTimer = undefined;
      session.token = undefined;
      session.superseded = true;
      session.checkpoint = undefined;
      session.bridge.close();
      session.controller.abort();
      cleanups.push(this.settleSession(session, { timeoutMs }));
    }
    const all = Promise.allSettled(cleanups);
    await raceBounded(all, { timeoutMs, signal });
    return staleSessions.size;
  }
  hasReusableNativeState(sessionId, probe = {}) {
    if (!sessionId) return null;
    if (!probe.excludeContinuation && this.hasActiveContinuation(sessionId)) return 'continuation';
    const hasher = probe.historyHasher && probe.historyHasher.sourceMessages === probe.messages ? probe.historyHasher : (Array.isArray(probe.messages) ? createHistoryHasher(probe.messages) : undefined);
    const cached = this.idle.get(sessionId);
    if (cached && !cached.closed && !cached.controller.signal.aborted && cached.verifiedCheckpoint && matchesReusableCandidate(cached, probe, hasher)) {
      return 'idle';
    }
    if (this.checkpointRoot && hasUsableCheckpointSync(this.checkpointRoot, sessionId, {
      baseModelId: probe.baseModelId,
      accountRef: probe.accountRef,
      now: this.now,
      matches: data => matchesReusableCandidate(data, probe, hasher),
    })) {
      return 'checkpoint';
    }
    const peerCached = probe.peerTransport?.idle?.get(sessionId);
    if (peerCached && !peerCached.closed && !peerCached.controller.signal.aborted &&
      peerCached.persistent && peerCached.checkpoint && peerCached.verifiedCheckpoint &&
      matchesReusableCandidate(peerCached, probe, hasher)) {
      return 'peer_idle';
    }
    return null;
  }
  submittedRequest(token, session, identity, historyHash) {
    const entry = {
      identity,
      history: historyHash,
      until: this.now() + this.timeoutMs,
    };
    for (const [key, value] of this.submitted) if (value.failure && value.until <= this.now()) this.submitted.delete(key);
    this.submitted.set(token, entry);
    const failed = [...this.submitted].filter(([, value]) => value.failure);
    for (const [key] of failed.slice(0, Math.max(0, failed.length - 128))) this.submitted.delete(key);
    session.submission = { token, entry };
  }
  start(request, restore) {
    this.check(request.apiKey, request.signal);
    const session = new RuntimeSession(this, request, restore);
    session.bindSignal(request.signal);
    this.sessions.add(session);
    session.launch();
    return session;
  }
  async continue(request) {
    this.check(request.apiKey, request.signal);
    request.assertRouteCurrent?.();
    const session = this.continuations.get(request.continuation);
    if (!session) {
      const previous = this.submitted.get(request.continuation);
      if (previous && (!previous.failure || previous.until > this.now())) {
        if (previous.identity !== bridgeIdentity(request) || previous.history !== historyIdentity(stableHistory(request.messages))) {
          throw new ProviderError('CONTINUATION_IDENTITY_MISMATCH', 'Submitted continuation does not match this request');
        }
        throw previous.failure ?? new ProviderError('CONTINUATION_BUSY', 'Tool results have already been submitted; the continuation is still running');
      }
      throw new ProviderError('CONTINUATION_UNAVAILABLE', 'Native continuation state was lost or expired');
    }
    if (session.sessionId !== request.sessionId || session.request?.purpose !== request.purpose) {
      throw new ProviderError('CONTINUATION_IDENTITY_MISMATCH', 'Continuation configuration changed');
    }
    if (session.busy) throw new ProviderError('CONTINUATION_BUSY', 'Continuation already in use');
    if (!this.isCurrentEpoch(session)) {
      throw new ProviderError('ABORTED', 'Session was superseded by a newer turn', ['superseded_session_epoch']);
    }
    const reqIdentity = bridgeIdentity(request);
    const identityChanged = session.identity !== reqIdentity;
    const history = stableHistory(request.messages);
    const hash = beginContinuationHash(history, session.prefix.length);
    const changed = hash.prefixHash !== session.prefixHash;
    const pruned = changed && isPrunedHistory(session.prefix, history.slice(0, session.prefix.length));
    if (session.ended || (changed && !pruned) || identityChanged) {
      const historyRebuild = session.ended || (changed && !pruned);
      const nextRemote = isRemoteContext(request.system, request.messages);
      const boundaryChanged = !historyRebuild && session.remote !== nextRemote;
      for (const call of session.pendingCalls) {
        const calls = request.messages.flatMap(m => m.role === 'assistant' ? m.content : [])
          .filter(p => p.type === 'tool-call' && p.id === call.id);
        const results = request.messages.filter(m => m.role === 'tool' && m.toolCallId === call.id);
        if (calls.length !== 1 || results.length !== 1 || calls[0].name !== call.name || calls[0].arguments !== call.arguments) {
          throw new ProviderError('TOOL_RESULT_MISMATCH', 'Recovery requires the exact persisted call and result');
        }
      }
      // A terminal refusal may arrive while the host is still running tools.
      // Rebuilding with the same model would send the rejected request again.
      if (session.ended && session.request.model?.id === request.model?.id) {
        const refusal = session.queue.find(e => e.type === 'failure' && e.error?.code === 'CURSOR_REGION_RESTRICTED');
        if (refusal) throw refusal.error;
      }
      // Reserve the handoff before yielding. Expiry and supersession may still
      // detach it, so check ownership again before touching the running agent.
      session.busy = true;
      let retiring = false;
      try {
        await request.resolveAllImages?.(request.signal);
        this.check(request.apiKey, request.signal);
        request.assertRouteCurrent?.();
        if (!this.isCurrentEpoch(session) || this.continuations.get(request.continuation) !== session) {
          throw new ProviderError('ABORTED', 'Continuation expired or was superseded during recovery');
        }
        const original = typeof request.prompt === 'function' ? request.prompt() : request.prompt;
        const suffix = historyRebuild
          ? '\nRecovery task: Tool results are authoritative. Explain completed results and remaining work. Do not execute or request any tools or repeat completed commands.'
          : '\nRecovery note: Model, tools, or system configuration changed while host tools were running. Persisted tool results in the conversation history are authoritative and already completed. Do not repeat completed tool calls; continue the remaining work with the current configuration.';
        const text = (typeof original === 'string' ? original : original.text) + suffix;
        const reasonCode = historyRebuild
          ? (session.ended ? 'stream_ended_mid_tool' : 'history_rewritten_mid_tool')
          : boundaryChanged ? 'execution_boundary_changed' : 'config_changed_mid_tool';
        const label = historyRebuild
          ? '按已保存的工具结果重建'
          : boundaryChanged ? '执行环境边界已变化，按已保存历史重建' : '配置已变化，按已保存历史重建';
        const prompt = typeof original === 'string' ? text : { ...original, text };
        const tools = historyRebuild ? [] : request.tools;
        request.checkSemanticRebuildBudget?.(reasonCode, prompt, tools);
        // A rejected preflight leaves the handoff available for a retry with the
        // same completed tools and a different window or compacted history.
        retiring = true;
        session.token = undefined;
        clearTimeout(session.recoveryTimer);
        session.recoveryTimer = undefined;
        clearTimeout(session.handoffTimer);
        session.handoffTimer = undefined;
        session.superseded = true;
        session.checkpoint = undefined;
        session.bridge.close();
        session.controller.abort();
        await this.settleSession(session, { timeoutMs: 5000, signal: request.signal });
        this.check(request.apiKey, request.signal);
        request.assertRouteCurrent?.();
        if (!this.isCurrentEpoch(session) || this.continuations.get(request.continuation) !== session) {
          throw new ProviderError('ABORTED', 'Session was superseded by a newer turn', ['superseded_session_epoch']);
        }
        this.onPath(request.sessionId, label);
        const recovered = this.start({
          ...request,
          tools,
          prompt,
        }, {
          reason: label,
          reasonCode,
          recoveryMode: 'semantic_rebuild',
          epoch: session.epoch,
        });
        this.expire(request.continuation);
        this.submittedRequest(request.continuation, recovered, reqIdentity, historyIdentity(history));
        return recovered;
      } finally {
        session.busy = false;
        if (retiring && this.continuations.get(request.continuation) === session) {
          session.ended = true;
          session.recoveryTimer = setTimeout(() => this.expire(request.continuation), this.timeoutMs);
          session.recoveryTimer.unref?.();
        }
      }
    }
    const ids = session.pendingCalls.map(call => call.id);
    const batch = session.bridge.results(request.messages, ids);
    if (pruned) session.historyPruned = true;
    session.bindSignal(request.signal);
    clearTimeout(session.recoveryTimer);
    session.recoveryTimer = undefined;
    clearTimeout(session.handoffTimer);
    session.handoffTimer = undefined;
    this.expire(request.continuation);
    session.token = undefined;
    session.recoveryMode = 'native_tool_continuation';
    session.beginStep();
    this.submittedRequest(request.continuation, session, reqIdentity, hash.finish());
    session.bridge.resume(request.messages, ids, batch);
    session.resetRetryBudget();
    session.activity();
    return session;
  }
  async acquire(request) {
    this.check(request.apiKey, request.signal);
    request.assertRouteCurrent?.();
    if (request.continuation) return this.continue(request);
    // Any non-continuation, non-auxiliary request for a session advances the
    // cross-channel session epoch and supersedes any previously suspended
    // continuation or in-flight run for that session.
    let epoch;
    if (!request.purpose && request.sessionId) {
      if (Number.isSafeInteger(request.sessionEpoch) && request.sessionEpoch > 0) {
        this.assertCurrentEpoch(request.sessionId, request.sessionEpoch);
        epoch = request.sessionEpoch;
      } else {
        epoch = this.advanceSessionEpoch(request.sessionId);
      }
      await this.abortSessionContinuations(request.sessionId, { signal: request.signal, beforeEpoch: epoch });
      this.check(request.apiKey, request.signal);
      request.assertRouteCurrent?.();
      this.assertCurrentEpoch(request.sessionId, epoch);
    }
    const hasher = request.historyHasher && request.historyHasher.sourceMessages === request.messages ? request.historyHasher : createHistoryHasher(request.messages);
    const history = hasher.history;
    const snapshot = latestRuntimeContext(request.messages).find(m => m.source.kind === 'runtime-context');
    const workspace = snapshot?.source.sections?.find(s => s.name === 'working-directory:current')?.text;
    const workspacePath = extractWorkspacePath(request.messages);
    const remote = isRemoteContext(request.system, request.messages);
    const nextAgentIdentity = agentSessionIdentity({ ...request, remote });
    if (epoch !== undefined) this.assertCurrentEpoch(request.sessionId, epoch);
    const cached = !request.purpose && this.idle.get(request.sessionId);
    let reason = '未找到可用检查点', reasonCode = 'no_checkpoint', saved;
    if (cached) {
      this.idle.delete(request.sessionId); clearTimeout(cached.idleTimer);
      const boundary = matchHistoryBoundary(cached, hasher, request.images);
      if (cached.agentIdentity === nextAgentIdentity && boundary.ok) {
        try {
          await cached.activate(request, boundary.suffix, { workspace, workspacePath, epoch });
          if (epoch !== undefined && this.getSessionEpoch(request.sessionId) !== epoch) {
            cached.superseded = true;
            cached.checkpoint = undefined;
            await cached.dispose();
            throw new ProviderError('ABORTED', 'Session was superseded by a newer turn', ['superseded_session_epoch']);
          }
          return cached;
        } catch (error) {
          cached.superseded = true;
          cached.checkpoint = undefined;
          await cached.dispose();
          if (request.signal?.aborted ||
            (error instanceof ProviderError && ['DISPOSED', 'MISSING_CREDENTIAL', 'ABORTED', 'ACCOUNT_ROUTE_CHANGED', 'CURSOR_RATE_LIMITED'].includes(error.code))) {
            throw error;
          }
          if (request.requireNativeReuse) {
            throw error instanceof ProviderError && error.code === 'NATIVE_REUSE_UNAVAILABLE'
              ? error
              : new ProviderError('NATIVE_REUSE_UNAVAILABLE', 'Native session activation failed', ['idle_activate_failed']);
          }
          // Single-account / default-account idle marker loss: fall through cleanly
          // to checkpoint claim or semantic_rebuild instead of surfacing raw ENOENT.
          reason = '内存会话激活失败';
          reasonCode = 'idle_activate_failed';
        }
      } else {
        if (cached.remote !== remote) {
          reason = '执行环境边界已变化';
          reasonCode = 'execution_boundary_changed';
        } else if (cached.agentIdentity !== nextAgentIdentity) {
          reason = '账号、模型或系统提示已变化';
          reasonCode = 'identity_changed';
        } else if (boundary.kind === 'rewritten') {
          reason = '历史已压缩、裁剪或修改';
          reasonCode = 'history_rewritten';
          // Discard superseded pre-compaction checkpoint directly instead of publishing it back to disk.
          cached.checkpoint = undefined;
        } else if (boundary.kind === 'unresolved_image') {
          reason = '新增消息含未解析图片';
          reasonCode = 'unresolved_image_input';
        } else {
          reason = '历史与会话追加条件不匹配';
          reasonCode = 'append_boundary_mismatch';
        }
        await cached.dispose();
      }
    }
    if (epoch !== undefined) this.assertCurrentEpoch(request.sessionId, epoch);
    const preserveReason = reasonCode === 'history_rewritten' || reasonCode === 'execution_boundary_changed';
    if (this.checkpointRoot && request.sessionId && !request.purpose) {
      try {
        saved = await claim(this.checkpointRoot, request.sessionId, data => {
          const matchesIdentity = data.agentIdentity
            ? data.agentIdentity === nextAgentIdentity
            : (data.identity === bridgeIdentity(request) && data.workspace === workspace);
          if (!matchesIdentity) {
            if (!preserveReason) {
              reason = '账号、模型或系统提示不匹配';
              reasonCode = 'checkpoint_identity_mismatch';
            }
            return false;
          }
          const boundary = matchHistoryBoundary(data, hasher, request.images);
          if (!boundary.ok) {
            if (boundary.kind === 'unresolved_image') {
              if (!preserveReason) {
                reason = '新增消息含未解析图片';
                reasonCode = 'unresolved_image_input';
              }
            } else {
              const rewritten = boundary.kind === 'rewritten';
              if (rewritten || !preserveReason) {
                reason = '历史与检查点不匹配';
                reasonCode = rewritten ? 'history_rewritten' : 'checkpoint_history_mismatch';
              }
            }
            return false;
          }
          return true;
        }, (message, code) => {
          if (!preserveReason) {
            reason = message;
            if (code) reasonCode = code;
          }
        });
      } catch {
        if (!preserveReason) {
          reason = '无法读取检查点';
          reasonCode = 'checkpoint_read_failed';
        }
      }
    }
    if (epoch !== undefined && this.getSessionEpoch(request.sessionId) !== epoch) {
      if (saved) await publish(saved.directory, saved.metadata).catch(() => this.onCleanupDeferred('CHECKPOINT_RELEASE'));
      throw new ProviderError('ABORTED', 'Session was superseded by a newer turn', ['superseded_session_epoch']);
    }
    try {
      request.assertRouteCurrent?.();
    } catch (error) {
      if (saved) await publish(saved.directory, saved.metadata).catch(() => this.onCleanupDeferred('CHECKPOINT_RELEASE'));
      throw error;
    }
    if (!saved && request.requireNativeReuse) {
      throw new ProviderError('NATIVE_REUSE_UNAVAILABLE', reason, [reasonCode]);
    }
    if (!saved) {
      await request.resolveAllImages?.(request.signal);
      this.check(request.apiKey, request.signal);
      request.assertRouteCurrent?.();
      if (epoch !== undefined) this.assertCurrentEpoch(request.sessionId, epoch);
    }
    if (!saved && !request.purpose && request.checkSemanticRebuildBudget) {
      request.checkSemanticRebuildBudget(reasonCode);
    }
    const retireBeforeMs = this.now();
    try {
      return this.start(request, {
        saved,
        workspace,
        workspacePath,
        reason,
        reasonCode,
        retireBeforeMs,
        epoch,
        recoveryMode: saved ? 'native_checkpoint_resume' : undefined,
      });
    } catch (error) {
      if (saved) await publish(saved.directory, saved.metadata).catch(() => this.onCleanupDeferred('CHECKPOINT_RELEASE'));
      throw error;
    }
  }
  async cache(session, messages, content) {
    if (this.closed || !this.isCurrentEpoch(session)) {
      session.superseded = true;
      session.checkpoint = undefined;
      await session.dispose();
      return;
    }
    const committed = [...stableHistory(messages), { role: 'assistant', content }];
    await session.done;
    if (this.closed || !this.isCurrentEpoch(session)) {
      session.superseded = true;
      session.checkpoint = undefined;
      await session.dispose();
      return;
    }
    const assistantText = content
      .filter(p => p?.type === 'text' && typeof p.text === 'string')
      .map(p => p.text)
      .join('');
    session.sealing = session.seal(committed, historyIdentity(committed), { assistantText });
    const sealed = await bounded(() => session.sealing, {
      signal: session.controller.signal, timeoutMs: 5000,
    }).catch(() => undefined);
    if (!sealed?.verified || this.closed || !this.isCurrentEpoch(session)) {
      session.superseded = true;
      session.checkpoint = undefined;
      session.verifiedCheckpoint = undefined;
      await session.dispose();
      return;
    }
    const previous = this.idle.get(session.sessionId);
    if (previous && previous !== session) {
      this.idle.delete(session.sessionId);
      await previous.dispose();
      if (this.closed || !this.isCurrentEpoch(session)) {
        session.superseded = true;
        session.checkpoint = undefined;
        await session.dispose();
        return;
      }
    }
    this.idle.set(session.sessionId, session);
    session.idleTimer = setTimeout(() => {
      if (this.idle.get(session.sessionId) === session) this.idle.delete(session.sessionId);
      void session.dispose();
    }, this.timeoutMs);
    session.idleTimer.unref?.();
    while (this.idle.size > 8) {
      const oldest = this.idle.entries().next().value;
      this.idle.delete(oldest[0]); await oldest[1].dispose();
    }
  }
  async *stream(input) {
    const request = { ...input, messages: input.messages ?? [] };
    this.check(request.apiKey, request.signal);
    if (request.system !== undefined && typeof request.system !== 'string') throw new ProviderError('INVALID_SYSTEM_PROMPT', 'System prompt must be a string');
    const session = await this.acquire(request);
    session.busy = true;
    const content = [];
    let handedOff = false, done = false;
    const checkAborted = () => {
      if (request.signal?.aborted || session.controller.signal.aborted || !this.isCurrentEpoch(session)) {
        session.controller.abort();
        throw new ProviderError('ABORTED', 'Request cancelled or superseded');
      }
    };
    try {
      for (;;) {
        checkAborted();
        const event = await bounded(() => session.take(), { signal: session.controller.signal, timeoutMs: null });
        checkAborted();
        if (event.type === 'failure') throw event.error;
        if (event.type === 'done') { done = session.completed; break; }
        if (['text', 'reasoning'].includes(event.type) && event.text) {
          const last = content.at(-1);
          if (last?.type === event.type) last.text += event.text;
          else content.push({ type: event.type, text: event.text });
        } else if (event.type === 'tool-call') {
          content.push({ type: 'tool-call', id: event.id, name: event.name, arguments: event.arguments });
        }
        yield event;
        if (event.type !== 'tool-call') continue;

        const batchStarted = performance.now();
        const calls = [event];
        const drainQueued = function* () {
          let progressed = false;
          while (session.queue.length) {
            checkAborted();
            const head = session.queue[0];
            if (head.type === 'tool-call') {
              const call = session.queue.shift();
              calls.push(call);
              content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments });
              yield call;
              progressed = true;
              continue;
            }
            if (head.type === 'failure') {
              session.queue.shift();
              throw head.error;
            }
            if (head.type === 'done' || head.type === 'text' || head.type === 'reasoning') {
              break;
            }
            // Non-terminal metadata side-events (timing, path, validation-error, model-call-usage, etc.)
            const side = session.queue.shift();
            yield side;
            progressed = true;
          }
          return progressed;
        };
        yield* drainQueued();
        // Yield one microtask so synchronously-scheduled parallel tool calls coalesce with zero timer delay.
        await Promise.resolve();
        checkAborted();
        yield* drainQueued();

        // When the SDK announced multiple parallel tool calls via `tool-requests-listed` / `tool-call-started`,
        // briefly coalesce adjacent frames so DSH executes the full batch in parallel in one step.
        while (!session.ended && !session.controller.signal.aborted && !request.signal?.aborted) {
          const expected = session.expectedParallelBridgeCalls(calls.length);
          if (calls.length >= expected) break;
          const elapsed = performance.now() - batchStarted;
          const remaining = this.toolBatchMaxMs - elapsed;
          if (remaining <= 0) break;
          await session.waitForQueueOrTimeout(Math.min(this.toolBatchIdleMs, remaining));
          checkAborted();
          const progressed = yield* drainQueued();
          if (!progressed) break;
        }

        checkAborted();
        const failureIndex = session.queue.findIndex(item => item.type === 'failure');
        if (failureIndex >= 0) {
          const [failureEvent] = session.queue.splice(failureIndex, 1);
          throw failureEvent.error;
        }

        const coalesceMs = Math.round(performance.now() - batchStarted);
        const expectedFinal = session.expectedParallelBridgeCalls(calls.length);
        session.recordToolBatch(calls.length, expectedFinal, coalesceMs);
        yield { type: 'tool-batch', count: calls.length, expected: expectedFinal, coalesceMs };

        session.pendingCalls = calls;
        session.prefix = stableHistory(request.messages);
        session.prefixHash = historyIdentity(session.prefix);
        if (this.closed || !this.isCurrentEpoch(session)) {
          session.superseded = true;
          session.checkpoint = undefined;
          session.controller.abort();
          throw new ProviderError('ABORTED', 'Session was superseded by a newer turn');
        }
        session.token = randomUUID();
        this.continuations.set(session.token, session);
        if (session.ended && !session.recoveryTimer) {
          const token = session.token;
          session.recoveryTimer = setTimeout(() => this.expire(token), this.timeoutMs);
          session.recoveryTimer.unref?.();
        }
        if (Number.isFinite(this.continuationTTLMs) && this.continuationTTLMs > 0) {
          const token = session.token;
          clearTimeout(session.handoffTimer);
          session.handoffTimer = setTimeout(() => {
            if (this.continuations.get(token) !== session) return;
            this.expire(token);
            session.token = undefined;
            session.superseded = true;
            session.checkpoint = undefined;
            session.bridge.close();
            session.controller.abort();
            void this.settleSession(session, { timeoutMs: 5000 });
          }, this.continuationTTLMs);
          session.handoffTimer.unref?.();
        }
        handedOff = true;
        yield { type: 'continuation', token: session.token };
        break;
      }
    } catch (error) {
      let failure = session.retryBudgetExceeded
        ? session.retryExhaustedError()
        : session.timedOut ? new ProviderError('TIMEOUT', 'Cursor call timed out') : error;
      // A watchdog or reconnection abort can bypass the queued turn summary.
      // Preserve only the counters, including when a submitted handoff is retried.
      const fileProgress = session.fileProgress?.snapshot();
      if (fileProgress && failure instanceof ProviderError && failure.code !== 'ABORTED') {
        failure = new ProviderError(failure.code, failure.message, failure.facts, failure.causeCode, {
          ...failure.meta, fileProgress,
        });
      }
      if (session.submission) {
        const code = failure instanceof ProviderError ? failure.code : 'CURSOR_SDK_ERROR';
        const facts = failure instanceof ProviderError ? failure.facts : undefined;
        const meta = failure instanceof ProviderError ? failure.meta : undefined;
        const detail = facts?.length ? code + ': ' + facts.join(', ') : code;
        if (code !== 'ABORTED') failure = new ProviderError(code === 'TIMEOUT' ? 'CONTINUATION_TIMEOUT' : 'CONTINUATION_FAILED',
          code === 'CURSOR_REGION_RESTRICTED' ? failure.message + '工具结果已提交，未重复执行。' :
          code === 'INVALID_ARGUMENTS' ? '工具参数纠正后仍无效（INVALID_ARGUMENTS）。已完成工具未重复执行，可发送新消息继续。' :
            'Cursor continuation failed (' + detail + '); tool results were already submitted. Continue from saved history; completed tools were not replayed.',
          facts, code, meta);
        session.submission.entry.failure = failure;
        session.submission.entry.until = this.now() + Math.max(this.timeoutMs, 60000);
      }
      throw failure;
    } finally {
      session.busy = false;
      if (session.submission) {
        if (!session.submission.entry.failure) this.submitted.delete(session.submission.token);
        session.submission = undefined;
      }
      if (!handedOff) {
        session.detach?.();
        const reusable = done && !session.historyPruned && !this.closed && request.sessionId && !request.purpose &&
          content.length && !session.controller.signal.aborted && this.isCurrentEpoch(session);
        if (reusable) await this.cache(session, request.messages, content);
        else {
          session.controller.abort();
          await this.settleSession(session, { timeoutMs: 5000 });
        }
        const remaining = session.bridge.stats.fileWrites?.remaining;
        if (done && remaining && request.sessionId && !request.purpose && this.isCurrentEpoch(session)) {
          this.onPath(request.sessionId, '文件待核对 · 仍有 ' + remaining + ' 处模块标记未确认替换，请检查文件后再交付。');
        }
      }
    }
  }
  async close() {
    this.closed = true;
    this.catalogController.abort();
    this.submitted.clear();
    this.catalogs.clear();
    for (const cached of this.idle.values()) clearTimeout(cached.idleTimer);
    this.idle.clear();
    this.catalogRequests.clear();
    for (const session of this.continuations.values()) {
      clearTimeout(session.recoveryTimer);
      clearTimeout(session.handoffTimer);
    }
    this.continuations.clear();
    const sessions = Array.from(this.sessions);
    for (const session of sessions) {
      session.bridge.close();
      session.controller.abort();
    }
    const teardown = (async () => {
      await Promise.allSettled(sessions.map(session => session.dispose()));
      await Promise.allSettled([...this.retirements]);
    })();
    await raceBounded(teardown, { timeoutMs: 5000 });
  }
}
