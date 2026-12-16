# Flue replay check for the Pi Kit evaluation

**Question.** If a connection repeats a text fragment, can the adapter recover the
correct message without discarding a legitimate repetition?

This example drives the observer in [Flue SDK 2.0.1](https://github.com/withastro/flue/blob/v2.0.1/packages/sdk/src/public/observe.ts)
with synthetic data. The text "ha" arrives three times. Two deliveries have
the same stream position and one has a new position. The expected answer is
"haha" in a single message with one completed submission.

Use a clean, trusted checkout of Flue at tag `v2.0.1` in a separate directory.
Verify the commit below before running the example. Use Node 24 from the
Flue checkout root. No package installation, credentials or model calls are
needed. The test imports an internal helper to supply a fake transport. A
production adapter should consume the supported SDK or SIM-ONE gateway.

```bash
test "$(git rev-parse HEAD)" = a67f00955ac48c14d4b97ffb71962d24e39af84d &&
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createAgentConversationObservation } from './packages/sdk/src/public/observe.ts';

const conversationId = 'demo';
const submissionId = 'turn-1';
const message = { conversationId, messageId: 'answer-1' };
const at = index => ({ batch: 1, index });
const observer = createAgentConversationObservation({
  async history() {
    return { v: 1, conversationId, messages: [], settlements: [], offset: 'initial' };
  },
  updates({ offset }) {
    return {
      offset,
      cancel() {},
      async *[Symbol.asyncIterator]() {
        yield { ...message, type: 'message-started', position: at(0), submissionId };
        for (const index of [1, 1, 2]) {
          yield { ...message, type: 'message-delta', position: at(index), kind: 'text', delta: 'ha' };
        }
        yield { ...message, type: 'message-completed', position: at(3) };
        yield { conversationId, type: 'submission-settled', position: at(4), submissionId, outcome: 'completed' };
      }
    };
  }
});

let timeout;
try {
  const state = await new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('No settlement received')), 3000);
    observer.subscribe(() => {
      const { error, conversation } = observer.getSnapshot();
      if (error) reject(error);
      if (conversation?.settlements.length) resolve(conversation);
    });
  });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].id, message.messageId);
  assert.deepEqual(state.messages[0].parts, [{ type: 'text', text: 'haha', state: 'done' }]);
  assert.deepEqual(state.settlements, [{ submissionId, outcome: 'completed' }]);
  console.log('PASS — one answer, two distinct text positions, one settlement');
} finally {
  clearTimeout(timeout);
  observer.close();
}
JS
```

**What this establishes.** The observer can discard a duplicate within one
stream while retaining repeated text at different positions. The Pi Kit
adapter must preserve that result when converting to AG-UI events. A
redelivered event and a resubmitted HTTP request are separate problems.
Test the latter at SIM-ONE ingress using a stable request ID.

**Still to verify.** This example exercises only Flue. A host restart, a
changed stream incarnation, Pi Kit replay and a physical phone each need
their own tests in the [integration plan](agent-plan.md).
