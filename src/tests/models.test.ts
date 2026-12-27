import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { codexBrainCard, deepseekV4ProCard, kimiK26RunpodCard, kimik27codeCard, minimaxM3Card, qwen35Card, qwen435bA3b512kGoromboConnectCard, resolveModelCard } from '../core/models/catalog.js';
import { configureRuntimeModels, createModelRegistry, selectModelCardForRole } from '../core/models/index.js';
import { agentModelCardToPiModel, createOpenAICompatibleProvider } from '../core/models/pi-provider.js';
import { registerGoromboConnectProvider } from '../core/models/providers/gorombo-connect/index.js';
import { registerOllamaCloudProvider } from '../core/models/providers/ollama-cloud/index.js';
import { resolveOllamaLocalProviderRegistration } from '../core/models/providers/ollama-local/index.js';
import { registerRunpodProvider } from '../core/models/providers/runpod/index.js';
import { createDefaultWebSearchProvider } from '../engine/rag/providers.js';

test('an unconfigured owner is never assigned a provider from available credentials', () => {
  assert.throws(() => configureRuntimeModels({
    OLLAMA_API_KEY: 'fixture', RUNPOD_API_KEY: 'fixture', GOROMBO_BRAIN_API_KEY: 'fixture',
  }, { config: { version: 1, models: { primary: null } } }), /models list.*models select/);
});

test('an explicit Ollama card needs just one Ollama key and keeps keyless search', () => {
  const template = parseEnv(readFileSync('sim-one.config.example', 'utf8'));
  assert.equal(createDefaultWebSearchProvider(template).name, 'duckduckgo');
  assert.equal(template.GOROMBO_WEB_SEARCH_FALLBACK, 'none');
  for (const key of ['OLLAMA_API_KEY', 'OLLAMA_CLOUD_API_KEY']) {
    const env = { ...template, [key]: 'fixture' };
    const registry = configureRuntimeModels(env, { config: { version: 1, models: { primary: 'minimax-m3-cloud' } } });
    assert.deepEqual(registry.modelCandidates.map(card => card.key), ['minimax-m3-cloud']);
    assert.equal(createDefaultWebSearchProvider(env).name, 'duckduckgo');
  }
});

test('an owner-selected public card controls chat and coding even with stale private keys', () => {
  const registry = configureRuntimeModels({
    RUNPOD_API_KEY: 'fixture',
    GOROMBO_BRAIN_API_KEY: 'unused',
    GOROMBO_CONNECT_API_KEY: 'unused',
  }, {
    config: { version: 1, models: { primary: 'kimi-k2-6-runpod' } },
  });
  for (const role of ['agentic-chat', 'tool-use', 'coding'] as const) {
    assert.equal(selectModelCardForRole(registry, role).key, 'kimi-k2-6-runpod');
  }
  assert.throws(() => selectModelCardForRole(registry, 'memory-synthesis'), /No model card/);
  assert.ok(selectModelCardForRole(registry, 'embedding').roles.includes('embedding'));
});

test('unknown chat model diagnostics do not suggest private routes or embedding cards', () => {
  assert.throws(() => configureRuntimeModels({}, {
    config: { version: 1, models: { primary: 'missing' } },
  }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /minimax-m3-cloud/);
    assert.match(error.message, /kimi-k2-6-runpod/);
    assert.doesNotMatch(error.message, /connect-brain|gorombo-connect|embed-text/);
    return true;
  });
});

test('model registry defaults agentic chat to MiniMax M3', () => {
  const registry = createModelRegistry({
    OLLAMA_API_KEY: 'test-key',
  }, undefined, {
    config: {
      version: 1,
      models: {
        primary: 'minimax-m3-cloud',
        backup: 'deepseek-v4-pro-cloud',
      },
    },
  });

  assert.equal(registry.selectedModelCard.key, 'minimax-m3-cloud');
  assert.equal(registry.selectedModelCard.specifier, 'ollama-cloud/minimax-m3');
  assert.equal(registry.backupModelCard?.key, 'deepseek-v4-pro-cloud');
  assert.deepEqual(registry.modelCandidates.map((card) => card.key), ['minimax-m3-cloud', 'deepseek-v4-pro-cloud']);
  assert.equal(selectModelCardForRole(registry, 'agentic-chat').specifier, 'ollama-cloud/minimax-m3');
});

