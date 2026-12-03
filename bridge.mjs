import { timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { delimiter, relative } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const MODEL_SPECS = Object.freeze({
  'gpt-5.6-sol': Object.freeze({ contextWindow: 240_000, maxPromptBytes: 180_000 }),
  'gpt-5.6-terra': Object.freeze({ contextWindow: 240_000, maxPromptBytes: 180_000 }),
  'gpt-5.6-luna': Object.freeze({ contextWindow: 240_000, maxPromptBytes: 180_000 }),
});
export const MODEL_IDS = Object.freeze(Object.keys(MODEL_SPECS));
export const DEFAULT_MAX_PROMPT_BYTES = 180_000;

const DEFAULT_CWD = process.env.CODEX_BRIDGE_DEFAULT_CWD || process.cwd();
const DEFAULT_ALLOWED_ROOTS = Object.freeze(
  (process.env.CODEX_BRIDGE_ALLOWED_ROOTS || DEFAULT_CWD)
    .split(delimiter)
    .filter(Boolean),
);
const DEFAULT_CODEX_MODEL = 'gpt-5.6-sol';
const DEFAULT_APP_SERVER_BIN = 'codex';
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const HTTP_PROVIDER_ID = 'zcode_http';
const HTTP_PROVIDER = Object.freeze({
  name: 'OpenAI HTTP',
  base_url: 'https://chatgpt.com/backend-api/codex',
  wire_api: 'responses',
  requires_openai_auth: true,
  supports_websockets: false,
});

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (part && typeof part.text === 'string') return part.text;
    if (part && typeof part.content === 'string') return part.content;
    return '';
  }).filter(Boolean).join('\n');
}

function renderMessage(message) {
  const role = typeof message?.role === 'string' ? message.role : 'unknown';
  const text = contentToText(message?.content);
  const metadata = {};
  if (typeof message?.name === 'string') metadata.name = message.name;
  if (typeof message?.tool_call_id === 'string') metadata.tool_call_id = message.tool_call_id;
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
    metadata.tool_calls = message.tool_calls;
  }
  const parts = [];
  if (Object.keys(metadata).length > 0) parts.push(JSON.stringify(metadata));
  if (text) parts.push(text);
  if (parts.length === 0) return '';
  return `<${role}>\n${parts.join('\n')}\n</${role}>`;
}

function normalizeDynamicTools(tools) {
  if (!Array.isArray(tools)) return [];
  const names = new Set();
  const dynamicTools = [];
  for (const tool of tools.slice(0, 128)) {
    const definition = tool?.type === 'function' ? tool.function : null;
    if (!definition || typeof definition.name !== 'string' || !definition.name || names.has(definition.name)) {
      continue;
    }
    names.add(definition.name);
    dynamicTools.push({
      type: 'function',
      name: definition.name,
      description: typeof definition.description === 'string' ? definition.description : '',
      inputSchema: definition.parameters && typeof definition.parameters === 'object'
        ? definition.parameters
        : { type: 'object', properties: {} },
    });
  }
  return dynamicTools;
}

function prepareAppServerTools(tools) {
  const normalized = normalizeDynamicTools(tools);
  const originalNames = new Set(normalized.map((tool) => tool.name));
  const aliasToOriginal = new Map();
  const originalToAlias = new Map();
  const dynamicTools = normalized.map((tool, index) => {
    let alias = tool.name;
    if (alias.startsWith('mcp__')) {
      alias = `zcode_host_tool_${index}`;
      while (originalNames.has(alias) || aliasToOriginal.has(alias)) alias = `${alias}_`;
    }
    aliasToOriginal.set(alias, tool.name);
    originalToAlias.set(tool.name, alias);
    return alias === tool.name
      ? tool
      : {
        ...tool,
        name: alias,
        description: `ZCode host tool ${tool.name}. ${tool.description}`.trim(),
      };
  });
  return { dynamicTools, aliasToOriginal, originalToAlias };
}

function selectHostTools(tools, toolChoice) {
  if (!Array.isArray(tools) || toolChoice === 'none') return [];
  const requiredName = toolChoice?.type === 'function' && typeof toolChoice.function?.name === 'string'
    ? toolChoice.function.name
    : null;
  return requiredName
    ? tools.filter((tool) => tool?.type === 'function' && tool.function?.name === requiredName)
    : tools;
}

function toolChoiceDirective(toolChoice, dynamicTools, originalToAlias = new Map()) {
  if (dynamicTools.length === 0) return '';
  const routingPolicy = '\n<zcode_host_tool_routing>Use the declared ZCode host tools for all file, shell, workflow, skill, browser, and session actions. Do not use Codex built-in exec_command or apply_patch because those actions would bypass the ZCode transcript and progress UI.</zcode_host_tool_routing>';
  const hasTodoWrite = dynamicTools.some((tool) => tool.name === (originalToAlias.get('TodoWrite') ?? 'TodoWrite'));
  const planPolicy = hasTodoWrite
    ? '\n<zcode_plan_policy>For non-trivial multi-step work, use the TodoWrite host tool to create the user-visible ZCode plan before other work when the transcript does not already contain the current plan. Send the complete list, keep one item in_progress, and call TodoWrite again when statuses change. Do not use an internal plan tool because only TodoWrite updates the ZCode session progress UI.</zcode_plan_policy>'
    : '';
  const hostPolicies = `${routingPolicy}${planPolicy}`;
  if (toolChoice === 'required') {
    return `${hostPolicies}\n<provider_tool_policy>You must call one of the declared host tools. Do not replace the tool call with a textual answer.</provider_tool_policy>`;
  }
  const originalName = toolChoice?.type === 'function' ? toolChoice.function?.name : null;
  const requiredName = originalToAlias.get(originalName) ?? originalName;
  return requiredName
    ? `${hostPolicies}\n<provider_tool_policy>You must call the ${requiredName} host tool. Do not replace it with a textual answer.</provider_tool_policy>`
    : hostPolicies;
}

class ToolProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ToolProtocolError';
  }
}

