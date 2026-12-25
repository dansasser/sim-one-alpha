# Pi Kit integration assignments

[Phase Zero](README.md) · [Acceptance](acceptance.md) · [Decisions](decisions.md) · [Graph](../../development-graph.md)

## First experiment

**A0 is the only proposed first assignment. It has not been authorized or run.** Reproduce the integrated gateway baseline, then answer one narrow question. Can Pi Kit show the same answer once after redelivery without owning a second conversation?

1. Use the approved worktree process. Verify a clean branch, source pins, lockfiles and local toolchains against [the evidence](evidence.md). Keep the pinned Pi Kit checkout separate. Never reuse an owner home, database, environment file, provider key or running gateway. Reserve isolated ports and storage per trial. Exclude live models and remote actions.
2. Use the existing gateway test facilities and synthetic local fixtures to exercise real HTTP health, authentication and chat behavior. Record status, correlation, request count and terminal result. A mock-only trace cannot establish the HTTP baseline. If no supported isolated fixture exists, report the gap before extending the harness.
3. Reproduce the #99 replay example against the pinned Flue SDK. Feed `ha` at position 1, the identical event at 1 again and `ha` at 2. Require one completed submission with one final message `haha`. Compare a clean read and a reconnect with overlap.
4. Project that same fixture through the real Pi Kit renderer. Trace dispatch, engine creation, transcript writes and stop calls. Require zero native Pi or ACP runs, zero model calls, zero new submissions from replay and no second writable history. Remove the disposable binding cache and repeat. Inspect two viewport sizes.
5. Compare the host runner with presentation-only reuse. Record upstream files touched, estimated maintenance work, measured fixture behavior and gaps. If routing requires another executor, hidden writes or cancellation on disconnect, stop the runner path and bring D17 back for review. No production code travels with the probe.

## Dependency map

`pi-discovery` reconciles the release and both proposals. `pi-spec` supplies the contracts and tests. The existing specification verifier reviews the complete bundle. `pi-authorize-probe` gates A0. `pi-authorize-build` follows its evidence and covers only the named future scope. No gate is granted by the current planning instruction.

| Assignment | Required predecessor work | Deliverable and pass condition | Scenarios |
|---|---|---|---|
| A0 · `pi-probe` | Experiment authorization | Count native launches and compare host runner and component rendering with the pinned offline fixture. Three clean runs each render haha exactly once from two equal fragments, ignore redelivery and launch zero engines. Record the independent HTTP baseline. | V0 |
| G1 · A1 · `pi-identity` | pi-probe | Extend the product session resolver, gateway authorization and additive identity migration. Legacy TUI access survives. Invalid grants, missing IDs and other owners disclose no data and create no sessions. | V1 V2 |
| G2 · A1 · `pi-knowledge` | pi-identity | Map trusted session scope into protocol loading, Doc Index and worker context. Offline recall works across granted surfaces only. Duplicate retention and removed evidence stay absent. | V10 V11 |
| G3 · A2 · `pi-gateway` | pi-identity | Implement shared snapshot, history and observation after grant validation. Gaps, rotation, stale selections and access revocation recover without resubmitting or leaking worker internals. | V1 V2 V5 V6 |
| G4 · A3 · `pi-runner` | pi-gateway | Route Pi Kit AG-UI commands and replay through SIM-ONE inside the NestJS host. The actual Pi Kit host routes explicitly bound sessions to SIM-ONE. Restore authorized history without a second native agent or transcript. | V0 V2 V4 V6 |
| G5 · A4 · `pi-send` | pi-knowledge pi-runner | Implement durable intent, receipt recovery, authorized controls and client submit through the gateway. Crash and redelivery produce one admission and one canonical final per independent intent. Stale stop cannot cancel fresh work. | V3 V4 V5 V6 V10 V11 |
| G5b · B5 · `pi-controls` | pi-send | Bind permission checks to the exact pending action and its revision. Publish authoritative settlement. Conflicting decisions create one audit outcome with at most one effect, including restart. | V9 |
| G6 · A5–A6 · `pi-desktop` | pi-controls | Operate SIM-ONE using the existing Pi Kit desktop application, sidebar, composer and transcript. Three independent Pi Kit Electron app launches submit through the stock composer, receive verified live Astra replies, and recover history on reopen. A browser alone cannot pass. | V1 V2 V3 V4 V5 V6 V9 V10 V11 V12 |
| G7 · B1–B2 · `pi-phone` | pi-desktop | Enroll, continue, disconnect and revoke a real phone in the selected mode. Recheck decisions across devices. Reconnect restores two independent turns and their evidence. Revocation cuts all future access while desktop works. | V1 V2 V3 V4 V5 V6 V7 V9 V10 V11 |
| G7a · B4 · `pi-alerts` | pi-phone | Evaluate only the selected delivery path. For disabled alerts prove no registration or delivery. Generic alerts restore authorized live state or a disabled configuration emits nothing. No unauthorized delivery. | V8 |
| G8 · B3 · `pi-package` | pi-desktop | Prepare isolated install, update and rollback evidence for each approved desktop target. Clean installation, upgrade and rollback preserve TUI continuity. Verify provenance, signing policy and notices. | V12 |
| G9 · `pi-verify` | pi-phone pi-package | Audit the complete required matrix against independent traces, scope and failure records before any release proposal. Each claimed surface has three independent passing records for every applicable scenario. Push is excluded without separate evidence. | V0–V12 except optional V8 |

G1 and G2 depend on D18. G4 needs D17. G5 needs D19. G7 needs D20. G7a needs D21. G8 needs D22. All implementation slices also consume the existing implementation plan and their listed specification artifacts. The graph preserves current beta approval and per-write enforcement. The client qualification review does not control beta delivery. An optional alert claim requires the separate G7a result.

G2 and G3 can proceed independently with distinct file ownership. G7 and G8 branch from G6. Package the desktop independently of remote availability. Stop at G4 for a read-only demonstration if send recovery remains unproven. Keep approvals unavailable externally until G5b passes. Require physical evidence in G7 before making a phone claim.

## Assignment discipline

- **Scope.** Before a slice, record the base revision, exact files, evidence location, independent reviewer, environment and rollback. Reserve unique test files and experiment subdirectories. Serialize all overlapping files and shared schema migrations. Maintain one authoritative SIM-ONE checkout and separately pin any approved upstream source. Record its patch inventory under `doc/pi-kit/experiments/<node>/` only when authorized.
- **Permissions.** Current graph bindings describe local worktree scope. They grant no external access, upstream edits, deployment or device operations. Bind any necessary additional target and permission through a reviewed graph update before execution. Continue to use the repository's approval service for governed writes. Verify current project instructions when work begins.
- **Evidence.** Each node produces the artifact named in the graph. Bind redacted results to `runtime:evidence/<node>/result.json`. Include commands, fixture IDs, actual versions, counts, failures, untested cases and rollback outcome. The node executor assembles evidence. An independent reviewer checks the matrix at G9. No new runtime state is needed for planning.
- **Change control.** A changed pin, decision, identity scheme or protocol invalidates the dependent evidence. Recheck the smallest affected slice and downstream scenarios. G9 may return a failed criterion for at most two repair traversals per feedback edge. Escalate unresolved faults with the trace. Never discard a failed trial to manufacture a pass.
- **Delivery.** Qualification produces a review packet only. Publish, upgrade an installation or close another PR only under a separate instruction. Disable the affected capability and follow the [rollback procedure](access.md#rollback) if a gate fails.

The D20 emulator pilot is the first part of G7. Preserve the physical handoff gate. Record enrollment, authenticated delivery, scope and revocation for each independent trial.
