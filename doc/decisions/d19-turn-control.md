# D19 Concurrency and stop

## Status

Resolved

## Decision

On 2026-12-23 UTC Daniel T Sasser II delegated the concurrency choice. Each SIM-ONE session accepts one active intent. Other sessions can proceed independently. An exact retry returns its original receipt before checking busy status. Changed content under the same ID conflicts. Other senders retain their draft and can send when idle. No waiting queue or automatic join. A previously joined Flue settlement resolves through its canonical answer.

A separately authorized device can confirm interruption of the displayed turn. Bind Stop to session, generation and active receipt. Keep admission closed while abort is being recorded. Reject stale requests and never abort a replacement turn. Existing completed effects stand. An uncertain admission needs reconciliation before any retry. A grant expiring or a client leaving detaches the display.

## Evidence and rollback

See [session contract](../pi-kit/session.md), [verification cases](../pi-kit/acceptance.md) V3–V6 and V11. Flue abort affects the entire conversation, which makes a queue or joined requests unsafe for this initial control. Revoke interactive privileges and drain accepted work before disabling shared admission. Preserve existing histories and receipts.
