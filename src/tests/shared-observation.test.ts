import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlueConversationSnapshot } from '../engine/session/flue-conversation.js';
import { publicWindow, waitForObservation } from '../engine/session/shared-observation.js';
import { projectSessionTranscript } from '../engine/session/session-transcript.js';

const session = { id: 'product', projectId: 'alpha' };
function fixture(text = 'haha'): FlueConversationSnapshot {
  return {
    v: 1, conversationId: 'private-instance', incarnation: 'private-stream', offset: '88',
    settlements: [{ submissionId: 'first', outcome: 'completed' }],
    messages: [{
      role: 'assistant', display: 'visible', purpose: 'assistant', submissionId: 'first', id: 'answer',
      parts: [
        { type: 'reasoning', text: 'private reasoning', state: 'done' },
        { type: 'dynamic-tool', toolName: 'worker', toolCallId: 'nested', input: {}, state: 'output-available',
          output: 'private worker output' },
        { type: 'text', text, state: 'done' },
      ],
    }],
  };
}
function project(snapshot: FlueConversationSnapshot, generation = 1) {
  const prompts = snapshot.settlements.filter(s => s.submissionId !== 'internal').map(({ submissionId }) => ({
    sessionId: session.id, delivery: { submissionId, instanceId: snapshot.conversationId },
    event: { id: 'user-' + submissionId, kind: 'chat.message' as const, connector: 'web-api' as const,
      receivedAt: '2026-12-23T00:00:00Z', text: 'public', actor: { id: 'a' }, conversation: { id: 'c' } },
  }));
  const page = projectSessionTranscript({ session, prompts, snapshots: [snapshot] });
  return publicWindow(session, page, [snapshot], generation);
}

test('shared replies expose only the catalog label recorded for the settled answer', () => {
  const snapshot = fixture();
  const message = snapshot.messages[0]!;
  assert.equal(project(snapshot).exchanges[0]?.assistant?.model, undefined);
  message.metadata = { simOne: { modelSpecifier: 'runpod/kimi-k2.6', endpoint: 'private-address' } };
  const view = project(snapshot);
  assert.deepEqual(view.exchanges[0]?.assistant, { id: 'answer', text: 'haha', model: 'Kimi K2.6 on RunPod' });
  assert.doesNotMatch(JSON.stringify(view), /private-address|runpod\/kimi-k2\.6/);
  message.metadata = { simOne: { modelSpecifier: 'private-address' } };
  assert.equal(project(snapshot).exchanges[0]?.assistant?.model, undefined);
  message.metadata = { simOne: { modelSpecifier: 'runpod/kimi-k2.6' } };
  snapshot.settlements = [];
  assert.equal(project(snapshot).exchanges[0]?.assistant, undefined);
});

test('a trusted coding disposition supersedes unsupported output, including on replay', () => {
  const snapshot = fixture('I found 15 files in /tmp');
  const summary = 'Directory listing failed because the workspace was unavailable.';
  snapshot.messages[0]!.parts.push({ type: 'data-coding-disposition',
    data: { status: 'failed', summary, taskId: 'private-task', raw: 'private error' } });
  const read = project(snapshot);
  assert.equal(read.exchanges[0]?.assistant?.text, summary);
  assert.deepEqual(project(snapshot), read);
  assert.doesNotMatch(JSON.stringify(read), /private|15 files/);
  assert.equal(projectSessionTranscript({ session, prompts: [], snapshots: [snapshot] })
    .exchanges[0]?.assistant?.text, summary);
});

test('restored outcomes survive later narration and joined prompts without affecting another turn', () => {
  const snapshot = fixture('made up');
  const summary = 'No files verified.';
  const original = snapshot.messages[0]!;
  snapshot.messages.unshift({ ...original, id: 'earlier', parts: [],
    metadata: { simOne: { codingDisposition: { status: 'blocked', summary, taskId: 'private' } } } });
  snapshot.messages.push({ ...original, id: 'unrelated', submissionId: 'next',
    parts: [{ type: 'text', state: 'done', text: 'separate' }] });
  snapshot.settlements.unshift({ submissionId: 'joined', answeredBySubmissionId: 'first', outcome: 'completed' });
  snapshot.settlements.push({ submissionId: 'next', outcome: 'completed' });
  const answers = project(snapshot).exchanges.flatMap(row => row.assistant?.text ?? []);
  assert.deepEqual(answers, [summary, 'separate']);
  const page = projectSessionTranscript({ session, prompts: [], snapshots: [snapshot] });
  assert.deepEqual(page.exchanges.map(row => row.assistant?.text), [summary, 'separate']);
});

test('replayed windows are stable and new generations, incarnations and offsets invalidate the checkpoint', () => {
  const snapshot = fixture();
  const value = project(snapshot);
  assert.deepEqual(project(fixture()), value);
  assert.notEqual(project(snapshot, 2).cursor, value.cursor);
  assert.notEqual(project({ ...snapshot, incarnation: 'changed' }).cursor, value.cursor);
  assert.notEqual(project({ ...snapshot, offset: '89' }).cursor, value.cursor);
  assert.equal(value.exchanges[0]?.assistant?.text, 'haha');
  assert.doesNotMatch(JSON.stringify(value), /private|worker|nested/);
});

