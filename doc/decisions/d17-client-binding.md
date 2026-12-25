# D17 Client integration

## Status

Resolved

## Decision

On 23 December 2026 UTC Daniel T Sasser II reversed the browser interface decision. Use Pi Kit 1.1.0's Electron main process, original Angular application, NestJS backend and AG-UI runner path. Maintain a version-pinned integration under `clients/pi-kit`. Keep SIM-ONE in charge of grants, sessions, knowledge, tools, execution and transcript recovery. A missing grant or offline gateway must never start a Pi or ACP session for a bound conversation.

## Evidence and rollback

The [A0 probe](../pi-kit/experiments/pi-probe/README.md) demonstrated read-only replay. It and the earlier browser trials are historical evidence only. G6 requires three independent live Astra tests from Pi Kit's own desktop composer. Record actual app identity, submission count, replies and cold reopen. Distribution and mobile remain separate. On rollback close the isolated desktop, revoke its grant, and retain SIM-ONE history. Reapply or remove the maintained patch only in the staged upstream copy.
