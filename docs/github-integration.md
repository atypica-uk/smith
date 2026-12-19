# GitHub integration

This guide covers Smith's approved, host-owned GitHub actions (P1.4), together
with the read-only event/context boundary introduced in P1.3. GitHub secrets
stay in the host environment or a host-held credential source. They never enter
prompts, session records, action payloads, tool outputs or evaluation reports.

## Safety defaults

- **No autonomous merge or auto-approval.** Smith has no merge action or merge
  endpoint. Every GitHub write pauses for an explicit host approval decision
  after the agent requests a `host_action`; `create_draft_pr` always creates a
  draft pull request and rejects a response that is not `draft: true`.
- **Dry-run by default.** `createGitHubHostActions` defaults to `dryRun: true`.
  Approval records a `dry_run` result/ledger entry and never calls the write
  adapter. Enable writes explicitly with `dryRun: false` and an adapter such as
  `GitHubFixtureActionAdapter` (tests/fixtures) or `GitHubHttpActionAdapter`
  (opt-in live GitHub API).
- **Fail closed before remote calls.** Repository/action/actor policy, payload
  schemas, approval state, the idempotency ledger and the code-change gate all
  run before the remote write adapter is called. Invalid, unauthorized, stale,
  conflicting, oversized or gate-failed actions record safe failures (`blocked`
  session unless stopped) with no remote mutation.
- **No network in default checks.** Offline tests use
  `GitHubFixtureActionAdapter` or a mocked `fetch`; live write paths are opt-in
  and never run in `mise run test` or CI.

## Supported actions and payload bounds

All actions are requested by the agent as a single `host_action` envelope:

```json
{
  "message": "Requesting an approved GitHub action.",
  "actionRequests": [
    {
      "kind": "host_action",
      "action": "github.comment",
      "summary": "Reply on issue #12",
      "payload": {
        "repository": "atypica/smith",
        "number": 12,
        "body": "I investigated the warning and have a fix ready."
      }
    }
  ]
}
```

Global payloads are bounded JSON objects (8,192 serialized bytes, depth/key
limits). Unknown fields, unknown action names, malformed repositories, blank
required text and out-of-range values fail closed (`INVALID_GITHUB_PAYLOAD` /
`ACTION_NOT_ALLOWED`). Per-field bounds:

| Action | Payload | Bound / gate |
| --- | --- | --- |
| `github.comment` | `repository`, `number`, `body` | body ≤ 6,000 chars, non-blank; **no code gate** |
| `github.create_draft_pr` | `repository`, `baseBranch`, `headBranch`, `title`, optional `body`, `commitMessage` | branch refs differ, title ≤ 512, body ≤ 6,000, commit message ≤ 1,000; **code gate required** |
| `github.update_pr` | `repository`, `number`, optional `title`/`body`, optional `pushChanges`, `commitMessage` | metadata-only title/body needs no code gate; `pushChanges: true` requires `commitMessage` and the **code gate** |
| `github.create_split_issues` | `repository`, `items[]` (`title`, `body`, optional `labels[]`) | 1–16 items, each body ≤ 6,000, labels ≤ 10; **no code gate** |
| `github.update_labels` | `repository`, `number`, optional `add[]`, optional `remove[]` | 1–10 unique labels per list, ≤ 50 chars each, no add/remove overlap, at least one list; **no code gate** |
| `github.update_status` | `repository`, `number`, `state` (`open` or `closed`) | **no code gate** |

`github.comment` uses the issue-comment endpoint and works for issue or pull
request conversation comments. `github.update_status` closes/reopens an issue
or PR as an issue; it is not a merge. `github.update_labels` removes listed
labels then adds listed labels.

## Host policy and actor/audience mapping

Configure policy on the host; allowlists default to empty (deny everything):

```ts
const actions = createGitHubHostActions({
  adapter: new GitHubHttpActionAdapter({
    token: () => process.env.GITHUB_TOKEN,
    allowedRepositories: ["atypica/smith"],
  }),
  allowedRepositories: ["atypica/smith"],
  allowedActors: ["alice", "release-bot"],
  allowedActions: [
    "github.comment",
    "github.create_draft_pr",
    "github.update_pr",
    "github.create_split_issues",
    "github.update_labels",
    "github.update_status",
  ],
  environment: trustedEnvironmentConfig,
  // optional: extra protected path globs and role/audience hook
  protectedPaths: ["infra/**"],
  authorize: ({ repository, action, actor }) => {
    if (action.startsWith("github.create_")) {
      return actor === undefined || actor === "alice";
    }
    return true;
  },
  dryRun: false,
});

const harness = new SessionHarness({ store, runtime, hostActions: actions, environment: {...} });
```

