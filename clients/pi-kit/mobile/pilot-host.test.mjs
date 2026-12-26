// Pair through the actual RemoteGateway and exercise the built Pi Kit NestJS and AG-UI paths.
// The deterministic simulated SIM-ONE responses isolate grant selection from model availability.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { origin, startPilot } from './pilot-host.mjs';

const root = process.env.PI_KIT_MOBILE_TEST_ROOT;
const grant = () => 'simone_session_' + randomBytes(32).toString('base64url');
export function phone(address) {
  let cookie, csrf;
  return async (path, method = 'GET', body, extra = {}) => {
    const req = request(address + path, { method, headers: {
      host: new URL(origin).host, origin, 'content-type': 'application/json',
      ...(path.includes('agent/pi/') && { accept: 'text/event-stream' }),
      ...(cookie && { cookie }), ...(csrf && { authorization: 'Bearer ' + csrf }), ...extra,
    } });
    const response = once(req, 'response');
    req.end(body ? JSON.stringify(body) : undefined);
    const [res] = await response;
    const set = res.headers['set-cookie']?.[0]?.split(';')[0];
    if (set) cookie = set;
    let text = '';
    for await (const part of res) text += part;
    const value = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text;
    if (path === '/phone/session') csrf = value.token;
    return { status: res.statusCode, value, text };
  };
}

