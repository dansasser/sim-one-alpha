import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as v from 'valibot';
import { GoalGraphRunStateSchema } from '../../../../core/schemas/goal-graph.js';
import type { GoalGraphRunState } from '../../../../core/schemas/goal-graph.js';
import type { CodingWorkerEvent } from '../../../../engine/workers/coding-worker/events/coding-worker-events.js';
import type {
  CodingPlanItem,
  CodingSubagentKind,
  CodingVerificationEvidence,
  CodingWorkerLoopCheckpoint,
} from '../../../../engine/workers/coding-worker/types.js';
import type { CodingWorkerSessionPlan } from '../../../../engine/workers/coding-worker/session/child-session-names.js';

export type CodingTaskRunStatus =
  | 'accepted'
  | 'triaging'
  | 'implementing'
  | 'testing'
  | 'reviewing'
  | 'github'
  | 'awaiting_approval'
  | 'cloned'
  | 'completed'
  | 'blocked'
  | 'failed';

export interface CodingTaskRunRecord {
  taskId: string;
  status: CodingTaskRunStatus;
  sessionPlan: CodingWorkerSessionPlan;
  plan: CodingPlanItem[];
  events: CodingWorkerEvent[];
  verificationEvidence: CodingVerificationEvidence[];
  checkpoint?: CodingWorkerLoopCheckpoint;
  /**
   * Durable goal-graph state for runs executed under the goal-graph coding
   * core (D15). The task-run record remains the single writable authority;
   * this state is embedded here, never persisted beside it.
   */
  goalGraph?: GoalGraphRunState;
  createdAt: string;
  updatedAt: string;
}

export interface CodingTaskRunStore {
  get(taskId: string): Promise<CodingTaskRunRecord | undefined>;
  upsert(record: CodingTaskRunRecord): Promise<void>;
  list(): Promise<CodingTaskRunRecord[]>;
}

export class InMemoryCodingTaskRunStore implements CodingTaskRunStore {
  readonly #records = new Map<string, CodingTaskRunRecord>();

  async get(taskId: string): Promise<CodingTaskRunRecord | undefined> {
    const record = this.#records.get(taskId);
    return record ? cloneRecord(record) : undefined;
  }

  async upsert(record: CodingTaskRunRecord): Promise<void> {
    this.#records.set(record.taskId, cloneRecord(record));
  }

