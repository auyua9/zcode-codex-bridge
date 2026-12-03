---
name: zcode-codex-bridge
description: Install, update, verify, or diagnose the local OpenAI-compatible bridge that exposes Codex models inside ZCode. Use for ZCode provider setup, missing progress or tool cards, concurrency tuning, session isolation, and bridge service failures; do not use for ordinary Codex configuration outside ZCode.
---

# ZCode Codex Bridge

Make ZCode behave like a native Codex client while keeping ZCode sessions isolated and preserving ZCode-owned tools.

## Non-negotiable safeguards

- Never print, commit, or copy the local bridge API key into a report. Read it only into a process variable when a health request requires authentication.
- Treat `~/.zcode/v2/provider_config.json`, logs, session files, and LaunchAgent files as sensitive until they have been explicitly redacted.
- Before publishing, scan the entire staged tree for API keys, tokens, absolute home paths, session IDs, logs, provider configuration, and private repository URLs.
- Do not report installation or recovery as complete without a real health response and a real chat-completions probe.
- Preserve unrelated ZCode providers when changing provider configuration. Make a backup and update only `local-codex-bridge` plus its model rules.

## Workflow

1. Locate the bridge checkout, installed bridge, LaunchAgent, and ZCode provider configuration. Prefer the portable checkout at `~/.zcode/open-source/zcode-codex-bridge` when it exists.
2. Run the repository tests before installation or updates.
3. For installation, use the repository installer. It generates a local key, installs the LaunchAgent, and idempotently adds the ZCode provider without exposing the key.
4. Verify `/healthz`, `/v1/models`, one streaming completion, one visible `TodoWrite` tool call when ZCode supplies that tool, and the process count. A healthy steady state has one bridge process and one Codex app-server process.
5. When diagnosing missing progress, distinguish model latency from bridge/UI problems. ZCode uses streaming; confirm the first SSE event and tool-call chunks instead of relying on a non-streaming request.
6. When tuning concurrency, sample `active`, `queued`, and `limit` for at least three minutes under representative load. Raise the limit only when `queued > 0` persists. Repeated full utilization without a queue means capacity is tight but not yet insufficient.
7. Keep the app-server transport on `http`. The bridge must define a per-thread provider with `supports_websockets=false`; changing a feature flag alone does not disable the Responses WebSocket transport.
8. Verify `backend_status.sandbox_mode` matches the requested trust level. `danger-full-access` is appropriate only for a trusted local bridge; use `workspace-write` or `read-only` elsewhere.
9. A single `thread/start` or `turn/start` timeout starts as a local failure and is followed by an independent control-plane probe. A failed `turn/interrupt` must enter controlled recovery because the backend turn may still be running. Restart the shared app-server only after unrelated active turns settle or the bounded drain expires. `initialize`, process exit, and broken stdio remain global failures.
10. Treat `/healthz status=ok` as a process-liveness signal, not proof of upstream readiness. Also inspect `backend_status.transport`, `last_success_at`, `control_timeouts`, `control_probe_failures`, `app_server_resets`, and `collateral_turns`.
11. For repeated “reconnecting,” separate three cases: bridge port unavailable; SSE headers arrive but no content; or direct Codex emits WebSocket reconnect/reset diagnostics. Confirm the active proxy owner and socket path before attributing the failure to a recently restarted proxy service.

For exact commands, configuration fields, acceptance checks, and recovery steps, read [references/operations.md](references/operations.md).

## Completion evidence

Report the installed limit, observed active/queued samples, test totals, runtime-gate result, transport, timeout/reset counter deltas, live response status, bridge/app-server process counts, and any remaining availability risk. Do not collapse “file changed,” “service loaded,” and “end-to-end request succeeded” into one claim.
