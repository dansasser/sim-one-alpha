import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { GoromboSessionDatabase } from '../engine/session/session-database.js';

function fresh(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'session-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'sessions.sqlite');
}

test('first open publishes sessions, FTS, turns and grants in one WAL commit', t => {
  const file = fresh(t);
  const db = new GoromboSessionDatabase(file);
  try {
    // A WAL frame has a 24-byte header. Only a transaction's final frame
    // has a nonzero database size. Inspect before the last handle closes.
    const wal = readFileSync(file + '-wal');
    const frame = 24 + wal.readUInt32BE(8);
    assert.equal((wal.length - 32) % frame, 0);
    const commits: number[] = [];
    for (let offset = 32; offset < wal.length; offset += frame) {
      if (wal.readUInt32BE(offset + 4)) commits.push(offset);
    }
    assert.deepEqual(commits, [wal.length - frame]);
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      for (const table of ['chat_sessions', 'session_memory_fts', 'session_turns', 'session_worker_starts', 'session_read_grants']) {
        assert.ok(reader.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table), table);
      }
    } finally { reader.close(); }
    const now = new Date().toISOString();
    db.recordSessionMemoryChunk({ storageKey: 'record', harnessName: 'product', sessionName: 'one',
      entryId: 'entry', kind: 'note', title: 'Title', content: 'preserved sentinel', tokenEstimate: 2,
      metadata: {}, createdAt: now, updatedAt: now });
    db.migrate();
  } finally { db.close(); }
  const again = new GoromboSessionDatabase(file);
  try {
    assert.equal(again.searchSessionMemory({ text: 'sentinel', sessionId: 'one' })[0]?.content, 'preserved sentinel');
  } finally { again.close(); }
});

test('a late grant migration error rolls back earlier schema and data changes and releases the writer', t => {
  const file = fresh(t);
  const old = new DatabaseSync(file);
  try {
    old.exec(`CREATE TABLE active_sessions (
        active_key TEXT PRIMARY KEY, surface TEXT NOT NULL, connector TEXT NOT NULL, actor_id TEXT,
        conversation_id TEXT, thread_id TEXT, session_id TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO active_sessions VALUES ('key', 'tui', 'tui', NULL, NULL, NULL, 'prior', 'before');
      CREATE TABLE session_read_grants(id TEXT PRIMARY KEY);`);
  } finally { old.close(); }

  // The grant index lacks session_id, after migrate() has removed the legacy
  // TUI pointer and SessionTurns has created its tables.
  assert.throws(() => new GoromboSessionDatabase(file), /no such column: session_id/);
  const check = new DatabaseSync(file);
  try {
    check.exec('BEGIN IMMEDIATE');
    assert.equal(check.prepare('SELECT session_id FROM active_sessions').get()?.session_id, 'prior');
    assert.deepEqual(check.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all().map(row => row.name), ['active_sessions', 'session_read_grants']);
    assert.equal(check.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    check.exec('DROP TABLE session_read_grants; COMMIT');
  } finally { check.close(); }
  const repaired = new GoromboSessionDatabase(file);
  try { assert.deepEqual(repaired.turns.pending(), []); }
  finally { repaired.close(); }
});

test('two simultaneous first opens both see a complete, writable session database', async t => {
  const file = fresh(t);
  const workerSource = `
    import { once } from 'node:events';
    import { parentPort, workerData } from 'node:worker_threads';
    const { GoromboSessionDatabase } = await import(workerData.module);
    parentPort.postMessage('ready');
    await once(parentPort, 'message');
    const db = new GoromboSessionDatabase(workerData.file);
    try {
      db.turns.pending();
      db.createChatSession({ origin: 'tui', actorId: workerData.id, conversationId: workerData.id });
    } finally { db.close(); }
  `;
  const workers = ['a', 'b'].map(id => new Worker(new URL('data:text/javascript,' + encodeURIComponent(workerSource)), {
    execArgv: [], workerData: { id, file, module: new URL('../engine/session/session-database.js', import.meta.url).href },
  }));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const done = workers.map(worker => once(worker, 'exit'));
    for (const worker of workers) worker.postMessage('open');
    assert.deepEqual(await Promise.all(done), [[0], [0]]);
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(check.prepare('SELECT actor_id FROM chat_sessions ORDER BY actor_id').all().map(row => row.actor_id), ['a', 'b']);
    assert.equal(check.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { check.close(); }
});