  async list(): Promise<CodingTaskRunRecord[]> {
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

export class JsonFileCodingTaskRunStore implements CodingTaskRunStore {
  readonly #lock: <T>(job: () => Promise<T>) => Promise<T>;
  constructor(private readonly filePath: string) {
    this.#lock = getOrCreateFileLock(filePath);
  }

  static atStateRoot(stateRoot: string): JsonFileCodingTaskRunStore {
    return new JsonFileCodingTaskRunStore(join(stateRoot, 'task-runs.json'));
  }

  static atWorkspaceRoot(workspaceRoot: string): JsonFileCodingTaskRunStore {
    return JsonFileCodingTaskRunStore.atStateRoot(
      compatibilityStateRootForWorkspace(workspaceRoot),
    );
  }

  async get(taskId: string): Promise<CodingTaskRunRecord | undefined> {
    const record = (await this.readRecords()).find((entry) => entry.taskId === taskId);
    return record ? cloneRecord(record) : undefined;
  }

  async upsert(record: CodingTaskRunRecord): Promise<void> {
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

  async list(): Promise<CodingTaskRunRecord[]> {
    return (await this.readRecords()).map((record) => cloneRecord(record));
  }

  // Recovery must compare and change the same on-disk version. Never filter
  // away a sibling record or create a missing task during this operation.
  async updateIf(taskId: string, update: (record: CodingTaskRunRecord) => boolean) {
    return this.#lock(async () => {
      const rows: unknown = JSON.parse(await readFile(this.filePath, 'utf8'));
      if (!Array.isArray(rows) || !rows.every(isTaskRunRecord)) throw new Error('Invalid worker journal.');
      const matches = rows.filter(row => row.taskId === taskId);
      if (matches.length !== 1) throw new Error('Missing or ambiguous worker checkpoint.');
      if (!update(matches[0])) return;
      await this.writeRecords(rows);
    });
  }

  private async readRecords(): Promise<CodingTaskRunRecord[]> {
    try {
      const data = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(data)) {
        return [];
      }
      return data.filter(isTaskRunRecord).map((record) => cloneRecord(record));
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
  }

  private async writeRecords(records: CodingTaskRunRecord[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = this.filePath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
      await rename(temp, this.filePath);
    } finally {
      await rm(temp, { force: true });
    }
  }
}

function createAsyncMutex(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return async (job) => {
    const next = tail.then(async () => job());
    tail = next.catch(() => undefined);
    return next;
  };
}

export function statusForCodingSubagent(subagent: CodingSubagentKind): CodingTaskRunStatus {
  switch (subagent) {
    case 'triage':
      return 'triaging';
    case 'implementer':
      return 'implementing';
    case 'test-debug':
      return 'testing';
    case 'code-review':
      return 'reviewing';
    case 'github':
      return 'github';
    default: {
      const _exhaustive: never = subagent;
      throw new Error(`Unexpected coding subagent kind: ${String(_exhaustive)}`);
    }
  }
}

function isTaskRunRecord(value: unknown): value is CodingTaskRunRecord {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Partial<CodingTaskRunRecord>;
  return Boolean(
    typeof record.taskId === 'string' &&
      isTaskRunStatus(record.status) &&
      record.sessionPlan &&
      Array.isArray(record.plan) &&
      Array.isArray(record.events) &&
      Array.isArray(record.verificationEvidence) &&
      typeof record.createdAt === 'string' &&
      typeof record.updatedAt === 'string' &&
      (record.checkpoint === undefined || isLoopCheckpoint(record.checkpoint)) &&
      (record.goalGraph === undefined || isGoalGraphRunState(record.goalGraph)),
  );
}

function isGoalGraphRunState(value: unknown): value is GoalGraphRunState {
  return v.safeParse(GoalGraphRunStateSchema, value).success;
}

function isLoopCheckpoint(value: unknown): value is CodingWorkerLoopCheckpoint {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const checkpoint = value as Partial<CodingWorkerLoopCheckpoint>;
  return Boolean(
    typeof checkpoint.taskId === 'string' &&
      typeof checkpoint.status === 'string' &&
      typeof checkpoint.currentStep === 'string' &&
      typeof checkpoint.turn === 'number' &&
      typeof checkpoint.maxTurns === 'number' &&
      Array.isArray(checkpoint.plan) &&
      Array.isArray(checkpoint.approvalQueue) &&
      checkpoint.pendingEdits &&
      typeof checkpoint.pendingEdits === 'object' &&
      Array.isArray(checkpoint.pendingEdits.fileEdits) &&
      Array.isArray(checkpoint.pendingEdits.writeFiles) &&
      checkpoint.verificationResults &&
      typeof checkpoint.verificationResults === 'object' &&
      Array.isArray(checkpoint.verificationResults.requiredCommands) &&
      Array.isArray(checkpoint.verificationResults.evidence) &&
      Array.isArray(checkpoint.subagentHistory) &&
      typeof checkpoint.replanCount === 'number',
  );
}

function isTaskRunStatus(value: unknown): value is CodingTaskRunStatus {
  return (
    value === 'accepted' ||
    value === 'triaging' ||
    value === 'implementing' ||
    value === 'testing' ||
    value === 'reviewing' ||
    value === 'github' ||
    value === 'awaiting_approval' ||
    value === 'cloned' ||
    value === 'completed' ||
    value === 'blocked' ||
    value === 'failed'
  );
}

function cloneRecord(record: CodingTaskRunRecord): CodingTaskRunRecord;
function cloneRecord(record: CodingTaskRunRecord): CodingTaskRunRecord {
  return {
    taskId: record.taskId,
    status: record.status,
    sessionPlan: {
      ...record.sessionPlan,
      childSessions: { ...record.sessionPlan.childSessions },
    },
    plan: record.plan.map((item) => ({ ...item })),
    events: record.events.map((event) => ({
      ...event,
      ...(event.evidence ? { evidence: [...event.evidence] } : {}),
    })),
    verificationEvidence: record.verificationEvidence.map((item) => ({ ...item })),
    ...(record.checkpoint ? { checkpoint: cloneCheckpoint(record.checkpoint) } : {}),
    ...(record.goalGraph ? { goalGraph: cloneGoalGraphRunState(record.goalGraph) } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function cloneGoalGraphRunState(state: GoalGraphRunState): GoalGraphRunState {
  return {
    graph: {
      revision: state.graph.revision,
      goal: state.graph.goal,
      nodes: state.graph.nodes.map((node) => ({
        ...node,
        dependsOn: [...node.dependsOn],
      })),
    },
    loop: { ...state.loop },
    ...(state.lastCheck
      ? {
          lastCheck: {
            ...state.lastCheck,
            results: state.lastCheck.results.map((result) => ({ ...result })),
          },
        }
      : state.lastCheck === null ? { lastCheck: null } : {}),
    budgets: { ...state.budgets },
    ...(state.discoveredCheck ? { discoveredCheck: { ...state.discoveredCheck } } : {}),
    ...(state.conventionsBrief ? { conventionsBrief: { ...state.conventionsBrief } } : {}),
  };
}

function cloneCheckpoint(checkpoint: CodingWorkerLoopCheckpoint): CodingWorkerLoopCheckpoint {
  return {
    taskId: checkpoint.taskId,
    status: checkpoint.status,
    currentStep: checkpoint.currentStep,
    turn: checkpoint.turn,
    maxTurns: checkpoint.maxTurns,
    plan: checkpoint.plan.map((item) => ({ ...item })),
    approvalQueue: checkpoint.approvalQueue.map((item) => ({ ...item })),
    pendingEdits: {
      fileEdits: checkpoint.pendingEdits.fileEdits.map((edit) => ({ ...edit })),
      writeFiles: checkpoint.pendingEdits.writeFiles.map((write) => ({ ...write })),
    },
    verificationResults: {
      requiredCommands: checkpoint.verificationResults.requiredCommands.map((command) => ({ ...command })),
      evidence: checkpoint.verificationResults.evidence.map((item) => ({ ...item })),
    },
    subagentHistory: checkpoint.subagentHistory.map((result) => ({ ...result })),
    replanCount: checkpoint.replanCount,
    ...(checkpoint.lastFailureSummary ? { lastFailureSummary: checkpoint.lastFailureSummary } : {}),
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

function compatibilityStateRootForWorkspace(workspaceRoot: string): string {
  const workspaceOwner = dirname(resolve(workspaceRoot));
  const runtimeRoot = basename(workspaceOwner) === '.gorombo'
    ? workspaceOwner
    : join(workspaceOwner, '.gorombo');
  return join(runtimeRoot, 'coding-worker');
}
