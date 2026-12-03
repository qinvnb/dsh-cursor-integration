import { assembleAssistantStream } from '@deepseek-ai/dsh-llm';
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate';
import { isRuntimeContext } from './request-context.js';

const MIN_CALIBRATION_BASELINE = 4000;
const MIN_CALIBRATION_FACTOR = 1.0;
const MAX_CALIBRATION_FACTOR = 3.5;
const CALIBRATION_EWMA_WEIGHT = 0.7;

const calibrationBySessionId = new Map();
const surfaceProjectionCache = new WeakMap();
const offloadIndexCache = new WeakMap();

export function getSessionCalibrationFactor(sessionId) {
  if (!sessionId) return 1.0;
  return calibrationBySessionId.get(sessionId) ?? 1.0;
}

function recordSessionCalibrationFactor(sessionId, factor) {
  if (!sessionId || !Number.isFinite(factor)) return;
  calibrationBySessionId.delete(sessionId);
  calibrationBySessionId.set(sessionId, factor);
  if (calibrationBySessionId.size > 256) {
    calibrationBySessionId.delete(calibrationBySessionId.keys().next().value);
  }
}

function normalizeModelId(model, canonicalModelId) {
  if (typeof model !== 'string' || !model) return '';
  return typeof canonicalModelId === 'function' ? canonicalModelId(model) : model.split('@')[0];
}

function headersMatch(logged, target, canonicalModelId) {
  if (!logged || !target) return false;
  if (logged.config?.provider !== target.config?.provider) return false;
  if (normalizeModelId(logged.config?.model, canonicalModelId) !== normalizeModelId(target.config?.model, canonicalModelId)) {
    return false;
  }
  const loggedHasTools = (logged.tools?.length ?? 0) > 0;
  const targetHasTools = (target.tools?.length ?? 0) > 0;
  return loggedHasTools === targetHasTools;
}

function findHeaderBefore(session, fromSeq) {
  for (let seq = fromSeq; seq >= 0; seq--) {
    let event;
    try { event = session.eventAt(seq); } catch { return undefined; }
    if (event?.type === 'request/header') return event.data?.header;
  }
  return undefined;
}

function isPruneReplacementEvent(session, seq, event) {
  if (event?.type !== 'tool/result' || !event.surfaceOp || event.surfaceOp === 'append' || seq <= 0) return false;
  try {
    return session.eventAt(seq - 1)?.type === 'compaction/prune';
  } catch {
    return false;
  }
}

function extractResponse(event) {
  const finish = event?.data?.stream?.findLast?.(item => item.chunk?.type === 'finish')?.chunk;
  return (finish?.replayState ?? event?.data?.message?.source?.replayState)?.response;
}

function extractAssistantContent(event) {
  const msg = event?.data?.message;
  if (Array.isArray(msg?.content)) return msg.content;
  const stream = event?.data?.stream;
  if (Array.isArray(stream) && stream.length > 0) {
    try {
      const blocks = assembleAssistantStream(stream).blocks();
      if (Array.isArray(blocks) && blocks.length > 0) return blocks;
    } catch {}
    // Fallback for compacted or partial stream chunks that carry block-end blocks directly.
    const blocks = [];
    for (const item of stream) {
      const chunk = item?.chunk ?? item;
      if (chunk?.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
        blocks.push(chunk.block);
      }
    }
    if (blocks.length > 0) return blocks;
  }
  return undefined;
}

function syncOffloadIndex(session) {
  const seq = Number.isSafeInteger(session?.seq) ? session.seq : 0;
  let state = offloadIndexCache.get(session);
  if (!state || seq < state.consumedSeq) {
    state = { consumedSeq: 0, bySeq: new Map(), version: 0 };
    offloadIndexCache.set(session, state);
  }
  for (let i = state.consumedSeq; i < seq; i++) {
    let event;
    try { event = session.eventAt(i); } catch { break; }
    if (event?.type !== 'image/offload' || !Array.isArray(event.data?.targets)) continue;
    for (const target of event.data.targets) {
      if (!Number.isSafeInteger(target?.seq) || !Array.isArray(target?.imageIndexes)) continue;
      let set = state.bySeq.get(target.seq);
      if (!set) { set = new Set(); state.bySeq.set(target.seq, set); }
      for (const idx of target.imageIndexes) {
        if (Number.isSafeInteger(idx)) set.add(idx);
      }
      state.version++;
    }
  }
  state.consumedSeq = seq;
  return state;
}

