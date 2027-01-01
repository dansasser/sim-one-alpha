// Private desktop controller. No incoming phone route can call these owner operations.
import { randomBytes } from 'node:crypto';

export class MobileShares {
  #owner;
  #devices;
  #proof = randomBytes(32).toString('base64url');
  #active = new Map();
  #pending = new Map();
  #disposals = new Set();

  constructor(ownerRequest, devices) {
    this.#owner = ownerRequest;
    this.#devices = devices;
  }

  // Set only in the isolated backend's environment, never its renderer or WebView.
  backendEnvironment() {
    return { SIM_ONE_MOBILE_PROOF: this.#proof };
  }

  #path(id) {
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw Error('Invalid session.');
    return '/api/chat/sessions/' + id + '/grants';
  }

  async preview(sessionId) {
    const { scope } = await this.#owner(this.#path(sessionId));
    if (scope?.sessionId !== sessionId || !scope.collection || !scope.revision) throw Error('Unshareable session.');
    return scope;
  }

  #currentGrant(deviceId) {
    const grant = this.#active.get(deviceId);
    if (!grant || grant.expiresAt > Date.now()) return grant;
    // Once either caller observes expiry, a clock adjustment cannot revive this grant.
    this.#active.delete(deviceId);
  }

  // The local owner confirms exactly the session, its revision and its original collection.
  async share(deviceId, selection) {
    if (!/^[\w-]{43}$/.test(deviceId) || !this.#devices().some((item) => item.id === deviceId) ||
        this.#pending.has(deviceId) || this.#currentGrant(deviceId)) throw Error('Unavailable device.');
    const { sessionId, revision, collection } = selection;
    const path = this.#path(sessionId);
    const attempt = Symbol();
    this.#pending.set(deviceId, attempt);
    try {
      const current = await this.preview(sessionId);
      if (revision !== current.revision || collection !== current.collection || this.#pending.get(deviceId) !== attempt)
        throw Error('Review the selected session and original collection.');
      const grant = await this.#owner(path, 'POST', {
        revision, label: 'Pi Kit Android ' + deviceId.slice(-8), permissions: ['send'], ttlSeconds: 300,
      });
      const revoke = path + '/' + encodeURIComponent(grant.grantId);
      if (this.#pending.get(deviceId) !== attempt || !this.#devices().some((item) => item.id === deviceId) ||
          !/^simone_session_[\w-]{43}$/.test(grant.token) || !(grant.expiresAt > Date.now())) {
        // A cancelled issue may settle after a newer owner share. Retire
        // only this late grant, without touching the current device entry.
        await this.#dispose(this.#retire(deviceId, revoke));
        throw Error('Device or grant unavailable.');
      }
      const { token, expiresAt } = grant;
      this.#active.set(deviceId, { sessionId, token, expiresAt, revoke });
      return { grantId: grant.grantId, expiresAt };
    } finally {
      if (this.#pending.get(deviceId) === attempt) this.#pending.delete(deviceId);
    }
  }

  // Called only after Pi Kit has verified the device cookie, origin, CSRF and route.
  authorize(deviceId) {
    const grant = this.#currentGrant(deviceId);
    if (!grant) return;
    return [this.#proof, deviceId, grant.sessionId, grant.expiresAt, grant.token].join('.');
  }

  #retire(deviceId, path) {
    // Keep one disposal per issued grant, never its token. The gateway's
    // session-and-grant DELETE is idempotent even after a lost response.
    const disposal = { deviceId, path };
    this.#disposals.add(disposal);
    return disposal;
  }

  #dispose(disposal) {
    // Overlapping callers share the result. Failure leaves only the exact
    // reference for a later owner revoke or close, with no background retry.
    disposal.attempt ??= Promise.resolve()
      .then(() => this.#owner(disposal.path, 'DELETE'))
      .then(() => { this.#disposals.delete(disposal); })
      .finally(() => { delete disposal.attempt; });
    return disposal.attempt;
  }

  async revoke(deviceId) {
    this.#pending.delete(deviceId);
    const path = this.#active.get(deviceId)?.revoke;
    this.#active.delete(deviceId);
    if (path) this.#retire(deviceId, path);
    await Promise.all([...this.#disposals]
      .filter(item => item.deviceId === deviceId)
      .map(item => this.#dispose(item)));
  }

  async close() {
    this.#pending.clear();
    for (const [id, { revoke }] of this.#active) this.#retire(id, revoke);
    this.#active.clear();
    await Promise.all([...this.#disposals].map(item => this.#dispose(item)));
  }
}
