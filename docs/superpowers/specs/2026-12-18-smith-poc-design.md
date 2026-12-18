# Smith P0 design: flexible dry-run walking skeleton

**Date:** 2026-12-18

**Status:** P0 design record

**Related:** [Smith roadmap #1](https://github.com/atypica-uk/smith/issues/1),
[POC #2](https://github.com/atypica-uk/smith/issues/2),
[task sessions #3](https://github.com/atypica-uk/smith/issues/3),
[dynamic skills/tools #8](https://github.com/atypica-uk/smith/issues/8),
[environment/actions #9](https://github.com/atypica-uk/smith/issues/9)

## Purpose

P0 proves a thin end-to-end vertical slice of Smith as a flexible,
repository-grounded task agent on Foundry:

- a free-form local request plus a repository checkout starts or continues a
  durable task session;
- Smith chooses its own path — answer, ask a question, investigate, propose a
  plan/split, edit within a disposable workspace, or hand back;
- skills and scoped tools are available dynamically rather than selected by a
  fixed per-event pipeline;
- if Smith requests publishing a change, the host runs configured checks,
  captures repository state and produces a dry-run result; read-only answers and
  investigations do not traverse code gates;
- all output is local. P0 performs no GitHub, APM or other remote writes.

The design reuses Foundry's agent/tool loop, tool descriptors, model policy,
budgets, per-turn capabilities and command/repository-state mechanics. It does
not introduce a Smith-specific agent runtime or force Smith's behavior into a
declarative stage graph.

## Non-goals

- Required issue templates, spec issues or natural-language output schemas.
- Separate modes or agent pipelines per task shape or event source.
- Live GitHub intake/actions, APM tools or operational triage.
- Autonomous merge, remote writes, arbitrary shell/browser tools for the agent
  or arbitrary plugin/package loading from repository/PR config.
- Untrusted-repository isolation. P0 runs in Foundry embedded mode against a
  trusted local fixture checkout copied to a disposable workspace. Embedded
  mode is not a sandbox; isolated execution for untrusted repositories is a
  later prerequisite in #9.
- A shared host kit extraction ([Foundry #247](https://github.com/atypica-uk/foundry/issues/247))
  or Assay refactor ([Assay #59](https://github.com/atypica-uk/assay/issues/59)).
  P0 keeps host mechanics behind small interfaces so those can be informed by
  the working slice.

## Walking-skeleton architecture

```
CLI / local request
        |
        v
Smith session harness  <---- state dir (bounded session + audit records)
  - status, follow-up, question wait/resume, stop
  - skill registry + tool registry + capability policy
  - disposable workspace + host-supplied environment config
  - action envelope: dry-run validation, checks, diff capture
        |
        v
Foundry agent/tool loop (real runtime; scripted turn double in tests)
  - free-form final response
  - host tools: skills, bounded repo read/edit, ask_user, request_action
```

### Task sessions and the host boundary

A request is free-form text with context links/metadata. The host does not
validate it against an issue or specification template. A follow-up message
continues the same session with bounded prior context.

Strict schemas apply only to host boundaries:

- **Request record:** free-form text, source (`local`/fixture), bounded metadata
  and repository reference; oversized input fails clearly.
- **Session record:** id, timestamps, status (`running`, `waiting_for_answer`,
  `done`, `failed`, `stopped`), turn count, bounded message/tool/audit summary,
  pending-question reference, outcome/action links and usage metadata. Raw text
  is stored only in the private state dir and bounded; no environment dumps,
  credentials or host absolute paths in persisted records where avoidable.
- **Turn outcome:** the agent's final message is free-form. Structured facts come
  from host tool calls: `ask_user` records a pending question and moves the
  session to `waiting_for_answer`; `request_action` records an action request.
  A scripted test double emits the same turn-level records without imposing a
  fixed stage sequence.
- **Question/follow-up:** a reply to a waiting session supplies the answer,
  resumes the agent loop with bounded context and can be steered in any
  direction. Stop/status are host operations.
- **Session store:** filesystem directory selected by state-dir configuration
  (default private user state dir, never inside the target repository),
  atomic writes, per-session isolation, bounded history and explicit not-found/
  corrupt-state errors. P0 keeps one process-local runner per session.

### Dynamic skills and scoped tools

Skills are plain markdown guidance directories with stable ids, names and short
descriptions. P0 ships a small built-in set (for example investigation,
proposing a change, handling ambiguity/splits and concise responses) and exposes
a skill catalog plus bounded skill read to the agent. The agent chooses what is
relevant; loading a skill is guidance, not a workflow gate. The format remains
compatible with Foundry skill directories for later runtime mounting.

Tools come from a registry with definitions, input schemas, scopes and bounded
results:

- bounded repository read/list/glob/grep and workspace-confined edit/write;
- no agent shell tool in P0; host commands run only through the environment/
  action harness;
- `ask_user` and `request_action` host tools;
- capability policy per session/policy (for example allow/deny a tool or
  read/write scope), least-privilege defaults, explicit denial errors, path and
  symlink confinement, output caps and audit records.

P0 uses Foundry `defineTool` descriptors in embedded mode. The registry keeps a
provider seam so later GitHub, APM and brokered-plugin tools can register without
changing session behavior. Built-in skills are trusted; repository-provided
text is untrusted data and never grants capabilities or loads code.

### Repository workspace and environment harness

P0 runs against a trusted local fixture repository. The host copies the checkout
into a host-owned disposable temporary workspace outside the target repository
and separate from persistent session/state storage (configurable workspace root,
private per-run temp directory by default; creates or uses a clean Git baseline
as needed) and leaves the original checkout untouched. Workspace cleanup or
retention is explicit; changes and repository state are captured by the host
from the workspace, and model claims of edits or test success are not trusted.

Configured commands are host-supplied (for example a fixture environment config
path passed to the runner), not implicitly executed from files inside the target
repository. The versioned schema names commands with executable/argument arrays,
optional relative cwd and bounded timeout; no shell interpolation. Commands are
run with timeout, output caps and structured exit/signal/truncation results.
Repository-declared discovery/validation and isolated execution for real
repositories belong to #9.

P0 requires no separate remote fixture repository: deterministic fixtures live
in the Smith repository and may be copied for the opt-in live smoke. A private
remote test bed can be created when GitHub interaction work (#4) needs it.

### Host-owned dry-run actions

The agent requests actions through `request_action`; it never writes remotely
and never supplies a self-certified patch as the source of truth.

P0 action kinds:

- **`publish_change`:** host validates the request, runs the configured test/
  check commands in the workspace (when configured), captures changed files,
  status and bounded diff, and records a dry-run action result (`ready` or
  `blocked`) with evidence. On failure, bounded failure output is returned to
  the agent within the allowed action-attempt limit so it may repair and
  request again; exceeding the limit or missing checks finalizes as blocked.
- **`propose_split`:** host validates and records a structured plan/proposal for
  separate work items without running code gates or creating remote issues.
- Unknown, malformed or oversized action requests fail closed with a clear
  result and audit entry.

Checks attach to requested actions rather than every task. An answer or
investigation that requests no change action runs no code gate. P0 action results
are explicitly marked dry-run and contain no remote identifiers.

### Agent runtime seam and determinism

The session harness calls a single narrow runtime adapter for a turn: inputs
include the bounded request/context, workspace, available skill catalog and
scoped tools; outputs are the free-form final message plus host tool calls
recorded through the harness. The real adapter configures Foundry agents/tools,
model policy/model sets, skills and budgets. Tests inject a scripted adapter that
drives tool calls and outcomes deterministically with no model or network.

Tests assert outcomes, host state and invariants (files changed, checks run or
not, action result, session status, bounds) rather than a fixed sequence of
agent stages. Optional live-model smoke is opt-in, uses a real provider only for
model calls and still performs no remote writes.

## Bounds and failure behavior

- Bound request/history size, tool input/output, files read, diff capture,
  command output/timeout, turns, action attempts, tokens and cost. Over-limit
  operations fail clearly or truncate with visible markers rather than looping.
- Malformed model/tool output, invalid tool input, path escapes, unsupported
  actions and corrupt session records fail closed and never silently succeed or
  corrupt an existing session.
- Secrets (provider credentials, tokens) stay in host environment/config and are
  not written to prompts, session records, tool output or diffs. Provider config
  uses host-held environment references.

## P0 acceptance shape

Through the same session/skill/tool/action harness, fixture requests cover at
least:

1. a free-form question -> grounded answer, no code gate;
2. an investigation/diagnosis -> repository-grounded evidence, no change action;
3. a small code change -> workspace edit, host tests and diff capture, dry-run
   `publish_change` proposal;
4. a clarifying-question wait/resume path or an oversized/split proposal path.

The offline suite also proves malformed output/actions fail closed, read-only
requests perform no edit gate, a failed check can be repaired once within bounds,
and the source fixture checkout is unchanged. One documented opt-in live smoke
produces local dry-run output only.
