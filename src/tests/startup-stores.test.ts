import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { baseProtocolSeeds } from '../core/protocols/protocol-provider.js';
import { SqliteProtocolProvider } from '../core/protocols/sqlite-protocol-provider.js';
import { createCapabilityStore } from '../engine/capabilities/capability-store.js';

function fresh(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'startup-stores-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'store.sqlite');
}

function commits(path: string) {
  const wal = readFileSync(path + '-wal');
  const frame = 24 + wal.readUInt32BE(8);
  assert.equal((wal.length - 32) % frame, 0);
  let count = 0;
  // A nonzero database size in a frame header marks a committed transaction.
  for (let pos = 32; pos < wal.length; pos += frame) if (wal.readUInt32BE(pos + 4)) count++;
  return count;
}

test('first open commits one complete transaction per store', t => {
  const protocols = fresh(t);
  const capabilities = fresh(t);
  const provider = new SqliteProtocolProvider(protocols);
  const store = createCapabilityStore({ dbPath: capabilities });
  try {
    assert.equal(provider.listProtocols().length, baseProtocolSeeds.length);
    assert.deepEqual(store.list(), []);
    assert.deepEqual([commits(protocols), commits(capabilities)], [1, 1]);
  } finally { provider.close(); store.close(); }
});

for (const failure of ['seed insert', 'stale cleanup']) {
  test(`a failed ${failure} rolls back protocol upgrades and preserves user overrides`, t => {
    const path = fresh(t);
    const provider = new SqliteProtocolProvider(path);
    const [first, override] = baseProtocolSeeds;
    try {
      for (const id of [override.id, 'private-rule', 'obsolete']) {
        provider.addProtocol({ id, name: 'Custom', description: 'Fixture', rules: ['Keep'], enabled: false });
      }
    } finally { provider.close(); }
    const db = new DatabaseSync(path);
    try {
      db.prepare("DELETE FROM protocols WHERE source = 'seed' AND id <> ?").run(first.id);
      db.exec(`DROP INDEX idx_protocols_enabled_priority;
        ALTER TABLE protocols DROP COLUMN tags;
        UPDATE protocols SET scope = 'base', source = 'seed' WHERE id = 'obsolete';
        UPDATE protocols SET name = 'Before', updated_at = 'original' WHERE source = 'seed';
        CREATE TRIGGER interrupt BEFORE ${failure === 'seed insert'
          ? "INSERT ON protocols WHEN NEW.scope = 'base' AND (SELECT count(*) FROM protocols) > 4"
          : "DELETE ON protocols WHEN OLD.id = 'obsolete'"}
        BEGIN SELECT RAISE(ABORT, 'interrupted refresh'); END;`);
      const snapshot = () => ({
        schema: db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(),
        rows: db.prepare('SELECT * FROM protocols ORDER BY id').all(),
      });
      const before = snapshot();
      assert.throws(() => new SqliteProtocolProvider(path), /interrupted refresh/);
      assert.deepEqual(snapshot(), before);
      db.exec('DROP TRIGGER interrupt');
      const reopened = new SqliteProtocolProvider(path);
      try {
        assert.equal(reopened.getProtocol('obsolete'), undefined);
        assert.equal(reopened.getProtocol(first.id)?.name, first.name);
        assert.equal(reopened.listProtocols().length, baseProtocolSeeds.length + 1);
        for (const id of [override.id, 'private-rule']) {
          const row = db.prepare('SELECT * FROM protocols WHERE id = ?').get(id);
          assert.deepEqual({ ...row }, { ...before.rows.find(prev => prev.id === id), tags: null });
        }
      } finally { reopened.close(); }
    } finally { db.close(); }
  });
}

test('a failed unique capability index leaves the old registry and disabled records intact', t => {
  const dbPath = fresh(t);
  const store = createCapabilityStore({ dbPath });
  try {
    store.insert({ kind: 'skill', id: 'shared', name: 'Existing', description: 'Fixture',
      source: 'local', sourceRef: 'private', enabled: false, config: {}, version: null,
      installedAt: 'before', updatedAt: 'before', installedBy: 'cli' });
  } finally { store.close(); }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`DROP INDEX idx_capabilities_kind_enabled;
      DROP INDEX idx_capabilities_id_unique;
      INSERT INTO capabilities SELECT id, 'tool', name, description, source, source_ref, version,
        enabled, config_json, installed_at, updated_at, installed_by FROM capabilities;`);
    const rows = () => db.prepare('SELECT * FROM capabilities ORDER BY kind').all();
    const before = rows();
    assert.throws(() => createCapabilityStore({ dbPath }), /UNIQUE constraint failed/);
    assert.deepEqual(rows(), before);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_capabilities_kind_enabled'").get(), undefined);
    db.exec("DELETE FROM capabilities WHERE kind = 'tool'");
    const reopened = createCapabilityStore({ dbPath });
    try { assert.deepEqual(rows(), [before[0]]); }
    finally { reopened.close(); }
  } finally { db.close(); }
});
