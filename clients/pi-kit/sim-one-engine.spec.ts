// Run beside the installed adapter in the pinned Pi Kit backend's Vitest suite.
import { EventType } from '@ag-ui/client';
import { EventSchemas } from '@ag-ui/core/schemas';
import { THREAD_HYDRATION_EVENT, THREAD_HYDRATION_HEADER } from '@pi-kit/protocol';
import { firstValueFrom, toArray } from 'rxjs';
import { afterEach, expect, it, vi } from 'vitest';
import { SimOneEngine } from './sim-one-engine';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(ownerDecisions = true) {
  vi.stubEnv('PI_KIT_TOKEN', 'local-fixture-only');
  vi.stubEnv('PI_KIT_PORT', '12345');
  const engine = new SimOneEngine({
    gateway: 'http://127.0.0.1:12345', grant: 'simone_session_' + 'a'.repeat(43), cwd: 'scope', ownerDecisions,
  });
  const action = {
    id: 'request', revision: 'a'.repeat(64), status: 'pending', source: 'original', type: 'repo.clone',
    summary: 'Clone repository', target: 'repos/demo', remote: 'https://example.invalid/demo.git',
    project: 'project', risk: 'Network and files', canResume: true,
    expires: new Date(Date.now() + 60000).toISOString(),
  };
  const posted: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes('/observe?')) return Response.json({
      cursor: 'cursor', page: {}, exchanges: [{ status: 'completed', prompt: { id: 'original', text: 'Review' },
        assistant: { id: 'answer', text: 'Approval required.' } }],
    });
    if (url.endsWith('/status')) return Response.json({ permissions: ['send', 'decide'], actions: [action] });
    if (url.endsWith('/decision')) {
      const body = JSON.parse(String(init.body));
      posted.push(body);
      action.status = body.cancelled ? 'cancelled' : body.approved ? 'approved' : 'denied';
      if (body.resume) Object.assign(action, { continuation: { state: 'completed', execution: 'cloned' } });
      return Response.json({ approved: body.approved });
    }
    throw Error('Unexpected request');
  });
  vi.stubGlobal('fetch', fetch);
  const connect = () => firstValueFrom(engine.connect({ threadId: 'thread' } as never).pipe(toArray()));
  const answer = (interruptId: string, value?: string, threadId = 'thread') =>
    firstValueFrom(engine.run({ threadId, input: { threadId, runId: 'resume', messages: [], resume: [
      value ? { interruptId, status: 'resolved', payload: { value } } : { interruptId, status: 'cancelled' },
    ] } } as never).pipe(toArray()));
  return { engine, action, connect, answer, posted, fetch };
}

it('keeps each reply’s recorded model across a gateway switch, paginated replay and hydration', async () => {
  const f = fixture(false);
  let configured = 'Model A';
  const reply = (id: string, model?: string) => ({
    status: 'completed', prompt: { id, text: 'Question ' + id }, assistant: { id, text: 'Reply ' + id, model },
  });
  f.fetch.mockImplementation(async (url) => {
    if (url.endsWith('/sessions')) return Response.json({
      sessions: [{ id: 'primary' }, { id: 'thread' }], permissions: ['send'],
    });
    if (url.endsWith('/status')) return Response.json({ model: configured, last: { model: 'Terminal' } });
    if (url.endsWith('/thread/observe?limit=100')) return Response.json({
      cursor: 'next', page: { before: 'older' }, exchanges: [reply('b', 'Model B')],
    });
    if (url.endsWith('/thread/transcript?limit=100&before=older')) return Response.json({
      cursor: 'older', page: {}, exchanges: [reply('legacy'), reply('a', 'Model A')],
    });
    throw Error('Unexpected request');
  });
  const expected = [
    { role: 'user', id: 'user-legacy', content: 'Question legacy' },
    { role: 'assistant', id: 'answer-legacy', content: 'Reply legacy' },
    { role: 'user', id: 'user-a', content: 'Question a' },
    { role: 'assistant', id: 'answer-a', content: 'Reply a', metadata: { simOneModel: 'Model A' } },
    { role: 'user', id: 'user-b', content: 'Question b' },
    { role: 'assistant', id: 'answer-b', content: 'Reply b', metadata: { simOneModel: 'Model B' } },
  ];
  expect((await f.engine.rows())[1].harness).toMatchObject({ model: 'Model A' });
  const events = await f.connect();
  const snapshot = events.find((event) => event.type === EventType.MESSAGES_SNAPSHOT);
  expect(EventSchemas.parse(snapshot)).toMatchObject({ messages: expected });
  expect(snapshot).toEqual({ type: EventType.MESSAGES_SNAPSHOT, messages: expected });

  configured = 'Model C';
  expect((await f.engine.rows())[1].harness).toMatchObject({ model: 'Model C' });
  const replay = await firstValueFrom(f.engine.connect({
    threadId: 'thread', headers: { [THREAD_HYDRATION_HEADER]: '1' },
  } as never).pipe(toArray()));
  expect(replay).toContainEqual(expect.objectContaining({
    type: EventType.CUSTOM, name: THREAD_HYDRATION_EVENT, value: expect.objectContaining({ messages: expected }),
  }));
});

