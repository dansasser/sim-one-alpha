import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { defineTool } from '@flue/runtime';
import { SessionTurns, type Turn } from '../engine/session/turns.js';
import { runToolDirect } from '../engine/tools/direct-tool-runner.js';
import { resolveGoalGraphRunContext } from '../engine/workers/coding-worker/goal-graph/goal-graph-context.js';
import { DelegatedCodingRun } from '../engine/workers/coding-worker/session/delegated-execution.js';
import { reconcileStoppedWorkers, trackWorkerStart } from '../engine/workers/coding-worker/session/stopped-checkpoint.js';
import { JsonFileCodingTaskRunStore } from '../engine/workers/coding-worker/session/task-run-store.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'stopped-worker-'));
  const root = join(directory, '.gorombo');
  const env = { GOROMBO_RUNTIME_ROOT: root };
  const database = join(directory, 'turns.sqlite');
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE chat_sessions(session_id TEXT PRIMARY KEY)');
  const turns = new SessionTurns(db);
  const reopen = async (event?: string) => {
    const cold = new DatabaseSync(database);
    try { await reconcileStoppedWorkers(new SessionTurns(cold), env, event); }
    finally { cold.close(); }
  };
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  async function start(options: { legacy?: boolean; wrongInstance?: boolean; publish?: () => void } = {}) {
    const turn: Turn = { session: randomUUID(), generation: 2, instance: randomUUID(), event: randomUUID(),
      intent: randomUUID(), digest: '', grantId: randomUUID(), submission: null, state: 'reserved', model: 'fixture' };
    db.prepare('INSERT INTO chat_sessions VALUES (?)').run(turn.session);
    turns.reserve(turn, () => {});
    turns.accept(turn.event, randomUUID(), () => {});
    const delivery = randomUUID();
    const path = join(root, 'coding-worker', 'deliveries', delivery, 'task-runs.json');
    const store = new JsonFileCodingTaskRunStore(path);
    const context = resolveGoalGraphRunContext({ goalText: 'read-only inspection', workspaceRoot: root,
      store, sessionId: randomUUID() });
    const run = new DelegatedCodingRun(() => context, options.publish, undefined, undefined, undefined,
      options.legacy ? undefined : (instance, record) => trackWorkerStart(turns, turn.event, instance, delivery, record));
    await run.start(undefined, options.wrongInstance ? randomUUID() : turn.instance);
    const read = async () => (await store.get(context.taskId))!;
    return { turn, run, store, read, path, delivery, bytes: () => readFileSync(path, 'utf8') };
  }
  return { start, reopen, db, turns };
}

test('restart after stop settles only the exact untouched worker, once, even on concurrent recovery', async t => {
  const { start, reopen, turns } = fixture(t);
  const a = await start();
  const b = await start();
  const sibling = await a.read();
  sibling.taskId = 'sibling';
  await a.store.upsert(sibling);
  const untouched = b.bytes();
  turns.transition(a.turn.event, 'stopped');
  turns.transition(b.turn.event, 'stopped');
  await Promise.all([reopen(a.turn.event), reopen(a.turn.event)]);
  const after = await a.read();
  assert.equal(after.status, 'failed');
  assert.equal(after.goalGraph?.loop.phase, 'stuck');
  assert.deepEqual(after.events.map(row => row.type), ['coding.error']);
  assert.deepEqual(await a.store.get('sibling'), sibling);
  assert.equal(b.bytes(), untouched);
  assert.equal(turns.stoppedWorkerStarts(a.turn.event).length, 0);
  const bytes = a.bytes();
  await reopen();
  assert.equal(a.bytes(), bytes);
  assert.equal((await b.read()).status, 'failed');
  const next = { ...a.turn, event: randomUUID(), intent: randomUUID() };
  assert.equal(turns.reserve(next, () => {}), next);
  assert.equal(turns.last(a.turn.session)?.event, next.event);
});

