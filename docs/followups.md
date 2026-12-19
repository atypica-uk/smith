# Follow-ups

Known gaps that are not scheduled yet. Add new gaps with unique `FUP-n` IDs.
When a follow-up is picked up, link its tracking issue; when it is fixed, move
it to `Closed` below with the PR number so the audit trail survives.

Release-gating deferrals belong in a tracked GitHub issue linked from this file
and from the collective roadmap (https://github.com/atypica-uk/smith/issues/1).

| ID | Gap | Source | Size |
| --- | --- | --- | --- |
| FUP-1 | The package is private and has no `main`/`types`/`exports` fields even though `src/index.ts` exports CLI/version API and tsup emits declarations; revisit when the package becomes importable or publishing is decided. | Review of PR #18 (P0.1 scaffold) | S |
| FUP-2 | Repo `grep` evaluates model-supplied regular expressions against repository text without a complexity/time bound; a catastrophic pattern could block the host event loop despite file/byte caps. Revisit with safe-regex/timeout handling when untrusted repositories or live models are enabled. | Review of PR #20 (P0.3 capabilities) | M |
| FUP-3 | Repo tool path confinement uses check-then-use host checks and does not mediate hard links; P0 embedded mode is not a sandbox. P0.4 workspace preparation now excludes source `.git` metadata and creates a clean baseline; remaining confinement hardening belongs with isolated execution (#9). | Review of PR #20 (P0.3 capabilities) | M |
| FUP-4 | P0.4 disposable workspaces are retained until the host explicitly calls `cleanupWorkspace`/`disposeWorkspace`; automatic orphan/retention cleanup and CLI environment/workspace wiring are deferred to the P0.5 live runner and later host lifecycle work. | Review of PR #21 (P0.4 environment/actions) | S |

## Closed

| ID | Gap | Outcome | Closed by |
| --- | --- | --- | --- |
