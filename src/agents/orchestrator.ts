'use agent';

import {
  type AgentProps,
  type McpConnectionDefinition,
  type SandboxFactory,
  type Skill,
  type SubagentDefinition,
  type ToolDefinition,
  useInitialData,
  useModel,
  useMcpConnection,
  useSandbox,
  useSkill,
  useSubagent,
  useTool,
  useDataWriter,
  useDelivery,
  useResponseFinish,
  useAgentFinish,
  useAgentStart,
  usePersistentState,
} from '@flue/runtime';
import { local } from '@flue/runtime/node';
import '../core/models/runtime.js';
import {
  createGoromboRuntimePaths,
  resolveCodingWorkspaceRoot,
  resolveGoromboRuntimeRoot,
} from '../core/config/runtime-root.js';
import { configureRuntimeModels } from '../core/models/index.js';
import {
  composeWorkspaceInstructions,
  resolveWorkspaceDirectory,
} from '../workspace-loader.js';
import { calculateContextBudget } from '../engine/session/context-budget.js';
import { renderContinuationContext } from '../engine/session/continuation-context.js';
import type { OrchestratorInitialData } from '../engine/session/direct-agent-session.js';
import {
  addKnowledgeTool,
  loadProtocolsTool,
  retrieveMemoryTool,
  generateImageTool,
  recordImageArtifactTool,
  listImageArtifactsTool,
  createChecklistTool,
  updateChecklistTool,
  addChecklistItemTool,
  updateChecklistItemTool,
  moveChecklistItemTool,
  archiveChecklistTool,
  listChecklistsTool,
  createTodoTool,
  completeTodoTool,
  updateTodoTool,
  cancelTodoTool,
  listTodosTool,
  storeSessionNoteTool,
  updateSessionNoteTool,
  archiveSessionNoteTool,
  listSessionNotesTool,
  searchMemoryRecordsTool,
  scheduleCreateTool,
  schedulePauseTool,
  scheduleResumeTool,
  scheduleUpdateTool,
  scheduleDeleteTool,
  scheduleListTool,
  scheduleGetTool,
  scheduleRunNowTool,
  scheduleRunsTool,
} from '../engine/tools/index.js';
import type { AgentModelCard } from '../core/models/types.js';
import {
  asTelegramConversationData,
  createTelegramReplyTool,
  resolveTelegramDelivery,
  type TelegramConversationData,
} from '../channels/telegram-client.js';
import {
  createCodingWorkerSubagent,
  runtimeCodingWorkerGithubMcp,
} from '../engine/workers/coding-worker/coding-worker.js';
import { createCapabilityManagerSubagent } from '../engine/workers/capability-manager/capability-manager.js';
import { createResearcherSubagent } from '../engine/workers/researcher/researcher.js';
import { createQaVerificationTools, verifyRecordedResearch } from '../engine/qa/qa-tools.js';
import { researchScope } from '../engine/workers/researcher/research/research-paths.js';
import { JsonFileResearchRunStore } from '../engine/workers/researcher/research/research-run-store.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { JsonFileCodingTaskRunStore } from '../engine/workers/coding-worker/session/task-run-store.js';
import { workspaceDigest } from '../engine/workers/coding-worker/goal-graph/workspace-digest.js';
import greetingPreflight from '../skills/greeting-preflight/SKILL.md';
import {
  loadRuntimeCapabilitySnapshot,
  type RuntimeCapabilitySnapshot,
} from '../engine/capabilities/runtime-capability-snapshot.js';

const runtimeCapabilitySnapshot = await loadRuntimeCapabilitySnapshot(process.env);

export const orchestratorInstructions = [
  composeWorkspaceInstructions({
    workspaceDir: resolveWorkspaceDirectory('workspace'),
    title: 'Main Agent Workspace Instructions',
  }),
  createOrchestratorRuntimeCapabilityBlock(),
].join('\n\n');