function deriveEventMessageForEstimate(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'system/message') {
    const content = event.data?.content ?? event.data?.message?.content;
    return Array.isArray(content) ? { role: 'system', content } : null;
  }
  if (event.type === 'user/message' || event.type === 'developer/message') {
    const msg = event.data?.message ?? event.data;
    return Array.isArray(msg?.content) ? { role: event.type === 'user/message' ? 'user' : 'developer', content: msg.content } : null;
  }
  if (event.type === 'assistant/message') {
    const content = extractAssistantContent(event);
    return Array.isArray(content) ? { role: 'assistant', content } : null;
  }
  if (event.type === 'tool/result') {
    const msg = event.data?.message;
    return Array.isArray(msg?.content) ? { role: 'tool', content: msg.content } : null;
  }
  return null;
}

/**
 * Reconstruct the surviving model-visible surface messages from a DSH session
 * and `tokenMeter` node list so native reusability checks in `tokenMeter.measure()`
 * verify the exact same history prefix and config identity as `transport.acquire()`.
 *
 * Retain the projection through events that leave the request surface unchanged.
 */
export function extractSurfaceMessages(session, nodes, offloadedImageText) {
  if (typeof session?.eventAt !== 'function' || !Array.isArray(nodes) || !nodes.length) return undefined;
  const sessionSeq = Number.isSafeInteger(session?.seq) ? session.seq : -1;
  const firstSeq = nodes[0]?.seq ?? -1;
  const lastSeq = nodes.at(-1)?.seq ?? -1;
  const hasOffloadFn = typeof offloadedImageText === 'function';
  const cached = surfaceProjectionCache.get(session);
  if (
    cached &&
    cached.sessionSeq <= sessionSeq &&
    cached.nodesLen === nodes.length &&
    cached.firstSeq === firstSeq &&
    cached.lastSeq === lastSeq &&
    cached.hasOffloadFn === hasOffloadFn
  ) {
    let unchanged = true;
    for (let seq = cached.sessionSeq; seq < sessionSeq; seq++) {
      let event;
      try { event = session.eventAt(seq); } catch {}
      if (!event || event.surfaceOp || [
        'user/message', 'assistant/message', 'system/message', 'developer/message',
        'tool/result', 'image/offload', 'compaction/summary', 'compaction/prune',
      ].includes(event.type)) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) {
      cached.sessionSeq = sessionSeq;
      return cached.messages;
    }
  }

  let offloadState;
  const projectContent = (content, nodeSeq, nodeImages) => {
    if (!hasOffloadFn) return content;
    let hasAnyImage = false;
    for (let i = 0; i < content.length; i++) {
      if (content[i]?.type === 'image') { hasAnyImage = true; break; }
    }
    if (!hasAnyImage) return content;
    if (offloadState === undefined) offloadState = syncOffloadIndex(session);
    const offloadedIndexes = offloadState.bySeq.get(nodeSeq);
    let imgIdx = 0;
    let changed = false;
    const mapped = content.map(part => {
      if (part?.type !== 'image') return part;
      const idx = imgIdx++;
      const isOffloaded = Boolean(
        part.offloaded ||
        nodeImages?.[idx]?.offloaded ||
        offloadedIndexes?.has(idx),
      );
      if (isOffloaded) {
        changed = true;
        return { type: 'text', text: offloadedImageText(part.attachment) };
      }
      return part;
    });
    return changed ? mapped : content;
  };
  const out = [];
  for (const node of nodes) {
    if (!Number.isSafeInteger(node?.seq)) continue;
    let event;
    try { event = session.eventAt(node.seq); } catch { return undefined; }
    if (!event) continue;
    if (event.type === 'system/message') {
      const content = event.data?.content ?? event.data?.message?.content;
      if (Array.isArray(content)) out.push({ role: 'system', content: projectContent(content, node.seq, node.images) });
    } else if (event.type === 'user/message') {
      const msg = event.data?.message ?? event.data;
      if (Array.isArray(msg?.content)) {
        out.push({ role: 'user', content: projectContent(msg.content, node.seq, node.images), ...(msg.source ? { source: msg.source } : {}) });
      }
    } else if (event.type === 'developer/message') {
      const msg = event.data?.message ?? event.data;
      if (Array.isArray(msg?.content)) {
        out.push({ role: 'developer', content: projectContent(msg.content, node.seq, node.images), ...(msg.source ? { source: msg.source } : {}) });
      }
    } else if (event.type === 'assistant/message') {
      const content = extractAssistantContent(event);
      if (Array.isArray(content)) {
        const source = event.data?.message?.source;
        out.push({ role: 'assistant', content: projectContent(content, node.seq, node.images), ...(source ? { source } : {}) });
      }
    } else if (event.type === 'tool/result') {
      const msg = event.data?.message;
      if (Array.isArray(msg?.content)) {
        out.push({
          role: 'tool',
          content: projectContent(msg.content, node.seq, node.images),
          ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
          ...(msg.isError !== undefined ? { isError: msg.isError } : {}),
          ...(msg.source ? { source: msg.source } : {}),
        });
      }
    }
  }
  const frozen = out.length ? Object.freeze(out) : undefined;
  if (sessionSeq >= 0) {
    surfaceProjectionCache.set(session, {
      sessionSeq,
      nodesLen: nodes.length,
      firstSeq,
      lastSeq,
      hasOffloadFn,
      messages: frozen,
    });
  }
  return frozen;
}

