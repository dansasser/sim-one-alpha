import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createModels, type Context, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { allModelCards, codexBrainCard, installedCodexAstraCard as card } from '../core/models/catalog.js';
import { createInstalledCodexProvider } from '../core/models/providers/installed-codex/index.js';
import { codexEnvironment, connectPipes, type CodexTransport } from '../core/models/providers/installed-codex/transport.js';

const user = { role: 'user', content: 'private question', timestamp: 1 } as const;
const tool = { name: 'task', description: 'Delegate a job', parameters: { type: 'object' } };
const context: Context = { systemPrompt: 'private instructions', messages: [user], tools: [tool] };
const threadId = 'temporary-1';
const turnId = 'turn-1';
const modelProvider = 'openai';
const isolated = {
  isolatedDynamicTools: true, model: card.modelId, modelProvider,
  sandbox: { type: 'readOnly' }, instructionSources: [],
  thread: { id: threadId, ephemeral: true, modelProvider },
};
const listed = { model: card.modelId, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] };
type Rpc = { id?: number; method: string; params: Record<string, unknown> };
type Override = (rpc: Rpc, server: FakeServer) => boolean | undefined;

class FakeServer implements CodexTransport {
  lines = new PassThrough({ objectMode: true });
  sent: Rpc[] = [];
  closed = false;
  constructor(readonly override?: Override) {}
  emit(packet: object) { this.lines.write(JSON.stringify(packet)); }
  event(method: string, fields: object) {
    this.emit({ method, params: { threadId, turnId, ...fields } });
  }
  reply(rpc: Rpc, result: object) { this.emit({ id: rpc.id, result }); return true; }
  complete(status: string) {
    this.event('turn/completed', { turn: { id: turnId, status, error: null } });
  }
  request(fields: object = {}, id = 37) {
    this.emit({ method: 'item/tool/call', id, params: {
      threadId, turnId, callId: 'call-1', tool: 'task', arguments: { prompt: 'check' }, ...fields,
    } });
  }
  send(rpc: Rpc) {
    this.sent.push(rpc);
    if (this.override?.(rpc, this)) return;
    switch (rpc.method) {
      case 'initialized': break;
      case 'initialize': this.reply(rpc, { userAgent: 'fixture' }); break;
      case 'account/read': this.reply(rpc, { account: { type: 'chatgpt', email: 'private contact' } }); break;
      case 'model/list': this.reply(rpc, { data: [listed] }); break;
      case 'thread/start': this.reply(rpc, isolated); break;
      case 'thread/inject_items': this.reply(rpc, {}); break;
      case 'turn/start':
        this.reply(rpc, { turn: { id: turnId, status: 'inProgress' } });
        this.event('item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: 'progress' } });
        this.event('thread/tokenUsage/updated', { tokenUsage: { last: {
          inputTokens: 20, cachedInputTokens: 5, outputTokens: 10, totalTokens: 30,
        } } });
        this.event('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text: 'answer' } });
        this.complete('completed');
        break;
      case 'turn/interrupt': this.reply(rpc, {}); this.complete('interrupted'); break;
      default: throw new Error('Unexpected RPC');
    }
  }
  close() { this.closed = true; this.lines.end(); }
  params(method: string) { return this.sent.find(item => item.method === method)?.params; }
}

function fixture(...servers: FakeServer[]) {
  const models = createModels();
  let launches = 0;
  models.setProvider(createInstalledCodexProvider(() => servers[launches++]!));
  const model = models.getModel(card.providerId, card.modelId)!;
  return {
    count: () => launches,
    ask: (ctx = context, opts: SimpleStreamOptions = {}) => models.streamSimple(model, ctx, opts),
  };
}

function duringTurn(run: (server: FakeServer) => void) {
  return new FakeServer((rpc, server) => {
    if (rpc.method !== 'turn/start') return;
    server.reply(rpc, { turn: { id: turnId, status: 'inProgress' } });
    run(server);
    return true;
  });
}

test('installed Codex is optional, lazy, separate from Codex Brain, and receives no gateway secrets', async () => {
  assert.equal(allModelCards.filter(item => item.key === 'installed-codex-astra').length, 1);
  assert.equal(card.specifier, 'installed-codex/gpt-6.3-astra');
  assert.equal(codexBrainCard.specifier, 'codex-brain/gpt-5.5');
  assert.deepEqual(codexEnvironment({
    PATH: 'bin', HOME: 'owner', NODE_OPTIONS: '--inspect', API_SECRET: 'private',
    CODEX_API_KEY: 'private', OPENAI_API_KEY: 'private', GOROMBO_BRAIN_API_KEY: 'private',
  }), { PATH: 'bin', HOME: 'owner' });
  const server = new FakeServer((rpc, peer) => {
    if (rpc.method === 'model/list' && !rpc.params.cursor) {
      return peer.reply(rpc, { data: [{ ...listed, hidden: true }], nextCursor: 'page2' });
    }
  });
  const client = fixture(server);
  assert.equal(client.count(), 0);
  const stream = client.ask(context, { reasoning: 'medium' });
  const events = [];
  for await (const event of stream) events.push(event.type);
  const answer = await stream.result();
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(events, ['start', 'text_start', 'text_delta', 'text_end', 'done']);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'answer' }]);
  assert.equal(answer.usage.totalTokens, 30);
  assert.equal(answer.usage.input, 15);
  assert.equal(server.closed, true);
  assert.deepEqual(server.params('account/read'), { refreshToken: false });
  assert.deepEqual(server.sent.map(item => item.method),
    ['initialize', 'initialized', 'account/read', 'model/list', 'model/list', 'thread/start', 'thread/inject_items', 'turn/start']);
  const thread = server.params('thread/start')!;
  assert.equal(thread.isolatedDynamicTools, true);
  assert.equal(thread.ephemeral, true);
  assert.equal(thread.allowProviderModelFallback, false);
  assert.deepEqual(thread.environments, []);
  assert.equal(thread.sandbox, 'read-only');
  assert.deepEqual(thread.dynamicTools, [{
    type: 'function', name: tool.name, description: tool.description, inputSchema: tool.parameters, deferLoading: false,
  }]);
  assert.doesNotMatch(JSON.stringify(server.sent.slice(0, 6)), /private/);
  assert.match(JSON.stringify(server.params('thread/inject_items')), /private instructions/);
  assert.equal(server.params('turn/start')?.model, card.modelId);
  assert.equal(server.params('turn/start')?.effort, 'medium');
});

