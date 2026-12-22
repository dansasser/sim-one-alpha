import { createHash } from 'node:crypto';
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import type { ToolDefinition } from '@flue/runtime';
import { writeResearchArtifacts } from './research-report.js';
import { verifyResearchResult } from '../../../qa/research-verification.js';
import {
  allGoalNodesVerified,
  deriveReadyGoalNodes,
  type GoalTaskGraph,
  type ProposedGoalTaskGraph,
} from '../../../../core/schemas/goal-graph.js';
// Plan legality is decided in exactly one place (the coding worker's pure
// plan-validation module, which imports only shared goal-graph types). The
// researcher reuses it rather than duplicating it; lifting it to a shared
// module is a noted follow-up.
import { applyGoalGraphUpdate } from '../../coding-worker/goal-graph/plan-validation.js';
import { EvidenceLedger, EMPTY_LEDGER } from './evidence-ledger.js';
import type { ResearchStatePort } from './research-state.js';

/**
 * The researcher worker's evidence tools: the claim/citation/gate/report
 * surface of the research agent's execution core, bound to the durable
 * research state port. Retrieval stays with the trusted web and GitHub tools; these
 * tools are the discipline that binds every material claim to content actually
 * retrieved, and gate completion on that evidence.
 *
 * Flow the tools enforce: web_research a lead ->
 * cite a verified passage -> declare material claims (verified citation or
 * explicit unsupported flag) -> check_evidence_gate -> write_report (markdown +
 * JSON ledger sidecar) -> mark_task_complete.
 */

export { REPORT_FILENAME, LEDGER_FILENAME } from './research-report.js';

export interface ResearchToolOptions {
  port: ResearchStatePort;
  /** Workspace directory the report + ledger sidecar are written into. */
  workspace: string;
}

const nodeStatus = v.union([
  v.literal('pending'),
  v.literal('running'),
  v.literal('verified'),
  v.literal('blocked'),
  v.literal('failed'),
]);

const nodeSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
  status: nodeStatus,
  dependsOn: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  evidence: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(4000)))),
  reopenReason: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2000)))),
});

const graphSchema = v.object({
  revision: v.number(),
  goal: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
  nodes: v.pipe(v.array(nodeSchema), v.minLength(1), v.maxLength(64)),
});

/** Create or revise the task graph (full replacement, revision compare-and-swap). */
export function createUpdatePlanTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'update_plan',
    description:
      "Create or revise the research task graph — a DAG of nodes, each with an id, title, status (pending/running/verified/blocked/failed), and dependsOn ids. Full replacement: submit the WHOLE graph every time. REVISION RULE: pass the plan's CURRENT revision — the 'revision' field from the last accepted update_plan result (pass 0 before the first plan). Do NOT increment it; the tool bumps it. Status flow: pending -> running (when you start the node) -> verified (with evidence). You cannot jump straight to verified, and 'verified' requires evidence. Trivial tasks may be a single node. Reopening a verified node (status back to 'pending') requires a reopenReason and resets its dependents. Returns the accepted graph, the new revision, and which nodes are ready.",
    input: graphSchema,
    async run({ data }) {
      const state = await options.port.read();
      const result = applyGoalGraphUpdate(
        data as ProposedGoalTaskGraph,
        state.graph as GoalTaskGraph,
      );
      if (!result.ok) {
        throw new Error(`Plan update rejected:\n- ${result.errors.join('\n- ')}`);
      }
      const graph = result.graph;
      await options.port.mutate((previous) => ({ ...previous, graph }));
      return {
        output: {
          accepted: true,
          revision: graph.revision,
          nodeCount: graph.nodes.length,
          readyNodes: result.readyIds.map((id) => {
            const node = graph.nodes.find((candidate) => candidate.id === id);
            return { id, title: node?.title ?? '' };
          }),
          reopened: result.reopened,
          resetDependents: result.resetDependents,
          nodes: graph.nodes.map((node) => ({
            id: node.id,
            title: node.title,
            status: node.status,
            attempts: node.attempts,
          })),
        },
      };
    },
  });
}

// Only a trusted retrieval implementation may supply retrieval text.
// Preserve its event lookup, provider chain, return value and tool schema.
export function bindResearchRetrieval(
  tool: ToolDefinition, port: ResearchStatePort, eventId?: string, pages?: Map<string, string>,
): ToolDefinition {
  return {
    ...tool,
    async run(context) {
      pages?.clear();
      const result = await tool.run(eventId ? { ...context, data: { ...('data' in context && typeof context.data === 'object' ? context.data : {}), eventId } } : context);
      if (typeof result !== 'string') throw new Error('Unexpected research response.');
      const payload = JSON.parse(result);
      if (payload?.status === 'completed' && Array.isArray(payload.sources)) {
        await port.mutate((state) => {
          const ledger = EvidenceLedger.fromDoc(state.ledger);
          for (const source of payload.sources) {
            if (typeof source?.url === 'string' && /^https?:\/\//i.test(source.url) &&
                typeof source.content === 'string' && source.content.trim()) {
              // Preserve the downloaded text privately in the run. Only the selected
              // excerpt goes into model context. Never accept page text from tool arguments.
              const page = pages?.get(source.pageDigest);
              if (page && (createHash('sha256').update(page).digest('hex') !== source.pageDigest ||
                  !page.includes(source.content))) throw new Error('Downloaded page does not match the evidence.');
              ledger.recordFetch(source.url, page ?? source.content, source.fetchedAt, source.pageDigest, source.excerpted);
            }
          }
          return {
            ...state, ledger: ledger.toDoc(),
            ...(payload.evidenceType === 'search-snippet' ? { usedSearchSnippets: true } : {}),
          };
        });
      }
      return result;
    },
  };
}