function willConsumeActiveContinuation(session, hasActiveContinuation) {
  if (!session?.id || typeof session?.eventAt !== 'function' || !Number.isSafeInteger(session?.seq) || session.seq <= 0) {
    return false;
  }
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    let event;
    try { event = session.eventAt(seq); } catch { return false; }
    if (!event) continue;
    if (
      event.type === 'compaction/summary' ||
      event.type === 'image/offload' ||
      event.type === 'system/message'
    ) {
      return false;
    }
    if (event.type === 'user/message') {
      const msg = event.data?.message ?? event.data;
      const normalized = msg?.role ? msg : { role: 'user', ...msg };
      if (!isRuntimeContext(normalized)) return false;
      continue;
    }
    if (event.type === 'assistant/message') {
      const resp = extractResponse(event);
      if (typeof resp?.continuation === 'string' && resp.continuation) {
        return Boolean(hasActiveContinuation(session.id, resp.continuation));
      }
      if (Array.isArray(resp?.attempts)) return false;
      return Boolean(hasActiveContinuation(session.id));
    }
  }
  return false;
}

function readSdkPromptAnchor(session, header, { activeContinuation = false, canonicalModelId } = {}) {
  if (typeof session?.eventAt !== 'function' || !Number.isSafeInteger(session?.seq) || session.seq <= 0) return null;
  let intermediateAssistants = 0;
  let sawPruneWhileActive = false;
  let sawMatchingHeader = false;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    let event;
    try { event = session.eventAt(seq); } catch { return null; }
    if (!event) continue;
    if (
      event.type === 'compaction/summary' ||
      event.type === 'image/offload' ||
      event.type === 'system/message'
    ) {
      return null;
    }
    if (event.type === 'compaction/prune') {
      if (activeContinuation) {
        sawPruneWhileActive = true;
        continue;
      }
      return null;
    }
    if (event.surfaceOp && event.surfaceOp !== 'append') {
      if (activeContinuation && isPruneReplacementEvent(session, seq, event)) {
        sawPruneWhileActive = true;
        continue;
      }
      return null;
    }
    if (event.type === 'request/header') {
      if (!headersMatch(event.data?.header, header, canonicalModelId)) return null;
      sawMatchingHeader = true;
      continue;
    }
    if (event.type === 'assistant/message') {
      const resp = extractResponse(event);
      const ctx = resp?.sdkContext;
      const promptTokens = ctx?.promptTokens;
      if (Number.isSafeInteger(promptTokens) && promptTokens > 0) {
        const anchorHeader = findHeaderBefore(session, seq - 1);
        if (!sawMatchingHeader && anchorHeader && !headersMatch(anchorHeader, header, canonicalModelId)) {
          return null;
        }
        const outputTokens = Number.isSafeInteger(ctx?.outputTokens) && ctx.outputTokens >= 0 ? ctx.outputTokens : 0;
        const cacheReadTokens = Number.isSafeInteger(ctx?.cacheReadTokens) && ctx.cacheReadTokens >= 0 ? ctx.cacheReadTokens : 0;
        const cacheWriteTokens = Number.isSafeInteger(ctx?.cacheWriteTokens) && ctx.cacheWriteTokens >= 0 ? ctx.cacheWriteTokens : 0;
        const uncachedInputTokens = Number.isSafeInteger(ctx?.uncachedInputTokens) && ctx.uncachedInputTokens >= 0
          ? ctx.uncachedInputTokens
          : Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
        const reasoningTokens = Number.isSafeInteger(ctx?.reasoningTokens) && ctx.reasoningTokens >= 0
          ? ctx.reasoningTokens
          : undefined;
        return {
          seq,
          promptTokens,
          outputTokens,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          intermediateAssistants,
          sawPruneWhileActive,
          header: anchorHeader,
          ...(typeof resp?.accountRef === 'string' ? { accountRef: resp.accountRef } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        };
      }
      // If SDK auto-summarized on this step and has not emitted a post-summary
      // prompt sample yet, do not reach back across the summary boundary.
      if ((ctx?.sdkSummaries ?? 0) > 0) return null;
      // Intermediate multi-tool steps often emit no model-call-completed sample;
      // continue scanning backwards in O(N) without re-scanning headers per step.
      intermediateAssistants++;
    }
  }
  return null;
}

