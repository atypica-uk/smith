# Smith P1 plan

**Date:** 2026-12-19

**Status:** active

**Related:** [P1 design](../specs/2026-12-19-smith-p1-design.md),
[roadmap #1](https://github.com/atypica-uk/smith/issues/1),
[P0 plan](2026-12-18-smith-p0-plan.md)

Each phase is one reviewable PR (or a small sequence of PRs if a phase grows);
implementation stops at the phase boundary for independent review before the
next phase starts. Every PR keeps the full offline suite, independent review
verdict and follow-up disposition rules from `AGENTS.md`.

## P1.1 — live local CLI runner and environment/model flags

Goal: make the existing real runtime usable from the CLI for trusted local
dry-run work while preserving scripted CLI tests.

- Add CLI options for `run`/`respond` live mode (`--live`), explicit host
  environment config (`--env-config`), workspace parent, model provider/model
  and write policy (`--allow-write`); reject conflicting `--live`/`--script`
  and missing/invalid config paths before creating a session.
- Wire `FoundryAgentRuntime` through `SessionHarness` in CLI live mode with
  the same budgets/checks/dry-run actions as the library; generate a minimal
  no-check host environment when no `--env-config` is supplied so read-only
  attempts and workspace setup work locally, while publish checks require an
  explicit environment config.
- Keep `status/list/stop` and `--json` summary output safe/bounded; document
  local CLI workflow, Ollama example, environment file format and dry-run
  boundary.
- Add CLI tests for live mode plumbing (using an injected engine factory or
  local mock provider), config validation failures, read-only/write policy and
  persisted session continuity; run offline checks.
- Out of scope: approvals/steering/GitHub/APM.

## P1.2 — approval/steering state machine and idempotent action core

Goal: durable pause/resume for approvals and steering plus host-owned action
records.

- Extend strict session schemas for `waiting_for_approval`, bounded pending
  approval records, action ledger entries and steering queue bounds with
  explicit invalid transitions.
- Add `approve`/`deny`/`steer` harness/CLI operations; approve/deny idempotent
  or fail closed on stale/conflicting decisions; resume the runtime with
  bounded approval/steer context.
- Implement generic host action coordinator with policy/authorization hooks,
  idempotency keys, bounded payloads, dry-run default and stub/fixture adapters;
  agent cannot self-approve or self-certify.
- Tests for pause/resume, deny, duplicate/stale decisions, idempotent replay,
  auth failure, malformed payloads, secret redaction and bounded history.
- Out of scope: real GitHub writes.

## P1.3 — GitHub events and read-only context adapter

Goal: normalized GitHub-shaped events continue sessions and expose bounded
read-only context tools.

- Strict event/fixture/HTTP input schemas; normalize issue/comment/mention/PR
  review events with delivery-id idempotency, actor/repo audience checks and
  session-key continuation rules.
- Host context provider/tool provider for bounded issue/PR/comment/repo-ref
  reads through fixture and host HTTP adapters (token stays host-side; mocked
  fetch tests only by default; opt-in live read documented separately).
- Tests for duplicate deliveries, reply/mention continuation, steering a
  waiting/running session, unauthorized/out-of-allowlist rejection, bounded
  truncated context, prompt-injection framing and token redaction.
- Out of scope: remote writes/actions.

## P1.4 — approval-gated GitHub host actions

Goal: execute approved host-owned GitHub actions through the idempotent action
ledger.

- Add action kinds and normalized payloads for reply/comment, branch + draft
  PR creation, PR title/body updates, split issue creation and optional
  labels/status updates with strict bounds and protected-path/secret checks.
- Host policy validates repo allowlist, actor/audience permissions, approval
  decisions and idempotency ledger before adapter calls; no auto-merge; failed
  or ambiguous remote responses fail closed and are retry-safe.
- Stub HTTP/fixture adapter tests for approval gate, permission failures,
  rate limits, malformed responses, retries/idempotency, payload bounds and
  token redaction; opt-in live write path documented separately with dry-run
  default.
- Out of scope: APM operational context/actions.

## P1.5 — P1 evaluation corpus, baseline and docs

Goal: extend the deterministic evaluation seed and public docs across P1.

- Add P1 scenarios/trajectories for event continuation, steering, approval
  pause/approve/deny, unauthorized/out-of-policy actions, idempotent replay,
  read-only context grounding and secret redaction.
- Extend privacy-safe report metrics with approval/authorization/idempotency
  counts; assert deterministic baseline in CI; keep live evaluation separate.
- Update `CONTRIBUTING.md`, `README.md`, `docs/evaluation.md`, dated P1
  outcome record and `docs/followups.md` for any deferred gaps; verify all
  checks and independent review.

## Completion

P1 is complete when P1.1–P1.5 are merged/closed, the offline suite proves the
cross-surface behaviors above, opt-in live paths stay out of CI and default
writes remain approval-gated/dry-run, and the featured issues #3/#4/#5/#8/#9
and roadmap #1 are updated with evidence and deferred items.
