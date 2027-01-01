# Desktop recovery and independent verification

The [session specification](session.md) and [acceptance matrix](acceptance.md) govern these checks. The development graph assigns them to `pi-identity`, `pi-knowledge`, `pi-send`, `pi-controls`, `pi-desktop`, `pi-phone`, `implement-coding-worker-github-flow` and `implement-orchestrator-worker-verification`.

## Incident to reproduce

An owner asked SIM-ONE to clone its own working branch and verify the result. Discovery repeatedly returned an empty workspace, clone calls returned the same pending approval and the desktop had no way to decide it. A subsequent request to check progress ended with the worker still marked as implementing. The chat turn's completion described message delivery. It did not establish that a repository existed.

Use fresh sessions and a disposable repository with distinct default, requested and pull request refs. Keep the development checkout, personal history and original approvals outside the fixture. An independent tester runs the reconciled commit, verifies files and events, and returns defects to the implementer. Reconcile fixes and repeat affected checks on the new commit.

## What to verify

| Case | Exercise | Required evidence |
| --- | --- | --- |
| Workspace | Launch with separate package and data directories. Request a listing, then make the workspace unavailable. | The configured directory is used. A failed listing produces a clear failure with no invented files or fallback directory. |
| Decision | Request the repository and branch. Observe the blocked worker, then approve once through the desktop. | One pending action identifies source, branch, destination and risk. No writes precede consent. One continuation and one checkout follow approval. |
| Verification | Inspect the checkout outside the agent. Repeat with a different PR ref and an existing destination. | Origin, branch, commit, ref match and working tree status agree with Git. Prior work survives. A mismatch is visible. |
| Replay | Race decisions, retry delivery, disconnect, restart and reconnect. Try an expired, revoked, stale or wrong-session grant. | At most one accepted decision and one effect. Denial and stale authority cause zero clones. An uncertain execution is reconciled before another attempt. |
| Repetition | Return unchanged discovery, missing files and repeated pending replies. Stop during a tool call. | Tool counts remain bounded. The worker preserves the reason for waiting or failure. A stopped task no longer claims to be implementing. |
| History | Fail before a dispatch receipt, reopen the chat, then send another message. | The failed turn is terminal. A new turn can finish independently. A successful chat response cannot certify an unverified worker claim. |
| Knowledge | Use a nondefault project. Create a child, restart before its first message, retain a verified source and add an untagged preference. | The child uses the original collection. The packaged bridge handles retention, recall and deletion. Other projects cannot read it. |
| Mobile pilot | Pair a test device, authorize one session, read its history, send a turn, then revoke and reconnect. | The selected session and its original knowledge are accessible. Other sessions, desktop approval, shell and local control are denied. |

Use the [Android pilot scope](../decisions/d20-remote-access.md) for emulator trials. Record separate results for pairing, transport, workbench and chat. Keep controlled provider, live provider and desktop UI results separate. Preserve the initial failure even when a subsequent build passes.