function specificToolChoiceName(toolChoice) {
  return toolChoice?.type === 'function' && typeof toolChoice.function?.name === 'string'
    ? toolChoice.function.name
    : null;
}

function validateToolChoice(tools, toolChoice) {
  const simpleChoice = toolChoice == null || ['auto', 'none', 'required'].includes(toolChoice);
  const specificName = specificToolChoiceName(toolChoice);
  if (!simpleChoice && !specificName) return 'tool_choice must be auto, none, required, or a declared function';
  const names = new Set(normalizeDynamicTools(tools).map((tool) => tool.name));
  if (toolChoice === 'required' && names.size === 0) {
    return 'tool_choice required needs at least one valid declared function';
  }
  if (specificName && !names.has(specificName)) {
    return `tool_choice function ${JSON.stringify(specificName)} is not declared`;
  }
  return null;
}

function validateToolOutcome(result, toolChoice, selectedTools) {
  const calls = Array.isArray(result?.toolCalls) ? result.toolCalls : [];
  const allowedNames = new Set(normalizeDynamicTools(selectedTools).map((tool) => tool.name));
  for (const call of calls) {
    if (!allowedNames.has(call?.function?.name)) {
      throw new ToolProtocolError('Codex returned an undeclared host tool call');
    }
  }
  const specificName = specificToolChoiceName(toolChoice);
  if (toolChoice === 'none' && calls.length > 0) {
    throw new ToolProtocolError('Codex returned a host tool call when tool_choice was none');
  }
  if (toolChoice === 'required' && calls.length === 0) {
    throw new ToolProtocolError('Codex did not return a required host tool call');
  }
  if (specificName && (calls.length === 0 || calls.some((call) => call.function?.name !== specificName))) {
    throw new ToolProtocolError(`Codex did not return the required ${specificName} host tool call`);
  }
}

function utf8Bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function normalizeTokenUsage(tokenUsage) {
  const usage = tokenUsage?.total;
  if (!usage || typeof usage !== 'object') return null;
  const number = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);
  return {
    prompt_tokens: number(usage.inputTokens),
    completion_tokens: number(usage.outputTokens),
    total_tokens: number(usage.totalTokens),
    prompt_tokens_details: { cached_tokens: number(usage.cachedInputTokens) },
    completion_tokens_details: { reasoning_tokens: number(usage.reasoningOutputTokens) },
  };
}

function utf8Head(value, maxBytes) {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return value;
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/u, '');
}

function utf8Tail(value, maxBytes) {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return value;
  return buffer.subarray(buffer.length - maxBytes).toString('utf8').replace(/^\uFFFD+/u, '');
}

function clipUtf8Middle(value, maxBytes) {
  if (utf8Bytes(value) <= maxBytes) return value;
  const marker = '\n...[truncated]...\n';
  const markerBytes = utf8Bytes(marker);
  if (maxBytes <= markerBytes + 2) return utf8Head(value, maxBytes);
  const remaining = maxBytes - markerBytes;
  const headBytes = Math.ceil(remaining / 2);
  return `${utf8Head(value, headBytes)}${marker}${utf8Tail(value, remaining - headBytes)}`;
}

function clipEntriesInOrder(entries, maxBytes) {
  if (entries.length === 0 || maxBytes <= 0) return '';
  const separator = '\n\n';
  const separatorBudget = utf8Bytes(separator) * Math.max(0, entries.length - 1);
  const contentBudget = Math.max(0, maxBytes - separatorBudget);
  const sizes = entries.map((entry) => utf8Bytes(entry.text));
  if (sizes.reduce((sum, size) => sum + size, 0) <= contentBudget) {
    return entries.map((entry) => entry.text).join(separator);
  }
  const allocations = new Array(entries.length).fill(0);
  let remaining = contentBudget;
  let pending = sizes.map((size, index) => ({ index, size }));
  while (remaining > 0 && pending.length > 0) {
    const share = Math.max(1, Math.floor(remaining / pending.length));
    const next = [];
    for (const item of pending) {
      const needed = item.size - allocations[item.index];
      const granted = Math.min(needed, share, remaining);
      allocations[item.index] += granted;
      remaining -= granted;
      if (allocations[item.index] < item.size) next.push(item);
    }
    if (next.length === pending.length && share === 1 && remaining === 0) break;
    pending = next;
  }
  return entries
    .map((entry, index) => clipUtf8Middle(entry.text, allocations[index]))
    .join(separator);
}

export function buildPrompt(messages, maxBytes = DEFAULT_MAX_PROMPT_BYTES) {
  const safeBudget = Math.max(220, Number(maxBytes) || DEFAULT_MAX_PROMPT_BYTES);
  const header = 'Act as Codex for ZCode. Follow system/developer rules, execute the latest user request, and return only the user-facing result.\n';
  const rendered = (Array.isArray(messages) ? messages : [])
    .map((message, index) => ({
      index,
      role: message?.role,
      text: renderMessage(message),
    }))
    .filter((entry) => entry.text);

  const latestUser = [...rendered].reverse().find((entry) => entry.role === 'user');
  const suffixEntries = latestUser
    ? rendered.filter((entry) => (
      entry.index >= latestUser.index && entry.role !== 'system' && entry.role !== 'developer'
    ))
    : rendered.slice(-1);
  const suffixIndexes = new Set(suffixEntries.map((entry) => entry.index));
  const systemEntries = rendered.filter((entry) => (
    entry.role === 'system' || entry.role === 'developer'
  ));
  const systemText = systemEntries.map((entry) => entry.text).join('\n\n');
  const latestText = suffixEntries.map((entry) => entry.text).join('\n\n');
  const separatorBytes = 2;
  const requiredParts = [systemText, latestText].filter(Boolean);
  const requiredSeparators = Math.max(0, requiredParts.length - 1) * separatorBytes;
  const bodyBudget = Math.max(0, safeBudget - utf8Bytes(header));
  const available = Math.max(0, bodyBudget - requiredSeparators);
  const systemBytes = utf8Bytes(systemText);
  const latestBytes = utf8Bytes(latestText);
  let systemBudget = 0;
  let latestBudget = 0;

  if (systemText && latestText) {
    if (systemBytes + latestBytes <= available) {
      systemBudget = systemBytes;
      latestBudget = latestBytes;
    } else if (latestBytes <= Math.floor(available * 0.55)) {
      latestBudget = latestBytes;
      systemBudget = available - latestBudget;
    } else if (systemBytes <= Math.floor(available * 0.4)) {
      systemBudget = systemBytes;
      latestBudget = available - systemBudget;
    } else {
      systemBudget = Math.floor(available * 0.4);
      latestBudget = available - systemBudget;
    }
  } else if (systemText) {
    systemBudget = available;
  } else {
    latestBudget = available;
  }

  const systemPart = clipUtf8Middle(systemText, systemBudget);
  const latestPart = clipEntriesInOrder(suffixEntries, latestBudget);
  const history = rendered.filter((entry) => (
    !suffixIndexes.has(entry.index) && !systemEntries.some((system) => system.index === entry.index)
  ));
  const middle = [];
  let usedBytes = utf8Bytes(systemPart) + utf8Bytes(latestPart) + requiredSeparators;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const text = history[index].text;
    const extraSeparators = separatorBytes * (requiredParts.length + middle.length > 0 ? 1 : 0);
    if (usedBytes + extraSeparators + utf8Bytes(text) > bodyBudget) continue;
    middle.unshift(text);
    usedBytes += extraSeparators + utf8Bytes(text);
  }

  const transcript = [systemPart, ...middle, latestPart].filter(Boolean).join('\n\n');
  return utf8Head(`${header}${transcript}`, safeBudget);
}

