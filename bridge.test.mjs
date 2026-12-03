import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  MODEL_IDS,
  MODEL_SPECS,
  buildCodexArgs,
  buildPrompt,
  createBridgeServer,
  createAppServerRunner,
  createCodexRunner,
  extractWorkingDirectory,
} from './bridge.mjs';

const TEST_CWD = realpathSync(process.cwd());

test('exposes three verified Codex variants with fixed high effort', () => {
  assert.deepEqual(MODEL_IDS, [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
  ]);
  assert.equal(MODEL_SPECS['gpt-5.6-sol'].contextWindow, 240000);
  assert.equal(MODEL_SPECS['gpt-5.6-terra'].contextWindow, 240000);
  assert.equal(MODEL_SPECS['gpt-5.6-luna'].contextWindow, 240000);
  const args = buildCodexArgs({ cwd: '/tmp', codexModel: 'gpt-5.6-sol' });

  assert.ok(args.includes('--ephemeral'));
  assert.ok(args.includes('--skip-git-repo-check'));
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('danger-full-access'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.ok(!args.some((arg) => arg.includes('xhigh')));
  assert.deepEqual(args.slice(-2), ['-m', 'gpt-5.6-sol']);
  assert.ok(buildCodexArgs({ cwd: '/tmp', sandboxMode: 'read-only' }).includes('read-only'));
});

test('keeps the newest transcript while enforcing the prompt budget', () => {
  const prompt = buildPrompt([
    { role: 'system', content: 'system rules' },
    { role: 'user', content: `old-${'x'.repeat(300)}` },
    { role: 'assistant', content: 'middle' },
    { role: 'user', content: 'newest-task' },
  ], 220);

  assert.match(prompt, /system rules/);
  assert.match(prompt, /newest-task/);
  assert.ok(prompt.length <= 220);
  assert.doesNotMatch(prompt, /old-x{100}/);
});

test('never lets a huge system message evict the latest user request', () => {
  const prompt = buildPrompt([
    { role: 'system', content: `system-${'s'.repeat(2_000)}` },
    { role: 'user', content: 'latest-critical-request' },
  ], 220);

  assert.match(prompt, /latest-critical-request/);
  assert.ok(prompt.length <= 220);
});

test('keeps system rules plus the head and tail of a huge latest request', () => {
  const prompt = buildPrompt([
    { role: 'system', content: 'MUST_KEEP_SYSTEM_RULE' },
    { role: 'user', content: `DO_THIS_TASK-${'中'.repeat(2_000)}-LATEST_TAIL` },
  ], 700);

  assert.match(prompt, /MUST_KEEP_SYSTEM_RULE/);
  assert.match(prompt, /DO_THIS_TASK/);
  assert.match(prompt, /LATEST_TAIL/);
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 700);
});

test('preserves prior assistant tool calls and tool results in the Codex prompt', () => {
  const prompt = buildPrompt([
    { role: 'user', content: 'start workflow' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call-workflow-1',
        type: 'function',
        function: { name: 'CreateWorkflow', arguments: '{"script":"workflow"}' },
      }],
    },
    {
      role: 'tool',
      name: 'CreateWorkflow',
      tool_call_id: 'call-workflow-1',
      content: '{"run_id":"run-123"}',
    },
  ], 2_000);

  assert.match(prompt, /CreateWorkflow/);
  assert.match(prompt, /call-workflow-1/);
  assert.match(prompt, /run-123/);
  assert.ok(prompt.indexOf('start workflow') < prompt.indexOf('CreateWorkflow'));
  assert.ok(prompt.indexOf('CreateWorkflow') < prompt.indexOf('run-123'));
});

test('extracts an existing cwd from ZCode environment text', () => {
  const cwd = extractWorkingDirectory([
    { role: 'user', content: '<environment_context><cwd>/tmp</cwd></environment_context>' },
  ], TEST_CWD, ['/tmp']);

  assert.equal(cwd, realpathSync('/tmp'));
});

test('prefers an explicit environment cwd over later shell log text', () => {
  const cwd = extractWorkingDirectory([
    { role: 'user', content: '<environment_context><cwd>/tmp</cwd></environment_context>' },
    { role: 'tool', content: JSON.stringify({ cwd: TEST_CWD }) },
  ], TEST_CWD, ['/tmp', TEST_CWD]);

  assert.equal(cwd, realpathSync('/tmp'));
});

test('rejects a spoofed cwd outside the configured workspace roots', () => {
  const cwd = extractWorkingDirectory([
    { role: 'user', content: '<cwd>/tmp</cwd>' },
  ], TEST_CWD, [TEST_CWD]);

  assert.equal(cwd, TEST_CWD);
});

test('runs Codex through an isolated child process and surfaces failures', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-bridge-test-'));
  const executable = join(directory, 'fake-codex');
  writeFileSync(executable, `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  if (input.includes('fail-now')) {
    console.error('expected fake failure');
    process.exit(3);
  }
  if (input.includes('empty-now')) {
    console.log(JSON.stringify({ type: 'turn.completed' }));
    return;
  }
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'fake:' + input.trim() },
  }));
});
`);
  chmodSync(executable, 0o755);
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const runner = createCodexRunner({ executable, codexModel: 'fake-model', timeoutMs: 2_000 });
  const result = await runner({ prompt: 'hello', cwd: realpathSync('/tmp') });
  assert.equal(result.text, 'fake:hello');
  await assert.rejects(
    runner({ prompt: 'fail-now', cwd: realpathSync('/tmp') }),
    /status 3: expected fake failure/,
  );
  await assert.rejects(
    runner({ prompt: 'empty-now', cwd: realpathSync('/tmp') }),
    /returned no agent message/,
  );
});

