# Operations reference

## Locations

- Portable checkout: `${HOME}/.zcode/open-source/zcode-codex-bridge`
- Installed bridge: `${HOME}/.local/share/zcode-codex-bridge`
- Local secret and logs: `${HOME}/.config/zcode-codex-bridge`
- LaunchAgent: `${HOME}/Library/LaunchAgents/io.github.zcode-codex-bridge.plist`
- ZCode providers: `${HOME}/.zcode/v2/provider_config.json`

The current machine may still use an older label or installation directory. Inspect the loaded LaunchAgent before assuming these defaults.

## Install or update

```bash
cd "${HOME}/.zcode/open-source/zcode-codex-bridge"
npm test
./scripts/install-macos.sh
```

The installer keeps the API key in a mode-600 file and edits the ZCode provider document atomically after creating a timestamped backup. Pass `--no-zcode-config` when only the service should be installed.
It validates the target port and existing key before stopping an older service, and rolls the service files back if the replacement cannot load or pass health checks.

## Authenticated health check

Do not echo the key:

```bash
key_file="${HOME}/.config/zcode-codex-bridge/api-key"
bridge_key=$(<"${key_file}")
curl -fsS -H "Authorization: Bearer ${bridge_key}" \
  http://127.0.0.1:18744/healthz
```

Expected fields include `status: ok`, the exposed models, `reasoning_effort: high`, `concurrency.active/queued/limit`, `backend_status.transport=http`, and the intended `backend_status.sandbox_mode`. A green status with stale `last_success_at` or rising timeout/reset counters is not healthy.

## Reconnect diagnosis

Check the layers in order:

1. Confirm the bridge port is listening and authenticated `/healthz` responds.
2. Send one streaming completion. If the SSE role/header arrives but content stalls, the HTTP bridge is alive and the backend is stalled.
3. Run a direct Codex control probe with the default provider and record any `Reconnecting`, `Connection reset by peer`, or HTTP fallback diagnostics.
4. Run the same probe with a custom provider using `wire_api=responses`, `requires_openai_auth=true`, and `supports_websockets=false`. If only this probe succeeds cleanly, the WebSocket proxy path is the trigger.
5. Identify the process actually listening on the configured system proxy port and inspect active sockets. A service restart at the same timestamp is correlation, not proof that current traffic traverses that service.

Never fix this by only increasing the control timeout. That hides the trigger while preserving the shared-process blast radius.

## Concurrency sampling

Sample at five-second intervals for 36 observations. Record errors as errors rather than zero load. Interpret the result as follows:

- `queued` always zero: current limit is adequate, even if `active == limit` briefly.
- Persistent nonzero `queued`: the limit is insufficient or the backend is stalled.
- `active` never falls and simple streaming requests emit nothing: investigate app-server health and event routing before raising the limit.

Prefer one step at a time, such as 4 to 8. Above 8, consider process sharding so a single app-server reset cannot fail every in-flight request.

## Recovery

On macOS, environment changes in a plist do not affect an already loaded service. Use a controlled bootout/bootstrap cycle. If `bootstrap` returns error 5 immediately after bootout, wait a few seconds and retry; verify the loaded environment afterward.

After recovery, require all of the following:

1. `/healthz` returns HTTP 200 with the intended limit.
2. Exactly one bridge process and one `codex app-server --stdio` child exist.
3. A streaming completion produces SSE data.
4. ZCode can display commentary and host tool calls.
5. The error log contains no unknown or invalid app-server configuration warnings.
6. `backend_status` shows `transport=http`, `recovery_pending=false`, and no increase in control timeout, probe-failure, reset, or collateral-turn counters.

Run the repeatable runtime gate with the installed key path:

```bash
CODEX_BRIDGE_API_KEY_FILE="${HOME}/.config/zcode-codex-bridge/api-key" \
  npm run test:runtime
```

The gate performs an eight-request fan-out when the installed limit is eight, then three streaming completions across the exposed model variants. It rejects incomplete output, missing or changed process identities, queued work, non-idle recovery, or reconnect/timeout/reset counter increases.

## Publication gate

Before any public push, inspect the staged snapshot, not merely the working tree. Reject publication if it contains:

- `/Users/<name>` or another absolute personal home path;
- `gho_`, `sk-`, bearer tokens, private keys, or non-placeholder API keys;
- `.zcode/v2`, logs, sessions, API-key files, or raw provider configuration;
- private project names, wallet addresses, trace IDs, or unrelated operational data.

Run the tests and a secret scanner after staging, then review `git diff --cached --stat` and the staged file list.
