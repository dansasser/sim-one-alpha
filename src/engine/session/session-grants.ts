import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatSessionRecord } from './session-database.js';
import { originalCollectionId } from '../rag/collection-scope.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const grantPrefix = 'simone_session_';

interface GrantScope {
  sessionId: string;
  projectId: string;
  collection: string;
  revision: string;
  title?: string;
  titleRevision: number;
}

export type Permission = 'send' | 'stop' | 'decide' | 'create' | 'rename';
export type Access = GrantScope & { grantId: string; permissions: Permission[] };

interface StoredGrant {
  id: string;
  session_id: string;
  revision: string;
}

// A session grant is an opaque capability. The owner never exports their own API secret.
// Keep grant data in the same SQLite transaction domain as sessions and their generations.
export class SessionGrants {
  constructor(
    private readonly db: DatabaseSync,
    private readonly getSession: (id: string) => ChatSessionRecord | null,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_read_grants (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        revision TEXT NOT NULL,
        label TEXT NOT NULL,
        token_digest TEXT NOT NULL UNIQUE,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        last_read_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS session_permissions (
        grant_id TEXT PRIMARY KEY REFERENCES session_read_grants(id) ON DELETE CASCADE,
        rights TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_children (
        grant_id TEXT NOT NULL REFERENCES session_read_grants(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        revision TEXT NOT NULL, intent TEXT NOT NULL, title TEXT NOT NULL,
        PRIMARY KEY (grant_id, intent), UNIQUE(grant_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS session_child_projects (
        session_id TEXT PRIMARY KEY REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS session_child_project_rebind
        AFTER UPDATE OF origin, actor_id, conversation_id, thread_id, archived_at ON chat_sessions
        WHEN NEW.origin IS NOT OLD.origin OR NEW.actor_id IS NOT OLD.actor_id
          OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.thread_id IS NOT OLD.thread_id
          OR NEW.archived_at IS NOT OLD.archived_at BEGIN
          DELETE FROM session_child_projects WHERE session_id = OLD.session_id;
        END;
      CREATE TRIGGER IF NOT EXISTS session_child_rebind
        AFTER UPDATE OF origin, actor_id, conversation_id, thread_id, archived_at ON chat_sessions
        WHEN NEW.origin IS NOT OLD.origin OR NEW.actor_id IS NOT OLD.actor_id
          OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.thread_id IS NOT OLD.thread_id
          OR NEW.archived_at IS NOT OLD.archived_at BEGIN
          DELETE FROM session_children WHERE session_id = OLD.session_id;
        END;
      CREATE INDEX IF NOT EXISTS session_read_grants_session
        ON session_read_grants(session_id, issued_at DESC);
      CREATE TRIGGER IF NOT EXISTS session_read_grants_delete
        AFTER DELETE ON chat_sessions BEGIN
          DELETE FROM session_read_grants WHERE session_id = OLD.session_id;
        END;
      CREATE TRIGGER IF NOT EXISTS session_read_grants_rebind
        AFTER UPDATE OF origin, actor_id, conversation_id, thread_id, archived_at ON chat_sessions
        WHEN NEW.origin IS NOT OLD.origin OR NEW.actor_id IS NOT OLD.actor_id
          OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.thread_id IS NOT OLD.thread_id
          OR NEW.archived_at IS NOT OLD.archived_at BEGIN
          DELETE FROM session_read_grants WHERE session_id = OLD.session_id;
        END;
    `);
  }

  // Resolve by exact primary key. Calling the TUI resume resolver would touch active state
  // and permit aliases. No shared request can supply an actor, origin or workspace path.
  preview(id: string, defaultProject: string): GrantScope | null {
    const session = this.getSession(id);
    if (!session || session.origin !== 'tui' || session.archivedAt ||
        !session.actorId?.trim() || !session.conversationId?.trim()) return null;
    const scopes = this.db.prepare(`
      SELECT DISTINCT connector, actor_id, conversation_id, thread_id,
        COALESCE(NULLIF(project_id, ''), ?) AS project
      FROM normalized_message_events WHERE session_id = ? LIMIT 2
    `).all(defaultProject, id);
    const scope = scopes[0];
    if (scopes.length > 1 || (scope && (scope.connector !== 'tui' ||
        scope.actor_id !== session.actorId || scope.conversation_id !== session.conversationId ||
        scope.thread_id !== (session.threadId ?? null)))) return null;
    // A newly allocated desktop child has no messages yet. Bind the original
    // project before preview so reopening it cannot select a gateway default.
    const inherited = this.db.prepare('SELECT project_id FROM session_child_projects WHERE session_id = ?')
      .get(id)?.project_id;
    if (inherited !== undefined && scope && scope.project !== inherited) return null;
    const projectId = scope ? scope.project : inherited ?? defaultProject;
    if (typeof projectId !== 'string' || !projectId.trim()) return null;
    const collection = originalCollectionId('tui', session.actorId, session.conversationId, projectId);
    const revision = digest(JSON.stringify([id, session.createdAt, session.threadId, collection]));
    if (typeof session.titleRevision !== 'number' || !Number.isSafeInteger(session.titleRevision)) return null;
    return { sessionId: id, projectId, collection, revision, title: session.displayName ?? session.title,
      titleRevision: session.titleRevision };
  }

  issue(id: string, project: string, revision: string, label: string, ttlSeconds: number, permissions: Permission[] = [], restoreDesktopChildren = false) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const scope = this.preview(id, project);
      if (scope?.revision !== revision) return null;
      const token = grantPrefix + randomBytes(32).toString('base64url');
      const grantId = randomUUID();
      const now = Date.now();
      const expiresAt = now + ttlSeconds * 1000;
      this.db.prepare(`INSERT INTO session_read_grants
        (id, session_id, revision, label, token_digest, issued_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(grantId, id, revision, label, digest(token), now, expiresAt);
      this.db.prepare('INSERT INTO session_permissions VALUES (?, ?)').run(grantId, JSON.stringify(permissions));
      if (restoreDesktopChildren) {
        // Prior grants prove lineage only. Snapshot validated children under the new rights.
        const candidates = this.db.prepare(`
          SELECT DISTINCT c.session_id, c.revision
          FROM session_read_grants g JOIN session_children c ON c.grant_id = g.id
          WHERE g.session_id = ? AND g.revision = ? AND c.session_id <> ?
        `).all(id, revision, id);
        const attach = this.db.prepare('INSERT INTO session_children VALUES (?, ?, ?, ?, ?)');
        for (const row of candidates) {
          const child = this.preview(String(row.session_id), project);
          if (!child || child.revision !== row.revision || child.collection !== scope.collection) continue;
          // Creation intents are UUIDs scoped to their issuing grant.
          attach.run(grantId, child.sessionId, child.revision, 'restore:' + child.sessionId, child.title ?? '');
        }
      }
      this.db.exec('COMMIT');
      return { grantId, token, expiresAt };
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }

  list(id: string) {
    return this.db.prepare(`SELECT id AS grantId, label, issued_at AS issuedAt,
      expires_at AS expiresAt, revoked_at AS revokedAt, last_read_at AS lastReadAt
      FROM session_read_grants WHERE session_id = ? ORDER BY issued_at DESC`).all(id);
  }

  revoke(sessionId: string, grantId: string): void {
    this.db.prepare(`UPDATE session_read_grants SET revoked_at = ?
      WHERE session_id = ? AND id = ? AND revoked_at IS NULL`).run(Date.now(), sessionId, grantId);
  }

  resolve(token: string, project: string, requestedId?: string): GrantScope | null {
    const access = this.authorize(token, project, requestedId);
    if (!access) return null;
    const { permissions: _permissions, grantId: _grantId, ...scope } = access;
    return scope;
  }

  authorize(token: string, project: string, requestedId?: string): Access | null {
    if (!token.startsWith(grantPrefix) || token.length !== grantPrefix.length + 43) return null;
    const row = this.db.prepare(`SELECT id, session_id, revision
      FROM session_read_grants WHERE token_digest = ? AND revoked_at IS NULL AND expires_at > ?`)
      .get(digest(token), Date.now()) as StoredGrant | undefined;
    return this.validatedAccess(row, project, requestedId);
  }

  // Internal recovery only. The id must come from the persisted authorized
  // decision, never from a request parameter. Keep the bearer check at ingress.
  authorizeById(grantId: string, project: string, id: string): Access | undefined {
    const row = this.db.prepare(`SELECT id, session_id, revision
      FROM session_read_grants WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`)
      .get(grantId, Date.now()) as StoredGrant | undefined;
    return this.validatedAccess(row, project, id, false) ?? undefined;
  }

  private validatedAccess(row: StoredGrant | undefined, project: string, requestedId?: string, touch = true): Access | null {
    if (!row) return null;
    let scope = this.preview(row.session_id, project);
    if (!scope || row.revision !== scope.revision) return null;
    if (requestedId !== undefined && requestedId !== row.session_id) {
      const child = this.db.prepare('SELECT revision FROM session_children WHERE grant_id = ? AND session_id = ?')
        .get(row.id, requestedId);
      if (!child) return null;
      const original = scope.collection;
      scope = this.preview(requestedId, project);
      if (!scope || scope.revision !== child.revision || scope.collection !== original) return null;
    }
    const rights = this.db.prepare('SELECT rights FROM session_permissions WHERE grant_id = ?').get(row.id);
    const permissions: Permission[] = JSON.parse(String(rights?.rights ?? '[]'));
    if (!touch) return { ...scope, permissions, grantId: row.id };
    const now = Date.now();
    const updated = this.db.prepare(`UPDATE session_read_grants SET last_read_at = ?
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`).run(now, row.id, now);
    return updated.changes === 1 ? { ...scope, permissions, grantId: row.id } : null;
  }

  children(grant: Access) {
    return this.db.prepare('SELECT session_id FROM session_children WHERE grant_id = ? ORDER BY rowid DESC')
      .all(grant.grantId).map(row => String(row.session_id));
  }

  create(grant: Access, intent: string, title: string, project: string, allocate: () => string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const active = this.authorizeById(grant.grantId, project, grant.sessionId);
      if (!active?.permissions.includes('create') || active.revision !== grant.revision) return null;
      const prior = this.db.prepare('SELECT session_id, title FROM session_children WHERE grant_id = ? AND intent = ?')
        .get(grant.grantId, intent);
      if (prior) return prior.title === title ? String(prior.session_id) : null;
      const id = allocate();
      this.db.prepare('INSERT INTO session_child_projects (session_id, project_id) VALUES (?, ?)')
        .run(id, active.projectId);
      const child = this.preview(id, project);
      if (!child || child.collection !== active.collection) return null;
      this.db.prepare('INSERT INTO session_children VALUES (?, ?, ?, ?, ?)')
        .run(grant.grantId, id, child.revision, intent, title);
      this.db.exec('COMMIT');
      return id;
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }
}