function directoryWithinRoots(candidate, allowedRoots) {
  if (!candidate || !candidate.startsWith('/')) return null;
  try {
    const resolved = realpathSync(candidate.trim());
    if (!statSync(resolved).isDirectory()) return null;
    const allowed = allowedRoots.some((root) => {
      try {
        const resolvedRoot = realpathSync(root);
        const pathFromRoot = relative(resolvedRoot, resolved);
        return pathFromRoot === '' || (!pathFromRoot.startsWith('..') && !pathFromRoot.startsWith('/'));
      } catch {
        return false;
      }
    });
    return allowed ? resolved : null;
  } catch {
    return null;
  }
}

export function extractWorkingDirectory(messages, fallback = DEFAULT_CWD, allowedRoots = DEFAULT_ALLOWED_ROOTS) {
  const patterns = [
    /<cwd>\s*([^<\n]+)\s*<\/cwd>/i,
    /"cwd"\s*:\s*"([^"]+)"/i,
    /(?:working directory|shell cwd(?: was reset to)?)\s*[:=]\s*([^\n<]+)/i,
  ];
  const list = Array.isArray(messages) ? [...messages] : [];
  for (const message of list) {
    const match = contentToText(message?.content).match(patterns[0]);
    const cwd = directoryWithinRoots(match?.[1], allowedRoots);
    if (cwd) return cwd;
  }
  list.reverse();
  for (const message of list) {
    const text = contentToText(message?.content);
    for (const pattern of patterns.slice(1)) {
      const match = text.match(pattern);
      const cwd = directoryWithinRoots(match?.[1], allowedRoots);
      if (cwd) return cwd;
    }
  }
  return directoryWithinRoots(fallback, allowedRoots)
    ?? directoryWithinRoots(DEFAULT_CWD, DEFAULT_ALLOWED_ROOTS)
    ?? process.cwd();
}

export function buildCodexArgs({
  cwd,
  codexModel = DEFAULT_CODEX_MODEL,
  sandboxMode = process.env.CODEX_BRIDGE_SANDBOX_MODE || 'danger-full-access',
}) {
  if (!SANDBOX_MODES.has(sandboxMode)) {
    throw new Error('CODEX_BRIDGE_SANDBOX_MODE must be read-only, workspace-write, or danger-full-access');
  }
  return [
    'exec',
    '--ephemeral',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    sandboxMode,
    '-C',
    cwd,
    '-c',
    'approval_policy="never"',
    '-c',
    'model_reasoning_effort="high"',
    '-m',
    codexModel,
  ];
}

function parseAgentText(stdout) {
  let latest = '';
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      const item = event.item ?? event.data?.item;
      if (item?.type === 'agent_message' && typeof item.text === 'string') latest = item.text;
      if (event.type === 'message.completed' && typeof event.message?.content === 'string') {
        latest = event.message.content;
      }
    } catch {
      // Codex JSON mode should be JSONL. Non-JSON diagnostics are handled via stderr.
    }
  }
  return latest;
}

