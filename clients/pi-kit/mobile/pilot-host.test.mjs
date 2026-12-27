// Pair through the actual RemoteGateway and exercise the built Pi Kit NestJS and AG-UI paths.
// The deterministic simulated SIM-ONE responses isolate grant selection from model availability.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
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
          assistant: { id: randomUUID(), text: 'Phone answer ' + sends, model: 'Recorded card' } });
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
    let disconnect, pauseStart, finishStart, launches = 0;
    const launch = (target) => {
      assert.match(target, /^http:\/\/127\.0\.0\.1:\d+$/);
      launches++;
      const exited = new Promise((done) => { disconnect = done; });
      const ready = pauseStart ? new Promise((done) => { finishStart = done; }) : Promise.resolve();
      pauseStart?.();
      return { ready, exited, kill: disconnect };
    };
    host = await startPilot({ root, directory, owner, gateway, desktopGrant, launch });
    const { backend, remote, shares } = host;
    assert.equal((await remote.status()).url, origin);
    assert.equal((await remote.start(443)).state, 'serving');
    await assert.rejects(remote.start(8443), /443/);
    assert.equal(launches, 1);
    const call = phone(host.address);
    const { pairing: pair } = await remote.beginPairing();
    assert.equal((await call('/api/threads')).status, 401);
    const { id } = (await call('/phone/pair', 'POST', { code: pair.code })).value;
    assert.equal((await phone(host.address)('/phone/pair', 'POST', { code: pair.code })).status, 400);
    assert.equal((await remote.status()).requests[0].id, id);
    await remote.approvePairing(id);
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
      ['/api/threads/' + other], ['/api/threads', 'POST', { cwd: join(directory, 'project') }], [open + '/bash', 'POST', {}],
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
    assert.match(result.text, /Recorded card/);
    assert.match(result.text, /RUN_FINISHED/);
    const replay = await call(agent + 'connect', 'POST', { ...message(sessionId), messages: [] });
    assert.match(replay.text, /Phone answer 1/);
    assert.match(replay.text, /Recorded card/);
    assert.equal(sends, 1);
    for (const sensitive of [other, backend.token, join(directory, 'project'), desktopGrant, issued.token])
      assert.ok(![result.text, replay.text, list.text].join('').includes(sensitive));
    assert.equal(desktopRequests, 0);
    if (n === 2) {
      revoked = true;
      assert.equal((await call(open)).status, 403, 'gateway revocation checked on next read');
    }
    await remote.revokeDevice(id);
    assert(revoked);
    assert.equal((await call(open)).status, 401);
    assert.equal((await call(agent + 'run', 'POST', message(sessionId))).status, 401);
    assert.equal(sends, 1);
    const desktop = async () => {
      const result = await fetch(backend.url + '/api/threads', { headers: { authorization: 'Bearer ' + backend.token } });
      assert.equal(result.status, 200);
      assert.equal((await result.json()).length, 2);
    };
    await desktop();

    // A transport ending without device removal must still end this session share.
    const peer = phone(host.address);
    const { pairing } = await remote.beginPairing();
    const { id: next } = (await peer('/phone/pair', 'POST', { code: pairing.code })).value;
    await remote.approvePairing(next);
    assert.equal((await peer('/phone/pair/status')).value.status, 'approved');
    await peer('/phone/session');
    revoked = false;
    await shares.share(next, scope);
    assert.equal((await peer(open)).status, 200);
    if (n === 0) await remote.stop();
    if (n === 1) { disconnect(); await tick(); }
    if (n === 2) await remote.setDirectAccessLocked(true);
    assert.notEqual((await remote.status()).state, 'serving');
    assert(revoked);
    assert.equal(shares.authorize(next), undefined);
    await assert.rejects(shares.share(next, scope), /Unavailable device/);
    await remote.restore();
    await remote.setDirectAccessLocked(false);
    assert.equal(launches, 1, 'no automatic restart or renewal');
    await desktop();
    if (n === 0) {
      // Disable while enrollment has no invitation. A later result cannot open the host.
      const launched = new Promise((done) => { pauseStart = done; });
      const starting = remote.start(443);
      await launched;
      const stopping = remote.stop();
      assert.notEqual((await starting).state, 'serving');
      assert.equal((await stopping).state, 'available');
      finishStart();
      await tick();
      assert.equal((await remote.status()).state, 'available');
      await assert.rejects(remote.beginPairing(), /not serving/);
      await desktop();
    }
  });
