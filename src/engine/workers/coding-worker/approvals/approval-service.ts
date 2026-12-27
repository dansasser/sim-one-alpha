import { createCodingApprovalRequest, evaluateCodingApproval, isExpired } from '../../../../engine/workers/coding-worker/approvals/approval-policy.js';
import {
  InMemoryCodingApprovalStore,
  JsonFileCodingApprovalStore,
  type CodingApprovalStore,
} from '../../../../engine/workers/coding-worker/approvals/approval-store.js';
import type {
  CodingApprovalDecision,
  CodingApprovalActionType,
  CodingApprovalEvaluation,
  CodingApprovalMetadata,
  CodingApprovalPrincipal,
  CodingApprovalRecord,
  CodingApprovalRequest,
} from '../../../../engine/workers/coding-worker/approvals/approval-types.js';

export type CreateCodingApprovalRequestInput = Parameters<typeof createCodingApprovalRequest>[0];

export interface RecordCodingApprovalDecisionInput {
  requestId: string;
  approved: boolean;
  decidedBy: string;
  reason?: string;
  decidedAt?: string;
  authorize?: (request: CodingApprovalRequest) => boolean;
  /**
   * Authenticated principal from the transport/auth layer. Must include an
   * operator/admin role and its id must match decidedBy.
   */
  principal: CodingApprovalPrincipal;
}

export interface CodingApprovalService {
  createRequest(input: CreateCodingApprovalRequestInput): Promise<CodingApprovalRequest>;
  getRecord(requestId: string): Promise<CodingApprovalRecord | undefined>;
  listRecords(taskId?: string): Promise<CodingApprovalRecord[]>;
  recordDecision(input: RecordCodingApprovalDecisionInput): Promise<CodingApprovalDecision>;
  cancelRequest(requestId: string, reason?: string): Promise<CodingApprovalRecord>;
  resolveDecision(request: CodingApprovalRequest): Promise<CodingApprovalDecision | undefined>;
  evaluateRequest(request: CodingApprovalRequest): Promise<CodingApprovalEvaluation>;
  claimFileEdit(request: CodingApprovalRequest): Promise<void>;
  claimClone(request: CodingApprovalRequest, eventId: string): Promise<void>;
  settleClone(request: CodingApprovalRequest, eventId: string, outcome: CloneOutcome): Promise<void>;
}

interface CloneOutcome { status: 'cloned' | 'failed'; summary: string }

// Duplicate settlements still fail. Only recovery may inspect the persisted winner.
export class CloneAlreadySettledError extends Error {}

export function createInMemoryCodingApprovalService(
  store: CodingApprovalStore = new InMemoryCodingApprovalStore(),
): CodingApprovalService {
  return new DefaultCodingApprovalService(store);
}

export function createFileCodingApprovalService(stateRoot: string): CodingApprovalService {
  return new DefaultCodingApprovalService(JsonFileCodingApprovalStore.atStateRoot(stateRoot));
}

function requirePending(current?: CodingApprovalRecord) {
  if (current?.status !== 'pending') throw new Error('Approval request is not pending.');
}

class DefaultCodingApprovalService implements CodingApprovalService {
  constructor(private readonly store: CodingApprovalStore) {}

  async createRequest(input: CreateCodingApprovalRequestInput): Promise<CodingApprovalRequest> {
    const request = createCodingApprovalRequest(input);
    if ((request.actionType === 'repo.clone' && request.metadata?.remoteUrl && request.metadata.workspaceRoot) ||
        (request.actionType === 'file.edit' && request.metadata?.fileEditBinding === 1)) {
      return (await this.store.getOrInsertBound({
        request, status: 'pending', updatedAt: request.createdAt,
      })).request;
    }
    const existing = (await this.store.listRecords(request.taskId)).find(
      (record) => record.request.dedupeKey === request.dedupeKey,
    );
    if (existing?.status === 'pending') {
      if (isExpired(existing.request)) {
        await this.store.upsertRecord({
          ...existing,
          status: 'expired',
          updatedAt: new Date().toISOString(),
        });
      }
      return existing.request;
    }

    await this.store.upsertRecord({
      request,
      status: 'pending',
      updatedAt: request.createdAt,
    });
    return request;
  }

