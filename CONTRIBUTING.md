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
