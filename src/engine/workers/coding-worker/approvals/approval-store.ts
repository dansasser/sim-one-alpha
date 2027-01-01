import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { lock } from 'proper-lockfile';
import type {
  CodingApprovalDecision,
  CodingApprovalRecord,
  CodingApprovalRequest,
  CodingApprovalStatus,
} from '../../../../engine/workers/coding-worker/approvals/approval-types.js';

export interface CodingApprovalStore {
  getRecord(requestId: string): Promise<CodingApprovalRecord | undefined>;
  /** One decision per bound operation, including parallel Flue tool batches. */
  getOrInsertBound(record: CodingApprovalRecord): Promise<CodingApprovalRecord>;
  upsertRecord(record: CodingApprovalRecord, guard?: (current: CodingApprovalRecord | undefined) => void): Promise<void>;
  listRecords(taskId?: string): Promise<CodingApprovalRecord[]>;
}

export class InMemoryCodingApprovalStore implements CodingApprovalStore {
  readonly #records = new Map<string, CodingApprovalRecord>();

  async getOrInsertBound(record: CodingApprovalRecord): Promise<CodingApprovalRecord> {
    const existing = [...this.#records.values()].find(item => item.request.dedupeKey === record.request.dedupeKey);
    if (existing) return cloneRecord(existing);
    this.#records.set(record.request.id, cloneRecord(record));
    return cloneRecord(record);
  }

  async getRecord(requestId: string): Promise<CodingApprovalRecord | undefined> {
    const record = this.#records.get(requestId);
    return record ? cloneRecord(record) : undefined;
  }

  async upsertRecord(record: CodingApprovalRecord, guard?: (current: CodingApprovalRecord | undefined) => void): Promise<void> {
    guard?.(this.#records.get(record.request.id));
    this.#records.set(record.request.id, cloneRecord(record));
  }

  async listRecords(taskId?: string): Promise<CodingApprovalRecord[]> {
    const records = [...this.#records.values()];
    return records
      .filter((record) => !taskId || record.request.taskId === taskId)
      .map((record) => cloneRecord(record));
  }
}

// Worker and ingress services can open the same store independently. Queue
// local callers before they compete for the cross-process lock or its retries.
const fileTails = new Map<string, Promise<unknown>>();

export class JsonFileCodingApprovalStore implements CodingApprovalStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
  }

  static atStateRoot(stateRoot: string): JsonFileCodingApprovalStore {
    return new JsonFileCodingApprovalStore(join(stateRoot, 'approvals.json'));
  }

  async getOrInsertBound(record: CodingApprovalRecord): Promise<CodingApprovalRecord> {
    return this.#withFileLock(async () => {
      const records = await this.readRecords();
      const existing = records.find(item => item.request.dedupeKey === record.request.dedupeKey);
      if (existing) return existing;
      await this.writeRecords([...records, record]);
      return record;
    });
  }

  async getRecord(requestId: string): Promise<CodingApprovalRecord | undefined> {
    return this.#withFileLock(async () => {
      const record = (await this.readRecords()).find((entry) => entry.request.id === requestId);
      return record ? cloneRecord(record) : undefined;
    });
  }

  async upsertRecord(record: CodingApprovalRecord, guard?: (current: CodingApprovalRecord | undefined) => void): Promise<void> {
    return this.#withFileLock(async () => {
      const records = await this.readRecords();
      const index = records.findIndex((entry) => entry.request.id === record.request.id);
      guard?.(records[index]);
      if (index >= 0) {
        records[index] = cloneRecord(record);
      } else {
        records.push(cloneRecord(record));
      }
      await this.writeRecords(records);
    });
  }

  async listRecords(taskId?: string): Promise<CodingApprovalRecord[]> {
    return this.#withFileLock(async () => {
      return (await this.readRecords())
        .filter((record) => !taskId || record.request.taskId === taskId)
        .map((record) => cloneRecord(record));
    });
  }

  async #withFileLock<T>(job: () => Promise<T>): Promise<T> {
    const previous = fileTails.get(this.filePath) ?? Promise.resolve();
    const next = previous.then(() => this.#withDiskLock(job));
    // Only the queue recovers from failure. The caller receives the original error.
    const tail = next.catch(() => undefined);
    fileTails.set(this.filePath, tail);
    try {
      return await next;
    } finally {
      if (fileTails.get(this.filePath) === tail) fileTails.delete(this.filePath);
    }
  }

  async #withDiskLock<T>(job: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const release = await lock(this.filePath, {
      realpath: false,
      stale: 5000,
      update: 1000,
      retries: {
        retries: 10,
        factor: 2,
        minTimeout: 20,
        maxTimeout: 1000,
      },
    });
    try {
      return await job();
    } finally {
      await release();
    }
  }

  private async readRecords(): Promise<CodingApprovalRecord[]> {
    try {
      const data = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(data)) {
        return [];
      }
      return data.filter(isApprovalRecord).map((record) => cloneRecord(record));
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }
      throw error;
    }
  }

  private async writeRecords(records: CodingApprovalRecord[]): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tempPath = `${this.filePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const handle = await open(tempPath, 'w', 0o644);
    try {
      await handle.writeFile(`${JSON.stringify(records, null, 2)}\n`, 'utf8');
      await handle.sync();
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
    }
    await rename(tempPath, this.filePath);
  }
}

function isApprovalRecord(value: unknown): value is CodingApprovalRecord {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Partial<CodingApprovalRecord>;
  return Boolean(
    record.request &&
      typeof record.request.id === 'string' &&
      typeof record.request.taskId === 'string' &&
      typeof record.request.actionType === 'string' &&
      isApprovalStatus(record.status) &&
      typeof record.updatedAt === 'string',
  );
}

function isApprovalStatus(value: unknown): value is CodingApprovalStatus {
  return (
    value === 'pending' ||
    value === 'approved' ||
    value === 'denied' ||
    value === 'expired' ||
    value === 'cancelled'
  );
}

function cloneRecord(record: CodingApprovalRecord): CodingApprovalRecord;
function cloneRecord(record: CodingApprovalRecord): CodingApprovalRecord {
  return {
    request: {
      ...record.request,
      ...(record.request.metadata ? { metadata: { ...record.request.metadata } } : {}),
    },
    status: record.status,
    ...(record.decision ? { decision: cloneDecision(record.decision) } : {}),
    ...(record.fileEditClaimedAt !== undefined ? { fileEditClaimedAt: record.fileEditClaimedAt } : {}),
    ...(record.execution ? { execution: { ...record.execution } } : {}),
    updatedAt: record.updatedAt,
  };
}

function cloneDecision(decision: CodingApprovalDecision): CodingApprovalDecision {
  return { ...decision };
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT',
  );
}
