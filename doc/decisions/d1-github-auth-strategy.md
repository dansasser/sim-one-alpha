# D1 GitHub Auth Strategy

## Status

Resolved

## Decision

The gateway uses the local GitHub CLI account on its host for GitHub operations. The owner approved this change for all clients. The Coding Worker keeps its typed GitHub client and approval service. A bound Pi Kit host cannot independently create GitHub pull requests. Windows and WSL have separate account stores. Use the account on the gateway host.

If no authenticated CLI is available at startup, an optional `GITHUB_PERSONAL_ACCESS_TOKEN` from trusted runtime configuration enables the existing official GitHub MCP via Flue. Never retry a rejected operation under another account. Without either connection, public anonymous clones remain available.

## Required invariants

Use approved public HTTPS GitHub remotes. Attempt public clone and fetch anonymously before scoped authenticated retry. Keep credentials outside the model, general sandbox, repository, transcript, evidence and logs. Do not sign users in or change their global Git configuration. Authorize each mutation through the existing action-specific approval service.

## Verification

Check local CLI, optional PAT and unauthenticated behavior, desktop and TUI parity, relocation and secret hygiene. Preserve historical evidence as historical. A revocation or permission error must never trigger a second identity.
