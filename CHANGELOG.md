# Changelog

All notable changes to `dsh-cursor-integration` are documented in this file.

## [0.2.5] — 2026-12-29 — Large File Recovery, Request Diagnostics & Performance

- Guide large file creation through sequential section edits. Track confirmed writes, prompt for inspection before recovery and flag unresolved section markers. Record progress and elapsed time without logging file paths or contents.
- Compute the prefix and full history hashes in one pass on synchronous tool continuation. Recompute the full digest after asynchronous recovery.
- Skip checkpoint probes when the uncompacted SDK token count already determines the meter result. Skip unchanged local usage cache writes while refreshing daily and billing totals.
- Record per-turn latency for adapter preparation, session acquisition, SDK loading, Agent creation or resume, send preparation, first Run and first visible content. Keep initial Run timing across retries.
- Show explicit model-provider region restrictions in chat as `CURSOR_REGION_RESTRICTED`. Skip retries, account failover and checkpoint rebuilds for these refusals.
- Reserved tool continuations during image loading and rechecked ownership before recovery. Failed preflight checks preserve the original handoff for retry.
- Restricted model index caching to immutable account pool snapshots so edits to caller-owned catalogs immediately affect model selection and context limits.

## [0.2.4] — 2026-12-28 — Local Test Build

- Reduced `src/client.js` bundle size by **80.9%** (`865.8 KB` → `165.0 KB`, gzip `49.6 KB`) by switching `src/usage/remote.js` to tree-shaken standard Zod named imports and enabling `esbuild` `minify: true, charset: 'utf8'`.
- Added lazy image hydration with bounded concurrency (`prepareImagePrompt` in `src/images.js`, single-request Base64 deduplication, `concurrency = 4`): skips re-reading historical images on `native_reuse`, `native_checkpoint_resume`, and `native_tool_continuation`, while automatically hydrating all historical images on any `semantic_rebuild` fallback.
- Eliminated redundant per-step hot-path work: request-scoped lazy `estimateRequestTokens()`, single-pass `NativeBridge.results()` indexing with prevalidated batch reuse in `resume()`, `bridgeIdentity`/`stableHistory` deduplication in `transport.continue()`, request-scoped `historyHasher` sharing across probe and `acquire()`, and prebuilt `NativeBridge.isAllowedToolName()` tool-name index.
- Added `WeakMap`-backed static catalog normalization caching in `src/adapter.js` while keeping `transport.catalog()` external return values mutable and all dynamic `pool.js` route/quota/cooldown checks live.
- Added per-account usage route memory in `src/usage/account.js` (periodic direct re-probe, no duplicate alternate-route retries on HTTP 401/403/429, reset on key change) and bounded concurrency (`concurrency = 4`) in `src/usage/local.js`.
- Hardened `createToolValidator` (`src/validation.js`) by compiling detached schema clones (fixing stale Ajv validators on in-place schema mutation) and replacing full cache clears with LRU eviction + `ajv.removeSchema()`.
- Reused `RuntimeSession` watchdog timers via `Timeout.refresh()` (preserving pending-tool and reconnect pause/resume) and added allowlisted `checkpointVerifyMs`, `checkpointBeginTurnMs`, and `checkpoint_seal` timing telemetry.

## [0.2.3] — 2026-12-04 — Retry Budget Hardening, Per-Turn Bridge Stats Reset & HTTP/2 Trailer Diagnostics

- Reset `NativeBridge` per-turn `stats` (`dispatched`, `deduped`, `validationErrors`, `validationByRule`, `bridgeLatencyMs`) inside `beginRun()`, preventing stale tool-dispatch counts from earlier `native_reuse` turns from breaking `seal()` (`expectedHadTools`) or blocking zero-side-effect `AgentNotFoundError` (`NATIVE_REUSE_UNAVAILABLE`) recovery.
- Fixed SDK auto-retry double-counting and premature abort after durable progress by forwarding deduplicated retry counts from `request-diagnostics` and separating monotonic `lastRetryAttempt` deduplication from post-progress `consecutiveRetries`.
- Hardened no-progress retry detection (`maxNoProgressStreamRetries = 2`, fact `no_progress_retry_loop`): only completed step progress (`model-call-completed`, completed `tool_call`, host tool handoff/continuation, and `summary` completed) resets retry counters, while in-flight streaming (`thinking`, `assistant`, `tool-call-started`, `partial-tool-call`, running `tool_call`) pauses the connection-wait window without resetting consecutive or no-progress retry counts.
- Enhanced `request-diagnostics` to record allowlisted `contentType` (`application/connect+proto` vs `application/grpc*`), observe HTTP/2 `trailers` before `request_end` via stream `close`, and capture `grpc` / `grpcStatus` / allowlisted trailer `facts` / `trailerCount` without leaking secrets.

