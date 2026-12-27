import test from 'node:test';
import assert from 'node:assert/strict';
import { MobileShares } from './mobile-shares.mjs';

const phone = 'a'.repeat(43);
const second = 'b'.repeat(43);
const scope = { sessionId: 'one', collection: 'original', revision: 'd'.repeat(64) };
const token = 'simone_session_' + 'c'.repeat(43);

test('pairing never shares a chat, and confirming stale scope never mints a grant', async () => {
  let issues = 0;
  const shares = new MobileShares(async (_path, method) => {
    if (!method) return { scope };
    if (method === 'POST') {
      issues++;
      return { token, grantId: 'one', expiresAt: Date.now() + 60000 };
    }
  }, () => [{ id: phone }]);
  assert.equal(shares.authorize(phone), undefined);
  await assert.rejects(shares.share(second, scope));
  for (const field of ['sessionId', 'revision', 'collection'])
    await assert.rejects(shares.share(phone, { ...scope, [field]: 'changed' }));
  assert.equal(issues, 0);
  const receipt = await shares.share(phone, scope);
  assert(!JSON.stringify(receipt).includes(token));
  assert.equal(shares.authorize(second), undefined);
  assert(shares.authorize(phone));
  await assert.rejects(shares.share(phone, scope));
  assert.equal(issues, 1);
  await shares.close();
  assert.equal(shares.authorize(phone), undefined);
});

test('at expiry only one fresh owner share can win, even without an intervening phone read', async (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const replacement = 'simone_session_' + 'e'.repeat(43);
  let previews = 0, issues = 0;
  const deleted = [];
  const shares = new MobileShares(async (path, method, body) => {
    if (!method) {
      previews++;
      return { scope };
    }
    if (method === 'DELETE') return deleted.push(path);
    assert.equal(method, 'POST');
    assert.deepEqual(body.permissions, ['send']);
    assert.equal(body.ttlSeconds, 300);
    assert.equal(body.revision, scope.revision);
    issues++;
    return { token: issues === 1 ? token : replacement, grantId: String(issues), expiresAt: now + 300000 };
  }, () => [{ id: phone }]);

  const first = await shares.share(phone, scope);
  now = first.expiresAt - 1;
  assert.equal(shares.authorize(phone).split('.').at(-1), token);
  await assert.rejects(shares.share(phone, scope), /Unavailable device/);
  now = first.expiresAt;
  const fresh = shares.share(phone, scope);
  const competing = shares.share(phone, scope);
  assert.equal(shares.authorize(phone), undefined);
  const [receipt] = await Promise.all([fresh, assert.rejects(competing, /Unavailable device/)]);
  assert.deepEqual(receipt, { grantId: '2', expiresAt: now + 300000 });
  assert.equal(previews, 2);
  assert.equal(issues, 2);
  assert.equal(shares.authorize(phone).split('.').at(-1), replacement);
  await shares.revoke(phone);
  assert.equal(shares.authorize(phone), undefined);
  assert.deepEqual(deleted, ['/api/chat/sessions/one/grants/2']);
});

test('an observed expiry is final and a stale owner selection cannot restore access', async (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  let current = scope, issues = 0;
  const shares = new MobileShares(async (_path, method) => {
    if (!method) return { scope: current };
    issues++;
    return { token, grantId: 'one', expiresAt: now + 300000 };
  }, () => [{ id: phone }]);
  const first = await shares.share(phone, scope);
  now = first.expiresAt;
  assert.equal(shares.authorize(phone), undefined);
  now--;
  assert.equal(shares.authorize(phone), undefined);
  current = { ...scope, revision: 'e'.repeat(64) };
  await assert.rejects(shares.share(phone, scope), /Review the selected session/);
  assert.equal(issues, 1);
  assert.equal(shares.authorize(phone), undefined);
});

test('a replacement already expired on arrival is revoked and never authorizes the phone', async (t) => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const deleted = [];
  let issues = 0;
  const shares = new MobileShares(async (path, method) => {
    if (!method) return { scope };
    if (method === 'DELETE') return deleted.push(path);
    issues++;
    return { token, grantId: String(issues), expiresAt: issues === 1 ? now + 300000 : now };
  }, () => [{ id: phone }]);
  now = (await shares.share(phone, scope)).expiresAt;
  await assert.rejects(shares.share(phone, scope), /Device or grant unavailable/);
  assert.deepEqual(deleted, ['/api/chat/sessions/one/grants/2']);
  assert.equal(shares.authorize(phone), undefined);
});

test('revocation wins a race with issuance and destroys the late gateway grant', async () => {
  const issue = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const deleted = [];
  const shares = new MobileShares(async (path, method) => {
    if (!method) return { scope };
    if (method === 'DELETE') return deleted.push(path);
    pending.resolve();
    return issue.promise;
  }, () => [{ id: phone }]);
  const request = shares.share(phone, scope);
  await pending.promise;
  await shares.revoke(phone);
  issue.resolve({ token, grantId: 'late', expiresAt: Date.now() + 60000 });
  await assert.rejects(request);
  assert.equal(shares.authorize(phone), undefined);
  assert.deepEqual(deleted, ['/api/chat/sessions/one/grants/late']);
});

