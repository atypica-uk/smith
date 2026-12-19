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

The P0.2 CLI is a local dry-run walking skeleton. It accepts a free-form request
text (no issue template) plus a local repository path and drives it through a
JSON scripted runtime double; no real model or repository tools are invoked
yet. A script file is a JSON array of turn envelopes indexed by turn number:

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
