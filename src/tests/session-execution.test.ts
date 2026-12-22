import assert from 'node:assert/strict';
import test from 'node:test';
import { minimaxM3Card, goromboBrainCard } from '../core/models/catalog.js';
import { attemptModel, scopeExecution, workerInvocation } from '../engine/session/execution.js';
import { deriveGoalGraphTaskId } from '../engine/workers/coding-worker/goal-graph/goal-graph-state.js';
import { deriveResearchTaskId } from '../engine/workers/researcher/research/research-state.js';

const agent = { type: 'agent', operationId: 'op', operationKind: 'prompt' } as const;

async function tool(instanceId: string, conversationId: string, toolCallId: string) {
  return scopeExecution({ type: 'tool', toolCallId, toolName: 'update_plan' },
    { instanceId, conversationId }, async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      const id = workerInvocation();
      return [deriveGoalGraphTaskId('same task', '/work', id), deriveResearchTaskId(id, '/work')];
    });
}

test('reattachment keeps both worker records and isolates sibling tasks and users', async () => {
  const [first, sibling, other, resumed] = await Promise.all([
    tool('one', 'child', 'call-a'), tool('one', 'sibling', 'call-a'),
    tool('two', 'child', 'call-a'), tool('one', 'child', 'call-b'),
  ]);
  assert.deepEqual(first, resumed);
  for (const [index, value] of first.entries()) {
    assert.notEqual(value, sibling[index]);
    assert.notEqual(value, other[index]);
  }
  assert.throws(workerInvocation, /Missing Flue/);
});

test('concurrent submissions select once and a new attempt may switch providers', async () => {
  const run = (submissionId: string, initial: typeof minimaxM3Card) =>
    scopeExecution(agent, { instanceId: 'one', submissionId }, async () => {
      assert.equal(attemptModel(() => initial), initial);
      return scopeExecution(agent, { conversationId: 'child' }, async () => {
        await Promise.resolve();
        return attemptModel(() => assert.fail('mid-task provider change'));
      });
    });
  assert.deepEqual(await Promise.all([run('a', goromboBrainCard), run('b', minimaxM3Card)]),
    [goromboBrainCard, minimaxM3Card]);
  assert.equal(await run('a', minimaxM3Card), minimaxM3Card);
});
