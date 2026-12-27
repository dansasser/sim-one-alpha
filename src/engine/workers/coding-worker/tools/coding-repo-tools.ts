import { defineTool, type ToolDefinition } from '@flue/runtime';
import * as v from 'valibot';
import { join } from 'node:path';
import { toUSVString } from 'node:util';
import {
  authorizeFileEdit, readEditTarget, type BlockedFileEdit, type FileEditAuthority,
} from './file-edit-approval.js';
import { evaluateCodingShellCommand } from '../../../../engine/workers/coding-worker/tools/command-policy.js';
import {
  createFlueLocalCodingSandbox,
  normalizeRepoRelativePath,
  type CodingSandboxRuntime,
} from '../../../../engine/workers/coding-worker/tools/sandbox-runtime.js';
import type { CodingProgressReporter } from '../../../../engine/workers/coding-worker/events/progress-reporter.js';
import type { CodingWorkerEventType } from '../../../../engine/workers/coding-worker/events/coding-worker-events.js';
import type { CodingFileEdit, CodingFileWrite } from '../../../../engine/workers/coding-worker/types.js';
import {
  createProjectRelativePath,
  normalizeProjectSlug,
  resolveCodingWorkspaceTarget,
  type CodingProjectDirectoryKind,
  type CodingWorkspaceTargetInput,
} from '../../../../engine/workers/coding-worker/repo/workspace-target.js';

export interface CodingRepoToolsOptions extends CodingWorkspaceTargetInput, FileEditAuthority {
  env?: Record<string, string | undefined>;
  sandbox?: CodingSandboxRuntime;
  reporter?: CodingProgressReporter;
  taskId?: string;
  sessionId?: string;
}

const defaultIgnoredDirectories = new Set([
  '.git',
  '.tmp',
  'dist',
  'node_modules',
  'coverage',
]);