## [0.2.2] — 2026-12-04 — Durable SQLite Checkpoints and Native Session Recovery

- Use the official SDK SQLite store with `persistRunEvents: false` to reduce checkpoint write amplification. DSH history remains the source for semantic rebuilds.
- Seal the SDK's persisted agent and run pointers together with the exact prompt and final reply. Use the SDK root decoder, verify full prefix digests and check the active tool-call suffix and summary archive references. Pre-resume verification checks the root's content hash and enumerates the blob index without hydrating historical message bodies.
- Keep a checkpoint generation owned while SDK operations are pending. Drain and close the store before publishing an eligible generation, and retire late opens and cancellations without making their directories claimable.
- Store verified SQLite generations under `checkpoints-sqlite-v2`. Older JSONL and candidate SQLite layouts remain isolated for rollback. An unavailable or invalid generation falls back through the existing DSH history, account and budget checks.

## [0.2.1] — 2026-12-03 — Session-Level Account Binding, Dynamic Token Calibration, Cross-Channel Epoch Isolation, Compaction Hardening & Unified Dock UI

### Account Pool, Capability Planning & Native Reuse Consistency
- Added **session-level account binding** (`src/pool.js`, `src/adapter.js`, `src/index.js`): new sessions continue to use the unchanged `rank()` policy, while existing sessions stay bound to their current account across turns whenever in-memory Agent or disk checkpoint native state is genuinely reusable (preserving ~99% prompt cache hit rate without introducing arbitrary hysteresis thresholds).
- Hardened quota state classification and guardrails (`src/pool.js`):
  - Unified effective quota view (`effectiveRow`) so retained valid cached data across transient poll errors/empty responses is respected uniformly by `rank()` and `canKeepBoundAccount`, while invalidating expired billing-cycle cache (`periodEnd <= now`) across both live fallback and cold disk-cache startup.
  - Explicitly distinguished `included_available`, `ondemand_available`, `hard_exhausted` (including accounts with `included >= 100%` and disabled/absent `onDemand` meter or `$0` spend limit / `remaining <= 0`), and `unknown`: provably hard-exhausted accounts are blocked from receiving new normal requests while preserving `pinned` tool continuations, model previews, manual overrides, and unknown-quota fallback.
  - Re-validated manual selection, account existence, model capability, cooldown, and quota unconditionally after async `resolve(ref)` in both `pool.route()` and `pool.failover()`.
- Added full per-account model capability validation (`supportsSelection`) in `resolveModel()`, `plannedRef()`, `route()`, `failover()`, and `canReuseNative()`, clamped reported `capacity` to `min(budget, selectedContextTokens)`, gracefully capped implicit `profile.contextWindow` on smaller-window failover accounts, and synced `cursorContextRoute.contextWindow` on account switches.
- Added seamless `proxy ↔ direct` route-switch checkpoint handoff (`releaseIdleSession` + `peer_idle` detection) so changing network route preserves session binding and native checkpoint resume.
- Replaced file-existence-only checkpoint probes with fail-closed exact validation (`src/native.js` `sessionConfigIdentity`, `src/checkpoints.js`, `src/transport.js`) and deterministic newest-first `claim()` ordering.
- Added TOCTOU re-routing (`requireNativeReuse` / `NATIVE_REUSE_UNAVAILABLE`) covering `Agent.resume` corruption, deleted idle markers (`ENOENT` fallback), zero-side-effect live idle `send()`/`stream()` first-frame `AgentNotFoundError`/`UnknownAgentError` (strictly blocked after any visible output, model call, or tool dispatch to prevent duplicate execution), `CURSOR_RESUME_FAILED` Step-1 retry, and **universal pre-rebuild logical context budget preflight** (`checkSemanticRebuildBudget`) across all non-auxiliary rebuild paths (direct quota switches, failover `overrideAccount`, `NATIVE_REUSE_UNAVAILABLE` reroutes, cold rebuilds, and `continue()` rebuilds), covering full payload density (text, reasoning, `tool-call` arguments, `file` contents, system prompt, and tool schemas) and returning `CONTEXT_WINDOW_EXCEEDED` before `Agent.create()`.

