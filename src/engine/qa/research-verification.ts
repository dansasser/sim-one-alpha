import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { researchArtifacts, REPORT_FILENAME, LEDGER_FILENAME } from '../workers/researcher/research/research-report.js';
import { EvidenceLedger } from '../workers/researcher/research/evidence-ledger.js';
import type { ResearchRunState } from '../workers/researcher/research/research-run-store.js';
import {
  VerificationLedger,
  type CheckRecord,
  type Verdict,
} from './verification-ledger.js';

/**
 * Research verification for the SIM-ONE Alpha QA verification gate.
 *
 * The first consumer of the QA gate (per the handoff): a research report goes
 * through this gate — claims vs. sources, ledger consistency — before it becomes
 * a response. This is the safeguard against the research agent's known defect
 * (content accurate, evidence chain inconsistent).
 *
 * The gate verifies INDEPENDENTLY: it recomputes the evidence chain from the
 * research ledger sidecar rather than trusting the researcher's own gate result.
 * It checks:
 *   - the report deliverable is present,
 *   - the evidence ledger sidecar is readable and non-empty,
 *   - no duplicate citation/claim ids,
 *   - the ledger is internally consistent (every material claim satisfied by a
 *     verified citation or explicitly flagged unsupported; every citation bound
 *     to a recorded fetch with a matching digest).
 *
 * A `fail` is a complete, valid outcome — the job is to determine the verdict,
 * not to make it pass. Independent source re-fetch (re-retrieving cited pages
 * and comparing digests) is a documented follow-up; this gate verifies the
 * evidence chain's internal soundness, which is what the dogfood run caught.
 */

export const RESEARCH_REPORT_FILENAME = REPORT_FILENAME;
export const RESEARCH_LEDGER_FILENAME = LEDGER_FILENAME;

/** The evidence-ledger sidecar shape (EvidenceLedger.serialize()); no raw content. */
interface LedgerSidecar {
  fetches: Array<{
    url: string;
    retrievedAt: string;
    contentDigest: string;
    contentLength: number;
  }>;
  citations: Array<{
    id: string;
    url: string;
    claim: string;
    passage: string;
    status: string;
    digestAtCite: string;
  }>;
  claims: Array<{
    id: string;
    text: string;
    citationIds: string[];
    unsupported: boolean;
  }>;
  counts?: { citations: number; claims: number; unsupported: number };
}

export interface ResearchVerificationResult {
  verdict: Verdict;
  rationale: string;
  checks: CheckRecord[];
  /** The serialized verification ledger (digests + tails only; no raw output). */
  serializedLedger: object;
  /** Non-blocking consistency warnings from the verdict gate. */
  warnings: string[];
}

/**
 * Verify a research result in the given research workspace. Reads the report +
 * ledger sidecar the researcher wrote, verifies the evidence chain independently,
 * and returns a grounded verdict.
 */
