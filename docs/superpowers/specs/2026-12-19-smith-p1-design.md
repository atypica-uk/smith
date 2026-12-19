# Smith P1 design: living interactions and host actions

**Date:** 2026-12-19

**Status:** P1 design record

**Related:** [Smith roadmap #1](https://github.com/atypica-uk/smith/issues/1),
[P0 design](2026-12-18-smith-poc-design.md),
[P0 plan](../plans/2026-12-18-smith-p0-plan.md),
[session surfaces #3](https://github.com/atypica-uk/smith/issues/3),
[GitHub surfaces #4](https://github.com/atypica-uk/smith/issues/4),
[evaluation #5](https://github.com/atypica-uk/smith/issues/5),
[dynamic skills/tools #8](https://github.com/atypica-uk/smith/issues/8),
[host actions/environment #9](https://github.com/atypica-uk/smith/issues/9)

## Purpose

P0 proved a flexible dry-run slice on trusted fixtures. P1 makes Smith usable
as a local dry-run task agent and layers living GitHub interactions and
host-owned actions behind the same durable session/skill/tool/action harness:

- the CLI can drive the real Foundry runtime with explicit environment,
  workspace and model settings, while preserving the deterministic scripted
  runner for offline tests;
- free-form requests can wait for a question or approval, be steered or
  stopped, and resume with bounded context;
- GitHub issue/comment/mention/PR-review events create or continue the same
  task session using fixture or host-held read-only adapters;
- host actions (reply, branch + draft PR, PR updates, split issues, labels)
  are requested by the agent, validated/permission-checked and approval-gated
  before any remote write; approval and idempotency records are host-owned and
  auditable;
- the evaluation corpus/baseline expands to cover P1 behaviors, approvals,
  unauthorized/unsafe actions, redaction and event continuation.

P1 still does **no autonomous merge** and keeps dry-run as the default. Remote
writes are opt-in, require explicit host approval and remain constrained by
repo/actor/audience policy.

## Non-goals

- APM/observability context and exception triage (P2, #6/#26).
- Autonomous merge, auto-approval, arbitrary shell/browser tools for the agent
  or loading tool/plugin code from repository/PR content.
- Treating issue templates, spec issue formats or separate per-event agent
  pipelines as required inputs.
- A general hosted scheduler; P1 runs locally/on demand with durable state.
- Rewriting Foundry, Assay or the host-kit extraction (#247/#59).

## Host boundary and trust

Keep strict Zod schemas only at host boundaries: session records, approval and
action records, GitHub event/context fixtures, environment configs, host
action payloads and evaluation reports. Free-form request/message text and
agent answers remain unbounded by issue-template schemas and are clipped only
by session/prompt bounds.

Credentials (GitHub tokens, model provider keys) stay in the host environment or
host-held credential source; they never enter prompts, session records, tool
outputs, diffs or evaluation reports. Repository/event content and fetched
GitHub text are untrusted, bounded and framed as data; path/tool confinement
still applies to workspace copies.

Embedded Foundry remains a trusted-fixture boundary until isolated brokered
tools are implemented (#9/FUP-5). P1 must not point embedded mode at untrusted
repositories; the existing FUP-2 regex-time, FUP-3 confinement/hard-link and
FUP-4 retention residuals still gate untrusted-repository operation and are not
silently closed by P1. Live GitHub reads/writes use host-side adapters with
bounded payloads and explicit base URL/config so tests can use stub HTTP/fixture
adapters without network access. Reuse host-kit/plugin/action patterns from
Foundry #247 and Assay #59 where compatible rather than forking them.

## Session lifecycle, waiting and steering

Extend the durable session record/state machine without changing the free-form
turn envelope:

- statuses add `waiting_for_approval` and `blocked` alongside `running`,
  `waiting_for_answer`, `done`, `failed`, `stopped`. `blocked` records a
  host-side condition that cannot be expressed as a question or approval
  (for example missing/invalid required host environment configuration or a
  policy denial needing operator action); it is explicit and resumable only by
  a documented host transition. Existing P0 blocked `publish_change` action
  results on `done` sessions keep their current representation;
- pending approvals are bounded host records (`approvalID`, action kind,
  normalized bounded payload, policy decision, expiry/turn link) stored with
  the session; the agent does not execute or approve its own remote action.
  Replaying the identical approval/denial decision for the same
  `approvalID`/action/actor is idempotent and returns the existing decision or
  action result without re-execution; a conflicting decision, stale/unknown
  `approvalID` or mismatched action fails closed with an explicit safe error;
- `respond` continues a waiting question with bounded follow-up context;
  `steer` delivers a bounded free-form comment/instruction to a waiting or
  running session; `approve` / `deny` resolves a pending approval before
  resuming or finalizing;
- concurrency follows P0's one-process-local-runner model with explicit
  conflict handling: the session store adds an optimistic revision/CAS (or
  equivalent locked commit) so no unlocked load→mutate→rename can lose another
  writer's update. Events/steer for a `running` session go through a bounded
  durable steering inbox committed atomically and are drained only at turn
  boundaries (bounded batch per turn); a full inbox rejects new steering
  fail-closed rather than dropping it. Concurrent steer/approve/deny versus an
  active turn uses CAS and fails closed or retries safely on revision conflict;
  tests must cover concurrent steer/approve against turn completion;
- stop/status/list remain host operations and cannot be trapped by a waiting
  approval/question;
- history/summary cursors and clipped message records stay bounded, with
  explicit truncation markers and no secret/path leakage.

## Host-owned actions and idempotency

Introduce a strict action request/approval/result model shared by local and
GitHub actions:

- agent action requests carry a bounded kind/payload/summary; unknown,
  oversized, malformed or duplicate requests fail closed;
- policy evaluation checks repo allowlist, actor/audience/authorization,
  action kind, protected paths/secret checks and required approvals before any
  execution; denial records a safe failure without remote mutation;
- provider/execution adapters are host-supplied interfaces: fixture/stub
  adapters for deterministic tests and an opt-in GitHub HTTP adapter using
  host-held tokens; dry-run/read-only remains the default;
- every remote action has an idempotency key persisted in an append-only
  bounded ledger per session/repo/action; retries return the existing result
  instead of issuing a second write; failed/in-flight records fail closed.
  The ledger cap is explicit: when full, new remote actions are refused
  fail-closed (`ACTION_LEDGER_FULL`) rather than evicting replay keys that
  could permit duplicate remote writes; terminal compaction remains explicit
  and replay-safe;
- action results carry bounded status/evidence/remote IDs only when actually
  executed; models cannot self-certify success and check results remain
  host-owned.

## GitHub interactions and context

Normalize GitHub-shaped events into bounded incoming event records
(issue/comment/mention/PR review, actor, repo, issue/PR number, delivery ID,
event timestamp and selected metadata) without requiring issue-template text.

- host-owned session-key mapping links events in the same repo/issue/PR thread
  to an existing session; a separate mention/comment can start a new session
  when no active one matches; duplicate delivery IDs are idempotent;
- unauthorized actors or out-of-allowlist repos fail closed before running the
  model; audience/permission policy is supplied by the host;
- a read-only host context provider exposes bounded issue/PR/comment/repo-ref
  tools backed by fixture adapters or an opt-in GitHub HTTP adapter; context is
  fetched on demand through the existing tool registry/policy;
- event text is added as untrusted context/follow-up; comments can steer or
  answer waiting sessions and PR-review comments can request review follow-ups
  through the same harness, with no fixed event-to-pipeline table;
- repository code-changing GitHub writes (branch + draft PR, PR updates that
  push code) must pass the configured repo check gate plus bounded
  workspace status/diff capture and host protected-path/secret checks before
  any remote mutation; failing or missing required checks/protected-path or
  secret findings block fail-closed with no adapter call. Reply/comment,
  split-issue and label actions still require bounded payload/schema and
  approval/permission policy but do not run code checks;
- GitHub token scopes/permissions, repo allowlist and actor/audience roles,
  approval mapping to config, dry-run vs opt-in write behavior and no-auto-merge
  semantics are documented in a dedicated `docs/github-integration.md`
  (delivered in P1.4 and linked from CONTRIBUTING/README in P1.5).

## Repo environment and operational CLI

P1 makes local dry-run operation practical without weakening host trust:

- add explicit CLI flags for the live Foundry runtime (`--live`), host-supplied
  environment config (`--env-config`), workspace parent, model
  provider/model and write permission; the scripted `--script` runner stays
  supported for deterministic offline CLI tests;
- environment config remains an explicit host-supplied, strict versioned file;
  validation errors fail closed before session creation; repository-content
  config discovery is never executed implicitly (a host can pass an explicit
  trusted path). When `--live` has no `--env-config`, the CLI generates a valid
  setup-only host config (`commands: { setup: [{ command: process.execPath,
  args: ["-e", ""] }] }`) so `prepareWorkspace` creates a disposable workspace;
  it defines no check groups, so `publish_change` remains blocked (`no_checks`)
  unless the host supplies an explicit config with checks;
- live `respond` accepts the same host-supplied environment/model/write-policy
  flags for that resumed turn with least-privilege defaults (`allowWrite:
  false`, setup-only no-check config when `--env-config` is omitted). The
  write flag is a per-invocation host policy, not persisted or silently widened
  in session state; model settings resolve fresh from flags/env per turn;
- the live CLI uses the same `FoundryAgentRuntime`, `SessionHarness`, check
  gates, dry-run actions and bounded state as the library; errors/status output
  stay secret-free and useful;
- opt-in live model/read-only GitHub runs are documented separately and never
  part of CI/default tests.

## Evaluation and observability

Extend the P0 evaluation seed with deterministic P1 scenarios and privacy-safe
metrics:

- multi-comment/event continuation and steering/resume;
- approval pause/approve/deny with idempotent replay and unauthorized or
  out-of-policy action rejection;
- read-only GitHub context grounding and secret/token redaction;
- repo environment config validation/setup failure paths;
- remote action dry-run/fixture execution with bounded payloads and no
  self-certification;
- feature change spanning multiple files with scope/regression checks and
  host-captured diff (issue #5 scenario).

Metrics add approval outcomes, authorization/policy denials, idempotent
replays, context grounding and secret-redaction checks. Reports keep only safe
ids/enums/counts; no prompts, paths, issue/PR bodies or credentials.

## Phased delivery

1. **P1.1 — live local CLI runner and explicit environment/model flags**:
   operational `--live` run/respond with environment config, workspace/model/
   write flags and docs; scripted CLI preserved.
2. **P1.2 — approval/steering state machine and idempotent action core**:
   waiting-for-approval/blocked statuses, CAS/locked session revisions and
   bounded steering inbox with turn-boundary drain, approve/deny/steer
   CLI/API, strict approval/action ledger contracts with fail-closed ledger cap
   and stub/fixture host-action adapter tests.
3. **P1.3 — GitHub incoming events and read-only context adapter**: event
   normalization/session continuation, audience/repo checks, bounded read-only
   context tools with fixture + mocked/opt-in HTTP adapter tests.
4. **P1.4 — approval-gated GitHub host actions**: reply/comment, branch/draft
   PR, PR update, split issue and label actions through the approved
   action/ledger path; code-changing writes require configured repo checks,
   status/diff capture and protected-path/secret gating before any remote call.
   Permission/idempotency/rate-limit/redaction/no-remote-on-failure tests plus
   `docs/github-integration.md` scopes/audience/approval config documentation;
   dry-run default.
5. **P1.5 — P1 evaluation corpus/baseline and outcome docs**: deterministic
   scenarios (including multi-file feature change), metrics/baseline, docs
   links and tracked follow-ups.
