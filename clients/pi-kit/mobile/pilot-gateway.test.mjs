// Run with a private, loopback-only Linux namespace. Uses the real compiled SIM-ONE server.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MobileShares } from './mobile-shares.mjs';
import { startGateway } from './pilot-gateway.mjs';

const build = process.env.SIM_ONE_MOBILE_BUILD;
for (const scenario of ['first', 'second', 'first again']) test('device chat and gateway revocation, ' + scenario, {
  skip: !build && 'Set SIM_ONE_MOBILE_BUILD to a private Linux build root.', timeout: 120000,
}, async (t) => {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  const secret = randomUUID();
  const server = await startGateway(build, secret);
  t.after(() => server.close());

  async function api(path, method = 'GET', body, grant, expected) {
    const res = await fetch('http://127.0.0.1:' + server.port + path, {
      method, headers: { 'content-type': 'application/json',
        ...(grant ? { authorization: 'Bearer ' + grant } : { 'x-api-secret': secret }) },
      body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (expected) return assert.equal(res.status, expected, method + ' ' + path);
    assert(res.ok, method + ' ' + path + ' returned ' + res.status);
    if (res.status !== 204) return res.json();
  }
  const create = async () => (await api('/api/chat/sessions', 'POST', {
    connector: 'tui', actorId: 'local-tui', conversationId: 'local-tui', threadId: 'local-tui',
  })).session.id;
  const ids = [await create(), await create()];
  const [id, other] = scenario === 'second' ? ids.reverse() : ids;
  assert.notEqual(id, other);
  const path = '/api/chat/sessions/' + id + '/grants';
  const { scope } = await api(path);
  const desktop = await api(path, 'POST', {
    label: 'isolated desktop', revision: scope.revision, ttlSeconds: 600, permissions: ['send', 'stop', 'create'],
  });
  const shared = '/api/shared/sessions';
  const chat = shared + '/' + id;
  const send = async (token, text) => {
    const turn = { intent: randomUUID(), text };
    await api(chat + '/turns', 'POST', turn, token);
    for (let i = 0; i < 200; i++) {
      const { state } = await api(chat + '/turns/' + turn.intent, 'GET', undefined, token);
      if (state === 'completed') return;
      assert(['queued', 'running', 'accepted'].includes(state), 'Turn state ' + state);
      await delay(100);
    }
    throw Error('Turn timed out');
  };
  const history = async (token) => (await api(chat + '/observe?limit=100', 'GET', undefined, token))
    .exchanges.map((e) => [e.prompt?.text, e.assistant?.text]);
  await send(desktop.token, 'Desktopcheck');
  const deviceId = randomBytes(32).toString('base64url');
  const shares = new MobileShares(api, () => [{ id: deviceId }]);
  assert.equal(shares.authorize(deviceId), undefined);
  const selection = await shares.preview(id);
  assert.equal(selection.collection, scope.collection);
  const receipt = await shares.share(deviceId, selection);
  // Simulate only the private host-to-backend handoff. No credential is sent to a phone.
  const mobile = shares.authorize(deviceId).split('.').at(-1);
  assert(mobile && mobile !== desktop.token);
  const inventory = await api(shared, 'GET', undefined, mobile);
  assert.deepEqual(inventory.permissions, ['send']);
  assert.deepEqual(inventory.sessions.map((s) => s.id), [id]);
  await api(shared + '/' + other, 'GET', undefined, mobile, 404);
  await api(shared, 'POST', { intent: randomUUID(), title: 'Forbidden' }, mobile, 403);
  await api(chat + '/rename', 'POST', { title: 'Forbidden' }, mobile, 403);
  assert.deepEqual(await history(mobile), [['Desktopcheck', 'Desktop marker']]);
  await send(mobile, 'Phonecheck');
  const expected = [['Desktopcheck', 'Desktop marker'], ['Phonecheck', 'Private phone reply']];
  assert.deepEqual(await history(mobile), expected);
  await shares.revoke(deviceId);
  assert.equal(shares.authorize(deviceId), undefined);
  assert((await api(path)).grants.find((entry) => entry.grantId === receipt.grantId).revokedAt);
  await api(shared, 'GET', undefined, mobile, 404);
  assert.deepEqual(await history(desktop.token), expected);
  assert.equal(server.requestCount(), 2);
  await api(path + '/' + desktop.grantId, 'DELETE');
});