export interface OrchestratorComposition {
  model: string;
  compaction: ReturnType<typeof createFlueCompactionConfig>;
  instructions: string;
  skills: Skill[];
  tools: ToolDefinition[];
  subagents: SubagentDefinition[];
  mcpConnections: McpConnectionDefinition[];
  cwd: string;
  sandbox: SandboxFactory;
}

export function createOrchestratorComposition(
  env: Record<string, unknown> = process.env,
  runtimeCapabilities?: RuntimeCapabilitySnapshot,
  scopeId: string | (() => string) = randomUUID(),
  onReviewed?: (taskId: string) => void,
  onProgress?: (progress: { taskId: string; stage: string }) => void,
): OrchestratorComposition {
  const resolvedRuntimeCapabilities = resolveRuntimeCapabilitySnapshot(
    env,
    runtimeCapabilities,
  );
  const models = configureRuntimeModels(env);
  const selectedModelCard = models.selectedModelCard;
  const runtimeRoot = resolveGoromboRuntimeRoot({ env });
  const runtimePaths = createGoromboRuntimePaths(runtimeRoot);

  const tools: ToolDefinition[] = [
    loadProtocolsTool,
    retrieveMemoryTool,
    addKnowledgeTool,
    createChecklistTool,
    updateChecklistTool,
    addChecklistItemTool,
    updateChecklistItemTool,
    moveChecklistItemTool,
    archiveChecklistTool,
    listChecklistsTool,
    createTodoTool,
    completeTodoTool,
    updateTodoTool,
    cancelTodoTool,
    listTodosTool,
    storeSessionNoteTool,
    updateSessionNoteTool,
    archiveSessionNoteTool,
    listSessionNotesTool,
    searchMemoryRecordsTool,
    generateImageTool,
    recordImageArtifactTool,
    listImageArtifactsTool,
    scheduleCreateTool,
    schedulePauseTool,
    scheduleResumeTool,
    scheduleUpdateTool,
    scheduleDeleteTool,
    scheduleListTool,
    scheduleGetTool,
    scheduleRunNowTool,
    scheduleRunsTool,
    ...createQaVerificationTools(env, scopeId, onReviewed),
  ];
  const subagents: SubagentDefinition[] = [
    createCapabilityManagerSubagent({ env }),
    createCodingWorkerSubagent({
      workspaceRoot: resolveCodingWorkerWorkspaceRoot(env),
      stateRoot: runtimePaths.codingWorkerState,
      onProgress,
      get goalGraphStore() {
        return codingDeliveryStore(env, typeof scopeId === 'function' ? scopeId() : scopeId);
      },
      env: createCodingWorkerToolEnv(env, runtimeRoot),
      githubMcp: runtimeCodingWorkerGithubMcp,
    }),
    createResearcherSubagent(undefined, scopeId, env),
  ];
  const runtimeTools = retainUniqueRuntimeDefinitions(
    'tool',
    tools,
    resolvedRuntimeCapabilities.tools,
  );
  const runtimeSubagents = retainUniqueRuntimeDefinitions(
    'subagent',
    subagents,
    resolvedRuntimeCapabilities.subagents,
  );

  return {
    model: selectedModelCard.specifier,
    compaction: createFlueCompactionConfig(selectedModelCard),
    instructions: orchestratorInstructions,
    skills: [greetingPreflight, ...resolvedRuntimeCapabilities.skills],
    tools: [...tools, ...runtimeTools],
    subagents: [...subagents, ...runtimeSubagents],
    mcpConnections: resolvedRuntimeCapabilities.mcpConnections,
    cwd: runtimePaths.packagedServer,
    sandbox: createOrchestratorSandbox(runtimePaths.packagedServer),
  };
}

function retainUniqueRuntimeDefinitions<T extends { name: string }>(
  kind: 'tool' | 'subagent',
  builtins: T[],
  runtimeDefinitions: T[],
): T[] {
  const usedNames = new Set(builtins.map((definition) => definition.name));
  return runtimeDefinitions.filter((definition) => {
    if (usedNames.has(definition.name)) {
      console.error(
        `[capabilities] Ignoring runtime ${kind} ${definition.name}: the exported name conflicts with an attached definition.`,
      );
      return false;
    }
    usedNames.add(definition.name);
    return true;
  });
}

