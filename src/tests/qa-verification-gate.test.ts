import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EvidenceLedger } from '../engine/workers/researcher/research/evidence-ledger.js';
import { initialState } from '../engine/workers/researcher/research/research-state.js';
import { writeResearchArtifacts } from '../engine/workers/researcher/research/research-report.js';
import { join } from 'node:path';
import {
  VerificationLedger,
  EMPTY_VERIFICATION_LEDGER,
} from '../engine/qa/verification-ledger.js';
import {
  verifyResearchResult,
  RESEARCH_REPORT_FILENAME,
  RESEARCH_LEDGER_FILENAME,
} from '../engine/qa/research-verification.js';

// ---------------------------------------------------------------------------
// Verification ledger: the QA gate's honesty mechanics.
// ---------------------------------------------------------------------------

test('verification ledger records a check and a grounded verdict', () => {
  const ledger = VerificationLedger.fromDoc(EMPTY_VERIFICATION_LEDGER);
  const check = ledger.recordCheck({
    name: 'test suite',
    method: 'command',
    command: 'npm test',
    exitCode: 0,
    passed: true,
    output: 'all tests passed',
  });
  const verdict = ledger.recordVerdict({
    verdict: 'pass',
    rationale: 'the test suite passed',
    groundingCheckIds: [check.id],
  });
  assert.equal(verdict.verdict, 'pass');
  const gate = ledger.gate();
  assert.equal(gate.pass, true);
  assert.equal(gate.verdict, 'pass');
});

test('verification ledger refuses an ungrounded verdict', () => {
  const ledger = VerificationLedger.fromDoc(EMPTY_VERIFICATION_LEDGER);
  assert.throws(
    () =>
      ledger.recordVerdict({
        verdict: 'pass',
        rationale: 'trust me',
        groundingCheckIds: [],
      }),
    /must be grounded in at least one check/,
  );
});

test('verification ledger refuses a verdict citing a non-existent check', () => {
  const ledger = VerificationLedger.fromDoc(EMPTY_VERIFICATION_LEDGER);
  ledger.recordCheck({
    name: 'check',
    method: 'command',
    command: 'cmd',
    exitCode: 0,
    passed: true,
    output: 'ok',
  });
  assert.throws(
    () =>
      ledger.recordVerdict({
        verdict: 'pass',
        rationale: 'grounded in a fake check',
        groundingCheckIds: ['ck999'],
      }),
    /does not exist in the ledger/,
  );
});

test('verification ledger gate is not passed without a verdict', () => {
  const ledger = VerificationLedger.fromDoc(EMPTY_VERIFICATION_LEDGER);
  const gate = ledger.gate();
  assert.equal(gate.pass, false);
  assert.ok(gate.issues.some((issue) => issue.issue.includes('no verdict')));
});

test('verification ledger serialize omits raw output (digests + tails only)', () => {
  const ledger = VerificationLedger.fromDoc(EMPTY_VERIFICATION_LEDGER);
  ledger.recordCheck({
    name: 'check',
    method: 'command',
    command: 'cmd',
    exitCode: 0,
    passed: true,
    output: 'x'.repeat(100),
  });
  const serialized = ledger.serialize() as {
    checks: Array<{ output?: string; outputDigest?: string; outputTail?: string }>;
  };
  assert.equal(serialized.checks.length, 1);
  assert.equal(serialized.checks[0].output, undefined);
  assert.ok(serialized.checks[0].outputDigest);
});

// ---------------------------------------------------------------------------
// Research verification: the QA gate's first consumer.
// ---------------------------------------------------------------------------

function writeResearchWorkspace(opts: {
  report?: string | null;
  sidecar?: object | null;
}): string {
  const workspace = mkdtempSync(join(tmpdir(), 'qa-research-'));
  if (opts.report !== null && opts.report !== undefined) {
    writeFileSync(join(workspace, RESEARCH_REPORT_FILENAME), opts.report, 'utf8');
  }
  if (opts.sidecar !== null && opts.sidecar !== undefined) {
    writeFileSync(
      join(workspace, RESEARCH_LEDGER_FILENAME),
      JSON.stringify(opts.sidecar, null, 2),
      'utf8',
    );
  }
  return workspace;
}

function consistentSidecar(): object {
  return {
    fetches: [
      {
        url: 'https://example.com/page',
        retrievedAt: '2026-12-11T00:00:00.000Z',
        contentDigest: 'digest-abc',
        contentLength: 42,
      },
    ],
    citations: [
      {
        id: 'c1',
        url: 'https://example.com/page',
        claim: 'fox behavior',
        passage: 'the quick brown fox',
        status: 'verified',
        digestAtCite: 'digest-abc',
      },
    ],
    claims: [
      { id: 'q1', text: 'foxes jump', citationIds: ['c1'], unsupported: false },
    ],
    counts: { citations: 1, claims: 1, unsupported: 0 },
  };
}

