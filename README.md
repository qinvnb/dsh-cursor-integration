<p align="center">
  <img src="./assets/icon.png" width="112" height="112" alt="DSH Cursor Integration 图标">
</p>

<h1 align="center">DSH Cursor Integration</h1>

<p align="center">在 DSH 中通过 Cursor 官方 SDK 接入模型，提供多账号会话绑定、原生会话复用、上下文校准与用量状态栏。</p>

<p align="center">
  <a href="https://github.com/qinvnb/dsh-cursor-integration/releases/latest"><img src="https://img.shields.io/badge/version-0.2.1-2563eb" alt="Version 0.2.1"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.9-339933" alt="Node.js >= 24.9">
  <img src="https://img.shields.io/badge/%40cursor%2Fsdk-1.5.3-111827" alt="@cursor/sdk 1.5.3">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b7280" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#配置参考">配置参考</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="https://github.com/qinvnb/dsh-cursor-integration/blob/main/docs/ARCHITECTURE.md">架构设计</a> ·
  <a href="https://github.com/qinvnb/dsh-cursor-integration/blob/main/CHANGELOG.md">更新日志</a>
</p>

## 快速开始

运行环境要求：**Node.js 24.9+**、**DSH LLM 接口 `0.2.1-rc.3+`** 以及具备相应模型权限的 **Cursor API Key**。