export function createReadResearchPageTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'read_research_page',
    description: 'Find text within a page already downloaded by web_research or github_research for this task. Supply a short keyword stem or a character offset. Returns exact passages and offsets without network access. Use before reporting missing evidence.',
    input: v.strictObject({
      url: v.string(),
      find: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(150))),
      offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
    }),
    async run({ data }) {
      const fetch = EvidenceLedger.fromDoc((await options.port.read()).ledger).getFetch(data.url);
      if (!fetch?.pageDigest || fetch.contentDigest !== fetch.pageDigest ||
          createHash('sha256').update(fetch.content).digest('hex') !== fetch.pageDigest) {
        throw new Error('This task has no verified full page for that URL.');
      }
      const windows: { offset: number; text: string }[] = [];
      const text = fetch.content;
      let cursor = data.offset ?? 0;
      const find = data.find?.toLowerCase().trim();
      const lower = text.toLowerCase();
      while (cursor < text.length && windows.length < 5) {
        const match = find ? lower.indexOf(find, cursor) : cursor;
        if (match < 0) break;
        const offset = find ? Math.max(cursor, match - 300) : cursor;
        const part = text.slice(offset, offset + (find ? 1000 : 5000));
        windows.push({ offset, text: part });
        cursor = offset + part.length;
        if (!find) break;
      }
      return { output: { url: data.url, length: text.length, windows, nextOffset: cursor } };
    },
  });
}

/** Confirm prior retrievals without accepting model-supplied evidence. */
export function createRecordResearchSourcesTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'record_research_sources',
    description: 'Confirm URLs already captured automatically by web_research or github_research. This cannot add or change retrieved content.',
    input: v.object({
      sources: v.pipe(v.array(v.object({ url: v.string(), content: v.optional(v.string()) })), v.minLength(1)),
    }),
    async run({ data }) {
      const ledger = EvidenceLedger.fromDoc((await options.port.read()).ledger);
      const recorded = data.sources.map(({ url, content }) => {
        const fetch = ledger.getFetch(url);
        if (!fetch || (content !== undefined && fetch.content !== content)) {
          throw new Error('Source does not match a retrieval result from this run.');
        }
        return url;
      });
      return { output: { recorded, count: recorded.length } };
    },
  });
}

/** Cite a material claim to a recorded source with a verified passage. */
export function createCiteTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'web_cite',
    description:
      'Cite a material claim to a recorded source: url + the exact supporting passage. The passage must appear in content retrieved by web_research or github_research for that URL; otherwise the citation is refused. Citations are the only path from research leads to report evidence.',
    input: v.object({
      url: v.pipe(v.string(), v.minLength(8)),
      claim: v.pipe(v.string(), v.minLength(3), v.maxLength(1000)),
      passage: v.pipe(v.string(), v.minLength(3), v.maxLength(4000)),
    }),
    async run({ data }) {
      let citationId = '';
      await options.port.mutate((state) => {
        const ledger = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER);
        const citation = ledger.cite(data.url, data.claim, data.passage);
        citationId = citation.id;
        return { ...state, ledger: ledger.toDoc() };
      });
      return {
        output: {
          citationId,
          url: data.url,
          status: 'verified',
          reminder: 'Declare this citation against a material claim with declare_claim.',
        },
      };
    },
  });
}

/** Declare a material claim (verified citations or explicit unsupported flag). */
export function createDeclareClaimTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'declare_claim',
    description:
      'Declare a material claim of the report. Use the same text as the claim passed to web_cite. A claim is satisfied by at least one verified citation id, or by unsupported: true (an explicit honesty flag — the report will say the claim is unsupported). Zero-citation unflagged claims are refused.',
    input: v.object({
      text: v.pipe(v.string(), v.minLength(3), v.maxLength(2000)),
      citationIds: v.optional(v.array(v.string())),
      unsupported: v.optional(v.boolean()),
    }),
    async run({ data }) {
      let claimId = '';
      await options.port.mutate((state) => {
        const ledger = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER);
        const claim = ledger.declareClaim(data.text, {
          citationIds: data.citationIds ?? [],
          unsupported: data.unsupported ?? false,
        });
        claimId = claim.id;
        return { ...state, ledger: ledger.toDoc() };
      });
      return {
        output: {
          claimId,
          citationIds: data.citationIds ?? [],
          unsupported: data.unsupported ?? false,
        },
      };
    },
  });
}

