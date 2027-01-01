// Optional gateway fixture for test-shared-sessions.mjs --cross-client.
// The clients, paired identity and models are scripted. SIM-ONE owns the grants,
// admissions, tool calls and worker state. No renderer, TUI binary or device runs here.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MobileShares } from '../clients/pi-kit/mobile/mobile-shares.mjs';
import { createSharedCodingApprovalService } from '../.tmp/tsc/engine/approvals/shared-approval-service.js';
import { JsonFileCodingTaskRunStore } from '../.tmp/tsc/engine/workers/coding-worker/session/task-run-store.js';
import { startDeterministicChatProvider } from './deterministic-chat-provider.mjs';

const initial = { key: 'connect-brain-astra', model: 'gpt-6.3-astra', label: 'Astra on Gorombo Connect Brain' };
const alternate = { key: 'kimi-k2-6-runpod', model: 'kimi-k2.6', label: 'Kimi K2.6 on RunPod' };
const query = 'observatory dome';
const target = 'repos/handoff';
const remoteUrl = 'https://example.invalid/handoff.git';
const bearer = token => ({ authorization: 'Bearer ' + token });

export async function createHandoff(sourceMarker) {
  const trace = [];
  const turns = [];
  let step;
  let expected;
  let collection;
  let pause;
  const tool = (name, args) => ({
    role: 'assistant',
    tool_calls: [{ index: 0, id: 'call_' + trace.length, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }],
  });
  const serve = (card, key) => startDeterministicChatProvider({
    model: card.model,
    beforeResponse({ request }) {
      trace.push({ card: card.key, authorized: request.headers.authorization === 'Bearer ' + key });
      return pause;
    },
    reply(body) {
      const row = trace.at(-1);
      const tools = body.tools?.map(item => item.function.name) ?? [];
      const worker = tools.includes('run_checks');
      const last = body.messages.at(-1);
      // A pending worker's verified summary is retained as a tool result in Flue.
      const history = turns.every(turn => body.messages.some(item =>
        item.role === turn.role && JSON.stringify(item.content ?? '').includes(turn.text)));
      Object.assign(row, { step, model: body.model, worker, history });
      const calls = trace.filter(item => item.step === step && !item.worker).length;
      if (worker) {
        if (trace.filter(item => item.worker).length > 1) return { role: 'assistant', content: 'Unexpected worker retry.' };
        return tool('coding_github_request_approval', {
          actionType: 'repo.clone', remoteUrl, target, summary: 'Review checkout', reason: 'Continuity fixture', risk: 'write',
        });
      }
      if (step === 'approval' && calls === 1) return tool('task', {
        agent: 'coding-worker', prompt: 'Request approval for ' + remoteUrl + ' in ' + target + '. Do not execute it.',
      });
      if (step === 'phone' && calls === 1) return tool('search_doc_index', { query });
      if (step === 'phone') {
        const content = JSON.stringify(last.content ?? '');
        row.recalled = last.role === 'tool' && content.includes(collection) && content.includes(sourceMarker);
      }
      return { role: 'assistant', content: expected };
    },
  });
  const primaryKey = randomUUID();
  const secondaryKey = randomUUID();
  const astra = await serve(initial, primaryKey);
  const runpod = await serve(alternate, secondaryKey);
  return {
    initial: initial.key,
    baseUrl: runpod.baseUrl,
    env: { RUNPOD_API_KEY: secondaryKey, GOROMBO_BRAIN_API_KEY: primaryKey, GOROMBO_BRAIN_BASE_URL: astra.baseUrl },
    close: () => Promise.all([astra.close(), runpod.close()]),
    verify: async ({ request, admin, owner, config, root, start, stop, store, doc, count, sessionDb, flueDb }) => {
      const create = async () => (await request('POST', '/api/chat/sessions', 201, admin, owner)).session.id;
      const id = await create();
      const other = await create();
      const grants = '/api/chat/sessions/' + id + '/grants';
      const shared = '/api/shared/sessions';
      const path = shared + '/' + id;
      const original = () => request('GET', '/api/chat/sessions/' + id + '/transcript?' + new URLSearchParams(owner), 200, admin);
      const begin = (name) => {
        step = name;
        expected = name + '-' + randomUUID();
      };
      const checkReply = (card, text) => {
        const calls = trace.filter(row => row.step === step);
        assert.ok(calls.length > 0);
        for (const call of calls) {
          assert.ok(call.authorized, 'Unexpected credentials at ' + step);
          assert.equal(call.card, card.key);
          assert.equal(call.model, card.model);
          if (!call.worker) assert.ok(call.history, 'Missing prior provider context at ' + step);
        }
        // A blocked worker supplies the verified stop reason in place of model prose.
        if (step === 'approval') assert.match(text, /Repository clone is awaiting approval/);
        else assert.equal(text, expected);
        turns.push({ step, text, model: card.label, role: step === 'approval' ? 'tool' : 'assistant' });
      };
      const tui = async name => {
        begin(name);
        const turn = await request('POST', '/api/chat/events', 200, admin,
          { ...owner, session: id, text: 'TUI continuity ' + name });
        assert.equal(turn.session.id, id);
        checkReply(initial, turn.result.text);
      };
      await tui('start');

      const { scope } = await request('GET', grants, 200, admin);
      collection = scope.collection;
      const issued = await request('POST', grants, 201, admin,
        { revision: scope.revision, label: 'desktop', permissions: ['send', 'decide'], ttlSeconds: 600 });
      const desktop = bearer(issued.token);
      const device = randomBytes(32).toString('base64url');
      const shares = new MobileShares((url, method = 'GET', body) =>
        request(method, url, { GET: 200, POST: 201, DELETE: 204 }[method], admin, body), () => [{ id: device }]);
      assert.equal(shares.authorize(device), undefined);
      const selection = await shares.preview(id);
      assert.equal(selection.collection, scope.collection);
      const mobile = await shares.share(device, selection);
      assert.notEqual(mobile.grantId, issued.grantId);
      // Exercise the private host-to-gateway boundary, without an emulator or renderer.
      const phone = bearer(shares.authorize(device).split('.').at(-1));
      const status = key => request('GET', path + '/status', 200, key);
      const settled = async (key, card) => {
        const view = await status(key);
        assert.equal(view.active, undefined);
        assert.equal(view.modelKey, card.key);
        assert.equal(view.model, card.label);
        assert.equal(view.last.model, turns.at(-1).model);
        assert.equal(view.last.state, 'completed');
      };
      const select = async (card) => {
        assert.equal((await status(desktop)).active, undefined);
        config.models.primary = card.key;
        writeFileSync(join(root, 'gorombo.config.json'), JSON.stringify(config));
        await settled(desktop, card);
        await settled(phone, card);
      };
      const recall = (key, code = 200) => request('POST', path + '/knowledge/search', code, key, { query });
      const check = page => {
        assert.equal(page.session.id, id);
        assert.deepEqual(page.exchanges.map(({ assistant }) => [assistant.text, assistant.model]),
          turns.map(({ text, model }) => [text, model]));
      };
      const checkClients = async card => {
        assert.equal((await request('GET', grants, 200, admin)).scope.collection, scope.collection);
        check(await original());
        for (const client of [desktop, phone]) {
          await settled(client, card);
          const inventory = await request('GET', shared, 200, client);
          assert.deepEqual(inventory.sessions.map(s => s.id), [id]);
          if (client === phone) assert.deepEqual(inventory.permissions, ['send']);
          await request('GET', shared + '/' + other + '/transcript', 404, client);
          check(await request('GET', path + '/transcript', 200, client));
          check(await request('GET', path + '/observe?limit=100', 200, client));
          const { hits } = await recall(client);
          assert.equal(hits.length, 1);
          assert.equal(hits[0].id, doc.id);
          assert.equal(hits[0].title, doc.title);
          assert.ok(hits[0].passage.includes(sourceMarker));
        }
      };
      const send = async (name, key, otherKey, card, text) => {
        begin(name);
        const message = { intent: randomUUID(), text };
        const post = (code, client = key) => request('POST', path + '/turns', code, client, message);
        let resume;
        // Keep the first desktop turn in flight while the phone submits a different intent.
        if (name === 'desktop') pause = new Promise(done => { resume = done; });
        let admission;
        try {
          admission = await post(202);
          if (resume) {
            const { active } = await status(otherKey);
            assert.equal(active.receipt, admission.receipt);
            assert.equal(active.model, card.label);
            await request('POST', path + '/turns', 409, otherKey, { intent: randomUUID(), text: 'During desktop turn' });
          }
        } finally { resume?.(); pause = undefined; }
        assert.equal(admission.model, card.label);
        const receiptPath = path + '/turns/' + message.intent;
        await request('GET', receiptPath, 404, otherKey);
        await post(409, otherKey);
        for (let i = 0; i < 500; i++) {
          const receipt = await request('GET', receiptPath, 200, key);
          if (['reserved', 'running'].includes(receipt.state)) { await delay(100); continue; }
          assert.equal(receipt.state, 'completed');
          assert.equal(receipt.receipt, admission.receipt);
          assert.deepEqual(await post(200), receipt);
          const page = await request('GET', path + '/transcript', 200, key);
          const row = page.exchanges.at(-1);
          assert.equal(row.prompt.id, admission.receipt);
          checkReply(card, row.assistant.text);
          return { event: admission.receipt, replay: async () => assert.deepEqual(await post(200), receipt) };
        }
        throw Error('Shared turn did not settle.');
      };
      await checkClients(initial);
      await select(alternate);
      await send('desktop', desktop, phone, alternate, 'Continue the TUI conversation.');
      const { event, replay } = await send('approval', desktop, phone, alternate, 'Ask the Coding Worker for a checkout review only.');
      const stopReason = turns.at(-1).text;
      const [action] = (await status(desktop)).actions;
      assert.equal(action.source, event);
      assert.equal(action.type, 'repo.clone');
      assert.equal(action.remote, remoteUrl);
      assert.equal(action.target, target);
      assert.equal(action.status, 'pending');
      assert.deepEqual((await status(phone)).actions, []);
      const approvals = createSharedCodingApprovalService({ GOROMBO_RUNTIME_ROOT: root });
      const record = await approvals.getRecord(action.id);
      const { taskId, metadata } = record.request;
      assert.equal(metadata.simOneEvent, event);
      const workers = JsonFileCodingTaskRunStore.atStateRoot(join(root, 'coding-worker', 'deliveries', metadata.simOneDelivery));
      const decision = { request: action.id, revision: action.revision, intent: randomUUID(), approved: true };
      const decide = (key, code) => request('POST', path + '/decision', code, key, decision);
      const checkWorker = async approved => {
        assert.equal((await approvals.listRecords()).length, 1);
        const saved = await approvals.getRecord(action.id);
        assert.equal(saved.status, approved ? 'approved' : 'pending');
        assert.equal(saved.decision?.approved, approved ? true : undefined);
        assert.equal(saved.decision?.decidedBy, approved ? 'desktop:' + issued.grantId : undefined);
        assert.equal(saved.decision?.reason, approved ? decision.intent : undefined);
        assert.equal(saved.execution, undefined);
        assert.deepEqual(saved.request, record.request);
        const task = await workers.get(taskId);
        assert.equal(task.taskId, taskId);
        assert.equal(task.status, approved ? 'blocked' : 'awaiting_approval');
        const audit = task.events.filter(row => row.type.startsWith('coding.approval.'));
        assert.deepEqual(audit.map(row => row.type), approved
          ? ['coding.approval.requested', 'coding.approval.completed'] : ['coding.approval.requested']);
        assert.equal(audit[0].summary, stopReason);
        assert.ok(audit.every(row => row.taskId === taskId && row.evidence[0] === action.id));
        assert.equal(existsSync(join(root, 'project', target)), false);
      };
      await checkWorker(false);
      await stop();
      await start();
      await checkClients(alternate);
      await select(initial);
      await replay();
      assert.deepEqual((await status(desktop)).actions, [action]);
      await decide(phone, 403);
      await checkWorker(false);
      await decide(desktop, 200); // Record only. No checkout or automatic continuation.
      await checkWorker(true);
      await send('phone', phone, desktop, initial, 'Search only the Doc Index for the observatory dome.');
      assert.ok(trace.at(-1).recalled, 'The actual Doc Index tool result did not reach the provider.');
      await checkClients(initial);
      await shares.revoke(device);
      assert.equal(shares.authorize(device), undefined);
      await request('GET', path + '/transcript', 404, phone);
      await stop();
      await start();
      await request('GET', shared, 404, phone);
      await recall(phone, 404);
      await request('POST', path + '/turns', 403, phone, { intent: randomUUID(), text: 'Blocked' });
      await decide(desktop, 200);
      await checkWorker(true);
      assert.equal((await status(desktop)).actions[0].status, 'approved');
      await tui('reopen');
      await settled(desktop, initial);
      check(await original());
      check(await request('GET', path + '/transcript', 200, desktop));
      await checkWorker(true);
      assert.equal((await store.remove(doc.id)).status, 'removed');
      assert.deepEqual((await recall(desktop)).hits, []);
      assert.equal(count(sessionDb, 'SELECT count(*) AS n FROM chat_sessions'), 2);
      assert.equal(count(sessionDb, 'SELECT count(*) AS n FROM normalized_message_events'), 5);
      assert.equal(count(sessionDb, 'SELECT count(DISTINCT delivery_submission_id) AS n FROM normalized_message_events'), 5);
      const submissions = count(flueDb, 'SELECT count(*) AS n FROM flue_agent_submissions');
      assert.equal(submissions, 5);
      assert.deepEqual(trace.filter(row => row.worker).map(row => row.step), ['approval']);
      assert.equal(trace.length, 8);
      assert.equal(astra.requestCount() + runpod.requestCount(), trace.length);
      const alias = value => createHash('sha256').update(value).digest('hex').slice(0, 12);
      console.log(JSON.stringify({ mode: 'loopback-grants', session: alias(id), worker: alias(taskId),
        turns: turns.map(({ step, model }) => ({ step, model })),
        requests: trace.map(({ step, card, model, worker }) => ({ step, card, model, worker })),
        submissions, providerCalls: trace.length, restored: true, onnxDimensions: 384, recall: 'search_doc_index',
        approval: 'recorded once', checkout: false, busy: 409, revokedAfterRestart: true, removed: true }));
    },
  };
}
