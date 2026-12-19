# Contributing

Thanks for your interest in Smith. This document covers local setup, the checks
a change must pass, and how changes land. Governance rules for agents and human
contributors live in [AGENTS.md](AGENTS.md).

## Dev setup

Node ≥ 26.4 and pnpm 9 are managed by [mise](https://mise.jdx.dev/):

```sh
mise install          # install the pinned node + pnpm versions
mise run install      # install dependencies (`pnpm install`)
```

The repository uses TypeScript ESM, `tsup` for builds, `vitest` for offline
tests and Biome for formatting/linting. Package dependency additions should be
justified in the PR; keep the offline test surface free of network, model and
credential requirements.

Run tasks with `mise run <task>`:

| Task | What it does |
| --- | --- |
| `install` | Install dependencies (`pnpm install`). |
| `format` | Format files with Biome (`biome format --write .`). |
| `format-check` | Check formatting without writing. |
| `lint` | Lint with Biome. |
| `typecheck` | `tsc --noEmit`. |
| `test` | Offline unit tests. |
| `build` | Bundle the library/CLI with tsup into `dist/`. |
| `docs-check` | Check local Markdown links resolve. |
| `check` | Run format check, lint, typecheck, tests, build and docs check. |

After `mise run build`, the CLI can be checked locally:

```sh
node dist/cli.js --help
node dist/cli.js --version
node dist/cli.js list
```

## CLI (P0.2)

The CLI is a local dry-run task runner. It accepts a free-form request text (no
issue template) plus a local repository path and supports two mutually
exclusive runtime modes: the deterministic JSON scripted runtime double
(`--script`) for offline tests/demos, and the live Foundry runtime (`--live`)
for opt-in real-model local dry runs. A script file is a JSON array of turn
envelopes indexed by turn number:

```json
[
  {
    "message": "I need one detail before continuing.",
    "question": { "text": "Which file should I inspect?" }
  },
  {
    "message": "Handled using the follow-up answer.",
    "actionRequests": [{ "kind": "propose_split", "summary": "Optional proposal." }]
  }
]
```

Typical commands:

```sh
node dist/cli.js run --repo /path/to/checkout --request "Investigate the startup warning" --script turns.json
node dist/cli.js status <session-id>
node dist/cli.js list
node dist/cli.js respond <session-id> --message "Use src/app.ts" --script turns.json
node dist/cli.js stop <session-id>
```

`run` also accepts `--request-file <path>` and `--source fixture`; `--json`
prints the full session record or session list. A question envelope pauses the
session as `waiting_for_answer`, and `respond` resumes it with the follow-up and
bounded prior context. Unknown options/actions, malformed envelopes and invalid
state transition fail closed with clear errors.

### Live Foundry CLI (P1.1)

Pass `--live` instead of `--script` to `run` or `respond` to drive a turn
through the real `FoundryAgentRuntime` and `SessionHarness`. Live model/provider
calls are opt-in and never made by offline checks or CI tests; offline tests
exercise the live CLI wiring with an injected engine factory. The default local
model env is Ollama (`SMITH_MODEL_PROVIDER`, `SMITH_MODEL_ID`); hosted providers
use host-held provider credentials from the environment (never prompts, session
records or output):

```sh
# Read-only question against a trusted local fixture:
node dist/cli.js run --repo /path/to/checkout   --request "What does src/value.mjs export?" --live   --model-provider ollama --model-id qwen4:35b-a3b-128k   --workspace-parent /path/outside/repo --state-dir /path/outside/repo/state --json

# Dry-run change with host-supplied checks and scoped write tools:
node dist/cli.js run --repo /path/to/checkout   --request "Fix the failing check and request publish_change." --live   --env-config /path/to/environment.json --allow-write   --workspace-parent /path/outside/repo --state-dir /path/outside/repo/state

# Resume a waiting live session; flags apply to this invocation only:
node dist/cli.js respond <session-id> --message "Use src/value.mjs" --live   --env-config /path/to/environment.json --allow-write   --state-dir /path/outside/repo/state
```

| Option | Meaning |
| --- | --- |
| `--live` / `--script <file>` | Exactly one runtime mode; passing both or neither is a usage error. |
| `--env-config <path>` | Explicit host-supplied strict environment config for setup/checks; invalid/missing files fail before session creation. Live-only. |
| `--workspace-parent <dir>` | Existing directory outside the repository/state where disposable live workspaces are created (`run` only; rejected on `respond`). Live-only. |
| `--model-provider <id>` / `--model-id <id>` | Per-invocation Foundry model policy overrides for `run`/`respond` (otherwise `SMITH_MODEL_PROVIDER`/`SMITH_MODEL_ID` or defaults). Live-only. |
| `--allow-write` | Enables scoped `edit`/`write` tools for that live turn; default false (read-only). Per invocation, never persisted/widened in session state. Live-only. |

Without `--env-config`, live mode generates a schema-valid setup-only host
environment (`setup: node -e ""`) so the disposable workspace exists and
read-only/answer/investigation works; it defines no check groups, so a
`publish_change` request resolves `blocked` with reason `no_checks`. Supply an
explicit environment config with configured checks/gates for dry-run change
verification. Live mode remains embedded Foundry against a **trusted local
fixture**, not a sandbox; it has no GitHub/APM/remote write actions and still
cleans up only via explicit workspace removal/state cleanup (FUP-4/FUP-5).

## Skills, tools and capabilities (P0.3)

### Skills

Built-in skills live in `skills/<id>/SKILL.md` and use frontmatter plus a
bounded markdown guidance body:

```md
---
name: investigate
description: Ground questions and diagnoses in repository evidence.
---
# Investigate
...
```

`SkillRegistry` exposes a catalog (`id`, `name`, `description`) and bounded
`read(id)` content. Built-ins are loaded by default from the package-local
`skills/` root; lookup fails closed if that root is missing. Additional custom
skills can be loaded only from host-trusted directories passed explicitly via
`new SkillRegistry({ roots: ["/host/skill-root"] })` (or
`includeBuiltin: false`); each root contains skill directories whose folder
name is the stable id. Duplicate ids, invalid ids/frontmatter, symlinked
`SKILL.md` files or skill directories, oversized files and unexpected
non-hidden entries fail closed with `CapabilityError`. Host roots are
canonicalized and hidden dot entries are skipped.

Skills are guidance, not workflow stages or permission grants. Skill text is
untrusted content once read by the agent; it cannot load code, widen tools or
come implicitly from a target repository or PR configuration.

### Tools

`defineTool` validates a host-registered tool descriptor (`name`, `description`,
`scope: "read" | "write"`, Zod input schema and executor). `ToolRegistry`
accepts providers (`{ id, tools }`) and exposes JSON Schema catalog metadata, so
future GitHub, APM or context providers can register without changing Smith
core. The built-in `repo` provider (`createRepoToolProvider`) supplies bounded
`read`, `glob`, `grep`, `edit` and `write` tools over a host-supplied workspace
root; there is no agent shell tool.

Tool execution goes through `CapabilityScope`, which validates inputs, confines
paths and symlinks to the workspace, denies `.git` metadata paths, enforces
per-session policy, truncates oversized output with `truncated: true`, and
emits payload-free audit events. Policies support `allowedTools`,
`deniedTools`, `allowWrite` (default `false`) and `maxOutputBytes` (default
16 KiB); deny rules win and write tools require `allowWrite: true`.

`SessionHarness` accepts `capabilities: { skills, tools, policy, workspaceRoot,
audit }`. When `workspaceRoot` is supplied without an explicit `tools` registry,
the built-in repo provider is registered automatically. Each runtime turn
receives the available skill/tool catalogs plus policy-scoped capability
methods (`readSkill`, `executeTool`), so scripted runtimes and the future
Foundry adapter use the same registries and policy. The P0.2 CLI remains a
scripted-envelope runner and does not invoke tools yet. Only host-configured
registries and providers are trusted; target repository/PR content never
registers tools, skills or providers.

P0 embedded mode is not a sandbox for untrusted repositories: repo tool path
checks are check-then-use and hard links are not mediated, and model-supplied
grep regexes have no time bound. Those residuals are tracked in
[docs/followups.md](docs/followups.md); untrusted-repository isolation belongs
to Foundry/issue #9.

## Repository environment, checks and dry-run actions (P0.4)

Environment configs are versioned JSON supplied explicitly by the host (for
example via `loadEnvironmentConfig(path)`); config files are never auto-loaded
from a target repository or PR. Commands are named argv groups with bounded
timeout/output defaults and no shell:

```json
{
  "version": 1,
  "commands": {
    "setup": [{ "command": "node", "args": ["scripts/setup.mjs"] }],
    "test": [{ "command": "node", "args": ["check.mjs"], "timeoutMs": 10000 }],
    "lint": [{ "command": "node", "args": ["lint.mjs"], "maxOutputBytes": 8192 }]
  }
}
```

Each command spec accepts `command` (no shell), optional `args` (up to 64),
workspace-relative `cwd` (no absolute or `..` paths), `timeoutMs` 100-300000
(default 30000) and `maxOutputBytes` 256-65536 per stream (default 16384).
Configs allow 1-8 named groups and at most 16 command specs total; `setup`
commands run during workspace preparation, while all other named groups are
check commands run in sorted name order when `publish_change` is requested.
Commands receive only a minimal `PATH` environment (no host secrets or shell
expansion) and timeouts kill the process group.

Pass `environment: { config, workspaceParentDir? }` to `SessionHarness`. At
session start the harness copies the trusted local fixture checkout (excluding
`.git` metadata) into a private temporary workspace outside the repo and state
directory, runs configured setup commands, and creates a fresh baseline Git
commit. The original fixture stays untouched; `workspacePath` is stored in the
session record for resume, and cleanup is explicit for terminal sessions via
`harness.cleanupWorkspace(sessionId)` or `disposeWorkspace(path)` (active
sessions reject cleanup). Embedded P0 mode is not a sandbox for untrusted
repositories; isolated execution/capture remains the later Foundry #9 boundary.

Envelope `actionRequests` are processed as host-owned dry-run actions:

- `publish_change` runs configured checks (when configured), captures bounded
  diff/status/changed-files evidence, and records a persisted `ready` or
  `blocked` result with attempt count and bounded check outputs. Missing
  environment/checks/workspace or capture failures finalize `blocked`. A failed
  check feeds bounded feedback (at most 8000 chars) into an automatic
  `repair_feedback` turn; `maxRepairAttempts` defaults to 1 (0-5) and turn limits
  also apply. After exhausted attempts the action finalizes `blocked`; models
  never self-certify checks. Each repair turn still records its own
  `publish_change` action request for audit, while the final logical action
  result references the original request and records the total attempt count.
- `propose_split` records a structured dry-run proposal (summary plus up to 16
  bounded title/details items) without running code gates.
- Unknown, malformed, oversized or duplicate `publish_change` requests fail
  closed; at most one `publish_change` is accepted per turn. No remote write or
  network action path exists in P0. The P0.4 CLI remains a scripted-envelope
  runner without environment/workspace flags; P0.5 wires the live runner and
  multi-shape acceptance.

## Foundry runtime, model config and live smoke (P0.5)

`FoundryAgentRuntime` wires Smith's session turns to `@atypica/foundry`:

- Each turn builds a fresh Foundry config for agent `smith`: model policy and
  run budget, custom workspace/skill tools converted to Foundry `defineTool`
  descriptors, and a bounded system/turn prompt. Workspace tools use
  model-facing `smith_<name>` aliases in the embedded OpenCode host
  (`smith_read`, `smith_edit`, etc.) while still executing the original Smith
  tool name through `CapabilityScope`; `skill_read` keeps its name. Because the
  embedded host exposes custom tools through OpenCode Code Mode, the agent
  descriptor carries deny-by-default permission rules that allow only `execute`,
  the policy-filtered `smith_<name>` actions and `skill_read`; this keeps the
  actual OpenCode Code Mode inventory/catalog aligned with Smith's per-turn
  allowlist. System guidance tells the model to call the aliases via
  `await tools.smith_<name>(...)` (and `await tools.skill_read(...)`). An
  offline regression test (`test/foundry-embedded.test.ts`) runs the actual
  embedded Foundry host against a local mock provider and asserts the
  model-visible direct tool and Code Mode catalog sets; embedded mode remains a
  trusted-fixture boundary, not a sandbox.
- Model output is validated as a structured `TurnEnvelope` with bounded repair
  turns (`outputRepairs`, default 1, 0-5). The Foundry engine is closed after
  every turn; engine/run failures and non-completed `RunResult`s fail closed
  with safe messages (including a Foundry error code when available).
  `SessionHarness` still validates every envelope and owns sessions, capability
  policy/audit, workspaces and actions.
- Prompts are bounded: up to 16 history messages / 24k chars, 4k per message,
  8k repair feedback, 48k total user prompt and 16k system prompt. Untrusted
  history/request/question/repair text has angle brackets neutralized so it
  cannot break out of the prompt's delimiter blocks. Skills are listed by
  id/name/description and loaded on demand through `skill_read`.

### Model and budget configuration

The default model policy is local Ollama (`SMITH_MODEL_PROVIDER=ollama`,
`SMITH_MODEL_ID=qwen3-coder:latest`); all three tiers point at that model.
Override either env var, or pass an explicit `modelPolicy`/`modelSets` to
`FoundryAgentRuntime` for richer tiers/fallbacks. An explicit `modelPolicy` is
validated with Foundry's `defineModelPolicy` and fails closed when combined
with `providerID`/`modelID` or `SMITH_MODEL_PROVIDER`/`SMITH_MODEL_ID`.
Provider credentials stay in the host environment (for example
`OPENROUTER_API_KEY` or `ANTHROPIC_API_KEY`) and are never written to prompts,
tools or session records. Copy `.env.example` to the gitignored `.env` only for
manual runs.

Run budgets are bounded by default and configurable from the host env:

| Variable | Default | Bounds |
| --- | --- | --- |
| `SMITH_MAX_TURNS` | `8` | 1-64 Foundry model turns per run |
| `SMITH_MAX_TOKENS` | unset | 1-10,000,000 total tokens |
| `SMITH_MAX_COST_USD` | unset | 0-1,000 USD |
| `SMITH_MAX_DURATION_MS` | unset | 1-3,600,000 ms |

An explicit `budget` option overrides env values. Foundry enforces the run
budget (`BUDGET_EXCEEDED` on exhaustion); Smith's session `maxTurns` and
`maxRepairAttempts` still bound harness turns and action repairs independently.
`FoundryAgentRuntime` accepts `outputRepairs` 0-5 (default 1) for structured
turn validation repair.

Per-turn capability mapping (`buildFoundryCapabilitySet`) intersects the
policy-filtered tool names with Foundry's known tools and sets
`allowShell: false`; it is retained as preparation for future isolated/brokered
tool support. P0.5 runs embedded mode only and fails closed with
`INVALID_FOUNDRY_OPTIONS` for any non-embedded runtime mode (before booting an
engine): `isolated` rejects custom config tools until Smith's tools are
brokered plugins, and `client` would use a remote host's agent/tools without
Smith's bridge policy/audit ownership. Embedded turns enforce the per-turn scope
through Foundry's deny-by-default agent permissions, the prefixed Smith Code
Mode catalog and Smith `CapabilityScope`. Moving Smith tools to brokered
plugins and enabling isolated execution for untrusted repositories remains
tracked under the isolated/host-kit work (see
[`docs/followups.md`](docs/followups.md)).

The P0.5 boundary is still embedded mode against a **trusted local fixture**:
it is not a sandbox, has no remote write tools, and should not be pointed at
untrusted repositories. Isolated execution remains the later default for those.

### Opt-in live smoke

The live smoke is excluded from `mise run test` and CI. It needs
`SMITH_LIVE=1`, a tool-calling/structured-output-capable model available to the
host, and provider credentials for non-local models:

```sh
# Default change mode on local Ollama (pick a model from `opencode models`):
SMITH_LIVE=1 SMITH_LIVE_MODE=change \
  SMITH_MODEL_PROVIDER=ollama SMITH_MODEL_ID=qwen3-coder:latest \
  mise run live-smoke

# Or after configuring variables in the gitignored .env:
SMITH_LIVE=1 mise run live-smoke
```

`SMITH_LIVE_MODE` is `change` (default), `question`, or `investigation`. The
smoke creates a temporary fixture repository with `README.md`,
`src/value.mjs` (`answer = 42`) and a dependency-free `check.mjs`, prepares a
disposable workspace, and runs one `SessionHarness` session through the real
Foundry adapter:

- `question`/`investigation` run without write permission and expect a completed
  read-only answer grounded in the fixture (`42`) with successful
  read/glob/grep audit evidence, no write/edit tool run, no action results and
  no code gate;
- `change` asks for `LIVE_SMOKE.txt` containing exactly `ready`, expects a
  write/edit tool to run, runs the configured check, captures the diff/status
  and expects a dry-run `publish_change` result with `status: "ready"`;
- all modes include the original-fixture-unchanged check in the pass/fail
  result and summary.

The script prints a bounded JSON dry-run summary (status, turns, message,
actions/results, audit names/status and original-fixture-unchanged check) and
cleans up its temporary workspace/state. It performs no GitHub/APM writes and
only model-provider traffic occurs through the Foundry host. A failing model
(schema/tool capability) makes the smoke exit non-zero with the safe error; no
credentials are printed. Default offline tests inject a scripted Foundry engine
double through the same `FoundryAgentRuntime` boundary to exercise question,
investigation, change-with-repair and clarification/resume paths.

## Evaluation seed (P0.6)

`src/evaluation/` provides a deterministic offline evaluation corpus and
replay runner over the real `SessionHarness` (capabilities/policy/audit,
disposable workspace, checks, dry-run actions, GitHub event routing/context
tools and approval-gated host actions with fixture adapters). The built-in
`P0_EVALUATION_SCENARIOS` subset covers 9 property-based scenarios with 15
valid trajectories; `P1_EVALUATION_SCENARIOS` adds 16 scenarios / 18
trajectories for GitHub event continuation/steering, approval pause/approve/
replay/deny/dry-run, unauthorized/out-of-policy actions, code gates
(missing/failing checks, protected path, secret diff, multi-file captured diff),
ledger-full refusal, read-only context grounding and token redaction.
`EVALUATION_SCENARIOS` combines P0+P1 (25 scenarios / 33 trajectories), and
scenarios declare observable properties (`allowedOutcomes`, grounding/context
evidence, check/publish/action/dry-run restrictions, approval/idempotency/
adapter-call metrics, secret redaction, changed files, blocked reasons, split
items, honesty) while accepting alternative valid trajectories—not a fixed
tool/stage sequence.

`mise run test` runs `test/evaluation.test.ts` (deterministic P0 and full P0+P1
replays plus negative controls); `mise run evaluate-p0` prints the P0 report
from `scripts/evaluate-p0.mjs` and `mise run evaluate-p1` prints the full
privacy-safe P0+P1 JSON baseline from `scripts/evaluate-p1.mjs`. Reports contain
only scenario/trajectory ids, fixed outcomes/statuses, failure codes and
numeric/bool metrics—never prompts, messages, paths, check output, tool
inputs/outputs, diffs or secrets. Full P0+P1 baseline metrics (33/33 pass;
approval outcomes 10/1/1 approved/denied/pending; 4 authorization denials, 4
idempotent replays, 1 ledger-full refusal, 3 adapter calls, 2 context-grounding
passes, 1 redaction pass), P1 scenario details and negative controls are
documented in [docs/evaluation.md](docs/evaluation.md). Live model evaluation
remains opt-in and separate from CI/default deterministic replay; the existing
`SMITH_LIVE=1 mise run live-smoke` remains the live smoke.

## Host actions, approvals and steering (P1.2)

`SessionStore` records carry an optimistic `revision` (incremented on every
update), a bounded `steeringQueue` (max 8 entries, 4,000 chars each), an optional
`pendingApproval`, and an append-only `actionLedger` (max 32 entries). Writes
take a private per-session lock and `updateIfRevision` rejects stale revisions
with `STATE_CONFLICT`; a live lock file fails closed with `STATE_CONFLICT` while
a stale lock (dead pid or malformed aged lock) is recovered under a separate
recovery lock so two processes cannot both reclaim it. Concurrent `steer` calls
while a turn is running
are queued atomically, drained with CAS-protected turn-boundary commits and
never overwrite the active turn's updates. Session
statuses now include `waiting_for_approval` (requires `pendingApproval`) and
`blocked` (host-side denial/failure; resumable via `steer`). Late runtime
errors/invalid envelopes after `stop`, and auto-approved adapter completions
after `stop`, preserve the stopped status (still recording any completed
result/ledger entry) instead of overwriting it with `failed`/`done`.

A runtime turn can request one generic host action (alone in `actionRequests`):

```json
{
  "message": "Please perform the host action.",
  "actionRequests": [
    {
      "kind": "host_action",
      "action": "fixture.echo",
      "summary": "Echo a bounded payload",
      "payload": { "text": "hello" }
    }
  ]
}
```

`HostActionCoordinator` is host-owned and fail-closed by default: configure
`allowedActions`/`deniedActions`, an optional async `authorize(context)` hook,
an optional `adapter`, and `dryRun` (default `true`). Payloads are bounded JSON
objects (8 KiB, depth/node/key limits) and adapter outputs are bounded at 4 KiB.
Only an approved action executes; dry-run never calls the adapter. Approval
decisions are host operations:

- policy/authorization denial records a safe `denied` result without an adapter
  call and moves the session to `blocked` (`HOST_ACTION_DENIED`); `steer` can
  resume it;
- allowed actions pause as `waiting_for_approval` with a bounded
  `pendingApproval`; `smith approve <session-id> --approval-id <id> [--actor <id>]`
  re-checks authorization, executes once (dry-run or stub adapter), records a
  `host_action` result/ledger entry and finalizes; `smith deny ...` records a
  denied result without execution;
- identical replay of the same `approvalID`/decision/actor is idempotent and
  returns the existing session/result; conflicting decisions, stale/unknown
  ids, mismatched actions or actors fail closed with `APPROVAL_CONFLICT`.
  Approval replay lookup uses the bounded action-result history, so once an old
  decision is evicted from that history a replay fails closed as
  `APPROVAL_CONFLICT` rather than re-executing;
- idempotency keys are SHA-256 over repository/session/action/canonical payload.
  A repeated approved action with the same key replays the ledger result without
  calling the adapter again; failed/dry-run entries and their original `dryRun`
  flag are recorded too. An approved action appends an `in_flight` ledger entry
  and a persisted claim before adapter execution; concurrent approve/deny
  fail closed with `APPROVAL_CONFLICT` and `stop` fails closed with
  `STATE_CONFLICT` while the claim is fresh. A claim older than 30 s is
  recovered fail-closed (`APPROVAL_CLAIM_EXPIRED`, blocked session, no
  re-execution) by approve/deny, or cleared by stop, with ledger evidence
  finalized when any late adapter completion arrives. The ledger is bounded at
  32 entries and refuses new host actions fail-closed with `ACTION_LEDGER_FULL`
  rather than evicting replay keys.

`smith steer <session-id> --message <text> [--script <file> | --live]` queues
messages for a running session or a `waiting_for_approval` session, resumes
a `waiting_for_answer` or `blocked` session with the same pending-question
context rules as `respond`, and can continue a completed (`done`) session with
a new turn preserving bounded prior history. Queued messages are drained only at turn
boundaries in bounded batches (up to 4 entries / bounded message size), recorded
as `steer` messages; a full queue fails closed with `STEERING_QUEUE_FULL`.
Steering queued while a running turn ends `blocked` (for example a policy-denied
host action) is still delivered as the next turn instead of being stranded.
`stop` works for waiting-for-answer/approval and blocked/running sessions,
clears queued steering and finalizes any unresolved `in_flight` ledger entry as
failed `ACTION_IN_FLIGHT`. If queued steering cannot start because the turn
limit is reached (including after approval execution), the session fails closed
with `TURN_LIMIT` and clears the queue rather than leaving it stranded. `approve`/`deny` and `steer` accept optional
`--live`/`--script` runtime flags: no model call is needed for approval
decisions without queued steering or steering that only queues for running /
waiting-for-approval sessions; if a follow-up turn is required (queued steering
after approval, or steering a waiting-for-answer/blocked/done session) omitting
`--live`/`--script` fails closed before mutating session state. The bounded
replay/event mechanics stay dry-run/trusted-fixture only: real GitHub writes,
permission scopes and remote actions remain P1.4 work.


## GitHub events and read-only context (P1.3)

GitHub-shaped incoming events are normalized through strict bounded schemas
and routed into durable sessions by `GitHubEventRouter`. Event input is strict
JSON (fixture or host-received HTTP payload) with bounded delivery id,
repository `owner/name`, actor, thread (`issue`/`pull_request` number), action,
title/body/optional comment/review metadata and ISO timestamp:

```json
{
  "deliveryId": "delivery-1",
  "event": "issue_comment",
  "action": "created",
  "repository": "atypica/smith",
  "actor": "alice",
  "thread": { "kind": "issue", "number": 12 },
  "commentId": "9001",
  "body": "Please revise the plan toward a smaller fix.",
  "createdAt": "2026-12-19T12:00:00.000Z"
}
```

Supported raw event names are `issues`, `issue_comment`, `mention`,
`pull_request_review` and `pull_request_review_comment`; normalization maps
them to bounded `issue`, `comment`, `mention` or `pull_request_review` events
with a stable thread key (`owner/repo#issue:12` or
`owner/repo#pull_request:7`). Malformed, unknown, inconsistent or oversized
events fail closed with `INVALID_GITHUB_EVENT`.

`GitHubEventRouter` takes a `SessionHarness` and host-owned `GitHubEventPolicy`:
`allowedRepositories`, `allowedActors`, optional `mentionHandles` (required for
`mention` events and matched as an exact `@handle` audience with login/word
boundaries), an optional `authorize(event)` hook and
`resolveRepository(repository)` mapping a GitHub repo to a trusted local
checkout path. Allowlists default to empty, so unconfigured policy denies
everything. `resolveRepository` is required whenever a new session must start
for an unmapped/failed/stopped thread; it may be omitted only when the host
guarantees every accepted event already has a valid thread mapping. When
provided it is called before state mutation and the state directory is checked
outside the resolved repository. Unauthorized actors, out-of-allowlist
repositories, non-addressed mentions, hook failures and missing mappings fail
closed with `EVENT_DENIED` before any model call or session mutation. Delivery
ids and thread mappings are durable in `<state-dir>/github/state.json` under
private locks and strict persistence schemas (bounded to 128 deliveries and
128 thread mappings; no eviction). Identical replay of a completed delivery
returns the existing session with `duplicate: true` without running the model;
reusing a delivery id with different content fails with
`EVENT_DELIVERY_CONFLICT`, concurrent in-progress deliveries fail with
`EVENT_IN_PROGRESS`, failed deliveries stay failed (`EVENT_FAILED`), full state
fails with `EVENT_STATE_FULL` and corrupt state fails with
`EVENT_STATE_CORRUPT`.

Routing follows the same session rather than fixed event pipelines. Event
messages are framed with the 4,000-character steering limit (the tightest
delivery bound) and clipped with `[truncated]` so any valid bounded event can
be started, answered or steered safely:

- a thread with no active mapping starts a new durable session with source
  `github`, bounded `github.*` metadata and the event text framed as untrusted
  data;
- an answer/comment for a `waiting_for_answer` session resumes it through
  `respond` with pending-question context;
- an event for a `running` or `waiting_for_approval` session queues bounded
  steering (drained at the next turn boundary), and one for a `blocked` or
  `done` session resumes/continues that same session with prior history;
- a mapping whose session is `failed`/`stopped` is replaced by a fresh session
  when a new event arrives; separate threads always start separate sessions.

Read-only GitHub context is exposed through host-supplied adapters and the
normal tool registry/policy path. `GitHubContextProvider` enforces an
`allowedRepositories` allowlist (default empty/fail closed), validates adapter
outputs strictly and returns bounded framed `<github_context>` text that
explicitly treats issue/PR/comment/repo text as untrusted data, neutralizes
angle-bracket delimiters and clips oversized output with `[truncated]` (12,000
characters / 512 KiB HTTP response / 32 comments / 10,000-character event text
/ 32,000-character context body limits; `maxOutputChars` can be lowered to
512). `createGitHubContextToolProvider(provider)` registers four read-only
tools for `ToolRegistry`: `github_issue`, `github_pull_request`,
`github_comments` and `github_repo_ref`. Existing capability policies
(`allowedTools`/`deniedTools`/`maxOutputBytes`) and audit events still apply.

`GitHubFixtureContextAdapter` loads a strict versioned bounded JSON fixture
(`issues`, `pullRequests`, `comments`, `refs`) for deterministic offline tests
and dry runs. `GitHubHttpContextAdapter` is the opt-in live read-only adapter:
it requires HTTPS, sends host-held credentials only in the request
`Authorization` header (never prompts, tool input, outputs or errors), bounds
each response and timeout, supports mocked `fetch` in offline tests and
redacts the host token from fetched text, identifiers, PR base/head refs,
commit fields and normalized errors (failing closed if a token appears in a
hash-like commit SHA or PR ref). It has no write methods. Real-network live reads are never part of `mise run test`/CI; hosts
that opt in wire a token source and allowlist explicitly:

```ts
const adapter = new GitHubHttpContextAdapter({
  token: () => process.env.GITHUB_TOKEN,
  allowedRepositories: ["atypica/smith"],
});
const context = new GitHubContextProvider({
  adapter,
  allowedRepositories: ["atypica/smith"],
});
const tools = new ToolRegistry([createGitHubContextToolProvider(context)]);
```

GitHub remote writes, approval-gated reply/branch/PR/split/label actions and
token scope documentation remain P1.4 work; P1.3 covers read-only context and
session continuation only. Known deferred gaps (route-state compaction/stale
in-progress reservations, no authenticated webhook receiver) are tracked in
[docs/followups.md](docs/followups.md).

## GitHub host actions (P1.4)

`createGitHubHostActions(options)` builds an approval-gated host-action
coordinator for the validated GitHub write catalog: `github.comment`,
`github.create_draft_pr`, `github.update_pr`, `github.create_split_issues`,
`github.update_labels` and `github.update_status`. Payloads are strict bounded
JSON (8 KiB global; per-field body/title/label/item/branch/commit limits);
unknown actions, malformed payloads, out-of-allowlist repositories and
disallowed actions/actors fail closed before any adapter call. `allowedActors`
is case-insensitive; if omitted, an optional `authorize(context)` hook must
allow the approving actor (it is called with `actor: undefined` when the agent
requests an action and with the deciding actor at approval time). The default
`dryRun` is `true`, so approved actions record `dry_run` results without
calling the write adapter; set `dryRun: false` only for explicit fixture or
opt-in live writes. Replays use the existing P1.2 approval/ledger semantics
(idempotent for the same decision/actor; cap 32 entries; failed entries are not
auto-retried).

Code-changing actions (`github.create_draft_pr` and `github.update_pr` with
`pushChanges: true`) run the host-owned code gate before the write adapter:
a configured environment with non-setup check groups on the session's bounded
disposable workspace (the harness environment config is forwarded to the
coordinator; an explicit option can override it), passing checks, non-truncated
workspace status/diff capture with at least one change, protected-path checks
(default `.github/**`, env/key/secret paths plus host `protectedPaths` and
`isProtectedPath`) and secret-diff scanning (built-in token/private-key patterns
plus optional `secretScanner`). Blocked gates record bounded evidence
(check names/exit codes, changed-file count, dirty/truncated flags and diff
SHA-256 only) as failed/dry-run results and block the session with no write
adapter call. Metadata-only PR updates, comments, split issues, labels and
status actions do not run the code gate.

`GitHubFixtureActionAdapter` records validated/gated adapter inputs and returns
deterministic outputs (with an optional failure handler). The opt-in
`GitHubHttpActionAdapter` uses HTTPS and a host-held token only in the
`Authorization` header, bounds responses/timeouts, maps rate-limit/permission/
not-found/rejected/malformed responses to safe failure codes, redacts echoed
tokens from outputs/errors/PR refs/commit SHAs, and uploads bounded workspace
changes (max 100 files, 256,000 bytes per file, 1,000,000 bytes total) through the GitHub Git
Data API for branch + draft PR creation or PR code pushes. There is no merge
or auto-approval path. Full action payloads, validations, scopes and deferred
multi-call atomicity notes are in
[docs/github-integration.md](docs/github-integration.md); deferred items are
tracked as FUP-7/FUP-11 in [docs/followups.md](docs/followups.md).

## State, secrets and generated files

Persistent Smith session state uses a configurable private host state directory:
`--state-dir` overrides `SMITH_STATE_DIR`, which overrides
`$XDG_STATE_HOME/smith` (falling back to `~/.local/state/smith`). The state
directory must be outside the target repository; the runner rejects one inside
the checkout. Sessions are atomic, bounded, schema-validated records under
`<state-dir>/sessions/<session-id>.json` with private permissions; tests and
local fixtures use temporary directories. Do not commit session state, generated
output, `.env` files or credentials. `node_modules/`, `dist/`, coverage output
and environment files are gitignored.

## Definition of done

A change is ready to merge when:

- [ ] `mise run check` passes.
- [ ] New or changed public API has JSDoc.
- [ ] Behaviour changes have offline tests; affected docs/guides are updated.
- [ ] No credentials, `.env` files, generated secrets, machine-specific paths,
      customer/private repository names or private data are in the diff.
- [ ] Security-sensitive behaviour is documented when the relevant
      `SECURITY.md`/threat-model docs exist; update them when boundaries change.
- [ ] Deferred findings are fixed or persisted in `docs/followups.md` or a
      tracked issue with the location named (see `AGENTS.md`).
- [ ] Independent review completed and an explicit `approve` verdict recorded on
      the PR (see `AGENTS.md`).

## Comment rule

Do not add comments in `src/` — the only exception is JSDoc on exported/public
symbols.

## PR flow

- Keep PRs small and focused on a single logical change that can be reviewed and
  merged on its own. For large work, break it into phases and land one phase per
  PR; prefer iterative delivery over a single big-bang change. See `AGENTS.md`.
- Every PR, including tiny test-only or docs-only changes, needs an independent
  reviewer verdict before merge; CI is verification, not review. Address
  findings and request a fresh re-review of fixes.
- PRs are **squash-merged** into `main`.
- Use the PR template checklist and fill in the summary.