  async getRecord(requestId: string): Promise<CodingApprovalRecord | undefined> {
    const record = await this.store.getRecord(requestId);
    if (record?.status === 'pending' && isExpired(record.request)) {
      const expired = {
        ...record,
        status: 'expired' as const,
        updatedAt: new Date().toISOString(),
      };
      await this.store.upsertRecord(expired, requirePending);
      return expired;
    }
    return record;
  }

  async listRecords(taskId?: string): Promise<CodingApprovalRecord[]> {
    const records = await this.store.listRecords(taskId);
    const now = new Date().toISOString();
    const normalized = await Promise.all(
      records.map(async (record) => {
        if (record.status === 'pending' && isExpired(record.request)) {
          const expired = { ...record, status: 'expired' as const, updatedAt: now };
          await this.store.upsertRecord(expired, requirePending);
          return expired;
        }
        return record;
      }),
    );
    return normalized;
  }

  async recordDecision(input: RecordCodingApprovalDecisionInput): Promise<CodingApprovalDecision> {
    if (!input.decidedBy.trim()) {
      throw new Error('Approval decision requires a trusted decidedBy actor.');
    }
    if (!input.principal?.id?.trim()) {
      throw new Error('Approval decision requires an authenticated principal.');
    }
    if (!Array.isArray(input.principal.roles) || input.principal.roles.length === 0) {
      throw new Error('Approval decision requires principal roles.');
    }
    const allowedRoles = new Set(['operator', 'admin']);
    if (!input.principal.roles.some((role) => allowedRoles.has(role))) {
      throw new Error('Principal lacks role required to record approval decisions.');
    }
    if (input.principal.id !== input.decidedBy) {
      throw new Error('Approval decidedBy does not match the authenticated principal.');
    }

    const record = await this.getRecord(input.requestId);
    if (!record) {
      throw new Error(`Approval request not found: ${input.requestId}`);
    }
    if (record.status !== 'pending') {
      throw new Error(`Approval request is not pending: ${record.status}`);
    }

    const decision: CodingApprovalDecision = {
      requestId: input.requestId,
      approved: input.approved,
      decidedBy: input.decidedBy,
      decidedAt: input.decidedAt ?? new Date().toISOString(),
      ...(input.reason ? { reason: input.reason } : {}),
    };
    await this.store.upsertRecord({
      request: record.request,
      status: decision.approved ? 'approved' : 'denied',
      decision,
      updatedAt: decision.decidedAt,
    }, current => {
      if (!current || current.status !== 'pending' || isExpired(current.request)
          || JSON.stringify(current.request) !== JSON.stringify(record.request)
          || (input.authorize && !input.authorize(current.request))) {
        throw new Error('Approval request is not pending or changed.');
      }
    });
    return decision;
  }

  async cancelRequest(requestId: string, reason?: string): Promise<CodingApprovalRecord> {
    const record = await this.getRecord(requestId);
    if (!record) {
      throw new Error(`Approval request not found: ${requestId}`);
    }
    if (record.status !== 'pending') {
      throw new Error(`Approval request is not pending: ${record.status}`);
    }
    const cancelled = {
      ...record,
      status: 'cancelled' as const,
      decision: {
        requestId,
        approved: false,
        decidedBy: 'system',
        decidedAt: new Date().toISOString(),
        reason: reason ?? 'Approval request cancelled.',
      },
      updatedAt: new Date().toISOString(),
    };
    await this.store.upsertRecord(cancelled, requirePending);
    return cancelled;
  }

  async resolveDecision(request: CodingApprovalRequest): Promise<CodingApprovalDecision | undefined> {
    const record = await this.getRecord(request.id);
    return record?.decision;
  }

  async evaluateRequest(request: CodingApprovalRequest): Promise<CodingApprovalEvaluation> {
    const record = await this.store.getRecord(request.id);
    if (record?.request.actionType === 'file.edit' && record.fileEditClaimedAt !== undefined) {
      return { allowed: false, requiresApproval: true, status: 'denied', reason: 'File edit approval already claimed.' };
    }
    const persistedRequest = record?.request ?? request;
    return evaluateCodingApproval(persistedRequest, record?.decision);
  }

