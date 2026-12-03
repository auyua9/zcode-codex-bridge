#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const baseUrl = process.env.CODEX_BRIDGE_BASE_URL || 'http://127.0.0.1:18744';
const keyFile = process.env.CODEX_BRIDGE_API_KEY_FILE;
const attempts = Number(process.env.CODEX_BRIDGE_RUNTIME_ATTEMPTS) || 3;
const requestedConcurrency = Number(process.env.CODEX_BRIDGE_RUNTIME_CONCURRENCY) || 8;
const requestTimeoutMs = Number(process.env.CODEX_BRIDGE_RUNTIME_TIMEOUT_MS) || 120_000;
const expectedSandboxMode = process.env.CODEX_BRIDGE_EXPECT_SANDBOX_MODE || 'danger-full-access';
const models = ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];

if (!keyFile) throw new Error('CODEX_BRIDGE_API_KEY_FILE is required');
const apiKey = readFileSync(keyFile, 'utf8').trim();
const headers = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };

async function health() {
  const response = await fetch(`${baseUrl}/healthz`, {
    headers,
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!response.ok) throw new Error(`health check failed with HTTP ${response.status}`);
  return response.json();
}

function assertHealthy(snapshot, phase) {
  if (snapshot.status !== 'ok') throw new Error(`${phase}: bridge status is not ok`);
  if (snapshot.concurrency?.queued !== 0) throw new Error(`${phase}: queued requests remain`);
  if (snapshot.backend_status?.transport !== 'http') {
    throw new Error(`${phase}: app-server transport is not HTTP-only`);
  }
  if (snapshot.backend_status?.sandbox_mode !== expectedSandboxMode) {
    throw new Error(`${phase}: sandbox mode is not ${expectedSandboxMode}`);
  }
  if (snapshot.backend_status?.recovery_pending) throw new Error(`${phase}: recovery is pending`);
}

function parseSse(body) {
  let text = '';
  let done = false;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const data = line.slice(6);
    if (data === '[DONE]') {
      done = true;
      continue;
    }
    const chunk = JSON.parse(data);
    text += chunk.choices?.[0]?.delta?.content ?? '';
  }
  return { text, done };
}

async function completion(model, marker) {
  const startedAt = Date.now();
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(requestTimeoutMs),
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'user', content: `Reply exactly ${marker}` }],
    }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`${marker}: HTTP ${response.status}`);
  const parsed = parseSse(body);
  if (!parsed.done || !parsed.text.includes(marker)) {
    throw new Error(`${marker}: streaming response was incomplete`);
  }
  return { model, duration_ms: Date.now() - startedAt };
}

const initial = await health();
assertHealthy(initial, 'initial');
if (!initial.backend_status?.ready || !Number.isInteger(initial.backend_status?.app_server_pid)) {
  await completion(models[0], 'WARMUP_OK');
}
const before = await health();
assertHealthy(before, 'before');
const baseline = before.backend_status ?? {};
if (!baseline.ready
  || !Number.isInteger(before.bridge_pid)
  || !Number.isInteger(baseline.app_server_pid)) {
  throw new Error('bridge or app-server process identity is missing before the runtime gate');
}
const results = [];

const fanout = Math.min(requestedConcurrency, before.concurrency?.limit ?? 1);
if (fanout < 1) throw new Error('configured concurrency is invalid');
let fanoutSettled = false;
const concurrentPromise = Promise.all(Array.from({ length: fanout }, (_, index) => completion(
  models[index % models.length],
  `CONCURRENT_OK_${index}`,
))).finally(() => { fanoutSettled = true; });
let peakActive = 0;
let peakQueued = 0;
while (!fanoutSettled) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const sample = await health();
  peakActive = Math.max(peakActive, sample.concurrency?.active ?? 0);
  peakQueued = Math.max(peakQueued, sample.concurrency?.queued ?? 0);
}
const concurrent = await concurrentPromise;
if (fanout > 1 && peakActive < fanout) {
  throw new Error(`fan-out did not reach ${fanout} active requests (peak ${peakActive})`);
}
if (peakQueued !== 0) throw new Error(`runtime fan-out queued ${peakQueued} requests`);

for (let index = 0; index < attempts; index += 1) {
  const marker = `RUNTIME_OK_${index}`;
  results.push({ attempt: index + 1, ...await completion(models[index % models.length], marker) });
}

const after = await health();
assertHealthy(after, 'after');
const current = after.backend_status ?? {};
for (const field of [
  'app_server_resets',
  'collateral_turns',
  'control_probe_failures',
  'control_timeouts',
  'upstream_reconnects',
]) {
  if ((current[field] ?? 0) !== (baseline[field] ?? 0)) {
    throw new Error(`${field} changed during the runtime gate`);
  }
}
if (!Number.isInteger(after.bridge_pid) || !Number.isInteger(current.app_server_pid)) {
  throw new Error('bridge or app-server process identity is missing');
}
if (after.bridge_pid !== before.bridge_pid || current.app_server_pid !== baseline.app_server_pid) {
  throw new Error('bridge or app-server restarted during the runtime gate');
}
if (!current.ready || current.active_runs !== 0 || current.active_turns !== 0) {
  throw new Error('app-server did not return to an idle ready state');
}

console.log(JSON.stringify({
  status: 'PASS',
  attempts: results,
  concurrent,
  peak_active: peakActive,
  peak_queued: peakQueued,
  concurrency: after.concurrency,
  backend_status: current,
}));
