<p align="center">
  <img src="./assets/icon.png" width="88" height="88" alt="DSH Cursor Integration 图标">
</p>

<h1 align="center">DSH Cursor Integration</h1>

<p align="center">通过 Cursor 官方 SDK 在 DeepSeek Harness（DSH）中使用 Cursor 模型。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-cursor-integration"><img src="https://img.shields.io/npm/v/dsh-cursor-integration" alt="npm 最新版本"></a>
  <a href="https://github.com/qinvnb/dsh-cursor-integration/releases/latest"><img src="https://img.shields.io/github/v/release/qinvnb/dsh-cursor-integration?color=2563eb" alt="GitHub 最新发布版本"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.9-339933" alt="Node.js >= 24.9">
  <img src="https://img.shields.io/badge/%40cursor%2Fsdk-1.5.3-111827" alt="@cursor/sdk 1.5.3">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b7280" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#快速开始"><strong>通过 npm 安装</strong></a> ·
  <a href="https://github.com/qinvnb/dsh-cursor-integration/releases/latest">下载 .tgz</a> ·
  <a href="#主要功能">主要功能</a> ·
  <a href="#配置参考">配置参考</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="docs/ARCHITECTURE.md">架构设计</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="readme-en.md">English</a>
</p>

![插件状态栏与详情面板示例，SDK 实测占用 30%，DSH 历史估算 90%，本轮已从检查点恢复](docs/session-preview.png)

*图中使用示例数据。点击输入框下方的上下文用量或「检查点」可查看详情。*

## 主要功能

| 功能 | 说明 |
| --- | --- |
| 🧠 **会话复用** | 沿用现有 Cursor 会话时，插件只发送本轮新增内容。 |
| 💰 **账号调度** | 自动选择账号时，优先使用模型对应的套餐额度。 |
| 💾 **会话恢复** | 重启后可从 SQLite 检查点恢复会话，也可根据 DSH 保存的历史重建。 |
| 📊 **上下文用量** | 插件根据 SDK 实测的 Token 数校准本地估算，减少重复压缩。 |
| 🛠️ **工具调用** | DSH 负责审批和并行执行工具。插件支持结构化结果和 SSH 工作区的输出文件。 |
| ⚡ **模型设置** | 可为每个模型设置上下文窗口、Fast Mode 和 Max Mode。 |
| 🌐 **网络连接** | 支持直连、HTTP 代理、流式协议切换和断流重连。 |
| 🔍 **状态与日志** | 状态栏显示账号额度和会话恢复方式，脱敏日志记录请求和连接事件。 |

## 快速开始

安装需要 Node.js 24.9+、DSH LLM 接口 `0.2.1-rc.3` 或更高版本，以及有权访问目标模型的 Cursor API Key。

### 通过 npm 安装（推荐）

