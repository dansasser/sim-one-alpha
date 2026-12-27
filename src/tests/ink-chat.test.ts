import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// The CLI is a separate TypeScript project. Node 22.18+ can load this
// transport directly without compiling the CLI or starting a terminal.
const { openInkChat } = await import(pathToFileURL(resolve('sim-one-cli/src/lib/inkChat.ts')).href);
type TextMessage = { role: string; parts: { text: string }[] };
const base = 'https://gateway.example.invalid';
const identity = { connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui' };
const session = (id: string, created = false) => ({ id, created, surface: 'tui' });
const fresh = (id: string) => Response.json({ session: session(id, true) }, { status: 201 });
const reply = (id: string, submissionId = 'first') => ({
  session: session(id), submissionId, event: { id: 'evt', connector: 'tui' },
  result: { text: 'Root answer', data: { text: 'PRIVATE nested worker' } },
  stream: { instanceId: 'PRIVATE generation', url: '/agents/orchestrator/PRIVATE' },
  contextUsage: { available: true, source: 'session-budget', usedTokens: 12, capacityTokens: 100 },
});

function gateway(...steps: Array<Response | Promise<Response>>) {
  const requests: Request[] = [];
  const transport = async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    requests.push(request);
    const step = steps.shift();
    if (!step) throw new Error('Unexpected request');
    return step;
  };
  return { requests, transport };
}

test('Ink obtains fresh gateway identities and awaits a single scoped product event with no raw agent calls', async () => {
  let finish!: (response: Response) => void;
  const result = new Promise<Response>(resolve => { finish = resolve; });
  const { requests, transport } = gateway(fresh('tui-one'), fresh('tui-two'), result);
  const one = await openInkChat(base + '/', undefined, transport);
  const two = await openInkChat(base, undefined, transport);
  assert.equal(one.initial.id, 'tui-one');
  assert.equal(one.initial.created, true);
  assert.equal(two.initial.id, 'tui-two');
  assert.equal(one.send('  '), undefined);
  const pending = one.send('  One prompt  ');
  assert.equal(one.send('duplicate'), undefined);
  assert.equal(one.initial.messages.length, 0);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [
    ['POST', base + '/api/chat/sessions'], ['POST', base + '/api/chat/sessions'], ['POST', base + '/api/chat/events'],
  ]);
  for (const request of requests) {
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.deepEqual([...request.headers], [['content-type', 'application/json']]);
  }
  assert.deepEqual(await requests[0].json(), identity);
  assert.deepEqual(await requests[2].json(), { ...identity, actorDisplayName: 'Local TUI', session: 'tui-one', text: 'One prompt' });
  finish(Response.json(reply('tui-one')));
  const turn = await pending;
  assert.equal(turn.context, '12/100 tokens');
  assert.deepEqual(turn.messages.map((m: TextMessage) => [m.role, m.parts[0].text]), [['user', 'One prompt'], ['assistant', 'Root answer']]);
  assert.doesNotMatch(JSON.stringify(turn), /PRIVATE/);
});

test('Ink resumes by selector, reads the owned session ID, and shows only public prompts and completed replies', async () => {
  const answer = { submissionId: 's1', status: 'completed', prompt: { visibility: 'user', text: 'Before' },
    activities: [{ preview: 'PRIVATE thinking' }], assistant: { text: 'After', parts: [{ text: 'PRIVATE tool' }] } };
  const { requests, transport } = gateway(
    Response.json({ session: session('tui-old') }),
    Response.json({ session: { id: 'tui-old' }, exchanges: [
      { submissionId: 'startup', status: 'completed', prompt: { visibility: 'internal', text: 'PRIVATE preflight' }, assistant: { text: 'Hello' } },
      answer, answer,
      { submissionId: 's2', status: 'failed', assistant: { text: 'PRIVATE failure' } },
      { submissionId: 's3', status: 'running', assistant: { text: 'PRIVATE partial' } },
      { submissionId: 's4', status: 'completed', assistant: { display: 'hidden', text: 'PRIVATE hidden' } },
      { submissionId: 's5', status: 'completed', parentSession: 'nested', assistant: { text: 'PRIVATE child' } },
      { submissionId: 's6', status: 'completed', prompt: { visibility: 'internal', text: 'PRIVATE continuation' } },
    ] }),
    Response.json(reply('tui-old')),
  );
  const chat = await openInkChat(base, ' Demo / Beta ', transport);
  assert.equal(chat.initial.created, false);
  assert.deepEqual(chat.initial.messages.map((m: TextMessage) => m.parts[0].text), ['Hello', 'Before', 'After']);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, base + '/api/chat/sessions/Demo%20%2F%20Beta/resume');
  assert.deepEqual(await requests[0].json(), identity);
  assert.equal(requests[1].method, 'GET');
  const history = new URL(requests[1].url);
  assert.equal(history.pathname, '/api/chat/sessions/tui-old/transcript');
  assert.deepEqual(Object.fromEntries(history.searchParams), { ...identity, limit: '50' });
  const next = await chat.send('Continue');
  assert.equal((await requests[2].json() as { session: string }).session, 'tui-old');
  assert.equal(next.messages.length, 5);
  assert.doesNotMatch(JSON.stringify(next), /PRIVATE/);
});

