import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { ResearchRunState } from './research-run-store.js';
import { EvidenceLedger } from './evidence-ledger.js';

export const REPORT_FILENAME = 'report.md';
export const LEDGER_FILENAME = 'evidence-ledger.json';

function inline(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/[\\`*_{}[\]<>#!|]/g, '\\$&');
}

// Both artifacts are projections of the same run. There is no second,
// free-form findings field in which unrecorded claims can be introduced.
export function researchArtifacts(taskId: string, state: ResearchRunState) {
  const ledger = EvidenceLedger.fromDoc(state.ledger);
  const claims = state.ledger.claims;
  const cited = new Set(claims.flatMap((c) => c.unsupported ? [] : c.citationIds));
  const unsupported = claims.filter((c) => c.unsupported);
  const report = [
    '# Question', '', inline(state.graph.goal), '',
    '## Findings', '',
    ...claims.filter((c) => !c.unsupported).map((c) =>
      `- ${inline(c.text)} [${c.citationIds.join(', ')}]`),
    '', '## Citations', '',
    ...state.ledger.citations.filter((c) => cited.has(c.id)).map((c) =>
      `- [${c.id}] ${inline(c.url)} — “${inline(c.passage)}”`),
    '', '## Limitations', '',
    ...(state.ledger.fetches.some(f => f.excerpted)
      ? ['Citations were checked against selected passages from downloaded pages.', ''] : []),
    ...(state.usedSearchSnippets ? ['Evidence includes DuckDuckGo search snippets. Snippets do not establish full-page review.', ''] : []),
    ...(unsupported.length
      ? unsupported.map((c) => `- Unsupported: ${inline(c.text)}`)
      : ['No claims were marked unsupported.']),
    '',
  ].join('\n');
  const sidecar = { taskId, question: state.graph.goal, ...ledger.serialize() };
  return { report, sidecar };
}

export function writeResearchArtifacts(workspace: string, taskId: string, state: ResearchRunState) {
  const { report, sidecar } = researchArtifacts(taskId, state);
  mkdirSync(workspace, { recursive: true });
  const reportPath = join(workspace, REPORT_FILENAME);
  const ledgerPath = join(workspace, LEDGER_FILENAME);
  writeFileSync(reportPath, report, 'utf8');
  writeFileSync(ledgerPath, JSON.stringify(sidecar, null, 2) + '\n', 'utf8');
  return { reportPath, ledgerPath };
}