test('recovery leaves active, unsettled, unrelated and legacy tasks alone', async t => {
  const { start, turns, reopen, db } = fixture(t);
  for (const state of ['running', 'stopping', 'uncertain', 'completed', 'failed'] as const) {
    const item = await start();
    turns.transition(item.turn.event, state);
    const before = item.bytes();
    await reopen(item.turn.event);
    assert.equal(item.bytes(), before, state);
  }
  for (const mismatch of ['legacy', 'wrongInstance', 'generation', 'submission', 'instance', 'delivery'] as const) {
    const item = await start({ legacy: mismatch === 'legacy', wrongInstance: mismatch === 'wrongInstance' });
    turns.transition(item.turn.event, 'stopped');
    if (mismatch === 'generation' || mismatch === 'submission' || mismatch === 'instance') {
      db.prepare(`UPDATE session_turns SET ${mismatch} = ? WHERE event = ?`).run(mismatch === 'generation' ? 3 : randomUUID(), item.turn.event);
    } else if (mismatch === 'delivery') {
      db.prepare('UPDATE session_worker_starts SET delivery = ? WHERE event = ?').run('../' + item.delivery, item.turn.event);
    }
    const before = item.bytes();
    await reopen(item.turn.event);
    assert.equal(item.bytes(), before, mismatch);
  }
});

test('waiting, settled or replaced checkpoints win over an earlier model start', async t => {
  const { start, turns, reopen } = fixture(t);
  for (const status of ['awaiting_approval', 'completed', 'cloned', 'blocked', 'failed', 'implementing'] as const) {
    const item = await start();
    turns.transition(item.turn.event, 'stopped');
    const latest = await item.read();
    latest.status = status;
    if (status === 'implementing') latest.sessionPlan.leadSessionName = randomUUID();
    const pending = item.store.upsert(latest);
    await Promise.all([pending, reopen(item.turn.event)]);
    assert.deepEqual(await item.read(), latest);
    assert.equal(turns.stoppedWorkerStarts(item.turn.event).length, 0);
  }
});

test('unreadable journal retains the pointer, a crash after terminal write retires it without rewriting', async t => {
  const { start, turns, reopen } = fixture(t);
  const item = await start();
  turns.transition(item.turn.event, 'stopped');
  const warnings = t.mock.method(console, 'warn', () => {});
  renameSync(item.path, item.path + '.unavailable');
  await reopen();
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(turns.stoppedWorkerStarts().length, 1);
  renameSync(item.path + '.unavailable', item.path);
  const cleanup = t.mock.method(SessionTurns.prototype, 'forgetWorkerStart', () => { throw Error('interrupted'); });
  await reopen();
  cleanup.mock.restore();
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(turns.stoppedWorkerStarts().length, 1);
  assert.equal((await item.read()).status, 'failed');
  const after = item.bytes();
  await reopen();
  assert.equal(item.bytes(), after);
  assert.equal(turns.stoppedWorkerStarts().length, 0);
});

test('abort retires the pointer as soon as terminal state is durable even if publication fails', async t => {
  const { start, turns } = fixture(t);
  const item = await start({ publish() { throw new Error('closed stream'); } });
  turns.transition(item.turn.event, 'stopped');
  await assert.rejects(item.run.finish(new DOMException('fixture', 'AbortError')), /closed stream/);
  assert.equal((await item.read()).status, 'failed');
  assert.equal(turns.stoppedWorkerStarts().length, 0);
});

test('normal abort retires the pointer, and entering the first tool retires it before execution', async t => {
  const { start, turns, reopen } = fixture(t);
  const normal = await start();
  turns.transition(normal.turn.event, 'stopped');
  assert.equal(turns.stoppedWorkerStarts().length, 1);
  await normal.run.finish(new DOMException('fixture', 'AbortError'));
  assert.equal(turns.stoppedWorkerStarts().length, 0);
  const bytes = normal.bytes();
  await reopen();
  assert.equal(normal.bytes(), bytes);
  assert.equal((await normal.read()).status, 'failed');
  const other = await start();
  let called = false;
  const tool = other.run.wrap(defineTool({ name: 'coding_repo_list_files', description: 'fixture', run: () => {
    called = true;
    turns.transition(other.turn.event, 'stopped');
    assert.equal(turns.stoppedWorkerStarts().length, 0);
    return JSON.stringify({ files: [] });
  } }));
  await runToolDirect(tool, {});
  assert.equal(called, true);
  assert.equal(turns.stoppedWorkerStarts().length, 0);
  await reopen();
  assert.equal((await other.read()).status, 'implementing');
});
