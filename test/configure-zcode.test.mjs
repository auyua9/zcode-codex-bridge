import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MODEL_IDS,
  PROVIDER_ID,
  upsertProviderConfig,
} from '../scripts/configure-zcode.mjs';

test('adds the local provider without changing unrelated providers', () => {
  const document = {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [{ providerId: 'other', config: { keep: true } }],
      },
      modelConfigRules: { providerModelRules: [] },
    },
  };

  const updated = upsertProviderConfig(document, { apiKey: 'x'.repeat(64) });
  assert.deepEqual(updated.config.providerConfigRules.providerRules[0], {
    providerId: 'other',
    config: { keep: true },
  });
  const provider = updated.config.providerConfigRules.providerRules[1];
  assert.equal(provider.providerId, PROVIDER_ID);
  assert.equal(provider.config.access.apiKey, 'x'.repeat(64));
  assert.deepEqual(provider.config.personalModelIds, MODEL_IDS);
  assert.equal(updated.config.modelConfigRules.providerModelRules.length, 3);
});

test('updates idempotently and preserves unknown local fields', () => {
  const document = {
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: PROVIDER_ID,
          keep: 'provider-field',
          config: { keep: 'config-field', access: { keep: 'access-field' } },
        }, {
          providerId: PROVIDER_ID,
          duplicate: true,
          config: {},
        }],
      },
      modelConfigRules: {
        providerModelRules: [{
          providerId: PROVIDER_ID,
          modelId: MODEL_IDS[0],
          keep: 'model-field',
          config: { properties: { keep: 'property-field' } },
        }, {
          providerId: PROVIDER_ID,
          modelId: MODEL_IDS[0],
          duplicate: true,
          config: {},
        }],
      },
    },
  };

  upsertProviderConfig(document, { apiKey: 'a'.repeat(64) });
  upsertProviderConfig(document, { apiKey: 'b'.repeat(64) });
  const localProviders = document.config.providerConfigRules.providerRules
    .filter((rule) => rule.providerId === PROVIDER_ID);
  assert.equal(localProviders.length, 1);
  assert.equal(localProviders[0].keep, 'provider-field');
  assert.equal(localProviders[0].config.keep, 'config-field');
  assert.equal(localProviders[0].config.access.keep, 'access-field');
  assert.equal(localProviders[0].config.access.apiKey, 'b'.repeat(64));
  const localModels = document.config.modelConfigRules.providerModelRules
    .filter((rule) => rule.providerId === PROVIDER_ID);
  assert.equal(localModels.length, 3);
  assert.equal(localModels[0].keep, 'model-field');
  assert.equal(localModels[0].config.properties.keep, 'property-field');
});

test('rejects malformed documents and weak keys', () => {
  assert.throws(() => upsertProviderConfig(null, { apiKey: 'x'.repeat(64) }), /JSON object/);
  assert.throws(() => upsertProviderConfig({}, { apiKey: 'short' }), /too short/);
  assert.throws(() => upsertProviderConfig({
    config: {
      providerConfigRules: { providerRules: {} },
      modelConfigRules: { providerModelRules: [] },
    },
  }, { apiKey: 'x'.repeat(64) }), /must be an array/);
});
