import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareChat, readOnceAfterReset } from './connection.mjs';

const gateway = 'http://127.0.0.1:12345';
test('a late Windows listener retries inventory only and then accepts the send grant', async () => {
  const calls = [];
  await prepareChat(gateway, 'example', async (url, options) => {
    calls.push([url, options.method ?? 'GET']);
    if (calls.length === 1) throw new TypeError('not listening', { cause: { code: 'ECONNREFUSED' } });
    return Response.json({ sessions: [{ id: 'example' }], permissions: ['send'] });
  });
  assert.deepEqual(calls, Array(2).fill([gateway + '/api/shared/sessions', 'GET']));
});
test('one reset while reading inventory permits one new read within the same deadline', async () => {
  const calls = [];
  const reset = new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } });
  await prepareChat(gateway, 'example', async (url, options) => {
    calls.push([url, options]);
    if (calls.length === 1) return { ok: true, json: async () => { throw reset; } };
    return Response.json({ sessions: [{ id: 'example' }], permissions: ['send'] });
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(calls[1][1].signal, calls[0][1].signal);
});

test('a second connection reset or cancellation ends read recovery', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let count = 0;
    const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    await assert.rejects(readOnceAfterReset(async () => {
      count++;
      if (cancel) controller.abort();
      throw reset;
    }, controller.signal), (error) => error === reset);
    assert.equal(count, cancel ? 1 : 2);
  }
});

test('no retries for a denied, expired or read-only session', async () => {
  for (const response of [
    new Response('', { status: 401 }),
    new Response('', { status: 403 }),
    Response.json({ sessions: [{ id: 'example' }], permissions: [] }),
    Response.json({ sessions: [], permissions: ['send'] }),
  ]) {
    let n = 0;
    await assert.rejects(
      prepareChat(gateway, 'example', async () => {
        n++;
        return response;
      }),
    );
    assert.equal(n, 1);
  }
});
test('never shares a local grant with a non-local endpoint', async () => {
  let count = 0;
  await assert.rejects(
    prepareChat('https://example.invalid', 'example', async () => {
      count++;
    }),
    /Local SIM-ONE/,
  );
  assert.equal(count, 0);
});
