# DSH Cursor Integration Architecture

本文档描述 `dsh-cursor-integration` 在完成深度架构优化后的系统架构、分层职责边界、执行模式评估、上下文与工具桥接机制、会话恢复语义及可观测性设计。

---

## 1. 架构目标与分层边界

核心设计目标：**在不破坏 DSH 原生交互体验、安全审批边界、SSH 远程工作区、多账号调度与持久化会话日志的前提下，最大化无损释放 Cursor SDK 所接入模型的原生能力。**

```mermaid
flowchart TD
    subgraph DSH["DSH Host Runtime (Outer Harness)"]
        Loop["dsh-agent-loop (Turn/Step Machine)"]
        Log["dsh-session (Durable Event Log)"]
        Tools["dsh-tools (Approval, Sandbox, Parallel Exec, SSH)"]
        Meter["dsh-token-meter (Pressure & Projections)"]
        Comp["dsh-compaction-basic (Auto & Overflow Compaction)"]
    end

    subgraph Plugin["dsh-cursor-integration (Lossless Adapter Layer)"]
        Adapter["adapter.js (Model Discovery, Alias/MaxMode/Params, Failure Taxonomy)"]
        Pool["pool.js (Multi-Account Scheduler, Retry-After Cooldown, Cycle Progress)"]
        Context["context.js (Single-Call SDK Context Calibration & Projections)"]
        Transport["transport.js (Native Reuse, Parallel Batch Coalescing, Recovery Router)"]
        Runtime["runtime.js (SDK 1.5.3 Session, onDelta, reportedWorkspacePath, ConnectionState)"]
        Bridge["native.js + validation.js (Progressive Schema Correction, Structured Results, Dedup)"]
        Diag["request-diagnostics.js (Allowlisted Zero-Secret JSONL Telemetry)"]
    end

    subgraph SDK["@cursor/sdk@1.5.3 (Local Agent Runtime)"]
        Agent["Agent.create / resume / send(prompt, sendOptions)"]
        CustomMcp["custom-user-tools MCP Executor"]
        Store["JsonlLocalAgentStore (Per-Generation Checkpoints)"]
    end

    Loop --> Adapter
    Adapter --> Pool
    Adapter --> Transport
    Transport --> Runtime
    Runtime --> Bridge
    Runtime --> Agent
    Agent <--> CustomMcp
    CustomMcp <--> Bridge
    Agent --> Store
    Runtime --> Diag
    Context -.calibrate.-> Meter
    Adapter -.CONTEXT_WINDOW_EXCEEDED.-> Comp
```

### 职责边界矩阵

| 能力领域 | 归属层 | 设计说明 |
| --- | --- | --- |
| 对话持久化、工具审批、权限沙箱、SSH 远程执行、子 Agent/Workflow | **DSH** | 保持 DSH "Model-visible ⟺ logged" 与零审批绕过安全不变量 |
| 多账号调度、额度池追踪、冷却与故障切换、网络代理作用域 | **Plugin (`pool.js`, `proxy.js`)** | 严格按 `apiKey` 隔离会话与检查点，支持 `Retry-After` 精确冷却 |
| 模型目录发现、别名解析、推理档位、Fast/Max Mode、上下文上限 | **SDK + Plugin (`adapter.js`)** | 优先读取 SDK 目录元数据与 `isDefault`/`isMaxMode`，禁止静默降级 |
| 原生会话状态、KV Cache、流式传输、断流重连、原生摘要事件 | **Cursor SDK (`@cursor/sdk@1.5.3`)** | 通过 `send()` 增量更新 `model`/`customTools`/`reportedWorkspacePath` 与图片 |
| 工具并发调度与幂等去重 | **Plugin + DSH** | 通过 `tool-requests-listed` 合并并行批次，一次交由 DSH 并行执行 |

---

## 2. 执行模式评估：DSH Native Mode vs Cursor Native Mode

我们基于 `@cursor/sdk@1.5.3` 与 `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-agent-loop` 的真实源码接口，对两种候选执行模式进行了严格评估：