test('does not spawn a Codex process for an already-cancelled request', async () => {
  const controller = new AbortController();
  controller.abort();
  const runner = createCodexRunner({ executable: '/path/that/does/not/exist' });

  await assert.rejects(
    runner({ prompt: 'cancelled', cwd: realpathSync('/tmp'), signal: controller.signal }),
    /cancelled/,
  );
});

test('captures stdin EPIPE when the child exits before reading a large prompt', async () => {
  const runner = createCodexRunner({ executable: '/usr/bin/false' });
  await assert.rejects(
    runner({ prompt: 'x'.repeat(2_000_000), cwd: realpathSync('/tmp') }),
    /Codex exited|stdin|EPIPE/,
  );
});

test('reuses one app-server process and forwards live agent deltas', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-test-'));
  const executable = join(directory, 'fake-app-server');
  writeFileSync(executable, `#!/usr/bin/env node
const readline = require('node:readline');
let threadNumber = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake' } });
    return;
  }
  if (message.method === 'thread/start') {
    const provider = message.params.config?.['model_providers.zcode_http'];
    if (message.params.modelProvider !== 'zcode_http'
      || provider?.wire_api !== 'responses'
      || provider?.requires_openai_auth !== true
      || provider?.supports_websockets !== false) {
      send({ id: message.id, error: { message: 'HTTP-only provider was not forced' } });
      return;
    }
    threadNumber += 1;
    send({ id: message.id, result: { thread: { id: 'thread-' + threadNumber } } });
    return;
  }
  if (message.method === 'turn/start') {
    const threadId = message.params.threadId;
    const turnId = 'turn-' + threadNumber;
    const text = process.pid + ':' + message.params.input[0].text;
    send({ id: message.id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'item-1', delta: text } });
      send({ method: 'turn/completed', params: {
        threadId,
        turn: { id: turnId, status: 'completed', error: null, items: [
          { id: 'item-1', type: 'agentMessage', text },
        ] },
      } });
    }, 5);
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({ executable, appServerArgs: [] });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const deltas = [];
  const first = await runner({
    prompt: 'first',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
    onDelta: (delta) => deltas.push(delta),
  });
  const second = await runner({
    prompt: 'second',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-terra',
  });

  assert.equal(deltas.join(''), first.text);
  assert.equal(first.text.split(':')[0], second.text.split(':')[0]);
  assert.match(first.text, /:first$/);
  assert.match(second.text, /:second$/);
});

test('isolates one stuck turn/start while seven sibling turns finish on the same app-server', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-timeout-test-'));
  const executable = join(directory, 'fake-stuck-app-server');
  const startsFile = join(directory, 'starts.txt');
  writeFileSync(startsFile, '0');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const startsFile = ${JSON.stringify(startsFile)};
fs.writeFileSync(startsFile, String(Number(fs.readFileSync(startsFile, 'utf8')) + 1));
let threadNumber = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/list') return send({ id: message.id, result: { data: [] } });
  if (message.method === 'thread/start') {
    threadNumber += 1;
    return send({ id: message.id, result: { thread: { id: 'thread-' + threadNumber } } });
  }
  if (message.method === 'turn/start') {
    const prompt = message.params.input[0].text;
    if (prompt === 'hang') return;
    const turnId = 'turn-' + message.id;
    send({ id: message.id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
    setTimeout(() => send({ method: 'turn/completed', params: {
      threadId: message.params.threadId,
      turn: { id: turnId, status: 'completed', error: null, items: [
        { id: 'item-' + message.id, type: 'agentMessage', text: process.pid + ':' + prompt },
      ] },
    } }), 25);
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    timeoutMs: 5_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const hung = assert.rejects(
    runner({ prompt: 'hang', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  const siblings = Array.from({ length: 7 }, (_, index) => runner({
    prompt: `sentinel-${index}`,
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
  }));
  await hung;
  const siblingResults = await Promise.all(siblings);
  assert.equal(new Set(siblingResults.map((result) => result.text.split(':')[0])).size, 1);
  assert.deepEqual(
    siblingResults.map((result) => result.text.split(':')[1]).sort(),
    Array.from({ length: 7 }, (_, index) => `sentinel-${index}`).sort(),
  );
  const recovered = await runner({
    prompt: 'recover',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
  });
  assert.match(recovered.text, /:recover$/);
  assert.equal(readFileSync(startsFile, 'utf8'), '1');
  assert.deepEqual(runner.getStatus(), {
    ready: true,
    app_server_pid: runner.getStatus().app_server_pid,
    transport: 'http',
    sandbox_mode: 'danger-full-access',
    active_runs: 0,
    active_turns: 0,
    pending_control_requests: 0,
    recovery_pending: false,
    app_server_resets: 0,
    collateral_turns: 0,
    control_probe_failures: 0,
    control_timeouts: 1,
    last_control_success_at: runner.getStatus().last_control_success_at,
    last_reset_at: null,
    last_reset_reason: null,
    last_success_at: runner.getStatus().last_success_at,
    upstream_reconnects: 0,
  });
});

test('defers a failed control-plane recovery until seven sibling turns finish', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-probe-failure-test-'));
  const executable = join(directory, 'fake-probe-failure-app-server');
  const startsFile = join(directory, 'starts.txt');
  writeFileSync(startsFile, '0');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const startsFile = ${JSON.stringify(startsFile)};
const starts = Number(fs.readFileSync(startsFile, 'utf8')) + 1;
fs.writeFileSync(startsFile, String(starts));
let threadNumber = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/list' && starts === 1) return;
  if (message.method === 'thread/list') return send({ id: message.id, result: { data: [] } });
  if (message.method === 'thread/start') {
    threadNumber += 1;
    return send({ id: message.id, result: { thread: { id: 'thread-' + starts + '-' + threadNumber } } });
  }
  if (message.method === 'turn/start') {
    const prompt = message.params.input[0].text;
    if (starts === 1 && prompt === 'hang') return;
    const turnId = 'turn-' + message.id;
    send({ id: message.id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
    setTimeout(() => send({ method: 'turn/completed', params: {
      threadId: message.params.threadId,
      turn: { id: turnId, status: 'completed', error: null, items: [
        { id: 'item-' + message.id, type: 'agentMessage', text: process.pid + ':' + prompt },
      ] },
    } }), starts === 1 ? 2_500 : 10);
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    resetKillTimeoutMs: 40,
    timeoutMs: 5_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const hung = assert.rejects(
    runner({ prompt: 'hang', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  const siblings = Array.from({ length: 7 }, (_, index) => runner({
    prompt: `sentinel-${index}`,
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
  }));
  await hung;
  for (let attempt = 0; attempt < 200 && !runner.getStatus().recovery_pending; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(runner.getStatus().recovery_pending, true);
  await assert.rejects(
    runner({ prompt: 'new-after-failed-probe', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /recovering/,
  );
  const siblingResults = await Promise.all(siblings);
  assert.deepEqual(
    siblingResults.map((result) => result.text.split(':')[1]).sort(),
    Array.from({ length: 7 }, (_, index) => `sentinel-${index}`).sort(),
  );
  const recovered = await runner({
    prompt: 'recover',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
  });
  assert.match(recovered.text, /:recover$/);
  assert.equal(readFileSync(startsFile, 'utf8'), '2');
  const status = runner.getStatus();
  assert.equal(status.app_server_resets, 1);
  assert.equal(status.collateral_turns, 0);
  assert.equal(status.control_probe_failures, 1);
  assert.equal(status.control_timeouts, 2);
  assert.equal(status.recovery_pending, false);
  assert.equal(status.ready, true);
});

test('interrupts a turn whose turn/start acknowledgement arrives after timeout', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-late-ack-test-'));
  const executable = join(directory, 'fake-late-ack-app-server');
  const stateFile = join(directory, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ interrupted: 0 }));
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/list') return send({ id: message.id, result: { data: [] } });
  if (message.method === 'thread/start') {
    return send({ id: message.id, result: { thread: { id: 'thread-late' } } });
  }
  if (message.method === 'turn/start') {
    return setTimeout(() => send({ id: message.id, result: {
      turn: { id: 'turn-late', items: [], status: 'inProgress' },
    } }), 1_200);
  }
  if (message.method === 'turn/interrupt') {
    fs.writeFileSync(stateFile, JSON.stringify({ interrupted: 1 }));
    return send({ id: message.id, result: {} });
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    timeoutMs: 5_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  await assert.rejects(
    runner({ prompt: 'late', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (JSON.parse(readFileSync(stateFile, 'utf8')).interrupted === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { interrupted: 1 });
  assert.equal(runner.getStatus().app_server_resets, 0);
});

test('resets the app-server when a late turn cannot be interrupted', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-late-interrupt-failure-test-'));
  const executable = join(directory, 'fake-late-interrupt-failure-app-server');
  const stateFile = join(directory, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ backendAction: 0, interrupts: 0, starts: 0 }));
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const update = (key) => {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state[key] += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  return state;
};
const starts = update('starts').starts;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/list') return send({ id: message.id, result: { data: [] } });
  if (message.method === 'thread/start') {
    return send({ id: message.id, result: { thread: { id: 'thread-' + starts } } });
  }
  if (message.method === 'turn/start' && starts === 1) {
    return setTimeout(() => {
      send({ id: message.id, result: { turn: { id: 'turn-late', status: 'inProgress' } } });
      setTimeout(() => update('backendAction'), 1_400);
    }, 1_200);
  }
  if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'turn-recovered', status: 'inProgress' } } });
    return setTimeout(() => send({ method: 'turn/completed', params: {
      threadId: message.params.threadId,
      turn: { id: 'turn-recovered', status: 'completed', items: [
        { id: 'item-recovered', type: 'agentMessage', text: 'recovered' },
      ] },
    } }), 10);
  }
  if (message.method === 'turn/interrupt' && starts === 1) {
    update('interrupts');
    return;
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    recoveryDrainTimeoutMs: 3_000,
    resetKillTimeoutMs: 40,
    timeoutMs: 5_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  await assert.rejects(
    runner({ prompt: 'late', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  for (let attempt = 0; attempt < 200 && runner.getStatus().app_server_resets === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const recovered = await runner({ prompt: 'recover', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' });
  assert.equal(recovered.text, 'recovered');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
    backendAction: 0,
    interrupts: 1,
    starts: 2,
  });
  assert.equal(runner.getStatus().app_server_resets, 1);
});

test('resets the app-server when a turn/start acknowledgement misses the tombstone window', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-tombstone-expiry-test-'));
  const executable = join(directory, 'fake-tombstone-expiry-app-server');
  const stateFile = join(directory, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ backendAction: 0, starts: 0 }));
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const update = (key) => {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state[key] += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  return state;
};
const starts = update('starts').starts;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/list') return send({ id: message.id, result: { data: [] } });
  if (message.method === 'thread/start') {
    return send({ id: message.id, result: { thread: { id: 'thread-' + starts } } });
  }
  if (message.method === 'turn/start' && starts === 1) {
    return setTimeout(() => {
      send({ id: message.id, result: { turn: { id: 'turn-too-late', status: 'inProgress' } } });
      setTimeout(() => update('backendAction'), 200);
    }, 2_200);
  }
  if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'turn-recovered', status: 'inProgress' } } });
    return setTimeout(() => send({ method: 'turn/completed', params: {
      threadId: message.params.threadId,
      turn: { id: 'turn-recovered', status: 'completed', items: [
        { id: 'item-recovered', type: 'agentMessage', text: 'recovered' },
      ] },
    } }), 10);
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    recoveryDrainTimeoutMs: 400,
    resetKillTimeoutMs: 40,
    timeoutMs: 5_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  await assert.rejects(
    runner({ prompt: 'too-late', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  for (let attempt = 0; attempt < 150 && runner.getStatus().app_server_resets === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const recovered = await runner({ prompt: 'recover', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' });
  assert.equal(recovered.text, 'recovered');
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { backendAction: 0, starts: 2 });
  assert.equal(runner.getStatus().app_server_resets, 1);
});

test('rejects transport and sandbox typos instead of silently weakening policy', () => {
  assert.throws(() => createAppServerRunner({ transport: 'htpp' }), /must be http/);
  assert.throws(() => createAppServerRunner({ sandboxMode: 'full' }), /SANDBOX_MODE/);
  assert.equal(createAppServerRunner({ sandboxMode: 'read-only' }).getStatus().sandbox_mode, 'read-only');
});

test('does not let a stale app-server close clobber the replacement process', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-stale-close-test-'));
  const executable = join(directory, 'fake-stale-close-app-server');
  const stateFile = join(directory, 'starts.txt');
  writeFileSync(stateFile, '0');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const starts = Number(fs.readFileSync(stateFile, 'utf8')) + 1;
fs.writeFileSync(stateFile, String(starts));
const shouldHang = starts === 1;
if (shouldHang) process.on('SIGTERM', () => {});
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') {
    if (!shouldHang) send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'thread/start') {
    return send({ id: message.id, result: { thread: { id: 'thread-' + message.id } } });
  }
  if (message.method === 'turn/start') {
    const threadId = message.params.threadId;
    const turnId = 'turn-' + message.id;
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    setTimeout(() => send({ method: 'turn/completed', params: {
      threadId,
      turn: { id: turnId, status: 'completed', error: null, items: [
        { id: 'message-' + message.id, type: 'agentMessage', text: message.params.input[0].text },
      ] },
    } }), 5);
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    initializeTimeoutMs: 1_000,
    resetKillTimeoutMs: 40,
    timeoutMs: 2_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  await assert.rejects(
    runner({ prompt: 'hang', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  const [alpha, beta] = await Promise.all([
    runner({ prompt: 'alpha', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    runner({ prompt: 'beta', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
  ]);
  assert.deepEqual([alpha.text, beta.text].sort(), ['alpha', 'beta']);
  assert.equal(readFileSync(stateFile, 'utf8'), '2');
});

test('interrupts a turn when cancellation arrives before turn/start responds', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-cancel-test-'));
  const executable = join(directory, 'fake-delayed-app-server');
  const stateFile = join(directory, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ completed: 0, interrupted: 0, started: 0 }));
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const update = (key) => {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state[key] += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
};
let completionTimer;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/start') {
    return send({ id: message.id, result: { thread: { id: 'thread-cancel' } } });
  }
  if (message.method === 'turn/start') {
    update('started');
    setTimeout(() => {
      send({ id: message.id, result: { turn: { id: 'turn-cancel', items: [], status: 'inProgress' } } });
      completionTimer = setTimeout(() => update('completed'), 80);
    }, 40);
    return;
  }
  if (message.method === 'turn/interrupt') {
    clearTimeout(completionTimer);
    update('interrupted');
    send({ id: message.id, result: {} });
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    timeoutMs: 5_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const controller = new AbortController();
  const running = runner({
    prompt: 'cancel me',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
    signal: controller.signal,
  });
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (JSON.parse(readFileSync(stateFile, 'utf8')).started === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).started, 1);
  controller.abort();
  await assert.rejects(running, /cancelled/);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
    completed: 0,
    interrupted: 1,
    started: 1,
  });
});

test('fails closed when cancellation, turn timeout, or tool-call interrupts are not acknowledged', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-interrupt-fail-closed-test-'));
  const executable = join(directory, 'fake-unacknowledged-interrupt-app-server');
  const stateFile = join(directory, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ interrupts: 0, starts: 0, turns: 0 }));
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const update = (key) => {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state[key] += 1;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  return state;
};
const starts = update('starts').starts;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/list') return send({ id: message.id, result: { data: [] } });
  if (message.method === 'thread/start') {
    return send({ id: message.id, result: { thread: { id: 'thread-' + starts } } });
  }
  if (message.method === 'turn/start') {
    update('turns');
    const threadId = message.params.threadId;
    const turnId = 'turn-' + starts;
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    if (message.params.input[0].text.startsWith('tool')) {
      setTimeout(() => send({ id: 'tool-request-' + starts, method: 'item/tool/call', params: {
        threadId,
        turnId,
        callId: 'call-' + starts,
        tool: message.params.dynamicTools?.[0]?.name || 'Lookup',
        arguments: '{}',
      } }), 20);
    }
    return;
  }
  if (message.method === 'turn/interrupt') {
    update('interrupts');
    return;
  }
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 500,
    initializeTimeoutMs: 5_000,
    recoveryDrainTimeoutMs: 1_000,
    resetKillTimeoutMs: 40,
    timeoutMs: 1_500,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const waitForResets = async (expected) => {
    for (let attempt = 0; attempt < 200 && runner.getStatus().app_server_resets < expected; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(runner.getStatus().app_server_resets, expected);
  };

  const controller = new AbortController();
  const cancelled = assert.rejects(
    runner({ prompt: 'cancel', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol', signal: controller.signal }),
    /cancelled/,
  );
  for (let attempt = 0; attempt < 100 && JSON.parse(readFileSync(stateFile, 'utf8')).turns < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  controller.abort();
  await cancelled;
  await waitForResets(1);

  await assert.rejects(
    runner({ prompt: 'timeout', cwd: realpathSync('/tmp'), codexModel: 'gpt-5.6-sol' }),
    /timed out/,
  );
  await waitForResets(2);

  await assert.rejects(
    runner({
      prompt: 'tool',
      cwd: realpathSync('/tmp'),
      codexModel: 'gpt-5.6-sol',
      tools: [{
        type: 'function',
        function: { name: 'Lookup', description: 'lookup', parameters: { type: 'object', properties: {} } },
      }],
    }),
    /timed out|interrupt/,
  );
  await waitForResets(3);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
    interrupts: 3,
    starts: 3,
    turns: 3,
  });
});

test('turns a Codex dynamic tool request into a host tool call', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-tool-test-'));
  const executable = join(directory, 'fake-tool-app-server');
  const stateFile = join(directory, 'thread-start.json');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') {
    fs.writeFileSync(stateFile, JSON.stringify({ initialize: message.params }));
    return send({ id: message.id, result: {} });
  }
  if (message.method === 'thread/start') {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.threadStart = message.params;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    return send({ id: message.id, result: { thread: { id: 'thread-tool' } } });
  }
  if (message.method === 'turn/start') {
    const terminalStatus = message.params.input[0].text.includes('FAIL_TERMINAL')
      ? 'failed'
      : 'interrupted';
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.turnStart = message.params;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    send({ id: message.id, result: { turn: { id: 'turn-tool', items: [], status: 'inProgress' } } });
    setTimeout(() => {
      send({ method: 'item/reasoning/summaryTextDelta', params: {
        threadId: 'thread-tool', turnId: 'turn-tool', itemId: 'reasoning-1',
        summaryIndex: 0, delta: 'checking the workflow',
      } });
      send({ method: 'item/reasoning/textDelta', params: {
        threadId: 'thread-tool', turnId: 'turn-tool', itemId: 'reasoning-1',
        contentIndex: 0, delta: 'RAW_REASONING_MUST_NOT_BE_MIXED',
      } });
      send({ method: 'item/agentMessage/delta', params: {
        threadId: 'thread-tool', turnId: 'turn-tool', itemId: 'message-1',
        delta: 'I am starting the workflow. ',
      } });
      send({ method: 'thread/tokenUsage/updated', params: {
        threadId: 'thread-tool', turnId: 'turn-tool', tokenUsage: {
          total: { totalTokens: 999, inputTokens: 900, cachedInputTokens: 100,
            cacheWriteInputTokens: 0, outputTokens: 99, reasoningOutputTokens: 30 },
          last: { totalTokens: 123, inputTokens: 100, cachedInputTokens: 20,
            cacheWriteInputTokens: 0, outputTokens: 23, reasoningOutputTokens: 7 },
          modelContextWindow: 240000,
        },
      } });
      send({
        id: 900,
        method: 'item/tool/call',
        params: {
          arguments: { script: 'workflow source' },
          callId: 'call-create-workflow',
          threadId: 'thread-tool',
          tool: 'CreateWorkflow',
          turnId: 'turn-tool',
        },
      });
      setTimeout(() => {
        const secondCall = {
          method: 'item/tool/call',
          params: {
            arguments: { script: 'second workflow source' },
            callId: 'call-create-workflow-2',
            threadId: 'thread-tool',
            tool: 'CreateWorkflow',
            turnId: 'turn-tool',
          },
        };
        send({ id: 901, ...secondCall });
        setTimeout(() => send({ id: 902, ...secondCall }), 2);
        setTimeout(() => {
          const completionState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          completionState.completionSent = true;
          fs.writeFileSync(stateFile, JSON.stringify(completionState));
          send({ method: 'turn/completed', params: {
            threadId: 'thread-tool',
            turn: {
              id: 'turn-tool',
              status: terminalStatus,
              error: terminalStatus === 'failed' ? { message: 'synthetic terminal failure' } : null,
              items: [],
            },
          } });
        }, 5);
      }, 70);
    }, 5);
    return;
  }
  if (message.method === 'turn/interrupt') {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    state.interruptAcknowledged = true;
    state.interruptAt = Date.now();
    fs.writeFileSync(stateFile, JSON.stringify(state));
    send({ id: message.id, result: {} });
  }
});

`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 1_000,
    timeoutMs: 300,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const tools = [{
    type: 'function',
    function: {
      name: 'CreateWorkflow',
      description: 'Create and launch a workflow',
      parameters: { type: 'object', properties: { script: { type: 'string' } } },
    },
  }, {
    type: 'function',
    function: {
      name: 'TodoWrite',
      description: 'Update the visible ZCode session plan',
      parameters: {
        type: 'object',
        properties: { todos: { type: 'array', items: { type: 'object' } } },
      },
    },
  }];

  const reasoning = [];
  const result = await runner({
    prompt: 'create it',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
    tools,
    onReasoning: (delta) => reasoning.push(delta),
  });
  assert.equal(result.text, 'I am starting the workflow. ');
  assert.equal(result.reasoning, 'checking the workflow');
  assert.equal(reasoning.join(''), result.reasoning);
  assert.deepEqual(result.usage, {
    prompt_tokens: 900,
    completion_tokens: 99,
    total_tokens: 999,
    prompt_tokens_details: { cached_tokens: 100 },
    completion_tokens_details: { reasoning_tokens: 30 },
  });
  assert.deepEqual(result.toolCalls, [
    {
      id: 'call-create-workflow',
      type: 'function',
      function: { name: 'CreateWorkflow', arguments: '{"script":"workflow source"}' },
    },
    {
      id: 'call-create-workflow-2',
      type: 'function',
      function: { name: 'CreateWorkflow', arguments: '{"script":"second workflow source"}' },
    },
  ]);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(state.completionSent, true);
  assert.ok(Date.now() - state.interruptAt >= 70);
  assert.ok(Date.now() - state.interruptAt < 250);
  assert.equal(state.interruptAcknowledged, true);
  assert.equal(state.initialize.capabilities.experimentalApi, true);
  assert.equal(state.threadStart.config['tools.update_plan.enabled'], false);
  assert.equal(state.threadStart.config['features.shell_tool'], false);
  assert.equal(state.threadStart.config['features.multi_agent'], false);
  assert.equal(state.threadStart.config['features.view_image'], false);
  assert.equal(state.threadStart.config['features.browser_use'], false);
  assert.equal(state.threadStart.config['features.computer_use'], false);
  assert.equal(state.threadStart.config['features.image_generation'], false);
  assert.equal(state.threadStart.config.web_search, 'disabled');
  assert.equal(state.threadStart.sandbox, 'danger-full-access');
  assert.equal(state.turnStart.summary, 'auto');
  assert.deepEqual(state.threadStart.dynamicTools.map((tool) => tool.name), [
    'CreateWorkflow',
    'TodoWrite',
  ]);
  assert.match(state.turnStart.input[0].text, /TodoWrite/);
  assert.match(state.turnStart.input[0].text, /visible.*plan/i);
  assert.match(state.turnStart.input[0].text, /host tools.*file.*shell/i);

  await assert.rejects(
    runner({
      prompt: 'FAIL_TERMINAL',
      cwd: realpathSync('/tmp'),
      codexModel: 'gpt-5.6-sol',
      tools,
    }),
    /synthetic terminal failure|Codex turn failed/,
  );
});

