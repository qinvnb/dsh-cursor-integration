import { fileToolKind } from './file-workflow.js';

// Per SDK run, including native tool handoffs. Never buffer partial arguments:
// they are snapshots, may be incomplete, and may repeat after reconnection.
export function createFileProgress(bridge) {
  const kinds = new Set(bridge.tools.map(fileToolKind).filter(Boolean));
  if (!kinds.size) return;
  const pending = new Map();
  const closed = new Set();
  let dispatched = 0, rejected = 0, partialUpdates = 0, reconnecting = false;
  let lastUpdate, lastGrowth, maxGenerationMs = 0, nextReport = 0, reports = 0;

  function close(id, now) {
    const call = pending.get(id);
    if (call) {
      maxGenerationMs = Math.max(maxGenerationMs, now - call.start);
      pending.delete(id);
    }
    if (id) {
      closed.add(id);
      if (closed.size > 512) closed.delete(closed.values().next().value);
    }
  }

  // Preserve unfinished calls when a retry trips the budget immediately. If
  // the SDK starts a replacement attempt, retire the old generation samples.
  // Resuming an existing ID keeps its original start and parallel siblings.
  function resume(id, now) {
    if (!reconnecting) return;
    reconnecting = false;
    if (!pending.has(id)) for (const key of pending.keys()) close(key, now);
  }

  function snapshot(now = performance.now()) {
    if (lastUpdate === undefined) return;
    // Map insertion order puts the longest still-open generation first.
    const oldest = pending.values().next().value;
    return {
      pending: pending.size, dispatched, rejected, partialUpdates,
      confirmed: bridge.stats.fileWrites?.confirmed ?? 0,
      failed: bridge.stats.fileWrites?.failed ?? 0,
      remaining: bridge.stats.fileWrites?.remaining ?? 0,
      maxGenerationMs: Math.round(Math.max(maxGenerationMs, oldest ? now - oldest.start : 0)),
      lastUpdateAgeMs: Math.round(now - lastUpdate),
      ...(lastGrowth !== undefined ? { lastGrowthAgeMs: Math.round(now - lastGrowth) } : {}),
    };
  }

  return {
    snapshot,
    onRetry() { reconnecting = pending.size > 0; },
    onBridge(event) {
      const kind = event.type === 'tool-call' ? event.name : event.tool;
      if (!kinds.has(kind)) return;
      // NativeBridge emits a tool-call only once for a deduplicated callback,
      // even when the SDK does not send any delta for it.
      if (event.type === 'tool-call') dispatched++;
      else rejected++;
      lastUpdate = performance.now();
      let id = event.sdkCallId;
      if (!id) {
        const matching = [...pending].filter(([, call]) => call.kind === kind);
        if (matching.length !== 1) return;
        id = matching[0][0];
      }
      if (pending.has(id) && pending.get(id).kind !== kind) return;
      resume(id, lastUpdate);
      close(id, lastUpdate);
    },
    onDelta(update, diagnostics) {
      const { type, callId: id, toolCall } = update;
      if (type === 'model-call-completed' && update.modelCallId) {
        for (const [key, call] of pending) {
          if (reconnecting || call.modelCallId === update.modelCallId) close(key, performance.now());
        }
        reconnecting = false;
        return;
      }
      if (type !== 'tool-call-started' && type !== 'partial-tool-call' && type !== 'tool-call-completed') return;
      if (!id || typeof id !== 'string' || closed.has(id) || bridge.sdkCalls.has(id)) return;
      let call = pending.get(id);
      const args = toolCall?.type === 'mcp' ? toolCall.args : undefined;
      if (args?.providerIdentifier && args.providerIdentifier !== 'custom-user-tools') return;
      if (call && args?.toolName && args.toolName !== call.kind) return;
      if (type === 'tool-call-completed') {
        if (call) close(id, performance.now());
        return;
      }
      if (!call) {
        // A wire name from another MCP provider is not a DSH tool.
        const kind = args?.providerIdentifier === 'custom-user-tools'
          ? args.toolName
          : toolCall?.type === undefined ? toolCall?.name : undefined;
        if (!kinds.has(kind)) return;
        const start = performance.now();
        resume(id, start);
        if (pending.size >= 128) return;
        call = { kind, start, modelCallId: update.modelCallId, length: 0 };
        pending.set(id, call);
      } else {
        reconnecting = false;
        if (type === 'tool-call-started') return;
      }
      const now = lastUpdate = performance.now();
      if (type === 'partial-tool-call') {
        partialUpdates++;
        const value = args?.args?.[call.kind === 'write' ? 'content' : 'new_string'];
        if (typeof value === 'string' && value.length > call.length) {
          call.length = value.length;
          lastGrowth = now;
        }
      }
      if (diagnostics?.fileProgress && now - call.start >= 10_000 && now >= nextReport && reports < 30) {
        nextReport = now + 20_000;
        reports++;
        diagnostics.fileProgress(snapshot(now));
      }
    },
  };
}