### 候选方案 A：深度优化的 DSH Native Mode（已采用为主架构）
- 所有 DSH 工具（本地 OPS、MCP、SSH 远端工具、子 Agent）通过 `local.customTools` 注册到 Cursor SDK 的 `custom-user-tools` 通道，`tools: ['mcp']`。
- DSH 完整掌控工具审批、安全沙箱、SSH 远程执行和可重放会话日志。
- 通过消除 `toolHistory` 提示词冗余（减少约 90% 提示词开销）、启用 `reportedWorkspacePath`、并行工具批次合并（`tool-requests-listed`）、多模态/工具/工作区/参数原生复用、`model-call-completed` 精确上下文校准、`CONTEXT_WINDOW_EXCEEDED` 溢出恢复联动和渐进式参数纠错，在单一简洁架构内消除了主要能力损耗点。

### 候选方案 B：Cursor Native Mode（经源码验证后暂不强行引入）
经核实 `@cursor/sdk@1.5.3` 与 DSH 源码，当前存在三项硬性接口边界：
1. **SDK 缺少内置工具的交互式审批回调**：在 `@cursor/sdk@1.5.3` 本地运行时中，内置工具（`shell`、`edit`、`write`、`delete`）遇到需交互审批操作时会直接拒绝（`Local SDK runs cannot request interactive approval for ...`），未向宿主暴露可桥接到 DSH 审批弹窗的回调（仅有内部 `@internal` 的 `onMcpAuthRequest` 与面向虚拟内存树的 `local.fs`）。
2. **DSH `LlmAdapter` 协议不允许私下产生未落盘副作用**：DSH 的 `StreamChunk` 协议只承载模型输出与待执行 `tool-call`，且核心不变量要求一切模型可见上下文与工具结果必须可由 DSH `Session` 日志重放；若在 `LlmAdapter.stream()` 内部偷偷执行 Cursor 内置文件修改或 Shell，会绕过 DSH 审批、沙箱、回滚与跨账号/跨模型日志一致性。
3. **SSH 远程工作区不兼容**：Cursor SDK 运行在本地主机，而 DSH SSH 工作区文件与命令位于远端 Linux 节点，无法直接启用 Cursor 本地磁盘工具或语义索引。

**结论**：遵循“优先保持单一简洁架构、不通过绕过权限的不稳定 Hack 强行实现”的原则，本版本将优化后的 **DSH Native Mode** 作为唯一生产执行架构，同时在 `IntegrationBench` 中保留 **Arm A（Cursor CLI）** 与 **Arm B（Direct Cursor SDK Agent）** 作为真实对照组，持续量化优化后插件与 Cursor 原生 Agent 之间的实际表现差距。

---

## 3. 模型原生能力无损接入

1. **别名与目录解析 (`src/provider.js`, `src/adapter.js`)**：
   - `findCatalogModel` / `resolveVariant` 支持 `ModelListItem.aliases` 自动解析并规范化为真实 `model.id`。
   - `resolveModel` 从目录 `isDefault` variant 自动推导并暴露 `reasoning.defaultEffort`。
2. **Fast Mode / Max Mode / 任意参数透传**：
   - `fast` 不再无条件强置为 `false`，未显式配置时继承目录默认 variant。
   - `maxMode` 支持三种来源：目录兼容变体全部要求 `isMaxMode` 时自动开启、模型配置 `maxMode: true`、以及 `@maxMode=true` 语法；若显式 `@maxMode=false` 与必须 Max Mode 的变体冲突，则明确抛 `INVALID_PARAMETER` 拒绝，绝不静默降级。
   - 兼容变体匹配仅按 `variants` 实际声明的参数键过滤，避免正交自定义参数（如 `params: { verbosity: ... }`）意外清空 `maxMode`。
3. **动态额度分类与真实账期 (`src/pool.js`)**：
   - `quotaCategory` 由静态硬编码数组升级为前缀模式匹配（`default`、`auto*`、`composer*`、`grok*`），新发布的 Cursor/Auto/Composer/Grok 模型自动归入 `auto` 额度池。
   - `cycleProgress` 优先读取账号真实的 `periodStart` / `periodEnd`（缺失时回退 23 日）。
   - `reportFailure` 优先读取 `@cursor/sdk@1.5.3` `RateLimitError.retryAfterMs` / `rateLimit.reset` 动态设置冷却时长（限幅 15s–15m）。