it('never credits a preview or final reply to the model on the admission receipt', async () => {
  for (const model of ['Fallback card', undefined]) {
    const f = fixture(false);
    const prompt = { id: 'original', text: 'Read fixture' };
    const receipt = { receipt: prompt.id, generation: 0, model: 'Admission only' };
    f.fetch.mockResolvedValueOnce(Response.json({ ...receipt, state: 'running' }))
      .mockResolvedValueOnce(Response.json({ cursor: 'first', page: {}, exchanges: [
        { status: 'running', prompt, preview: 'Draft' },
      ] }))
      .mockResolvedValueOnce(Response.json({ ...receipt, state: 'completed' }))
      .mockResolvedValueOnce(Response.json({ cursor: 'last', page: {}, exchanges: [
        { status: 'completed', prompt, assistant: { id: 'reply', text: 'Done', model } },
      ] }));
    const events = await firstValueFrom(f.engine.run({ threadId: 'thread', input: {
      threadId: 'thread', runId: 'send', messages: [{ role: 'user', content: prompt.text }],
    } } as never).pipe(toArray()));
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(JSON.stringify(events)).not.toContain(receipt.model);
    const snapshots = events.filter((event) => event.type === EventType.MESSAGES_SNAPSHOT);
    expect(JSON.stringify(snapshots[0])).not.toContain('simOneModel');
    expect(snapshots.at(-1)).toEqual({ type: EventType.MESSAGES_SNAPSHOT, messages: [
      { role: 'user', id: 'user-original', content: prompt.text },
      { role: 'assistant', id: 'answer-original', content: 'Done', ...(model && { metadata: { simOneModel: model } }) },
    ] });
  }
});

it('sends the title revision the editor saw and never retries a stale edit', async () => {
  const f = fixture();
  f.fetch.mockResolvedValueOnce(Response.json({ sessions: [{ id: 'thread', titleRevision: 3 }], permissions: ['rename'] }))
    .mockResolvedValueOnce(Response.json({ model: 'test' }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  expect(await f.engine.rows()).toMatchObject([{ harness: { titleRevision: 3 } }]);
  await expect(f.engine.rename('thread', 'First', -1)).rejects.toBeDefined();
  await expect(f.engine.rename('thread', 'Second', 3)).rejects.toMatchObject({ status: 409 });
  expect(f.fetch).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(f.fetch.mock.calls[2][1].body))).toEqual({ title: 'Second', titleRevision: 3 });
});

it('recovers one interrupted status read with the original grant and deadline', async () => {
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET']) {
    const f = fixture();
    f.fetch.mockResolvedValueOnce(Response.json({ sessions: [{ id: 'thread' }], permissions: ['send'] }))
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code } }))
      .mockResolvedValueOnce(Response.json({ model: 'test' }));
    expect(await f.engine.rows()).toMatchObject([{ id: 'thread', harness: { model: 'test' } }]);
    expect(f.fetch).toHaveBeenCalledTimes(3);
    const [, first, retry] = f.fetch.mock.calls;
    expect(first[0]).toMatch(/\/status$/);
    expect(first[1].method).toBe('GET');
    expect(retry).toEqual(first);
    expect(retry[1].signal).toBe(first[1].signal);
  }
});

