<p align="center">
  <img src="./assets/icon.png" width="88" height="88" alt="DSH Cursor Integration icon">
</p>

<h1 align="center">DSH Cursor Integration</h1>

<p align="center">Use Cursor models in DeepSeek Harness (DSH) through the official Cursor SDK.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-cursor-integration"><img src="https://img.shields.io/npm/v/dsh-cursor-integration" alt="Latest npm version"></a>
  <a href="https://github.com/qinvnb/dsh-cursor-integration/releases/latest"><img src="https://img.shields.io/github/v/release/qinvnb/dsh-cursor-integration?color=2563eb" alt="Latest GitHub release"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.9-339933" alt="Node.js >= 24.9">
  <img src="https://img.shields.io/badge/%40cursor%2Fsdk-1.5.3-111827" alt="@cursor/sdk 1.5.3">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b7280" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Install from npm</strong></a> ·
  <a href="https://github.com/qinvnb/dsh-cursor-integration/releases/latest">Download .tgz</a> ·
  <a href="#features">Features</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="README.md">简体中文</a>
</p>

![Composer with context and checkpoint details. The SDK reports 30% usage, DSH estimates 90%, and the session has resumed from a checkpoint.](docs/session-preview.png)

*Sample data. Select the context meter or checkpoint indicator below the chat input for details.*

## Features

| Feature | How it works |
| --- | --- |
| 🧠 **Session reuse** | When Cursor can reuse a session, the plugin sends only the new turn. |
| 💰 **Account selection** | The plugin prefers accounts with included quota left for the selected model. |
| 💾 **Session recovery** | Resume from a SQLite checkpoint or rebuild from DSH history after a restart. |
| 📊 **Context usage** | SDK token counts help calibrate local estimates and avoid unnecessary compression. |
| 🛠️ **Tool calls** | DSH handles approvals and runs tools in parallel. The plugin reads structured results and output files in SSH workspaces. |
| ⚡ **Model settings** | Set the context window, Fast Mode, and Max Mode for each model. |
| 🌐 **Connections** | Direct and proxied connections support HTTP/2, SSE, and automatic reconnects. |
| 🔍 **Diagnostics** | The status bar shows quota and recovery details. Local logs omit sensitive content. |

## Quick start

Requires Node.js 24.9+, DSH LLM `0.2.1-rc.3` or later, and a Cursor API key with access to your chosen models.

### Install from npm (recommended)

