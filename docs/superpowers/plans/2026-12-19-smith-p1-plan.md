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
  the same budgets/checks/dry-run actions as the library. With no
  `--env-config`, generate a schema-valid setup-only host environment
  (`commands: { setup: [{ command: process.execPath, args: ["-e", ""] }] }`)
  so `prepareWorkspace` creates the disposable workspace; no check groups are
  defined, so `publish_change` remains blocked (`no_checks`) until the host
  supplies an explicit config with checks.
- Live `respond` accepts the same host-supplied environment/model/write-policy
  flags for the resumed turn with least-privilege defaults (`allowWrite: false`,
  setup-only config when `--env-config` omitted); `--allow-write` is
  per-invocation host policy, never persisted or silently widened in session
  state; model settings resolve fresh per invocation from flags/env.
- Keep `status/list/stop` and `--json` summary output safe/bounded; document
  local CLI workflow, Ollama example, environment file format and dry-run
  boundary.
- Add CLI tests for live mode plumbing (using an injected engine factory or
  local mock provider), missing/invalid config before session creation,
  read-only/write policy, checks with explicit env config and persisted session
  continuity; run offline checks.
- Out of scope: approvals/steering/GitHub/APM.

## P1.2 — approval/steering state machine and idempotent action core

Goal: durable pause/resume for approvals and steering plus host-owned action
records.

- Extend strict session schemas for `waiting_for_approval` and `blocked`
  statuses (P0 blocked publish results on done sessions stay unchanged),
  bounded pending approval records, action ledger entries, steering queue
  bounds and explicit invalid transitions.
- Add optimistic session revision/CAS (or equivalent locked commit) and a
  bounded durable steering inbox drained at turn boundaries so concurrent
  `steer`/`approve`/`deny` cannot race an active turn into lost updates;
  overflow rejects fail-closed (`STEERING_QUEUE_FULL`), revision conflicts
  fail closed or retry safely.
- Add `approve`/`deny`/`steer` harness/CLI operations. Identical replay of an
  approval/denial decision for the same approvalID/action/actor is idempotent
  and returns the existing decision/result without re-execution; conflicting
  decisions, stale/unknown approvalIDs or action mismatches fail closed with a
  safe conflict error. Resume with bounded approval/steer context.
- Implement generic host action coordinator with policy/authorization hooks,
  idempotency keys, bounded payloads, dry-run default and stub/fixture adapters;
  agent cannot self-approve or self-certify. The append-only idempotency ledger
  has a bounded cap and refuses new remote actions fail-closed
  (`ACTION_LEDGER_FULL`) when full rather than evicting replay keys; terminal
  compaction is explicit and replay-safe.
- Tests for pause/resume, deny, identical duplicate vs conflicting/stale
  decisions, concurrent steer/approve against turn completion, idempotent
  replay, ledger-full refusal, steering-queue overflow, auth failure,
  malformed payloads, secret redaction and bounded history.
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
  labels/status updates with strict payload bounds.
- Code-changing writes (branch + draft PR creation, PR updates that push code)
  must first run the configured repo check gate on the bounded workspace,
  capture status/diff evidence and pass host protected-path/secret checks;
  missing/failing required checks or protected-path/secret findings block
  fail-closed with no remote adapter call. Reply/comment, split-issue and
  label actions require bounded payload/schema and permission/approval policy
  but no code gate. Host policy validates repo allowlist, actor/audience
  permissions, approval decisions and idempotency ledger before adapter calls;
  no auto-merge; failed or ambiguous remote responses fail closed and are
  retry-safe.
- Deliver `docs/github-integration.md` documenting token scopes/permissions,
  repo allowlist and actor/audience role mapping to host config, approval flow,
  dry-run vs opt-in write behavior, payload bounds/redaction and no-auto-merge
  semantics; link it from CONTRIBUTING/README in P1.5. Reuse shared host-kit
  patterns from Foundry #247 / Assay #59 where compatible.
- Stub HTTP/fixture adapter tests for approval gate, permission/audience
  failures, failing/missing repo check gates (no adapter call), protected-path
  and secret-diff rejection (no adapter call), rate limits, malformed
  responses, retries/idempotency, payload bounds and token redaction; opt-in
  live write path documented separately with dry-run default.
- Out of scope: APM operational context/actions.

## P1.5 — P1 evaluation corpus, baseline and docs

Goal: extend the deterministic evaluation seed and public docs across P1.

- Add P1 scenarios/trajectories for event continuation, steering, approval
  pause/approve/deny, unauthorized/out-of-policy actions, failed/missing check
  gating and protected-path/secret rejection before remote writes, idempotent
  replay/ledger-full refusal, read-only context grounding, secret/token
  redaction and multi-file feature change with host-captured diff (issue #5).
- Extend privacy-safe report metrics with approval/authorization/idempotency
  counts; assert deterministic baseline in CI; keep live evaluation separate.
- Update `CONTRIBUTING.md`, `README.md`, `docs/evaluation.md`,
  `docs/github-integration.md` links, dated P1 outcome record and
  `docs/followups.md` for any deferred gaps (including continued tracking of
  FUP-2/FUP-3/FUP-4/FUP-6 and issue #5 multi-file scenario if not covered);
  verify all checks and independent review.

## Completion

P1 is complete when P1.1–P1.5 are merged/closed, the offline suite proves the
cross-surface behaviors above, opt-in live paths stay out of CI and default
writes remain approval-gated/dry-run, and the featured issues #3/#4/#5/#8/#9
and roadmap #1 are updated with evidence and deferred items.
