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
