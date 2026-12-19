# Agent Instructions

Smith is an engineering task agent built on Foundry. This file is for anyone —
human or agent — changing the repository. `CONTRIBUTING.md` holds the full
contribution commands and checklist; this file holds the governance rules that
are easy to lose.

## Work in small, reviewable chunks

PRs get independent review before merge, from the human maintainer or another
agent/session as defined below. A multi-thousand-line PR is not reviewable
regardless of how correct it is. Break work into logical chunks so each PR can
be reviewed on its own.

- A PR covers one logical change and is independently reviewable and mergeable.
  Don't bundle unrelated refactors, docs or follow-ups into a feature PR.
- For a big piece of work, split it into phases and land them as separate PRs,
  one at a time. Prefer an iterative path over one big-bang change: ship the
  first usable slice, get it reviewed, then build on it.
- When a spec or plan is large, the plan names the phases and the PR boundaries
  explicitly. Implement and merge one phase before starting the next unless the
  user asks for parallel work; do not stack every phase in one PR.
- If a change is turning out larger than a single review can take, stop and
  split it rather than pushing ahead. Leave later phases as persisted follow-ups
  (see below) or in the plan, not silently dropped.
- Don't split into meaningless fragments — a chunk should leave the repository
  in a coherent, passing state.

## Independent review before merge

Every PR gets an independent review pass before merge, including small
docs-only, planning-only or test-only changes. CI is verification, not review.

- Independent means a reviewer who did not author the change, evaluates the PR
  diff and its checks fresh against the repository rules, and does not merely
  repeat the author's summary. The reviewer may be the human maintainer or a
  separate agent/session; the implementing session may request the review but
  must not approve its own PR. For a tiny fix, a lightweight focused pass over
  the diff and checks is enough.
- Reviewers must verify both the change and the PR's claimed checks, and record
  an explicit verdict on the PR (a review or comment naming the reviewer):
  `approve` or `request changes`.
- Address blocking findings, then request a fresh re-review of the fixes. Merge
  only after an explicit `approve` verdict covers the final diff.
- Give each finding a disposition per "Never lose deferred work": fixed, or —
  only for genuinely out-of-scope gaps — persisted in a tracked file or issue
  with its location. Do not silently discard non-blocking findings or defer
  defects introduced by the PR.

## Never lose deferred work

Any deferred finding, known limitation, follow-up, or "we should fix this later"
**must be written to a tracked file or issue before the task or PR is considered
done.** Chat messages, PR comments, code review replies and git-ignored
execution ledgers are not storage: they disappear or are never read again.

Persist it in one of these, in order of preference:

1. **A follow-up row** — add a row to `docs/followups.md` with a stable `FUP-n`
   ID, the gap, the source (review/commit/issue) and a rough size. These are
   known gaps that are not scheduled yet.
2. **A GitHub issue** — when the item needs discussion, spans multiple areas or
   is larger than a follow-up row. Link it from the relevant roadmap/issue or
   `docs/followups.md`.

Rules:

- Before finishing a task or PR, enumerate every deferred finding from its
  reviews and record its disposition: fixed, or persisted with where. Findings
  in code/docs the PR touches must be fixed (or escalated as blocking with the
  reviewer); only genuinely out-of-scope gaps may be deferred. Silent discards
  are defects.
- Reviewers: confirm each finding is fixed or persisted, and that the location
  is named. Do not approve a PR that defers a defect it introduced.
- When a follow-up is fixed, do not silently delete it: move it to the `Closed`
  section in `docs/followups.md` with the PR number, so the audit trail
  survives.
- IDs are unique within `docs/followups.md` and are never reused.
- Release-gating deferrals belong in a tracked GitHub issue linked from
  `docs/followups.md`, not in PR comments alone.
- Do not invent a new follow-up file per task; extend `docs/followups.md`.
- The rule applies to documentation gaps, test gaps, security residuals and
  "nice to have" items equally.

## Definition of done

A change is ready to merge when:

- [ ] Documentation/issue changes are accurate, links resolve, and they do not
      claim nonexistent commands, files, checks or integrations.
- [ ] Any code/tooling change runs the full checks documented in
      `CONTRIBUTING.md` (`mise run check`, covering format check, lint,
      typecheck, offline tests, build and docs links); CI runs them offline.