export function createCodingRepoTools(options: CodingRepoToolsOptions): ToolDefinition[] {
  let sandboxPromise: Promise<CodingSandboxRuntime> | undefined;
  const getSandbox = async () => {
    sandboxPromise ??= options.sandbox
      ? Promise.resolve(options.sandbox)
      : createFlueLocalCodingSandbox({
          workspaceRoot: options.workspaceRoot,
          targetKind: options.targetKind,
          projectId: options.projectId,
          projectSlug: options.projectSlug,
          projectRelativePath: options.projectRelativePath,
          repoPath: options.repoPath,
          env: options.env,
          sessionId: options.sessionId,
        });
    return sandboxPromise;
  };

  return [
    defineTool({
      name: 'coding_repo_list_files',
      description:
        'List files inside the selected coding-worker workspace/project scope. Skips heavy generated directories by default.',
      input: v.object({
        root: v.optional(v.string()),
        maxFiles: v.optional(v.number()),
      }),
      run: async ({ data: args }) => {
        const sandbox = await getSandbox();
        const files = await listRepoFiles(sandbox, {
          root: readString(args.root) ?? '.',
          maxFiles: readPositiveInteger(args.maxFiles) ?? 500,
        });
        return toToolJson({ files });
      },
    }),
    defineTool({
      name: 'coding_repo_read_file',
      description: 'Read a UTF-8 file inside the selected coding-worker workspace/project scope.',
      input: v.object({
        path: v.string(),
      }),
      run: async ({ data: args }) => {
        const sandbox = await getSandbox();
        const path = requireString(args.path, 'path');
        const content = await sandbox.readFile(path);
        return toToolJson({
          path: normalizeRepoRelativePath(sandbox.repoPath, path),
          content,
        });
      },
    }),
    defineTool({
      name: 'coding_repo_search',
      description: 'Search UTF-8 files for a literal string inside the selected coding-worker workspace/project scope.',
      input: v.object({
        query: v.string(),
        root: v.optional(v.string()),
        maxResults: v.optional(v.number()),
      }),
      run: async ({ data: args }) => {
        const sandbox = await getSandbox();
        const results = await searchRepo(sandbox, {
          query: requireString(args.query, 'query'),
          root: readString(args.root) ?? '.',
          maxResults: readPositiveInteger(args.maxResults) ?? 100,
        });
        return toToolJson({ results });
      },
    }),
    defineTool({
      name: 'coding_repo_write_file',
      description:
        'Write a UTF-8 file inside the selected coding-worker workspace/project scope. Use for complete-file generated outputs or explicit replacements.',
      input: v.object({
        path: v.string(),
        content: v.string(),
      }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const path = requireString(args.path, 'path');
        const content = requireEditText(args.content, 'content');
        const before = await readEditTarget(sandbox, path);
        const approval = await authorizeFileEdit(options, sandbox, 'write', [{ path, before, after: content }], null, signal);
        if (approval.blocked) return toToolJson(approval);
        await sandbox.writeFile(path, content);
        emitToolProgress(options, {
          action: 'write-file',
          summary: `Wrote ${normalizeRepoRelativePath(sandbox.repoPath, path)}.`,
          evidence: [normalizeRepoRelativePath(sandbox.repoPath, path)],
        });
        return toToolJson({
          path: normalizeRepoRelativePath(sandbox.repoPath, path),
          status: 'written',
        });
      },
    }),
    defineTool({
      name: 'coding_repo_apply_patch',
      description:
        'Apply exact text replacements to one UTF-8 file inside the selected coding-worker workspace/project scope. Each edit must include oldText and newText. Returns the applied CodingFileEdit objects so you can verify them before building your final submit_result.',
      input: v.object({
        path: v.string(),
        edits: v.array(
          v.object({
            oldText: v.string(),
            newText: v.string(),
            expectedOccurrences: v.optional(v.number()),
          }),
        ),
      }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const path = requireString(args.path, 'path');
        const edits = readPatchEdits(args.edits);
        const normalizedPath = normalizeRepoRelativePath(sandbox.repoPath, path);
        const original = await readEditTarget(sandbox, path);
        if (original === null) throw new Error('Patch target not found.');
        const { content, replacements, appliedEdits } = applyExactTextEdits(original, edits);
        const approval = await authorizeFileEdit(options, sandbox, 'patch',
          [{ path, before: original, after: content }], edits, signal);
        if (approval.blocked) return toToolJson(approval);
        await sandbox.writeFile(path, content);
        emitToolProgress(options, {
          action: 'apply-patch',
          summary: `Applied ${replacements} replacement(s) to ${normalizedPath}.`,
          evidence: [normalizedPath],
        });
        const codingFileEdits: CodingFileEdit[] = appliedEdits.map((edit) => ({
          path: normalizedPath,
          oldText: edit.oldText,
          newText: edit.newText,
          expectedOccurrences: edit.expectedOccurrences,
        }));
        return toToolJson({
          path: normalizedPath,
          status: 'patched',
          replacements,
          edits: codingFileEdits,
        });
      },
    }),
    defineTool({
      name: 'coding_repo_apply_exact_edit',
      description:
        'Apply a single exact text replacement to one UTF-8 file inside the selected coding-worker workspace/project scope. Accepts one CodingFileEdit (path, oldText, newText, optional expectedOccurrences) and returns the applied edit object. Use this when you have one focused change to apply and verify.',
      input: v.object({
        path: v.string(),
        oldText: v.string(),
        newText: v.string(),
        expectedOccurrences: v.optional(v.number()),
      }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const path = requireString(args.path, 'path');
        const normalizedPath = normalizeRepoRelativePath(sandbox.repoPath, path);
        const edit = readExactEdit(args);
        const original = await readEditTarget(sandbox, path);
        if (original === null) throw new Error('Edit target not found.');
        const { content, replacements, appliedEdits } = applyExactTextEdits(original, [edit]);
        const approval = await authorizeFileEdit(options, sandbox, 'exact-edit',
          [{ path, before: original, after: content }], edit, signal);
        if (approval.blocked) return toToolJson(approval);
        await sandbox.writeFile(path, content);
        emitToolProgress(options, {
          action: 'apply-exact-edit',
          summary: `Applied ${replacements} replacement(s) to ${normalizedPath}.`,
          evidence: [normalizedPath],
        });
        const appliedEdit: CodingFileEdit = {
          path: normalizedPath,
          oldText: edit.oldText,
          newText: edit.newText,
          expectedOccurrences: edit.expectedOccurrences,
        };
        return toToolJson({
          path: normalizedPath,
          status: 'patched',
          replacements,
          edit: appliedEdit,
        });
      },
    }),
    defineTool({
      name: 'coding_repo_apply_transaction',
      description:
        'Apply multiple UTF-8 file writes and exact-text patches atomically inside the selected coding-worker workspace/project scope. If any operation fails, every change made so far is rolled back and the result reports which operation failed and why.',
      input: v.object({
        id: v.optional(v.string()),
        writes: v.optional(
          v.array(
            v.object({
              path: v.string(),
              content: v.string(),
            }),
          ),
        ),
        edits: v.optional(
          v.array(
            v.object({
              path: v.string(),
              oldText: v.string(),
              newText: v.string(),
              expectedOccurrences: v.optional(v.number()),
            }),
          ),
        ),
      }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const writes = readTransactionWrites(args.writes);
        const edits = readTransactionEdits(args.edits);
        const id = readString(args.id) ?? `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const transaction = createCodingEditTransaction(id, edits, writes);
        const result = await applyCodingEditTransaction(sandbox, transaction, options, signal);
        if ('blocked' in result) return toToolJson(result);

        const normalizedPaths = [
          ...writes.map((write) => normalizeRepoRelativePath(sandbox.repoPath, write.path)),
          ...edits.map((edit) => normalizeRepoRelativePath(sandbox.repoPath, edit.path)),
        ];
        emitToolProgress(options, {
          action: 'apply-transaction',
          summary:
            result.status === 'applied'
              ? `Applied transaction ${result.id} to ${normalizedPaths.length} file(s).`
              : `Transaction ${result.id} failed on ${result.failure?.path ?? 'unknown'}: ${result.failure?.reason ?? 'unknown'}`,
          evidence: normalizedPaths,
        });

        return toToolJson(result);
      },
    }),
    defineTool({
      name: 'coding_shell_run',
      description:
        'Run a command through the selected coding-worker workspace/project scope. Git/GitHub write commands are blocked and must use approval-gated paths.',
      input: v.object({
        command: v.string(),
        cwd: v.optional(v.string()),
        timeoutSeconds: v.optional(v.number()),
      }),
      run: async ({ data: args, signal }) => {
        const command = requireString(args.command, 'command');
        const policy = evaluateCodingShellCommand(command);
        if (!policy.allowed) {
          return toToolJson({
            blocked: true,
            reason: policy.reason,
            approvalAction: policy.approvalAction,
          });
        }

        const sandbox = await getSandbox();
        const result = await sandbox.exec(command, {
          signal,
          cwd: readString(args.cwd),
          timeoutSeconds: readPositiveInteger(args.timeoutSeconds) ?? 120,
        });
        emitToolProgress(options, {
          action: 'shell-run',
          summary: `Command exited with ${result.exitCode}: ${command}`,
          evidence: [command],
        });
        return toToolJson({
          command,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        });
      },
    }),
    defineTool({
      name: 'coding_project_create',
      description:
        'Create or resolve a project directory under the runtime workspace root. Projects are stored in projects/<slug>; repos are stored in repos/<slug>.',
      input: v.object({
        name: v.optional(v.string()),
        slug: v.optional(v.string()),
        directoryKind: v.optional(v.string()),
        initializeReadme: v.optional(v.boolean()),
      }),
      run: async ({ data: args, signal }) => {
        const sandbox = await getSandbox();
        const directoryKind = readProjectDirectoryKind(args.directoryKind);
        const slugSource = readString(args.slug) ?? requireString(args.name, 'name');
        const projectSlug = normalizeProjectSlug(slugSource);
        const projectRelativePath = createProjectRelativePath({
          directoryKind,
          projectSlug,
        });
        const target = resolveCodingWorkspaceTarget({
          workspaceRoot: sandbox.workspaceRoot,
          targetKind: directoryKind === 'repos' ? 'repo' : 'project',
          projectSlug,
          projectRelativePath,
        });

        if (args.initializeReadme === true) {
          const path = `${target.projectRelativePath}/README.md`;
          const after = `# ${projectSlug}\n`;
          const before = await readEditTarget(sandbox, path, true);
          const approval = await authorizeFileEdit(options, sandbox, 'initialize-readme',
            [{ path, before, after, workspace: true }], null, signal);
          if (approval.blocked) return toToolJson(approval);
          await sandbox.mkdirWorkspace(target.projectRelativePath, { recursive: true });
          await approval.check(path);
          await sandbox.writeWorkspaceFile(path, after);
        } else {
          await sandbox.mkdirWorkspace(target.projectRelativePath, { recursive: true });
        }

        emitToolProgress(options, {
          action: 'project-create',
          summary: `Resolved ${target.targetKind} at ${target.projectRelativePath}.`,
          evidence: [target.projectRelativePath],
        });

        return toToolJson({
          workspaceRoot: target.workspaceRoot,
          targetKind: target.targetKind,
          projectSlug,
          projectRelativePath: target.projectRelativePath,
          projectPath: target.scopePath,
          status: 'ready',
        });
      },
    }),
    createCodingProgressTool(options),
  ];
}