function sumNodesBeforeSeq(nodes, beforeSeq) {
  if (!Array.isArray(nodes) || !nodes.length) return 0;
  let sum = 0;
  for (const node of nodes) {
    if (!Number.isSafeInteger(node?.seq) || node.seq >= beforeSeq) continue;
    const tokens = Number.isSafeInteger(node.heuristicTokens)
      ? node.heuristicTokens
      : Number.isSafeInteger(node.tokens) ? node.tokens : 0;
    if (tokens > 0) sum += tokens;
  }
  return sum;
}

function foldLegacySurfaceUpTo(session, state, targetSeq) {
  if (state.legacyFoldedSeq >= targetSeq) return state.legacySurfaceTokens;
  for (let i = state.legacyFoldedSeq; i < targetSeq; i++) {
    let ev;
    try { ev = session.eventAt(i); } catch { break; }
    if (!ev) continue;
    if (ev.type === 'compaction/summary' || ev.type === 'compaction/prune') {
      state.legacyPendingClaim = Number.isSafeInteger(ev.data?.shadowedTokenCount) ? ev.data.shadowedTokenCount : null;
      state.legacyPendingType = ev.type;
      continue;
    }
    const derived = deriveEventMessageForEstimate(ev);
    if (derived && (ev.surfaceOp || ev.type === 'user/message' || ev.type === 'system/message' || ev.type === 'developer/message' || ev.type === 'tool/result' || ev.type === 'assistant/message')) {
      let tok = 0;
      try { tok = estimateMessage(derived); } catch {}
      const op = ev.surfaceOp;
      if (op && op !== 'append') {
        let removedFromNodes = false;
        if (typeof op === 'object' && op.kind === 'replace') {
          if (Number.isSafeInteger(op.startSeq) && Number.isSafeInteger(op.endSeq)) {
            for (const [nodeSeq, nodeTok] of state.legacySurfaceNodes) {
              if (nodeSeq >= op.startSeq && nodeSeq <= op.endSeq) {
                state.legacySurfaceNodes.delete(nodeSeq);
                state.legacySurfaceTokens = Math.max(0, state.legacySurfaceTokens - nodeTok);
              }
            }
            removedFromNodes = true;
          }
          if (Array.isArray(op.seqs)) {
            for (const nodeSeq of op.seqs) {
              const nodeTok = state.legacySurfaceNodes.get(nodeSeq);
              if (nodeTok !== undefined) {
                state.legacySurfaceNodes.delete(nodeSeq);
                state.legacySurfaceTokens = Math.max(0, state.legacySurfaceTokens - nodeTok);
              }
            }
            removedFromNodes = true;
          }
        }
        if (!removedFromNodes) {
          if (state.legacyPendingClaim !== null) {
            state.legacySurfaceTokens = Math.max(0, state.legacySurfaceTokens - state.legacyPendingClaim);
          } else if (state.legacyPendingType === 'compaction/summary') {
            state.legacySurfaceNodes.clear();
            state.legacySurfaceTokens = 0;
          }
        }
        state.legacySurfaceNodes.set(i, tok);
        state.legacySurfaceTokens += tok;
      } else {
        state.legacySurfaceNodes.set(i, tok);
        state.legacySurfaceTokens += tok;
      }
      if (ev.type !== 'assistant/message') state.legacySurfaceEvents++;
      state.legacyPendingClaim = null;
      state.legacyPendingType = null;
    } else {
      state.legacyPendingClaim = null;
      state.legacyPendingType = null;
    }
  }
  state.legacyFoldedSeq = targetSeq;
  return state.legacySurfaceTokens;
}