Semantics:

- `allowedRepositories` is compared against the full `owner/name` in each
  payload; `allowedActions` (optional) restricts action kinds. Empty/omitted
  repositories deny all requests.
- The optional `authorize(context)` hook runs on request creation with
  `actor: undefined` and again at approval/denial time with the deciding
  `actor`. It returns a boolean or `{ allowed, reason? }`; thrown errors,
  malformed results or denials fail closed (`AUTHORIZATION_ERROR` /
  `AUTHORIZATION_DENIED`). It receives the normalized payload, GitHub
  repository, local session repository, action, summary, session id and
  optional workspace root.
- `allowedActors` is an optional GitHub-name allowlist (case-insensitive).
  If it is omitted, an approval actor is allowed only when an `authorize` hook
  explicitly allows them; with neither, approval decisions fail closed with
  `ACTOR_NOT_ALLOWED`. A request may still pause for approval, but no actor can
  approve it.
- The code-changing gate also uses the explicit `environment` option when
  supplied, otherwise the validated environment config carried from
  `SessionHarness` for that session. Pass the same trusted config to both when
  constructing the harness so checks match workspace preparation.

Approval flow:

1. Agent emits `host_action`; schema/policy validation records
   `waiting_for_approval` with bounded `pendingApproval` and invokes no adapter.
2. `smith approve <session-id> --approval-id <id> --actor <id>` (or
   `harness.approve`) re-checks policy for that actor, claims the action with a
   persisted `in_flight` ledger entry, runs the gate (code actions), executes
   the adapter at most once and records the bounded result/evidence.
3. `smith deny ...` records a denied result without adapter execution.
   Identical replay of the same approval/denial/actor is idempotent; conflicting
   decisions, wrong actor/action or stale approvals fail closed
   (`APPROVAL_CONFLICT`). The ledger is capped at 32 entries
   (`ACTION_LEDGER_FULL`); failed/ambiguous writes remain failed and are not
   automatically retried. Replayed approvals return the recorded result without
   a second adapter call.

## Code-changing gate

`github.create_draft_pr` and `github.update_pr` with `pushChanges: true` must
pass all of the following on the session's bounded disposable workspace before
the write adapter is called:

1. A valid host environment config with at least one non-setup check command
   group and an existing session workspace (`CODE_GATE_NO_ENVIRONMENT`,
   `CODE_GATE_NO_CHECKS`, `CODE_GATE_NO_WORKSPACE`).
2. Configured checks all pass. They are run with the same bounded command
   runner as `publish_change` (argv only, timeouts, output caps). A failed
   command blocks with `CODE_GATE_CHECKS_FAILED`.
3. Workspace status/diff capture succeeds, is not truncated and contains at
   least one changed file (`CODE_GATE_CAPTURE_FAILED`,
   `CODE_GATE_WORKSPACE_TRUNCATED`, `CODE_GATE_NO_CHANGES`). Bounded evidence
   recorded in the action output/ledger contains check names/exit codes,
   changed-file count, dirty/truncated flags and a SHA-256 of the captured diff
   only — never raw diff text, file paths or stdout/stderr.
4. No changed path matches the built-in protected paths (`.github/**`,
   `**/.env`, `**/.env.*`, `**/*.pem`, `**/*.key`, `**/*.p12`,
   `**/secrets/**`, `**/CODEOWNERS`), host-supplied `protectedPaths` globs, or a
   host `isProtectedPath(path)` callback returning boolean true
   (`PROTECTED_PATH_BLOCKED`; non-boolean returns, promises or throws fail
   closed with `PROTECTED_PATH_CHECK_FAILED`). Paths containing control
   characters (including newlines) are rejected with `CODE_GATE_INVALID_PATH`.
5. The captured diff contains no built-in credential patterns (GitHub tokens,
   `github_pat_`, `sk-`, AWS keys, Slack tokens, Google API keys, private-key
   headers) and the optional host `secretScanner` callback finds nothing
   (`SECRET_SCAN_BLOCKED` / normalized host reason, `SECRET_SCAN_FAILED` on
   callback error).

Gate failures return before any remote adapter call, record `dryRun: true`
failed action/ledger results with bounded blocked evidence, and block the
session unless it was stopped. Metadata-only PR title/body updates, comments,
split issues, labels and status actions do not run the code gate.

## HTTP write adapter and workspace upload

`GitHubHttpActionAdapter` is the opt-in live write path:

