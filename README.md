# Smith

Engineering task agent built on Foundry.

Smith is intended to perform engineering work in the context of a repository:
feature requests, bug fixes, maintenance and exception/incident triage. The
initial entry point is a GitHub issue; later phases add operational context
from APM/observability tooling (New Relic, Honeybadger, Datadog, ...).

**Status:** P0 flexible dry-run vertical slice and P1 living interactions
complete: live local CLI, generic approvals/idempotency/steering, GitHub event
normalization/continuation, bounded read-only GitHub context tools, approval-
gated GitHub host actions with code gates, and the deterministic P0+P1
evaluation corpus/baseline. P1 keeps dry-run/approval defaults and has no
autonomous merge; APM/observability context and exception triage are next
(P2). See [docs/github-integration.md](docs/github-integration.md) and
[docs/evaluation.md](docs/evaluation.md) for integration and evaluation
guidance. The harness includes a real `FoundryAgentRuntime`
(model policy/budget config, custom Smith tools plus skill loading via Code
Mode, bounded prompt/history, structured turn envelopes) alongside the
deterministic scripted runtime double used in offline tests. The CLI supports
local dry-run `run`, `respond`, `status`, `list` and `stop` commands; `run` and
`respond` support scripted mode and an opt-in live Foundry mode with explicit
environment, workspace, model and write-policy flags (real model calls stay
opt-in). Durable sessions store bounded, strictly validated records under a
private host state directory. Built-in markdown skills, a host-owned
workspace-confined tool registry, capability policy/audit, disposable fixture
workspaces, configured checks, diff capture, dry-run action results, bounded
repair feedback and the P0 evaluation seed (property-based scenario corpus,
deterministic replay/metrics and privacy-safe baseline) are in place. An
opt-in live smoke exercises a real local/remote model locally with no
GitHub/APM writes. Later GitHub/APM integrations and broader evaluation remain
tracked on the parent issue. See the collective parent issue
for fundamentals, milestones and linked work across Foundry, Assay,
foundry-plugins and Smith:

- [Smith fundamentals and collective roadmap](https://github.com/atypica-uk/smith/issues/1)

## Planned shape

- **Foundry** provides agents, declarative workflows, named model sets,
  per-turn capabilities, budgets, isolated execution, command gates and
  repo-state artifacts.
- A shared **host application kit** provides reusable config/credential,
  plugin/repository lifecycle, host context, policy/audit and integration
  adapter mechanics.
- **Smith** owns durable, free-form task sessions and conversation, dynamically
  loaded skills and scoped tools, flexible outcomes (answer, investigate, ask,
  propose a split, edit/test or hand back), GitHub interaction surfaces and
  approval-gated host actions, an outcome/action/safety evaluation harness, and
  later APM-informed exception triage. Work shapes are not forced into a fixed
  issue template or a single staged workflow; the host harness supplies trust,
  repo environment/checks, action approval/audit and bounded execution.

## Development

Setup, checks and contribution flow are documented in
[CONTRIBUTING.md](CONTRIBUTING.md). Offline checks run with `mise run check`;
no models, credentials or network access are required. The CLI uses a JSON
scripted turn fixture for the offline runtime double and supports opt-in live
Foundry dry runs (`--live`); see
[CONTRIBUTING.md](CONTRIBUTING.md#cli-p02) for commands, live flags and the
fixture format.
The deterministic evaluation corpus runs in `mise run test` and via
`mise run evaluate-p0` (P0 subset) / `mise run evaluate-p1` (full P0+P1); see
[docs/evaluation.md](docs/evaluation.md). The
opt-in real-model smoke is `SMITH_LIVE=1 mise run live-smoke` (see
[CONTRIBUTING.md](CONTRIBUTING.md) and `.env.example`). P0/P1 implementation evidence is recorded in the dated
[P0 outcome](docs/superpowers/specs/2026-12-19-smith-p0-outcome.md),
[P0.6 evaluation outcome](docs/superpowers/specs/2026-12-19-smith-p0.6-evaluation-outcome.md)
and [P1 outcome](docs/superpowers/specs/2026-12-19-smith-p1-outcome.md)
records.

Contributions and agent changes follow [AGENTS.md](AGENTS.md) (small phased PRs,
independent review and tracked follow-ups); known gaps live in
[docs/followups.md](docs/followups.md).