test('model registry selects DeepSeek by config model card key', () => {
  const registry = createModelRegistry({
    OLLAMA_API_KEY: 'test-key',
  }, undefined, {
    config: {
      version: 1,
      models: {
        primary: 'deepseek-v4-pro-cloud',
      },
    },
  });

  assert.equal(registry.selectedModelCard.key, 'deepseek-v4-pro-cloud');
  assert.equal(registry.selectedModelCard.specifier, 'ollama-cloud/deepseek-v4-pro');
});

test('MiniMax M3 card tracks advertised and operational context limits', () => {
  assert.equal(minimaxM3Card.specifier, 'ollama-cloud/minimax-m3');
  assert.deepEqual(minimaxM3Card.env?.apiKey, ['OLLAMA_API_KEY', 'OLLAMA_CLOUD_API_KEY']);
  assert.equal(minimaxM3Card.env?.baseUrl, 'OLLAMA_CLOUD_BASE_URL');
  assert.equal(minimaxM3Card.contextWindow, 1_000_000);
  assert.equal(minimaxM3Card.guaranteedContextWindow, 512_000);
  assert.equal(minimaxM3Card.providerReportedContextWindow, 524_288);
  assert.equal(minimaxM3Card.maxOutputTokens, 131_072);
});

test('latest DeepSeek card tracks cloud context limits', () => {
  assert.equal(deepseekV4ProCard.specifier, 'ollama-cloud/deepseek-v4-pro');
  assert.deepEqual(deepseekV4ProCard.env?.apiKey, ['OLLAMA_API_KEY', 'OLLAMA_CLOUD_API_KEY']);
  assert.equal(deepseekV4ProCard.contextWindow, 1_048_576);
  assert.equal(deepseekV4ProCard.maxOutputTokens, 1_048_576);
});

test('Kimi K2.7 Code card tracks advertised and Ollama-reported context limits', () => {
  assert.equal(kimik27codeCard.specifier, 'ollama-cloud/kimi-k2.7-code:cloud');
  assert.deepEqual(kimik27codeCard.env?.apiKey, ['OLLAMA_API_KEY', 'OLLAMA_CLOUD_API_KEY']);
  assert.equal(kimik27codeCard.env?.baseUrl, 'OLLAMA_CLOUD_BASE_URL');
  assert.equal(kimik27codeCard.contextWindow, 1_000_000);
  assert.equal(kimik27codeCard.guaranteedContextWindow, 256_000);
  assert.equal(kimik27codeCard.providerReportedContextWindow, 262_144);
  assert.equal(kimik27codeCard.maxOutputTokens, 32_768);
  assert.equal(kimik27codeCard.maxTokens, 32_768);
});

test('RunPod Kimi K2.6 card uses the dedicated OpenAI-compatible chat provider', () => {
  assert.equal(kimiK26RunpodCard.key, 'kimi-k2-6-runpod');
  assert.equal(kimiK26RunpodCard.specifier, 'runpod/kimi-k2.6');
  assert.equal(kimiK26RunpodCard.env?.apiKey, 'RUNPOD_API_KEY');
  assert.equal(kimiK26RunpodCard.env?.baseUrl, 'RUNPOD_CHAT_BASE_URL');
  assert.equal(kimiK26RunpodCard.contextWindow, 262_144);
  assert.equal(kimiK26RunpodCard.maxOutputTokens, 32_768);
});

