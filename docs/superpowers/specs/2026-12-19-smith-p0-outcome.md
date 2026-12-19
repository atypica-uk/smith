# Smith P0 outcome and acceptance evidence

**Date:** 2026-12-19

**Status:** P0.5 complete (P0.6 evaluation seed remaining)

This dated record updates the P0 design/plan status without rewriting their
dated history ([P0 design](2026-12-18-smith-poc-design.md),
[P0 plan](../plans/2026-12-18-smith-p0-plan.md)).

## Slice outcomes

| Slice | Issue | Outcome |
| --- | --- | --- |
| P0.1 scaffold | [#11](https://github.com/atypica-uk/smith/issues/11) | TypeScript/pnpm/mise scaffold, CLI boundary, offline checks, CI, contribution guide and PR template. |
| P0.2 durable sessions | [#12](https://github.com/atypica-uk/smith/issues/12) | Strict host contracts, atomic bounded session store, narrow runtime seam, scripted double, question wait/resume and lifecycle CLI. |
| P0.3 skills/tools | [#13](https://github.com/atypica-uk/smith/issues/13) | Built-in/custom markdown skill registry, JSON-Schema tool/provider registry, workspace-confined repo tools, capability policy, output bounds and audit hooks. |
| P0.4 environment/actions | [#14](https://github.com/atypica-uk/smith/issues/14) | Host-supplied environment config, bounded argv execution, disposable workspace copies (no source `.git`), checks, diff/status capture, dry-run publish/split results, bounded repair feedback, explicit workspace cleanup. |
| P0.5 Foundry integration | [#15](https://github.com/atypica-uk/smith/issues/15) | `FoundryAgentRuntime` model/budget config, per-turn Foundry config/custom tools/skills via Code Mode, bounded prompts, structured turn envelopes, scripted Foundry double and opt-in live smoke. |
| P0.6 evaluation seed | [#16](https://github.com/atypica-uk/smith/issues/16) | Open; seed scenario corpus/metrics/baseline follow this outcome. |

## Fixture and scenario layout

Deterministic tests use temporary fixture repositories with a dependency-free
Node check (`check.mjs`, `src/value.mjs` and `README.md` in the Foundry
acceptance test) plus a scripted Foundry engine factory
(`test/foundry-double.ts`) injected through the real `FoundryAgentRuntime`
boundary. The same `SessionHarness`, registries, check gate, workspace copy,
action handling and audit run in each scenario:

- free-form question -> read tool + grounded answer, no action results/code
  gate;
- investigation -> `skill_read` + glob/grep/read evidence, no code gate;
- small change -> write/edit + `publish_change`, first check failure triggers a
  host `repair_feedback` turn, second check passes, ready dry-run result with
  check evidence and a bounded diff (`README.md` only), original fixture
  unchanged;
- clarification -> pending question waits, follow-up resumes with prior bounded
  history and pending-question context, completes without a code gate.

The opt-in live smoke (`scripts/live-smoke.mjs`, `SMITH_LIVE=1`, not run in
CI/default tests) builds the same kind of temporary fixture repository, runs a
real model through Foundry in `change`, `question` or `investigation` mode, and
prints a bounded local dry-run JSON summary. Local Ollama tool-calling runs were
verified for the question and change paths (the change path produced a
`publish_change` ready result with check output and `LIVE_SMOKE.txt` diff while
leaving the original fixture unchanged); hosted-provider runs depend on the
operator's host credentials. No GitHub or APM writes occur.

## Bounds and failure behavior

- Session/model turns, history messages/chars, prompt/system chars, tool input
  and output bytes, check output, diff/status bytes, action results and repair
  attempts are bounded; all over-limit or malformed inputs fail closed with
  explicit safe errors.
- Foundry run budgets bound model turns/tokens/cost/duration; structured
  envelopes get bounded output repair; engine failures map to safe adapter
  errors and sessions cannot stick `running` on workspace/action failures.
- Embedded Foundry mode remains a trusted-fixture boundary, not a sandbox.
  Isolated execution and brokered-tool migration for untrusted repositories
  remain tracked in #9/#247 and `docs/followups.md`.

## Deferred work

- P0.6 (#16): evaluation scenario corpus, metrics and baselines.
- `docs/followups.md`: FUP-2 (grep regex time bound), FUP-3 (confinement/hard
  links), FUP-4 (workspace retention cleanup and CLI environment/model flags),
  FUP-5 (isolated-mode brokered tools/per-turn capability migration).
- Later phases: GitHub interaction/write-back (#4), APM context plugins
  (foundry-plugins #26) and exception triage (#6).
