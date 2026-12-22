import { setProvider } from '@flue/runtime';
import { resolveProviderCardEnv } from '../../../../core/models/env.js';
import { createOpenAICompatibleProvider } from '../../../../core/models/pi-provider.js';
import { goromboConnectProviderId } from '../../../../core/models/provider-ids.js';
import type { AgentModelCard } from '../../../../core/models/types.js';
import { goromboConnectCards } from '../../../../core/models/providers/gorombo-connect/cards/index.js';

export const goromboConnectDefaultChatBaseUrl = 'https://connect.gorombo.com/qwen/v1';

export function registerGoromboConnectProvider(
  env: Record<string, unknown> = process.env,
  cards: readonly AgentModelCard[] = goromboConnectCards,
): void {
  if (!cards.length) {
    return;
  }

  const resolvedEnv = resolveProviderCardEnv(cards, env);
  const apiKey = resolvedEnv.apiKey;
  if (!apiKey) {
    return;
  }

  setProvider(createOpenAICompatibleProvider({
    id: goromboConnectProviderId,
    name: 'Gorombo Connect',
    baseUrl: resolvedEnv.baseUrl ?? goromboConnectDefaultChatBaseUrl,
    apiKey,
    cards,
  }));
}