test('aliases reserved app-server tool names and restores the ZCode host name', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-app-server-reserved-tool-test-'));
  const executable = join(directory, 'fake-reserved-tool-app-server');
  const stateFile = join(directory, 'state.json');
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let dynamicName;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'thread/start') {
    dynamicName = message.params.dynamicTools[0].name;
    fs.writeFileSync(stateFile, JSON.stringify(message.params.dynamicTools[0]));
    return send({ id: message.id, result: { thread: { id: 'thread-reserved' } } });
  }
  if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'turn-reserved', status: 'inProgress' } } });
    return setTimeout(() => send({
      id: 902,
      method: 'item/tool/call',
      params: {
        arguments: { code: '1 + 1' },
        callId: 'call-reserved',
        threadId: 'thread-reserved',
        tool: dynamicName,
        turnId: 'turn-reserved',
      },
    }), 5);
  }
  if (message.method === 'turn/interrupt') send({ id: message.id, result: {} });
});
`);
  chmodSync(executable, 0o755);
  const runner = createAppServerRunner({
    executable,
    appServerArgs: [],
    controlTimeoutMs: 3_000,
    timeoutMs: 3_000,
  });
  t.after(async () => {
    await runner.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const originalName = 'mcp__node_repl__js';
  const result = await runner({
    prompt: 'run code',
    cwd: realpathSync('/tmp'),
    codexModel: 'gpt-5.6-sol',
    tools: [{
      type: 'function',
      function: {
        name: originalName,
        description: 'Run JavaScript',
        parameters: { type: 'object', properties: { code: { type: 'string' } } },
      },
    }],
  });

  const sentTool = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.doesNotMatch(sentTool.name, /^mcp__/);
  assert.match(sentTool.description, /mcp__node_repl__js/);
  assert.equal(result.toolCalls[0].function.name, originalName);
});

test('serves isolated concurrent chat completions and models metadata', async (t) => {
  const calls = [];
  const runner = async ({ prompt, cwd, codexModel }) => {
    calls.push({ prompt, cwd, codexModel });
    await new Promise((resolve) => setTimeout(resolve, prompt.includes('alpha') ? 20 : 5));
    return { text: prompt.includes('alpha') ? 'reply-alpha' : 'reply-beta' };
  };
  const server = createBridgeServer({ apiKey: 'test-key', runner, logger: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const modelsResponse = await fetch(`${base}/v1/models`, {
    headers: { authorization: 'Bearer test-key' },
  });
  assert.equal(modelsResponse.status, 200);
  assert.equal(modelsResponse.headers.get('access-control-allow-origin'), null);
  const models = await modelsResponse.json();
  assert.deepEqual(models.data.map((model) => model.id), MODEL_IDS);
  assert.ok(models.data.every((model) => model.context_window === 240000));

  const send = (content, model) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-key',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content }],
    }),
  }).then((response) => response.json());

  const [alpha, beta] = await Promise.all([
    send('alpha', 'gpt-5.6-sol'),
    send('beta', 'gpt-5.6-terra'),
  ]);
  assert.equal(alpha.choices[0].message.content, 'reply-alpha');
  assert.equal(beta.choices[0].message.content, 'reply-beta');
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt + calls[1].prompt, /alpha/);
  assert.match(calls[0].prompt + calls[1].prompt, /beta/);
  assert.deepEqual(new Set(calls.map((call) => call.codexModel)), new Set([
    'gpt-5.6-sol',
    'gpt-5.6-terra',
  ]));
});

test('drops a disconnected request while it is still queued', async (t) => {
  let releaseFirst;
  let markStarted;
  const firstStarted = new Promise((resolve) => { markStarted = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  const runner = async () => {
    calls += 1;
    if (calls === 1) {
      markStarted();
      await firstGate;
    }
    return { text: 'done' };
  };
  const server = createBridgeServer({
    apiKey: 'test-key',
    maxConcurrency: 1,
    runner,
    logger: () => {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;
  const options = (content, signal) => ({
    method: 'POST',
    headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content }] }),
    signal,
  });

  const first = fetch(url, options('first'));
  await firstStarted;
  const controller = new AbortController();
  const second = fetch(url, options('second', controller.signal)).catch(() => null);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
      headers: { authorization: 'Bearer test-key' },
    }).then((response) => response.json());
    if (health.concurrency.queued === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  controller.abort();
  await second;
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseFirst();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
});

test('does not expose internal runner errors to the HTTP client', async (t) => {
  const server = createBridgeServer({
    apiKey: 'test-key',
    runner: async () => { throw new Error('SECRET_INTERNAL_PATH=/private/example'); },
    logger: () => {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  const body = await response.text();
  assert.equal(response.status, 500);
  assert.doesNotMatch(body, /SECRET_INTERNAL_PATH|private\/example/);
});

test('returns commentary, reasoning, usage, and host tool calls through OpenAI JSON and SSE', async (t) => {
  const receivedTools = [];
  const runner = async ({ tools, onDelta, onReasoning }) => {
    receivedTools.push(tools);
    if (!tools || tools.length === 0) return { text: 'no-tool' };
    onReasoning?.('checking-host-tool');
    onDelta?.('visible-progress');
    return {
      text: 'visible-progress',
      reasoning: 'checking-host-tool',
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 25 },
        completion_tokens_details: { reasoning_tokens: 8 },
      },
      toolCalls: [{
        id: 'call-create-workflow',
        type: 'function',
        function: { name: 'CreateWorkflow', arguments: '{"script":"workflow source"}' },
      }],
    };
  };
  const server = createBridgeServer({ apiKey: 'test-key', runner, logger: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;
  const requestBody = {
    model: 'gpt-5.6-sol',
    messages: [{ role: 'user', content: 'create a workflow' }],
    tools: [{
      type: 'function',
      function: {
        name: 'CreateWorkflow',
        description: 'Create and launch a workflow',
        parameters: { type: 'object', properties: { script: { type: 'string' } } },
      },
    }],
  };
  const headers = { authorization: 'Bearer test-key', 'content-type': 'application/json' };

  const jsonResponse = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody),
  });
  const json = await jsonResponse.json();
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.equal(json.choices[0].message.content, 'visible-progress');
  assert.equal(json.choices[0].message.reasoning_content, 'checking-host-tool');
  assert.equal(json.choices[0].message.tool_calls[0].function.name, 'CreateWorkflow');
  assert.deepEqual(json.usage, {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 25 },
    completion_tokens_details: { reasoning_tokens: 8 },
  });

  const streamResponse = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...requestBody,
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  const stream = await streamResponse.text();
  assert.match(stream, /visible-progress/);
  assert.match(stream, /checking-host-tool/);
  assert.match(stream, /reasoning_content/);
  assert.match(stream, /CreateWorkflow/);
  assert.match(stream, /tool_calls/);
  assert.match(stream, /"finish_reason":"tool_calls"/);
  assert.match(stream, /"choices":\[\],"usage":\{"prompt_tokens":100/);
  const noToolResponse = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...requestBody, tool_choice: 'none' }),
  }).then((response) => response.json());
  assert.equal(noToolResponse.choices[0].finish_reason, 'stop');
  assert.equal(noToolResponse.choices[0].message.content, 'no-tool');

  const specificResponse = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...requestBody,
      tools: [
        ...requestBody.tools,
        {
          type: 'function',
          function: {
            name: 'OtherTool',
            description: 'Must be filtered out',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'CreateWorkflow' } },
    }),
  }).then((response) => response.json());
  assert.equal(specificResponse.choices[0].finish_reason, 'tool_calls');

  assert.equal(receivedTools.length, 4);
  assert.equal(receivedTools[0][0].function.name, 'CreateWorkflow');
  assert.deepEqual(receivedTools[2], []);
  assert.deepEqual(receivedTools[3].map((tool) => tool.function.name), ['CreateWorkflow']);
});

test('enforces required and specific tool choices at the HTTP protocol boundary', async (t) => {
  const runner = async () => ({ text: 'TEXT_INSTEAD_OF_REQUIRED_TOOL' });
  const server = createBridgeServer({ apiKey: 'test-key', runner, logger: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1/chat/completions`;
  const headers = { authorization: 'Bearer test-key', 'content-type': 'application/json' };
  const tool = {
    type: 'function',
    function: {
      name: 'CreateWorkflow',
      description: 'Create and launch a workflow',
      parameters: { type: 'object', properties: { script: { type: 'string' } } },
    },
  };
  const send = (body) => fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'create a workflow' }],
      ...body,
    }),
  });

  const noDeclaredTool = await send({ tool_choice: 'required' });
  assert.equal(noDeclaredTool.status, 400);

  const missingSpecific = await send({
    tools: [tool],
    tool_choice: { type: 'function', function: { name: 'MissingTool' } },
  });
  assert.equal(missingSpecific.status, 400);

  const requiredText = await send({ tools: [tool], tool_choice: 'required' });
  assert.equal(requiredText.status, 502);
  assert.doesNotMatch(await requiredText.text(), /TEXT_INSTEAD_OF_REQUIRED_TOOL/);

  const specificText = await send({
    tools: [tool],
    tool_choice: { type: 'function', function: { name: 'CreateWorkflow' } },
  });
  assert.equal(specificText.status, 502);
  assert.doesNotMatch(await specificText.text(), /TEXT_INSTEAD_OF_REQUIRED_TOOL/);

  const streamedRequiredText = await send({
    tools: [tool],
    tool_choice: 'required',
    stream: true,
  });
  const streamedRequiredBody = await streamedRequiredText.text();
  assert.equal(streamedRequiredText.status, 502);
  assert.match(streamedRequiredText.headers.get('content-type'), /application\/json/);
  assert.doesNotMatch(streamedRequiredBody, /text\/event-stream|"role":"assistant"|TEXT_INSTEAD/);
});