In DSH, open **Plugins → Add plugin**, enter the npm package name [`dsh-cursor-integration`](https://www.npmjs.com/package/dsh-cursor-integration), and follow the prompts.

You can also use the [`dsh` command bundled with DSH Desktop](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md#bundled-command-runtime). Launch Desktop once to initialize its profile, then **quit Desktop completely**. Run the following command in a terminal and reopen Desktop when it finishes.

```sh
dsh plugin --profile desktop add dsh-cursor-integration
```

### Other installation methods

Download the **prebuilt `.tgz` package** from [GitHub Releases](https://github.com/qinvnb/dsh-cursor-integration/releases/latest). Enter its absolute path in the DSH plugin manager and install it.

<details>
<summary>Build from source</summary>

```sh
git clone https://github.com/qinvnb/dsh-cursor-integration.git
cd dsh-cursor-integration
npm ci --legacy-peer-deps
npm run build
npm pack
```

Install the generated `dsh-cursor-integration-*.tgz` in the DSH plugin manager using its absolute path.

</details>

### Configure and verify

1. Open **Settings → Cursor Integration**. Enter an account name and API key, then save and enable the account. Use **Add account** to configure additional accounts.
2. Refresh the model catalog. Save a selection of models or use all models available to the account.
3. Select a Cursor model and send a message. After the first reply, ask a follow-up. The checkpoint indicator shows whether Cursor reused the session.

> Upgrades preserve cached account data, history, and checkpoints. Incompatible checkpoints may require a rebuild from DSH history.

## Context and session recovery

### Reading the context meter

After Cursor summarizes a conversation, the native session may use less space than the history DSH retains. The screenshot above shows a model with a 200K context window.

| Reading | Example | What it measures |
| --- | --- | --- |
| SDK prompt tokens | 60K (30%) | Input tokens in the most recent native request. |
| DSH estimate | 180K (90%) | Estimated size of the history DSH can use to rebuild the session. |

The readings overlap, so don’t add them together. On an account switch or a rebuild, the plugin checks the estimated prompt size against the model’s available context and blocks oversized requests.

### Resuming a session

```mermaid
flowchart TD
    A{"Can the native session be reused?"} -->|Yes| B["Continue the session"]
    A -->|No| C{"Is a valid SQLite checkpoint available?"}
    C -->|Yes| D["Resume through the SDK"]
    C -->|No| E["Check the account and context limit"]
    E -->|Fits| F["Rebuild from DSH history"]
    E -->|Too large| G["Return a context limit error"]
```

The plugin verifies that the checkpoint is intact and matches the session. Network or authentication errors during recovery leave the checkpoint available for retry. A rebuild uses only the history DSH retains.

The checkpoint indicator and the `lifecycle` field in `request-diagnostics.jsonl` identify new sessions, native reuse, checkpoint recovery, tool continuations, and rebuilds.

### Account selection

Suppose accounts A and B both support the model. A has used 80% of its included quota and B has used 30%.

- If the current session on A is reusable, the plugin usually stays on A so Cursor can reuse the prompt cache.
- Once A runs out of included quota, the plugin prefers B’s remaining quota over on-demand billing on A.

Routing also considers billing cycles and rate-limit cooldowns. Usage figures can lag between refreshes. Manual switches apply to new requests only. Active tool calls keep their original account.

## Configuration

Edit model names, image input, and other options under **Settings → Cursor Integration** or in your DSH profile’s `cordis.patch.yml`.

<details>
<summary>YAML example for accounts, proxy settings, and models</summary>

Save the API key in DSH first. Set `apiKeyEnv` to the credential name and replace `your-model-id` with an ID from the account’s catalog.

```yaml
- id: cursor-integration
  name: dsh-cursor-integration
  config:
    # proxyUrl: http://127.0.0.1:7890
    agentHttpProtocol: http2           # Use http1 for HTTP/1.1 SSE
    requestDiagnostics: true
    sdkDiagnosticLogs: false
    proxyAgentRetries: false
    providers:
      cursor:
        apiKeyEnv: CURSOR_API_KEY
        # accounts:
        #   - label: Main
        #     apiKeyEnv: CURSOR_API_KEY
        #     configured: true
        #   - label: Backup
        #     apiKeyEnv: CURSOR_API_KEY_BACKUP
        #     configured: true
        # contextWindow: 200000        # Provider-wide cap
        usageRefreshMinutes: 5
        models:
          - id: your-model-id
            name: Your model
            inputModalities: [text]    # Use [text, image] for vision models
            # contextWindow: 200000    # Per-model cap
            # maxMode: true            # Omit for automatic selection
            params: {}
```

</details>

<details>
<summary>Model settings and context windows</summary>

The first applicable setting determines the SDK context tier.

1. The `@context=<value>` suffix on the model ID
2. The model’s `contextWindow`
3. The provider’s `contextWindow`
4. The model’s `params.context`
5. The highest tier in the account’s catalog

| Setting | Behavior |
| --- | --- |
| Context limit | The lower of the configured cap and catalog limit applies. A manual cap updates the meter and compression threshold and logs `context_window_capped`. |
| Model ID suffixes | Append `@context=200k`, `@fast=true`, or `@maxMode=true` to a model ID, as in `claude-sonnet-4-6@context=200k`. |
| Model catalog | The catalog lists aliases, default reasoning levels, and context limits. Setting `maxMode: false` returns an error if the chosen tier requires Max Mode. |
| Image input | Enable image input in settings or add `image` to `inputModalities` only for models that support vision. |

You can usually reuse a session after adding an image, changing tools or directories, or adjusting the window or Max Mode on the same base model. Compression, account switches, and model changes during a tool call may require a rebuild.

</details>

### Connections

Under **Cursor Integration**, enter your local HTTP or mixed proxy port, or leave it blank for a direct connection. Both routes support HTTP/2, HTTP/1.1 (SSE), and automatic reconnects.

Saving connection settings reloads the plugin. Wait for the current request to finish before saving.

### Manual compression

To run compression in the background, replace `command-compact` in the Agent Preset with `dsh-cursor-integration/manual-compaction`. Use `/compact` to start and `/compact cancel` to cancel.

### Large files and interrupted writes

When DSH provides both `write` and `edit`, the plugin guides the model to create a small skeleton for a large file, then fill in one section at a time. In HTML, a comment such as `<!-- DSH_PENDING_CHARTS -->` marks a section to replace. Existing files can be edited in place. Small files can still be written in one call. There is no fixed size limit for each section. Repeating `write` overwrites the file.

After an interruption, the plugin looks for confirmed writes in the latest unfinished exchange within the last 128 messages. It asks the model to inspect the actual file before continuing. It never replays writes automatically. A warning appears if the run ends with unresolved section markers. The count comes from tool results. The model still needs to check the file and its syntax using available tools.

### Local data

The plugin stores session data and logs in `~/.dsh/storages/dsh-cursor-integration/`.

- `request-diagnostics.jsonl` and its rotating backups record account switches, session recovery, tool calls, and reconnects. They omit API keys, full prompts, chat content, and source code.
- `turn_result.timings` records connection, SDK startup, and response latency in milliseconds. For file calls that take at least 10 seconds to generate, streaming updates can produce a `file_progress` event every 20 seconds, up to 30 events per run. Compare `lastUpdateAgeMs` and `lastGrowthAgeMs` to see if the content is still growing. The counters in `turn_result.fileProgress` omit file paths and content.
- SQLite checkpoints can contain messages and tool results. Keep the directory private. The plugin cleans up idle checkpoints at startup and every six hours. By default, it keeps up to 32 checkpoints from the past seven days and targets 1 GiB for the SDK state directory.

## Troubleshooting

<details>
<summary>The model provider does not support my region</summary>

When Cursor explicitly reports a regional restriction, the plugin displays the reason, logs `CURSOR_REGION_RESTRICTED`, and stops retries and account switching. Choose a model available in your region before sending another message.

</details>

<details>
<summary>Proxy connection fails or streaming stops</summary>

1. Check the proxy port and try switching between `http2` and `http1` (SSE).
2. For automatic reconnects, enable the option in connection settings or set `proxyAgentRetries` to `true`.
3. Check `request-diagnostics.jsonl` for network events and error details.

**Connection tests use quota.** The test under **Cursor Usage** sends one direct request per model and a second via proxy if configured. Subsequent turns prefer direct connections for models that pass the direct test.

</details>

<details>
<summary>Automatic compression starts earlier or later than expected</summary>

Check that `compaction-basic` uses the same `thresholdRatio` in the active Agent Preset and its nested presets. Save the compression threshold under **Cursor Integration** to synchronize the values.

</details>

<details>
<summary>CURSOR_RATE_LIMITED before the request is sent</summary>

Automatic routing blocks requests when no eligible account has included quota or on-demand credit left. This check excludes manual selections and active tool calls. A previous cycle’s usage alone cannot trigger it.

</details>

## Testing and building

Version 0.2.5 includes 272 unit tests, 61 adversarial regression tests, 4 long-history performance tests, and 5 checks for the benchmark suite.

| Scenario | Regression coverage |
| --- | --- |
| Staged edits, interrupted writes, and unresolved markers | [File recovery](test/unit/file-workflow-integration.test.mjs) · [Progress diagnostics](test/unit/file-progress.test.mjs) |
| Truncated replies, unresolved calls in long tool chains, and missing summary data | [Checkpoint integrity](test/unit/checkpoint-verification.test.mjs) |
| Account changes, smaller windows, and rerouting after a failed resume | [Request lifecycle](test/adversarial/11-request-lifecycle.test.mjs) |
| Tool timeouts and delayed SQLite cleanup after cancellation | [Continuation races](test/adversarial/04-continuation-cleanup-races-timeouts.test.mjs) · [Resource cleanup](test/unit/lifecycle-regression.test.mjs) |
| Token metering, reuse checks, and memory use with long histories | [Long-history performance](test/adversarial/06-long-history-perf-memory.test.mjs) |

<details>
<summary>Build and test</summary>

```sh
npm ci --legacy-peer-deps
npm run check      # Run all three suites and build the client
npm run pack:check # Preview package contents
npm pack           # Create the installation archive
```

`npm test` runs the unit and adversarial suites offline using simulated requests and local SQLite storage. `npm run build` bundles the client with esbuild.

Measure latency and memory use with `node --test test/adversarial/06-long-history-perf-memory.test.mjs`. Compare runs under similar load and concurrency.

</details>

<details>
<summary>IntegrationBench</summary>

[IntegrationBench](bench/) compares Cursor CLI (A), the standalone Cursor SDK (B), a baseline version of the plugin (C), and the current version (D) in 13 scenarios. The default baseline is `v0.1.38`. Select another with `--baseline-ref` or `--baseline-dir`.

```sh
npm run bench:list
npm run bench:test
npm run bench:mock -- --max-requests 500
```

Live benchmarks can incur charges. Set `CURSOR_API_KEY` and pass `--allow-spend` along with spending and request limits.

```sh
npm run bench:live -- --allow-spend --arms A,B,C,D --model composer-2.5 --effort high --scenarios single-turn-reasoning,single-file-bugfix,parallel-tool-calls --max-usd 2.0 --max-requests 30
```

Reports go to `bench/results/latest.json` and `bench/results/latest.md` by default. Offline reports flag untested model features under `Unverified Capabilities`.

</details>

## License

[MIT License](LICENSE)
