# ZCode Codex Bridge

Run Codex as a local provider inside [ZCode](https://github.com/zai-org/ZCode) without giving up ZCode's own tools, progress UI, or independent sessions.

The bridge translates ZCode's OpenAI-compatible chat-completions requests into the Codex app-server protocol. It forwards streaming commentary, readable reasoning summaries, token usage, and host tool calls back to ZCode.

## What it preserves

- OpenAI-compatible `/v1/chat/completions` and `/v1/models` endpoints
- streaming text, reasoning summaries, usage, and parallel tool calls
- ZCode-owned tools such as `TodoWrite` and workflow tools
- one ephemeral Codex thread per request, so ZCode sessions do not share conversation state
- fixed `high` reasoning effort and explicit context-window metadata
- bounded concurrency with visible `active`, `queued`, and `limit` health data

Codex threads default to `danger-full-access`, matching a locally trusted Codex session. Built-in browser, image, and multi-agent capabilities remain disabled when ZCode supplies host tools, so those actions continue through ZCode's visible tool layer. Set `CODEX_BRIDGE_SANDBOX_MODE=workspace-write` or `read-only` for a narrower deployment.

## Requirements

- macOS for the included LaunchAgent installer
- Node.js 22 or newer
- a working `codex` CLI with app-server support, or the Codex binary bundled with the ChatGPT desktop app
- ZCode v4-compatible provider configuration

The HTTP-only provider has been verified with Codex authenticated through ChatGPT. API-key-only Codex authentication is not yet covered by the runtime gate.

No npm dependencies are required.

## Quick start

```bash
git clone https://github.com/auyua9/zcode-codex-bridge.git
cd zcode-codex-bridge
npm test
./scripts/install-macos.sh
```

The installer:

1. installs the bridge under `~/.local/share/zcode-codex-bridge`;
2. creates a random mode-600 local API key under `~/.config/zcode-codex-bridge`;
3. installs and loads a per-user LaunchAgent;
4. backs up and idempotently adds `local-codex-bridge` to ZCode's provider file;
5. verifies the authenticated health endpoint.

Updates validate the key and target port before stopping an existing service. If the replacement cannot load or pass health checks, the installer restores the previous bridge, plist, and service.

Use `./scripts/install-macos.sh --no-zcode-config` to install only the service.

Restart ZCode after the first provider installation. The provider appears as **Codex (Local High)** with these model IDs:

- `gpt-5.6-sol`
- `gpt-5.6-terra`
- `gpt-5.6-luna`

All three advertise a 240,000-token context window and use high reasoning effort.

## Reusable Codex skill

The repository includes `skill/zcode-codex-bridge`. Copy that directory into your ZCode or Codex skill directory when you want an agent to follow the same installation, verification, concurrency-monitoring, and publication safeguards.

## Configuration

The service reads these environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_BRIDGE_HOST` | `127.0.0.1` | Listen address; keep this local unless you add transport security. |
| `CODEX_BRIDGE_PORT` | `18744` | Local HTTP port. |
| `CODEX_BRIDGE_API_KEY_FILE` | required | Path to the local bearer-token file. |
| `CODEX_BRIDGE_CODEX_BIN` | `codex` | Codex executable. |
| `CODEX_BRIDGE_DEFAULT_CWD` | current directory | Fallback working directory. |
| `CODEX_BRIDGE_ALLOWED_ROOTS` | default cwd | Path-delimited roots accepted from ZCode environment messages. |
| `CODEX_BRIDGE_MAX_CONCURRENCY` | `2` in code, `4` in installer | Maximum active turns; extra requests queue. |
| `CODEX_BRIDGE_MAX_PROMPT_BYTES` | model default | Prompt byte budget. |
| `CODEX_BRIDGE_TIMEOUT_MS` | 45 minutes | Turn timeout. |
| `CODEX_BRIDGE_TRANSPORT` | `http` | App-server upstream transport. Keep `http` to avoid proxy-sensitive Responses WebSocket reconnect storms. |
| `CODEX_BRIDGE_SANDBOX_MODE` | `danger-full-access` | Codex app-server sandbox. Use only on a trusted local machine. |
| `CODEX_BRIDGE_LAUNCHD_LABEL` | `io.github.zcode-codex-bridge` | Optional existing LaunchAgent label to update in place. |

To change the installed limit, set `CODEX_BRIDGE_MAX_CONCURRENCY` when running the installer again. Start with 4. Raise to 8 only after observing a persistent queue; a larger limit increases the number of in-flight requests affected by an app-server reset.

## Health and monitoring

The health endpoint requires the local API key:

```bash
key_file="${HOME}/.config/zcode-codex-bridge/api-key"
bridge_key=$(<"${key_file}")
curl -fsS -H "Authorization: Bearer ${bridge_key}" \
  http://127.0.0.1:18744/healthz
```

Example shape:

```json
{
  "status": "ok",
  "backend": "codex-app-server",
  "reasoning_effort": "high",
  "concurrency": { "active": 2, "queued": 0, "limit": 4 },
  "backend_status": { "transport": "http", "control_timeouts": 0, "app_server_resets": 0 }
}
```

Monitor representative load rather than a single snapshot. Briefly reaching the limit with `queued: 0` is acceptable. Persistent nonzero `queued` means the limit is too low or the backend is stalled.

## Security model

- The default listener is loopback-only and rejects missing or incorrect bearer tokens.
- The installer never puts the key in this repository or prints it.
- Working directories extracted from prompts must resolve under configured roots.
- Internal runner errors are not returned verbatim to HTTP clients.
- The app-server sandbox is controlled by `CODEX_BRIDGE_SANDBOX_MODE`; the default is full local access. When ZCode host tools are present, browser, image, and multi-agent actions still route through ZCode's visible tool layer.

Do not commit `~/.zcode/v2/provider_config.json`, the generated key, logs, or session files.

## Development

```bash
npm test
npm run test:coverage
bash -n scripts/install-macos.sh
```

The bridge uses one long-lived app-server process and one ephemeral thread per request. Thread IDs isolate session state. A single control timeout is failed locally and followed by an independent control-plane probe; the shared process is reset only if that probe also fails and unrelated active turns have settled. Process exit, broken stdio, and initialization failure remain global failures.

Before declaring a reconnect incident resolved, run `npm test` and then `CODEX_BRIDGE_API_KEY_FILE=/path/to/api-key npm run test:runtime`. The runtime gate requires three complete streaming responses over the HTTP-only provider with no new timeout, probe-failure, reset, or collateral-turn counters.

## License

MIT