function resolveRuntimeCapabilitySnapshot(
  env: Record<string, unknown>,
  runtimeCapabilities: RuntimeCapabilitySnapshot | undefined,
): RuntimeCapabilitySnapshot {
  if (runtimeCapabilities) {
    return runtimeCapabilities;
  }
  if (env === process.env) {
    return runtimeCapabilitySnapshot;
  }
  throw new Error(
    'A capability snapshot loaded from the same environment is required for a custom orchestrator runtime.',
  );
}

function codingDeliveryStore(env: Record<string, unknown>, scopeId: string) {
  const paths = createGoromboRuntimePaths(resolveGoromboRuntimeRoot({ env }));
  return JsonFileCodingTaskRunStore.atStateRoot(join(paths.codingWorkerState, 'deliveries', scopeId));
}

export function Orchestrator(_props: AgentProps): string {
  // The parent owns the scope. A task prompt, workspace path or model-supplied
  // task ID cannot select another delivery's store.
  const [savedScope, setScopeId] = usePersistentState<string>('research-scope', '');
  const [savedReviews, setReviewed] = usePersistentState<string[]>('research-reviewed', []);
  // Flue binds tools before start hooks run. Resolve the delivery at execution
  // time so the first call cannot write to the empty or previous scope.
  let scopeId = savedScope;
  let reviewed = savedReviews;
  const [savedVerification, setVerification] = usePersistentState<{ taskId: string; verified: boolean }[]>(
    'coding-verification', [],
  );
  let codingVerification = savedVerification;
  useAgentStart(() => {
    codingVerification = [];
    setVerification(codingVerification);
    scopeId = randomUUID();
    reviewed = [];
    setScopeId(scopeId);
    setReviewed(reviewed);
  });
  const activeScope = () => {
    if (!scopeId) throw new Error('No active worker delivery.');
    return scopeId;
  };
  const markReviewed = (id: string) => {
    if (reviewed.includes(id)) return;
    reviewed = [...reviewed, id];
    setReviewed(reviewed);
  };
  const publishProgress = useDataWriter('coding-progress');
  const composition = createOrchestratorComposition(process.env, undefined, activeScope, markReviewed, publishProgress);
  useAgentFinish(async (ctx) => {
    if (!scopeId || !ctx.response.toolCalls.some((call) => call.tool === 'task')) return;
    const codingRuns = await codingDeliveryStore(process.env, scopeId).list();
    for (const run of codingRuns) {
      if (reviewed.includes(run.taskId)) continue;
      const state = run.goalGraph;
      const verified = run.status === 'completed' && state?.loop.phase === 'done'
        && state.lastCheck?.passed && state.lastCheck.workspaceDigest
        && state.lastCheck.workspaceDigest === await workspaceDigest(resolveCodingWorkerWorkspaceRoot(process.env));
      markReviewed(run.taskId);
      // Appending on success would ask the model to repeat the answer.
      codingVerification = [...codingVerification, { taskId: run.taskId, verified: Boolean(verified) }];
      setVerification(codingVerification);
      if (verified) continue;
      ctx.append({
        kind: 'signal',
        type: 'coding-verification',
        body: 'No current verified coding result for ' + run.taskId + '. Do not claim completion. Report the outstanding work or blocker.',
      });
    }
    const scope = researchScope(process.env, scopeId);
    const runs = await JsonFileResearchRunStore.atStateRoot(scope.stateRoot).list();
    for (const run of runs) {
      if (reviewed.includes(run.taskId)) continue;
      const qa = verifyRecordedResearch(scope.workspaceRoot, run);
      markReviewed(run.taskId);
      ctx.append({
        kind: 'signal',
        type: 'research-qa',
        body: [
          'Research ' + run.taskId + ' - ' + qa.verdict + '. ' + qa.rationale,
          ...qa.warnings,
          qa.verdict === 'pass'
            ? 'Use qa_verify_research_result with this taskId to read the verified report before synthesizing.'
            : 'Do not present this result as verified. Explain the blocker or return the evidence to the researcher.',
        ].join('\n'),
      });
    }
  });
  const initialData = useInitialData<OrchestratorInitialData | TelegramConversationData | undefined>();
  const delivery = useDelivery();

  useModel(composition.model, { compaction: composition.compaction });
  useRuntimeCapabilities(composition);
  useTool(
    createTelegramReplyTool(
      asTelegramConversationData(initialData),
      resolveTelegramDelivery(delivery),
    ),
  );
  useSandbox(composition.sandbox, { cwd: composition.cwd });
  useResponseFinish(({ response }) => ({
    simOne: {
      modelSpecifier: composition.model,
      usage: response.usage,
      toolCallCount: response.toolCalls.length,
      ...(codingVerification.length ? { codingVerification } : {}),
    },
  }));
  return [
    composition.instructions,
    createOrchestratorContinuationInstructions(
      isOrchestratorInitialData(initialData) ? initialData : undefined,
    ),
  ].filter(Boolean).join('\n\n');
}
Orchestrator.agentName = 'orchestrator';

