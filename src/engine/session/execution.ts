import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { instrument, type FlueExecutionInterceptor } from '@flue/runtime';
import type { AgentModelCard } from '../../core/models/types.js';

interface Attempt {
  model?: AgentModelCard;
  root?: string;
  lastContextTokens?: number;
  reported: number;
  missing: number;
}

const attempts = new AsyncLocalStorage<Attempt>();
const workers = new AsyncLocalStorage<string>();

export function workerConversationIdentity(instanceId: string | undefined, conversationId: string): string {
  return createHash('sha256').update(JSON.stringify([instanceId, conversationId])).digest('hex');
}

// A Flue submission wraps the root prompt and any child prompts. The
// selection lasts only for this attempt. A resumed attempt may use another
// provider without changing the durable conversation or the task identity.
export const scopeExecution: FlueExecutionInterceptor = (operation, ctx, next) => {
  if (operation.type === 'agent') {
    const current = attempts.getStore();
    if (current && ctx.conversationId) {
      current.root ??= ctx.conversationId;
      return next();
    }
    return attempts.run({ root: ctx.conversationId, reported: 0, missing: 0 }, next);
  }
  if (operation.type === 'tool' && ctx.conversationId) {
    // Flue restores the same child conversation for a reattached task.
    // A separate child with identical instructions has a different ID.
    const id = workerConversationIdentity(ctx.instanceId, ctx.conversationId);
    return workers.run(id, next);
  }
  return next();
};

export function workerInvocation(): string {
  const value = workers.getStore();
  if (!value) throw new Error('Missing Flue worker conversation identity.');
  return value;
}

export function attemptModel(select: () => AgentModelCard): AgentModelCard {
  const current = attempts.getStore();
  if (!current) return select();
  return current.model ??= select();
}

export function usageCoverage() {
  const current = attempts.getStore();
  if (!current || !(current.reported + current.missing)) return {};
  return {
    reportedTurns: current.reported,
    unreportedTurns: current.missing,
    lastContextTokens: current.lastContextTokens ?? null,
  };
}

instrument({
  key: Symbol.for('sim-one.session'),
  interceptor: scopeExecution,
  observe(event) {
    const current = attempts.getStore();
    if (!current || event.type !== 'turn' || event.purpose !== 'agent' || event.isError) return;
    const tokens = event.response.usage?.totalTokens ?? 0;
    if (tokens > 0) current.reported++;
    else current.missing++;
    if (event.conversationId === current.root) current.lastContextTokens = tokens || undefined;
  },
  dispose() {},
});
