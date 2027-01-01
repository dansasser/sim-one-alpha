import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type TurnState = 'reserved' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'uncertain';
export interface Turn {
  session: string; intent: string; digest: string; event: string; generation: number; instance: string;
  grantId: string; submission: string | null; state: TurnState; model: string;
}

export interface ApprovalBinding {
  sourceEvent: string;
  requestId: string;
  revision: string;
}

export interface ApprovalContinuation extends ApprovalBinding {
  attempt: string | null;
  session: string;
  intent: string;
  grantId: string;
  event: string | null;
  state: 'waiting' | 'admitted' | 'cancelled' | 'revoked' | 'expired' | 'stale';
}

const active = "state IN ('reserved','running','stopping','uncertain')";
export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

interface WorkerStart {
  event: string; delivery: string; taskId: string; stamp: string;
}

function workerStamp(turn: Turn, delivery: string, taskId: string, checkpoint: string) {
  return fingerprint(JSON.stringify([turn.session, turn.generation, turn.instance, turn.event,
    turn.submission, delivery, taskId, checkpoint]));
}

// The unique partial index arbitrates across clients. Keep admission and the
// normalized input in the same product DB transaction, before calling Flue.
export class SessionTurns {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS session_turns (
      session TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
      intent TEXT NOT NULL, digest TEXT NOT NULL, event TEXT UNIQUE NOT NULL,
      generation INTEGER NOT NULL, instance TEXT NOT NULL, grantId TEXT NOT NULL,
      submission TEXT, state TEXT NOT NULL, model TEXT NOT NULL,
      PRIMARY KEY(session, intent));
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn ON session_turns(session) WHERE ${active};
      CREATE TABLE IF NOT EXISTS session_worker_starts (
        event TEXT NOT NULL REFERENCES session_turns(event) ON DELETE CASCADE,
        delivery TEXT NOT NULL, taskId TEXT NOT NULL, stamp TEXT NOT NULL,
        PRIMARY KEY(delivery, taskId));
      CREATE TABLE IF NOT EXISTS session_approval_continuations (
        requestId TEXT PRIMARY KEY, revision TEXT NOT NULL, attempt TEXT,
        session TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        sourceEvent TEXT NOT NULL REFERENCES session_turns(event) ON DELETE CASCADE,
        grantId TEXT NOT NULL, intent TEXT NOT NULL, state TEXT NOT NULL,
        event TEXT UNIQUE REFERENCES session_turns(event) ON DELETE CASCADE,
        UNIQUE(session, intent));
      CREATE UNIQUE INDEX IF NOT EXISTS one_waiting_approval
        ON session_approval_continuations(session) WHERE state = 'waiting';`);
    if (!this.db.prepare('PRAGMA table_info(session_approval_continuations)').all().some(col => col.name === 'attempt')) {
      this.db.exec('ALTER TABLE session_approval_continuations ADD COLUMN attempt TEXT');
    }
  }

  get(session: string, intent: string) {
    return this.db.prepare('SELECT * FROM session_turns WHERE session = ? AND intent = ?')
      .get(session, intent) as unknown as Turn | undefined;
  }

  pending(session?: string) {
    return this.db.prepare('SELECT * FROM session_turns WHERE ' + active + (session ? ' AND session = ?' : ''))
      .all(...(session ? [session] : [])) as unknown as Turn[];
  }

  last(session: string) {
    return this.db.prepare('SELECT * FROM session_turns WHERE session = ? ORDER BY rowid DESC LIMIT 1')
      .get(session) as unknown as Turn | undefined;
  }

  // A temporary pointer to an untouched worker checkpoint, never a second
  // copy of task state. Only the verified delivery and accepted turn can bind it.
  trackWorkerStart(event: string, instance: string, delivery: string, taskId: string, checkpoint: string) {
    const turn = this.db.prepare(`SELECT * FROM session_turns WHERE event = ? AND instance = ?
      AND submission IS NOT NULL AND state IN ('running','stopping')`).get(event, instance) as unknown as Turn | undefined;
    if (!turn?.submission) return;
    const stamp = workerStamp(turn, delivery, taskId, checkpoint);
    this.db.prepare('INSERT INTO session_worker_starts(event, delivery, taskId, stamp) VALUES (?, ?, ?, ?)')
      .run(event, delivery, taskId, stamp);
    return () => this.forgetWorkerStart({ event, delivery, taskId, stamp });
  }

  stoppedWorkerStarts(event?: string) {
    return this.db.prepare(`SELECT w.* FROM session_worker_starts w JOIN session_turns t ON t.event = w.event
      WHERE t.state = 'stopped' AND t.submission IS NOT NULL` + (event !== undefined ? ' AND w.event = ?' : ''))
      .all(...(event !== undefined ? [event] : [])) as unknown as WorkerStart[];
  }

  matchesStoppedWorker(start: WorkerStart, checkpoint: string) {
    const turn = this.db.prepare(`SELECT t.* FROM session_worker_starts w JOIN session_turns t ON t.event = w.event
      WHERE t.state = 'stopped' AND w.event = ? AND w.delivery = ? AND w.taskId = ? AND w.stamp = ?`)
      .get(start.event, start.delivery, start.taskId, start.stamp) as unknown as Turn | undefined;
    return !!turn?.submission && start.stamp === workerStamp(turn, start.delivery, start.taskId, checkpoint);
  }

  forgetWorkerStart(start: WorkerStart) {
    this.db.prepare('DELETE FROM session_worker_starts WHERE event = ? AND delivery = ? AND taskId = ? AND stamp = ?')
      .run(start.event, start.delivery, start.taskId, start.stamp);
  }

  // Only an active, server-created continuation may supply authority to a worker.
  // A chat message or a user-provided request ID cannot create this relationship.
  approvalFor(event: string): ApprovalBinding | undefined {
    const row = this.db.prepare(`SELECT a.sourceEvent, a.requestId, a.revision
      FROM session_approval_continuations a JOIN session_turns t ON t.event = a.event
      WHERE a.event = ? AND a.state = 'admitted' AND t.state IN ('reserved','running')
        AND a.session = t.session AND a.intent = t.intent AND a.grantId = t.grantId`).get(event);
    return row ? { sourceEvent: String(row.sourceEvent), requestId: String(row.requestId),
      revision: String(row.revision) } : undefined;
  }

  continuation(requestId: string) {
    return this.db.prepare('SELECT * FROM session_approval_continuations WHERE requestId = ?')
      .get(requestId) as unknown as ApprovalContinuation | undefined;
  }

  waiting(session?: string) {
    return this.db.prepare("SELECT * FROM session_approval_continuations WHERE state = 'waiting'" +
      (session ? ' AND session = ?' : '')).all(...(session ? [session] : [])) as unknown as ApprovalContinuation[];
  }

  // Called under the approval store's compare-and-set lock, before its atomic
  // replacement. A crash here leaves an inert intent. Recovery requires the
  // matching persisted decision from the same grant, including its exact UUID.
  prepareApproval(input: Omit<ApprovalContinuation, 'event' | 'state' | 'attempt'>) {
    if (this.get(input.session, input.intent)) throw Error('Approval intent already used.');
    this.db.prepare(`INSERT INTO session_approval_continuations
      (requestId, revision, session, sourceEvent, grantId, intent, attempt, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting')`)
      .run(input.requestId, input.revision, input.session, input.sourceEvent, input.grantId, input.intent, randomUUID());
  }

