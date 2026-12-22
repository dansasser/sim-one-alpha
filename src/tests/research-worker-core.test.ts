import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvidenceLedger, EMPTY_LEDGER } from '../engine/workers/researcher/research/evidence-ledger.js';
import {
  createResearchStatePort,
  deriveResearchTaskId,
  initialState,
  DEFAULT_RESEARCH_BUDGETS,
} from '../engine/workers/researcher/research/research-state.js';
import { InMemoryResearchRunStore } from '../engine/workers/researcher/research/research-run-store.js';
import { runResearchSeam } from '../engine/workers/researcher/research/research-seam.js';
import { writeResearchArtifacts } from '../engine/workers/researcher/research/research-report.js';

// ---------------------------------------------------------------------------
// Evidence ledger: the fetch-verified citation / claim / gate discipline.
// ---------------------------------------------------------------------------

test('ledger records a fetch and cites a passage present in retrieved content', () => {
  const ledger = EvidenceLedger.fromDoc(EMPTY_LEDGER);
  ledger.recordFetch('https://example.com/page', 'The quick brown fox jumps over the lazy dog.');
  const citation = ledger.cite(
    'https://example.com/page',
    'fox behavior',
    'The quick brown fox jumps over the lazy dog.',
  );
  assert.equal(citation.status, 'verified');
  assert.equal(citation.url, 'https://example.com/page');
  assert.ok(citation.id.startsWith('c'));
});

test('ledger refuses a citation whose passage is not in the retrieved content', () => {
  const ledger = EvidenceLedger.fromDoc(EMPTY_LEDGER);
  ledger.recordFetch('https://example.com/page', 'The quick brown fox jumps over the lazy dog.');
  assert.throws(
    () => ledger.cite('https://example.com/page', 'wrong', 'the fox slept forever'),
    /passage not found in retrieved content/,
  );
});

test('ledger refuses a citation for a url with no recorded fetch', () => {
  const ledger = EvidenceLedger.fromDoc(EMPTY_LEDGER);
  assert.throws(
    () => ledger.cite('https://example.com/never-fetched', 'claim', 'some passage'),
    /no successful fetch recorded/,
  );
});

test('ledger gate passes when every material claim is cited or flagged unsupported', () => {
  const ledger = EvidenceLedger.fromDoc(EMPTY_LEDGER);
  ledger.recordFetch('https://example.com/page', 'Cats are independent animals.');
  const citation = ledger.cite('https://example.com/page', 'Cats are independent animals.', 'Cats are independent animals.');
  ledger.declareClaim('Cats are independent animals.', { citationIds: [citation.id] });
  ledger.declareClaim('Some unverified thing.', { unsupported: true });
  const gate = ledger.gate();
  assert.equal(gate.pass, true);
  assert.equal(gate.claimCount, 2);
  assert.equal(gate.unsupportedCount, 1);
});

test('ledger gate fails when a material claim has no citations and is not flagged', () => {
  // declareClaim refuses zero-citation unflagged claims, so build the bad
  // state directly to prove the gate catches an orphan claim.
  const ledger = EvidenceLedger.fromDoc(EMPTY_LEDGER);
  ledger.recordFetch('https://example.com/page', 'Cats are independent animals.');
  const doc = ledger.toDoc();
  doc.claims.push({ id: 'q99', text: 'orphan claim', citationIds: [], unsupported: false });
  const gate = EvidenceLedger.fromDoc(doc).gate();
  assert.equal(gate.pass, false);
  assert.ok(gate.issues.some((issue) => issue.issue.includes('no citations')));
});

test('ledger gate fails when there are no claims at all', () => {
  const gate = EvidenceLedger.fromDoc(EMPTY_LEDGER).gate();
  assert.equal(gate.pass, false);
  assert.equal(gate.claimCount, 0);
});

test('ledger serialize omits raw page content (digests + passages only)', () => {
  const ledger = EvidenceLedger.fromDoc(EMPTY_LEDGER);
  ledger.recordFetch('https://example.com/page', 'secret page body content');
  const serialized = ledger.serialize() as {
    fetches: Array<{ contentDigest?: string; content?: string }>;
  };
  assert.equal(serialized.fetches.length, 1);
  assert.equal(serialized.fetches[0].content, undefined);
  assert.ok(serialized.fetches[0].contentDigest);
});

// ---------------------------------------------------------------------------
// Research state port: deterministic task identity + durable read/mutate.
// ---------------------------------------------------------------------------

test('deriveResearchTaskId is deterministic and scope-bound', () => {
  const a = deriveResearchTaskId('Compare X and Y', '/work/ws');
  const b = deriveResearchTaskId('compare   x and y', '/work/ws');
  const c = deriveResearchTaskId('Compare X and Y', '/other/ws');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith('research-'));
});

test('research state port reads initial state and persists mutations', async () => {
  const store = new InMemoryResearchRunStore();
  const port = createResearchStatePort({
    taskId: 'research-test',
    store,
    budgets: DEFAULT_RESEARCH_BUDGETS,
  });
  const initial = await port.read();
  assert.equal(initial.loop.phase, 'working');
  assert.equal(initial.graph.nodes.length, 0);
  assert.equal(initial.ledger.claims.length, 0);

  await port.mutate((state) => ({
    ...state,
    graph: { revision: 1, goal: 'g', nodes: [{ id: 'n1', title: 't', status: 'running', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }] },
  }));
  const after = await port.read();
  assert.equal(after.graph.revision, 1);
  assert.equal(after.graph.nodes[0].status, 'running');

  const record = await store.get('research-test');
  assert.ok(record);
  assert.equal(record?.status, 'researching');
});