export function createCodingProgressTool(options: Pick<CodingRepoToolsOptions, 'reporter' | 'taskId'>) {
  return defineTool({
    name: 'coding_progress_emit',
    description: 'Emit a sanitized public coding-worker progress event for orchestrator/user visibility.',
    input: v.object({
      type: v.string(),
      summary: v.string(),
      action: v.optional(v.string()),
      nextAction: v.optional(v.string()),
      evidence: v.optional(v.array(v.string())),
    }),
    run: async ({ data: args }) => {
      if (!options.reporter || !options.taskId) {
        return toToolJson({
          available: false,
          summary: 'No coding progress reporter is attached to this worker run.',
        });
      }
      options.reporter.emit({
        type: readEventType(args.type),
        taskId: options.taskId,
        summary: requireString(args.summary, 'summary'),
        action: readString(args.action),
        nextAction: readString(args.nextAction),
        evidence: readStringArray(args.evidence),
      });
      return toToolJson({ status: 'emitted' });
    },
  });
}

export interface ListRepoFilesOptions {
  root: string;
  maxFiles: number;
}

export async function listRepoFiles(
  sandbox: CodingSandboxRuntime,
  options: ListRepoFilesOptions,
): Promise<string[]> {
  const files: string[] = [];
  await collectFiles(sandbox, options.root, files, options.maxFiles);
  return files;
}