test('a dynamic call ends the Pi message before Flue execution and the next request uses its own projected history', async () => {
  const first = duringTurn(server => server.request());
  const second = new FakeServer();
  const client = fixture(first, second);
  const answer = await client.ask().result();
  assert.equal(answer.stopReason, 'toolUse', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'toolCall', id: 'call-1', name: 'task', arguments: { prompt: 'check' } }]);
  assert.deepEqual(first.params('turn/interrupt'), { threadId, turnId });
  assert.equal(first.closed, true);
  assert.equal(first.sent.some(item => item.id === 37), false);
  const messages: Message[] = [
    user, answer,
    { role: 'toolResult', toolName: 'task', toolCallId: 'call-1', timestamp: 2, details: { internal: 'secrets' },
      isError: false, content: [{ type: 'text', text: 'verified' }] },
    { role: 'system', timestamp: 3, content: 'new policy', toolsRemoved: [{ name: 'task' }] },
  ];
  const next = await client.ask({ ...context, messages }).result();
  assert.equal(next.stopReason, 'stop', next.errorMessage);
  assert.equal(client.count(), 2);
  assert.equal(second.closed, true);
  assert.deepEqual(second.params('thread/start')?.dynamicTools, []);
  assert.match(JSON.stringify(second.params('thread/inject_items')), /private question/);
  assert.match(JSON.stringify(second.params('thread/inject_items')), /new policy/);
  assert.deepEqual(second.params('turn/start')?.input, []);
  assert.match(JSON.stringify(second.params('turn/start')?.toolOutput), /verified/);
  assert.doesNotMatch(JSON.stringify(second.sent), /secrets|thread\/resume|private contact/);
});