test('Astra and Qwen use separate Connect routes and credentials', () => {
  const primary = 'connect-brain-astra';
  const backup = 'qwen4-35b-a3b-512k-gorombo-connect';
  const config = { version: 1 as const, models: { primary, backup } };
  const brain = { GOROMBO_BRAIN_API_KEY: 'brain-test' };
  const qwen = { GOROMBO_CONNECT_API_KEY: 'qwen-test' };
  assert.throws(() => configureRuntimeModels(qwen, { config }), /GOROMBO_BRAIN_API_KEY/);
  assert.throws(() => configureRuntimeModels(brain, { config }), /GOROMBO_CONNECT_API_KEY/);
  const registry = configureRuntimeModels({ ...brain, ...qwen }, { config });
  assert.equal(registry.selectedModelCard.specifier, 'gorombo-brain/gpt-6.3-astra');
  assert.equal(registry.backupModelCard?.key, backup);
  assert.equal(resolveModelCard('gorombo-brain/gpt-6.3-astra')?.env?.baseUrl, 'GOROMBO_BRAIN_BASE_URL');
});

test('Gorombo Connect Qwen card binds the goal-graph coding core model route (D13)', () => {
  assert.equal(qwen435bA3b512kGoromboConnectCard.key, 'qwen4-35b-a3b-512k-gorombo-connect');
  assert.equal(qwen435bA3b512kGoromboConnectCard.providerId, 'gorombo-connect');
  assert.equal(qwen435bA3b512kGoromboConnectCard.modelId, 'qwen4-35b-a3b-512k');
  assert.equal(qwen435bA3b512kGoromboConnectCard.specifier, 'gorombo-connect/qwen4-35b-a3b-512k');
  assert.equal(qwen435bA3b512kGoromboConnectCard.env?.apiKey, 'GOROMBO_CONNECT_API_KEY');
  assert.equal(qwen435bA3b512kGoromboConnectCard.env?.baseUrl, 'GOROMBO_CONNECT_BASE_URL');
  assert.equal(qwen435bA3b512kGoromboConnectCard.contextWindow, 512_000);
  assert.equal(qwen435bA3b512kGoromboConnectCard.maxOutputTokens, 16_384);
  assert.ok(qwen435bA3b512kGoromboConnectCard.roles.includes('coding'));
  assert.ok(qwen435bA3b512kGoromboConnectCard.capabilities.includes('tools'));
  assert.ok(qwen435bA3b512kGoromboConnectCard.capabilities.includes('long-context'));
});

test('model registry selects the Gorombo Connect Qwen card by config model card key', () => {
  const registry = configureRuntimeModels({
    GOROMBO_CONNECT_API_KEY: 'test-key',
  }, {
    config: {
      version: 1,
      models: {
        primary: 'qwen4-35b-a3b-512k-gorombo-connect',
      },
    },
  });

  assert.equal(registry.selectedModelCard.key, 'qwen4-35b-a3b-512k-gorombo-connect');
  assert.equal(registry.selectedModelCard.specifier, 'gorombo-connect/qwen4-35b-a3b-512k');
});

test('runtime config requires the Gorombo Connect key when the card is selected', () => {
  assert.throws(
    () => configureRuntimeModels({}, {
      config: {
        version: 1,
        models: {
          primary: 'qwen4-35b-a3b-512k-gorombo-connect',
        },
      },
    }),
    /GOROMBO_CONNECT_API_KEY is required for Gorombo Connect model cards/,
  );
});

test('Gorombo Connect provider registration tolerates an empty card list', () => {
  assert.doesNotThrow(() => registerGoromboConnectProvider({ GOROMBO_CONNECT_API_KEY: 'test-key' }, []));
});

test('model registry selects RunPod Kimi K2.6 by config model card key', () => {
  const registry = configureRuntimeModels({
    RUNPOD_API_KEY: 'test-key',
  }, {
    config: {
      version: 1,
      models: {
        primary: 'kimi-k2-6-runpod',
      },
    },
  });

  assert.equal(registry.selectedModelCard.key, 'kimi-k2-6-runpod');
  assert.equal(registry.selectedModelCard.specifier, 'runpod/kimi-k2.6');
});

