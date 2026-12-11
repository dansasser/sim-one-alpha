import { goromboConnectProviderId } from '../../../../../core/models/provider-ids.js';
import type { AgentModelCard } from '../../../../../core/models/types.js';

export const qwen435bA3b512kGoromboConnectCard: AgentModelCard = {
  key: 'qwen4-35b-a3b-512k-gorombo-connect',
  providerId: goromboConnectProviderId,
  modelId: 'qwen4-35b-a3b-512k',
  specifier: `${goromboConnectProviderId}/qwen4-35b-a3b-512k`,
  displayName: 'Qwen4 35B-A3B 512k on Gorombo Connect',
  description:
    'Gorombo Connect-hosted Qwen4 35B-A3B with a 512k context window; the goal-graph coding core model route.',
  roles: ['agentic-chat', 'tool-use', 'coding'],
  capabilities: ['tools', 'coding', 'long-context', 'cloud'],
  contextWindow: 512_000,
  providerReportedContextWindow: 512_000,
  maxOutputTokens: 16_384,
  maxTokens: 16_384,
  enabled: true,
  env: {
    apiKey: 'GOROMBO_CONNECT_API_KEY',
    baseUrl: 'GOROMBO_CONNECT_BASE_URL',
  },
  source: {
    name: 'Gorombo Connect Qwen endpoint reference',
    url: 'https://connect.gorombo.com',
    checkedAt: '2026-12-11',
    notes:
      'Gorombo Connect serves qwen4-35b-a3b-512k through an OpenAI-compatible endpoint. The 512k context window and 16384-token output limit are the owner-declared route limits from the D13 decision record.',
  },
};