4. **能力降级可观测**：
   - 当手动 `contextWindow` 低于目录 `maxContext`、辅助请求 `maxTokens` 退化为提示词指导、或原生检查点恢复回退为历史重建时，显式写入 `degradations` 与诊断日志。

---

## 4. 上下文管理与双层压缩协同

1. **彻底移除 `toolHistory` 提示词倾倒与结构边界转义 (`src/request-context.js`)**：
   - 旧版本将整个 `options.toolHistory`（数十个工具的完整 JSON Schema）序列化进 `<dsh_reference_context>`，导致每次新建/重建会话浪费约 12,000–18,000 Token。新版本完全由 `local.customTools` 原生传递工具定义，并采用无双重 JSON 转义的结构化标签格式（`<dsh_system_instructions>` / `<dsh_reference_context>` / `<dsh_runtime_context>` / `<dsh_message>` / `<dsh_thinking>` / `<dsh_tool_call>` / `<dsh_live_user_request>`）。
   - 对所有不可信工具输出（标注 `trust="untrusted"`）、历史转录与运行时上下文执行确定性保留标签与属性转义，并中和历史段内伪造的 `Latest user request —` 标题，消除边界逃逸风险（同时不重新引入重复 JSON 膨胀；语义层面的提示注入仍由 DSH 工具审批与沙箱机制防护）。
   - 增量续聊（`append: true`）仅发送用户自然语言内容与发生变化的运行时上下文增量。
2. **双预算上下文校准：SDK 物理上下文 vs DSH 逻辑历史 (`src/runtime.js`, `src/context.js`, `src/transport.js`, `src/checkpoints.js`)**：
   - 订阅 `@cursor/sdk@1.5.3` `onDelta` 的 `model-call-completed` 事件，提取单次模型调用的完整 Prompt Token 数（`promptTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`），彻底区分“整轮累计计费 Token”与“当前上下文真实占用”。
    - `installCursorContextMeter` 严格区分两类上下文预算并引入动态密度校准（`0.2.1`）：
      - **动态校准因子与边界一致性**：仅在非辅助、非续接、单步单次模型调用（`modelCallCount === 1`）且当前 SDK Agent 未曾触发原生摘要（`!sdkSummarized`）的干净回合持久化 `sdkContext.dshEstimatedTokens`（基于 `compactRuntimeContext` 去重后的实际发送消息）；`context.js` 按 `seq` + `modelCallId` 双重去重，支持旧格式日志跨压缩/重启确定性折叠，将倍率钳制在 `[1.0, 3.5]`，并在 `compaction/summary` 后保留已学密度因子。
      - **原生会话复用 / 活跃工具续接 / 有效检查点恢复预算**：`extractSurfaceMessages` 基于真实 DSH 契约（`assembleAssistantStream` + `image/offload` 投影 + 冻结修订缓存）重建表面历史，`headersMatch` 与 `sessionConfigIdentity` 统一按 `(provider, baseModelId, hasTools)` 判定，结合 $O(N)$ `readSdkPromptAnchor`、活跃续接 `compaction/prune` 保护及多工具中间步回溯，准确返回 **SDK 物理上下文**。
      - **语义重建预算与发送前复核**：当复用不可用或发生 TOCTOU 降级重建时，若经历过 SDK 原生摘要采用校准后的 DSH 逻辑历史预算，未经历摘要则取 `Math.max(sdkAnchorTotal, calibratedEstimated)`；同时在 `transport.acquire` / `connect` 调用 `Agent.create()` 前执行 `checkSemanticRebuildBudget` 预检，超窗时直接返回 `CONTEXT_WINDOW_EXCEEDED` 交由 DSH 压缩。
      - **总信封与密度感知压缩**：`buildCompactionPrompt` 移除 40K 下限，计入首尾指令包络并按 CJK/非 ASCII 密度收敛裁剪；`adapter.js` 压缩请求剥离原始图片二进制（用 `offloadedImageText` 保留关键任务上下文），并在上游仍报超窗时提供一次 50% 预算上限的有界重试。