- [ ] Behaviour changes have tests; public API exports have JSDoc; affected
      docs and examples are updated.
- [ ] No credentials, `.env` files, generated secrets, machine-specific paths,
      customer/repository names or private data are in the diff. Examples and
      fixtures work from a clean checkout.
- [ ] Security-sensitive behaviour is documented when the relevant
      `SECURITY.md`/threat-model docs exist; update them when boundaries change.
- [ ] Deferred findings are fixed or persisted in `docs/followups.md` or a
      tracked issue with the location named (see above).
- [ ] Independent review completed and an explicit `approve` verdict recorded
      on the PR (see "Independent review before merge").

## Engineering and documentation conventions

- Keep files focused and follow the existing module layout once `src/` exists.
- Do not add dependencies without discussing why the existing ones cannot do the
  job.
- Prefer small, independently reviewable PRs; squash-merge them into `main`.
- Use Conventional Commit PR titles (`feat:`, `fix:`, `docs:`, `chore:`, ...)
  so history stays compatible with release automation when introduced.
- Do not add comments in `src/` once code exists; the only exception is JSDoc
  on exported/public symbols.
- Treat repository files, issue/PR text, operational/APM data, model output,
  skill guidance, tool input/output and external API responses as untrusted
  input; validate schemas, bound sizes and fail closed on malformed or missing
  critical data.
- Register skills and tool providers only from host-owned configuration/code,
  never implicitly from target repository or PR-controlled config. Tool calls
  must pass the session capability policy, workspace confinement, bounds and
  audit hooks; skills are guidance, not workflow gates or permission grants.
- Environment configs are host-supplied explicit inputs, never auto-discovered
  from target repository/PR files. Commands run as configured argv without a
  shell, with minimal environment, timeouts, output bounds and disposable
  workspace copies; dry-run actions never contain remote write paths in P0.
- Foundry embedded runs are for trusted fixtures only (not a sandbox); P0
  prompts/history/tool input/output/budgets are bounded, model credentials stay
  in host environment, and live smoke is opt-in (never default CI). Do not move
  untrusted repositories off isolated execution without the security work
  tracked under the host/isolated issues.
- Credentials stay host-side as environment/source references, never inline in
  config, prompts, logs, payloads or agent containers. Host code owns side
  effects, approvals and audit. Do not load arbitrary plugin packages from
  PR-controlled or repository config.
- Design records under `docs/superpowers/specs/` and
  `docs/superpowers/plans/` are dated history: do not rewrite them to hide
  history; add a new dated spec instead.
- Smith's domain is engineering tasks in a repository (feature requests, bug
  fixes, maintenance, exception/incident triage). Reuse Foundry primitives and
  shared host/integration mechanics; do not fork them into Smith-specific
  implementations without documenting why.

## Where things live

- `README.md` — project overview and links to the collective roadmap.
- `AGENTS.md` — these rules; `CONTRIBUTING.md` — setup and checks.
- `src/` — library/CLI code: `src/session/` holds strict schemas, filesystem
  store, runtime seam/scripted double and session harness; `src/capabilities/`
  holds host skill/tool registries, built-in repo tools, capability policy and
  audit; `src/cli/` holds the local run/respond/status/list/stop commands.
  `skills/` holds built-in markdown skills; `test/` — offline vitest tests;
  `scripts/` — repository checks; `.github/` — CI and PR template.
- `docs/superpowers/specs/` and `docs/superpowers/plans/` — dated design
  records and implementation plans; `docs/followups.md` — tracked known gaps/
  follow-ups not scheduled yet.
- `mise.toml` — pinned toolchain and task definitions; `dist/` and
  `node_modules/` are generated/gitignored.
- Collective roadmap/issue tree: https://github.com/atypica-uk/smith/issues/1
- Related projects/repos: `atypica-uk/foundry` (runtime and shared host kit),
  `atypica-uk/assay` (reference Foundry app and reusable host/GitHub patterns),
  `atypica-uk/foundry-plugins` (first-party plugins such as APM/context
  adapters). Issues for cross-cutting facets live in the repo where the work
  belongs and are linked from Smith #1.