test('a timed-out backend revocation still removes the in-memory authority immediately', async () => {
  const shares = new MobileShares(async (_path, method) => {
    if (!method) return { scope };
    if (method === 'DELETE') throw Error('Unavailable');
    return { token, grantId: 'outage', expiresAt: Date.now() + 60000 };
  }, () => [{ id: phone }]);
  await shares.share(phone, scope);
  await assert.rejects(shares.revoke(phone));
  assert.equal(shares.authorize(phone), undefined);
});

const grantPath = '/api/chat/sessions/one/grants/';
const issued = (grantId) => ({ token, grantId, expiresAt: Date.now() + 60000 });

test('revoke denies immediately, joins concurrent cleanup and retries only on an explicit call', async () => {
  const attempt = Promise.withResolvers();
  const deleted = [];
  const shares = new MobileShares(async (path, method) => {
    if (!method) return { scope };
    if (method === 'POST') return issued('mobile');
    assert.equal(method, 'DELETE');
    deleted.push(path);
    if (deleted.length === 1) await attempt.promise;
  }, () => [{ id: phone }]);
  await shares.share(phone, scope);
  const first = shares.revoke(phone);
  assert.equal(shares.authorize(phone), undefined);
  const second = shares.revoke(phone);
  const results = Promise.allSettled([first, second]);
  attempt.reject(Error('Gateway response lost'));
  assert.deepEqual((await results).map(result => result.status), ['rejected', 'rejected']);
  assert.deepEqual(deleted, [grantPath + 'mobile']);
  assert.equal(shares.authorize(phone), undefined);
  await shares.revoke(phone);
  await shares.close();
  assert.deepEqual(deleted, [grantPath + 'mobile', grantPath + 'mobile']);
});

test('close retries just the failed grant and leaves a different device alone until shutdown', async () => {
  const deleted = [];
  let issues = 0, removals = 0;
  const shares = new MobileShares((path, method) => {
    if (!method) return { scope };
    if (method === 'POST') return issued(String(++issues));
    assert.equal(method, 'DELETE');
    deleted.push(path);
    if (path === grantPath + '1' && ++removals <= 2) throw Error('Gateway offline');
  }, () => [{ id: phone }, { id: second }]);
  await shares.share(phone, scope);
  await shares.share(second, scope);
  await assert.rejects(shares.revoke(phone), /offline/);
  assert.equal(shares.authorize(phone), undefined);
  assert.ok(shares.authorize(second));
  const closing = shares.close();
  assert.equal(shares.authorize(second), undefined);
  await assert.rejects(closing, /offline/);
  await shares.close();
  await shares.close();
  assert.deepEqual(deleted.sort(), [grantPath + '1', grantPath + '1', grantPath + '1', grantPath + '2']);
});

for (const stop of ['close', 'revoke']) {
  test(stop + ' cancels pending issuance and keeps failed late cleanup separate from a replacement', async () => {
    const late = Promise.withResolvers();
    const started = Promise.withResolvers();
    const fresh = 'simone_session_' + 'f'.repeat(43);
    const deleted = [];
    let issues = 0;
    const shares = new MobileShares(async (path, method) => {
      if (!method) return { scope };
      if (method === 'POST') {
        if (++issues > 1) return { ...issued('new'), token: fresh };
        started.resolve();
        return late.promise;
      }
      assert.equal(method, 'DELETE');
      deleted.push(path);
      if (deleted.length === 1) throw Error('Gateway unavailable');
    }, () => [{ id: phone }]);
    const request = shares.share(phone, scope);
    await started.promise;
    if (stop === 'close') await shares.close();
    else await shares.revoke(phone);
    assert.equal(shares.authorize(phone), undefined);
    await shares.share(phone, scope);
    const replacement = shares.authorize(phone);
    assert.equal(replacement.split('.').at(-1), fresh);
    late.resolve(issued('late'));
    await assert.rejects(request, /Gateway unavailable/);
    assert.equal(shares.authorize(phone), replacement);
    assert.deepEqual(deleted, [grantPath + 'late']);
    await shares.close();
    assert.deepEqual(deleted.slice(1).sort(), [grantPath + 'late', grantPath + 'new']);
    assert.equal(shares.authorize(phone), undefined);
  });
}

test('an older removal cannot forget the failed removal of a replacement for the same device', async () => {
  const old = Promise.withResolvers();
  const started = Promise.withResolvers();
  const deleted = [];
  let issues = 0;
  const shares = new MobileShares(async (path, method) => {
    if (!method) return { scope };
    if (method === 'POST') return issued(String(++issues));
    deleted.push(path);
    if (path === grantPath + '1') {
      started.resolve();
      await old.promise;
    } else if (deleted.length === 2) throw Error('Replacement removal failed');
  }, () => [{ id: phone }]);
  await shares.share(phone, scope);
  const original = shares.revoke(phone);
  await started.promise;
  await shares.share(phone, scope);
  const replacement = assert.rejects(shares.revoke(phone), /Replacement removal failed/);
  assert.equal(shares.authorize(phone), undefined);
  old.resolve();
  await Promise.all([original, replacement]);
  await shares.revoke(phone);
  assert.deepEqual(deleted, [grantPath + '1', grantPath + '2', grantPath + '2']);
});