function realResearchRun() {
  const workspace = writeResearchWorkspace({});
  const state = initialState();
  const evidence = new EvidenceLedger();
  evidence.recordFetch('https://example.com/page', 'The quick brown fox jumps.');
  const citation = evidence.cite('https://example.com/page', 'Foxes jump.', 'fox jumps');
  evidence.declareClaim('Foxes jump.', { citationIds: [citation.id] });
  state.ledger = evidence.toDoc();
  state.graph.goal = 'Do foxes jump?';
  const run = { taskId: 'research-1234567890abcdef', state };
  const paths = writeResearchArtifacts(workspace, run.taskId, state);
  return { workspace, run, ...paths };
}

test('research verification passes matching artifacts without modifying either file', () => {
  const { workspace, run, reportPath, ledgerPath } = realResearchRun();
  const before = [readFileSync(reportPath), readFileSync(ledgerPath)];
  const result = verifyResearchResult(workspace, run);
  assert.equal(result.verdict, 'pass');
  assert.equal(result.checks.every((c) => c.passed), true);
  assert.deepEqual([readFileSync(reportPath), readFileSync(ledgerPath)], before);
  assert.equal(verifyResearchResult(workspace, { ...run, taskId: 'research-0123456789abcdef' }).verdict, 'fail');
});

test('research verification rejects empty, unrelated and padded reports, stale ledgers and changed retrievals', () => {
  const { workspace, run, reportPath, ledgerPath } = realResearchRun();
  const original = readFileSync(reportPath, 'utf8');
  for (const report of ['', '# Report', original + 'A new unsupported claim.']) {
    writeFileSync(reportPath, report);
    assert.equal(verifyResearchResult(workspace, run).verdict, 'fail');
  }
  writeFileSync(reportPath, original);
  run.state.ledger.fetches[0].content = 'replacement';
  assert.equal(verifyResearchResult(workspace, run).verdict, 'fail');
  run.state.ledger.fetches[0].content = 'The quick brown fox jumps.';
  writeFileSync(ledgerPath, JSON.stringify(consistentSidecar()));
  assert.equal(verifyResearchResult(workspace, run).verdict, 'fail');
});

test('research verification is inconclusive when the report is missing', () => {
  const workspace = writeResearchWorkspace({ report: null, sidecar: consistentSidecar() });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'inconclusive');
});

test('research verification is inconclusive when the ledger is missing', () => {
  const workspace = writeResearchWorkspace({ report: '# Report\n', sidecar: null });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'inconclusive');
});

test('research verification fails when a material claim has no citation', () => {
  const sidecar = consistentSidecar() as {
    claims: Array<{ id: string; text: string; citationIds: string[]; unsupported: boolean }>;
  };
  sidecar.claims.push({ id: 'q2', text: 'orphan claim', citationIds: [], unsupported: false });
  const workspace = writeResearchWorkspace({ report: '# Report\n', sidecar });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'fail');
  assert.equal(
    result.checks.some((c) => c.name === 'evidence ledger internally consistent' && !c.passed),
    true,
  );
});

test('research verification fails when a citation digest does not match its fetch', () => {
  const sidecar = consistentSidecar() as {
    citations: Array<{ id: string; digestAtCite: string }>;
  };
  sidecar.citations[0].digestAtCite = 'different-digest';
  const workspace = writeResearchWorkspace({ report: '# Report\n', sidecar });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'fail');
});

test('research verification fails when there are duplicate citation ids', () => {
  const sidecar = consistentSidecar() as {
    citations: Array<object>;
  };
  sidecar.citations.push({ ...(sidecar.citations[0] as object), id: 'c1' });
  const workspace = writeResearchWorkspace({ report: '# Report\n', sidecar });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'fail');
  assert.equal(
    result.checks.some((c) => c.name === 'no duplicate citation/claim ids' && !c.passed),
    true,
  );
});

test('research verification fails when the ledger has no material claims', () => {
  const sidecar = {
    fetches: [],
    citations: [],
    claims: [],
    counts: { citations: 0, claims: 0, unsupported: 0 },
  };
  const workspace = writeResearchWorkspace({ report: '# Report\n', sidecar });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'fail');
});

test('a fail verdict is grounded and the gate accepts it as a complete outcome', () => {
  const sidecar = consistentSidecar() as { claims: Array<object> };
  sidecar.claims.push({ id: 'q2', text: 'orphan', citationIds: [], unsupported: false });
  const workspace = writeResearchWorkspace({ report: '# Report\n', sidecar });
  const result = verifyResearchResult(workspace);
  assert.equal(result.verdict, 'fail');
  // The verdict is recorded and grounded (the gate's own check passes).
  const ledger = VerificationLedger.fromDoc(
    result.serializedLedger as unknown as Parameters<typeof VerificationLedger.fromDoc>[0],
  );
  const gate = ledger.gate();
  assert.equal(gate.pass, true);
  assert.equal(gate.verdict, 'fail');
});
