import { installedCodexProviderId } from '../../../provider-ids.js';
import type { AgentModelCard } from '../../../types.js';

const modelId = 'gpt-6.3-astra';

export const installedCodexAstraCard: AgentModelCard = {
  key: 'installed-codex-astra',
  providerId: installedCodexProviderId,
  modelId,
  specifier: `${installedCodexProviderId}/${modelId}`,
  displayName: 'GPT-6.3 Astra via installed Codex (experimental)',
  description: 'Hosted Astra using the gateway owner’s signed-in Codex CLI and isolated app-server tools.',
  roles: ['agentic-chat', 'tool-use', 'coding'],
  capabilities: ['tools', 'thinking', 'coding', 'long-context', 'cloud'],
  // Application budgets for context planning. The installed client controls actual generation.
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  maxTokens: 16_384,
  enabled: true,
  source: {
    name: 'Codex App Server',
    url: 'https://learn.chatgpt.com/docs/app-server',
    checkedAt: '2026-12-27',
    notes: 'Requires isolatedDynamicTools and owner access to the requested model. Local client, hosted inference.',
  },
};