3. **溢出恢复、动态压缩预算与 SDK 原生摘要协同 (`src/adapter.js`, `src/compaction-prompt.js`, `src/runtime.js`, `src/context.js`)**：
   - 将 `CURSOR_CONTEXT_TOO_LONG` 映射为 DSH 标准码 `CONTEXT_WINDOW_EXCEEDED`，自动激活 `dsh-compaction-basic` 溢出恢复压缩（同时不被 `dsh-llm-retry` 盲目重试）。
   - `buildCompactionPrompt` 按目标模型 `contextWindow` 动态计算 `maxPromptChars` 并在 Stage 3 启用硬适配裁剪，确保即使在运行期 `sdk_resume_failed` 或 Step-1 切号触发语义重建溢出时，压缩摘要请求自身也不会超窗或陷入恢复循环。
   - 监听 `summary-started` / `summary-completed` 与 `SDKSummaryMessage`，按步去重记录 SDK 原生自动摘要次数与回退状态到 `cursorCompactionStatus` 投影和诊断日志，并在 SDK 完成原生摘要后立即清空旧 Prompt 锚点。
   - DSH 压缩触发 `semantic_rebuild` 时，按截止时间戳安全清理该会话的过期旧磁盘检查点（`retireSessionCheckpoints`，Windows 删除失败标记 `retired-*` 由 `sweep` 回收）。

---

## 5. 工具调用桥接优化

1. **并行工具批次合并 (`src/transport.js`, `src/runtime.js`)**：
   - 旧版本在首个 `tool-call` 到达时立即跳出流并交付 DSH，导致模型同一轮发出的多路并行工具调用在跨帧到达时被退化为逐个串行执行。
   - 新版本结合 `onDelta` 的 `tool-requests-listed`（`callCount`）与 `tool-call-started`（区分 `custom-user-tools` 与 SDK 内部工具），在有更多并行桥接调用在途时进行短时界限合并（默认单次空闲等待 35ms、总上限 250ms；单调用或全量到齐时 0ms 立即放行），将整批并行调用一次交付 DSH 并发执行。
   - `partial-tool-call` 持续刷新无活动看门狗，避免大文件写入参数生成阶段被误判超时。
2. **全量 Schema 诊断与错误分类感知纠错 (`src/validation.js`, `src/native.js`)**：
   - Ajv 切换为 `allErrors: true`（上限 8 条），一次性返回 `requiredField`、`expectedType`、`additionalProperty`、`allowedValues`、`limit`、`pattern`、`expectedValue` 等可操作约束，依然严格不回显用户参数值。
   - `NativeBridge` 区分**重复相同错误**（同工具 + 同问题签名 + 同参数哈希：最多 2 次纠错，第 3 次立即中止防死循环）与**渐进式修正**（参数或错误集合持续变化：单工具最多 4 次、单步总上限 8 次，成功完成宿主工具交付后清零）。
3. **结构化元数据、结果与 SSH 本地溢出读取 (`src/native.js`, `src/tool-output.js`)**：
   - 原生透传 `SDKCustomTool.annotations`（MCP 规范白名单字段）与 `outputSchema`，去除重复的工具名前缀。
   - 紧凑合法的 JSON 对象工具结果同时填充 `structuredContent` 与 `content`，图片结果保留原生 `{ type: 'image', data, mimeType }`。
   - `sdkOutputReader` 同时支持 `read`（`file_path`）与 DSH OPS 的 `ops_inspect_local_file`（`path`），修复 SSH 工作区下大工具输出落盘无法读取的问题。

---

## 6. 会话复用、检查点与多账号切换

1. **双层身份模型 (`src/native.js`, `src/transport.js`)**：
   - `agentSessionIdentity`（跨轮原生复用边界）：绑定 `{ apiKey, baseModelId, hasTools, remote, sessionId, system, purpose }`。
   - 同一账号、同一基础模型、同一执行边界下，以下变更均通过 `@cursor/sdk@1.5.3` `agent.send(prompt, sendOptions)` **原生复用现有会话**（无需重建）：
     - 追问包含新图片（仅提取新增消息的图片，通过 `send({ text, images })` 原生传递）；
     - 动态增删工具（如 `ops_discover_tools`，在 `hasTools` 保持为 `true` 时通过 `local.customTools` 原地更新）；
     - 同一基础模型的参数切换（如推理档位 / Fast / Context 档位，通过 `sendOptions.model` 原地更新）；
     - 同一执行边界内的目录切换 `cd`（通过 `local.reportedWorkspacePath` 原地更新，消除 Cursor `<user_info>` 中误报的 `checkpoints-v1` 路径）。
   - 账号切换（`apiKey` 变更）、跨基础模型切换、本地/SSH 边界切换、系统提示词变更、工具从无到有/从有到无、以及历史压缩/改写，则显式进入 `semantic_rebuild`，并在 `replayState.response.lifecycle.recoveryMode` 与 UI 检查点浮窗中明确区分：
     - `fresh`（新建会话）
     - `native_reuse`（原生会话复用）
     - `native_checkpoint_resume`（原生检查点恢复）
     - `native_tool_continuation`（原生工具续接）
     - `semantic_rebuild`（基于历史的语义重建）
