import type { SimpleStreamOptions, ToolCall, Usage } from '@earendil-works/pi-ai';
import { installedCodexAstraCard as card } from './cards/index.js';
import { CodexError, type CodexRequest } from './transcript.js';
import type { CodexTransport } from './transport.js';

type Fields = Record<string, unknown>;
type Method = 'initialize' | 'account/read' | 'model/list' | 'thread/start' |
  'thread/inject_items' | 'turn/start' | 'turn/interrupt';

const failures: Record<Method, string> = {
  initialize: 'A compatible Codex app-server is required on the gateway PATH.',
  'account/read': 'Check Codex sign-in under the gateway owner account.',
  'model/list': 'Installed Codex could not verify access to the requested model catalog.',
  'thread/start': 'Installed Codex rejected isolated dynamic tools. Check the CLI version, model and managed policy.',
  'thread/inject_items': 'Installed Codex rejected the current SIM-ONE conversation context.',
  'turn/start': 'Installed Codex could not start GPT-6.3 Astra. Check owner access and limits.',
  'turn/interrupt': 'Installed Codex could not stop at the Flue tool boundary.',
};

function fields(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new CodexError('Codex omitted an operation identifier.');
  return value;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function usageFrom(value?: Fields): Usage {
  const cacheRead = count(value?.cachedInputTokens);
  return {
    input: Math.max(0, count(value?.inputTokens) - cacheRead), output: count(value?.outputTokens),
    cacheRead, cacheWrite: count(value?.cacheWriteInputTokens), totalTokens: count(value?.totalTokens),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function proposal(params: Fields, request: CodexRequest, calls: ToolCall[]): ToolCall {
  const id = requiredId(params.callId);
  const name = requiredId(params.tool);
  if (params.namespace != null || !request.dynamicTools.some(tool => tool.name === name) ||
      !fields(params.arguments) || calls.some(call => call.id === id)) {
    throw new CodexError('Installed Codex proposed an invalid, repeated or unauthorized tool call.');
  }
  return { type: 'toolCall', id, name, arguments: params.arguments as ToolCall['arguments'] };
}

export interface CodexResult {
  text: string;
  calls: ToolCall[];
  usage: Usage;
}

// Only one RPC is outstanding at a time. A new transport has no previous
// SIM-ONE state. The Codex child never receives a tool result on a live RPC.
async function exchange(
  peer: CodexTransport, request: CodexRequest, signal: AbortSignal, effort?: string,
): Promise<CodexResult> {
  let sequence = 0;
  let pending: Method | undefined;
  function send(method: Method, params: object) {
    signal.throwIfAborted();
    pending = method;
    peer.send({ id: ++sequence, method, params });
  }
  const model = card.modelId;
  const modelProvider = 'openai';
  const catalog = { modelProvider, includeHidden: false, limit: 100 };
  const seenCursors = new Set<string>();
  const result: CodexResult = { text: '', calls: [], usage: usageFrom() };
  let threadId: string | undefined;
  let turnId: string | undefined;
  let interrupted = false;
  const rpcIds = new Set<string | number>();
  const beginTurn = () => send('turn/start', { threadId, model, effort, ...request.turn });
  send('initialize', {
    clientInfo: { name: 'sim_one_alpha', version: '1' },
    capabilities: { experimentalApi: true },
  });

  // The server may publish early turn items before it replies to turn/start.
  // Do not consume those items until the server has returned the turn id.
  const early: Fields[] = [];
  const incoming = peer.lines[Symbol.asyncIterator]();
  async function readPacket(): Promise<Fields | undefined> {
    if (early.length && pending !== 'turn/start') return early.shift();
    const { value: line, done } = await incoming.next();
    if (done) return undefined;
    if (line.length > 8 * 1024 * 1024) throw new CodexError('Codex exceeded the response size limit.');
    const packet: unknown = JSON.parse(line);
    if (!fields(packet)) throw new CodexError('Invalid Codex app-server response.');
    return packet;
  }
  while (true) {
    const packet = await readPacket();
    signal.throwIfAborted();
    if (!packet) break;
    if (packet.method === 'model/rerouted') {
      throw new CodexError('Codex changed the requested GPT-6.3 Astra model. The response was rejected.');
    }
    if (pending === 'turn/start' && packet.method !== undefined) {
      if (early.length >= 64) throw new CodexError('Too many Codex events before turn admission.');
      early.push(packet);
      continue;
    }
    if (packet.method === undefined) {
      if (!pending || packet.id !== sequence) throw new CodexError('Unmatched Codex app-server reply.');
      const method: Method = pending;
      pending = undefined;
      const reply = packet.result;
      if (packet.error || !fields(reply)) throw new CodexError(failures[method]);
      switch (method) {
        case 'initialize':
          peer.send({ method: 'initialized', params: {} });
          send('account/read', { refreshToken: false });
          break;
        case 'account/read':
          if (!fields(reply.account) || (reply.account.type !== 'apiKey' && reply.account.type !== 'chatgpt')) {
            throw new CodexError('Sign in to Codex with an OpenAI account under the gateway user before selecting installed Codex.');
          }
          send('model/list', catalog);
          break;
        case 'model/list': {
          const entry = Array.isArray(reply.data) && reply.data.find(
            item => fields(item) && item.model === model && item.hidden === false,
          );
          if (!entry) {
            const cursor = reply.nextCursor;
            if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor) || seenCursors.size >= 30) {
              throw new CodexError('GPT-6.3 Astra is unavailable in this Codex model catalog. Check the owner plan and CLI version.');
            }
            seenCursors.add(cursor);
            send('model/list', { ...catalog, cursor });
            break;
          }
          if (effort && (!Array.isArray(entry.supportedReasoningEfforts) ||
              !entry.supportedReasoningEfforts.some((option: unknown) => fields(option) && option.reasoningEffort === effort))) {
            throw new CodexError('The requested GPT-6.3 Astra reasoning effort is unavailable in installed Codex.');
          }
          send('thread/start', {
            model, modelProvider, allowProviderModelFallback: false,
            ephemeral: true, isolatedDynamicTools: true, environments: [], sandbox: 'read-only',
            baseInstructions: 'Provide the requested model response for SIM-ONE Alpha.',
            developerInstructions: 'Use only the supplied functions. SIM-ONE controls tool execution and approvals.',
            dynamicTools: request.dynamicTools,
          });
          break;
        }
        case 'thread/start': {
          const thread = reply.thread;
          if (reply.isolatedDynamicTools !== true || !fields(thread) || thread.ephemeral !== true) {
            throw new CodexError('Installed Codex must confirm isolatedDynamicTools and an ephemeral thread. Upgrade the gateway CLI.');
          }
          if ((reply.sandbox != null && (!fields(reply.sandbox) || reply.sandbox.type !== 'readOnly')) ||
              (Array.isArray(reply.instructionSources) && reply.instructionSources.length > 0)) {
            throw new CodexError('Installed Codex returned incompatible permissions or inherited instructions.');
          }
          if (reply.model !== model || reply.modelProvider !== modelProvider || thread.modelProvider !== modelProvider) {
            throw new CodexError('Installed Codex did not confirm OpenAI GPT-6.3 Astra. No conversation was sent.');
          }
          threadId = requiredId(thread.id);
          if (request.history.length) send('thread/inject_items', { threadId, items: request.history });
          else beginTurn();
          break;
        }
        case 'thread/inject_items':
          beginTurn();
          break;
        case 'turn/start':
          if (!fields(reply.turn) || reply.turn.status !== 'inProgress') throw new CodexError(failures[method]);
          turnId = requiredId(reply.turn.id);
          break;
        case 'turn/interrupt':
          if (interrupted) return result;
          break;
      }
      continue;
    }
    const params = packet.params;
    if (packet.id !== undefined && packet.method !== 'item/tool/call') {
      throw new CodexError('Installed Codex requested an unsupported action outside the Flue tool boundary.');
    }
    if (!fields(params)) throw new CodexError('Invalid Codex notification.');
    if (params.threadId != null && threadId && params.threadId !== threadId) {
      throw new CodexError('Codex returned a different thread.');
    }
    if (packet.method === 'turn/completed') {
      const turn = params.turn;
      if (!turnId || params.threadId !== threadId || !fields(turn) || turn.id !== turnId || turn.error) {
        throw new CodexError('Installed Codex failed to settle the selected Astra turn.');
      }
      if (result.calls.length && turn.status === 'interrupted') {
        interrupted = true;
        if (!pending) return result;
        continue;
      }
      if (turn.status !== 'completed' || result.calls.length || !result.text.trim()) {
        throw new CodexError('Installed Codex returned an empty, failed or interrupted Astra response.');
      }
      return result;
    }
    if (!['item/started', 'item/completed', 'item/tool/call', 'thread/tokenUsage/updated'].includes(String(packet.method))) continue;
    if (!turnId || params.turnId !== turnId || params.threadId !== threadId) {
      throw new CodexError('Codex returned an event outside the selected turn.');
    }
    if (packet.method === 'item/tool/call') {
      if ((typeof packet.id !== 'number' && typeof packet.id !== 'string') ||
          rpcIds.has(packet.id) || interrupted) throw new CodexError('Unmatched Codex tool request.');
      rpcIds.add(packet.id);
      result.calls.push(proposal(params, request, result.calls));
      // Flue can execute only after the Pi message ends. Interrupt this isolated
      // turn and require its terminal event before handing back any proposal.
      if (result.calls.length === 1) send('turn/interrupt', { threadId, turnId });
    } else if (packet.method === 'thread/tokenUsage/updated') {
      if (fields(params.tokenUsage) && fields(params.tokenUsage.last)) result.usage = usageFrom(params.tokenUsage.last);
    } else if (fields(params.item)) {
      const item = params.item;
      if (!['userMessage', 'functionCallOutput', 'agentMessage', 'dynamicToolCall', 'reasoning', 'plan'].includes(String(item.type))) {
        throw new CodexError('Unexpected Codex activity outside the isolated model request.');
      }
      if (packet.method === 'item/completed' && item.type === 'agentMessage' &&
          (item.phase == null || item.phase === 'final_answer') && typeof item.text === 'string') {
        result.text = item.text;
      }
    }
  }
  throw new CodexError('Codex app-server closed before completion. Check the gateway CLI and owner sign-in.');
}

export async function runCodex(
  start: () => CodexTransport,
  request: CodexRequest,
  options: SimpleStreamOptions = {},
): Promise<CodexResult> {
  options.signal?.throwIfAborted();
  const peer = start();
  const timeout = AbortSignal.timeout(Math.min(180_000, Math.max(1, Math.floor(options.timeoutMs || 180_000))));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(new CodexError('Installed Codex was cancelled or timed out.'));
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([exchange(peer, request, signal, options.reasoning), cancelled]);
  } finally {
    signal.removeEventListener('abort', stop);
    peer.close();
  }
}