- HTTPS base URL only (default `https://api.github.com`), no credentials in the
  URL; token from an explicit host string/provider function and sent only in
  the `Authorization: Bearer` header. Invalid/missing credential resolution
  fails with `GITHUB_AUTH_UNAVAILABLE` before a request.
- Every HTTP response is bounded (512 KiB) and every request has a 10 s
  timeout with redirects disabled. `429` or `403` with
  `x-ratelimit-remaining: 0` → `GITHUB_RATE_LIMITED`; `401/403` →
  `GITHUB_PERMISSION_DENIED`; `404` → `GITHUB_NOT_FOUND`; `422` →
  `GITHUB_REJECTED`; non-JSON or schema-mismatched success responses →
  `GITHUB_INVALID_RESPONSE`. Raw response bodies and tokens never enter
  errors, session records or action output; echoed tokens in content/IDs are
  redacted and a token appearing in PR refs or Git ref/commit/tree/blob SHAs
  fails closed with `GITHUB_INVALID_RESPONSE`. Missing credential resolution
  fails with `GITHUB_AUTH_UNAVAILABLE` before any request.
- `github.comment` POSTs `issues/{number}/comments`; labels use
  `issues/{number}/labels`; status PATCHes `issues/{number}`; split issues POST
  `issues` sequentially; PR metadata PATCHes `pulls/{number}`.
- `github.create_draft_pr` reads the base ref/commit, uploads changed workspace
  files as bounded Git blobs (deleted files become `sha: null` tree entries,
  max 100 files / 256 KB per file / 1 MB total), creates a tree/commit,
  creates `refs/heads/<headBranch>`, then POSTs `pulls` with `draft: true`. It
  requires a passed gate whose checks/file-count/diff SHA-256 evidence matches
  the supplied workspace, and local workspace evidence (direct calls without
  matching gate evidence fail closed with `CODE_GATE_REQUIRED`).
- `github.update_pr` with `pushChanges: true` resolves the PR head branch,
  uploads changed workspace files, advances that branch without force, then
  patches title/body if provided. Without `pushChanges` only the PR metadata
  PATCH is sent.
- Multi-call writes (split issues, branch + PR) are not transactional. If a
  later remote call fails or returns an ambiguous/malformed response, the
  action is recorded failed and the ledger prevents automatic duplicate
  retries, but earlier remote objects may remain; reconcile manually or add
  host-kit transaction support later (see `docs/followups.md` FUP-11).

`GitHubFixtureActionAdapter` is the deterministic stub used by tests: it
records every validated/gated adapter input and returns bounded deterministic
outputs, with an optional handler for failure injection.

## Token scopes and permissions

Use a GitHub App installation token or fine-grained personal access token
scoped to the allowlisted repositories, with the least permissions needed for
the actions you enable:

| Capability | Read-only context/events | Approved writes |
| --- | --- | --- |
| Repository metadata | read | read |
| Contents / commits / refs | read | write (only for `create_draft_pr` / `update_pr` with `pushChanges`) |
| Issues | read | write (comments, split issues, labels, close/reopen) |
| Pull requests | read | write (draft PR creation/update metadata) |
| Workflows / Actions / Administration / Merge | none | none (protected `.github/**` by default; no merge or admin endpoints) |

Host tokens can be read from an environment variable or secret source (for
example `token: () => process.env.GITHUB_TOKEN`). Do not commit tokens, `.env`
files, machine paths or repository secrets. Host event reception should
authenticate GitHub webhooks before handing payloads to `GitHubEventRouter`;
P1.4 does not include a webhook receiver (FUP-10).

## Opt-in live usage and tests

Offline coverage lives in `test/github-host-actions.test.ts` (schema bounds,
approval/idempotency, actor/repo/authorization failures, gate pass/fail,
protected paths, secret diff rejection, fixture adapter calls, mocked HTTP
paths, rate limits, malformed responses, token redaction and workspace upload
preflight). `GitHubHttpActionAdapter` tests inject a `fetch` double and never
touch the network. For manual opt-in live writes, set a host-held token
out-of-band, set `dryRun: false` deliberately, point at an allowlisted test
repository and keep `protectedPaths` reviewed; never run live writes in CI.

The deterministic P1 evaluation corpus exercises these boundaries offline with
fixture adapters and mocked fetch (approval/dry-run/steering, policy denials,
code gates/protected paths/secrets/missing-failing checks, multi-file gate evidence,
ledger-full refusal, context grounding and token redaction); see
[evaluation.md](evaluation.md) for the scenario table and baseline. Deferred
items are tracked in [followups.md](followups.md) (FUP-7 approval continuation
limits, FUP-9 route state, FUP-10 webhook/live smoke, FUP-11 multi-call write
reconciliation/idempotency).
