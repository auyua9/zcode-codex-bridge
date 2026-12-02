# Eval: reconnect containment

## Incident baseline

On 2026-12-02, the system proxy accepted ordinary HTTPS but reset Codex Responses WebSocket connections. Codex emitted `Reconnecting... 2/5` through `5/5` before falling back to HTTP. The bridge used one shared app-server and reset it after any 30-second control timeout, so one stalled request rejected every in-flight ZCode session.

## Capability evals

1. **HTTP-only transport**
   - Every app-server `thread/start` selects a provider with `supports_websockets=false`.
   - A real probe completes without `responses_websocket`, `Reconnecting`, or `Connection reset by peer` diagnostics.
2. **Failure containment**
   - One timed-out control request must not reject unrelated active turns.
   - Recovery may restart the app-server only after other active turns have settled, or within an explicitly bounded isolation pool.
3. **Observable recovery**
   - Health output exposes the configured transport and app-server recovery/reset counters.
   - Logs classify control timeout and upstream transport failures without including prompts, tokens, or credentials.
4. **Runtime gate**
   - The deterministic runtime harness fails on reconnect-counter growth, missing response content, missing bridge/app-server process identities, non-idle recovery, or a persistent queue. It includes an eight-request fan-out when the configured limit is at least eight.

## Regression evals

- Existing OpenAI JSON/SSE compatibility tests remain green.
- ZCode dynamic tools, `TodoWrite`, reasoning summaries, and token usage remain green.
- Session isolation tests remain green.
- Bad credentials and malformed requests remain rejected.

## Release thresholds

- Unit and protocol tests: `pass^3 = 1.00` for the reconnect and containment cases.
- Real HTTP-only probe: three consecutive completions with no reconnect diagnostics.
- Runtime gate: `PASS` with bridge/app-server process identities, `queued=0`, an idle ready backend, no reconnect/reset/timeout counter growth, and successful configured fan-out.
- Security scan: no API keys, tokens, provider credentials, private endpoints, local provider documents, logs, sessions, or personal absolute paths in the staged snapshot.

## Human review

Changing process-pool size, control timeout, proxy routing, or public provider configuration requires review because it changes availability or security boundaries. A green health endpoint alone is not sufficient evidence.
