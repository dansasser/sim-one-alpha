import assert from 'node:assert/strict';
import test from 'node:test';
import { minimaxM3Card } from '../core/models/catalog.js';
import { calculateContextBudget } from '../engine/session/context-budget.js';
import { renderContinuationContext } from '../engine/session/continuation-context.js';
import {
  InMemorySessionBudgetStore,
  createSessionBudgetReport,
  deriveSessionBudgetStateFromSnapshots,
  recordManualCompaction,
  recordPromptUsage,
} from '../engine/session/session-budget.js';
import type { FlueConversationSnapshot } from '../engine/session/flue-conversation.js';

test('session budget requests compaction before an oversized next prompt', () => {
  const store = new InMemorySessionBudgetStore();
  const budget = calculateContextBudget(minimaxM3Card);
  store.setForTest({
    sessionId: 'support',
    modelSpecifier: minimaxM3Card.specifier,
    estimatedHistoryTokens: budget.compactionTokens - 10,
    turns: 3,
    compactions: 0,
  });
  const report = createSessionBudgetReport({
    sessionId: 'support',
    modelCard: minimaxM3Card,
    promptText: 'x'.repeat(100),
    store,
  });
  assert.equal(report.status, 'compact');
  assert.equal(report.shouldCompactBeforePrompt, true);
});

test('session budget derives history, usage, turns, and compactions from Flue 2 snapshots', () => {
  const snapshot = conversationSnapshot();
  const state = deriveSessionBudgetStateFromSnapshots({
    sessionId: 'support',
    modelSpecifier: minimaxM3Card.specifier,
    snapshots: [snapshot],
    compactions: 2,
  });
  assert.equal(state.estimatedHistoryTokens, 1_200);
  assert.equal(state.turns, 1);
  assert.equal(state.compactions, 2);
});

test('session budget counts continuation context as active history', () => {
  const summary = 'Preserve the selected branch and pending verification.';
  const continuationContext = renderContinuationContext({
    productSessionId: 'continued-session',
    generation: 1,
    continuationSummary: summary,
  });
  const report = createSessionBudgetReport({
    sessionId: 'continued-session',
    modelCard: minimaxM3Card,
    snapshots: [],
    additionalHistoryText: continuationContext,
    compactions: 1,
  });

  assert.ok(report.estimatedHistoryTokens > Math.ceil(summary.length / 4));
  assert.equal(report.estimatedPromptTokens, 0);
  assert.equal(report.estimatedUsedTokens, report.estimatedHistoryTokens);
});

test('session budget excludes compaction summaries from assistant turn count', () => {
  const value = conversationSnapshot();
  value.messages.push({
    id: 'compact-signal',
    role: 'system',
    purpose: 'dispatch',
    display: 'hidden',
    submissionId: 'compact-1',
    signal: { tagName: 'session_compaction' },
    parts: [{ type: 'text', text: 'compact', state: 'done' }],
  }, {
    id: 'compact-summary',
    role: 'assistant',
    purpose: 'assistant',
    display: 'visible',
    submissionId: 'compact-1',
    parts: [{ type: 'text', text: 'private summary', state: 'done' }],
  });

  const state = deriveSessionBudgetStateFromSnapshots({
    sessionId: 'support',
    modelSpecifier: minimaxM3Card.specifier,
    snapshots: [value],
    compactions: 1,
  });
  assert.equal(state.turns, 1);
});

test('provider usage and manual compaction update fallback budget state', () => {
  const store = new InMemorySessionBudgetStore();
  recordPromptUsage({
    sessionId: 'support',
    modelSpecifier: minimaxM3Card.specifier,
    promptEstimateTokens: 100,
    usage: {
      input: 1_000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1_200,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    store,
  });
  assert.equal(store.get('support', minimaxM3Card.specifier).estimatedHistoryTokens, 1_200);
  recordManualCompaction({
    sessionId: 'support',
    modelSpecifier: minimaxM3Card.specifier,
    budget: calculateContextBudget(minimaxM3Card),
    store,
  });
  assert.equal(store.get('support', minimaxM3Card.specifier).compactions, 1);
});

function conversationSnapshot(): FlueConversationSnapshot {
  return {
    v: 1,
    conversationId: 'support',
    offset: '4',
    settlements: [{ submissionId: 'submission-1', outcome: 'completed' }],
    messages: [
      {
        id: 'user-1',
        role: 'user',
        purpose: 'user',
        display: 'visible',
        submissionId: 'submission-1',
        parts: [{ type: 'text', text: 'hello', state: 'done' }],
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        purpose: 'assistant',
        display: 'visible',
        submissionId: 'submission-1',
        metadata: {
          simOne: {
            modelSpecifier: minimaxM3Card.specifier,
            lastContextTokens: 1_200,
            usage: { input: 10_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 10_200 },
          },
        },
        parts: [{ type: 'text', text: 'Hi there.', state: 'done' }],
      },
    ],
  };
}


test('a provider switch keeps history and drops the previous context measurement', () => {
  const snapshot = conversationSnapshot();
  const report = () => deriveSessionBudgetStateFromSnapshots({
    sessionId: 'support', modelSpecifier: 'other/model', snapshots: [snapshot], compactions: 0,
  });
  const estimate = report().estimatedHistoryTokens;
  assert.ok(estimate > 0 && estimate < 1200);
  assert.equal(report().turns, 1);
  snapshot.messages[1]!.metadata = { simOne: {
    modelSpecifier: 'other/model', lastContextTokens: null, usage: { totalTokens: 20_000 },
  } };
  assert.equal(report().estimatedHistoryTokens, estimate);
  assert.equal(snapshot.messages.length, 2);
});
