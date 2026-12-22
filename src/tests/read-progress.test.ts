import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, TranscriptContext } from '@earendil-works/pi-ai';
import { guardReads, unchangedReads } from '../core/models/read-progress.js';

function pair(id: string, name = 'load_protocols', value = 'same'): Message[] {
  const args: Record<string, string> = name === 'load_protocols' ? { eventId: 'event' } : { path: 'sum.js' };
  const text = name === 'load_protocols'
    ? JSON.stringify({ eventId: 'event', protocols: [value], loadedAt: id })
    : value;
  return [
    {
      role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }],
      api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'toolUse', timestamp: 0,
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    { role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: 0 },
  ];
}

test('protocol reads ignore fresh timestamps but respect new directives', () => {
  const messages = [...pair('1'), ...pair('2')];
  const warned = guardReads({ messages } as TranscriptContext);
  assert.match(JSON.stringify(warned.messages.at(-1)), /Protocols are loaded/);
  assert.doesNotMatch(JSON.stringify(messages), /Protocols are loaded/);
  assert.equal(unchangedReads([...messages, ...pair('3', 'load_protocols', 'new')]), 1);
  assert.throws(() => guardReads({ messages: [...messages, ...pair('3'), ...pair('4')] } as TranscriptContext), /FLUE_READ_LOOP/);
});

test('file read guard restarts after a real edit, different content or a different tool', () => {
  const read = (id: string, text?: string) => pair(id, 'coding_repo_read_file', text);
  const messages = [...read('1'), ...read('2'), ...read('3')];
  assert.equal(unchangedReads(messages), 3);
  assert.equal(unchangedReads([...messages, ...read('4', 'changed')]), 1);
  assert.equal(unchangedReads([...messages, ...pair('4', 'coding_repo_apply_exact_edit'), ...read('5')]), 1);
  assert.equal(unchangedReads([...messages, ...pair('4', 'run_checks')]), 0);
  assert.throws(() => guardReads({ messages: [...messages, ...read('4')] } as TranscriptContext), /FLUE_READ_LOOP/);
});
