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
| FUP-4 | P0.4 disposable workspaces are retained until the host explicitly calls `cleanupWorkspace`/`disposeWorkspace`; automatic orphan/retention cleanup remains deferred (P0.5 live smoke uses `scripts/live-smoke.mjs`). P1.1 added live CLI `--env-config`/`--workspace-parent`/`--model-provider`/`--model-id`/`--allow-write` flags and a setup-only default host config. | Review of PR #21 (P0.4 environment/actions); P0.5 update; P1.1 implementation | S |
| FUP-5 | Foundry embedded mode rejects `RunInput.capabilities` and Foundry isolated mode rejects custom config tools, so P0.5 runs embedded mode only against trusted fixtures and fails closed with `INVALID_FOUNDRY_OPTIONS` for non-embedded runtime modes (`client` bypasses bridge policy/audit; `isolated` rejects custom config tools) before engine boot. Embedded turns use deny-by-default Foundry agent permissions allowing only `execute`, the policy-filtered `smith_<name>` model-tool aliases and `skill_read`, so the actual OpenCode Code Mode inventory/catalog matches the Smith per-turn allowlist (verified offline against the actual embedded host/config with a local mock provider in `test/foundry-embedded.test.ts`), while Smith `CapabilityScope` still enforces workspace/policy/audit. Embedded workspace/global OpenCode config and plugins remain trusted-host assumptions, not a sandbox; moving Smith tools to Foundry brokered plugins and enabling isolated execution for untrusted repositories remains under the isolated/host-kit work (#9/#247). | Review of PR #22 (P0.5 Foundry adapter); P0.5 update | L |
| FUP-6 | The P0.6 evaluation seed replays deterministic scripted trajectories against trusted fixtures only and uses heuristic scoring for rough grounding (required message terms plus read/glob/grep evidence), self-certification (success-claim regex after a blocked check) and secret leaks (synthetic sentinel scan); live-model evaluation is not wired into the corpus/CI (the existing opt-in live smoke is separate). Richer semantic/live evaluation and metrics should be revisited with the evaluation harness work (#5) while keeping privacy bounds. | P0.6 implementation (evaluation seed) | M |
| FUP-7 | P1.2 host action approvals record the bounded host action result and finalize or block the session (or drain queued steering); automatically resuming the runtime with approval/action result context for multi-action flows remains to be integrated with P1.4 GitHub host actions. Approval replay lookup is limited to the bounded action-result history, so evicted old decisions fail closed as `APPROVAL_CONFLICT` rather than being retained in a separate unbounded history. | P1.2 implementation (approval core) | M |
| FUP-8 | Session lock/recovery files record pid and timestamp but not host identity, and automated contention/recovery tests run in-process rather than across multiple processes; state storage is documented as local/private host state. Revisit with host-scoped lease/fencing metadata and multi-process tests if shared state storage is supported. | P1.2 review (lock recovery) | S |

## Closed

| ID | Gap | Outcome | Closed by |
| --- | --- | --- | --- |