test('supports OpenAI-compatible streaming and rejects bad credentials', async (t) => {
  const runner = async ({ onDelta }) => {
    onDelta('live-');
    await new Promise((resolve) => setTimeout(resolve, 5));
    onDelta('answer');
    return { text: 'live-answer' };
  };
  const server = createBridgeServer({ apiKey: 'test-key', runner, logger: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const denied = await fetch(`${base}/v1/models`);
  assert.equal(denied.status, 401);

  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-key',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-5.6-luna',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.match(body, /live-/);
  assert.match(body, /answer/);
  assert.match(body, /data: \[DONE\]/);
});

test('reports health and validates malformed completion requests', async (t) => {
  const server = createBridgeServer({
    apiKey: 'test-key',
    runner: async () => ({ text: 'unused' }),
    logger: () => {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    authorization: 'Bearer test-key',
    'content-type': 'application/json',
  };

  const health = await fetch(`${base}/healthz`, { headers });
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.reasoning_effort, 'high');
  assert.deepEqual(healthBody.models, MODEL_IDS);

  const missing = await fetch(`${base}/missing`, { headers });
  assert.equal(missing.status, 404);

  const wrongModel = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'other', messages: [{ role: 'user', content: 'x' }] }),
  });
  assert.equal(wrongModel.status, 400);

  const noMessages = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'gpt-5.6-sol', messages: [] }),
  });
  assert.equal(noMessages.status, 400);

  const malformed = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: '{not-json',
  });
  assert.equal(malformed.status, 500);
});

test('reports degraded health while app-server recovery is pending', async (t) => {
  const runner = async () => ({ text: 'unused' });
  runner.getStatus = () => ({
    ready: false,
    transport: 'http',
    recovery_pending: true,
    app_server_resets: 1,
  });
  const server = createBridgeServer({ apiKey: 'test-key', runner, logger: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
    headers: { authorization: 'Bearer test-key' },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'degraded');
  assert.equal(body.backend_status.recovery_pending, true);
});
