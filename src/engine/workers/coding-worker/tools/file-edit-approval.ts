import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { isDeepStrictEqual, toUSVString } from 'node:util';
import { isExpired } from '../approvals/approval-policy.js';
import type { CodingApprovalService } from '../approvals/approval-service.js';
import type { CodingApprovalRequest, CodingApprovalStatus } from '../approvals/approval-types.js';
import type { CodingSandboxRuntime } from './sandbox-runtime.js';

export interface FileEditScope {
  taskId: string;
  sessionId: string;
  eventId?: string;
}

export interface FileEditAuthority {
  approvalService?: CodingApprovalService;
  fileEditScope?: () => FileEditScope;
}

export interface FileChange {
  path: string;
  before: string | null;
  after: string;
  workspace?: boolean;
}

type Operation = 'write' | 'patch' | 'exact-edit' | 'transaction' | 'initialize-readme';
const approvalLifetimeMs = 15 * 60_000;

// Never dereference a link to read an approval preimage, including in an
// existing ancestor of a new file. Workspace containment still applies.
function targetOf(sandbox: CodingSandboxRuntime, path: string, workspace = false) {
  if (!path || path !== toUSVString(path) || win32.isAbsolute(path) ||
      path.split(/[\\/]/).includes('..') || /[\x00-\x1f:]/.test(path)) {
    throw new Error('Invalid coding-worker file edit path.');
  }
  const resolved = workspace ? sandbox.resolveWorkspacePath(path) : sandbox.resolveScopePath(path);
  const target = relative(sandbox.workspaceRoot, resolved);
  const scoped = relative(sandbox.scopePath, resolved);
  if ([target, scoped].some(name => !name || isAbsolute(name) || name.split(sep).includes('..'))) {
    throw new Error('File edit escapes coding-worker scope.');
  }
  if (!lstatSync(sandbox.workspaceRoot).isDirectory()) throw new Error('Invalid coding-worker workspace root.');
  let cursor = realpathSync(sandbox.workspaceRoot);
  const parts = target.split(sep);
  for (const [index, part] of parts.entries()) {
    cursor = join(cursor, part);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) continue;
    const file = index === parts.length - 1;
    if (stat.isSymbolicLink() || (file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw new Error('File edit requires a regular file and link-free ancestors.');
    }
  }
  return cursor;
}

export async function readEditTarget(sandbox: CodingSandboxRuntime, path: string, workspace = false) {
  const target = targetOf(sandbox, path, workspace);
  const before = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!before) return null;
  const bytes = await sandbox.readFileBuffer(path, workspace);
  // A concurrent save can replace the file while Flue still holds the old
  // open handle. Reject that stale snapshot even if the path is unchanged.
  const after = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!after || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || after.size !== BigInt(bytes.byteLength) ||
      before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) {
    throw new Error('File edit target changed while reading.');
  }
  // Keep the BOM in the approved snapshot and distinguish a literal U+FFFD
  // from malformed bytes that a forgiving text reader would silently replace.
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('File edit requires UTF-8 text.');
  }
}

function blocked(status: CodingApprovalStatus = 'denied', request?: CodingApprovalRequest) {
  return {
    blocked: true as const,
    ...(request ? { request } : {}),
    evaluation: {
      allowed: false, requiresApproval: true, status,
      reason: status === 'pending' ? 'File edit requires an operator decision.' :
        'File edit approval unavailable, changed, expired, denied or already claimed.',
    },
  };
}

export type BlockedFileEdit = ReturnType<typeof blocked>;

// A single transaction decision covers its complete ordered mutation set,
// including the restoration of these exact snapshots on a failed operation.
export async function authorizeFileEdit(
  authority: FileEditAuthority,
  sandbox: CodingSandboxRuntime,
  operation: Operation,
  changes: FileChange[],
  inputs: unknown,
  signal?: AbortSignal,
) {
  const service = authority.approvalService;
  if (!service || !authority.fileEditScope || !changes.length || signal?.aborted) return blocked();
  if (changes.some(change => change.before?.includes('\0') || change.after.includes('\0'))) return blocked();
  try {
    const scope = { ...authority.fileEditScope() };
    if (!scope.taskId?.trim() || !scope.sessionId?.trim() || !scope.eventId?.trim()) return blocked();
    const root = realpathSync(sandbox.workspaceRoot);
    const targets = changes.map(change => targetOf(sandbox, change.path, change.workspace));
    if (new Set(targets).size !== targets.length) return blocked();
    const digest = createHash('sha256').update(JSON.stringify([operation, targets, changes, inputs])).digest('hex');
    const paths = targets.map(path => relative(root, path).split(sep).join('/'));
    const target = paths.length === 1 ? paths[0] : JSON.stringify(paths);
    const metadata = {
      fileEditBinding: 1, scope: 'allow_once', operation, digest,
      workspaceRoot: root, sessionId: scope.sessionId, simOneEvent: scope.eventId,
    };
    const request = await service.createRequest({
      taskId: scope.taskId, actionType: 'file.edit', requestedBy: 'coding-worker',
      summary: 'Approve ' + operation + ' for ' + changes.length + ' file(s) once. SHA-256 ' + digest,
      reason: 'The coding worker needs to change the listed workspace files.',
      risk: 'Creates or replaces file contents.', target, metadata,
      expiresAt: new Date(Date.now() + approvalLifetimeMs).toISOString(),
    });
    if (request.actionType !== 'file.edit' || request.taskId !== scope.taskId || request.requestedBy !== 'coding-worker' ||
        request.target !== target || !isDeepStrictEqual(request.metadata, metadata) ||
        !request.expiresAt || Date.parse(request.expiresAt) - Date.parse(request.createdAt) > approvalLifetimeMs) {
      return blocked();
    }
    const evaluation = await service.evaluateRequest(request);
    if (!evaluation.allowed) return blocked(evaluation.status, request);
    await service.claimFileEdit(request);
    const check = async (path: string, rollback = false) => {
      const index = changes.findIndex(change => change.path === path);
      const change = changes[index];
      if (!change || await readEditTarget(sandbox, path, change.workspace) !==
          (rollback ? change.after : change.before) ||
          targetOf(sandbox, path, change.workspace) !== targets[index] ||
          (!rollback && (signal?.aborted || isExpired(request) ||
            !isDeepStrictEqual(scope, authority.fileEditScope?.())))) {
        throw new Error('The approved file edit no longer matches the current operation.');
      }
    };
    for (const change of changes) await check(change.path);
    return { blocked: false as const, check };
  } catch {
    return blocked();
  }
}
