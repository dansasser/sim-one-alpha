import {
  createProvider,
  lazyStream,
  type AssistantMessageEvent,
  type Api,
  type AssistantMessageEventStream,
  type ProviderResponse,
  type Model,
  type Provider,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { goromboBrainProviderId, goromboConnectProviderId } from './provider-ids.js';
import { guardReads } from './read-progress.js';
import { providerContextWindow } from './card-limits.js';
import type { AgentModelCard } from './types.js';

const unknownCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;

export function createOpenAICompatibleProvider(options: {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  cards: readonly AgentModelCard[];
}): Provider<'openai-completions'> {
  const api = openAICompletionsApi();
  const brain = options.id === goromboBrainProviderId;
  return createProvider({
    id: options.id,
    name: options.name,
    baseUrl: options.baseUrl,
    auth: {
      apiKey: {
        name: `${options.name} API key`,
        resolve: async () => ({
          auth: { apiKey: options.apiKey },
          source: 'SIM-ONE runtime configuration',
        }),
      },
    },
    models: options.cards.map((card) => agentModelCardToPiModel(card, options.baseUrl)),
    api: {
      stream: (model, context, opts) => brain
        ? brainStream(model, observe => api.stream(model, guardReads(context), {
            ...opts, onResponse: (res, m) => { observe(res); return opts?.onResponse?.(res, m); },
          }))
        : api.stream(model, guardReads(context), opts),
      streamSimple: (model, context, opts) => brain
        ? brainStream(model, observe => api.streamSimple(model, guardReads(context), {
            ...opts, onResponse: (res, m) => { observe(res); return opts?.onResponse?.(res, m); },
          }))
        : api.streamSimple(model, guardReads(context), opts),
    },
  });
}

export function agentModelCardToPiModel(
  card: AgentModelCard,
  baseUrl: string,
): Model<'openai-completions'> {
  return {
    id: card.modelId,
    name: card.displayName,
    api: 'openai-completions',
    provider: card.providerId,
    baseUrl,
    ...((card.providerId === goromboBrainProviderId || card.providerId === goromboConnectProviderId)
      ? { compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: 'openai-nosession' as const } }
      : {}),
    reasoning: card.capabilities.includes('thinking'),
    input: card.capabilities.includes('vision') ? ['text', 'image'] : ['text'],
    cost: unknownCost,
    contextWindow: providerContextWindow(card),
    maxTokens: card.maxOutputTokens,
  };
}

// App-server owns backoff. Never replay a generation or its tool side effects here.
export function brainStream(
  model: Model<Api>,
  start: (observe: (response: ProviderResponse) => void) => AssistantMessageEventStream,
): AssistantMessageEventStream {
  let request = 'unavailable';
  let status = 0;
  const started = Date.now();
  const source = start(response => {
    status = response.status;
    const id = response.headers['x-request-id'];
    if (id && /^[a-f0-9-]{36}$/i.test(id)) request = id;
  });
  async function* checked(): AsyncGenerator<AssistantMessageEvent> {
    for await (const event of source) {
      if (event.type === 'done' || event.type === 'error') {
        const message = event.type === 'done' ? event.message : event.error;
        const usable = message.content.some(part =>
          (part.type === 'toolCall' && part.name.trim()) ||
          (part.type === 'text' && part.text.trim()));
        const empty = event.type === 'done' && !usable;
        const result = empty ? 'empty_response' : message.stopReason;
        console.error('[brain] request=%s http=%d result=%s elapsedMs=%d',
          request, status, result, Date.now() - started);
        if (empty) {
          yield { type: 'error', reason: 'error', error: {
            ...message, stopReason: 'error',
            errorMessage: 'Connect Brain returned no text or tool call. Request ' + request,
          } };
          return;
        }
        yield event;
        return;
      }
      yield event;
    }
    throw new Error('Connect Brain stream ended without a result. Request ' + request);
  }
  return lazyStream(model, async () => checked());
}