test('no context crosses the boundary before login, catalog, model, provider and isolation checks', async () => {
  for (const [method, reply, error] of [
    ['account/read', { account: null }, /Sign in/],
    ['model/list', { data: [{ ...listed, model: 'gpt-5.5' }] }, /catalog/],
    ['model/list', { data: [{ ...listed, hidden: true }] }, /catalog/],
    ['thread/start', { ...isolated, model: 'gpt-5.5' }, /confirm OpenAI/],
    ['thread/start', { ...isolated, modelProvider: 'other' }, /confirm OpenAI/],
    ['thread/start', { ...isolated, isolatedDynamicTools: undefined }, /isolatedDynamicTools/],
    ['thread/start', { ...isolated, thread: { ...isolated.thread, ephemeral: false } }, /ephemeral/],
    ['thread/start', { ...isolated, sandbox: { type: 'workspaceWrite' } }, /permissions/],
    ['thread/start', { ...isolated, instructionSources: ['unexpected'] }, /inherited/],
  ] as const) {
    const server = new FakeServer((rpc, peer) => rpc.method === method && peer.reply(rpc, reply));
    const result = await fixture(server).ask().result();
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage!, error);
    assert.equal(server.closed, true);
    assert.doesNotMatch(JSON.stringify(server.sent), /private|login\/start|turn\/start|inject_items/);
  }
});

test('unexpected tools, cross-turn events, reroutes, blank finals and interrupted streams fail without replay', async () => {
  for (const server of [
    duringTurn(peer => peer.request({ tool: 'exec_command' })),
    duringTurn(peer => peer.request({ namespace: 'unexpected' })),
    duringTurn(peer => peer.request({ turnId: 'wrong' })),
    duringTurn(peer => peer.request({ threadId: 'wrong' })),
    duringTurn(peer => peer.request({ arguments: null })),
    duringTurn(peer => { peer.request(); peer.request({ callId: 'duplicate-rpc' }); }),
    duringTurn(peer => { peer.request(); peer.request({}, 38); }),
    duringTurn(peer => peer.event('model/rerouted', { toModel: 'other' })),
    duringTurn(peer => peer.event('item/started', { item: { type: 'commandExecution' } })),
    duringTurn(peer => peer.emit({ id: 73, method: 'item/permissions/requestApproval', params: {} })),
    duringTurn(peer => peer.complete('completed')),
    duringTurn(peer => peer.complete('interrupted')),
    duringTurn(peer => peer.lines.end()),
    duringTurn(peer => peer.lines.write('private malformed server output')),
    duringTurn(peer => { peer.request(); peer.complete('completed'); }),
  ]) {
    const result = await fixture(server).ask().result();
    assert.equal(result.stopReason, 'error');
    assert.doesNotMatch(result.errorMessage!, /private/);
    assert.deepEqual(result.content, []);
    assert.equal(server.closed, true);
    assert.equal(server.sent.filter(rpc => rpc.method === 'turn/start').length, 1);
  }
});

test('timeout and cancellation close a pending Codex request without permitting a tool', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const server = duringTurn(() => { if (cancel) controller.abort(); });
    const hold = setTimeout(() => controller.abort(), 1_000);
    try {
      const result = await fixture(server).ask(context, { signal: controller.signal, timeoutMs: 40 }).result();
      assert.equal(result.stopReason, cancel ? 'aborted' : 'error');
      assert.equal(server.closed, true);
      assert.deepEqual(result.content, []);
    } finally {
      clearTimeout(hold);
    }
  }
});

