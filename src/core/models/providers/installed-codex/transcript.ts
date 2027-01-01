import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
  type ToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { guardReads } from '../../read-progress.js';

// Only errors created at this boundary may appear in a provider response.
// Codex diagnostics and server messages can contain owner paths or prompt data.
export class CodexError extends Error {}

function text(content: string | { type: string; text?: string }[]): string {
  if (typeof content === 'string') return content;
  if (content.some(part => part.type !== 'text')) {
    throw new CodexError('Installed Codex Astra currently accepts text conversations only.');
  }
  return content.map(part => part.text).join('\n');
}

function message(role: 'user' | 'assistant' | 'developer', value: string) {
  const type = role === 'assistant' ? 'output_text' : 'input_text';
  return { type: 'message', role, content: [{ type, text: value }] };
}

// Codex accepts a named, standalone function output as the start of a fresh turn.
// Bind it to the Pi call in the transcript, without leaking private tool details.
function toolOutput(result: Extract<Message, { role: 'toolResult' }>, call?: ToolCall) {
  if (!call || call.name !== result.toolName) {
    throw new CodexError('Installed Codex could not match the tool result to its Flue request.');
  }
  return {
    name: call.name,
    output: JSON.stringify({
      callId: call.id, arguments: call.arguments, isError: result.isError, output: text(result.content),
    }),
  };
}

export function projectRequest(context: TranscriptContext, toolsEnabled: boolean) {
  const { messages } = guardReads(context);
  const tools = toolsEnabled ? getCurrentTools(messages) : [];
  const dynamicTools = tools.map(({ name, description, parameters }) => {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name) || /^(?:mcp$|mcp__|exec_command$|shell_command$)/.test(name)) {
      throw new CodexError('Installed Codex cannot represent an active Flue tool name safely.');
    }
    return { type: 'function', name, description, inputSchema: parameters, deferLoading: false };
  });
  const history: object[] = [];
  const instructions = getCurrentSystemPrompt(messages);
  if (instructions) history.push(message('developer', instructions));
  const turns = messages.filter(item => item.role !== 'system');
  const last = turns.pop();
  const calls = new Map<string, ToolCall>();
  for (const item of turns) {
    if (item.role === 'user') {
      history.push(message('user', text(item.content)));
    } else if (item.role === 'assistant') {
      for (const part of item.content) {
        if (part.type === 'toolCall') calls.set(part.id, part);
        if (part.type === 'text' && part.text) history.push(message('assistant', part.text));
      }
    } else {
      history.push({ type: 'function_call_output', ...toolOutput(item, calls.get(item.toolCallId)) });
      calls.delete(item.toolCallId);
    }
  }
  if (!last || last.role === 'assistant') {
    throw new CodexError('Installed Codex requires a user message or a completed Flue tool result.');
  }
  const turn = last.role === 'user'
    ? { input: [{ type: 'text', text: text(last.content) }] }
    : { input: [], toolOutput: toolOutput(last, calls.get(last.toolCallId)) };
  return { dynamicTools, history, turn };
}

export type CodexRequest = ReturnType<typeof projectRequest>;