test('runtime config requires the RunPod key when the RunPod card is selected', () => {
  assert.throws(
    () => configureRuntimeModels({}, {
      config: {
        version: 1,
        models: {
          primary: 'kimi-k2-6-runpod',
        },
      },
    }),
    /RUNPOD_API_KEY is required for RunPod model cards/,
  );
});

test('Qwen 3.5 card tracks cloud context limits', () => {
  assert.equal(qwen35Card.specifier, 'ollama-cloud/qwen3.5:397b');
  assert.deepEqual(qwen35Card.env?.apiKey, ['OLLAMA_API_KEY', 'OLLAMA_CLOUD_API_KEY']);
  assert.equal(qwen35Card.contextWindow, 262_144);
  assert.equal(qwen35Card.maxOutputTokens, 65_536);
});

test('runtime model config must use model card keys and cannot bypass cards', () => {
  const registry = createModelRegistry({
    OLLAMA_API_KEY: 'test-key',
  }, undefined, {
    config: {
      version: 1,
      models: {
        primary: 'qwen3-5-cloud',
      },
    },
  });

  assert.equal(registry.selectedModelCard.key, 'qwen3-5-cloud');
  assert.equal(registry.selectedModelCard.specifier, 'ollama-cloud/qwen3.5:397b');

  assert.throws(
    () =>
      createModelRegistry({
        OLLAMA_API_KEY: 'test-key',
      }, undefined, {
        config: {
          version: 1,
          models: {
            primary: 'ollama-cloud/minimax-m3',
          },
        },
      }),
    /No model card named "ollama-cloud\/minimax-m3" is configured for models.primary/,
  );
});

test('model choice env vars are rejected in favor of the runtime config file', () => {
  assert.throws(
    () =>
      createModelRegistry({
        OLLAMA_API_KEY: 'test-key',
        GOROMBO_MODEL: 'qwen3-5-cloud',
      }, undefined, {
        config: {
          version: 1,
          models: {
            primary: 'minimax-m3-cloud',
          },
        },
      }),
    /GOROMBO_MODEL is no longer supported/,
  );
});

test('backup model card must be different from primary', () => {
  assert.throws(
    () =>
      createModelRegistry({
        OLLAMA_API_KEY: 'test-key',
      }, undefined, {
        config: {
          version: 1,
          models: {
            primary: 'minimax-m3-cloud',
            backup: 'minimax-m3-cloud',
          },
        },
      }),
    /models.backup must be different from models.primary/,
  );
});

test('model registry includes Codex Brain as a separate non-Ollama provider card', () => {
  const registry = createModelRegistry({
    OLLAMA_API_KEY: 'test-key',
    CODEX_BRAIN_LOCAL_API_KEY: 'test-key',
    CODEX_BRAIN_LOCAL_API_URL: 'https://dt1.example.test/v1',
  });

  assert.equal(registry.byKey.get('codex-brain')?.specifier, 'codex-brain/gpt-5.5');
  assert.equal(codexBrainCard.providerId, 'codex-brain');
  assert.equal(codexBrainCard.modelId, 'gpt-5.5');
  assert.equal(codexBrainCard.env?.apiKey, 'CODEX_BRAIN_LOCAL_API_KEY');
  assert.equal(codexBrainCard.env?.baseUrl, 'CODEX_BRAIN_LOCAL_API_URL');
  assert.match(codexBrainCard.source?.notes ?? '', /\/v1\/models returns gpt-5\.5/);
  assert.match(codexBrainCard.source?.notes ?? '', /\/v1\/chat\/completions/);
  assert.doesNotMatch(codexBrainCard.source?.notes ?? '', /Override this card|DT1 exposes|metadata is confirmed/);
});

test('runtime config requires an API key for Ollama Cloud model cards', () => {
  assert.throws(() => configureRuntimeModels({}), /OLLAMA_API_KEY or OLLAMA_CLOUD_API_KEY is required/);
});

