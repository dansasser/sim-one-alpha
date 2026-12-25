import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareChat } from './connection.mjs';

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
