import type { Message, TranscriptContext } from '@earendil-works/pi-ai';
import { isDeepStrictEqual } from 'node:util';

export const READ_BLOCK = '[FLUE_READ_LOOP] Four consecutive identical reads without intervening work.';
const WARNING = 'This read has already returned the same contents. Use the result you have, choose a different range, make progress or report the blocker.';

// Look at completed call/result pairs, not text from an untrusted workspace.
// The transcript belongs to this request, so other jobs cannot affect the count.
export function unchangedReads(messages: readonly Message[]): number {
  let last: unknown;
  let count = 0;
  for (let i = messages.length - 1; i > 0 && count < 4; i -= 2) {
    const result = messages[i]!;
    const assistant = messages[i - 1]!;
    if (result.role !== 'toolResult' || result.toolName !== 'coding_repo_read_file' || assistant.role !== 'assistant') break;
    const calls = assistant.content.filter(part => part.type === 'toolCall');
    const call = calls[0];
    if (calls.length !== 1 || !call || call.name !== 'coding_repo_read_file' || call.id !== result.toolCallId) break;
    const current = { args: call.arguments, output: result.content, failed: result.isError };
    if (count && !isDeepStrictEqual(current, last)) break;
    last = current;
    count++;
  }
  return count;
}

export function guardReads(context: TranscriptContext): TranscriptContext {
  const count = unchangedReads(context.messages);
  if (count >= 4) throw new Error(READ_BLOCK);
  if (count < 2) return context;
  const messages = context.messages.slice();
  const last = messages.at(-1);
  if (last?.role === 'toolResult') {
    messages[messages.length - 1] = { ...last, content: [...last.content, { type: 'text', text: WARNING }] };
  }
  return { ...context, messages };
}