function computeDeltaAfterAnchor(session, anchor, header, result, estimateToolsTokens) {
  let surfaceDelta;
  if (Array.isArray(result.nodes) && result.nodes.length > 0) {
    let sum = 0;
    for (const node of result.nodes) {
      if (!Number.isSafeInteger(node?.seq) || node.seq <= anchor.seq) continue;
      if (anchor.sawPruneWhileActive && typeof session?.eventAt === 'function') {
        let ev;
        try { ev = session.eventAt(node.seq); } catch {}
        if (isPruneReplacementEvent(session, node.seq, ev)) continue;
      }
      const tokens = Number.isSafeInteger(node.tokens)
        ? node.tokens
        : Number.isSafeInteger(node.heuristicTokens) ? node.heuristicTokens : 0;
      if (tokens > 0) sum += tokens;
    }
    surfaceDelta = sum;
  } else if (anchor.intermediateAssistants === 0 && !anchor.sawPruneWhileActive) {
    surfaceDelta = Number.isSafeInteger(result.surfaceDeltaTokens) ? result.surfaceDeltaTokens : 0;
  } else {
    surfaceDelta = Number.isSafeInteger(result.surfaceDeltaTokens) ? Math.max(0, result.surfaceDeltaTokens) : 0;
  }
  const toolsDelta = anchor.header && header
    ? Math.max(0, estimateToolsTokens(header) - estimateToolsTokens(anchor.header))
    : 0;
  return surfaceDelta + toolsDelta;
}

/**
 * SDK turn totals are cumulative billing counters, never a prompt-size sample.
 * When `@cursor/sdk@1.5+` emits `model-call-completed`, its single-call `promptTokens`
 * IS an exact physical prompt-size anchor for **native reuse / checkpoint resume**
 * (including intermediate multi-step tool turns, active continuation pruning, and
 * avoiding double compaction after SDK native auto-summarization).
 *
 * Because DSH's fixed `4 chars/token` heuristic systematically underestimates CJK and
 * dense code (often ~1.5x–3x), this meter also learns a deduplicated, restart-recoverable
 * per-session calibration factor from clean, input-boundary-aligned turns, clamped to
 * `[1.0, 3.5]`. When native reuse is unavailable:
 * - If the session has experienced SDK auto-summarization since the last DSH compaction
 *   or semantic rebuild, the SDK physical anchor is discarded in favor of calibrated DSH
 *   logical history so semantic rebuild cannot overflow the model window.
 * - Otherwise, if an uncompacted SDK anchor exists, `Math.max(sdkAnchorTotal, calibratedEstimated)`
 *   prevents switching/rebuild from under-reporting context size.
 */
