import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import * as v from 'valibot';
import {
  GoalLoopStateSchema,
  GoalTaskGraphSchema,
  GoalLoopBudgetsSchema,
} from '../../../../core/schemas/goal-graph.js';
import type {
  GoalLoopState,
  GoalTaskGraph,
  GoalLoopBudgets,
} from '../../../../core/schemas/goal-graph.js';
import { LedgerDoc } from './evidence-ledger.js';

/**
 * Durable research run store (researcher worker execution core).
 *
 * Mirrors the coding worker's sanctioned task-run store pattern: the record is
 * the single writable authority, persisted as JSON under a trusted state root,
 * and keyed by a deterministic task id (never model-set) so state survives
 * across invocations. Flue delegates have no instance-scoped persistent state,
 * so the researcher worker persists here instead of using usePersistentState.
 *
 * The research run state reuses the shared goal-loop contracts (GoalLoopState,
 * GoalTaskGraph, GoalLoopBudgets — the same state machine the coding worker
 * runs) and adds the evidence ledger, which is the researcher's evidence
 * mechanism. Coding-only fields (discoveredCheck, conventionsBrief, check
 * runs) are deliberately absent: the researcher verifies with evidence, not
 * run_checks.
 */

export type ResearchRunStatus =
  | 'accepted'
  | 'researching'
  | 'completed'
  | 'blocked'
  | 'failed';

/** The durable state a research run carries: loop + task graph + evidence ledger. */
export interface ResearchRunState {
  loop: GoalLoopState;
  graph: GoalTaskGraph;
  ledger: LedgerDoc;
  usedSearchSnippets?: boolean;
}

export interface ResearchRunRecord {
  taskId: string;
  status: ResearchRunStatus;
  state: ResearchRunState;
  budgets: GoalLoopBudgets;
  /** Workspace-relative or absolute path of the written report, once written. */
  reportPath?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchRunStore {
  get(taskId: string): Promise<ResearchRunRecord | undefined>;
  upsert(record: ResearchRunRecord): Promise<void>;
  list(): Promise<ResearchRunRecord[]>;
}

export class InMemoryResearchRunStore implements ResearchRunStore {
  readonly #records = new Map<string, ResearchRunRecord>();

  async get(taskId: string): Promise<ResearchRunRecord | undefined> {
    const record = this.#records.get(taskId);
    return record ? cloneRecord(record) : undefined;
  }

  async upsert(record: ResearchRunRecord): Promise<void> {
    this.#records.set(record.taskId, cloneRecord(record));
  }

  async list(): Promise<ResearchRunRecord[]> {
    return [...this.#records.values()].map((record) => cloneRecord(record));
  }
}

const fileLocks = new Map<string, <T>(job: () => Promise<T>) => Promise<T>>();

function getOrCreateFileLock(filePath: string): <T>(job: () => Promise<T>) => Promise<T> {
  const existing = fileLocks.get(filePath);
  if (existing) {
    return existing;
  }
  const lock = createAsyncMutex();
  fileLocks.set(filePath, lock);
  return lock;
}

export class JsonFileResearchRunStore implements ResearchRunStore {
  readonly #lock: <T>(job: () => Promise<T>) => Promise<T>;

  constructor(private readonly filePath: string) {
    this.#lock = getOrCreateFileLock(filePath);
  }

  static atStateRoot(stateRoot: string): JsonFileResearchRunStore {
    return new JsonFileResearchRunStore(join(stateRoot, 'research-runs.json'));
  }

  static atWorkspaceRoot(workspaceRoot: string): JsonFileResearchRunStore {
    return JsonFileResearchRunStore.atStateRoot(
      researchStateRootForWorkspace(workspaceRoot),
    );
  }

  async get(taskId: string): Promise<ResearchRunRecord | undefined> {
    const record = (await this.#lock(() => this.readRecords())).find((entry) => entry.taskId === taskId);
    return record ? cloneRecord(record) : undefined;
  }

  async upsert(record: ResearchRunRecord): Promise<void> {
    await this.#lock(async () => {
      const records = await this.readRecords();
      const index = records.findIndex((entry) => entry.taskId === record.taskId);
      if (index >= 0) {
        records[index] = cloneRecord(record);
      } else {
        records.push(cloneRecord(record));
      }
      await this.writeRecords(records);
    });
  }

  async list(): Promise<ResearchRunRecord[]> {
    return (await this.#lock(() => this.readRecords())).map((record) => cloneRecord(record));
  }

  private async readRecords(): Promise<ResearchRunRecord[]> {
    try {
      const data = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(data)) {
        return [];
      }
      return data.filter(isResearchRunRecord).map((record) => cloneRecord(record));
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
  }

  private async writeRecords(records: ResearchRunRecord[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  }
}

export function createAsyncMutex(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return async (job) => {
    const next = tail.then(async () => job());
    tail = next.catch(() => undefined);
    return next;
  };
}

function isResearchRunRecord(value: unknown): value is ResearchRunRecord {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Partial<ResearchRunRecord>;
  return Boolean(
    typeof record.taskId === 'string' &&
      isResearchRunStatus(record.status) &&
      record.state &&
      typeof record.state === 'object' &&
      v.safeParse(GoalLoopStateSchema, record.state.loop).success &&
      v.safeParse(GoalTaskGraphSchema, record.state.graph).success &&
      isLedgerDoc(record.state.ledger) &&
      v.safeParse(GoalLoopBudgetsSchema, record.budgets).success &&
      typeof record.createdAt === 'string' &&
      typeof record.updatedAt === 'string',
  );
}

function isResearchRunStatus(value: unknown): value is ResearchRunStatus {
  return (
    value === 'accepted' ||
    value === 'researching' ||
    value === 'completed' ||
    value === 'blocked' ||
    value === 'failed'
  );
}

function isLedgerDoc(value: unknown): value is LedgerDoc {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const doc = value as Partial<LedgerDoc>;
  return (
    typeof doc.nextId === 'number' &&
    Array.isArray(doc.fetches) &&
    Array.isArray(doc.citations) &&
    Array.isArray(doc.claims)
  );
}

function cloneRecord(record: ResearchRunRecord): ResearchRunRecord {
  return {
    taskId: record.taskId,
    status: record.status,
    state: {
      ...(record.state.usedSearchSnippets === true ? { usedSearchSnippets: true } : {}),
      loop: { ...record.state.loop },
      graph: {
        revision: record.state.graph.revision,
        goal: record.state.graph.goal,
        nodes: record.state.graph.nodes.map((node) => ({
          ...node,
          dependsOn: [...node.dependsOn],
        })),
      },
      ledger: {
        nextId: record.state.ledger.nextId,
        fetches: record.state.ledger.fetches.map((fetch) => ({ ...fetch })),
        citations: record.state.ledger.citations.map((citation) => ({ ...citation })),
        claims: record.state.ledger.claims.map((claim) => ({ ...claim })),
      },
    },
    budgets: { ...record.budgets },
    ...(record.reportPath ? { reportPath: record.reportPath } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT',
  );
}

function researchStateRootForWorkspace(workspaceRoot: string): string {
  const workspaceOwner = dirname(resolve(workspaceRoot));
  const runtimeRoot =
    basename(workspaceOwner) === '.gorombo' ? workspaceOwner : join(workspaceOwner, '.gorombo');
  return join(runtimeRoot, 'researcher');
}