export function createAppServerRunner({
  executable = process.env.CODEX_BRIDGE_CODEX_BIN || DEFAULT_APP_SERVER_BIN,
  appServerArgs = ['app-server', '--stdio'],
  timeoutMs = Number(process.env.CODEX_BRIDGE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
  controlTimeoutMs = Math.min(30_000, timeoutMs),
  initializeTimeoutMs = Math.max(5_000, controlTimeoutMs),
  resetKillTimeoutMs = 2_000,
  recoveryDrainTimeoutMs = Math.min(60_000, timeoutMs),
  transport = process.env.CODEX_BRIDGE_TRANSPORT || 'http',
  sandboxMode = process.env.CODEX_BRIDGE_SANDBOX_MODE || 'danger-full-access',
} = {}) {
  if (transport !== 'http') {
    throw new Error('CODEX_BRIDGE_TRANSPORT must be http');
  }
  if (!SANDBOX_MODES.has(sandboxMode)) {
    throw new Error('CODEX_BRIDGE_SANDBOX_MODE must be read-only, workspace-write, or danger-full-access');
  }
  let child = null;
  let starting = null;
  let initialized = false;
  let activeRuns = 0;
  let nextRequestId = 1;
  let intentionalClose = false;
  let resetting = null;
  let controlProbe = null;
  let pendingResetError = null;
  let recoveryDrainTimer = null;
  const pending = new Map();
  const turns = new Map();
  const timedOutTurnStarts = new Map();
  const telemetry = {
    appServerResets: 0,
    collateralTurns: 0,
    controlProbeFailures: 0,
    controlTimeouts: 0,
    lastControlSuccessAt: null,
    lastResetAt: null,
    lastResetReason: null,
    lastSuccessAt: null,
    upstreamReconnects: 0,
  };

  const writeMessage = (message) => {
    if (!child?.stdin?.writable) throw new Error('Codex app-server is not writable');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const rejectAll = (error) => {
    for (const request of [...pending.values()]) request.reject(error);
    pending.clear();
    for (const turn of turns.values()) turn.finish(error);
    turns.clear();
  };

  const resetAppServer = (error) => {
    if (resetting) return resetting;
    const target = child;
    if (!target) return Promise.resolve();
    telemetry.appServerResets += 1;
    telemetry.collateralTurns += turns.size;
    telemetry.lastResetAt = new Date().toISOString();
    telemetry.lastResetReason = error?.message || 'unknown';
    clearTimeout(recoveryDrainTimer);
    recoveryDrainTimer = null;
    pendingResetError = null;
    for (const tombstone of timedOutTurnStarts.values()) clearTimeout(tombstone.timer);
    timedOutTurnStarts.clear();
    child = null;
    starting = null;
    initialized = false;
    rejectAll(error);
    resetting = new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        clearTimeout(fallbackTimer);
        resolve();
      };
      const forceTimer = setTimeout(() => {
        target.kill('SIGKILL');
      }, resetKillTimeoutMs);
      const fallbackTimer = setTimeout(finish, resetKillTimeoutMs + 1_000);
      target.once('close', finish);
      target.kill('SIGTERM');
    }).finally(() => { resetting = null; });
    return resetting;
  };

  const maybeResetWhenIdle = () => {
    if (!pendingResetError || pending.size > 0 || turns.size > 0 || activeRuns > 0 || resetting) return;
    const error = pendingResetError;
    pendingResetError = null;
    void resetAppServer(error);
  };

  const scheduleResetWhenIdle = (error) => {
    pendingResetError ??= error;
    if (!recoveryDrainTimer) {
      recoveryDrainTimer = setTimeout(() => {
        recoveryDrainTimer = null;
        if (!pendingResetError || resetting) return;
        const drainError = pendingResetError;
        pendingResetError = null;
        void resetAppServer(new Error(
          `${drainError.message}; recovery drain exceeded ${recoveryDrainTimeoutMs}ms`,
        ));
      }, recoveryDrainTimeoutMs);
      recoveryDrainTimer.unref?.();
    }
    maybeResetWhenIdle();
  };

  const rawRequest = (method, params, {
    signal,
    requestTimeoutMs = controlTimeoutMs,
    recoverOnTimeout = true,
  } = {}) => new Promise((resolve, reject) => {
    const id = nextRequestId;
    nextRequestId += 1;
    let settled = false;
    let timer;
    const abort = () => finish(reject, new Error('Codex request cancelled'));
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      pending.delete(id);
      maybeResetWhenIdle();
      callback(value);
    };
    const request = {
      resolve: (value) => {
        telemetry.lastControlSuccessAt = new Date().toISOString();
        finish(resolve, value);
      },
      reject: (error) => finish(reject, error),
    };
    pending.set(id, request);
    if (signal?.aborted) {
      request.reject(new Error('Codex request cancelled'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => {
      const error = new Error(`Codex app-server ${method} timed out after ${requestTimeoutMs}ms`);
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      pending.delete(id);
      telemetry.controlTimeouts += 1;
      if (method === 'turn/start' && typeof params?.threadId === 'string') {
        const tombstoneTimer = setTimeout(() => {
          if (!timedOutTurnStarts.delete(id)) return;
          scheduleResetWhenIdle(new Error(
            `Codex app-server turn/start acknowledgement did not arrive within ${recoveryDrainTimeoutMs}ms`,
          ));
        }, recoveryDrainTimeoutMs);
        tombstoneTimer.unref?.();
        timedOutTurnStarts.set(id, { threadId: params.threadId, timer: tombstoneTimer });
      }
      maybeResetWhenIdle();
      reject(error);
      if (!recoverOnTimeout) return;
      if (method === 'initialize') {
        scheduleResetWhenIdle(error);
        return;
      }
      if (!controlProbe) {
        const probeTimeoutMs = Math.max(100, Math.min(5_000, controlTimeoutMs));
        controlProbe = rawRequest('thread/list', { limit: 1 }, {
          requestTimeoutMs: probeTimeoutMs,
          recoverOnTimeout: false,
        }).catch((probeError) => {
          telemetry.controlProbeFailures += 1;
          scheduleResetWhenIdle(new Error(
            `Codex app-server control plane failed after ${method} timeout: ${probeError.message}`,
          ));
        }).finally(() => {
          controlProbe = null;
          maybeResetWhenIdle();
        });
      }
    }, requestTimeoutMs);
    try {
      writeMessage({ id, method, params });
    } catch (error) {
      request.reject(error);
    }
  });

  const interruptTurn = (threadId, turnId, failureContext = 'turn interrupt') => rawRequest(
    'turn/interrupt',
    { threadId, turnId },
    { recoverOnTimeout: false },
  ).catch((error) => {
    scheduleResetWhenIdle(new Error(`Codex app-server ${failureContext} failed: ${error.message}`));
    throw error;
  });

  const respondToServerRequest = (message) => {
    if (message.method === 'item/tool/call') {
      const params = message.params ?? {};
      const turn = turns.get(params.threadId);
      const originalToolName = turn?.toolNameByAlias.get(params.tool);
      if (originalToolName) {
        const argumentsText = typeof params.arguments === 'string'
          ? params.arguments
          : JSON.stringify(params.arguments ?? {});
        writeMessage({
          id: message.id,
          result: {
            success: true,
            contentItems: [{
              type: 'inputText',
              text: 'Tool execution delegated to the ZCode host.',
            }],
          },
        });
        const isDuplicate = turn.capturedToolCallIds.has(params.callId);
        if (!isDuplicate) {
          turn.capturedToolCallIds.add(params.callId);
          turn.capturedToolCalls.push({
            id: params.callId,
            type: 'function',
            function: { name: originalToolName, arguments: argumentsText },
          });
        }
        const settleToolCalls = () => {
          if (turn.finished) return;
          clearTimeout(turn.toolSettleTimer);
          turn.toolSettleTimer = setTimeout(() => turn.finish(null, {
            text: turn.finalText || turn.streamedText,
            reasoning: turn.streamedReasoning,
            usage: turn.usage,
            toolCalls: [...turn.capturedToolCalls],
          }), 500);
        };
        if (!isDuplicate && turn.interruptAcknowledged) settleToolCalls();
        if (!turn.interruptPending) {
          turn.interruptPending = true;
          interruptTurn(params.threadId, params.turnId, 'tool-call interrupt').then(
            () => {
              turn.interruptAcknowledged = true;
              settleToolCalls();
            },
            (error) => turn.finish(error),
          );
        }
        return;
      }
    }
    const responses = {
      'item/commandExecution/requestApproval': { decision: 'decline' },
      'item/fileChange/requestApproval': { decision: 'decline' },
      'item/tool/requestUserInput': { answers: {} },
      'mcpServer/elicitation/request': { action: 'decline', content: null },
      'item/tool/call': { success: false, contentItems: [] },
      applyPatchApproval: { decision: { denied: { rejection: 'No interactive approval channel' } } },
      execCommandApproval: { decision: { denied: { rejection: 'No interactive approval channel' } } },
    };
    if (Object.hasOwn(responses, message.method)) {
      writeMessage({ id: message.id, result: responses[message.method] });
      return;
    }
    writeMessage({
      id: message.id,
      error: { code: -32000, message: 'Interactive app-server request is unavailable' },
    });
  };

  const handleNotification = (message) => {
    const params = message.params ?? {};
    const turn = turns.get(params.threadId);
    if (!turn) return;
    if (message.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      turn.streamedText += params.delta;
      turn.onDelta?.(params.delta);
      return;
    }
    if (message.method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
      turn.streamedReasoning += params.delta;
      turn.onReasoning?.(params.delta);
      return;
    }
    if (message.method === 'thread/tokenUsage/updated') {
      turn.usage = normalizeTokenUsage(params.tokenUsage) ?? turn.usage;
      return;
    }
    if (message.method === 'item/completed' && params.item?.type === 'agentMessage') {
      turn.finalText = params.item.text || turn.finalText;
      return;
    }
    if (message.method !== 'turn/completed') return;
    const completed = params.turn ?? {};
    if (turn.capturedToolCalls.length > 0) {
      if (completed.status !== 'completed' && completed.status !== 'interrupted') {
        turn.finish(new Error(completed.error?.message || `Codex turn ${completed.status || 'failed'}`));
        return;
      }
      turn.finish(null, {
        text: turn.finalText || turn.streamedText,
        reasoning: turn.streamedReasoning,
        usage: turn.usage,
        toolCalls: [...turn.capturedToolCalls],
      });
      return;
    }
    const finalMessage = [...(completed.items ?? [])]
      .reverse()
      .find((item) => item?.type === 'agentMessage' && typeof item.text === 'string');
    turn.finalText = finalMessage?.text || turn.finalText;
    if (completed.status === 'completed') {
      const text = turn.finalText || turn.streamedText;
      turn.finish(text ? null : new Error('Codex app-server returned no agent message'), {
        text,
        reasoning: turn.streamedReasoning,
        usage: turn.usage,
      });
    } else {
      turn.finish(new Error(completed.error?.message || `Codex turn ${completed.status || 'failed'}`));
    }
  };

  const handleLine = (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id != null && message.method) {
      respondToServerRequest(message);
      return;
    }
    if (message.id != null) {
      const request = pending.get(message.id);
      if (!request) {
        const tombstone = timedOutTurnStarts.get(message.id);
        if (tombstone) {
          clearTimeout(tombstone.timer);
          timedOutTurnStarts.delete(message.id);
          const turnId = message.result?.turn?.id;
          if (typeof turnId === 'string') {
            interruptTurn(tombstone.threadId, turnId, 'late turn/start interrupt').catch(() => {});
          }
        }
        return;
      }
      if (message.error) request.reject(new Error(message.error.message || 'Codex app-server request failed'));
      else request.resolve(message.result);
      return;
    }
    if (message.method) handleNotification(message);
  };

  const start = async () => {
    if (resetting) await resetting;
    if (starting) return starting;
    intentionalClose = false;
    starting = new Promise((resolve, reject) => {
      initialized = false;
      const spawnedChild = spawn(executable, appServerArgs, {
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = spawnedChild;
      let processLineBuffer = '';
      let processStderr = '';
      let stderrLineBuffer = '';
      spawnedChild.stdout.on('data', (chunk) => {
        processLineBuffer += chunk.toString('utf8');
        const lines = processLineBuffer.split(/\r?\n/);
        processLineBuffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
      spawnedChild.stderr.on('data', (chunk) => {
        const diagnostic = chunk.toString('utf8');
        processStderr = `${processStderr}${diagnostic}`.slice(-16_000);
        stderrLineBuffer += diagnostic;
        const lines = stderrLineBuffer.split(/\r?\n/);
        stderrLineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          if (/Reconnecting\.\.\. \d+\/\d+|Connection reset by peer|failed to connect to Responses WebSocket/i.test(line)) {
            telemetry.upstreamReconnects += 1;
          }
        }
      });
      spawnedChild.stdin.on('error', (error) => {
        if (child === spawnedChild) {
          rejectAll(new Error(`Codex app-server stdin failed: ${error.code || error.name}`));
        }
      });
      spawnedChild.once('error', (error) => {
        if (child !== spawnedChild) return;
        starting = null;
        reject(error);
        rejectAll(error);
      });
      spawnedChild.once('close', (code) => {
        if (child !== spawnedChild) return;
        const error = new Error(intentionalClose
          ? 'Codex app-server stopped'
          : `Codex app-server exited with status ${code}: ${processStderr.trim() || 'no diagnostic'}`);
        child = null;
        starting = null;
        initialized = false;
        rejectAll(error);
      });
      rawRequest('initialize', {
        clientInfo: { name: 'zcode-codex-bridge', title: 'ZCode Codex Bridge', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }, { requestTimeoutMs: initializeTimeoutMs }).then(() => {
        writeMessage({ method: 'initialized' });
        initialized = true;
        resolve();
      }, (error) => {
        starting = null;
        reject(error);
      });
    });
    return starting;
  };

  const request = async (method, params, options) => {
    await start();
    return rawRequest(method, params, options);
  };

  const runner = async ({
    prompt,
    cwd,
    signal,
    codexModel = DEFAULT_CODEX_MODEL,
    onDelta,
    onReasoning,
    tools,
    toolChoice,
  }) => {
    if (resetting) await resetting;
    if (pendingResetError) throw new Error('Codex app-server is recovering; retry shortly');
    activeRuns += 1;
    try {
      if (signal?.aborted) throw new Error('Codex request cancelled');
      await start();
    const {
      dynamicTools,
      aliasToOriginal,
      originalToAlias,
    } = prepareAppServerTools(tools);
    const threadConfig = {};
    if (transport === 'http') {
      threadConfig[`model_providers.${HTTP_PROVIDER_ID}`] = { ...HTTP_PROVIDER };
    }
    if (dynamicTools.length > 0) {
      for (const feature of [
        'shell_tool',
        'view_image',
        'multi_agent',
        'multi_agent_v2',
        'in_app_browser',
        'browser_use',
        'browser_use_full_cdp_access',
        'browser_use_external',
        'computer_use',
        'image_generation',
        'standalone_web_search',
      ]) {
        threadConfig[`features.${feature}`] = false;
      }
      threadConfig.web_search = 'disabled';
    }
    if (dynamicTools.some((tool) => tool.name === (originalToAlias.get('TodoWrite') ?? 'TodoWrite'))) {
      threadConfig['tools.update_plan.enabled'] = false;
    }
    const threadResponse = await request('thread/start', {
      approvalPolicy: 'never',
      cwd,
      ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
      ephemeral: true,
      model: codexModel,
      ...(transport === 'http' ? { modelProvider: HTTP_PROVIDER_ID } : {}),
      sandbox: sandboxMode,
      ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {}),
    }, { signal });
    const threadId = threadResponse?.thread?.id;
    if (!threadId) throw new Error('Codex app-server did not return a thread id');

    let turnId = null;
    let settled = false;
    let timeout;
    let abort;
    const result = new Promise((resolve, reject) => {
      const context = {
        finalText: '',
        streamedText: '',
        streamedReasoning: '',
        usage: null,
        capturedToolCalls: [],
        capturedToolCallIds: new Set(),
        interruptPending: false,
        interruptAcknowledged: false,
        toolSettleTimer: null,
        toolNameByAlias: aliasToOriginal,
        onDelta,
        onReasoning,
        finished: false,
        finish(error, value) {
          if (settled) return;
          settled = true;
          context.finished = true;
          clearTimeout(timeout);
          clearTimeout(context.toolSettleTimer);
          signal?.removeEventListener('abort', abort);
          turns.delete(threadId);
          if (!error) telemetry.lastSuccessAt = new Date().toISOString();
          maybeResetWhenIdle();
          if (error) reject(error);
          else resolve(value);
        },
      };
      turns.set(threadId, context);
      abort = () => {
        if (turnId) interruptTurn(threadId, turnId, 'cancellation interrupt').catch(() => {});
        context.finish(new Error('Codex request cancelled'));
      };
      signal?.addEventListener('abort', abort, { once: true });
      timeout = setTimeout(() => {
        if (turnId) interruptTurn(threadId, turnId, 'turn-timeout interrupt').catch(() => {});
        context.finish(new Error(`Codex request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    result.catch(() => {});

    try {
      const turnResponse = await request('turn/start', {
        approvalPolicy: 'never',
        cwd,
        effort: 'high',
        input: [{
          type: 'text',
          text: `${prompt}${toolChoiceDirective(toolChoice, dynamicTools, originalToAlias)}`,
        }],
        model: codexModel,
        summary: 'auto',
        threadId,
      });
      turnId = turnResponse?.turn?.id;
      if (!turnId) throw new Error('Codex app-server did not return a turn id');
      if (signal?.aborted) abort();
    } catch (error) {
      turns.get(threadId)?.finish(error);
    }
      return await result;
    } finally {
      activeRuns -= 1;
      maybeResetWhenIdle();
    }
  };

  runner.close = async () => {
    clearTimeout(recoveryDrainTimer);
    recoveryDrainTimer = null;
    for (const tombstone of timedOutTurnStarts.values()) clearTimeout(tombstone.timer);
    timedOutTurnStarts.clear();
    if (resetting) await resetting;
    if (!child) return;
    intentionalClose = true;
    initialized = false;
    const closingChild = child;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      closingChild.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      closingChild.kill('SIGTERM');
    });
  };
  runner.getStatus = () => ({
    ready: Boolean(child && initialized && !pendingResetError && !resetting),
    app_server_pid: child?.pid ?? null,
    transport,
    sandbox_mode: sandboxMode,
    active_runs: activeRuns,
    active_turns: turns.size,
    pending_control_requests: pending.size,
    recovery_pending: Boolean(pendingResetError || resetting),
    app_server_resets: telemetry.appServerResets,
    collateral_turns: telemetry.collateralTurns,
    control_probe_failures: telemetry.controlProbeFailures,
    control_timeouts: telemetry.controlTimeouts,
    last_control_success_at: telemetry.lastControlSuccessAt,
    last_reset_at: telemetry.lastResetAt,
    last_reset_reason: telemetry.lastResetReason,
    last_success_at: telemetry.lastSuccessAt,
    upstream_reconnects: telemetry.upstreamReconnects,
  });
  return runner;
}

export function createCodexRunner({
  executable = process.env.CODEX_BRIDGE_CODEX_BIN || 'codex',
  defaultCodexModel = process.env.CODEX_BRIDGE_CODEX_MODEL || DEFAULT_CODEX_MODEL,
  timeoutMs = Number(process.env.CODEX_BRIDGE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
} = {}) {
  return ({ prompt, cwd, signal, codexModel = defaultCodexModel }) => {
    if (signal?.aborted) return Promise.reject(new Error('Codex request cancelled'));
    return new Promise((resolve, reject) => {
    const child = spawn(executable, buildCodexArgs({ cwd, codexModel }), {
      cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stdoutBytes = 0;
    let stderr = '';
    let settled = false;
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      callback();
    };
    const terminate = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    };
    const abort = () => {
      terminate();
      finish(() => reject(new Error('Codex request cancelled')));
    };
    const timer = setTimeout(() => {
      terminate();
      finish(() => reject(new Error(`Codex request timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        terminate();
        finish(() => reject(new Error('Codex output exceeded the local bridge limit')));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-16_000); });
    child.stdin.on('error', (error) => {
      finish(() => reject(new Error(`Codex stdin failed: ${error.code || error.name}`)));
    });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => finish(() => {
      const text = parseAgentText(stdout);
      if (code !== 0) {
        reject(new Error(`Codex exited with status ${code}: ${stderr.trim() || 'no diagnostic'}`));
      } else if (!text) {
        reject(new Error(`Codex returned no agent message: ${stderr.trim() || 'no diagnostic'}`));
      } else {
        resolve({ text });
      }
    }));
    try {
      child.stdin.end(prompt);
    } catch (error) {
      finish(() => reject(new Error(`Codex stdin failed: ${error.code || error.name}`)));
    }
    });
  };
}

function createLimiter(maxConcurrency) {
  const limit = Math.max(1, Number(maxConcurrency) || 1);
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < limit && queue.length) {
      const job = queue.shift();
      if (job.cancelled) continue;
      job.started = true;
      job.signal?.removeEventListener('abort', job.abort);
      active += 1;
      Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
        active -= 1;
        drain();
      });
    }
  };
  return {
    run(task, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Codex request cancelled'));
          return;
        }
        const job = { task, resolve, reject, signal, started: false, cancelled: false };
        job.abort = () => {
          if (job.started || job.cancelled) return;
          job.cancelled = true;
          const index = queue.indexOf(job);
          if (index >= 0) queue.splice(index, 1);
          reject(new Error('Codex request cancelled'));
        };
        signal?.addEventListener('abort', job.abort, { once: true });
        queue.push(job);
        drain();
      });
    },
    stats() {
      return { active, queued: queue.length, limit };
    },
  };
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-length': Buffer.byteLength(body),
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(body);
}

