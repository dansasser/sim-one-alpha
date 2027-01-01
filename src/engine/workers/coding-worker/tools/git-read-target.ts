import { lstat } from 'node:fs/promises';
import { resolveCodingWorkspaceTarget } from '../repo/workspace-target.js';
import type { CodingSandboxRuntime } from './sandbox-runtime.js';

// Check each component before descending. A linked directory must not redirect
// discovery or an explicit Git read to a different checkout.
async function entryAt(sandbox: CodingSandboxRuntime, path: string) {
  try {
    return await lstat(sandbox.resolveWorkspacePath(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function* workspaceCheckouts(sandbox: CodingSandboxRuntime, requested?: string) {
  for (const root of ['repos', 'projects']) {
    if (requested !== undefined && !requested.startsWith(root + '/')) continue;
    if (!(await entryAt(sandbox, root))?.isDirectory()) continue;
    const entries = requested === undefined
      ? await sandbox.readdirWorkspace(root)
      : [requested.slice(root.length + 1)];
    for (const entry of entries) {
      if (!entry || entry === '.' || entry === '..' || /[/\\\0]/.test(entry)) continue;
      const repoRelativePath = root + '/' + entry;
      if (!(await entryAt(sandbox, repoRelativePath))?.isDirectory()) continue;
      const git = await entryAt(sandbox, repoRelativePath + '/.git');
      if (git?.isDirectory() || git?.isFile()) yield { entry, repoRelativePath };
    }
  }
}

/** Only an unbound workspace can select a nested checkout. Never rebind the sandbox. */
export async function resolveGitReadCwd(
  sandbox: CodingSandboxRuntime,
  repoRelativePath?: string,
): Promise<string | undefined> {
  if (sandbox.targetKind !== 'workspace') {
    if (repoRelativePath !== undefined && repoRelativePath !== sandbox.projectRelativePath) {
      throw new Error('repoRelativePath conflicts with the selected coding-worker scope.');
    }
    // A missing checkout could otherwise make Git walk up to the workspace repository.
    if (sandbox.projectRelativePath && sandbox.projectRelativePath !== '.' && !(await sandbox.exists('.git')) &&
        (repoRelativePath !== undefined || await sandbox.existsWorkspace('.git'))) {
      throw new Error('The selected repoRelativePath has no Git checkout.');
    }
    return undefined;
  }
  if (repoRelativePath === undefined && await sandbox.exists('.git')) return undefined;

  let cwd: string | undefined;
  for await (const checkout of workspaceCheckouts(sandbox, repoRelativePath)) {
    if (cwd !== undefined) {
      throw new Error('Multiple checkouts found. Pass repoRelativePath from coding_repo_discover.');
    }
    const target = resolveCodingWorkspaceTarget({
      workspaceRoot: sandbox.workspaceRoot,
      projectRelativePath: checkout.repoRelativePath,
    });
    cwd = target.projectRelativePath;
  }
  if (repoRelativePath !== undefined && cwd === undefined) {
    throw new Error('repoRelativePath must name an existing checkout in repos/<slug> or projects/<slug>.');
  }
  return cwd;
}