export interface SearchRepoOptions {
  query: string;
  root: string;
  maxResults: number;
}

export interface CodingRepoSearchResult {
  path: string;
  line: number;
  preview: string;
}

export async function searchRepo(
  sandbox: CodingSandboxRuntime,
  options: SearchRepoOptions,
): Promise<CodingRepoSearchResult[]> {
  const results: CodingRepoSearchResult[] = [];
  const files = await listRepoFiles(sandbox, {
    root: options.root,
    maxFiles: Math.max(options.maxResults * 20, options.maxResults),
  });

  for (const file of files) {
    if (results.length >= options.maxResults) {
      break;
    }

    let content = '';
    try {
      content = await sandbox.readFile(file);
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length && results.length < options.maxResults; index += 1) {
      if (lines[index].includes(options.query)) {
        results.push({
          path: file,
          line: index + 1,
          preview: lines[index].trim(),
        });
      }
    }
  }

  return results;
}

export interface CodingTextEdit {
  oldText: string;
  newText: string;
  expectedOccurrences?: number;
}

export interface CodingTextEditResult extends CodingTextEdit {
  replacements: number;
}

export function applyExactTextEdits(
  original: string,
  edits: CodingTextEdit[],
): { content: string; replacements: number; appliedEdits: CodingTextEditResult[] } {
  let content = original;
  let totalReplacements = 0;
  const appliedEdits: CodingTextEditResult[] = [];

  for (const edit of edits) {
    if (!edit.oldText) {
      throw new Error('Patch oldText must not be empty.');
    }

    const occurrences = countOccurrences(content, edit.oldText);
    if (occurrences === 0) {
      throw new Error('Patch oldText was not found.');
    }
    if (edit.expectedOccurrences !== undefined && occurrences !== edit.expectedOccurrences) {
      throw new Error(`Patch expected ${edit.expectedOccurrences} occurrence(s), found ${occurrences}.`);
    }

    content = content.split(edit.oldText).join(edit.newText);
    totalReplacements += occurrences;
    appliedEdits.push({
      oldText: edit.oldText,
      newText: edit.newText,
      expectedOccurrences: edit.expectedOccurrences,
      replacements: occurrences,
    });
  }

  return { content, replacements: totalReplacements, appliedEdits };
}