1. 从 [GitHub Releases](https://github.com/qinvnb/dsh-cursor-integration/releases/latest) 下载最新的 `.tgz` 离线安装包，在 DSH 插件管理器中填写文件的本机绝对路径并安装。
2. 进入 DSH 设置 → **Cursor 集成**，填写账号名称和 API Key 并保存（多账号可依次添加）。
3. 在 **模型目录** 中拉取账号可用模型并按需添加；点开单个模型可调整显示名称、图片能力、上下文容量、Fast Mode 与 Max Mode。

> **升级说明**：覆盖安装新版 `.tgz` 不会清除 `~/.dsh/storages/dsh-cursor-integration/` 下已保存的账号缓存、历史会话记录与磁盘检查点。

如需代理，可在 **连接设置** 中填写本机 HTTP / 混合代理地址，并按需切换流式协议（HTTP/2 或 HTTP/1.1 SSE）或开启 Cursor SDK 断流重连（同时适用于代理与直连）。

<details>
<summary>从源码本地打包安装（备选）</summary>

```sh
git clone https://github.com/qinvnb/dsh-cursor-integration.git
cd dsh-cursor-integration
npm ci --legacy-peer-deps
npm run build
npm pack
```

将生成的 `dsh-cursor-integration-*.tgz` 本机绝对路径填入 DSH 插件管理器安装即可。

</details>

## 主要功能

- **无损接入 Cursor 模型目录**：按账号自动发现模型别名、默认推理档位、Fast Mode、Max Mode 与上下文上限；禁止静默能力降级，手动封顶或回退均记录到诊断信息。
- **多账号会话级绑定与统一状态栏**：新会话按模型类别、账期进度与限流冷却择优路由；活跃会话优先保持原账号绑定以保留原生复用与 Prompt Cache，仅在出现可用 Included 额度、当前账号硬耗尽或限流故障时切换。输入区底部状态栏以统一的轮盘 + 百分比 + 进度条详情展示上下文与账号额度，并支持随时手动切号。
- **原生复用、检查点恢复与动态校准压缩**：追问带图、增删工具、切换工作区或同基础模型下调整 `contextWindow` / `Max Mode` 均可原地热更新复用；区分原生复用、检查点恢复、工具续接与历史语义重建，结合 SDK 实测 Prompt Token、动态密度校准与重建前预算预检，精准触发 DSH 压缩并避免与 SDK 原生摘要重复压缩。
- **并行工具、会话并发防护与 SSH 兼容**：并行工具批次合并交由 DSH 统一审批与并发执行，参数校验失败时返回字段纠偏提示；通过跨通道 Session Epoch 防止过期并发请求覆盖新会话状态；支持结构化工具结果及 SSH 远程工作区下读取溢出到本地文件的工具输出。
- **网络与脱敏可观测排查**：支持 Cursor 专用代理、直连/代理线路一键检测、HTTP/2 与 HTTP/1.1（SSE）切换、以及不含密钥与正文内容的本地 JSONL 诊断日志。

## 配置参考

除设置页可视化操作外，也可直接在 DSH Profile 配置（`cordis.patch.yml`）中声明。以下示例中的 `your-model-id` 请替换为账号目录中实际可用的模型 ID：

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
        # contextWindow: 200000        # 全局默认上下文容量上限（可选）
        usageRefreshMinutes: 5
        models:
          - id: your-model-id
            name: Your model
            inputModalities: [text, image]
            # contextWindow: 200000    # 单模型上下文容量上限（可选，留空用目录上限）
            # maxMode: true            # 留空按目录自动判定；true 强制开启；false 禁用 Max 档位
            params: {}
```

### 上下文窗口与模型参数速查

- **下发给 SDK 的 `context` 档位优先级**：模型 ID 后缀 `@context=<值>` > 单模型 `models[].contextWindow` > 全局 `providers.cursor.contextWindow` > `models[].params.context` > 账号目录默认最高档位。
- **对外容量与压缩阈值**：有效容量取 `min(已配 contextWindow, 目录选中档位)`；留空时采用目录公布的最高档位。手动设置低于目录上限的容量会写入 `context_window_capped` 诊断，并同步影响状态栏容量与自动压缩触发点。
- **常用模型 ID 后缀**：支持 `@context=200k`、`@fast=true`、`@maxMode=true`（例如 `claude-sonnet-4-6@context=200k`）；若显式 `maxMode: false` 与仅 Max Mode 可用的档位冲突，会直接报错而不会静默降级。
- **动态调整与会话复用**：同一基础模型下调整 `contextWindow` 或 `Max Mode` 支持跨回合原地热更新，不打断原生会话复用（仅当调小容量触发压缩、工具挂起中段改动 SDK 模型对象或跨账号切换时会触发重建）。
- **图片能力声明**：仅在确认目标模型支持视觉输入时勾选图片能力或在 `inputModalities` 中包含 `image`。

### 上下文、压缩与本地数据

- **双口径上下文展示**：输入区同时展示 SDK 实测 Prompt Token（当前原生会话物理占用）与 DSH 本地估算（完整逻辑历史，用于跨账号或语义重建预算），并支持展开查看三色分段进度条明细。
- **手动压缩命令**：如需启用插件自带的后台手动压缩，可将 Agent Preset 中的 `command-compact` 替换为 `dsh-cursor-integration/manual-compaction`，之后使用 `/compact` 或 `/compact cancel`。
- **本地存储与诊断**：运行期数据位于 `~/.dsh/storages/dsh-cursor-integration/`。其中 `request-diagnostics.jsonl` 及其滚动备份仅记录模型解析、恢复方式、网络重连、工具批次与账号切换等脱敏事件，不包含 API Key、完整提示词、聊天正文与源码。空闲检查点在启动时及每 6 小时清理一次，默认保留 7 天、最多 32 份，SDK 状态目录总量目标上限为 1 GiB。

完整实现细节见 [架构设计文档](https://github.com/qinvnb/dsh-cursor-integration/blob/main/docs/ARCHITECTURE.md)。

## 常见问题

<details>
<summary>代理连不上或流式输出频繁中断怎么办？</summary>

1. 在设置 → **Cursor 集成 → 连接设置** 中核对本机代理端口（支持 HTTP 或混合代理），并尝试将流式协议在 `http2` 与 `http1`（SSE）之间切换。
2. 开启 `proxyAgentRetries: true` 启用 SDK 断流重连，或在 **Cursor 用量** 页面运行「一键检测模型线路」，对可直连的模型自动优先直连。
3. 查看 `~/.dsh/storages/dsh-cursor-integration/request-diagnostics.jsonl` 中的网络事件与错误分类。

</details>

<details>
<summary>为什么没有按预期比例自动压缩？</summary>

DSH 的自动压缩阈值由 `compaction-basic` 的 `thresholdRatio` 控制。若使用了多个 Agent Preset（如 `preset-standard`、`preset-ptc` 等），需确认顶层与各嵌套 preset 下的 `compaction-basic` 阈值已同步（可在设置页保存一次压缩阈值自动同步全部嵌套配置）。

</details>

<details>
<summary>如何确认本轮命中了原生复用还是语义重建？</summary>

点击输入区底部的 **检查点** 胶囊即可查看当前状态与恢复方式（`原生会话复用` / `原生检查点恢复` / `原生工具续接` / `基于历史语义重建` / `新建会话`），或在 `request-diagnostics.jsonl` 中检索 `lifecycle` 字段。

</details>

<details>
<summary>为什么提示账号额度已达上限并直接拦截了请求？</summary>

当自动调度模式下所有可用账号的套餐额度均达到 `100%` 且按量额度未启用或余额为 `$0` 时，插件会前置返回 `CURSOR_RATE_LIMITED` 避免无效消耗。正在进行中的工具续接、账期已过期的旧缓存以及底部手动指定的账号不会被误拦。

</details>

## 开发与测试

```sh
npm ci --legacy-peer-deps
npm run check      # 运行全部 259 项测试（单元 + 对抗 + 基准）并构建客户端
npm run pack:check # 预览打包文件清单
npm pack           # 在本地生成可供 DSH 安装的 .tgz 文件
```

- `npm test` 依次运行根目录单元测试（`npm run test:unit`）与对抗回归套件（`npm run test:adversarial`），全部基于模拟 SDK，无需消耗真实额度。
- `npm run build` 使用 `esbuild` 构建浏览器端产物 `src/client.js`。

## IntegrationBench 对照测评

`bench/` 内置 13 个对照场景，支持比较 Cursor CLI（Arm A）、直连 Cursor SDK（Arm B）、DSH 基线插件（Arm C，默认取 Git HEAD 或 `--baseline-dir`）与当前版本（Arm D）：

```sh
npm run bench:list                        # 列出全部场景
npm run bench:test                        # 运行框架自检
npm run bench:mock -- --max-requests 500  # 离线对照基线与当前版本
```

真实模型测评需设置 `CURSOR_API_KEY`，并显式声明 `--allow-spend` 与预算上限（单行命令同时适用于 PowerShell 与 Bash）：

```sh
npm run bench:live -- --allow-spend --arms A,B,C,D --model composer-2.5 --effort high --scenarios single-turn-reasoning,single-file-bugfix,parallel-tool-calls --max-usd 2.0 --max-requests 30
```

报告默认输出至 `bench/results/latest.json` 与 `bench/results/latest.md`；离线模式会将需真实模型验证的能力标记为 `Unverified Capabilities`。

## 许可证与图标署名

项目代码采用 [MIT](LICENSE) 许可证。

[鲸鱼娘图标](assets/icon.png) 为非官方同人改编：角色原型「溟月」由上善无形创作，[DeepSeek 女仆形象](https://www.pixiv.net/artworks/148186519) 由 ZipZipPipe 二次设计；本项目参考 [鲸鱼娘社区设定](https://treapgogo.github.io/deepseek-whale-girl/index.html) 重新绘制白底头像并加入光标。图标按 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 协议共享。
