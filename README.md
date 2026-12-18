# Smith

Engineering task agent built on Foundry.

Smith is intended to perform engineering work in the context of a repository:
feature requests, bug fixes, maintenance and exception/incident triage. The
initial entry point is a GitHub issue; later phases add operational context
from APM/observability tooling (New Relic, Honeybadger, Datadog, ...).

**Status:** planning and initial POC. See the collective parent issue for
fundamentals, milestones and linked work across Foundry, Assay,
foundry-plugins and Smith:

- [Smith fundamentals and collective roadmap](https://github.com/atypica-uk/smith/issues/1)

## Planned shape

- **Foundry** provides agents, declarative workflows, named model sets,
  per-turn capabilities, budgets, isolated execution, command gates and
  repo-state artifacts.
- A shared **host application kit** provides reusable config/credential,
  plugin/repository lifecycle, host context, policy/audit and integration
  adapter mechanics.
- **Smith** owns task/result contracts, engineering workflows (plan →
  implement/diagnose → host verification → bounded repair), GitHub issue input
  and approval-gated write-back, an evaluation corpus, and later APM-informed
  exception triage.

No code or supported configuration exists yet; the roadmap issue tracks the
workstreams and their repositories. Contributions and agent changes follow
[AGENTS.md](AGENTS.md) (small phased PRs, independent review and tracked
follow-ups); known gaps live in [docs/followups.md](docs/followups.md).
