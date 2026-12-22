import { join } from 'node:path';
import { resolveGoromboRuntimeRoot } from '../../../../core/config/runtime-root.js';

/**
 * Shared researcher path resolution (researcher worker + QA verification gate).
 *
 * The QA verification gate reads the research output from the same workspace
 * the researcher writes it to, so both must resolve the location identically.
 * Keeping it here prevents drift between the two surfaces.
 */

/**
 * The researcher workspace (output) root: where the report and ledger sidecar
 * are written. Defaults to a researcher directory under the trusted runtime
 * root; overridable via GOROMBO_RESEARCH_WORKSPACE_ROOT.
 */
export function resolveResearchWorkspaceRoot(
  env: Record<string, unknown>,
): string {
  const configured = readOptionalEnv(env, 'GOROMBO_RESEARCH_WORKSPACE_ROOT');
  if (configured) {
    return configured;
  }
  const runtimeRoot = resolveGoromboRuntimeRoot({ env });
  return join(runtimeRoot, 'researcher', 'workspace');
}

/**
 * The researcher state root: the trusted metadata root for the research run
 * store. Defaults to a researcher directory under the runtime root.
 */
export function resolveResearchStateRoot(env: Record<string, unknown>): string {
  const runtimeRoot = resolveGoromboRuntimeRoot({ env });
  return join(runtimeRoot, 'researcher');
}

function readOptionalEnv(
  env: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A trusted delivery scope is shared by the delegate and the parent's QA tool. */
export function researchScope(env: Record<string, unknown>, scopeId: string) {
  return {
    stateRoot: join(resolveResearchStateRoot(env), 'runs', scopeId),
    workspaceRoot: join(resolveResearchWorkspaceRoot(env), scopeId),
  };
}

export function researchWorkspace(root: string, taskId: string) {
  if (!/^research-[0-9a-f]{16}$/.test(taskId)) throw new Error('Invalid research task ID.');
  return join(root, taskId);
}