2. **会话级账号绑定、跨通道代次隔离与精确复用核验 (`src/pool.js`, `src/adapter.js`, `src/transport.js`, `src/index.js`)**：
   - **新建会话 / 必须 `semantic_rebuild`**：完全沿用原有 `rank()` 排序策略（Included 套餐优先 → On-Demand 账期进度粘性与最低占比均衡），无额外滞回参数。
   - **已有会话跨轮绑定与统一额度分类**：`plannedRef(model, binding)` 与 `route(...)` 共享同一套决策与有效额度视图（瞬态轮询报错保留有效缓存，账期过期自动失效），明确区分 `included_available`、`ondemand_available`、`hard_exhausted`（含关闭按量且套餐 100% 耗尽）与 `unknown`：硬耗尽账号拒绝接收普通新请求同时保障 `pinned` 工具续接安全；绑定前通过 `supportsSelection` 验证目标账号目录完整能力并通过 `snapshotVersion` 防异步 `resolve()` 过期；`proxy ↔ direct` 切换时通过 `releaseIdleSession` 平滑交接磁盘检查点。
   - **跨通道 Session Epoch、有界清理与 SSH 边界**：`proxy` 与 `direct` 共享同一 `sessionEpochs` 代次映射，拦截陈旧 run 的 `continuations` 注册、`idle` 写回、`onPath` 覆盖与检查点发布；`abortSessionContinuations` / `continue()` / `transport.close()` 全部支持 `request.signal` 与有界超时，`RuntimeSession` 在中止时显式调用 `stream.return()` 与幂等 `run.cancel()`，在 `agent[Symbol.asyncDispose]()` 超时时回退调用 `@cursor/sdk@1.5.3` `agent.close()` 立即释放 executor lease；独立 `continuationTTLMs` 清理孤儿挂起流而不影响宿主长工具暂停看门狗；`bridgeIdentity` 纳入 `remote` 边界确保 Local ↔ SSH 中段切换安全重建。
3. **官方重连状态监听 (`src/runtime.js`)**：
   - 接入 `local.onConnectionStateChange`：`reconnecting` 时暂停无活动看门狗并纳入重试预算止损，`connected` 时恢复看门狗并记录连接状态事件。

---

## 7. 可观测性与诊断

诊断记录默认写入 `~/.dsh/storages/dsh-cursor-integration/request-diagnostics.jsonl`（可通过 `requestDiagnostics: false` 关闭；另可按需开启 `sdkDiagnosticLogs: true` 透传到 `Cursor.configure({ local: { diagnosticLogs } })`）。

所有字段严格白名单过滤，不写入 API Key、聊天正文、完整系统提示词、原始代码或未脱敏错误消息，记录事件包括：
- `turn_start`：配置协议、模型 ID、推理档位、Max Mode、实际与目录上下文上限、匿名账号标签
- `session_lifecycle`：创建/复用/恢复/重建动作、`recoveryMode`、`reasonCode`、动态更新标志
- `connection_state`：`reconnecting` / `connected`、`attempt`、`errorClass`、`stallAborted`
- `sdk_compaction`：SDK 原生摘要状态与 `fallback` 标志
- `model_call_usage`：单步实测 `promptTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`
- `tool_batch`：批次工具数、预期并行数、合并耗时
- `account_switch` / `capability_degradation`：账号切换原因与非预期能力降级事件
- `turn_result`：终态、阶段、SDK Request/Run ID、分类错误码、脱敏事实及聚合计数