test('Ink distinguishes missing selectors from denial, ambiguity and an invalid history page', async () => {
  const fallback = gateway(fresh('tui-new'));
  const chat = await openInkChat(base, 'missing', fallback.transport);
  assert.equal(chat.initial.created, true);
  assert.equal(chat.initial.id, 'tui-new');
  assert.equal(fallback.requests.length, 1);
  for (const status of [403, 409]) {
    const blocked = gateway(Response.json({ error: 'PRIVATE' }, { status }));
    await assert.rejects(openInkChat(base, 'other', blocked.transport), new RegExp('HTTP ' + status));
    assert.equal(blocked.requests.length, 1);
  }
  const wrong = gateway(Response.json({ session: session('tui-old') }), Response.json({ session: { id: 'another' }, exchanges: [] }));
  await assert.rejects(openInkChat(base, 'old', wrong.transport), /transcript/);
  assert.equal(wrong.requests.length, 2);
});

test('Ink rejects admission alone, wrong sessions and empty or hidden replies without replaying a send', async () => {
  for (const response of [
    Response.json(reply('id'), { status: 202 }),
    Response.json({ session: session('id'), submissionId: 'receipt' }),
    Response.json({ ...reply('id'), submission: { id: 'another' } }),
    Response.json({ ...reply('id'), result: { text: 'PRIVATE', role: 'tool' } }),
    Response.json({ ...reply('id'), parentSession: 'nested' }),
    Response.json(reply('different')),
    Response.json({ ...reply('id'), result: { text: '   ' } }),
    Response.json({ ...reply('id'), result: { text: 'PRIVATE', display: 'hidden' } }),
    Response.json({ error: 'PRIVATE' }, { status: 503 }),
  ]) {
    const { transport, requests } = gateway(fresh('id'), response, Response.json(reply('id', 'second')));
    const chat = await openInkChat(base, undefined, transport);
    await assert.rejects(chat.send('first'), (error: Error) => {
      assert.doesNotMatch(error.message, /PRIVATE/);
      return true;
    });
    assert.equal(requests.length, 2);
    const next = await chat.send('second');
    assert.equal(next.messages.length, 2);
    assert.equal(next.messages[0].parts[0].text, 'second');
  }
});

test('Ink changes active sessions on gateway commands without inserting control rows into history', async () => {
  const { transport, requests } = gateway(fresh('old'), Response.json(reply('old')),
    Response.json({ session: session('new', true), result: { command: { name: 'clear', handled: true }, text: 'Cleared' } }),
    Response.json(reply('new', 'second')));
  const chat = await openInkChat(base, undefined, transport);
  await chat.send('old prompt');
  const cleared = await chat.send('/clear');
  assert.deepEqual(cleared.messages, []);
  assert.equal(cleared.notice, 'Cleared');
  assert.equal(cleared.context, undefined);
  const next = await chat.send('new prompt');
  assert.equal((await requests[3].json() as { session: string }).session, 'new');
  assert.doesNotMatch(JSON.stringify(next), /old prompt|Cleared|\/clear/);
});

test('Ink rejects credentials in explicit URLs before contacting the gateway and cancels the pending read on exit', async () => {
  const { requests, transport } = gateway(fresh('id'));
  for (const url of ['https://user:PRIVATE@example.invalid', base + '?token=PRIVATE', base + '#PRIVATE']) {
    await assert.rejects(openInkChat(url, undefined, transport), /without credentials/);
  }
  assert.equal(requests.length, 0);
  const chat = await openInkChat(base, undefined, (url: string, init: RequestInit) => {
    if (!requests.length) return transport(url, init);
    return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('PRIVATE'))));
  });
  const send = chat.send('pending');
  chat.cancel();
  await assert.rejects(send, /interrupted/);
});