### Dynamic Token Calibration, Projection & Compaction Safety
- Rebuilt `extractSurfaceMessages` (`src/context.js`) against real DSH contracts: reconstructs `stream`-only `assistant/message` blocks via `assembleAssistantStream` (with `block-end` fallback), projects `image/offload` events even when `TokenMeter` nodes omit `node.images`, and caches frozen projections per session revision.
- Aligned `headersMatch` with `sessionConfigIdentity` (`provider`, canonical base model ID, `hasTools`) so same-model `reasoningEffort` and dynamic `tools` changes preserve SDK physical anchors after SDK auto-summarization, while always computing post-anchor deltas directly from `result.nodes` plus tool-schema deltas (`estimateToolsTokens(header) - estimateToolsTokens(anchor.header)`).
- Tightened active continuation detection (`willConsumeActiveContinuation`) to require no subsequent non-runtime-context user input and an exact matching live continuation token before adopting continuation physical budget.
- Decoupled step-scoped vs turn-total SDK metering (`RuntimeSession.beginStep()`) and persisted `sdkSummarized` + `modelCallId`: prevents Step 1 `promptTokens` from leaking onto Step 2 continuations, guarantees calibration input-boundary parity on post-SDK-summary `native_reuse`, skips multi-call (`modelCallCount > 1`) and pruned continuation turns, compacts duplicate `runtime-context` snapshots before `estimateRequestTokens`, replays mixed-version (legacy + modern) logs in strict chronological order, and tracks replaced ranges by `seq` for legacy `compaction/summary` events even when `shadowedTokenCount` is absent.
- Fixed `compaction/prune` during active tool continuation and intermediate multi-tool `assistant/message` back-scanning (`O(N)` single-pass `readSdkPromptAnchor`).
- Hardened `buildCompactionPrompt` (`src/compaction-prompt.js`) and `adapter.js` compaction path: removed the `40,000`-char floor, added CJK/non-ASCII density-aware total-envelope budgeting (`estimateCompactionTokens`), stripped raw image binaries during compaction while preserving task metadata via `offloadedImageText`, and added a single bounded 50%-cap overflow retry on upstream `CURSOR_CONTEXT_TOO_LONG`.

### Cross-Channel Session Epoch, Continuation Lifecycle & Performance
- Added cross-channel shared **Session Epoch** ownership (`sessionEpochs` shared across `proxy` and `direct` transports) enforced across every async gap (`catalog`, `acquire`, `activate`, `claim`, `continue`, `connect`, `send`, `cache`, `onPath`, `seal`) so superseded runs abort cleanly without evicting newer `idle` agents or launching duplicate SDK runs.
- Hardened continuation cleanup and shutdown (`src/transport.js`, `src/runtime.js`): `abortSessionContinuations` covers both `continuations` and active non-auxiliary `sessions` with `request.signal` racing and bounded timeouts; `continue()` rebuilds and `transport.close()` are strictly bounded; `RuntimeSession` calls `stream.return()` and idempotent `run.cancel()` on abort, and routes normal disposal AND late `Agent.create`/`Agent.resume` arrivals after cancellation through a unified tracked `disposeSdkAgent` helper with `@cursor/sdk@1.5.3` `agent.close()` fallback; added independent orphan handoff `continuationTTLMs` (4h default) without affecting host long-tool watchdog pausing.
- Included `remote` (Local ↔ Remote SSH) execution boundary in `bridgeIdentity` so mid-tool boundary shifts trigger `execution_boundary_changed` semantic rebuilds and update `bridge.readSdkOutput`.
- Optimized long-history sync hot paths without relaxing verification: `O(N)` `readSdkPromptAnchor` (99x fewer `eventAt` calls), streaming `historyIdentity` with frozen-revision prefix memoization, and mtime/size-validated checkpoint metadata caching.

