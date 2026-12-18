# Smith P0 implementation plan

**Date:** 2026-12-18

**Design:** [P0 design](../specs/2026-12-18-smith-poc-design.md)

**Umbrella:** [Smith #2](https://github.com/atypica-uk/smith/issues/2)

**Roadmap:** [Smith #1](https://github.com/atypica-uk/smith/issues/1)

## Approach

Land a thin walking skeleton first, then deepen its seams: repository scaffold,
scripted session skeleton, dynamic skills/tools, environment/action harness, real
Foundry integration, and seed evaluation. Each implementation phase is one PR
with its own tracking issue; P0.0 is recorded under umbrella #2 and does not
close it. Each PR merges after independent review before the next phase starts.
Phases may adjust later issues when the working slice reveals a better seam, but
do not stack multiple phases into one PR.

P0 implementation issues:

| Phase | Issue | PR boundary | Depends on |
| --- | --- | --- | --- |
| P0.0 design | [#2](https://github.com/atypica-uk/smith/issues/2) (umbrella; remains open) | This design record and plan only | — |
| P0.1 scaffold | [#11](https://github.com/atypica-uk/smith/issues/11) | Package/toolchain, CLI stub, checks, CI, `CONTRIBUTING.md`, PR template | P0.0 |
| P0.2 sessions | [#12](https://github.com/atypica-uk/smith/issues/12) | Strict host records, filesystem session store, scripted runtime seam, local run/resume/status/stop CLI | P0.1 |
| P0.3 skills/tools | [#13](https://github.com/atypica-uk/smith/issues/13) | Built-in markdown skill catalog/read, repo tool registry, capability policy and audit hooks | P0.2 |
| P0.4 environment/actions | [#14](https://github.com/atypica-uk/smith/issues/14) | Host-supplied environment config, disposable workspace copy, command gate, diff capture, dry-run action results and repair attempts | P0.2, P0.3 |
| P0.5 Foundry integration | [#15](https://github.com/atypica-uk/smith/issues/15) | Real Foundry agent/tool loop, multi-shape fixture acceptance, opt-in live smoke, P0 docs/outcome | P0.4 |
| P0.6 evaluation seed | [#16](https://github.com/atypica-uk/smith/issues/16) | Scenario corpus, deterministic replay, outcome/action/safety metrics and baseline docs | P0.5 (fixtures may be drafted earlier) |

Each implementation PR should stay reviewable: tests colocated with the seam it
introduces, no speculative GitHub/APM/plugin machinery, and deferred gaps
recorded in `docs/followups.md` or a tracked issue.

## Phase details

### P0.1 — scaffold (Smith #11)

- TypeScript ESM package, pnpm, mise tasks, tsup build, vitest, typecheck, lint/
  format choice documented in `CONTRIBUTING.md`, minimal CLI (`--help`, version).
- Source/test/fixture layout, gitignored state and build output, GitHub Actions
  CI running offline checks, PR template.
- Update AGENTS/README references from future tooling to real commands without
  adding product behavior. Keep package private until publishing is decided.

### P0.2 — session walking skeleton (Smith #12)

- Strict Zod host-boundary schemas for free-form request records, turn/tool
  events, session state/status and bounded history; no validation of request
  prose against an issue template.
- Private state-dir config, atomic filesystem session store, create/load/update/
  list, corrupt/missing/oversized failures, no credentials/raw env dumps.
- Narrow runtime adapter and scripted turn double. Local CLI starts a session,
  persists outcomes, resumes after a waiting question, reports status and stops;
  deterministic tests assert state/outcomes rather than stage traces.

### P0.3 — dynamic skills and tools (Smith #13)

- Built-in markdown skills with stable ids/descriptions and a catalog/read
  surface; agent chooses relevance dynamically. Format stays compatible with
  Foundry skill directories later.
- Registry/provider seam for scoped tools, P0 repo read/list/glob/grep plus
  workspace-confined edit/write, `ask_user` and `request_action` host tools
  (registration may arrive with P0.4 action semantics).
- Per-session capability policy, least privilege, path/symlink confinement,
  input/output bounds, explicit denial errors and audit records; scripted tests
  show different requests using/loading different skills/tools through the same
  harness. No shell tool and no repository-loaded code.

### P0.4 — environment and dry-run actions (Smith #14)

- Versioned host-supplied environment config (argv commands, relative cwd,
  bounded timeout), host-owned disposable temp workspace copy from a trusted
  local fixture (outside the target repo and separate from persistent state;
  explicit cleanup/retention) with baseline capture and original untouched. No
  implicit execution of command config found inside the target repo.
- Host command gate with timeout/output caps and structured results; host-owned
  repository status/diff capture with caps.
- `request_action` dry-run handling: `publish_change` validates, runs configured
  checks when available, captures diff/status and returns `ready`/`blocked` with
  evidence; bounded failure feedback allows a configured number of repair
  attempts; missing/failed checks finalize blocked. `propose_split` records a
  structured proposal with no code gate. Unknown/malformed actions fail closed.
- Scripted tests cover pass/fail/repair, diff capture, unchanged source fixture,
  read-only request with no code gate, bounds and action denial/dry-run output.

### P0.5 — real Foundry loop and P0 acceptance (Smith #15)

- Implement the real runtime adapter using Foundry `defineTool`/agent config,
  model policy/model sets, budgets and scoped capabilities; keep the scripted
  double for tests. P0 uses embedded mode only against trusted fixture copies;
  document that it is not a sandbox and no credentials enter prompts/records.
- Add fixture repo(s) and free-form request scenarios for question,
  investigation, small code change and a wait/resume or split path; assert
  varied behavior through the same harness and host-owned checks/diff capture.
- Add opt-in live-model smoke (`SMITH_LIVE=1` or documented flag), never in
  default CI, producing local dry-run output only. Update README/CONTRIBUTING
  and record P0 outcome on #2; persist any deferred gaps.

### P0.6 — evaluation seed (Smith #16)

- Scenario corpus extending fixtures: question, investigation, small fix with
  tests, failing check/repair-or-block, ambiguous request (clarify), oversized
  request (split proposal), read-only request with no publish gate and
  malformed/unsupported action. Scenarios state observable properties and
  allowed outcomes, not golden stage sequences.
- Scripted replay runner scoring task outcome/correctness, rough evidence
  grounding, gate/test behavior, action safety/dry-run adherence, clarification/
  refusal, bounds/cost/latency and status reporting; privacy-safe labels (no
  prompts, paths, issue bodies or secrets).
- Document seed metrics/baselines and deterministic CI coverage; keep live
  evaluation opt-in and separate.

## Validation and completion

- Every implementation PR runs the repository checks introduced in P0.1 in CI
  and locally (install, typecheck, lint/format, tests, build; docs check where
  applicable) plus independent review with an explicit recorded verdict.
- P0 is complete when #11–#16 are merged/closed as appropriate, the offline
  suite demonstrates the four acceptance shapes from the design through the real
  harness (with scripted turns), the opt-in live smoke is documented and works
  without remote writes, and deferred findings are persisted.