test('a child process delivers early items over JSONL and exits after its isolated response', async () => {
  const syntheticServer = `
    const send = item => process.stdout.write(JSON.stringify(item) + "\\n");
    require("node:readline").createInterface({input: process.stdin}).on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (method === "initialized") return;
      const result = data => send({id, result: data});
      if (method === "account/read") return result({account: { type: "apiKey" }});
      if (method === "model/list") return result({data: [${JSON.stringify(listed)}]});
      if (method === "thread/start") return result(${JSON.stringify(isolated)});
      if (method === "turn/start") {
        const ids = {threadId: params.threadId, turnId: "t"};
        send({method: "item/started", params: {...ids, item: {type: "userMessage"}}});
        result({turn: {id: "t", status: "inProgress"}});
        send({method: "item/completed", params: {...ids, item: {type: "agentMessage", text: "owner fixture"}}});
        send({method: "turn/completed", params: {...ids, turn: {id: "t", status: "completed"}}});
        return;
      }
      result({});
    });
  `;
  const child = spawn(process.execPath, ['-e', syntheticServer], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: codexEnvironment(process.env),
  });
  const closed = once(child, 'close');
  const models = createModels();
  models.setProvider(createInstalledCodexProvider(() => connectPipes(child)));
  const model = models.getModel(card.providerId, card.modelId)!;
  const answer = await models.stream(model, context, { timeoutMs: 5_000 }).result();
  await closed;
  assert.equal(answer.stopReason, 'stop', answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'owner fixture' }]);
});

test('a missing executable surfaces a setup error without running a model or returning raw process data', async () => {
  const models = createModels();
  models.setProvider(createInstalledCodexProvider(() => connectPipes(spawn(
    process.execPath + '.missing-codex-test', [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: {} },
  ))));
  const model = models.getModel(card.providerId, card.modelId)!;
  const answer = await models.streamSimple(model, context, { timeoutMs: 3_000 }).result();
  assert.equal(answer.stopReason, 'error');
  assert.match(answer.errorMessage!, /gateway PATH/);
  assert.doesNotMatch(answer.errorMessage!, /missing-codex-test|private/);
});

test('an unsupported effort or disabled tools cannot silently relax the request', async () => {
  const before = new FakeServer();
  const result = await fixture(before).ask(context, { reasoning: 'high' }).result();
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage!, /effort/);
  assert.equal(before.params('thread/start'), undefined);
  const after = duringTurn(peer => peer.request());
  const refused = await fixture(after).ask(context, { toolChoice: 'none' }).result();
  assert.deepEqual(after.params('thread/start')?.dynamicTools, []);
  assert.equal(refused.stopReason, 'error');
  assert.deepEqual(refused.content, []);
});

test('parallel proposals require a single acknowledged interrupt and only matched Flue results reach the next request', async () => {
  const first = new FakeServer((rpc, peer) => {
    if (rpc.method === 'turn/start') {
      peer.reply(rpc, { turn: { id: turnId, status: 'inProgress' } });
      peer.request();
      peer.request({ callId: 'call-2', arguments: { prompt: 'another' } }, 38);
      return true;
    }
    if (rpc.method === 'turn/interrupt') {
      peer.complete('interrupted');
      return peer.reply(rpc, {});
    }
  });
  const second = new FakeServer();
  const client = fixture(first, second);
  const answer = await client.ask().result();
  assert.equal(answer.stopReason, 'toolUse', answer.errorMessage);
  assert.equal(answer.content.length, 2);
  assert.equal(first.sent.filter(rpc => rpc.method === 'turn/interrupt').length, 1);
  const outputs: Message[] = ['call-1', 'call-2'].map((toolCallId, i) => ({
    role: 'toolResult', toolCallId, toolName: 'task', timestamp: 3 + i,
    content: [{ type: 'text', text: i ? 'done' : 'rejected' }], isError: !i,
  }));
  const final = await client.ask({ ...context, messages: [user, answer, ...outputs] }).result();
  assert.equal(final.stopReason, 'stop', final.errorMessage);
  assert.match(JSON.stringify(second.params('thread/inject_items')), /rejected/);
  assert.match(JSON.stringify(second.params('turn/start')?.toolOutput), /call-2/);
  const invalid = await client.ask({ ...context, messages: [user, outputs[0]!] }).result();
  assert.equal(invalid.stopReason, 'error');
  assert.equal(client.count(), 2);
});
