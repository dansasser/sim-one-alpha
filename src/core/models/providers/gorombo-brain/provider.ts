import { setProvider } from '@flue/runtime';
import { resolveProviderCardEnv } from '../../../../core/models/env.js';
import { createOpenAICompatibleProvider } from '../../../../core/models/pi-provider.js';
import { goromboBrainProviderId } from '../../../../core/models/provider-ids.js';
import type { AgentModelCard } from '../../../../core/models/types.js';
import { goromboBrainCards } from '../../../../core/models/providers/gorombo-brain/cards/index.js';

export function registerGoromboBrainProvider(
  env: Record<string, unknown> = process.env,
  cards: readonly AgentModelCard[] = goromboBrainCards,
): void {
  if (!cards.length) return;
  const resolvedEnv = resolveProviderCardEnv(cards, env);
  if (!resolvedEnv.apiKey) {
    return;
  }

  setProvider(createOpenAICompatibleProvider({
    id: goromboBrainProviderId,
    name: 'Gorombo Connect Brain',
    baseUrl: resolvedEnv.baseUrl ?? 'https://connect.gorombo.com/brain/v1',
    apiKey: resolvedEnv.apiKey,
    cards,
  }));
}