test('runtime config requires Codex Brain endpoint values when Codex Brain is selected', () => {
  assert.throws(
    () =>
      configureRuntimeModels({
        OLLAMA_API_KEY: 'test-key',
      }, {
        config: {
          version: 1,
          models: {
            primary: 'codex-brain',
          },
        },
      }),
    /CODEX_BRAIN_LOCAL_API_KEY and CODEX_BRAIN_LOCAL_API_URL are required/,
  );

  const registry = configureRuntimeModels({
    OLLAMA_API_KEY: 'test-key',
    CODEX_BRAIN_LOCAL_API_KEY: 'test-key',
    CODEX_BRAIN_LOCAL_API_URL: 'https://dt1.example.test/v1',
  }, {
    config: {
      version: 1,
      models: {
        primary: 'codex-brain',
      },
    },
  });

  assert.equal(registry.selectedModelCard.specifier, 'codex-brain/gpt-5.5');
});

test('model cards can be resolved from Flue specifier', () => {
  assert.equal(resolveModelCard('ollama-cloud/minimax-m3')?.key, 'minimax-m3-cloud');
  assert.equal(resolveModelCard('ollama-cloud/deepseek-v4-pro')?.key, 'deepseek-v4-pro-cloud');
  assert.equal(resolveModelCard('ollama-cloud/qwen3.5:397b')?.key, 'qwen3-5-cloud');
  assert.equal(resolveModelCard('runpod/kimi-k2.6')?.key, 'kimi-k2-6-runpod');
  assert.equal(resolveModelCard('codex-brain/gpt-5.5')?.key, 'codex-brain');
  assert.equal(resolveModelCard('gorombo-connect/qwen4-35b-a3b-512k')?.key, 'qwen4-35b-a3b-512k-gorombo-connect');
});

test('unknown model specifier returns undefined', () => {
  assert.equal(resolveModelCard('unknown/model'), undefined);
});

test('Ollama Local provider registration includes bundled cards by default', () => {
  const registration = resolveOllamaLocalProviderRegistration({
    OLLAMA_LOCAL_BASE_URL: 'http://localhost:11435/v1',
    OLLAMA_LOCAL_API_KEY: 'local-key',
  });

  assert.equal(registration?.baseUrl, 'http://localhost:11435/v1');
  assert.equal(registration?.apiKey, 'local-key');
  assert.deepEqual(Object.keys(registration?.models ?? {}), ['nomic-embed-text']);
  assert.equal(registration?.maxTokens, 768);
});

test('Ollama Cloud provider registration tolerates an empty card list', () => {
  assert.doesNotThrow(() => registerOllamaCloudProvider({ OLLAMA_API_KEY: 'test-key' }, []));
});

test('RunPod provider registration tolerates an empty card list', () => {
  assert.doesNotThrow(() => registerRunpodProvider({ RUNPOD_API_KEY: 'test-key' }, []));
});

test('Pi provider mapping preserves SIM-ONE model-card limits and capabilities', () => {
  const model = agentModelCardToPiModel(kimik27codeCard, 'https://example.test/v1');

  assert.equal(model.id, kimik27codeCard.modelId);
  assert.equal(model.provider, kimik27codeCard.providerId);
  assert.equal(model.baseUrl, 'https://example.test/v1');
  assert.equal(model.contextWindow, kimik27codeCard.providerReportedContextWindow);
  assert.equal(model.maxTokens, kimik27codeCard.maxOutputTokens);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.input, ['text', 'image']);
});

test('custom Pi provider resolves runtime credentials and declares card models', async () => {
  const provider = createOpenAICompatibleProvider({
    id: 'test-provider',
    name: 'Test Provider',
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    cards: [kimiK26RunpodCard],
  });

  assert.equal(provider.id, 'test-provider');
  assert.deepEqual(provider.getModels().map((model) => model.id), [kimiK26RunpodCard.modelId]);
  assert.deepEqual(
    await provider.auth.apiKey?.resolve({
      signal: new AbortController().signal,
      ctx: {
        env: async () => undefined,
        fileExists: async () => false,
      },
    }),
    {
      auth: { apiKey: 'test-key' },
      source: 'SIM-ONE runtime configuration',
    },
  );
});