test('research state port maps a done loop to a completed record', async () => {
  const store = new InMemoryResearchRunStore();
  const port = createResearchStatePort({ taskId: 'research-done', store });
  await port.mutate((state) => ({ ...state, loop: { ...state.loop, phase: 'done', evidence: 'done' } }));
  const record = await store.get('research-done');
  assert.equal(record?.status, 'completed');
});

test('initialState matches the shared goal-loop initial contracts', () => {
  const state = initialState();
  assert.equal(state.loop.phase, 'working');
  assert.equal(state.loop.iteration, 0);
  assert.deepEqual(state.graph.nodes, []);
  assert.deepEqual(state.ledger.claims, []);
});

// ---------------------------------------------------------------------------
// Research enforcement seam: bounded loop signals.
// ---------------------------------------------------------------------------

interface CapturedSignal {
  type: string;
  body: string;
}

function makeSink(captured: CapturedSignal[]) {
  return {
    append(message: { kind: 'signal'; type: string; body: string }) {
      captured.push({ type: message.type, body: message.body });
    },
  };
}

test('seam appends a ready-node signal when the goal is not evidenced complete', async () => {
  const store = new InMemoryResearchRunStore();
  const port = createResearchStatePort({ taskId: 'research-seam', store });
  await port.mutate((state) => ({
    ...state,
    graph: {
      revision: 1,
      goal: 'g',
      nodes: [{ id: 'n1', title: 't', status: 'pending', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
  }));
  const workspace = mkdtempSync(join(tmpdir(), 'research-seam-'));
  const captured: CapturedSignal[] = [];
  const result = await runResearchSeam(makeSink(captured), {
    port,
    budgets: DEFAULT_RESEARCH_BUDGETS,
    workspace,
  });
  assert.equal(result.settled, false);
  assert.equal(captured[0].type, 'goal-loop-ready');
  assert.match(captured[0].body, /n1/);
});

test('seam requires explicit completion even after a verified matching report', async () => {
  const store = new InMemoryResearchRunStore();
  const port = createResearchStatePort({ taskId: 'research-seam-done', store });
  const workspace = mkdtempSync(join(tmpdir(), 'research-seam-done-'));
  await port.mutate((state) => {
    const ledger = EvidenceLedger.fromDoc(state.ledger);
    ledger.recordFetch('https://example.com/page', 'Cats are independent animals.');
    const citation = ledger.cite('https://example.com/page', 'Cats are independent animals.', 'Cats are independent animals.');
    ledger.declareClaim('Cats are independent animals.', { citationIds: [citation.id] });
    return {
      ...state,
      graph: {
        revision: 1,
        goal: 'g',
        nodes: [{ id: 'n1', title: 't', status: 'verified', dependsOn: [], attempts: 1, evidence: 'ok', reopenReason: null }],
      },
      ledger: ledger.toDoc(),
    };
  });
  const captured: CapturedSignal[] = [];
  const result = await runResearchSeam(makeSink(captured), {
    port,
    budgets: DEFAULT_RESEARCH_BUDGETS,
    workspace,
  });
  assert.equal(result.settled, false);
  writeResearchArtifacts(workspace, port.taskId, await port.read());
  const ready = await runResearchSeam(makeSink(captured), {
    port, budgets: DEFAULT_RESEARCH_BUDGETS, workspace,
  });
  assert.equal(ready.appendedType, 'research-ready-to-complete');
  await port.mutate((state) => ({ ...state, loop: { ...state.loop, phase: 'done' } }));
  const complete = await runResearchSeam(makeSink(captured), {
    port, budgets: DEFAULT_RESEARCH_BUDGETS, workspace,
  });
  assert.equal(complete.settled, true);
  assert.equal(complete.appendedType, null);
});

test('seam escalates to stuck when the iteration budget is exhausted', async () => {
  const store = new InMemoryResearchRunStore();
  const port = createResearchStatePort({
    taskId: 'research-seam-cap',
    store,
    budgets: { maxIterations: 1, maxSearches: 6, nodeAttemptCap: 5 },
  });
  await port.mutate((state) => ({
    ...state,
    loop: { ...state.loop, iteration: 5 },
    graph: {
      revision: 1,
      goal: 'g',
      nodes: [{ id: 'n1', title: 't', status: 'pending', dependsOn: [], attempts: 0, evidence: null, reopenReason: null }],
    },
  }));
  const workspace = mkdtempSync(join(tmpdir(), 'research-seam-cap-'));
  const captured: CapturedSignal[] = [];
  const result = await runResearchSeam(makeSink(captured), {
    port,
    budgets: { maxIterations: 1, maxSearches: 6, nodeAttemptCap: 5 },
    workspace,
  });
  assert.equal(result.settled, true);
  assert.equal(captured[0].type, 'goal-loop-budget-exhausted');
  const record = await store.get('research-seam-cap');
  assert.equal(record?.status, 'blocked');
});