export function installCursorContextMeter(meter, estimateToolsTokens, options = {}) {
  const canReuseNative = typeof options?.canReuseNative === 'function' ? options.canReuseNative : () => true;
  const hasActiveContinuation = typeof options?.hasActiveContinuation === 'function' ? options.hasActiveContinuation : () => false;
  const canonicalModelId = typeof options?.canonicalModelId === 'function' ? options.canonicalModelId : undefined;
  const calibrationStates = new WeakMap();
  const previous = Object.getOwnPropertyDescriptor(meter, 'measure');
  const original = meter.measure;

  function syncCalibration(session, header, result, estimatedTokens) {
    if (!session || typeof session !== 'object' || typeof session.eventAt !== 'function' || !Number.isSafeInteger(session.seq) || session.seq <= 0) {
      return { factor: 1.0, hasSdkSummarySinceCompaction: false };
    }
    let state = calibrationStates.get(session);
    if (!state || session.seq < state.consumedSeq) {
      state = {
        consumedSeq: 0,
        lastSampledSeq: -1,
        sampledCallIds: new Set(),
        factor: 1.0,
        samples: 0,
        hasSdkSummarySinceCompaction: false,
        sawPruneSinceRebuild: false,
        header: undefined,
        latestRewriteSeq: -1,
        legacyFoldedSeq: 0,
        legacySurfaceNodes: new Map(),
        legacySurfaceTokens: 0,
        legacySurfaceEvents: 0,
        legacyPendingClaim: null,
        legacyPendingType: null,
      };
      calibrationStates.set(session, state);
    }
    if (state.consumedSeq >= session.seq) return state;

    // Collect both modern (with dshEstimatedTokens) and legacy samples in strict
    // chronological order during a single forward pass so mixed-version logs apply
    // EWMA identically between hot incremental runs and cold restarts.
    const candidates = [];
    for (let seq = state.consumedSeq; seq < session.seq; seq++) {
      let event;
      try { event = session.eventAt(seq); } catch { break; }
      if (!event) continue;
      if (
        event.type === 'compaction/summary' ||
        event.type === 'compaction/prune' ||
        event.type === 'image/offload' ||
        event.type === 'system/message' ||
        (event.surfaceOp && event.surfaceOp !== 'append')
      ) {
        state.latestRewriteSeq = seq;
      }
      if (event.type === 'compaction/summary') {
        state.hasSdkSummarySinceCompaction = false;
        state.sawPruneSinceRebuild = false;
        continue;
      }
      if (event.type === 'compaction/prune') {
        state.sawPruneSinceRebuild = true;
        continue;
      }
      if (event.type === 'request/header') {
        state.header = event.data?.header;
        continue;
      }
      if (event.type !== 'assistant/message') continue;
      const resp = extractResponse(event);
      if (resp?.lifecycle?.recoveryMode === 'semantic_rebuild' || resp?.lifecycle?.recoveryMode === 'fresh') {
        state.hasSdkSummarySinceCompaction = false;
        state.sawPruneSinceRebuild = false;
      }
      const ctx = resp?.sdkContext;
      if (!ctx || typeof ctx !== 'object') continue;
      if ((ctx.sdkSummaries ?? 0) > 0 || ctx.sdkSummarized === true) {
        state.hasSdkSummarySinceCompaction = true;
        continue;
      }
      if (seq <= state.lastSampledSeq || state.hasSdkSummarySinceCompaction || state.sawPruneSinceRebuild) continue;
      if (Number.isSafeInteger(ctx.modelCallCount) && ctx.modelCallCount > 1) continue;
      const callId = typeof ctx.modelCallId === 'string' && ctx.modelCallId ? ctx.modelCallId : undefined;
      if (callId && state.sampledCallIds.has(callId)) continue;
      const promptTokens = ctx.promptTokens;
      if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0) continue;

      if (Number.isSafeInteger(ctx.dshEstimatedTokens) && ctx.dshEstimatedTokens > 0) {
        candidates.push({ kind: 'modern', seq, promptTokens, dshEstimatedTokens: ctx.dshEstimatedTokens, callId });
      } else {
        candidates.push({ kind: 'legacy', seq, promptTokens, outputTokens: ctx.outputTokens, callId, header: state.header ?? header });
      }
    }
    for (const item of candidates) {
      if (item.seq <= state.lastSampledSeq) continue;
      if (item.callId && state.sampledCallIds.has(item.callId)) continue;
      let estBaseline = 0;
      let numerator = item.promptTokens;
      if (item.kind === 'modern') {
        estBaseline = item.dshEstimatedTokens;
      } else {
        const toolsEst = estimateToolsTokens(item.header);
        if (item.seq > state.latestRewriteSeq && Array.isArray(result.nodes) && result.nodes.length > 0) {
          estBaseline = toolsEst + sumNodesBeforeSeq(result.nodes, item.seq);
        } else {
          const surfaceBefore = foldLegacySurfaceUpTo(session, state, item.seq);
          if (state.legacySurfaceEvents > 0) {
            estBaseline = toolsEst + surfaceBefore;
          } else if (item.seq === session.seq - 1 && Number.isSafeInteger(result.surfaceDeltaTokens)) {
            const outputTokens = Number.isSafeInteger(item.outputTokens) && item.outputTokens >= 0 ? item.outputTokens : 0;
            numerator = item.promptTokens + outputTokens;
            estBaseline = Math.max(0, estimatedTokens - Math.max(0, result.surfaceDeltaTokens));
          }
        }
      }
      if (estBaseline >= MIN_CALIBRATION_BASELINE) {
        const raw = numerator / estBaseline;
        const clamped = Math.min(MAX_CALIBRATION_FACTOR, Math.max(MIN_CALIBRATION_FACTOR, raw));
        state.factor = state.samples === 0
          ? clamped
          : state.factor * (1 - CALIBRATION_EWMA_WEIGHT) + clamped * CALIBRATION_EWMA_WEIGHT;
        state.samples++;
        state.lastSampledSeq = item.seq;
        if (item.callId) {
          state.sampledCallIds.add(item.callId);
          if (state.sampledCallIds.size > 256) state.sampledCallIds.delete(state.sampledCallIds.values().next().value);
        }
        if (session.id) recordSessionCalibrationFactor(session.id, state.factor);
      }
    }
    state.consumedSeq = session.seq;
    return state;
  }

  function measure(session, requestHeader) {
    const result = original.call(this, session, requestHeader);
    const header = requestHeader ?? session.requestHeader();
    if (header?.config?.provider !== 'cursor') return result;
    const estimatedTokens = estimateToolsTokens(header) + result.surfaceTokens;
    if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 0) throw new Error('Invalid Cursor context estimate');

    const calibration = syncCalibration(session, header, result, estimatedTokens);
    const factor = calibration.factor;
    const calibratedEstimated = Math.round(estimatedTokens * factor);
    const activeContinuation = willConsumeActiveContinuation(session, hasActiveContinuation);
    const anchor = readSdkPromptAnchor(session, header, { activeContinuation, canonicalModelId });
    const nativeReusable = anchor
      ? Boolean(activeContinuation || canReuseNative({
          session,
          sessionId: session?.id,
          accountRef: anchor.accountRef,
          model: header.config?.model,
          header,
          nodes: result.nodes,
        }))
      : false;

    const buildUsageResult = () => {
      const baselineTokens = anchor.promptTokens + anchor.outputTokens;
      const rawDelta = computeDeltaAfterAnchor(session, anchor, header, result, estimateToolsTokens);
      const scaledDelta = rawDelta > 0 ? Math.round(rawDelta * factor) : rawDelta;
      const totalTokens = Math.max(0, baselineTokens + scaledDelta);
      if (!Number.isSafeInteger(totalTokens) || totalTokens < 0) return null;
      const usage = Object.freeze({
        inputTokens: anchor.uncachedInputTokens,
        outputTokens: anchor.outputTokens,
        cacheReadTokens: anchor.cacheReadTokens,
        cacheWriteTokens: anchor.cacheWriteTokens,
        ...(anchor.reasoningTokens !== undefined ? { reasoningTokens: anchor.reasoningTokens } : {}),
        totalTokens: baselineTokens,
      });
      return Object.freeze({
        ...result,
        baseline: Object.freeze({ kind: 'usage', tokens: baselineTokens, usage }),
        surfaceDeltaTokens: scaledDelta,
        totalTokens,
      });
    };

    if (anchor && nativeReusable) {
      const measured = buildUsageResult();
      if (measured) return measured;
    }

    // When native reuse is unavailable (e.g. account switch or expired checkpoint)
    // and SDK has NOT auto-summarized since the last DSH compaction, the upcoming
    // semantic rebuild sends the same uncompacted history; never under-report below
    // the latest valid SDK prompt anchor.
    if (anchor && !calibration.hasSdkSummarySinceCompaction) {
      const measured = buildUsageResult();
      if (measured && measured.totalTokens >= calibratedEstimated) return measured;
    }

    return Object.freeze({
      ...result,
      baseline: Object.freeze({ kind: 'estimated', tokens: calibratedEstimated }),
      surfaceDeltaTokens: 0,
      totalTokens: calibratedEstimated,
    });
  }
  meter.measure = measure;
  // Cordis returns a fresh callable proxy on every method read. Inspect the
  // stored descriptor so disposal also works through a scoped service proxy.
  return () => {
    if (Object.getOwnPropertyDescriptor(meter, 'measure')?.value !== measure) return;
    if (previous) Object.defineProperty(meter, 'measure', previous);
    else delete meter.measure;
  };
}