  endWaiting(input: ApprovalContinuation, state: 'cancelled' | 'expired' | 'revoked' | 'stale' | 'uncommitted') {
    const operation = state === 'uncommitted' ? 'DELETE FROM session_approval_continuations'
      : 'UPDATE session_approval_continuations SET state = ?';
    // A slow recovery read may refer to a rolled-back attempt of the same
    // intent. It must never delete or cancel the owner's subsequent retry.
    this.db.prepare(operation + " WHERE requestId = ? AND intent = ? AND attempt IS ? AND state = 'waiting'")
      .run(...(state === 'uncommitted' ? [] : [state]), input.requestId, input.intent, input.attempt);
  }

  reserve(turn: Turn, save: () => void, continuation?: ApprovalContinuation) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.get(turn.session, turn.intent);
      if (prior) return prior.digest === turn.digest && prior.grantId === turn.grantId ? prior : 'conflict';
      if (this.pending(turn.session).length) return 'busy';
      const waiting = this.waiting(turn.session)[0];
      if (waiting || continuation) {
        if (!waiting || !continuation || waiting.requestId !== continuation.requestId || waiting.attempt !== continuation.attempt ||
            waiting.revision !== continuation.revision || waiting.intent !== turn.intent ||
            waiting.grantId !== turn.grantId || waiting.sourceEvent !== continuation.sourceEvent) return 'busy';
        const source = this.last(turn.session);
        if (source?.event !== waiting.sourceEvent || source.state !== 'completed' ||
            source.instance !== turn.instance || source.generation !== turn.generation) return 'conflict';
      }
      this.db.prepare(`INSERT INTO session_turns
        (session,intent,digest,event,generation,instance,grantId,state,model)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(turn.session, turn.intent, turn.digest, turn.event,
          turn.generation, turn.instance, turn.grantId, turn.state, turn.model);
      save();
      if (waiting) {
        this.db.prepare(`UPDATE session_approval_continuations SET state = 'admitted', event = ?
          WHERE requestId = ? AND state = 'waiting'`).run(turn.event, waiting.requestId);
      }
      this.db.exec('COMMIT');
      return turn;
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }

  accept(event: string, submission: string, save: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      save();
      this.db.prepare("UPDATE session_turns SET submission = ?, state = 'running' WHERE event = ? AND state = 'reserved'")
        .run(submission, event);
      this.db.exec('COMMIT');
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
  }

  transition(event: string, state: TurnState, expected?: TurnState) {
    return this.db.prepare('UPDATE session_turns SET state = ? WHERE event = ? AND ' + active +
      (expected ? ' AND state = ?' : '')).run(state, event, ...(expected ? [expected] : [])).changes === 1;
  }
}
