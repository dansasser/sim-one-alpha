// Catalog lookups and CLI preflight need card metadata without loading the gateway transports.
export { providerContextWindow } from '../../core/models/card-limits.js';
export { codexBrainCard, codexBrainCards } from '../../core/models/providers/codex-brain/cards/index.js';
export { installedCodexAstraCard } from './providers/installed-codex/cards/index.js';
export { goromboBrainCard, goromboBrainCards } from '../../core/models/providers/gorombo-brain/cards/index.js';
export {
  goromboConnectCards,
  qwen435bA3b512kGoromboConnectCard,
} from '../../core/models/providers/gorombo-connect/cards/index.js';
export {
  deepseekV4ProCard,
  kimik27codeCard,
  minimaxM3Card,
  nomicEmbedTextCloudCard,
  ollamaCloudCards,
  qwen35Card,
} from '../../core/models/providers/ollama-cloud/cards/index.js';
export { nomicEmbedTextLocalCard, ollamaLocalCards } from '../../core/models/providers/ollama-local/cards/index.js';
export { allMiniLmL6V2OnnxCard, onnxLocalCards } from '../../core/models/providers/onnx-local/cards/index.js';
export { kimiK26RunpodCard, runpodCards } from '../../core/models/providers/runpod/cards/index.js';

import { codexBrainCards } from '../../core/models/providers/codex-brain/cards/index.js';
import { installedCodexAstraCard } from './providers/installed-codex/cards/index.js';
import { goromboBrainCards } from '../../core/models/providers/gorombo-brain/cards/index.js';
import { goromboConnectCards } from '../../core/models/providers/gorombo-connect/cards/index.js';
import { ollamaCloudCards } from '../../core/models/providers/ollama-cloud/cards/index.js';
import { ollamaLocalCards } from '../../core/models/providers/ollama-local/cards/index.js';
import { onnxLocalCards } from '../../core/models/providers/onnx-local/cards/index.js';
import { runpodCards } from '../../core/models/providers/runpod/cards/index.js';
import type { AgentModelCard } from '../../core/models/types.js';

export const allModelCards = [
  ...ollamaCloudCards,
  ...codexBrainCards,
  installedCodexAstraCard,
  ...goromboBrainCards,
  ...goromboConnectCards,
  ...ollamaLocalCards,
  ...onnxLocalCards,
  ...runpodCards,
] as const;

export function resolveModelCard(specifier: string): AgentModelCard | undefined {
  return allModelCards.find((card) => card.specifier === specifier);
}

export function modelSpecifierFromParts(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}