function isOrchestratorInitialData(value: unknown): value is OrchestratorInitialData {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<OrchestratorInitialData>;
  return (
    typeof candidate.productSessionId === 'string' &&
    typeof candidate.generation === 'number'
  );
}

export function createOrchestratorContinuationInstructions(
  initialData: OrchestratorInitialData | undefined,
): string {
  return initialData?.continuationSummary
    ? renderContinuationContext({
        productSessionId: initialData.productSessionId,
        generation: initialData.generation,
        continuationSummary: initialData.continuationSummary,
      })
    : '';
}

function useRuntimeCapabilities(composition: OrchestratorComposition): void {
  for (const skill of composition.skills) {
    useSkill(skill);
  }
  for (const tool of composition.tools) {
    useTool(tool);
  }
  for (const subagent of composition.subagents) {
    useSubagent(subagent);
  }
  for (const connection of composition.mcpConnections) {
    useMcpConnection(connection);
  }
}

export function createOrchestratorSandbox(packagedServerRoot: string): SandboxFactory {
  return {
    ...local({ cwd: packagedServerRoot }),
    tools: () => [],
  };
}

/**
 * Creates the orchestrator compaction policy from the selected model card budget.
 */
export function createFlueCompactionConfig(modelCard: AgentModelCard): {
  reserveTokens: number;
  keepRecentTokens: number;
  model: string;
} {
  const budget = calculateContextBudget(modelCard);

  return {
    reserveTokens: budget.compactionReserveTokens,
    keepRecentTokens: budget.keepRecentTokens,
    model: modelCard.specifier,
  };
}

export function resolveCodingWorkerWorkspaceRoot(env: Record<string, unknown>): string {
  return resolveCodingWorkspaceRoot({ env });
}

function createCodingWorkerToolEnv(
  env: Record<string, unknown>,
  runtimeRoot: string,
): Record<string, string | undefined> {
  return {
    GOROMBO_RUNTIME_ROOT: runtimeRoot,
    GITHUB_PERSONAL_ACCESS_TOKEN: readOptionalEnv(env, 'GITHUB_PERSONAL_ACCESS_TOKEN'),
  };
}