export function verifyResearchResult(
  workspace: string,
  run?: { taskId: string; state: ResearchRunState },
): ResearchVerificationResult {
  const ledger = new VerificationLedger();
  const reportPath = join(workspace, RESEARCH_REPORT_FILENAME);
  const ledgerPath = join(workspace, RESEARCH_LEDGER_FILENAME);

  // Check 1: the report deliverable is present.
  let report: string | undefined;
  try {
    report = readFileSync(reportPath, 'utf8');
  } catch {
    // A missing or unreadable artifact is inconclusive.
  }
  const reportExists = report !== undefined;
  ledger.recordCheck({
    name: 'research report present',
    method: 'command',
    command: reportPath,
    exitCode: null,
    passed: reportExists,
    output: reportExists
      ? 'report.md exists in the research workspace'
      : 'report.md is missing from the research workspace',
  });

  // Check 2: the evidence ledger sidecar is readable.
  let sidecar: LedgerSidecar | null = null;
  let ledgerReadable = false;
  let readError = '';
  if (existsSync(ledgerPath)) {
    try {
      sidecar = JSON.parse(readFileSync(ledgerPath, 'utf8')) as LedgerSidecar;
      ledgerReadable = Boolean(sidecar) &&
        Array.isArray(sidecar.claims) && Array.isArray(sidecar.fetches) && Array.isArray(sidecar.citations) &&
        [...sidecar.claims, ...sidecar.fetches, ...sidecar.citations].every((entry) => entry && typeof entry === 'object') &&
        sidecar.claims.every((claim) => Array.isArray(claim.citationIds));
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error);
    }
  }
  ledger.recordCheck({
    name: 'evidence ledger readable',
    method: 'command',
    command: ledgerPath,
    exitCode: null,
    passed: ledgerReadable,
    output: ledgerReadable
      ? 'evidence-ledger.json parsed'
      : `evidence-ledger.json missing or unparseable: ${readError || 'file not found'}`,
  });

  // Cannot verify: missing/unreadable artifact is inconclusive, never a pass.
  if (!reportExists || !ledgerReadable || !sidecar) {
    return settle(
      ledger,
      'inconclusive',
      'The research report or evidence ledger is missing or unreadable, so the ' +
        'evidence chain cannot be verified. This is not a pass — the research ' +
        'output must be re-run or the artifact located before it can be trusted.',
    );
  }

  // Check 3: the ledger declares at least one material claim.
  const claims = sidecar.claims ?? [];
  const nonEmpty = claims.length > 0;
  ledger.recordCheck({
    name: 'evidence ledger has material claims',
    method: 'source',
    command: 'ledger.claims',
    exitCode: null,
    passed: nonEmpty,
    output: `${claims.length} declared claim(s)`,
  });

  // Check 4: no duplicate citation/claim ids (the dogfood found duplicate ids).
  const citationIds = (sidecar.citations ?? []).map((c) => c.id);
  const claimIds = claims.map((c) => c.id);
  const noDuplicateCitationIds = new Set(citationIds).size === citationIds.length;
  const noDuplicateClaimIds = new Set(claimIds).size === claimIds.length;
  const noDupes = noDuplicateCitationIds && noDuplicateClaimIds;
  ledger.recordCheck({
    name: 'no duplicate citation/claim ids',
    method: 'source',
    command: 'ledger ids',
    exitCode: null,
    passed: noDupes,
    output: noDupes
      ? 'all citation and claim ids are unique'
      : `duplicate ids found (citations unique: ${noDuplicateCitationIds}, claims unique: ${noDuplicateClaimIds})`,
  });

  // Check 5: the ledger is internally consistent (independent recomputation).
  const consistency = checkLedgerConsistency(sidecar);
  ledger.recordCheck({
    name: 'evidence ledger internally consistent',
    method: 'source',
    command: 'ledger gate',
    exitCode: null,
    passed: consistency.ok,
    output: consistency.ok
      ? 'every material claim is satisfied and every citation is bound to a recorded fetch with a matching digest'
      : consistency.issues.join('; '),
  });

  // Reconstruct the expected bytes from the trusted run, never from a
  // model-provided path, self-reported digest or mutable sidecar alone.
  const expected = run && researchArtifacts(run.taskId, run.state);
  const matches = !!expected && report === expected.report && isDeepStrictEqual(sidecar, expected.sidecar);
  ledger.recordCheck({
    name: 'report and evidence belong to this research run',
    method: 'source',
    command: 'compare research artifacts to the run store',
    exitCode: null,
    passed: matches,
    output: matches ? 'Both artifacts match the trusted run.' : 'Missing run or stale, foreign or edited artifacts.',
  });
  const valid = run && EvidenceLedger.fromDoc(run.state.ledger).gate().pass;
  ledger.recordCheck({
    name: 'cited passages present in retrieved text',
    method: 'source',
    command: 'verify passages against run fetches',
    exitCode: null,
    passed: !!valid,
    output: valid ? 'The stored retrievals support the quoted passages.' : 'Cannot verify quoted passages for this run.',
  });

  // Verdict: pass only when every check passed; otherwise fail (a complete outcome).
  const allChecks = ledger.allChecks;
  const failed = allChecks.filter((c) => !c.passed);
  const verdict: Verdict = failed.length === 0 ? 'pass' : 'fail';
  const rationale =
    verdict === 'pass'
      ? `All ${allChecks.length} verification checks passed: the research report is present and the ` +
        'evidence ledger is non-empty, free of duplicate ids, and internally consistent ' +
        '(every material claim bound to a verified citation or explicitly flagged unsupported).'
      : `Verification failed: ${failed.map((c) => `${c.name} (${c.outputTail})`).join('; ')}. ` +
        'The research evidence chain is not sound — do not present this research as verified.';
  const result = settle(ledger, verdict, rationale);
  if (sidecar.claims.some((claim) => claim.unsupported)) {
    result.warnings.push('Unsupported claims are limitations. Do not present them as verified findings.');
  }
  return result;
}

interface ConsistencyResult {
  ok: boolean;
  issues: string[];
}

/**
 * Recompute the evidence-chain consistency from the sidecar, independently of
 * the researcher's own gate. Mirrors the research ledger's gate semantics:
 * every material claim satisfied by a verified citation or explicitly flagged
 * unsupported; every citation bound to a recorded fetch; digests matching.
 */
function checkLedgerConsistency(sidecar: LedgerSidecar): ConsistencyResult {
  const issues: string[] = [];
  const fetchesBy = new Map((sidecar.fetches ?? []).map((f) => [f.url, f]));
  const citationsById = new Map((sidecar.citations ?? []).map((c) => [c.id, c]));
  const claims = sidecar.claims ?? [];

  for (const claim of claims) {
    if (claim.unsupported) continue;
    const citationIds = claim.citationIds ?? [];
    if (citationIds.length === 0) {
      issues.push(`claim ${claim.id} has no citations and is not flagged unsupported`);
      continue;
    }
    for (const citationId of citationIds) {
      const citation = citationsById.get(citationId);
      if (!citation || citation.status !== 'verified') {
        issues.push(`claim ${claim.id} cites ${citationId}, which is missing from the ledger`);
        continue;
      }
      const fetch = fetchesBy.get(citation.url);
      if (!fetch) {
        issues.push(`citation ${citationId} points at ${citation.url} with no recorded fetch`);
        continue;
      }
      if (!fetch.contentDigest || fetch.contentDigest !== citation.digestAtCite) {
        issues.push(`citation ${citationId} digest mismatch (content refetched after citing)`);
      }
    }
  }
  return { ok: issues.length === 0 && claims.length > 0, issues };
}

function settle(
  ledger: VerificationLedger,
  verdict: Verdict,
  rationale: string,
): ResearchVerificationResult {
  ledger.recordVerdict({
    verdict,
    rationale,
    groundingCheckIds: ledger.allChecks.map((c) => c.id),
  });
  const gate = ledger.gate();
  return {
    verdict,
    rationale,
    checks: ledger.allChecks,
    serializedLedger: ledger.serialize(),
    warnings: gate.warnings,
  };
}