/** Route & SDK context telemetry projection. Existing DSH contextBreakdown owns retained-history pricing. */
export function createCursorContextRoute(z) {
  const schema = z.object({
    provider: z.string().nullable(),
    model: z.string().nullable(),
    contextWindow: z.number().positive().nullable(),
    accountRef: z.string().nullable().default(null),
    started: z.number().nullable().default(null),
    sdkPromptTokens: z.number().int().nonnegative().nullable().default(null),
    recoveryMode: z.string().nullable().default(null),
    maxMode: z.boolean().nullable().default(null),
  });
  return {
    key: 'cursorContextRoute', stateVersion: 4, stateSchema: schema,
    init: () => ({
      provider: null, model: null, contextWindow: null, accountRef: null, started: null,
      sdkPromptTokens: null, recoveryMode: null, maxMode: null,
    }),
    apply(state, event) {
      if (event.type === 'request/header') {
        const config = event.data.header.config;
        if (config.provider === state.provider && config.model === state.model) return state;
        return {
          ...state, accountRef: null, provider: config.provider ?? null, model: config.model ?? null,
          contextWindow: null, sdkPromptTokens: null, recoveryMode: null, maxMode: null,
        };
      }
      if (
        event.type === 'compaction/summary' ||
        event.type === 'compaction/prune' ||
        event.type === 'image/offload' ||
        (event.surfaceOp && event.surfaceOp !== 'append')
      ) {
        return state.sdkPromptTokens === null ? state : { ...state, sdkPromptTokens: null };
      }
      // The enclosing DSH session stream validates every projection as JSON.
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        return { ...state, started: event.type === 'turn/start' ? event.time : null, accountRef: null };
      }
      if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
        const finish = event.data.stream?.findLast(item => item.chunk?.type === 'finish')?.chunk;
        const resp = (finish?.replayState ?? event.data.message?.source?.replayState)?.response;
        if (!resp || typeof resp !== 'object') return state;
        const next = { ...state };
        let changed = false;
        if (typeof resp.accountRef === 'string') { next.accountRef = resp.accountRef; changed = true; }
        const promptTokens = resp.sdkContext?.promptTokens;
        if (Number.isSafeInteger(promptTokens) && promptTokens >= 0) {
          next.sdkPromptTokens = promptTokens;
          changed = true;
        } else if ((resp.sdkContext?.sdkSummaries ?? 0) > 0 && next.sdkPromptTokens !== null) {
          next.sdkPromptTokens = null;
          changed = true;
        }
        if (typeof resp.lifecycle?.recoveryMode === 'string') { next.recoveryMode = resp.lifecycle.recoveryMode; changed = true; }
        if (typeof resp.model?.maxMode === 'boolean') { next.maxMode = resp.model.maxMode; changed = true; }
        if (Number.isSafeInteger(resp.model?.contextWindow) && resp.model.contextWindow > 0 && resp.model.contextWindow !== next.contextWindow) {
          next.contextWindow = resp.model.contextWindow;
          changed = true;
        }
        return changed ? next : state;
      }
      if (event.type === 'request/context') return { ...state, contextWindow: event.data.contextWindow ?? null };
      return state;
    },
    wire: { viewSchema: schema, view: state => state },
  };
}