### UI & Repository Structure
- Unified bottom dock quota ring geometry (`16×16`, `viewBox="0 0 20 20"`, `r=7`, `strokeWidth=2.8`) and `[ring] <percent> <label>` typography with the context pill (`client/usage-entry.js`, `client/context.js`, `src/usage/styles.js`).
- Added horizontal progress bars (`role="progressbar"`) inside both the quota detail popup (all three categories with tone colors) and the context breakdown popup (3-color stacked breakdown + SDK measured prompt bar).
- Updated plugin icon (`assets/icon.png`), moved `usage-entry.js` into `client/usage-entry.js`, and organized all test suites under `test/unit/` and `test/adversarial/`.

### Testing
- Integrated `test/adversarial/*.test.mjs` into `npm test` and `npm run check` alongside `test/unit/*.test.mjs` and `IntegrationBench` tests (189 unit + 65 adversarial + 5 benchmark = **259 passing tests**).

## [0.2.0] — 2026-12-02 — Deep Architecture Optimization

### SDK & Runtime
- Upgraded `@cursor/sdk` from `1.0.40` to `1.5.3` and dynamically read `sdkVersion` from package metadata (retaining backwards-compatible historical `1.0.40` usage migration).
- Passed real DSH workspace path via `local.reportedWorkspacePath` on `Agent.create`, `Agent.resume`, and per-send `agent.send`, eliminating the erroneous `checkpoints-v1` path in Cursor `<user_info>`.
- Wired official `local.onConnectionStateChange` to pause the inactivity watchdog during SDK reconnections and resume cleanly once reconnected.
- Added optional `sdkDiagnosticLogs` configuration wired to `Cursor.configure({ local: { diagnosticLogs } })`.

### Harness & Prompt Framing
- Eliminated the verbatim `toolHistory` JSON schema dump from `<dsh_reference_context>`, reducing reconstructed prompt overhead by ~90% in multi-tool sessions.
- Replaced double-escaped JSON transcript wrapping with structured `<dsh_system_instructions>`, `<dsh_reference_context>`, `<dsh_runtime_context>`, `<dsh_message>`, `<dsh_thinking>`, `<dsh_tool_call>`, and `<dsh_live_user_request>` framing; incremental `append` turns deliver natural user text plus only changed runtime-context deltas.
- Added deterministic structural boundary escaping (`escapeBoundaryText` + attribute escaping) in `src/request-context.js` so untrusted tool outputs (marked `trust="untrusted"`) and historical messages cannot close outer envelope tags, inject nested/obfuscated tags, or forge `Latest user request —` sections (reduces framing boundary confusion without re-introducing JSON bloat; semantic prompt injection remains governed by DSH tool approval and sandbox boundaries).
- Added full compatibility with modern DSH (`>=0.2.1` / `0.2.2`) message roles and content blocks: `role: 'system'` extraction (fixing Remote SSH detection, empty system clearing, and `replaceSystemPrompt` dedup), `role: 'developer'` `tool-addition` / `tool-removal` blocks, `file` blocks, and `maxTokens` prompt guidance for all auxiliary `purpose` calls (e.g., `session-title`).

### Lossless Model Capability Access
- Added model alias resolution (`ModelListItem.aliases`) in `resolveVariant`, `modelSelection`, and `pool.js` account scheduling.
- Exposed `reasoning.defaultEffort` in `resolveModel` from catalog `isDefault` variants.
- Preserved catalog default `fast` mode instead of unconditionally forcing `fast=false`.
- Added explicit `maxMode` support (`modelConfig.maxMode` and `@maxMode=true/false`), fixed orthogonal parameter filtering so custom parameters never drop `maxMode`, and added strict rejection when `@maxMode=false` conflicts with a Max Mode-only variant.
- Added arbitrary per-model `params` pass-through in config and UI Max Mode toggle in settings.
- Replaced hardcoded `quotaCategory` model list with prefix pattern matching (`default`, `auto*`, `composer*`, `grok*`).
- Used real account `periodStart`/`periodEnd` for billing cycle progress (fallback: 23rd) and honored `RateLimitError.retryAfterMs` / `rateLimit.reset` for dynamic cooldowns.
- Emitted `llm/models-updated` alongside `llm/adapters-updated` when catalog changes.