for (let n = 0; n < 3; n++) test('paired session, protected operations and revocation ' + (n + 1),
  { skip: !root && 'Set PI_KIT_MOBILE_TEST_ROOT to the built Pi Kit checkout.', timeout: 90_000 }, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'simone-phone-'));
    const ids = [randomUUID(), randomUUID()];
    const [sessionId, other] = n === 1 ? ids.reverse() : ids;
    const scope = { sessionId, collection: 'original', revision: 'a'.repeat(64) };
    const desktopGrant = grant();
    let issued, revoked = false, desktopRequests = 0, sends = 0;
    const turns = [];
    const owner = async (path, method = 'GET', body) => {
      const route = '/api/chat/sessions/' + sessionId + '/grants';
      if (method === 'DELETE') {
        assert.equal(path, route + '/' + issued.grantId);
        revoked = true;
      } else {
        assert.equal(path, route);
        if (method === 'GET') return { scope };
        assert.deepEqual(body.permissions, ['send']);
        assert.equal(body.revision, scope.revision);
        assert(!body.restoreDesktopChildren);
        issued = { token: grant(), grantId: randomUUID(), expiresAt: Date.now() + 300000 };
        return issued;
      }
    };
    const server = createServer(async (req, res) => {
      const respond = (data, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      const session = { id: sessionId, title: 'Chosen chat' };
      const path = req.url.slice('/api/shared/sessions'.length).split('?')[0];
      if (req.headers.authorization === 'Bearer ' + desktopGrant) {
        desktopRequests++;
        if (!path) return respond({ sessions: [session, { id: other }], permissions: ['send', 'stop', 'decide'] });
        return respond({ model: 'local fixture' });
      }
      if (!issued || revoked || req.headers.authorization !== 'Bearer ' + issued.token) return respond({}, 404);
      if (!path) return respond({ sessions: [session], permissions: ['send'] });
      if (!path.startsWith('/' + sessionId + '/')) return respond({}, 404);
      const op = path.slice(sessionId.length + 2);
      if (op === 'status') return respond({ model: 'local fixture' });
      if (op === 'observe') return respond({ exchanges: turns, cursor: 'cursor', page: {} });
      if (op === 'turns' && req.method === 'POST') {
        let input = '';
        for await (const part of req) input += part;
        const { intent, text } = JSON.parse(input);
        sends++;
        turns.push({ status: 'completed', prompt: { id: intent, text },
          assistant: { id: randomUUID(), text: 'Phone answer ' + sends } });
        return respond({ receipt: intent, state: 'running', generation: 1 }, 202);
      }
      if (op.startsWith('turns/')) return respond({ receipt: op.slice(6), state: 'completed', generation: 1 });
      return respond({}, 403);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let host;
    t.after(async () => {
      await host?.close();
      server.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const gateway = 'http://127.0.0.1:' + server.address().port;
    host = await startPilot({ root, directory, owner, gateway, desktopGrant });
    const { backend, remote, shares } = host;
    const call = phone(host.address);
    const pair = remote.beginPairing();
    assert.equal((await call('/api/threads')).status, 401);
    const { id } = (await call('/phone/pair', 'POST', { code: pair.code })).value;
    assert.equal((await phone(host.address)('/phone/pair', 'POST', { code: pair.code })).status, 400);
    remote.approve(id);
    assert.equal((await call('/phone/pair/status')).value.status, 'approved');
    assert.equal((await call('/phone/session')).status, 200);
    assert.equal((await call('/api/threads')).status, 403, 'pairing cannot inherit the desktop grant');
    await assert.rejects(shares.share(id, { ...scope, collection: 'elsewhere' }));
    await shares.share(id, scope);
    const open = '/api/threads/' + sessionId;
    const agent = '/api/copilotkit/agent/pi/';
    const message = (threadId) => ({ threadId, runId: randomUUID(), tools: [], context: [], state: {},
      forwardedProps: {}, messages: [{ id: randomUUID(), role: 'user', content: 'Phone question' }] });
    for (const [path, method, body] of [
      ['/api/threads/' + other], ['/api/threads', 'POST', { cwd: backend.project }], [open + '/bash', 'POST', {}],
      ['/api/instance/devices'], ['/api/secrets'], ['/api/threads/events'], ['/api/workspaces/example/files'],
      [agent + 'run', 'POST', message(other)], [agent + 'connect', 'POST', message(other)],
      [agent + 'stop/' + sessionId, 'POST', {}], [open, 'PATCH', { title: 'Wrong title' }],
      ['/api/instances'], ['/peer/api/api/threads'], ['/api/shared/sessions/' + sessionId + '/decision', 'POST', {}],
    ]) assert.equal((await call(path, method, body)).status, 403, path);
    const fake = await fetch(backend.url + '/api/threads', { headers: {
      authorization: 'Bearer ' + backend.token, 'x-pi-device-id': id, 'x-pi-kit-relayed': '1',
    } });
    assert.equal(fake.status, 403);
    const list = await call('/api/threads', 'GET', undefined, { 'x-pi-device-id': 'forged', 'x-pi-peer-simone': 'forged' });
    assert.equal(list.status, 200);
    assert.deepEqual(list.value.map(row => row.id), [sessionId]);
    assert.equal((await call('/api/settings')).value.thread, sessionId);
    assert.equal((await call('/api/workspaces')).value[0].cwd, '/SIM-ONE');
    assert.equal((await call(open)).status, 200);
    const result = await call(agent + 'run', 'POST', message(sessionId));
    assert.equal(result.status, 200);
    assert.match(result.text, /Phone answer 1/);
    assert.match(result.text, /RUN_FINISHED/);
    const replay = await call(agent + 'connect', 'POST', { ...message(sessionId), messages: [] });
    assert.match(replay.text, /Phone answer 1/);
    assert.equal(sends, 1);
    for (const sensitive of [other, backend.token, backend.project, desktopGrant, issued.token])
      assert.ok(![result.text, replay.text, list.text].join('').includes(sensitive));
    assert.equal(desktopRequests, 0);
    if (n === 2) {
      revoked = true;
      assert.equal((await call(open)).status, 403, 'gateway revocation checked on next read');
    }
    await remote.revoke(id);
    assert(revoked);
    assert.equal((await call(open)).status, 401);
    assert.equal((await call(agent + 'run', 'POST', message(sessionId))).status, 401);
    assert.equal(sends, 1);
    assert.equal((await backend.owner('/api/threads')).length, 2);
  });
