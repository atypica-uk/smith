# Smith

Engineering task agent built on Foundry.

Smith is intended to perform engineering work in the context of a repository:
feature requests, bug fixes, maintenance and exception/incident triage. The
initial entry point is a GitHub issue; later phases add operational context
from APM/observability tooling (New Relic, Honeybadger, Datadog, ...).

**Status:** P0.4 repository environment and dry-run action harness. The CLI
supports local dry-run `run`, `respond`, `status`, `list` and `stop` commands
backed by a JSON scripted runtime double; durable sessions store bounded,
strictly validated records under a private host state directory. Built-in
markdown skills are discoverable/read on demand, and a host-owned tool registry
exposes scoped, workspace-confined repository tools (`read`, `glob`, `grep`,
`edit`, `write`) through per-session capability policy and audit hooks.
Host-supplied environment configs prepare private disposable workspace copies
(excluding source `.git`, with a clean Git baseline), run configured argv checks
for `publish_change` requests, capture bounded diff/status evidence, record
dry-run ready/blocked action results and feed bounded failure output back for a
configured repair attempt. Real Foundry models/tools, live runner smoke and
remote integrations arrive in later P0/later phases. See the collective parent
issue for fundamentals, milestones and linked work across Foundry, Assay,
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
no models, credentials or network access are required. The P0.2 CLI uses a
JSON scripted turn fixture for the runtime double; see
[CONTRIBUTING.md](CONTRIBUTING.md#cli-p02) for commands and the fixture format.

Contributions and agent changes follow [AGENTS.md](AGENTS.md) (small phased PRs,
independent review and tracked follow-ups); known gaps live in
[docs/followups.md](docs/followups.md).