### Context Management & Compaction Coordination
- Mapped `CURSOR_CONTEXT_TOO_LONG` (including during continuation) to DSH canonical `CONTEXT_WINDOW_EXCEEDED`, enabling automatic DSH overflow compaction recovery.
- Subscribed to `onDelta` `model-call-completed` to capture exact single-model-call prompt tokens (`sdkContext.promptTokens`) and calibrate `installCursorContextMeter` with a full `TokenMeasurementBaseline.usage` payload.
- Explicitly separated **SDK physical context budget** (used during native live reuse, active tool continuation, and valid checkpoint resume — preventing double compaction after SDK native auto-summarization) from **DSH logical history budget** (automatically used whenever semantic rebuild is required due to account switch, expired/missing checkpoint, model/tools/system prompt change, or DSH compaction/prune/image-offload).
- Scaled `buildCompactionPrompt` `maxPromptChars` dynamically to the model's `contextWindow` with a hard-fit pass so overflow recovery compaction over large multi-summary DSH histories never overflows the summarizer call itself.
- Tracked Cursor SDK native auto-summarization (`summary-started` / `summary-completed` / `SDKSummaryMessage`) in `cursorCompactionStatus` projection, diagnostics, and UI, resetting stale prompt anchors to avoid redundant double compaction.
- Added timestamp-bounded `retireSessionCheckpoints` to clean up superseded pre-compaction checkpoints on disk after history rewrites.

### Tool Calling & Bridge
- Fixed parallel tool call serialization by coalescing multi-call batches announced via `tool-requests-listed` and `tool-call-started` into a single DSH handoff, enabling true concurrent tool execution in DSH.
- Reset inactivity watchdog on `partial-tool-call` updates to prevent timeouts during long tool argument generation.
- Upgraded Ajv validation to `allErrors: true` (up to 8 deduplicated issues) with rich zero-secret constraint metadata (`requiredField`, `expectedType`, `additionalProperty`, `allowedValues`, `limit`, `pattern`, `expectedValue`).
- Replaced flat 2-strike validation abort with error-class-aware progressive correction (stops fast on 3 identical repeated errors while allowing up to 4 progressive fixes per tool / 8 per step).
- Forwarded `SDKCustomTool.annotations` and `outputSchema`, removed duplicate tool-name description prefixes, attached protobuf-safe `structuredContent` for compact JSON object results, capped `sdkCalls` dedup cache at 1,000 entries, and extended SSH spilled-output reader (`src/tool-output.js`) to support `ops_inspect_local_file` (`path`) in addition to `read` (`file_path`).

### Session Reuse, Recovery & Diagnostics
- Enabled native SDK session reuse across follow-up images (`send({ text, images })`), dynamic tool updates (`local.customTools`), same-model parameter changes (`sendOptions.model`), and workspace `cd` (`local.reportedWorkspacePath`).
- Explicitly distinguished and surfaced `recoveryMode` (`fresh`, `native_reuse`, `native_checkpoint_resume`, `native_tool_continuation`, `semantic_rebuild`) across diagnostics, `replayState`, `cursorContextRoute` projection, and Dock UI.
- Expanded sanitized allowlisted diagnostics in `request-diagnostics.jsonl` with model/effort/context metadata, lifecycle events, connection state, SDK compaction, tool batching, account switches, and capability degradations.

### Evaluation & Testing
- Added `architecture-optimizations.test.mjs` covering all new capabilities, adversarial-review regressions, P1-1 prompt boundary escaping, and P1-2 dual-budget context metering (total 185 passing tests).
- Built standalone `IntegrationBench` (`bench/`) comparative evaluation framework supporting Arms A/B/C/D across 13 deterministic scenarios with hard spend/request/token budget guardrails and workspace/CLI-flag confinement (5 framework tests).

## [0.1.38] — Baseline Release
- Smooth continuation recovery on mid-turn configuration changes and content-policy error mapping (`CURSOR_CONTENT_POLICY`).
- Compact dock, retry diagnostics, theme decoupling, HTTP/1.1 SSE toggle, and checkpoint recovery on `@cursor/sdk@1.0.40`.