function readOptionalEnv(env: Record<string, unknown>, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function createOrchestratorRuntimeCapabilityBlock(): string {
  return `# Runtime Capabilities

The following capabilities are actually attached to this main agent at runtime:

- Tool: \`load_protocols\`
- Tool: \`retrieve_memory\`
- Tool: \`add_knowledge\`
- Tool: \`create_checklist\` / \`update_checklist\` / \`archive_checklist\` / \`list_checklists\`
- Tool: \`add_checklist_item\` / \`update_checklist_item\` / \`move_checklist_item\`
- Tool: \`create_todo\` / \`update_todo\` / \`complete_todo\` / \`cancel_todo\` / \`list_todos\`
- Tool: \`store_session_note\` / \`update_session_note\` / \`archive_session_note\` / \`list_session_notes\`
- Tool: \`search_memory_records\`
- Tool: \`generate_image\`
- Tool: \`record_image_artifact\`
- Tool: \`list_image_artifacts\`
- Tool: \`schedule_create\` / \`schedule_pause\` / \`schedule_resume\` / \`schedule_update\` / \`schedule_delete\` / \`schedule_list\` / \`schedule_get\` / \`schedule_run_now\` / \`schedule_runs\` (scheduled/recurring/one-shot agent turns; ownerScope is derived from the trusted eventId and enforced on every non-create op)
- Tool: \`telegram_reply\` (when TELEGRAM_BOT_TOKEN is configured)
- Tool: \`qa_verify_research_result\` (QA verification gate: independently verifies a research result's evidence chain and returns a grounded verdict)
- Subagent: \`researcher\`
- Subagent: \`coding-worker\` (repository inspection/editing, shell/test/debug, code review, repository lifecycle, approval-gated git operations, and GitHub work)
- Subagent: \`capability-manager\` (validated, approval-gated runtime skill, tool, worker, and MCP lifecycle administration)

Use the configured model card from the project model registry. Worker-backed capabilities count as capabilities of this main agent. An attached capability does not establish that a specific provider account is authenticated, a repository is authorized, or an operation completed; require responsible worker/tool evidence.

For any current, external, web, source-backed, or research task, delegate with the Flue task tool using agent: "researcher". Do not perform web search directly and do not call web-capable retrieval tools from the main agent. The researcher owns \`web_research\`, including basic, standard, and deep research modes.

Require the researcher to return its taskId. Before presenting a research result as verified, pass that exact taskId to \`qa_verify_research_result\`. The gate independently checks the research evidence chain (claims vs. sources, ledger consistency) and returns a grounded verdict — you remain the authority; the gate informs your decision. On \`pass\`, synthesize from the report returned by the QA tool and preserve unsupported flags. On \`fail\`, do NOT present the research as verified and do NOT retry silently: loop back to the researcher with the verdict and its evidence attached, or escalate to the operator. On \`inconclusive\` (the research artifact is missing or unreadable), that is not a pass — re-run the research or locate the artifact before trusting it. Surface the verdict and any warnings when they affect confidence.

For coding-related work, including repository work and GitHub work through the Coding Worker, delegate with the Flue task tool using agent: "coding-worker". Do not call coding-worker internal subagents directly. The coding-worker lead executes the goal-graph core and decides whether code-review, GitHub/PR, or future worker-local subagents are needed. Surface coding-worker public progress events and structured results to the user when available. GitHub authentication is trusted Coding Worker runtime configuration through the official GitHub MCP; never put a PAT in delegation text or model-visible context.

For runtime capability lifecycle requests, delegate with the Flue task tool using agent: "capability-manager" and include the persisted normalized message \`eventId\`. The main agent does not own direct capability mutation tools. The capability-manager owns list, inspect, validate, add, update, enable, disable, and remove through the shared lifecycle service and trusted approval service. Its tools reload the applicable protocol bundle from trusted SQLite state and fail closed when the event or protocol context is unavailable.

Call \`load_protocols\` once for the current event before other tools, delegation, or final reasoning. A successful result satisfies the protocols-first directive for this event. Do not reload it. Apply the rules and proceed immediately. For coding, call \`task\` with agent \`coding-worker\` and include the task and the returned \`protocolBundle\` inside the prompt string. When delegating to \`capability-manager\`, include the persisted event id instead; trusted application code reloads and applies that event's protocol directives.

Use \`retrieve_memory\` when stored conversation, project, or user context would materially help. Pass delegated findings into the final answer, and mention \`providerFailures\` when they affect confidence.`;
}
