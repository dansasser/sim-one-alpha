import { setProvider } from '@flue/runtime';
import {
  createAssistantMessageEventStream, createProvider,
  type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext,
} from '@earendil-works/pi-ai';
import { READ_BLOCK } from '../../read-progress.js';
import { installedCodexAstraCard as card } from './cards/index.js';
import { runCodex } from './protocol.js';
import { CodexError, projectRequest } from './transcript.js';
import { launchCodex, type CodexTransport } from './transport.js';

const api = 'installed-codex-app-server';
const limits = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const astra: Model<typeof api> = {
  api, id: card.modelId, name: card.displayName, provider: card.providerId, baseUrl: 'stdio://',
  reasoning: true, input: ['text'], cost: limits, contextWindow: card.contextWindow, maxTokens: card.maxOutputTokens,
};

export function createInstalledCodexProvider(start: () => CodexTransport = launchCodex) {
  function stream(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions = {}) {
    const output = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: 'assistant', api, model: card.modelId, provider: card.providerId, timestamp: Date.now(),
      content: [], stopReason: 'pending',
      usage: { ...limits, totalTokens: 0, cost: { ...limits, total: 0 } },
    };
    async function generate() {
      if (model.id !== card.modelId || model.provider !== card.providerId || model.api !== api) {
        throw new CodexError('Incorrect model or provider for the installed Codex Astra card.');
      }
      const request = projectRequest(context, options.toolChoice !== 'none');
      output.push({ type: 'start', partial: message });
      const result = await runCodex(start, request, options);
      options.signal?.throwIfAborted();
      message.usage = result.usage;
      if (result.calls.length) {
        for (const call of result.calls) {
          const contentIndex = message.content.push(call) - 1;
          output.push({ type: 'toolcall_start', contentIndex, partial: message });
          output.push({ type: 'toolcall_end', contentIndex, toolCall: call, partial: message });
        }
        message.stopReason = 'toolUse';
      } else {
        const block = { type: 'text' as const, text: '' };
        message.content.push(block);
        output.push({ type: 'text_start', contentIndex: 0, partial: message });
        block.text = result.text;
        output.push({ type: 'text_delta', contentIndex: 0, delta: result.text, partial: message });
        output.push({ type: 'text_end', contentIndex: 0, content: result.text, partial: message });
        message.stopReason = 'stop';
      }
      output.push({ type: 'done', reason: message.stopReason, message });
    }
    void generate().catch(error => {
      message.stopReason = options.signal?.aborted ? 'aborted' : 'error';
      message.errorMessage = options.signal?.aborted ? 'Installed Codex cancelled.'
        : error instanceof CodexError || (error instanceof Error && error.message === READ_BLOCK)
          ? error.message : 'Installed Codex communication failed. Check the gateway CLI and owner sign-in.';
      output.push({ type: 'error', reason: message.stopReason, error: message });
    });
    return output;
  }

  return createProvider<typeof api>({
    id: card.providerId, name: 'Installed Codex', models: [astra],
    auth: {
      // Ambient, keyless Pi resolution. account/read checks the actual Codex login per request.
      apiKey: { name: 'Codex-managed sign-in', resolve: async () => ({ auth: {}, source: 'Installed Codex' }) },
    },
    api: { stream, streamSimple: stream },
  });
}

export function registerInstalledCodexProvider(): void {
  setProvider(createInstalledCodexProvider());
}
