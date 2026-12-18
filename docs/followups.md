# Follow-ups

Known gaps that are not scheduled yet. Add new gaps with unique `FUP-n` IDs.
When a follow-up is picked up, link its tracking issue; when it is fixed, move
it to `Closed` below with the PR number so the audit trail survives.

Release-gating deferrals belong in a tracked GitHub issue linked from this file
and from the collective roadmap (https://github.com/atypica-uk/smith/issues/1).

| ID | Gap | Source | Size |
| --- | --- | --- | --- |
| FUP-1 | The package is private and has no `main`/`types`/`exports` fields even though `src/index.ts` exports CLI/version API and tsup emits declarations; revisit when the package becomes importable or publishing is decided. | Review of PR #18 (P0.1 scaffold) | S |

## Closed

| ID | Gap | Outcome | Closed by |
| --- | --- | --- | --- |
