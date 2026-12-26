import type { SubagentDefinition, ToolDefinition } from '@flue/runtime';
import type { CodingApprovalService } from '../../../../engine/workers/coding-worker/approvals/approval-service.js';
import type { GitHubClient } from '../../../../engine/workers/coding-worker/github/github-client.js';
import { createCodingGitHubTools } from '../../../../engine/workers/coding-worker/github/github-tools.js';
import type { CodingWorkspaceTargetInput } from '../../../../engine/workers/coding-worker/repo/workspace-target.js';
import { createCodingGitTools } from '../../../../engine/workers/coding-worker/tools/coding-git-tools.js';
import { createCodingCodeIntelligenceTools } from '../../../../engine/workers/coding-worker/tools/code-intelligence/index.js';
import { createCodingRepoTools } from '../../../../engine/workers/coding-worker/tools/coding-repo-tools.js';
import { createCodingRepoWorkflowTools } from '../../../../engine/workers/coding-worker/tools/coding-repo-workflow-tools.js';
import { createCodingCodeReviewSubagent, codingCodeReviewSubagentName } from '../../../../engine/workers/coding-worker/subagents/code-review/code-review-agent.js';
import { createCodingGithubSubagent, codingGithubSubagentName } from '../../../../engine/workers/coding-worker/subagents/github/github-agent.js';
// Name constants only: the triage, implementer, and test-debug profiles were
// collapsed into the goal-graph execution core (D14); their names remain
// exported for the bounded phase-loop harness surface, which is test-only.
import { codingImplementerSubagentName } from '../../../../engine/workers/coding-worker/subagents/implementer/implementer-agent.js';
import { codingTestDebugSubagentName } from '../../../../engine/workers/coding-worker/subagents/test-debug/test-debug-agent.js';
import { codingTriageSubagentName } from '../../../../engine/workers/coding-worker/subagents/triage/triage-agent.js';

/**
 * The worker-local internal subagents the production worker mounts. The
 * goal-graph execution core (slice 3/4) absorbed triage, implementation, and
 * test/debug into the lead itself, so only code review and GitHub remain as
 * separate profiles. The collapsed profiles' names and factories live on the
 * bounded harness surface and are not part of this list.
 */
export const codingWorkerInternalSubagentNames = [
  codingCodeReviewSubagentName,
  codingGithubSubagentName,
] as const;

export interface CodingWorkerInternalSubagentsOptions extends CodingWorkspaceTargetInput {
  model?: string;
  env?: Record<string, string | undefined>;
  stateRoot?: string;
  approvalService?: CodingApprovalService;
  githubClient?: GitHubClient;
}

export function createCodingWorkerInternalSubagents(
  options?: CodingWorkerInternalSubagentsOptions,
): SubagentDefinition[] {
  const toolsets = createInternalToolsets(options ?? {});

  return [
    createCodingCodeReviewSubagent(options?.model, toolsets.codeReview),
    createCodingGithubSubagent(options?.model, toolsets.github),
  ];
}

function createInternalToolsets(options: CodingWorkerInternalSubagentsOptions): {
  codeReview?: ToolDefinition[];
  github?: ToolDefinition[];
} {
  if (!options.workspaceRoot && !options.repoPath) {
    return {
      codeReview: [],
      github: [],
    };
  }

  const commonTarget = {
    workspaceRoot: options.workspaceRoot,
    targetKind: options.targetKind,
    projectId: options.projectId,
    projectSlug: options.projectSlug,
    projectRelativePath: options.projectRelativePath,
    repoPath: options.repoPath,
    env: options.env,
  };
  const repoTools = createCodingRepoTools({
    ...commonTarget,
    sessionId: 'coding-worker-internal-repo-tools',
  });
  const codeIntelligenceTools = createCodingCodeIntelligenceTools({
    ...commonTarget,
    sessionId: 'coding-worker-internal-code-intelligence-tools',
  });
  const gitTools = createCodingGitTools({
    ...commonTarget,
    sessionId: 'coding-worker-internal-git-tools',
    approvalService: options.approvalService,
  });
  const repoWorkflowTools = createCodingRepoWorkflowTools({
    ...commonTarget,
    sessionId: 'coding-worker-internal-repo-workflow-tools',
    stateRoot: options.stateRoot,
    approvalService: options.approvalService,
  });
  const githubTools = createCodingGitHubTools({
    ...commonTarget,
    client: options.githubClient,
    approvalService: options.approvalService,
  });
  return {
    codeReview: selectTools(
      [...repoTools, ...codeIntelligenceTools, ...gitTools, ...repoWorkflowTools],
      'coding_repo_read_file',
      'coding_repo_search',
      'coding_shell_run',
      'coding_git_status',
      'coding_git_diff',
      'coding_repo_git_state',
      'coding_progress_emit',
    ),
    github: githubTools,
  };
}

function selectTools(tools: ToolDefinition[], ...names: string[]): ToolDefinition[] {
  const wanted = new Set(names);
  const available = new Set(tools.map((tool) => tool.name));
  const missing = [...wanted].filter((name) => !available.has(name));
  if (missing.length > 0) {
    console.warn(`[coding-worker] selectTools dropped unknown tool names: ${missing.join(', ')}`);
  }
  return tools.filter((tool) => wanted.has(tool.name));
}

export {
  codingCodeReviewSubagentName,
  codingGithubSubagentName,
  codingImplementerSubagentName,
  codingTestDebugSubagentName,
  codingTriageSubagentName,
  createCodingCodeReviewSubagent,
  createCodingGithubSubagent,
};
