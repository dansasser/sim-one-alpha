import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from '@earendil-works/pi-ai';
import { brainStream } from '../core/models/pi-provider.js';

const model = { id: 'astra', api: 'openai-completions', provider: 'gorombo-brain' } as Model<Api>;
const trace = '11111111-2222-3333-4444-555555555555';

function run(content?: AssistantMessage['content'], failure = false) {
  return brainStream(model, observe => {
    observe({ status: 200, headers: { 'x-request-id': trace } });
    const input = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      model: model.id, provider: model.provider, api: model.api, role: 'assistant',
      content: content ?? [], timestamp: Date.now(), stopReason: 'stop',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    if (!content) input.end();
    else if (failure) input.push({ type: 'error', reason: 'error',
      error: { ...message, stopReason: 'error', errorMessage: 'terminal provider failure' } });
    else input.push({ type: 'done', reason: 'stop', message });
    return input;
  });
}

test('Brain fails closed for a blank, reasoning-only or unterminated result', async () => {
  for (const stream of [run([]), run([{ type: 'text', text: ' ' }]), run([{ type: 'thinking', thinking: 'internal' }]), run()]) {
    const result = await stream.result();
    assert.equal(result.stopReason, 'error');
    assert.ok(result.errorMessage?.includes(trace));
    assert.ok(!result.errorMessage?.includes('internal'));
  }
});

test('Brain preserves answers, delegated tools and terminal errors', async () => {
  assert.equal((await run([{ type: 'text', text: 'recovered' }]).result()).stopReason, 'stop');
  assert.equal((await run([{ type: 'toolCall', name: 'task', id: 'one', arguments: {} }]).result()).content[0].type, 'toolCall');
  assert.equal((await run([], true).result()).errorMessage, 'terminal provider failure');
});
