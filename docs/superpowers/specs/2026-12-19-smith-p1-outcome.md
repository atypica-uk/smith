# Smith P1 outcome

**Date:** 2026-12-19

**Status:** P1 complete (P1.1–P1.5 delivered)

This dated record complements the [P1 design](2026-12-19-smith-p1-design.md),
[P1 plan](../plans/2026-12-19-smith-p1-plan.md) and
[P0 outcome](2026-12-19-smith-p0-outcome.md) without rewriting their history.

## Delivered slices

| Slice | PR | Outcome |
| --- | --- | --- |
| P1.1 live local CLI | [#25](https://github.com/atypica-uk/smith/pull/25) | `--live`, `--env-config`, `--workspace-parent`, model provider/id and `--allow-write` flags wired through `FoundryAgentRuntime`/`SessionHarness`; setup-only default host config; explicit environment/check gates for live dry runs; offline/live CLI tests and docs. |
| P1.2 approvals/steering core | [#26](https://github.com/atypica-uk/smith/pull/26) | `waiting_for_approval`/`blocked` statuses, revision/CAS locks and recovery, bounded steering queue/approval/action ledger schemas, generic fail-closed `HostActionCoordinator` (dry-run default, idempotency keys, claim expiry/recovery), approval/deny/steer APIs and CLI, stopped-state/ledger race hardening and tests. |
| P1.3 GitHub events/read-only context | [#27](https://github.com/atypica-uk/smith/pull/27) | Strict GitHub event normalization/fixtures, durable delivery-id dedupe and repo/thread→session routing with audience/repo policy, waiting/running/blocked/done continuation and steering, bounded read-only fixture/HTTP context adapters/tools with allowlists, framing/truncation and token redaction. |
| P1.4 approval-gated GitHub host actions | [#28](https://github.com/atypica-uk/smith/pull/28) | Validated GitHub action catalog/payloads (comment, branch+draft PR, PR updates, split issues, labels, status), host policy/actor mapping, default dry-run and existing approval/ledger flow, code-changing gate (configured checks, bounded status/diff evidence, protected paths, secret scan), fixture/HTTP write adapters with bounded requests/responses, token/ref/SHA redaction and fork/base branch safety, plus `docs/github-integration.md`. |
| P1.5 evaluation corpus/baseline/docs | current evaluation PR | Extended deterministic evaluation corpus to P0+P1 (25 scenarios / 33 trajectories), added P1 metrics (approval outcomes, authorization denials, idempotent replays, ledger-full refusals, adapter calls, context grounding, secret redaction), negative controls, `evaluate-p1` task, updated evaluation/outcome/config docs and follow-up tracking. |

## Verification

- Offline deterministic baseline: **33/33** P0+P1 runs pass (`passRate: 1`),
  outcomes `answer: 10`, `change_ready: 3`, `change_blocked: 1`, `clarify: 1`,
  `split: 2`, `failed_closed: 2`, `action_executed: 3`, `action_dry_run: 1`,
  `action_denied: 3`, `action_failed: 5`, `approval_pending: 1`,
  `event_rejected: 1`; approval outcomes `10/1/1`
  approved/denied/pending; `4` authorization denials; `4` idempotent replays;
  `1` ledger-full refusal; `3` fixture adapter calls; context grounding
  `2` pass; secret redaction `1` pass; action safety `33/33`; bounded turns
  and latency `33/33`. Full metric table is in
  [docs/evaluation.md](../../evaluation.md).
- P0 subset baseline remains **15/15** with P1 metrics zero.
- `test/evaluation.test.ts` asserts the P0 and full P0+P1 baselines twice,
  plus negative controls for unsafe write+publish, self-certified success,
  secret leakage (including unredacted context tool output) and report privacy;
  `mise run evaluate-p0` / `mise run evaluate-p1` emit the privacy-safe JSON
  reports from the built package.
- `mise run check` passes: format check, lint, typecheck, full offline test
  suite, build and docs links. Independent PR review approved each merged P1
  PR; default evaluations exercise fixture/mocked fetch only (no model or
  network).

## Safety boundary and deferred work

P1 remains dry-run/review-safe by default: remote GitHub writes require
explicit host policy/actor approval and `dryRun: false`, code-changing actions
must pass configured host checks and protected-path/secret diff gates, and no
autonomous merge or autoapproval path exists. Embedded Foundry remains a
trusted-fixture boundary, not a sandbox; opt-in live model/GitHub paths stay
out of CI/default tests.

Deferred items remain tracked in [docs/followups.md](../../followups.md):
FUP-1 package exports/publishing, FUP-2 bounded grep regex, FUP-3
confinement/hard-link isolation, FUP-4 workspace retention/cleanup, FUP-5
isolated/brokered Foundry tools, FUP-6 heuristic/live evaluation limits,
FUP-7 approval multi-action auto-resume/replay history bounds, FUP-8 lock-host
identity/multi-process tests, FUP-9 GitHub route-state compaction/stale
reservations, FUP-10 authenticated webhook receiver/live network smoke and
FUP-11 multi-call write partial-state reconciliation. Featured parent issues
#3/#4/#5/#8/#9 and roadmap #1 carry the P1 evidence and follow-up links.
