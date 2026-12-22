import { registerCodexBrainProvider } from '../../../core/models/providers/codex-brain/index.js';
import { registerGoromboBrainProvider } from '../../../core/models/providers/gorombo-brain/index.js';
import { registerGoromboConnectProvider } from '../../../core/models/providers/gorombo-connect/index.js';
import { registerOllamaCloudProvider } from '../../../core/models/providers/ollama-cloud/index.js';
import { registerOllamaLocalProvider } from '../../../core/models/providers/ollama-local/index.js';
import { registerRunpodProvider } from '../../../core/models/providers/runpod/index.js';

export function configureModelProviders(env: Record<string, unknown> = process.env): void {
  registerOllamaCloudProvider(env);
  registerCodexBrainProvider(env);
  registerGoromboBrainProvider(env);
  registerGoromboConnectProvider(env);
  registerOllamaLocalProvider(env);
  registerRunpodProvider(env);
}
