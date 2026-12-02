import {
  chmodSync,
  copyFileSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const PROVIDER_ID = 'local-codex-bridge';
export const MODEL_IDS = Object.freeze([
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
]);

function requireArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function replaceFirstAndRemoveDuplicates(items, matches, replacement) {
  const firstIndex = items.findIndex(matches);
  if (firstIndex < 0) {
    items.push(replacement);
    return;
  }
  items[firstIndex] = replacement;
  for (let index = items.length - 1; index > firstIndex; index -= 1) {
    if (matches(items[index])) items.splice(index, 1);
  }
}

export function upsertProviderConfig(document, {
  apiKey,
  baseUrl = 'http://127.0.0.1:18744/v1',
} = {}) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('ZCode provider configuration must be a JSON object');
  }
  if (typeof apiKey !== 'string' || apiKey.length < 32) {
    throw new Error('Local bridge API key is missing or too short');
  }

  document.schemaVersion ??= 1;
  document.config ??= {};
  document.config.providerConfigRules ??= { providerRules: [] };
  document.config.modelConfigRules ??= { providerModelRules: [] };

  const providerRules = requireArray(
    document.config.providerConfigRules.providerRules,
    'config.providerConfigRules.providerRules',
  );
  const modelRules = requireArray(
    document.config.modelConfigRules.providerModelRules,
    'config.modelConfigRules.providerModelRules',
  );

  const providerIndex = providerRules.findIndex((rule) => rule?.providerId === PROVIDER_ID);
  const previous = providerIndex >= 0 ? providerRules[providerIndex] : {};
  const providerRule = {
    ...previous,
    providerId: PROVIDER_ID,
    providerName: 'Codex (Local High)',
    config: {
      ...previous.config,
      group: 'standard-personal',
      access: {
        ...previous.config?.access,
        type: 'api-key',
        apiKey,
      },
      api: {
        ...previous.config?.api,
        type: 'openai-chat-completions',
        baseUrl,
      },
      personalModelIds: [...MODEL_IDS],
      modelOrder: [...MODEL_IDS],
    },
  };
  replaceFirstAndRemoveDuplicates(
    providerRules,
    (rule) => rule?.providerId === PROVIDER_ID,
    providerRule,
  );

  for (const modelId of MODEL_IDS) {
    const index = modelRules.findIndex(
      (rule) => rule?.providerId === PROVIDER_ID && rule?.modelId === modelId,
    );
    const previousRule = index >= 0 ? modelRules[index] : {};
    const rule = {
      ...previousRule,
      modelId,
      providerId: PROVIDER_ID,
      config: {
        ...previousRule.config,
        enabled: true,
        properties: {
          ...previousRule.config?.properties,
          contextWindow: 240_000,
        },
      },
    };
    replaceFirstAndRemoveDuplicates(
      modelRules,
      (candidate) => candidate?.providerId === PROVIDER_ID && candidate?.modelId === modelId,
      rule,
    );
  }

  return document;
}

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function main() {
  const configPath = argument(
    '--config',
    join(homedir(), '.zcode', 'v2', 'provider_config.json'),
  );
  const keyPath = argument(
    '--key-file',
    join(homedir(), '.config', 'zcode-codex-bridge', 'api-key'),
  );
  const port = argument('--port', process.env.CODEX_BRIDGE_PORT || '18744');
  const apiKey = readFileSync(keyPath, 'utf8').trim();
  const original = readFileSync(configPath, 'utf8');
  const document = JSON.parse(original);
  const updated = upsertProviderConfig(document, {
    apiKey,
    baseUrl: `http://127.0.0.1:${port}/v1`,
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${configPath}.backup.${stamp}`;
  const temporaryPath = join(dirname(configPath), `.provider_config.${process.pid}.tmp`);
  const mode = statSync(configPath).mode & 0o777;
  copyFileSync(configPath, backupPath);
  writeFileSync(temporaryPath, `${JSON.stringify(updated, null, 2)}\n`, { mode });
  chmodSync(temporaryPath, mode);
  renameSync(temporaryPath, configPath);
  console.log(`Updated ZCode provider configuration; backup: ${backupPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
