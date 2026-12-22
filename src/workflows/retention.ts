import { type PortableIndex, retentionProposal } from '../engine/rag/portable-index.js';
import { verifyResearchResult } from '../engine/qa/research-verification.js';
import { researchScope, researchWorkspace } from '../engine/workers/researcher/research/research-paths.js';
import { JsonFileResearchRunStore, type ResearchRunRecord } from '../engine/workers/researcher/research/research-run-store.js';
import { allGoalNodesVerified } from '../core/schemas/goal-graph.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

// Reload from this delivery and re-run QA on the actual bytes at write time.
// A model-supplied verdict, score, excerpt or old task cannot authorize a write.
export async function retainResearch(
  store: PortableIndex, env: Record<string, unknown>, delivery: string, taskId: string,
) {
  const scope = researchScope(env, delivery);
  const record = await JsonFileResearchRunStore.atStateRoot(scope.stateRoot).get(taskId);
  if (!record || verifyRecordedResearch(scope.workspaceRoot, record).verdict !== 'pass') {
    return { status: 'rejected', reason: 'Current delivery QA pass required.' };
  }
  const proposal = retentionProposal(record, env);
  if (!proposal.summary.eligible) return { status: 'rejected', ...proposal.summary };
  return { ...proposal.summary, ...await store.retain(proposal.document) };
}
