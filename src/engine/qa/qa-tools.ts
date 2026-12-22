import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { verifyResearchResult } from './research-verification.js';
import { researchScope, researchWorkspace } from '../workers/researcher/research/research-paths.js';
import { JsonFileResearchRunStore, type ResearchRunRecord } from '../workers/researcher/research/research-run-store.js';
import { allGoalNodesVerified } from '../../core/schemas/goal-graph.js';
import { researchArtifacts } from '../workers/researcher/research/research-report.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The QA verification gate tools, owned by the orchestrator.
 *
 * These are NOT a sibling domain worker: they are an internal, in-process
 * verification capability the orchestrator applies to worker results before
 * synthesizing a response. The orchestrator remains the authority — the gate
 * informs the response decision (admit / loop back with evidence / escalate);
 * it never admits the request or approves its own result.
 *
 * First consumer: research. `qa_verify_research_result` independently verifies
 * the research evidence chain (claims vs. sources, ledger consistency) and
 * returns a grounded verdict. A `fail` loops back to the worker with the verdict
 * + evidence attached, or escalates — never a silent retry.
 */

export function verifyRecordedResearch(workspaceRoot: string, record: ResearchRunRecord) {
  const { taskId, state } = record;
  const workspace = researchWorkspace(workspaceRoot, taskId);
  const settled = record.status === 'completed' && state.loop.phase === 'done' && allGoalNodesVerified(state.graph);
  const result = verifyResearchResult(workspace, settled ? { taskId, state } : undefined);
  const dir = join(workspace, 'qa');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'verification-ledger.json'), JSON.stringify(result.serializedLedger, null, 2) + '\n');
  writeFileSync(join(dir, 'verdict.md'), [
    '# Research QA - ' + taskId, '', result.verdict, '', result.rationale, '',
    ...result.checks.map((check) => '- ' + (check.passed ? 'Pass' : 'Fail') + ' - ' + check.name),
    ...result.warnings, '',
  ].join('\n'));
  return result;
}

export function createQaVerificationTools(
  env: Record<string, unknown> = process.env,
  scopeId: string | (() => string) = randomUUID(),
  onReviewed?: (taskId: string, verdict: string) => void,
) {
  return [
    defineTool({
      name: 'qa_verify_research_result',
      description:
        'QA verification gate: independently verify a research result before it becomes a response. ' +
        'Supply the taskId returned by the researcher in this delivery. Checks the ' +
        'evidence chain (report present, ledger non-empty, no duplicate ids, internally consistent). ' +
        'Returns a grounded verdict (pass / fail / inconclusive) with the checks and rationale. A fail is ' +
        'a complete, valid outcome — do NOT retry silently; loop back to the researcher with the verdict ' +
        '+ evidence, or escalate. An inconclusive verdict (missing/unreadable artifact) is not a pass.',
      input: v.strictObject({
        taskId: v.pipe(v.string(), v.regex(/^research-[0-9a-f]{16}$/)),
      }),
      async run({ data }) {
        const scope = researchScope(env, typeof scopeId === 'function' ? scopeId() : scopeId);
        const record = await JsonFileResearchRunStore.atStateRoot(scope.stateRoot).get(data.taskId);
        if (!record) {
          return { output: { verdict: 'inconclusive', rationale: 'No such research task in this delivery.' } };
        }
        const result = verifyRecordedResearch(scope.workspaceRoot, record);
        onReviewed?.(record.taskId, result.verdict);
        return {
          output: {
            taskId: record.taskId,
            ...(result.verdict === 'pass'
              ? { report: researchArtifacts(record.taskId, record.state).report }
              : {}),
            verdict: result.verdict,
            rationale: result.rationale,
            checkCount: result.checks.length,
            checks: result.checks.map((check) => ({
              id: check.id,
              name: check.name,
              method: check.method,
              passed: check.passed,
              output: check.outputTail,
            })),
            warnings: result.warnings,
            guidance:
              result.verdict === 'pass'
                ? 'The research evidence chain is verified. You may synthesize the response from it.'
                : result.verdict === 'fail'
                  ? 'The research evidence chain is NOT verified. Do not present it as verified. Loop back to the researcher with this verdict and evidence, or escalate. Never retry silently.'
                  : 'The research artifact is missing or unreadable, so it could not be verified. This is not a pass. Re-run the research or locate the artifact before trusting it.',
          },
        };
      },
    }),
  ];
}
