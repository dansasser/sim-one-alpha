import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
 * research state port. Retrieval stays the existing `web_research` tool; these
 * tools are the discipline that binds every material claim to content actually
 * retrieved, and gate completion on that evidence.
 *
 * Flow the tools enforce: web_research a lead -> record_research_sources ->
 * cite a verified passage -> declare material claims (verified citation or
 * explicit unsupported flag) -> check_evidence_gate -> write_report (markdown +
 * JSON ledger sidecar) -> mark_task_complete.
 */

export const REPORT_FILENAME = 'report.md';
export const LEDGER_FILENAME = 'evidence-ledger.json';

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

/**
 * Record retrieved sources into the evidence ledger so citations verify
 * against what was actually retrieved. The model calls this with the sources
 * `web_research` returned (url + content); each recorded source becomes a
 * fetch the ledger can verify citations against.
 */
export function createRecordResearchSourcesTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'record_research_sources',
    description:
      'Record retrieved sources into the evidence ledger. Pass the sources web_research returned as {url, content} pairs — only sources you may cite. Each recorded source becomes fetch-verified evidence: web_cite will refuse any passage not present in the recorded content. Recording is idempotent per url (the latest content wins).',
    input: v.object({
      sources: v.pipe(
        v.array(
          v.object({
            url: v.pipe(v.string(), v.minLength(8)),
            content: v.pipe(v.string(), v.minLength(1)),
          }),
        ),
        v.minLength(1),
      ),
    }),
    async run({ data }) {
      const recorded: string[] = [];
      await options.port.mutate((state) => {
        const ledger = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER);
        for (const source of data.sources) {
          if (source.url && source.content) {
            ledger.recordFetch(source.url, source.content);
            recorded.push(source.url);
          }
        }
        return { ...state, ledger: ledger.toDoc() };
      });
      return {
        output: {
          recorded,
          count: recorded.length,
          reminder:
            'Cite these sources with web_cite (url + exact passage). Leads are not evidence — only recorded, cited content is.',
        },
      };
    },
  });
}

/** Cite a material claim to a recorded source with a verified passage. */
export function createCiteTool(options: ResearchToolOptions) {
  return defineTool({
    name: 'web_cite',
    description:
      'Cite a material claim to a recorded source: url + the exact supporting passage. The passage must appear in content previously recorded for that url (record_research_sources); otherwise the citation is refused. Citations are the only path from research leads to report evidence.',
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
      'Declare a material claim of the report. A claim is satisfied by at least one verified citation id, or by unsupported: true (an explicit honesty flag — the report will say the claim is unsupported). Zero-citation unflagged claims are refused.',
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
    description:
      'Write the research report (markdown, fixed sections: question, findings, citations, limitations) plus the JSON evidence-ledger sidecar into the workspace. Every material claim in the report must correspond to a declared claim in the ledger. The sidecar is the artifact the QA verification gate checks.',
    input: v.object({
      markdown: v.pipe(v.string(), v.minLength(20), v.maxLength(200_000)),
    }),
    async run({ data }) {
      const state = await options.port.read();
      const ledger = EvidenceLedger.fromDoc(state.ledger ?? EMPTY_LEDGER);
      mkdirSync(options.workspace, { recursive: true });
      const reportPath = join(options.workspace, REPORT_FILENAME);
      const ledgerPath = join(options.workspace, LEDGER_FILENAME);
      writeFileSync(
        reportPath,
        data.markdown.endsWith('\n') ? data.markdown : `${data.markdown}\n`,
        'utf8',
      );
      writeFileSync(ledgerPath, `${JSON.stringify(ledger.serialize(), null, 2)}\n`, 'utf8');
      await options.port.setReportPath(reportPath);
      const serialized = ledger.serialize() as {
        counts: { citations: number; claims: number; unsupported: number };
      };
      return {
        output: {
          reportPath,
          ledgerPath,
          counts: serialized.counts,
          reminder:
            'Completion still requires: every task node verified and the evidence gate passing.',
        },
      };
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
      const reportPath = join(options.workspace, REPORT_FILENAME);
      if (!existsSync(reportPath)) {
        throw new Error(
          'Refused: no report.md in the workspace. Write the report with write_report before declaring completion.',
        );
      }
      await options.port.mutate((previous) => ({
        ...previous,
        loop: { ...previous.loop, phase: 'done', evidence: data.evidence },
      }));
      return {
        output: {
          accepted: true,
          message:
            `Completion recorded. Report: ${reportPath}; citations: ${gate.citationCount}; ` +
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
    createCiteTool(options),
    createDeclareClaimTool(options),
    createEvidenceGateTool(options),
    createWriteReportTool(options),
    createMarkResearchCompleteTool(options),
    createReportBlockedTool(options),
  ];
}

export { deriveReadyGoalNodes };