在 DSH 中打开 **插件 → 添加插件**，输入 npm 包名 [`dsh-cursor-integration`](https://www.npmjs.com/package/dsh-cursor-integration)，按提示完成安装。

如果使用[桌面版自带的 `dsh` 命令](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#bundled-command-runtime)，请先启动一次 DSH 以初始化配置，然后**完全退出桌面端**。在终端运行以下命令，安装完成后重新打开 DSH。

```sh
dsh plugin --profile desktop add dsh-cursor-integration
```

### 其他安装方式

从 [GitHub Releases](https://github.com/qinvnb/dsh-cursor-integration/releases/latest) 下载 **`.tgz` 安装包**，在 DSH 插件管理器中输入安装包的绝对路径并安装。

<details>
<summary>从源码构建安装包</summary>

```sh
git clone https://github.com/qinvnb/dsh-cursor-integration.git
cd dsh-cursor-integration
npm ci --legacy-peer-deps
npm run build
npm pack
```

在 DSH 插件管理器中输入生成的 `dsh-cursor-integration-*.tgz` 的绝对路径并安装。

</details>

### 配置并验证

1. 打开 **设置 → Cursor 集成**，填写账号名称和 API Key，点击 **保存并启用此账号**。配置其他账号时，先点击 **添加账号**。
2. 展开 **模型目录**，点击 **获取模型目录**。添加需要的模型并保存，或选择 **跟随账号全部模型**。
3. 在对话中选择 Cursor 模型，发送一条消息。收到回复后再追问一次，点击输入框下方的 **检查点**，查看本轮是否复用了原会话。

> 升级插件会保留本地账号缓存、会话历史和检查点。如果旧检查点与新版不兼容，插件可能会在下次追问时根据 DSH 历史重建会话。

## 上下文与会话恢复

### 上下文用量

Cursor 生成摘要后，原生会话使用的 Token 数可能少于 DSH 本地估算值。页首示例中的上下文窗口为 200K。

| 状态栏读数 | 示例 | 含义 |
| --- | --- | --- |
| SDK 实测 Prompt | 60K（30%） | 最近一次原生请求实际使用的输入 Token 数。 |
| DSH 本地估算 | 180K（90%） | 重建会话时，DSH 保存的历史预计占用的 Token 数。 |

这两个数值不能相加。切换账号或重建会话时，插件会根据目标模型的上下文窗口重新估算请求大小。若超出可用容量，插件会在发送前返回错误。

### 会话恢复

```mermaid
flowchart TD
    A{"能复用当前原生会话吗？"} -->|能| B["沿用原会话"]
    A -->|不能| C{"有可用的 SQLite 检查点吗？"}
    C -->|有| D["通过 SDK 恢复会话"]
    C -->|没有| E["重新选择账号并检查上下文容量"]
    E -->|容量足够| F["根据 DSH 历史重建会话"]
    E -->|超出容量| G["返回上下文超限错误"]
```

插件只使用与当前会话匹配且通过校验的检查点。如果恢复时遇到临时网络故障或认证失败，插件会保留检查点，供下次重试。重建会话只能使用 DSH 仍然保留的内容。

点击 **检查点** 可查看本轮是新建会话、复用原会话、从检查点恢复、续接工具调用，还是根据历史重建。诊断日志中的 `lifecycle` 字段也会记录这一信息。

### 多账号调度

假设账号 A 和 B 都能使用当前模型，A 已用掉套餐额度（Included）的 80%，B 已用掉 30%。

- 如果能复用 A 上的会话，插件通常会继续使用 A，以便利用已有的提示词缓存。
- 如果 A 的套餐额度已用完，插件会优先使用 B 的剩余额度，即使 A 已开启按量付费。

自动调度还会考虑账期和限流后的冷却时间。用量数据定期刷新，可能有延迟。手动切换账号只影响新请求，正在进行的工具调用仍使用原账号。

## 配置参考

在 **设置 → Cursor 集成** 中选择已添加的模型，可修改显示名称、上下文容量、图片输入、Fast Mode 和 Max Mode。也可以直接编辑 DSH 配置文件 `cordis.patch.yml`。

<details>
<summary>多账号、代理和模型配置示例</summary>

先在 DSH 中保存 API Key，再将 `apiKeyEnv` 设为对应的凭据名称。将 `your-model-id` 替换为模型目录中的 ID。

```yaml
- id: cursor-integration
  name: dsh-cursor-integration
  config:
    # proxyUrl: http://127.0.0.1:7890 # 使用本机代理时取消注释
    agentHttpProtocol: http2           # 使用 HTTP/1.1（SSE）时改为 http1
    requestDiagnostics: true           # 记录脱敏的请求诊断日志
    sdkDiagnosticLogs: false           # 按需开启 SDK stderr 诊断
    proxyAgentRetries: false           # 按需开启 SDK 断流重连
    providers:
      cursor:
        apiKeyEnv: CURSOR_API_KEY      # DSH 凭据引用
        # accounts:                    # 多账号池配置（可选）
        #   - label: Main
        #     apiKeyEnv: CURSOR_API_KEY
        #     configured: true
        #   - label: Backup
        #     apiKeyEnv: CURSOR_API_KEY_BACKUP
        #     configured: true
        # contextWindow: 200000        # 全局窗口上限（可选）
        usageRefreshMinutes: 5
        models:
          - id: your-model-id
            name: Your model
            inputModalities: [text]    # 支持图片的模型可改为 [text, image]
            # contextWindow: 200000    # 单个模型的窗口上限（可选）
            # maxMode: true            # 省略时按目录选择，false 禁用 Max Mode
            params: {}
```

</details>

<details>
<summary>模型参数与上下文窗口</summary>

插件按以下顺序选择 SDK 上下文档位，排在前面的设置优先。

1. 模型 ID 后缀 `@context=<值>`
2. 单个模型的 `contextWindow`
3. 全局 `contextWindow`
4. 单个模型的 `params.context`
5. 账号模型目录中的最高档位

| 设置 | 说明 |
| --- | --- |
| 窗口上限 | 实际容量取配置上限和所选档位容量中的较小值。手动调低上限时，插件会调整状态栏显示和自动压缩阈值，并记录 `context_window_capped`。 |
| 模型 ID 后缀 | 支持 `@context=200k`、`@fast=true` 和 `@maxMode=true`，例如 `claude-sonnet-4-6@context=200k`。 |
| 模型目录 | 目录提供模型别名、默认推理档位和上下文上限。如果所选档位要求开启 Max Mode，显式设置 `maxMode: false` 会报错。 |
| 图片输入 | 仅为支持图片的模型勾选 **图片**，或在 `inputModalities` 中添加 `image`。 |

追问时添加图片、增删工具、切换工作目录，或在同一基础模型上调整窗口和 Max Mode，通常仍可复用会话。切换账号、触发压缩或在等待工具结果时更换 SDK 模型，都可能需要重建会话。

</details>

### 连接设置

在 **Cursor 集成 → 连接与刷新** 中设置本机 HTTP 或混合代理端口，留空则直连。流式协议可选 HTTP/2 或 HTTP/1.1（SSE）。自动重连对直连和代理均生效。

保存连接设置会重新加载插件。请等当前请求结束后再保存。

### 手动压缩

要启用插件的后台压缩命令，请将 Agent Preset 中的 `command-compact` 替换为 `dsh-cursor-integration/manual-compaction`。输入 `/compact` 开始压缩，输入 `/compact cancel` 取消。

### 大文件写入与恢复

当 DSH 同时提供标准的 `write` 和 `edit` 工具时，插件会引导模型先写出大文件的基本结构，再按功能逐段替换占位注释，例如 `<!-- DSH_PENDING_CHARTS -->`。已有文件优先局部修改。小文件仍可一次写完，没有固定的字节数限制。只有 `write` 时，重复写入会覆盖文件，不能用来追加内容。

中断后，插件从最近 128 条消息内的未完成交互中提取已确认的写入记录，提示模型先通过 DSH 核对当前文件，再补缺失部分。插件不会自动重放写入。若本轮结束时仍有占位注释未确认替换，状态栏会显示“文件待核对”。计数依据工具返回结果，实际内容和语法仍需要模型使用可用工具检查。

### 本地数据

会话数据和日志保存在 `~/.dsh/storages/dsh-cursor-integration/`。

- `request-diagnostics.jsonl` 及其备份记录账号切换、会话恢复、工具调用和网络重连等事件。日志不包含 API Key、完整提示词、聊天正文或源码。
- 排查首段内容延迟时，按 `turn` 关联同一轮的记录。以下耗时单位均为毫秒。未观察到的阶段不填值。
  - `turn_start.adapterMs` 和 `acquireMs` 分别表示本次尝试的插件准备耗时、进入运行时前的会话获取耗时。`session_lifecycle` 记录会话复用方式和原因。
  - `turn_result.timings` 中的 `connectMs` 包含连接阶段的 SDK 加载（`sdkLoadMs`）、存储准备及实际执行的 Agent 创建（`agentCreateMs`）或恢复（`agentResumeMs`）。`prepareSendMs` 记录连接完成后的提示词与发送选项准备时间。
  - `sendStartMs` 和 `firstRunMs` 从本轮运行时启动计时。`sendToRunMs` 从调用 `agent.send()` 计到首次观察到 Run 或 RunSSE 请求。`sdkSendMs` 记录等待 `send()` 返回的时间，两者可能重叠。发送失败时可查看 `sendFailedAfterMs`。
  - `runToContentMs` 从首次 Run 计到第一段思考或正文，包含期间的重试和工具等待。`firstContentMs` 和 `firstTextMs` 分别记录运行时启动到首段可见内容和首段正文的耗时。运行中也可查看 `send_start`、`request_start`、`response_headers` 和 `first_content`。
- 生成文件工具参数超过 10 秒后，收到流式更新时会记录 `file_progress`，间隔至少 20 秒，每轮最多 30 条。`turn_result.fileProgress` 汇总生成中（`pending`）、已交给 DSH（`dispatched`）、确认成功（`confirmed`）、执行失败（`failed`）和待替换标记（`remaining`）的数量。`lastUpdateAgeMs` 和 `lastGrowthAgeMs` 分别表示距最近工具更新、距最近内容增长的毫秒数。收到重复更新时，内容可能没有增长。这些指标不包含文件路径或正文。
- SQLite 检查点可能包含对话和工具结果，请勿公开整个目录。插件启动时会清理空闲检查点，之后每 6 小时清理一次。默认保留最近 7 天内的检查点，最多 32 份。SDK 状态目录的目标大小上限为 1 GiB。

## 常见问题

<details>
<summary>为什么提示所选模型的服务商不支持当前地区？</summary>

Cursor 明确返回地区限制时，插件会显示该原因，记录 `CURSOR_REGION_RESTRICTED`，并停止自动重试和账号切换。请在模型选择器中切换到当前地区可用的模型，再发送消息。

</details>

<details>
<summary>代理连接失败或流式输出中断怎么办？</summary>

1. 在 **连接与刷新** 中核对代理端口，尝试切换 `http2` 和 `http1`（SSE）。
2. 如需自动重连，在设置中勾选 **启用 Cursor SDK 断流自动重连**，或将 `proxyAgentRetries` 设为 `true`。
3. 查看 `request-diagnostics.jsonl` 中的网络事件和错误类型。

**线路检测会消耗账号额度。** 点击 **Cursor 用量 → 一键检测模型线路** 后，每个已配置的模型都会收到一次直连请求。若已设置代理，还会通过代理再发一次。直连测试通过后，该模型的后续请求会优先直连。

</details>

<details>
<summary>为什么自动压缩的触发时间与设置不符？</summary>

检查当前 Agent Preset 及其嵌套预设中 `compaction-basic` 的 `thresholdRatio` 是否一致。在 **Cursor 集成** 中点击 **保存压缩阈值** 可同步这些设置。

</details>

<details>
<summary>为什么请求在发送前就返回了 CURSOR_RATE_LIMITED？</summary>

自动调度时，如果所有可用账号都已用完套餐额度，且没有可用的按量付费余额，插件会停止发送请求。手动指定账号或续接工具调用时不做这项检查。插件也不会仅凭上一账期的缓存拦截请求。

</details>

## 测试与构建

v0.2.5 包含 272 项单元测试、61 项对抗回归测试、4 项长历史性能测试和 5 项基准测试框架自检。

| 场景 | 回归用例 |
| --- | --- |
| 大文件分段编辑、断线后恢复和未完成标记提示 | [写入与恢复](test/unit/file-workflow-integration.test.mjs) · [进度诊断](test/unit/file-progress.test.mjs) |
| 回复截断、长工具链中的未完成调用、摘要数据缺失 | [检查点完整性](test/unit/checkpoint-verification.test.mjs) |
| 账号变更、窗口缩小、恢复失败后重新路由 | [请求生命周期](test/adversarial/11-request-lifecycle.test.mjs) |
| 工具续接超时、取消后 SQLite 句柄延迟释放 | [续接与并发](test/adversarial/04-continuation-cleanup-races-timeouts.test.mjs) · [资源释放](test/unit/lifecycle-regression.test.mjs) |
| 长历史下的 Token 计量、复用判断和内存开销 | [长历史性能](test/adversarial/06-long-history-perf-memory.test.mjs) |

<details>
<summary>运行测试并打包</summary>

```sh
npm ci --legacy-peer-deps
npm run check      # 运行单元、对抗与基准框架测试，再构建客户端
npm run pack:check # 预览打包文件清单
npm pack           # 在本地生成可供 DSH 安装的 .tgz 文件
```

- `npm test` 依次运行单元测试（`test/unit/`）与对抗回归套件（`test/adversarial/`），使用模拟请求和本地 SQLite 存储，无需消耗模型额度。
- `npm run build` 使用 `esbuild` 构建浏览器端产物 `src/client.js`。
- `npm run test:long-history` 单独测量长历史下的耗时和内存变化。完整检查会在其他对抗测试结束后运行这一组，避免并行的 SQLite 测试干扰 50 毫秒的计量预算。对比结果时请保持机器负载一致。

</details>

<details>
<summary>IntegrationBench 对照测评</summary>

[IntegrationBench](bench/) 用 13 个场景比较 Cursor CLI（A）、直接调用 Cursor SDK（B）、基线版插件（C）和当前插件（D）。基线默认为 `v0.1.38`，可通过 `--baseline-ref` 或 `--baseline-dir` 指定。

```sh
npm run bench:list                        # 列出全部场景
npm run bench:test                        # 运行框架自检
npm run bench:mock -- --max-requests 500  # 离线对照基线与当前版本
```

调用真实模型可能产生费用。请先设置 `CURSOR_API_KEY`，并在命令中指定 `--allow-spend`、费用上限和请求次数上限。

```sh
npm run bench:live -- --allow-spend --arms A,B,C,D --model composer-2.5 --effort high --scenarios single-turn-reasoning,single-file-bugfix,parallel-tool-calls --max-usd 2.0 --max-requests 30
```

报告默认输出至 `bench/results/latest.json` 与 `bench/results/latest.md`。离线模式下，只有真实模型才能验证的功能会列在 `Unverified Capabilities` 下。

</details>

## 许可证

本项目采用 [MIT](LICENSE) 许可证。