  async claimFileEdit(request: CodingApprovalRequest): Promise<void> {
    const record = await this.store.getRecord(request.id);
    if (!record || request.actionType !== 'file.edit' || request.metadata?.fileEditBinding !== 1 ||
        request.metadata.scope !== 'allow_once' || !request.expiresAt) {
      throw new Error('Missing bound file edit approval.');
    }
    const updatedAt = new Date().toISOString();
    await this.store.upsertRecord({ ...record, fileEditClaimedAt: updatedAt, updatedAt }, current => {
      const decision = current?.decision;
      const decided = Date.parse(decision?.decidedAt ?? '');
      if (!current || current.status !== 'approved' || current.fileEditClaimedAt !== undefined ||
          JSON.stringify(current.request) !== JSON.stringify(request) ||
          JSON.stringify(current.decision) !== JSON.stringify(record.decision) ||
          decision?.approved !== true || !decision.decidedBy?.trim() ||
          !(Date.parse(request.createdAt) <= decided && decided <= Date.now()) ||
          !evaluateCodingApproval(current.request, decision).allowed) {
        throw new Error('File edit approval unavailable, changed or already used.');
      }
    });
  }

  async claimClone(request: CodingApprovalRequest, eventId: string): Promise<void> {
    const record = await this.store.getRecord(request.id);
    if (!record || !eventId || request.actionType !== 'repo.clone') throw new Error('Missing clone approval.');
    const updatedAt = new Date().toISOString();
    await this.store.upsertRecord({
      ...record, updatedAt, execution: { eventId, status: 'running', updatedAt },
    }, current => {
      if (!current || current.status !== 'approved' || current.execution ||
          JSON.stringify(current.request) !== JSON.stringify(request) ||
          !evaluateCodingApproval(current.request, current.decision).allowed) {
        throw new Error('Clone approval unavailable, changed or already used.');
      }
    });
  }

  async settleClone(request: CodingApprovalRequest, eventId: string, outcome: CloneOutcome): Promise<void> {
    const record = await this.store.getRecord(request.id);
    if (!record) throw new Error('Missing clone approval.');
    const updatedAt = new Date().toISOString();
    await this.store.upsertRecord({
      ...record, updatedAt,
      execution: { eventId, updatedAt, status: outcome.status, summary: outcome.summary,
        ...(outcome.status === 'failed' ? { reason: outcome.summary } : {}) },
    }, current => {
      if (current?.execution?.eventId !== eventId || current.status !== 'approved' ||
          current.decision?.approved !== true || JSON.stringify(current.decision) !== JSON.stringify(record.decision) ||
          JSON.stringify(current.request) !== JSON.stringify(request)) {
        throw new Error('No matching active clone.');
      }
      if (current.execution.status === 'failed' || current.execution.status === 'cloned') {
        throw new CloneAlreadySettledError('No matching active clone.');
      }
      if (current.execution.status !== 'running') throw new Error('No matching active clone.');
    });
  }
}

/**
 * Record a non-blocking audit event (e.g. a coding-worker memory write) on the
 * approval service. Creates an approval request for the action and immediately
 * records an approved `system:audit` decision so the event is durable proof
 * that the action happened - without gating on a human decision (Decision 4).
 *
 * `actionType` must NOT be in `defaultApprovalRequiredActions` (e.g.
 * `'memory.write'`, `'memory.handoff'`); this helper is audit-only.
 */
export async function recordCodingAuditEvent(
  service: CodingApprovalService,
  input: {
    taskId: string;
    actionType: CodingApprovalActionType;
    summary: string;
    reason?: string;
    target?: string;
    metadata?: CodingApprovalMetadata;
  },
): Promise<void> {
  const { requiresCodingApproval } = await import('../../../../engine/workers/coding-worker/approvals/approval-policy.js');
  if (requiresCodingApproval(input.actionType)) {
    throw new Error(
      `recordCodingAuditEvent cannot be used for approval-required action type: ${input.actionType}`,
    );
  }
  const request = await service.createRequest({
    taskId: input.taskId,
    actionType: input.actionType,
    summary: input.summary,
    reason: input.reason ?? 'audit-only coding-worker memory event',
    risk: 'none',
    ...(input.target ? { target: input.target } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  });
  try {
    await service.recordDecision({
      requestId: request.id,
      approved: true,
      decidedBy: 'system:audit',
      principal: { id: 'system:audit', roles: ['operator'] },
      reason: 'audit-only',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('not pending') || message.includes('expired')) {
      return;
    }
    throw error;
  }
}
