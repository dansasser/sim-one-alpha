# SIM-ONE Alpha handoff

Work stopped on December 27, 2026. The application source is at `b92091394d4d659443e703753fd509994e22c27a`. The subsequent Pi Kit reconciliation preserved that tree. Only project records changed afterward. Nothing was published or deployed.

## Public distribution

Owners on supported computers should be able to install the package, select an interchangeable model card, and continue their sessions using their own settings and credentials. Setup and operation must be independent of the developer's computer, paths, network and private services. There is no participant or machine quota.

SIM-ONE retains session history, memory, approvals and worker identity across model changes. Neither Ollama Cloud nor private Gorombo Connect is a mandatory public provider. The [installed Codex card](../docs/architecture/installed-codex.md) uses a local client for hosted inference. A real response through a compatible, independently signed-in owner's client remains unverified.

## Where testing stopped

- On `b920913`, three fresh offline Linux installs on one host reached the startup check in 3.75, 2.52 and 3.66 seconds. The model selection stayed empty. No model response was part of that test.
- Three independent migration rounds recovered copies of both interrupted session databases and all 11 built-in protocols from a partial store. Six shutdown tests covered immediate and settled cancellation without duplicate work.
- The first two packaged HTTP rounds passed. Testing stopped during preparation for round three. The full battery on this revision is incomplete.
- On the earlier `cc1aa2d`, private live Astra completed three verified pull request checkouts in four starts. One start stopped on an early request for metadata. The native Linux desktop recovered a remembered value on two of three live restarts. One relaunch exited before the second message. The cause remains unknown.

Earlier timeouts coincided with heavy disk activity while the test setup copied the installed package twice. Independent tests also reproduced partial database writes. Separate normal startup from stress results. Check prior process exit, pending writes, memory and isolated roots before attributing a failure to the application. Preserve each failed attempt. The independent tester runs each applicable check three times on the reconciled candidate.

Public portability has not been fully verified. Physical phone enrollment, off-site continuity and live recovery on the final revision remain open. See the [implementation lineage](implementation-lineage.md) and [development graph](../development-graph.md).
