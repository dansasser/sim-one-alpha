import { defineTool } from '@flue/runtime';
import * as v from 'valibot';
import { verifyResearchResult } from './research-verification.js';
import { resolveResearchWorkspaceRoot } from '../workers/researcher/research/research-paths.js';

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

export function createQaVerificationTools(env: Record<string, unknown> = process.env) {
  return [
    defineTool({
      name: 'qa_verify_research_result',
      description:
        'QA verification gate: independently verify a research result before it becomes a response. ' +
        'Reads the research report + evidence-ledger sidecar from the research workspace and checks the ' +
        'evidence chain (report present, ledger non-empty, no duplicate ids, internally consistent). ' +
        'Returns a grounded verdict (pass / fail / inconclusive) with the checks and rationale. A fail is ' +
        'a complete, valid outcome — do NOT retry silently; loop back to the researcher with the verdict ' +
        '+ evidence, or escalate. An inconclusive verdict (missing/unreadable artifact) is not a pass.',
      input: v.object({
        workspace: v.optional(v.string()),
      }),
      run({ data }) {
        const workspace =
          (data.workspace && data.workspace.trim().length > 0
            ? data.workspace.trim()
            : resolveResearchWorkspaceRoot(env));
        const result = verifyResearchResult(workspace);
        return {
          output: {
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
