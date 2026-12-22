import type { Message, TranscriptContext } from '@earendil-works/pi-ai';
import { isDeepStrictEqual } from 'node:util';

export const READ_BLOCK = '[FLUE_READ_LOOP] Four consecutive identical reads without intervening work.';
const WARNING = 'This read has already returned the same contents. Use the result you have, choose a different range, make progress or report the blocker.';

// The timestamp changes on every SQLite lookup. Only ignore that field
// for an actual protocol bundle. A rule change must restart the count.
function comparableOutput(result: Extract<Message, { role: 'toolResult' }>) {
  if (result.toolName !== 'load_protocols' || result.isError) return result.content;
  return result.content.map(part => {
    if (part.type !== 'text') return part;
    try {
      const bundle = JSON.parse(part.text);
      if (bundle && Array.isArray(bundle.protocols)) {
        delete bundle.loadedAt;
        return bundle;
      }
    } catch { /* Keep unstructured output verbatim. */ }
    return part;
  });
}

// Look at completed call/result pairs, not text from an untrusted workspace.
// The transcript belongs to this request, so other jobs cannot affect the count.
export function unchangedReads(messages: readonly Message[]): number {
  let last: unknown;
  let count = 0;
  for (let i = messages.length - 1; i > 0 && count < 4; i -= 2) {
    const result = messages[i]!;
    const assistant = messages[i - 1]!;
    if (result.role !== 'toolResult' || !['coding_repo_read_file', 'load_protocols'].includes(result.toolName) || assistant.role !== 'assistant') break;
    const calls = assistant.content.filter(part => part.type === 'toolCall');
    const call = calls[0];
    if (calls.length !== 1 || !call || call.name !== result.toolName || call.id !== result.toolCallId) break;
    const current = { name: call.name, args: call.arguments, output: comparableOutput(result), failed: result.isError };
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
    const warning = last.toolName === 'load_protocols' && !last.isError
      ? 'Protocols are loaded for this event. Use the rules above and proceed to the requested task now. Do not repeat the lookup.'
      : WARNING;
    messages[messages.length - 1] = { ...last, content: [...last.content, { type: 'text', text: warning }] };
  }
  return { ...context, messages };
}
