import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type TurnState = 'reserved' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'uncertain';
export interface Turn {
  session: string; intent: string; digest: string; event: string; generation: number; instance: string;
  grantId: string; submission: string | null; state: TurnState; model: string;
}

const active = "state IN ('reserved','running','stopping','uncertain')";
export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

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
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn ON session_turns(session) WHERE ` + active);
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

  reserve(turn: Turn, save: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.get(turn.session, turn.intent);
      if (prior) return prior.digest === turn.digest && prior.grantId === turn.grantId ? prior : 'conflict';
      if (this.pending(turn.session).length) return 'busy';
      this.db.prepare(`INSERT INTO session_turns
        (session,intent,digest,event,generation,instance,grantId,state,model)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(turn.session, turn.intent, turn.digest, turn.event,
          turn.generation, turn.instance, turn.grantId, turn.state, turn.model);
      save();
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
