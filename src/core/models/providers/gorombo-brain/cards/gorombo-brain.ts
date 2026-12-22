import { goromboBrainProviderId } from '../../../../../core/models/provider-ids.js';
import type { AgentModelCard } from '../../../../../core/models/types.js';

export const goromboBrainCard: AgentModelCard = {
  key: 'connect-brain-astra',
  providerId: goromboBrainProviderId,
  modelId: 'gpt-6.3-astra',
  specifier: `${goromboBrainProviderId}/gpt-6.3-astra`,
  displayName: 'Astra on Gorombo Connect Brain',
  description: 'Connect Brain profile used by the standalone Flue coding agent.',
  roles: ['agentic-chat', 'tool-use', 'coding'],
  capabilities: ['tools', 'thinking', 'coding', 'long-context', 'cloud'],
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  maxTokens: 16_384,
  enabled: true,
  env: {
    apiKey: 'GOROMBO_BRAIN_API_KEY',
    baseUrl: 'GOROMBO_BRAIN_BASE_URL',
  },
  source: {
    name: 'Flue coding agent Brain profile',
    checkedAt: '2026-12-22',
    notes: 'Context and generation budgets match the standalone agent configuration.',
  },
};