/**
 * Result of one operation inside a `CodingEditTransaction`.
 */
export interface CodingEditOperationResult {
  path: string;
  operation: 'write' | 'patch';
  status: 'applied' | 'rolled_back' | 'failed';
  replacements?: number;
  reason?: string;
}

/**
 * Failure metadata for a `CodingEditTransaction`.
 */
export interface CodingEditTransactionFailure {
  path: string;
  operation: 'write' | 'patch';
  reason: string;
}

/**
 * Atomic multi-file edit transaction.
 *
 * All writes and exact-text patches are validated before any file is mutated.
 * On the first failure every change applied so far is rolled back and the
 * transaction reports which operation failed and why.
 */
export interface CodingEditTransaction {
  id: string;
  status: 'pending' | 'applied' | 'rolled_back' | 'failed';
  edits: CodingFileEdit[];
  writes: CodingFileWrite[];
  results: CodingEditOperationResult[];
  failure?: CodingEditTransactionFailure;
  createdAt: string;
  updatedAt: string;
}

class CodingEditTransactionError extends Error {
  constructor(
    readonly path: string,
    readonly operation: 'write' | 'patch',
    reason: string,
  ) {
    super(reason);
  }
}

/**
 * Build a pending edit transaction from file edits and writes.
 */
export function createCodingEditTransaction(
  id: string,
  edits: CodingFileEdit[],
  writes: CodingFileWrite[],
): CodingEditTransaction {
  const now = new Date().toISOString();
  return {
    id,
    status: 'pending',
    edits: edits.map((edit) => ({ ...edit })),
    writes: writes.map((write) => ({ ...write })),
    results: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Apply a `CodingEditTransaction` atomically inside the coding sandbox.
 *
 * Returns the transaction with status `applied` when every operation succeeds,
 * or status `failed` with `failure` and rolled-back `results` on the first
 * failure. Binary files and missing patch targets are rejected during pre-flight
 * validation before any file is written.
 */
export function applyCodingEditTransaction(
  sandbox: CodingSandboxRuntime,
  transaction: CodingEditTransaction,
): Promise<CodingEditTransaction>;
export function applyCodingEditTransaction(
  sandbox: CodingSandboxRuntime,
  transaction: CodingEditTransaction,
  authority: FileEditAuthority,
  signal?: AbortSignal,
): Promise<CodingEditTransaction | BlockedFileEdit>;
export async function applyCodingEditTransaction(
  sandbox: CodingSandboxRuntime,
  transaction: CodingEditTransaction,
  authority?: FileEditAuthority,
  signal?: AbortSignal,
): Promise<CodingEditTransaction | BlockedFileEdit> {
  const tx = deepCloneTransaction(transaction);
  const now = new Date().toISOString();
  tx.updatedAt = now;

  if (tx.status !== 'pending') {
    return tx;
  }

  const snapshots = new Map<string, string | null>();
  const touchedPaths = new Set<string>();
  const writePaths = new Set<string>();
  let check: ((path: string, rollback?: boolean) => Promise<void>) | undefined;

  try {
    // Pre-flight validation: read originals and validate every edit.
    for (const write of tx.writes) {
      const normalizedPath = normalizeRepoRelativePath(sandbox.repoPath, write.path);
      if (touchedPaths.has(normalizedPath)) {
        throw new CodingEditTransactionError(write.path, 'write', `Duplicate write target: ${write.path}`);
      }
      touchedPaths.add(normalizedPath);
      writePaths.add(normalizedPath);

      const original = await readEditTarget(sandbox, write.path);
      if (original !== null) {
        if (isBinaryContent(original)) {
          throw new CodingEditTransactionError(write.path, 'write', 'Cannot overwrite binary file.');
        }
        snapshots.set(normalizedPath, original);
      } else {
        snapshots.set(normalizedPath, null);
      }
    }

    for (const edit of tx.edits) {
      const normalizedPath = normalizeRepoRelativePath(sandbox.repoPath, edit.path);
      if (writePaths.has(normalizedPath)) {
        throw new CodingEditTransactionError(edit.path, 'patch', `Path already targeted by a write: ${edit.path}`);
      }
      touchedPaths.add(normalizedPath);

      const original = await readEditTarget(sandbox, edit.path);
      if (original === null) {
        throw new CodingEditTransactionError(edit.path, 'patch', 'File does not exist.');
      }
      if (isBinaryContent(original)) {
        throw new CodingEditTransactionError(edit.path, 'patch', 'Cannot patch binary file.');
      }

      validateExactTextEdit(edit, original);
      snapshots.set(normalizedPath, original);
    }

    const editsByPath = groupEditsByPath(tx.edits);
    if (authority) {
      const changes = tx.writes.map(write => ({
        path: write.path, before: snapshots.get(normalizeRepoRelativePath(sandbox.repoPath, write.path))!,
        after: write.content,
      }));
      for (const [path, edits] of editsByPath) {
        const before = snapshots.get(normalizeRepoRelativePath(sandbox.repoPath, path))!;
        changes.push({ path, before, after: applyExactTextEdits(before, edits).content });
      }
      const approval = await authorizeFileEdit(authority, sandbox, 'transaction', changes,
        { writes: tx.writes, edits: tx.edits }, signal);
      if (approval.blocked) return approval;
      check = approval.check;
    }
    // Apply writes first, then patches.
    for (const write of tx.writes) {
      try {
        await check?.(write.path);
        await sandbox.writeFile(write.path, write.content);
        tx.results.push({
          path: write.path,
          operation: 'write',
          status: 'applied',
        });
      } catch (writeError) {
        throw new CodingEditTransactionError(
          write.path,
          'write',
          writeError instanceof Error ? writeError.message : String(writeError),
        );
      }
    }

    for (const [path, pathEdits] of editsByPath.entries()) {
      try {
        const normalizedPath = normalizeRepoRelativePath(sandbox.repoPath, path);
        const original = snapshots.get(normalizedPath) ?? '';
        const textEdits: CodingTextEdit[] = pathEdits.map((edit: CodingFileEdit) => ({
          oldText: edit.oldText,
          newText: edit.newText,
          expectedOccurrences: edit.expectedOccurrences,
        }));
        const { content, appliedEdits } = applyExactTextEdits(original, textEdits);
        await check?.(path);
        await sandbox.writeFile(path, content);
        for (const appliedEdit of appliedEdits) {
          tx.results.push({
            path,
            operation: 'patch',
            status: 'applied',
            replacements: appliedEdit.replacements,
          });
        }
      } catch (patchError) {
        if (patchError instanceof CodingEditTransactionError) {
          throw patchError;
        }
        throw new CodingEditTransactionError(
          path,
          'patch',
          patchError instanceof Error ? patchError.message : String(patchError),
        );
      }
    }

    tx.status = 'applied';
  } catch (error) {
    const failure: CodingEditTransactionFailure =
      error instanceof CodingEditTransactionError
        ? { path: error.path, operation: error.operation, reason: error.message }
        : {
            path: tx.results.at(-1)?.path ?? 'unknown',
            operation: tx.results.at(-1)?.operation ?? 'patch',
            reason: error instanceof Error ? error.message : String(error),
          };

    tx.failure = failure;
    tx.results = await rollbackCodingEditTransaction(sandbox, tx, snapshots, check);
    tx.status = 'failed';
  }

  tx.updatedAt = new Date().toISOString();
  return tx;
}

/**
 * Roll back operations from a failed transaction using captured snapshots.
 */
export async function rollbackCodingEditTransaction(
  sandbox: CodingSandboxRuntime,
  transaction: CodingEditTransaction,
  snapshots: Map<string, string | null>,
  check?: (path: string, rollback: boolean) => Promise<void>,
): Promise<CodingEditOperationResult[]> {
  const results = transaction.results.map((result) => ({ ...result }));
  const restored = new Set<string>();

  for (const result of results) {
    if (result.status !== 'applied') {
      continue;
    }
    const normalizedPath = normalizeRepoRelativePath(sandbox.repoPath, result.path);
    const original = snapshots.get(normalizedPath);
    try {
      if (restored.has(normalizedPath)) {
        result.status = 'rolled_back';
        continue;
      }
      await check?.(result.path, true);
      if (original === null) {
        // The file was created by this transaction; remove it to roll back.
        await sandbox.deleteFile(result.path);
      } else if (original !== undefined) {
        await sandbox.writeFile(result.path, original);
      } else {
        throw new Error('No snapshot available for rollback.');
      }
      restored.add(normalizedPath);
      result.status = 'rolled_back';
    } catch (rollbackError) {
      result.status = 'failed';
      result.reason = `Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`;
    }
  }

  return results;
}

function deepCloneTransaction(transaction: CodingEditTransaction): CodingEditTransaction {
  if (typeof structuredClone === 'function') {
    return structuredClone(transaction);
  }
  return JSON.parse(JSON.stringify(transaction));
}

function isBinaryContent(content: string): boolean {
  return content.includes('\0');
}

function validateExactTextEdit(edit: CodingFileEdit, original: string): void {
  if (!edit.oldText) {
    throw new CodingEditTransactionError(edit.path, 'patch', 'Patch oldText must not be empty.');
  }
  const occurrences = countOccurrences(original, edit.oldText);
  if (occurrences === 0) {
    throw new CodingEditTransactionError(edit.path, 'patch', 'Patch oldText was not found.');
  }
  if (edit.expectedOccurrences !== undefined && occurrences !== edit.expectedOccurrences) {
    throw new CodingEditTransactionError(
      edit.path,
      'patch',
      `Patch expected ${edit.expectedOccurrences} occurrence(s), found ${occurrences}.`,
    );
  }
}

async function collectFiles(
  sandbox: CodingSandboxRuntime,
  path: string,
  files: string[],
  maxFiles: number,
): Promise<void> {
  if (files.length >= maxFiles) {
    return;
  }

  const stat = await sandbox.stat(path);
  const relativePath = normalizeRepoRelativePath(sandbox.repoPath, path);
  if (stat.isFile) {
    files.push(relativePath);
    return;
  }

  if (!stat.isDirectory) {
    return;
  }

  const names = await sandbox.readdir(path);
  for (const name of names.sort()) {
    if (files.length >= maxFiles) {
      return;
    }
    if (defaultIgnoredDirectories.has(name)) {
      continue;
    }
    await collectFiles(sandbox, join(path, name), files, maxFiles);
  }
}

function countOccurrences(content: string, search: string): number {
  return content.split(search).length - 1;
}

function groupEditsByPath(edits: CodingFileEdit[]): Map<string, CodingFileEdit[]> {
  const map = new Map<string, CodingFileEdit[]>();
  for (const edit of edits) {
    const list = map.get(edit.path) ?? [];
    list.push(edit);
    map.set(edit.path, list);
  }
  return map;
}

function emitToolProgress(
  options: CodingRepoToolsOptions,
  event: {
    action: string;
    summary: string;
    evidence?: string[];
  },
) {
  if (!options.reporter || !options.taskId) {
    return;
  }

  options.reporter.emit({
    type: 'coding.action.completed',
    taskId: options.taskId,
    action: event.action,
    summary: event.summary,
    evidence: event.evidence,
  });
}

function readPatchEdits(value: unknown): CodingTextEdit[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('At least one patch edit is required.');
  }

  return value.map((edit) => {
    if (!edit || typeof edit !== 'object') {
      throw new Error('Patch edit must be an object.');
    }
    return readExactEdit(edit as Record<string, unknown>);
  });
}

function requireEditText(value: unknown, name: string): string {
  const text = requireString(value, name);
  if (text !== toUSVString(text)) throw new Error(name + ' must be representable as UTF-8.');
  return text;
}

function readExactEdit(args: Record<string, unknown>): CodingTextEdit {
  const { expectedOccurrences } = args;
  if (expectedOccurrences !== undefined && (typeof expectedOccurrences !== 'number' ||
      !Number.isSafeInteger(expectedOccurrences) || expectedOccurrences < 1)) {
    throw new Error('expectedOccurrences must be a positive safe integer.');
  }
  return {
    oldText: requireEditText(args.oldText, 'oldText'),
    newText: requireEditText(args.newText, 'newText'),
    expectedOccurrences,
  };
}

function readTransactionWrites(value: unknown): CodingFileWrite[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('Transaction writes must be an array.');
  }

  return value.map((write) => {
    if (!write || typeof write !== 'object') {
      throw new Error('Transaction write must be an object.');
    }
    const entry = write as Record<string, unknown>;
    return {
      path: requireString(entry.path, 'path'),
      content: requireEditText(entry.content, 'content'),
    };
  });
}

function readTransactionEdits(value: unknown): CodingFileEdit[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('Transaction edits must be an array.');
  }

  return value.map((edit) => {
    if (!edit || typeof edit !== 'object') {
      throw new Error('Transaction edit must be an object.');
    }
    const entry = edit as Record<string, unknown>;
    return {
      path: requireString(entry.path, 'path'),
      ...readExactEdit(entry),
    };
  });
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function readProjectDirectoryKind(value: unknown): CodingProjectDirectoryKind {
  if (value === undefined || value === null || value === '') {
    return 'projects';
  }
  if (value === 'projects' || value === 'repos') {
    return value;
  }
  throw new Error('directoryKind must be "projects" or "repos".');
}

function readPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  const integer = Math.floor(value);
  return integer > 0 ? integer : undefined;
}

function readEventType(value: unknown): CodingWorkerEventType {
  return typeof value === 'string' ? (value as CodingWorkerEventType) : 'coding.action.completed';
}

function toToolJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
