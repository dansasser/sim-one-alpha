export type CodingApprovalActionType =
  | 'file.edit'
  | 'shell.execute'
  | 'repo.clone'
  | 'repo.register'
  | 'repo.branch.create'
  | 'repo.worktree.create'
  | 'repo.fetch'
  | 'repo.sync'
  | 'git.commit'
  | 'git.push'
  | 'github.comment'
  | 'github.pr.create'
  | 'github.pr.update'
  | 'github.pr.ready'
  | 'github.issue.update'
  | 'github.review-thread.update'
  | 'github.branch_from_pr'
  | 'github.review_comment'
  | 'github.check.rerun'
  | 'github.fork_repo'
  | 'github.auth.login'
  | 'github.auth.logout'
  | 'runtime.config.update'
  | 'capability.add'
  | 'capability.update'
  | 'capability.enable'
  | 'capability.disable'
  | 'capability.remove'
  | 'memory.write'
  | 'memory.handoff';

export type CodingApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

export type CodingApprovalMetadata = Record<string, string | number | boolean>;

export interface CodingApprovalPrincipal {
  id: string;
  roles: string[];
}

export interface CodingApprovalRequest {
  id: string;
  dedupeKey: string;
  taskId: string;
  actionType: CodingApprovalActionType;
  summary: string;
  reason: string;
  risk: string;
  target?: string;
  requestedBy?: string;
  createdAt: string;
  expiresAt?: string;
  metadata?: CodingApprovalMetadata;
}

export interface CodingApprovalDecision {
  requestId: string;
  approved: boolean;
  decidedBy: string;
  decidedAt: string;
  reason?: string;
}

export interface CodingApprovalEvaluation {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
  status: CodingApprovalStatus;
}

export interface CodingApprovalRecord {
  request: CodingApprovalRequest;
  status: CodingApprovalStatus;
  decision?: CodingApprovalDecision;
  /** A claimed edit cannot run again, including after an interrupted write. */
  fileEditClaimedAt?: string;
  /** The decision and the actual checkout are separate, durable facts. */
  execution?: {
    eventId: string;
    status: 'running' | 'cloned' | 'failed';
    updatedAt: string;
    summary?: string;
    reason?: string;
  };
  updatedAt: string;
}