/** Read actual session events (both DSH compaction and SDK native auto-summarization). */
export function createCompactionStatus(z) {
  const schema = z.object({
    status: z.enum(['idle', 'running', 'summarized', 'failed']).default('idle'),
    id: z.string().nullable().default(null),
    started: z.number().nullable().default(null),
    ended: z.number().nullable().default(null),
    summarized: z.number().nullable().default(null),
    pruned: z.number().nullable().default(null),
    prunedTokens: z.number().nullable().default(null),
    error: z.string().nullable().default(null),
    sdkSummaries: z.number().int().nonnegative().default(0),
    sdkSummaryFallbacks: z.number().int().nonnegative().default(0),
  });
  return {
    key: 'cursorCompactionStatus', stateVersion: 2, stateSchema: schema,
    init: () => schema.parse({}),
    apply(state, event) {
      const data = event.data ?? {};
      const time = Number.isFinite(event.time) ? event.time : null;
      if (event.type === 'compaction/start') return { ...state, status: 'running', id: data.compactionId ?? null, started: time, error: null };
      if (event.type === 'compaction/summary') return { ...state, status: 'summarized', summarized: time, error: null };
      if (event.type === 'compaction/prune') return { ...state, pruned: time, prunedTokens: Number.isFinite(data.shadowedTokenCount) ? data.shadowedTokenCount : null };
      if (event.type === 'compaction/end' && data.compactionId === state.id) {
        const raw = typeof data.error === 'string' ? data.error : '';
        const error = raw ? /temperature|maxTokens|stop controls/.test(raw) ? '插件拒绝了压缩参数' :
          /429|rate.?limit/i.test(raw) ? 'Cursor 限流' :
          /timeout|timed out/i.test(raw) ? '请求超时' :
          /cancel|abort/i.test(raw) ? '已取消压缩' :
          /useful summary|shrink|above threshold/i.test(raw) ? '摘要未达到压缩要求' : '压缩请求失败，请查看会话错误' : null;
        return { ...state, status: error ? 'failed' : 'summarized', ended: time, error };
      }
      if (event.type === 'assistant/message') {
        const finish = data.stream?.findLast?.(item => item.chunk?.type === 'finish')?.chunk;
        const resp = (finish?.replayState ?? data.message?.source?.replayState)?.response;
        const added = Number.isSafeInteger(resp?.sdkContext?.sdkSummaries) ? resp.sdkContext.sdkSummaries : 0;
        const fallbacks = Number.isSafeInteger(resp?.sdkContext?.sdkSummaryFallbacks) ? resp.sdkContext.sdkSummaryFallbacks : 0;
        if (added > 0) {
          return {
            ...state,
            sdkSummaries: (state.sdkSummaries ?? 0) + added,
            sdkSummaryFallbacks: (state.sdkSummaryFallbacks ?? 0) + fallbacks,
          };
        }
      }
      return state;
    },
    wire: { viewSchema: schema, view: state => state },
  };
}