test('a joined settlement shares one visible answer while preserving both prompts', () => {
  const snapshot = fixture();
  snapshot.settlements.push({ submissionId: 'joined', answeredBySubmissionId: 'first', outcome: 'completed' });
  const rows = project(snapshot).exchanges;
  assert.equal(rows.filter(row => row.prompt).length, 2);
  assert.equal(rows.filter(row => row.assistant).length, 1);
});

test('compaction signal hides a settled summary even before the rotation record exists', () => {
  const snapshot = fixture();
  snapshot.settlements.push({ submissionId: 'internal', outcome: 'completed' });
  snapshot.messages.push(
    { id: 'signal', submissionId: 'internal', role: 'system', display: 'hidden', purpose: 'dispatch',
      signal: { tagName: 'session_compaction' }, parts: [] },
    { ...snapshot.messages[0]!, submissionId: 'internal', id: 'summary',
      parts: [{ type: 'text', text: 'private summary', state: 'done' }] },
  );
  const value = project(snapshot);
  assert.equal(value.exchanges.length, 1);
  assert.doesNotMatch(JSON.stringify(value), /summary|private/);
});

test('intermediate output stays pending and empty or failed settlements have no false final', () => {
  const pending = fixture('unfinished');
  pending.settlements = [];
  const partial = project(pending);
  assert.equal(partial.exchanges[0]?.status, 'running');
  assert.doesNotMatch(JSON.stringify(partial), /unfinished/);
  const empty = project(fixture('  '));
  assert.equal(empty.exchanges[0]?.status, 'failed');
  assert.equal(empty.exchanges[0]?.reason, 'No answer was returned.');
  const failed = fixture('draft');
  failed.settlements[0] = { submissionId: 'first', outcome: 'failed', error: 'sensitive' };
  assert.equal(project(failed).exchanges[0]?.status, 'failed');
  assert.doesNotMatch(JSON.stringify(project(failed)), /draft|sensitive/);
});

test('display a replaceable root preview, bounded public steps and only explicit public summaries', () => {
  const snapshot = fixture();
  const message = snapshot.messages[0]!;
  message.parts = [
    { type: 'reasoning', state: 'streaming', text: 'private reasoning' },
    { type: 'data-reasoning-summary', data: { text: 'private summary' } },
    { type: 'data-reasoning-summary', data: { visibility: 'public', text: 'Reviewing the sources.' } },
    { type: 'dynamic-tool', toolName: 'private tool', input: 'private args', toolCallId: 'private id',
      state: 'output-error', errorText: 'private output' },
    { type: 'data-research-progress', data: { steps: [{ stage: 'sources', text: 'private work' }] } },
    { type: 'text', text: 'First words', state: 'streaming' },
  ];
  snapshot.messages.push({ ...message, id: 'side', display: 'hidden',
    parts: [{ type: 'text', state: 'streaming', text: 'private draft' }] });
  const prompts = [{ sessionId: session.id, delivery: { submissionId: 'first', instanceId: snapshot.conversationId },
    event: { id: 'p', kind: 'chat.message' as const, connector: 'web-api' as const,
      receivedAt: '2026-12-23T00:00:00Z', text: 'public', actor: { id: 'a' }, conversation: { id: 'c' } } }];
  snapshot.settlements = [];
  const read = () => publicWindow(session, projectSessionTranscript({ session, prompts, snapshots: [snapshot] }), [snapshot], 1);
  const row = read().exchanges[0]!;
  assert.equal(row.preview, 'First words');
  assert.equal(row.assistant, undefined);
  assert.equal(row.summary, 'Reviewing the sources.');
  assert.deepEqual(row.progress, ['Tool · Failed', 'Research · Check sources']);
  assert.doesNotMatch(JSON.stringify(row), /private/);
  message.parts.push({ type: 'dynamic-tool', toolName: 'task', toolCallId: '2', state: 'input-available', input: {} });
  assert.equal(read().exchanges[0]?.preview, undefined);
  message.parts.push({ type: 'data-coding-progress', data: { steps: Array(60).fill({ stage: 'plan' }) } });
  assert.equal(read().exchanges[0]?.progress?.length, 48);
  snapshot.settlements.push({ submissionId: 'first', outcome: 'aborted' });
  assert.equal(read().exchanges[0]?.reason, 'Turn stopped.');
});

test('verification can supersede a previous reply without concatenating answers', () => {
  const snapshot = fixture('old answer');
  snapshot.messages[0]!.parts.push(
    { type: 'data-worker-verification', data: { worker: 'Coding', verdict: 'pass' } },
    { type: 'text', text: 'final answer', state: 'done' },
  );
  const row = project(snapshot).exchanges[0]!;
  assert.equal(row.assistant?.text, 'final answer');
  assert.equal(row.preview, undefined);
  assert.doesNotMatch(JSON.stringify(row), /old answer/);
});

test('aborting an observation only detaches its SDK reader', async () => {
  const controller = new AbortController();
  const requests: string[] = [];
  await waitForObservation({
    snapshot: fixture(), headers: new Headers({ 'x-api-secret': 'host' }), env: {},
    current: () => true, signal: controller.signal,
    request: (path, init) => {
      requests.push(path);
      assert.equal(new Headers(init.headers).get('x-api-secret'), 'host');
      assert.equal(new Headers(init.headers).has('authorization'), false);
      controller.abort();
      return Response.json(fixture());
    },
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /private-instance.*history/);
});