/** Check whether every material claim is satisfied and the ledger is consistent. */
export function createEvidenceGateTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'check_evidence_gate',
    description:
      'Check whether every material claim is satisfied (verified citations or explicit unsupported flags) and the ledger is internally consistent. Completion is refused unless this passes.',
    input: v.object({}),
    async run() {
      const state = await options.port.read();
      const gate = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER).gate();
      return { output: gate };
    },
  });
}

/** Write the markdown report + JSON ledger sidecar into the workspace. */
export function createWriteReportTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'write_report',
    description: 'Generate the report and evidence ledger from the plan and declared claims. Takes no arguments.',
    input: v.strictObject({}),
    async run() {
      const state = await options.port.read();
      const gate = EvidenceLedger.fromDoc(state.ledger).gate();
      if (!state.graph.goal.trim() || !gate.pass) {
        throw new Error('Record the question and satisfy the evidence gate before writing the report.');
      }
      const { reportPath, ledgerPath } = writeResearchArtifacts(options.workspace, options.port.taskId, state);
      await options.port.setReportPath(reportPath);
      return { output: { taskId: options.port.taskId, reportPath, ledgerPath, counts: {
        citations: gate.citationCount, claims: gate.claimCount, unsupported: gate.unsupportedCount,
      } } };
    },
  });
}

/** Completion gate: refuse settlement unless the graph, gate, and report all hold. */
export function createMarkResearchCompleteTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'mark_task_complete',
    description:
      "Record that the research goal is met and the task is complete. Refused unless: every task-graph node is verified; the evidence gate passes (every material claim backed by a verified citation or explicitly flagged unsupported); and a report.md exists in the workspace. Provide evidence: what the report answers, the citation count, and the gate result.",
    input: v.object({
      evidence: v.pipe(
        v.string(),
        v.minLength(10, 'Evidence must be at least 10 characters.'),
        v.maxLength(4000, 'Evidence must be at most 4000 characters.'),
      ),
    }),
    async run({ data }) {
      const state = await options.port.read();
      if (state.loop.phase === 'stuck') {
        throw new Error(
          'This research task was already escalated as blocked. Do not declare completion; wait for the operator.',
        );
      }
      if (state.graph.nodes.length === 0) {
        throw new Error(
          'Refused: no task graph exists yet. Call update_plan first — even a trivial task gets one node — and verify it before declaring completion.',
        );
      }
      if (!allGoalNodesVerified(state.graph)) {
        const unverified = state.graph.nodes
          .filter((node) => node.status !== 'verified')
          .map((node) => `${node.id} (${node.status})`)
          .join(', ');
        throw new Error(
          `Refused: task-graph nodes are not all verified: ${unverified}. Finish and verify them (with evidence) before declaring completion.`,
        );
      }
      const gate = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER).gate();
      if (!gate.pass) {
        throw new Error(
          `Refused: the evidence gate does not pass (${gate.issues.length} issue(s): ` +
            `${gate.issues.map((issue) => issue.issue).join('; ') || 'no material claims declared'}). ` +
            'Declare every material claim with a verified citation or an explicit unsupported flag, then re-check.',
        );
      }
      const qa = verifyResearchResult(options.workspace, { taskId: options.port.taskId, state });
      if (qa.verdict !== 'pass') {
        throw new Error('Refused: ' + qa.rationale + ' Regenerate the report with write_report.');
      }
      await options.port.mutate((previous) => ({
        ...previous,
        loop: { ...previous.loop, phase: 'done', evidence: data.evidence },
      }));
      return {
        output: {
          accepted: true,
          taskId: options.port.taskId,
          message:
            `Completion recorded. Return taskId ${options.port.taskId} to the orchestrator for QA. Citations: ${gate.citationCount}; ` +
            `claims: ${gate.claimCount} (${gate.unsupportedCount} explicitly unsupported). ` +
            'Summarize the research for the operator.',
        },
      };
    },
  });
}

/** Honest stop: escalate to the operator instead of looping. */
export function createReportBlockedTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'report_blocked',
    description:
      'Report that the research task cannot proceed (sources unavailable, paywalled, contradictory, or a decision only the operator can make). This is a success path, not a failure: it escalates to the operator with a precise reason instead of looping. Provide a precise reason.',
    input: v.object({
      reason: v.pipe(v.string(), v.minLength(10), v.maxLength(4000)),
    }),
    async run({ data }) {
      await options.port.mutate((previous) => ({
        ...previous,
        loop: { ...previous.loop, phase: 'stuck', reason: data.reason },
      }));
      return {
        output: {
          accepted: true,
          message: `Blocked report recorded: ${data.reason}. Stop working and surface this to the operator.`,
        },
      };
    },
  });
}

/** Build the full researcher evidence-tool set bound to one run's state port. */
export function createResearchTools(options: ResearchToolOptions) {
  return [
    createUpdatePlanTool(options),
    createRecordResearchSourcesTool(options),
    createReadResearchPageTool(options),
    createCiteTool(options),
    createDeclareClaimTool(options),
    createEvidenceGateTool(options),
    createWriteReportTool(options),
    createMarkResearchCompleteTool(options),
    createReportBlockedTool(options),
  ];
}

export { deriveReadyGoalNodes };
