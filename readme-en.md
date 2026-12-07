# DSH Cursor Integration

[中文](README.md) | English

Use Cursor models in DeepSeek Harness (DSH) through the official Cursor SDK. The plugin supports multiple accounts, native session reuse, checkpoint recovery, and a usage and context status bar.

[Latest release](https://github.com/qinvnb/dsh-cursor-integration/releases/latest) · [Changelog](CHANGELOG.md) · [Architecture](docs/ARCHITECTURE.md)

## Quick start

Requirements: **Node.js 24.9+**, **DSH LLM interface `0.2.1-rc.3+`**, and a **Cursor API key** with access to the models you want to use.

1. Download the latest `.tgz` from [GitHub Releases](https://github.com/qinvnb/dsh-cursor-integration/releases/latest). In the DSH plugin manager, enter the absolute path to the file and install it.
2. Open **Settings → Cursor Integration**. Add an account name and API key, then save. Repeat for any additional accounts.
3. Open the model catalog, refresh the account's available models, and add the ones you need. Model settings include the display name, image input, context window, Fast Mode, and Max Mode.
4. In a DSH chat, select an added Cursor model and send a test message.

Installing an updated `.tgz` preserves the account cache, session history, and checkpoints under `~/.dsh/storages/dsh-cursor-integration/`. The connection settings support an HTTP or mixed proxy, HTTP/2 and HTTP/1.1 SSE, and optional SDK reconnects.

## What the plugin does

- **Model discovery.** Reads model aliases, reasoning levels, context limits, Fast Mode, and Max Mode from the account catalog. Configuration overrides and fallbacks appear in diagnostics.
- **Account routing.** Routes new sessions by model category, billing-cycle usage, and rate-limit cooldown. Active sessions normally retain their assigned account to preserve native session reuse and prompt caching. You can switch accounts from the composer status bar.
- **Session continuity.** Reuses native sessions where possible and can recover from checkpoints, resume tool calls, or rebuild a session from its history. SDK token counts and DSH's local estimate help determine when to compress context.
- **Tool calls and remote workspaces.** DSH manages approval and execution for parallel tool batches. Session guards prevent stale requests from overwriting newer state. Structured tool output and overflow files in SSH workspaces are supported.
- **Connection diagnostics.** Check direct and proxy routes, switch streaming protocols, and inspect redacted local logs for troubleshooting.

## Configuration

You can use the settings UI or add configuration to the DSH profile's `cordis.patch.yml`. Replace `your-model-id` with an ID from your account's model catalog.

```yaml
- id: cursor-integration
  name: dsh-cursor-integration
  config:
    # proxyUrl: http://127.0.0.1:7890
    agentHttpProtocol: http2
    requestDiagnostics: true
    sdkDiagnosticLogs: false
    proxyAgentRetries: false
    providers:
      cursor:
        apiKeyEnv: CURSOR_API_KEY
        usageRefreshMinutes: 5
        models:
          - id: your-model-id
            name: Your model
            inputModalities: [text, image]
            params: {}
```

- **Context limits.** Resolution order is the model ID suffix `@context=<value>`, the model's `contextWindow`, the provider's `contextWindow`, the model's `params.context`, and the account catalog default. The effective capacity is capped by the selected catalog tier. Explicit limits also affect the status bar and automatic compression.
- **Model ID suffixes.** Common examples are `@context=200k`, `@fast=true`, and `@maxMode=true`. Disabling Max Mode for a tier that requires it produces an error. Declare image input only for models that support it.
- **Usage display.** The composer shows the SDK's prompt-token count for the current native session and DSH's local estimate for the full logical conversation.
- **Manual compression.** To use the plugin's manual compression tool, replace `command-compact` in the Agent Preset with `dsh-cursor-integration/manual-compaction`. The commands are `/compact` and `/compact cancel`.

## Troubleshooting

- **Proxy connection fails or streaming drops.** Check the HTTP or mixed proxy address under connection settings. Try `http2` or `http1` for SSE and enable `proxyAgentRetries` if reconnects are needed. The Cursor Usage settings page can check model routes.
- **Automatic compression starts too early or too late.** Check the `thresholdRatio` of `compaction-basic` on the active Agent Preset and its nested configuration. Saving the compression threshold in settings synchronizes nested presets.
- **Unsure whether a session was reused.** Open the checkpoint indicator below the composer or find the `lifecycle` field in `request-diagnostics.jsonl`.
- **The request is blocked for exhausted allowances.** In automatic routing, `CURSOR_RATE_LIMITED` can appear when all eligible accounts have exhausted their included quotas and have no usable on-demand balance. The composer supports manual account selection.

Runtime data lives under `~/.dsh/storages/dsh-cursor-integration/`. The request diagnostics and their rotating backups record redacted routing, recovery, and connection events. They exclude API keys, full prompts, messages, and source code. Idle checkpoints are cleaned at startup and every six hours. The defaults retain up to 32 checkpoints for seven days, with a 1 GiB target for total SDK state.

## Build and test

```sh
npm ci --legacy-peer-deps
npm run check
npm run pack:check
npm pack
```

Install the generated `dsh-cursor-integration-*.tgz` through the DSH plugin manager. `npm test` runs unit and adversarial regression tests using a mock SDK. `npm run build` bundles the browser client with esbuild.

## IntegrationBench

The benchmarks compare Cursor CLI, the standalone Cursor SDK, a DSH baseline, and the current plugin. The default DSH baseline is `v0.1.38`. You can select another baseline with `--baseline-ref` or `--baseline-dir`.

```sh
npm run bench:list
npm run bench:test
npm run bench:mock -- --max-requests 500
```

Mock benchmarks run offline. Live benchmarks require a Cursor API key, explicit permission to incur charges through `--allow-spend`, and budget limits. See the [benchmark reports and instructions](bench/) and the [Chinese README](README.md).

[MIT License](LICENSE)