it('stops after a second reset and never resubmits writes, HTTP errors or cancelled reads', async () => {
  const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  const f = fixture();
  f.fetch.mockRejectedValue(reset);
  await expect(f.engine.rows()).rejects.toBe(reset);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  f.fetch.mockClear();
  await expect(f.engine.rename('thread', 'Renamed', 0)).rejects.toBe(reset);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch.mock.calls[0][1].method).toBe('POST');
  f.fetch.mockClear().mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(f.engine.rows()).rejects.toMatchObject({ status: 403 });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  f.fetch.mockClear();
  const stream = f.engine.connect({ threadId: 'thread' } as never).subscribe();
  stream.unsubscribe();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('presents the full review and consumes one thread-bound decision without replaying the prompt', async () => {
  const f = fixture();
  const events = await f.connect();
  const dialog = f.engine.state('thread').dialogs[0];
  expect(EventSchemas.safeParse(events.at(-1)).success).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: EventType.RUN_FINISHED,
    outcome: { type: 'interrupt', interrupts: [{ id: dialog.id, reason: 'pi.ui.select' }] } });
  expect(dialog.request.options).toEqual(['Deny', 'Allow once and continue']);
  for (const value of [f.action.target, f.action.remote, f.action.revision, f.action.expires, 'project', 'thread'])
    expect(dialog.request.message).toContain(value);
  expect((await f.answer(dialog.id, 'Allow once and continue', 'other')).at(-1)?.type).toBe(EventType.RUN_ERROR);
  const result = await f.answer(dialog.id, 'Allow once and continue');
  expect(JSON.stringify(result)).toContain('confirmed the repository clone');
  expect(f.posted).toEqual([{ request: f.action.id, revision: f.action.revision, approved: true, resume: true,
    intent: expect.any(String) }]);
  expect(f.engine.state('thread').dialogs).toHaveLength(0);
  expect((await f.answer(dialog.id, 'Allow once and continue')).at(-1)?.type).toBe(EventType.RUN_ERROR);
  expect(f.posted).toHaveLength(1);
});

it('revoked or expired access clears cached decisions and returns a controlled 403 for inventory', async () => {
  for (const status of [401, 403, 404]) {
    const f = fixture();
    await f.connect();
    expect(f.engine.state('thread').dialogs).toHaveLength(1);
    vi.stubGlobal('fetch', async () => new Response(null, { status }));
    await expect(f.engine.rows()).rejects.toMatchObject({ status: 403 });
    expect(f.engine.state('thread').dialogs).toHaveLength(0);
    expect(f.engine.state('thread').historyOnly).toBe(true);
  }
});

it('distinguishes cancellation, denial and an expired prompt, with no implied approval', async () => {
  for (const choice of ['deny', 'cancel', 'expire']) {
    const f = fixture();
    if (choice === 'expire') f.action.expires = new Date(Date.now() - 10).toISOString();
    await f.connect();
    const dialog = f.engine.state('thread').dialogs[0];
    if (choice === 'expire') f.action.status = 'expired';
    const result = await f.answer(dialog.id, choice === 'deny' ? 'Deny' : undefined);
    expect(f.posted).toHaveLength(choice === 'expire' ? 0 : 1);
    if (choice !== 'expire') expect(f.posted[0].approved).toBe(false);
    expect(JSON.stringify(result)).toContain(choice === 'deny' ? 'denied' : choice === 'cancel' ? 'cancelled' : 'expired');
  }
});

it('keeps ordinary bindings free of decision details and refuses workspace drift', async () => {
  const f = fixture(false);
  await f.connect();
  expect(f.engine.state('thread').dialogs).toHaveLength(0);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  await expect(f.engine.create('other')).rejects.toMatchObject({ status: 400 });
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it('does not direct a stale or duplicate stop to a different turn', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stops: unknown[] = [];
  f.fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('/turns')) return Response.json({ receipt: 'original', generation: 0, state: 'running' });
    if (url.endsWith('/stop')) {
      stops.push(JSON.parse(String(init.body)));
      return Response.json({ error: 'Turn changed.' }, { status: 409 });
    }
    await gate;
    return Response.json({ cursor: 'cursor', page: {}, exchanges: [] });
  });
  const stream = f.engine.run({ threadId: 'thread', input: { threadId: 'thread', runId: 'live',
    messages: [{ role: 'user', content: 'Read fixture' }] } } as never).subscribe();
  try {
    await vi.waitFor(() => expect(f.engine.state('thread').running).toBe(true));
    const stop = (runId: string) => f.engine.stop({ threadId: 'thread', runId } as never);
    expect(await stop('stale')).toBe(false);
    expect(await Promise.all([stop('live'), stop('live')])).toEqual([false, false]);
    expect(stops).toEqual([{ receipt: 'original', generation: 0, confirm: true }]);
  } finally {
    stream.unsubscribe();
    release();
  }
});
