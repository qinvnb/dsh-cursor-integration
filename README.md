<p align="center">
  <img src="./assets/icon.png" width="112" height="112" alt="DSH Cursor Integration 图标">
</p>

<h1 align="center">DSH Cursor Integration</h1>

<p align="center">在 DSH 里通过 Cursor 官方 SDK 使用模型，管理多个账号，并在同一会话中继续对话和调用工具。</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#配置参考">配置参考</a> ·
  <a href="docs/ARCHITECTURE.md">架构设计</a> ·
  <a href="CHANGELOG.md">更新日志</a>
</p>

## 快速开始

需要 **Node.js 24.9+**、**DSH LLM 接口 0.2.1-rc.3+** 和有相应模型权限的 **Cursor API Key**。本项目使用 `@cursor/sdk@1.5.3`。

1. 从 [GitHub Releases](https://github.com/qinvnb/dsh-cursor-integration/releases/latest) 下载 `.tgz` 安装包，在 DSH 插件管理器中填写文件的本机绝对路径并安装。
2. 进入 DSH 设置中的 **Cursor 集成**，填写账号名称和 API Key，保存账号。
3. 在 **模型目录**中获取账号的模型列表，按需添加模型。点开模型即可设置显示名称、图片能力、上下文容量、Fast Mode 和 Max Mode。

如需代理，在 **连接设置**中填写本机 HTTP 或混合代理地址。这里也可以切换流式协议，或开启 Cursor SDK 断流重连。重连同时适用于代理和直连。

## 主要功能

- **读取 Cursor 模型目录**：按账号发现模型别名、推理档位、Fast Mode、Max Mode 和上下文上限。能力降级会记录原因。
- **多账号与用量**：按模型类别、账期额度和限流冷却时间选账号，支持批量查询用量，也能从输入区手动切换账号。
- **续聊、恢复与压缩**：追问带图、修改工具或切换工作区时可复用会话。插件区分原生复用、检查点恢复、工具续接与历史重建，并用 SDK 实测的 Prompt Token 帮助 DSH 判断何时压缩。
- **并行工具与 SSH**：并行工具请求由 DSH 统一执行，校验失败时返回字段问题以便纠正。支持结构化结果，以及 SSH 场景下读取溢出到本地文件的工具输出。
- **网络与排查**：提供 Cursor 专用代理、线路检测、HTTP/2 和 HTTP/1.1（SSE）切换，以及脱敏的本地诊断日志。

## 配置参考

也可以在 DSH 配置中声明插件。以下示例里的模型 ID 应替换为账号目录中可用的 ID。

```yaml
- id: cursor-integration
  name: dsh-cursor-integration
  config:
    # proxyUrl: http://127.0.0.1:7890 # 使用本机代理时取消注释
    agentHttpProtocol: http2        # HTTP/1.1（SSE）使用 http1
    requestDiagnostics: true        # 记录脱敏的请求诊断
    sdkDiagnosticLogs: false        # 按需开启 SDK stderr 诊断
    proxyAgentRetries: false        # 按需启用 SDK 断流重连
    providers:
      cursor:
        apiKeyEnv: CURSOR_API_KEY    # DSH 凭据引用
        usageRefreshMinutes: 5
        models:
          - id: your-model-id
            name: Your model
            inputModalities: [text, image]
            maxMode: false
            params: {}
```

- **模型参数**：以账号目录为准。未设置 `contextWindow` 时采用目录公布的上限。手动设置更低的上限会记入诊断。只有确认模型支持图片时，才在设置页启用图片能力，或在 `inputModalities` 中加入 `image`。
- **上下文与压缩**：输入区同时显示 SDK 实测 Prompt Token 和 DSH 本地估算。上下文溢出可触发 DSH 的压缩恢复，插件也会跟踪 SDK 自动摘要，避免重复压缩。若要启用插件的手动压缩命令，可将预设里的 `command-compact` 换成 `dsh-cursor-integration/manual-compaction`，然后使用 `/compact` 或 `/compact cancel`。
- **本地数据与诊断**：数据保存在 `~/.dsh/storages/dsh-cursor-integration/`。其中 `request-diagnostics.jsonl` 及其滚动备份记录模型配置、会话恢复方式、网络重连、工具批次和账号切换等事件，排除 API Key、完整提示词、聊天正文和原始代码。空闲检查点在启动时及每 6 小时清理，保留期为 7 天，最多 32 份，SDK 状态文件总量目标为 1 GiB。

实现细节见[架构设计文档](docs/ARCHITECTURE.md)。

## 开发与测试

```sh
npm ci --legacy-peer-deps
npm run build
npm test
npm run pack:check
npm pack
```

`npm test` 使用模拟 SDK，无需真实模型调用。`npm run pack:check` 预览安装包内容。`npm pack` 在本地生成可供 DSH 安装的 `.tgz` 文件。

## IntegrationBench 对照测评

`bench/` 提供 13 个场景，比较 Cursor CLI、直接调用 Cursor SDK、DSH 基线插件和当前插件。DSH 基线默认取 Git HEAD，也可通过 `--baseline-dir` 指定。

```sh
npm run bench:list                      # 列出场景
npm run bench:test                      # 运行框架自检
npm run bench:mock -- --max-requests 500 # 离线对照 DSH 基线与当前版本
```

真实测评需设置 `CURSOR_API_KEY`，并显式指定 `--allow-spend` 和预算，例如：

```sh
npm run bench:live -- \
  --allow-spend --arms A,B,C,D \
  --model composer-2.5 --effort high \
  --scenarios single-turn-reasoning,single-file-bugfix,parallel-tool-calls \
  --max-usd 2.0 --max-requests 30
```

报告默认写入 `bench/results/latest.json` 和 `bench/results/latest.md`。离线报告会将需要真实模型验证的能力标为 `Unverified Capabilities`。

## 许可证与图标署名

项目代码采用 [MIT](LICENSE)。

[鲸鱼娘图标](assets/icon.png) 为非官方同人改编。角色原型「溟月」由上善无形创作，[DeepSeek 女仆形象](https://www.pixiv.net/artworks/148186519) 由 ZipZipPipe 二次设计。本项目参考[鲸鱼娘社区设定](https://treapgogo.github.io/deepseek-whale-girl/index.html)，重新绘制白底头像并加入光标。图标按 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 共享。