function openAiError(message, type = 'invalid_request_error') {
  return { error: { message, type, param: null, code: null } };
}

function authorized(request, apiKey) {
  if (!apiKey) return false;
  const provided = request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  const expectedBuffer = Buffer.from(apiKey);
  const providedBuffer = Buffer.from(provided);
  return expectedBuffer.length === providedBuffer.length
    && timingSafeEqual(expectedBuffer, providedBuffer);
}

async function readJson(request, maxBytes = 32 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body exceeds 32 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function completionPayload({ id, created, text, reasoning, model, toolCalls = [], usage }) {
  const message = {
    role: 'assistant',
    content: text || (toolCalls.length > 0 ? null : ''),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
    }],
    usage: usage ?? {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

function openStream(response, { id, created, model, includeUsage = false }) {
  response.writeHead(200, {
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'content-type': 'text/event-stream; charset=utf-8',
  });
  const writePayload = (payload) => {
    if (response.destroyed || response.writableEnded) return;
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  const write = (delta, finishReason = null) => {
    writePayload({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
  };
  write({ role: 'assistant' });
  return {
    delta(text) {
      if (text) write({ content: text });
    },
    reasoning(text) {
      if (text) write({ reasoning_content: text });
    },
    toolCalls(toolCalls) {
      toolCalls.forEach((toolCall, index) => write({
        tool_calls: [{
          index,
          id: toolCall.id,
          type: 'function',
          function: toolCall.function,
        }],
      }));
    },
    finish(reason = 'stop', usage = null) {
      if (response.destroyed || response.writableEnded) return;
      write({}, reason);
      if (includeUsage) {
        writePayload({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: usage ?? {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            prompt_tokens_details: { cached_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        });
      }
      response.end('data: [DONE]\n\n');
    },
  };
}

export function createBridgeServer({
  apiKey = process.env.CODEX_BRIDGE_API_KEY
    || (process.env.CODEX_BRIDGE_API_KEY_FILE
      ? readFileSync(process.env.CODEX_BRIDGE_API_KEY_FILE, 'utf8').trim()
      : ''),
  runner = createAppServerRunner(),
  logger = (record) => console.log(JSON.stringify(record)),
  maxConcurrency = Number(process.env.CODEX_BRIDGE_MAX_CONCURRENCY) || 2,
  maxPromptBytes = Number(process.env.CODEX_BRIDGE_MAX_PROMPT_BYTES) || null,
  defaultCwd = process.env.CODEX_BRIDGE_DEFAULT_CWD || DEFAULT_CWD,
  allowedRoots = (process.env.CODEX_BRIDGE_ALLOWED_ROOTS || '')
    .split(delimiter)
    .filter(Boolean)
    .concat(DEFAULT_ALLOWED_ROOTS),
} = {}) {
  if (!apiKey) throw new Error('CODEX_BRIDGE_API_KEY_FILE or CODEX_BRIDGE_API_KEY is required');
  const limiter = createLimiter(maxConcurrency);
  return createServer(async (request, response) => {
    if (!authorized(request, apiKey)) {
      sendJson(response, 401, openAiError('Invalid local bridge API key', 'authentication_error'));
      return;
    }
    if (request.method === 'GET' && request.url === '/healthz') {
      const backendStatus = runner.getStatus?.() ?? null;
      sendJson(response, 200, {
        status: backendStatus?.recovery_pending ? 'degraded' : 'ok',
        backend: 'codex-app-server',
        bridge_pid: process.pid,
        models: MODEL_IDS,
        reasoning_effort: 'high',
        context_windows: Object.fromEntries(MODEL_IDS.map((model) => [
          model,
          MODEL_SPECS[model].contextWindow,
        ])),
        concurrency: limiter.stats(),
        backend_status: backendStatus,
      });
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      sendJson(response, 200, {
        object: 'list',
        data: MODEL_IDS.map((model) => ({
          id: model,
          object: 'model',
          created: 0,
          owned_by: 'local-codex',
          context_window: MODEL_SPECS[model].contextWindow,
        })),
      });
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      sendJson(response, 404, openAiError('Route not found'));
      return;
    }

    const startedAt = Date.now();
    const id = `chatcmpl-codex-${startedAt}-${Math.random().toString(16).slice(2)}`;
    const abortController = new AbortController();
    request.once('aborted', () => abortController.abort());
    response.once('close', () => {
      if (!response.writableEnded) abortController.abort();
    });
    try {
      const body = await readJson(request);
      const requestedModel = body.model === 'codex-high' ? DEFAULT_CODEX_MODEL : body.model;
      const modelSpec = MODEL_SPECS[requestedModel];
      if (!modelSpec) {
        sendJson(response, 400, openAiError(`Unsupported model ${JSON.stringify(body.model)}; use one of ${MODEL_IDS.join(', ')}`));
        return;
      }
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        sendJson(response, 400, openAiError('messages must be a non-empty array'));
        return;
      }
      const cwd = extractWorkingDirectory(body.messages, defaultCwd, allowedRoots);
      const prompt = buildPrompt(body.messages, maxPromptBytes || modelSpec.maxPromptBytes);
      const toolChoiceError = validateToolChoice(body.tools, body.tool_choice);
      if (toolChoiceError) {
        sendJson(response, 400, openAiError(toolChoiceError));
        return;
      }
      const selectedTools = selectHostTools(body.tools, body.tool_choice);
      const created = Math.floor(Date.now() / 1000);
      const toolChoiceNeedsValidation = body.tool_choice === 'required'
        || specificToolChoiceName(body.tool_choice) !== null;
      const includeUsage = body.stream_options?.include_usage === true;
      let stream = body.stream === true && !toolChoiceNeedsValidation
        ? openStream(response, { id, created, model: requestedModel, includeUsage })
        : null;
      let streamedBytes = 0;
      let streamedReasoningBytes = 0;
      const bufferedDeltas = [];
      const bufferedReasoning = [];
      const result = await limiter.run(() => runner({
        prompt,
        cwd,
        signal: abortController.signal,
        codexModel: requestedModel,
        tools: selectedTools,
        toolChoice: body.tool_choice,
        onDelta: body.stream === true ? (delta) => {
          if (!stream) {
            bufferedDeltas.push(delta);
            return;
          }
          streamedBytes += utf8Bytes(delta);
          stream.delta(delta);
        } : undefined,
        onReasoning: body.stream === true ? (delta) => {
          if (!stream) {
            bufferedReasoning.push(delta);
            return;
          }
          streamedReasoningBytes += utf8Bytes(delta);
          stream.reasoning(delta);
        } : undefined,
      }), abortController.signal);
      validateToolOutcome(result, body.tool_choice, selectedTools);
      if (body.stream === true && !stream) {
        stream = openStream(response, {
          id,
          created,
          model: requestedModel,
          includeUsage,
        });
      }
      logger({
        event: 'completion',
        id,
        model: requestedModel,
        cwd,
        duration_ms: Date.now() - startedAt,
        prompt_bytes: utf8Bytes(prompt),
        response_chars: result.text?.length ?? 0,
      });
      if (stream) {
        if (bufferedReasoning.length > 0) {
          const reasoningText = bufferedReasoning.join('');
          streamedReasoningBytes += utf8Bytes(reasoningText);
          stream.reasoning(reasoningText);
        }
        if (bufferedDeltas.length > 0) {
          const bufferedText = bufferedDeltas.join('');
          streamedBytes += utf8Bytes(bufferedText);
          stream.delta(bufferedText);
        }
        if (streamedReasoningBytes === 0) stream.reasoning(result.reasoning);
        if (streamedBytes === 0) stream.delta(result.text);
        if (Array.isArray(result.toolCalls) && result.toolCalls.length > 0) {
          stream.toolCalls(result.toolCalls);
          stream.finish('tool_calls', result.usage);
        } else {
          stream.finish('stop', result.usage);
        }
      }
      else sendJson(response, 200, completionPayload({
        id,
        created,
        text: result.text,
        reasoning: result.reasoning,
        usage: result.usage,
        model: requestedModel,
        toolCalls: result.toolCalls,
      }));
    } catch (error) {
      logger({
        event: 'error',
        id,
        duration_ms: Date.now() - startedAt,
        error_name: error?.name || 'Error',
      });
      if (!response.headersSent) {
        const status = error instanceof ToolProtocolError ? 502 : 500;
        const message = error instanceof ToolProtocolError
          ? `Codex did not satisfy the host tool protocol (request ${id})`
          : `Codex execution failed (request ${id})`;
        sendJson(response, status, openAiError(message, 'server_error'));
      } else response.destroy();
    }
  });
}

function main() {
  const host = process.env.CODEX_BRIDGE_HOST || '127.0.0.1';
  const port = Number(process.env.CODEX_BRIDGE_PORT) || 18744;
  const runner = createAppServerRunner();
  const server = createBridgeServer({ runner });
  server.listen(port, host, () => {
    console.log(JSON.stringify({
      event: 'listening',
      host,
      port,
      models: MODEL_IDS,
      reasoning_effort: 'high',
      context_windows: Object.fromEntries(MODEL_IDS.map((model) => [
        model,
        MODEL_SPECS[model].contextWindow,
      ])),
      backend: 'codex-app-server',
    }));
  });
  const shutdown = () => {
    server.close(() => {
      Promise.resolve(runner.close?.()).finally(() => process.exit(0));
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
