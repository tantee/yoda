# Code hosts (several GitLabs, GitHub): proposal

Status: **approved 2026-12-01**, with every §12 recommendation (D1–D12). Implementation plans:
`docs/superpowers/plans/2026-12-01-code-hosts-phase-1.md` (several GitLabs, release 1.9.0) and
`docs/superpowers/plans/2026-12-01-code-hosts-phase-2.md` (GitHub, release 1.14.0).

Owner request: Yoda supports a single GitLab today (plan 6). Extend it to several code hosts: several GitLab
instances, each with its own credentials (for example the hospital GitLab and gitlab.com); GitHub with several
accounts or organisations (classic or fine-grained personal access tokens, or a GitHub App, preferred for
organisations); GitHub Enterprise Server if it is cheap; and more than one credential on the same host when
different groups or organisations need different tokens.

Inputs read: `packages/shared/src/{gitlab,runners}.ts`, `packages/shared/src/settings/registry.ts`,
`apps/core/src/gitlab/*` (`client`, `webhook`, `effects`, `sync`, `issue-section`, `repos`, `reconcile`,
`environments`, `import`), `apps/core/src/routes/gitlab.ts`, `apps/core/src/runners/merge-requests.ts`,
`apps/core/src/settings/{live,outbound,tests,crypto,ai-providers}.ts`, `apps/core/src/config.ts`,
`apps/core/src/db/schema.ts`, `apps/runner/src/{config,core,git}.ts`,
`apps/portal/app/components/project/ReposTab.vue`, `apps/portal/app/pages/admin/settings/[page].vue`,
`docs/superpowers/plans/2026-11-25-06-gitlab.md`, `docs/operations.md` (GitLab section).

Mockups (static HTML in the approved blue and gray portal style, Thai like the other admin mockups; every
hostname is a placeholder such as `gitlab.example.org`, and every name, token hint and number is made up):

| Mockup | Shows | Screenshot (1440 px) |
| --- | --- | --- |
| [code-hosts-settings.html](mockups/code-hosts-settings.html) | *System settings › Code hosts*: the connection list (two GitLab credentials on one host, a GitHub App with two installations, a disabled fine-grained token), the webhook panel and test result for one connection, and the "add a code host" chooser | [code-hosts-settings.png](screenshots/code-hosts-settings.png) |
| [code-hosts-repo-picker.html](mockups/code-hosts-repo-picker.html) | The project's *Repositories* tab: linked repos with their host, and the "link a repository" dialog (connection, search, paste a URL, the branch protection warning) | [code-hosts-repo-picker.png](screenshots/code-hosts-repo-picker.png) |

There are no secrets in this document, and the hospital GitLab's real hostname appears nowhere in it.

## Contents

1. [Summary](#1-summary)
2. [What is single-GitLab today](#2-what-is-single-gitlab-today)
3. [Data model](#3-data-model)
4. [Provider abstraction in core](#4-provider-abstraction-in-core)
5. [Runners: credentials and opening the PR or MR](#5-runners-credentials-and-opening-the-pr-or-mr)
6. [Admin UI](#6-admin-ui)
7. [Security](#7-security)
8. [API changes](#8-api-changes)
9. [Migration and upgrade](#9-migration-and-upgrade)
10. [Phases and effort](#10-phases-and-effort)
11. [Risks](#11-risks)
12. [Decisions for the owner](#12-decisions-for-the-owner)
13. [Not in scope](#13-not-in-scope)

## 1. Summary

| Topic | Proposal |
| --- | --- |
| Model | A **code host connection** table (`gitlab` or `github`, base URL, credential type, encrypted secrets, webhook secret, default flag). Each linked repository references its connection. A GitHub App connection has a list of **installations** (one per organisation or account it is installed on). |
| Migration | The current `GITLAB_URL` / token / webhook secret become one connection, flagged **legacy** and **default**. Every existing repo link, MR row, issue link, event and delivery moves onto it. The old webhook URL keeps working. Nothing is lost and no admin action is needed. |
| Core | One `CodeHost` interface with a GitLab adapter (today's client, moved) and a GitHub adapter. Webhooks are verified per host type and normalised into host-neutral events. The MR-driven step logic (`effects.ts`) does not change: a GitHub PR opened accepts the implement task, and every repo merged approves the review, exactly like GitLab. |
| Pipelines vs checks | GitLab: the pipeline webhook, as today. GitHub: check suites, check runs, commit statuses and workflow runs on the PR's head commit, aggregated into the same six states (`none` … `canceled`). |
| Runners | Repos are identified by host and path. Credentials stay on the runner machine by default (no change). Opt-in, per connection: core hands the runner a **short-lived token scoped to one repo** for the run (GitHub App installation token, `contents: write`, 1 hour). Core opens a PR or an MR on the right host. |
| Admin UI | *System settings › GitLab* becomes **Code hosts**: a list with add (GitLab, GitHub App, GitHub token), test, edit, webhook URL per connection, and the GitHub App manifest flow. The project's Repositories tab gets a connection picker with repo search and "paste a URL". |
| Security | Every call to a host goes through the SSRF guard pinned to that connection's base URL (today only the settings test does). Secrets are envelope-encrypted, write-only, audited. Webhooks: `/api/webhooks/gitlab/<id>` (token) and `/api/webhooks/github/<id>` (HMAC SHA-256 of the raw body), plus `/api/gitlab/webhook` kept for the legacy connection. A PR from a fork never counts. |
| Effort | About **38 to 56 dev-days** over five phases: spike, multi-GitLab, GitHub, core-issued runner credentials, GitHub Enterprise Server (§10). Multi-GitLab ships on its own first. |

## 2. What is single-GitLab today

Plan 6 is built around one GitLab everywhere. These are the places that change:

| Where | Today | Why it is single-host |
| --- | --- | --- |
| Settings (`registry.ts`, `live.ts`) | `gitlab.url`, `gitlab.token`, `gitlab.webhookSecret`; `deps.gitlab` is one `GitLabClient` or null | One URL, one token |
| `project_repos` | `gitlab_project_id integer`, unique per (project, GitLab project id) | No host: id 42 on two GitLabs is the same row |
| Webhook (`routes/gitlab.ts`) | `POST /gitlab/webhook`, `X-Gitlab-Token` compared with the one secret | One secret, one URL |
| `gitlab_deliveries` | Keyed by `X-Gitlab-Event-UUID` alone | UUIDs are per host |
| `gitlab_settings` | One row: `last_webhook_at` | One host |
| Webhook handlers | Repos are found by `gitlab_project_id` only | Two hosts with the same id would cross-match |
| Runner config (`apps/runner/src/config.ts`) | `repos` keyed by `group/repo` | Two hosts may both have `team/app` |
| Runner credentials | The runner machine's own git credentials (`clonePath`, or a `cloneUrl` that may carry `user:token`) | Fine for one host; for several, each needs its own |
| Opening the MR (`runners/merge-requests.ts`) | Always `deps.gitlab.createMergeRequest` | GitLab only |
| Live client (`gitlab/client.ts`) | Global `fetch` | Not through the SSRF guard (`settings/outbound.ts` is used only by the settings test) |
| Event and job names | `gitlab.mr_merged`, `gitlab.pipeline`, `gitlab-mr-effect`, `gitlab-issue-sync` … | Named after one host |
| Portal | *System settings › GitLab*, a path box on the Repositories tab, "Merged in GitLab" texts | One host |

The logic that matters most is host-neutral already: `effects.ts` works on `merge_requests` rows (state, repo,
work item), `issue-section.ts` renders markdown both hosts accept, and `matchWorkItem` uses closing references
and the `yoda/<8 hex>-<slug>` branch convention, which work the same on GitHub.

## 3. Data model

### 3.1 `code_host_connections`

A table, not a settings list like `ai.providers`: repository links need a foreign key to their connection, a
GitHub App has child rows (installations), and per-connection state (bot user, last webhook) changes at runtime.
The secrets use the same envelope encryption as secret settings (`settings/crypto.ts`), with the connection id and
field name as the AAD.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid | In the webhook URL |
| `slug` | text, unique | Short, stable, lowercase (`hospital`, `gitlab-com`, `acme`). Used in runner repo keys and logs. |
| `name` | text | Shown in the UI ("Hospital GitLab") |
| `type` | `gitlab` \| `github` | |
| `base_url` | text | `https://gitlab.example.org`, `https://gitlab.com`, `https://github.com`, or a GitHub Enterprise Server URL. No path except a GitLab relative URL root. The API URL is **derived**, never typed: GitLab `<base>/api/v4`; github.com `https://api.github.com`; GHES `<base>/api/v3`. |
| `host_key` | text | Normalised origin (`https://gitlab.example.org:443`). Two connections on one host share it (§3.3). |
| `credential_type` | enum | GitLab: `access_token` (personal, group or project access token; the same header). GitHub: `app`, `fine_grained_pat`, `classic_pat`. |
| `credential` | envelope (bytea columns) | The token, or for an App the private key (PEM). Write-only. |
| `webhook_secret` | envelope | GitLab secret token or GitHub webhook secret. Write-only; generated by Yoda by default. |
| `app_id`, `app_slug`, `client_id` | text, nullable | GitHub App only, not secret |
| `scope_label` | text, nullable | What this credential covers, for people ("group `clinical`", "org `acme`"); informational |
| `is_default` | boolean | At most one (partial unique index). Preselected in the repo picker; a bare path (old API, old runner config) resolves against it. |
| `enabled` | boolean | Disabled: no calls, webhooks answer 401, links stay |
| `legacy` | boolean | The connection migrated from `gitlab.*`; the only one `/api/gitlab/webhook` reaches (§7.3) |
| `runner_credentials` | `runner` \| `core` | Who supplies git credentials for clone and push (§5.3) |
| `bot_user_id`, `bot_login` | text, nullable | Cached at boot and by the test; the webhook never calls the host |
| `last_webhook_at`, `last_test_at`, `last_test_ok` | | Status page and the list |
| `created_by`, `created_at`, `updated_at`, `version` | | `version` for optimistic saves, as settings |

### 3.2 `code_host_installations` (GitHub App only)

| Column | Notes |
| --- | --- |
| `connection_id`, `installation_id` (bigint) | Unique together |
| `account_login`, `account_type` | `acme`, `Organization` / `User` |
| `repository_selection` | `all` or `selected` |
| `suspended_at` | Set by the `installation` webhook (`suspend`), cleared by `unsuspend` |

Rows are filled by the `installation` and `installation_repositories` webhooks and by "Refresh" in the UI
(`GET /app/installations`). An App installed on three organisations is **one connection with three
installations**, one webhook URL and one secret. That is the GitHub way and the reason the App is easier for
organisations than one token each.

### 3.3 `project_repos`

| Change | Why |
| --- | --- |
| `connection_id uuid not null references code_host_connections on delete restrict` | The credential core uses for this repo. A connection with linked repos cannot be deleted, only disabled. |
| `host_key text not null` (copied from the connection) | Uniqueness and webhook matching by **host**, not by credential |
| `gitlab_project_id integer` → `external_id bigint` | GitLab project id or GitHub repository id. GitHub repository ids are already above one billion and will pass the `integer` limit. The numeric id survives renames and transfers. |
| `installation_id bigint`, nullable | GitHub App repos: which installation's token to mint |
| unique (`project_id`, `connection_id`, `gitlab_project_id`) → unique (`project_id`, `host_key`, `external_id`) | The same repo cannot be linked twice to a project through two credentials on one host |

Two credentials on one host: a webhook arriving through connection A finds every repo row with A's `host_key` and
the event's repository id, whichever connection linked it. One group webhook therefore serves repos that portal
projects linked through another token on the same GitLab. Calls back to the host use each row's own connection.

### 3.4 Other tables

| Table | Change |
| --- | --- |
| `merge_requests` | `mr_iid` keeps its name (GitHub PR number). Add `head_sha text` (GitHub checks are per commit) and `draft boolean`. The state and pipeline enums do not change. |
| `work_item_repos` | No change: `issue_iid` holds the GitHub issue number. |
| `gitlab_deliveries` → `code_host_deliveries` | Primary key (`connection_id`, `delivery_id`): `X-Gitlab-Event-UUID` or `X-GitHub-Delivery`. Rows older than 30 days are pruned by the nightly job. |
| `gitlab_settings` | Dropped; `last_webhook_at` moves onto the connection. |
| `events` | New rows use host-neutral types: `code.mr_opened`, `code.mr_merged`, `code.mr_closed`, `code.mr_requested`, `code.pipeline`, `code.note`, `code.issue_synced`, `code.issue_sync_failed`, with `connectionId` and `host` (`gitlab`/`github`) in the payload. Old rows are renamed by the migration (one `UPDATE`); readers accept both names for one release. |
| Jobs | `gitlab-mr-effect` → `code-mr-effect` (and the other `gitlab-*` jobs likewise). Both names are registered for one release so jobs queued before the upgrade still run. |

### 3.5 Settings registry

`gitlab.url`, `gitlab.token` and `gitlab.webhookSecret` stay as **env-only bootstrap** keys for the legacy
connection: if `GITLAB_URL` is set in the environment, the legacy connection's URL, token and webhook secret come
from the environment and are locked in the UI, the same rule the 1.8.0 AI provider slots follow. Stored (UI-saved)
`gitlab.*` rows are moved into the connection by the migration (§9) and then removed. New connections have no
environment variables; one `GITLAB_*` set is enough for the installer and for headless installs.

## 4. Provider abstraction in core

### 4.1 Interface

`apps/core/src/code-hosts/` replaces `apps/core/src/gitlab/`. Host-neutral modules (`webhook-handlers.ts`,
`effects.ts`, `sync.ts`, `issue-section.ts`, `repos.ts`, `reconcile.ts`, `environments.ts`) call adapters through
one interface; `gitlab/` and `github/` hold the adapters. A registry holds one adapter per enabled connection and
rebuilds it when its row changes (like `LiveSettings` holders today); `deps.codeHosts.for(connectionId)` replaces
`deps.gitlab`.

```ts
type HostType = 'gitlab' | 'github'
type RepoRef = { externalId: string; path: string; installationId?: string }

interface CodeHost {
  readonly type: HostType
  readonly connectionId: string

  whoami(): Promise<{ id: string; login: string }>
  /** One repo by path (`group/sub/app`, `owner/repo`) or by a pasted web URL on this host. */
  getRepo(pathOrUrl: string): Promise<HostRepo>
  /** Repos this credential can see, server-side search and paging (the picker). */
  searchRepos(q: { search: string; page: number }): Promise<{ items: HostRepo[]; more: boolean }>

  createIssue(repo: RepoRef, input: { title: string; body: string }): Promise<HostIssue>
  getIssue(repo: RepoRef, n: number): Promise<HostIssue>          // GitHub: refuses a PR number
  updateIssueBody(repo: RepoRef, n: number, body: string): Promise<void>
  addIssueComment(repo: RepoRef, n: number, body: string): Promise<void>
  findIssueByMarker(repo: RepoRef, q: { search: string; contains: string }): Promise<HostIssue | null>

  /** Idempotent: an open PR/MR for the same source branch is returned instead of a second one. */
  openChangeRequest(repo: RepoRef, input: OpenChangeRequest): Promise<HostChangeRequest>
  relatedChangeRequests(repo: RepoRef, issue: number): Promise<HostChangeRequest[]>
  /** The aggregated status of the PR/MR's head commit (§4.4); the reconcile job and the GitHub checks job use it. */
  pipelineStatus(repo: RepoRef, cr: { number: number; headSha: string | null }): Promise<PipelineStatus>

  listEnvironments(repo: RepoRef): Promise<HostEnvironment[] | null>
  lastDeployment(repo: RepoRef, env: HostEnvironment): Promise<HostDeployment | null>
  defaultBranchProtection(repo: RepoRef, branch: string): Promise<'protected' | 'unprotected' | 'unknown'>

  /** Only when the connection's runner_credentials is `core` (§5.3). */
  runnerCredential?(repo: RepoRef): Promise<{ username: string; password: string; expiresAt: Date }>

  readonly text: {
    /** Issue numbers a PR/MR body closes in its own repo when merged into the default branch. */
    closingRefs(body: string, repoPath: string): number[]
    /** Runner text made safe: closing keywords become `Refs` (host's keyword set). */
    neutraliseClosing(text: string): string
    issueRef(path: string, n: number): string       // `group/app#12` on both
    changeRequestRef(path: string, n: number): string // `group/app!7` vs `owner/app#7`
  }
}

interface WebhookAdapter {
  /** Before the body is parsed. GitLab: constant-time compare of X-Gitlab-Token. GitHub: HMAC of the raw body. */
  verify(headers: Headers, rawBody: Buffer, secret: string): boolean
  deliveryId(headers: Headers): string
  /** Untrusted JSON → zero or more host-neutral events (zod-parsed; unknown events → []). */
  parse(headers: Headers, body: unknown): HostEvent[]
}
```

`HostEvent` is a small union: `change_request` (repo id, number, title, url, state, source and target branch, head
sha, body, draft, `sameRepo`), `checks` (repo id, head sha, optional numbers), `pipeline` (GitLab: final status
given), `issue_comment` (repo id, issue number, comment id, author, body, system), `deployment` (environment,
url, ref, sha, status), `installation` (GitHub App housekeeping) and `ping`. Today's `onMergeRequest`,
`onPipeline`, `onNote` and `onDeployment` become handlers of these events; their transactions, locks, dedupe and
notifications stay as they are.

### 4.2 Concept mapping

| Yoda concept | GitLab | GitHub |
| --- | --- | --- |
| Repo id, path | project `id`, `path_with_namespace` | repository `id` (bigint), `full_name` |
| Authentication | `PRIVATE-TOKEN` | `Authorization: Bearer` (PAT, or an installation token minted from a JWT signed with the App key; cached until 5 minutes before expiry) |
| Bot identity | `GET /user` | PAT: `GET /user`. App: `<app-slug>[bot]`, from `GET /app` |
| MR / PR | merge request `iid` | pull request `number` (shared number space with issues) |
| Opened | `merge_request` hook, state `opened` | `pull_request` `opened`, `reopened`, `ready_for_review`, `edited`, `synchronize` |
| Merged / closed | state `merged` / `closed` | `pull_request` `closed` with `merged: true` / `false` |
| Pipeline | `pipeline` hook, one status | Check suites, check runs, commit statuses, workflow runs on the head sha, aggregated (§4.4) |
| Comment on an issue | `note` hook, `noteable_type: Issue` | `issue_comment` on an issue (no `issue.pull_request` field) |
| Delivery id | `X-Gitlab-Event-UUID` | `X-GitHub-Delivery` |
| Signature | `X-Gitlab-Token` equals the secret | `X-Hub-Signature-256: sha256=<HMAC-SHA256(secret, raw body)>` |
| Redelivery of lost hooks | none (GitLab disables a hook that keeps failing) | App: `GET /app/hook/deliveries` and redeliver; repo/org hooks: likewise per hook (§11) |
| Environments (Yoda Reporter URL mapping) | environments + `deployment` hook | `GET /repos/{o}/{r}/environments`, deployments and `deployment_status` (its `environment_url`) |
| Branch protection | `GET /projects/:id/protected_branches/:name` | `GET /repos/{o}/{r}/rules/branches/{b}` (rulesets, metadata read) and classic protection when readable |
| Delete the source branch on merge | per MR (`remove_source_branch`) | repo setting `delete_branch_on_merge`; the link dialog warns when it is off (§12, D7) |
| Closing keywords | close/fix/resolve/implement forms (the instance can widen the pattern) into the default branch | close/fix/resolve forms into the default branch |

### 4.3 Webhooks into the step logic

The mapping onto the existing MR-driven step logic needs no change in `effects.ts`:

| Event | Effect (unchanged) |
| --- | --- |
| A PR/MR linked to a work item reaches `opened` (by a closing reference to one of its issues, or by the `yoda/<8 hex>-` branch) | The step's active code-change task is **accepted** (`implement` done); the item then waits for the merge |
| `merged`, and every repo of the work item now has a merged PR/MR (any mix of GitLab and GitHub repos) | The active review task is **approved**, reason `merged_in_code_host` (the old `merged_in_gitlab` is still read) with the host named in the note: "Merged in GitHub: acme/app#7" |
| `closed` without merge | Recorded and shown; no step change (as today) |
| Pipeline / checks change | `merge_requests.pipeline` updated, `code.pipeline` event and notification on a final state (as today) |

New rule for both hosts: **a PR/MR whose head is not in the same repository is never linked to a work item.**
GitHub: `pull_request.head.repo.id == pull_request.base.repo.id`; GitLab: `source_project_id ==
target_project_id`. Without it, anyone who can open a pull request from a fork (on a public GitHub repo: anyone)
could write `Closes #12` or name a branch `yoda/1a2b3c4d-x` and have Yoda accept an implement task. GitLab has the
same gap today, but there only project members can open MRs; the fix lands in phase 1 for both.

Draft PRs/MRs: `opened` as today (a runner never opens drafts). Owner decision D6 lists the stricter option.

### 4.4 Pipelines vs GitHub checks

GitLab sends one pipeline status; nothing changes there. GitHub spreads a commit's CI over check suites (one per
App, GitHub Actions included), check runs, legacy commit statuses and workflow runs, and the events often carry no
PR number. Core therefore:

1. Stores `head_sha` on every PR row (from `pull_request` events and on opening).
2. On `check_suite`, `check_run`, `status` or `workflow_run`, records the delivery and queues `code-checks-refresh`
   for the PR rows with that head sha, debounced per row (10 s). The webhook itself never calls GitHub, as today.
3. The job reads `GET /commits/{sha}/check-runs` and `GET /commits/{sha}/status` and aggregates:

| Result | Rule |
| --- | --- |
| `none` | No check runs and no statuses |
| `running` / `pending` | Any run queued or in progress, or any status `pending` (`pending` when nothing has started) |
| `failed` | Any completed run with `failure`, `timed_out`, `action_required` or `startup_failure`, or any status `failure` / `error` |
| `canceled` | Any `cancelled` and nothing failed |
| `success` | Everything completed with `success`, `neutral` or `skipped` |

All checks count, not only the branch's required ones (required checks need admin read on GitHub; §12, D8).

### 4.5 Issue sync, comments, import

- **Issue sync** (`sync.ts`) renders the same section and writes it to a GitHub issue body; the hidden markers are
  HTML comments, which GitHub keeps and hides like GitLab.
- **Comments into knowledge**: GitHub `issue_comment` on issues only; comments by the bot (`bot_login`) or
  carrying the portal marker are ignored, as GitLab notes are.
- **Import an issue**: the adapter refuses a number that is a pull request (GitHub serves PRs on `/issues/{n}`).
- **Links for requesters**: `withoutGitLabLinks` becomes `withoutCodeHostLinks` and strips every linked repo's
  origin, as today.

### 4.6 Branch protection

Not enforced by Yoda (it cannot be), but checked and shown: when a repo is linked, by the test, and nightly. The
default branch must be protected so that nothing Yoda or a runner holds can push to it, whatever the runner's
push guard does. The Repositories tab shows "Default branch not protected" as a warning, and the status page lists
such repos. Linking is not refused (D9).

## 5. Runners: credentials and opening the PR or MR

### 5.1 Today

The runner gets each repo's path, web URL, default branch and issue from `get_context_pack`, finds a local clone
from its config (`repos` keyed by `group/repo`: a `clonePath`, or a `cloneUrl` cloned once), works in a worktree on
`yoda/<8 hex>-<slug>`, pushes with the machine's own git credentials, and calls `open_merge_request`; core opens
the MR with its own token.

### 5.2 Repo identity

`get_context_pack` repos gain `connection: { slug, type, host }` and `cloneUrl` (https, never with credentials).
The runner config's `repos` keys become **`<host>/<path>`** (`github.com/acme/app`, `gitlab.example.org/team/app`).
A bare `team/app` key still matches when exactly one linked repo has that path (old configs keep working; the
runner logs a hint to qualify it). Two linked repos with the same path and an unqualified key: the run fails as
an environment error with a clear message, never a wrong clone.

### 5.3 Credentials per connection

Each connection says who supplies git credentials for clone and push (`runner_credentials`):

| Mode | How | When |
| --- | --- | --- |
| **`runner`** (default, today's behaviour) | The runner machine's git credentials: a credential helper, SSH, or a `cloneUrl`. The runner config may name one credential **per host**, not per repo (`hosts: { "github.com": { credentialHelper: … } }`). | Every existing install; desktop runners that already have the developer's access |
| **`core`** (opt-in) | At the start of a run and before the push, the runner calls a new runner tool `get_git_credential(runId, repoId)`. Core checks the lease, that the run's work item links that repo and that the run is a code change, and returns a **short-lived credential for that one repo**. The runner hands it to git through `GIT_ASKPASS` for that one command: never in the remote URL, `.git/config`, the worktree, logs or the agent's environment. Each issue is recorded as `code.credential_issued` (no secret). | Server runners, shared machines, GitHub organisations |

What "short-lived, one repo" is per host:

| Host / credential | Core-issued runner credential |
| --- | --- |
| GitHub App | An installation token minted with `repository_ids: [<repo>]` and `permissions: { contents: write }`: one repo, push only, expires in 1 hour. **The best case, and the main reason to prefer the App.** |
| GitHub PAT (classic or fine-grained) | A PAT cannot be narrowed. Core would have to hand out a separate, push-only fine-grained token stored on the connection. Not recommended; use `runner` mode or the App. |
| GitLab | GitLab has no "mint a one-hour token for one project" from a token. Options: a separate **group deploy token** with `read_repository` + `write_repository` stored on the connection (long-lived, group-wide, push only), or project access tokens created per repo by core (needs Maintainer, minimum lifetime one day). Phase 3 offers the deploy token, clearly labelled; `runner` mode stays the default for GitLab (D4). |

The agent never sees any of it: git runs in the runner process, `git push` stays denied to the agent
(`DEFAULT_DISALLOWED_TOOLS`), and the push guard (`yoda/<8 hex>-` branches only, never the default branch) is
unchanged.

### 5.4 Core opens a PR or an MR

`open_merge_request` keeps its name and contract (the MCP tool is a published interface); `open_change_request`
is added as an alias. Core dispatches on the repo's connection:

- **GitLab**: as today (`remove_source_branch: true`, 409 → the open MR for that branch).
- **GitHub**: `POST /repos/{o}/{r}/pulls` (head = the runner branch in the same repo, base = the default branch);
  a 422 "already exists" → `GET /pulls?head=<owner>:<branch>&state=open`. `Closes #<issue>` is appended when the
  item has an issue in that repo. The runner's own text goes through the host's `neutraliseClosing` first.

Core uses the App's installation token **without** `contents: write` for its own calls (issues, pull requests,
checks read), so core itself cannot push.

### 5.5 Where this touches the runner install rework

Another worker is reworking the runner install (`apps/runner`). The touch points, so the two pieces of work fit:

| Touch point | What this proposal needs from it |
| --- | --- |
| Runner config schema (`apps/runner/src/config.ts`) | `repos` keys may be `<host>/<path>`; a new optional `hosts` map (credential per host for `runner` mode). Please keep `repos` a free-form map and do not bake tokens into a generated `cloneUrl`. |
| The install / setup flow that writes the config | Per connection in `runner` mode: ask for (or detect) a credential **per host**, not per repo. For connections in `core` mode: ask for nothing. The context pack's `cloneUrl` replaces typing clone URLs. |
| Runner image (`apps/runner/Dockerfile`) | A tiny `GIT_ASKPASS` helper (reads the credential from a pipe or environment of that one git process) ships in the image in phase 3. |
| Git wrapper (`apps/runner/src/git.ts`) | `ensureClone`, the fetch and `pushBranch` take an optional credential; `scrub` keeps removing `user:password@` |
| Core client (`apps/runner/src/core.ts`) | `RunCode.repos[]` gains `connection` and `cloneUrl`; the new tool `get_git_credential` (phase 3 only) |
| Tests (`apps/runner/test/fake-core.ts`) | The fake core serves the new fields |

Phases 1 and 2 need only the first, fifth and sixth rows, and those are additive (old configs keep working).

## 6. Admin UI

### 6.1 *System settings › Code hosts*

Replaces *System settings › GitLab* (the old path redirects). See
[code-hosts-settings.html](mockups/code-hosts-settings.html).

- **The list**: one row per connection: host icon (GitLab / GitHub), name, base URL, credential type, scope
  label, status chip (connected, failing, not tested, disabled, secret unreadable), default star, number of linked
  repos, last webhook received. A GitHub App row expands into its installations.
- **Add a code host**: a chooser with four cards: *GitLab* (any instance), *GitHub App* (recommended for
  organisations), *GitHub token* (fine-grained or classic), *GitHub Enterprise Server* (phase 4).
- **Add GitLab**: name, base URL, token (personal, group or project access token; group tokens are the tidy way
  to give one credential per group), webhook secret (generated, shown once), runner credentials mode. **Test**
  runs against the values on the form before saving, as every settings test does: reachability through the SSRF
  guard, `GET /user`, the token's scopes and expiry (`api` needed), and a warning when the token expires within
  30 days.
- **Add GitHub App** (the manifest flow, §6.2).
- **Add GitHub token**: base URL fixed to github.com, token, webhook secret. Test: `GET /user`, the token type
  (fine-grained vs classic from the response headers), the classic token's scopes, the rate limit left; a warning
  that a classic token covers every repo the user can reach.
- **Webhook panel** per connection: the URL (`https://portal.example.org/api/webhooks/gitlab/<id>` or
  `…/github/<id>`), the secret (regenerate shows a new one once), and what to tick on the host. GitLab: a
  **group** webhook covering merge requests, pipelines, comments and deployments; GitHub token: a repo or org
  webhook (JSON content type) with pull requests, issue comments, check suites, check runs, statuses, workflow
  runs and deployment statuses; GitHub App: nothing, the App carries its own webhook. The panel shows the last
  delivery and whether its signature passed.
- Edit (secrets are write-only: "set", change, clear), disable, delete (refused while repos are linked), set as
  default.

### 6.2 GitHub App manifest flow (recommended)

1. The admin chooses *GitHub App*, the owner (an organisation, or a personal account), and an App name.
2. Core builds a manifest: name, home page = the portal, `hook_attributes.url` = this connection's webhook URL,
   `redirect_url` = `/admin/code-hosts/github/callback`, `public: false`, permissions and events (§7.4). The
   portal posts it to `https://github.com/organizations/<org>/settings/apps/new?state=<state>` (or
   `/settings/apps/new` for a personal account; the GHES base URL for Enterprise Server). `state` is random,
   single-use, bound to the admin's session and the draft connection, valid for one hour.
3. The admin confirms on GitHub. GitHub redirects back with a `code`; core checks `state` and exchanges the code
   (`POST /app-manifests/{code}/conversions`, within the hour GitHub allows) for the App id, slug, private key
   and webhook secret. Core stores the key and secret encrypted and discards the client secret, which Yoda does
   not use.
4. **Install**: a button opens `https://github.com/apps/<slug>/installations/new`; the admin picks the
   organisation and "only selected repositories" (recommended) or all. The `installation` webhook (or Refresh)
   adds the installation to the list. More organisations: install the same App again.

The App can also be created by hand and its id, key and secret pasted (for admins who cannot use the flow).

### 6.3 Project › Repositories

See [code-hosts-repo-picker.html](mockups/code-hosts-repo-picker.html).

- The list shows each repo with its host icon and connection name, default branch, protection state and issue
  count; unlink is refused while issues exist (as today).
- **Link a repository** opens a dialog: pick the connection (the default is preselected; only enabled ones),
  then **search** (`searchRepos`: GitLab `GET /projects?membership=true&search=`, GitHub App
  `GET /installation/repositories` per installation, GitHub PAT `GET /user/repos` or the search API), or **paste
  a URL**: the host part picks the connection automatically (when several connections share the host, the
  default one, else the first that can read it). Repos already linked are shown as such; a repo whose default
  branch is unprotected shows the warning before linking.
- The work item's Code panel, the status page and notifications name the host ("GitHub", "GitLab") and use the
  host's reference style (`team/app!7`, `acme/app#7`).

### 6.4 Setup wizard

The wizard's GitLab step stays a single "GitLab (optional)" step that creates the first connection (it is the
common case); "more code hosts and GitHub can be added later in *System settings › Code hosts*". Headless
installs keep using `GITLAB_*`.

## 7. Security

### 7.1 SSRF guard per base URL

- The base URL is checked by the outbound policy (`settings/outbound.ts`) on save and on test: http(s) only,
  https for public hosts, private ranges allowed (the hospital GitLab), metadata, link-local, loopback and the
  compose service names blocked.
- **Every** adapter call goes through `safeFetch` with that connection's resolved address (DNS pinned, no
  redirects followed), not only the test. Today the live `GitLabClient` uses the global `fetch`; phase 1 fixes
  that. Per-call size limits: 64 KB default, 4 MB for repo search and check-run pages.
- The API URL is derived from the base URL (§3.1), so an admin cannot point API calls at a second host.
  github.com connections are fixed to `https://api.github.com`.
- GitHub App manifest redirects go to the connection's own base URL only.

### 7.2 Secrets

- Tokens, App private keys and webhook secrets are envelope-encrypted with the settings master key
  (AES-256-GCM, AAD `code_host:<id>:<field>`, so a ciphertext cannot be moved to another connection or field).
- Write-only: the API returns `{ set: true, hint }` (the last four characters for a token, nothing for a key),
  never the value. Every change is in the settings audit log with a fingerprint, as other secrets.
- Master key unavailable: the connection shows "secret unreadable" and is skipped; core still boots.
- Never logged or echoed: errors are short codes; adapter messages carry neither the URL nor the token, as
  `GitLabError` already does.
- Installation tokens and runner credentials live in memory only (core caches installation tokens until 5 minutes
  before expiry).

### 7.3 Webhook routes

| Public route | Auth | Reaches |
| --- | --- | --- |
| `POST /api/webhooks/gitlab/<connection id>` | `X-Gitlab-Token`, constant-time compare with that connection's secret | That GitLab connection |
| `POST /api/webhooks/github/<connection id>` | `X-Hub-Signature-256` over the **raw body** (route-level buffer parser; verified before JSON parsing; constant-time compare) | That GitHub connection |
| `POST /api/gitlab/webhook` (kept) | As today | The **legacy** connection only |

- An unknown id, a type mismatch, a disabled connection and a bad signature all answer the same `401` (no
  probing for connection ids). The id is not a secret; the signature is the authentication.
- Deliveries are de-duplicated per (connection, delivery id); events of repos not linked are ignored after
  verification.
- Body limit 1 MB (Yoda subscribes to no push events); the existing per-route rate limit applies per connection.
- The fork rule (§4.3) applies to every PR/MR event.

### 7.4 Least privilege per credential

| Credential | Needs |
| --- | --- |
| GitLab access token | `api` scope (issues, MRs, notes need it; `read_api` cannot create them), role Developer on the groups it covers. A group access token per group is the tidy setup for "several credentials on one host". |
| GitHub App | Repository permissions: Metadata read, Issues read/write, Pull requests read/write, Checks read, Commit statuses read, Actions read, Deployments read, Environments read, and Contents read/write (write only ever used for runner tokens, §5.3). Events: pull request, issue comment, check suite, check run, status, workflow run, deployment status (installation events always arrive). |
| GitHub fine-grained PAT | One resource owner, selected repositories, the same permissions as the App without Contents write. The exact names for checks and Actions read are confirmed in the phase 0 spike. |
| GitHub classic PAT | `repo` (broad: every repo the user can reach). Accepted; the test warns. |

### 7.5 Cross-host confusion

Repos are matched by (`host_key`, repository id), never by path or id alone, so a project id that exists on
two GitLabs, or a path on GitLab and GitHub, never cross-matches. Runner repo keys are host-qualified (§5.2).

## 8. API changes

| Endpoint | Change |
| --- | --- |
| `GET/POST/PATCH/DELETE /admin/code-hosts[/:id]` | New. Secrets write-only; `version` for concurrent edits. |
| `POST /admin/code-hosts/test` | New: tests a draft (unsaved) connection, like the other settings tests |
| `POST /admin/code-hosts/github/manifest`, `GET /admin/code-hosts/github/callback` | New: the manifest flow |
| `POST /admin/code-hosts/:id/installations/refresh` | New: GitHub App |
| `GET /admin/code-hosts/:id/repos?search=&page=` | New: the picker (staff who can manage the project, not only admins, through the project route below) |
| `POST /projects/:id/repos` | Body `{ connectionId?, path? , url? }`. `{ path }` alone (today's body) still works against the default connection. |
| `GET /projects/:id/repo-search?connectionId=&search=` | New, for project managers |
| `Repo` (shared) | `gitlabProjectId` → `externalId` (string), plus `connection: { id, slug, name, type }`, `protection`. `gitlabProjectId` stays as a deprecated alias for one release (GitLab repos only). |
| `GitLabStatus` | → `CodeHostStatus[]` per connection |
| MCP | `open_change_request` alias; `get_git_credential` (phase 3); `get_context_pack` repo fields (§5.2) |

## 9. Migration and upgrade

One release, no admin action, no data loss:

1. **Schema migration (SQL)**: create the new tables; add the new `project_repos` columns as nullable; rename
   `gitlab_project_id` to `external_id` and widen it to bigint; rename `gitlab_deliveries`; rename event types.
2. **Data step at boot** (core, in one transaction under an advisory lock, idempotent): when `gitlab.url` is set
   (environment or stored) and no legacy connection exists, create it (`slug: gitlab`, name "GitLab", `legacy`,
   `default`), copying the URL, and re-encrypting the token and webhook secret from their settings rows under
   the new AAD. It cannot be done in SQL because the secrets need the master key. Then set `connection_id` and
   `host_key` on every `project_repos` row, move `last_webhook_at` and the delivery rows, and delete the stored
   `gitlab.*` rows. If the master key is unavailable, the connection is created marked "secret unreadable" and the
   old rows stay until the next boot that can read them.
3. **Constraint migration** in the following release: `connection_id` and `host_key` become `not null`, the new
   unique constraint replaces the old one, `gitlab_settings` is dropped.
4. **Compatibility for one release**: `/api/gitlab/webhook`, `{ path }` on link, `gitlabProjectId` in responses,
   old event and job names, bare runner repo keys. Installs that set `GITLAB_*` in the environment keep them;
   the connection is env-backed and locked in the UI.
5. An install without GitLab gets no connection and sees an empty *Code hosts* page.

A rollback to the previous release works until step 3: the old code ignores the new columns, and the stored
`gitlab.*` rows are deleted only after the copy commits (a downgrade then needs the env values or a re-save; noted in
the release notes).

## 10. Phases and effort

| Phase | Scope | Dev-days |
| --- | --- | --- |
| 0. Spike | GitHub App manifest flow on a throwaway org; fine-grained PAT permission names for checks and Actions; Fastify raw-body HMAC on one route; check aggregation against a repo with Actions; GitLab group access tokens; GHES manifest path on a trial instance if available | 2 to 3 |
| 1. Several GitLabs | Tables and migration (§9); `CodeHost` interface with the GitLab adapter (today's client moved, behaviour unchanged, existing tests kept); `safeFetch` for live calls; per-connection webhook routes and back-compat; fork rule; *Code hosts* page (GitLab only); repo picker with connection and search; host-qualified runner repo keys (additive); docs and operations guide | 11 to 15 |
| 2. GitHub | GitHub adapter (repos, issues, PRs, comments, environments, protection); HMAC webhooks and event normalisation; `code-checks-refresh` aggregation; opening PRs; App manifest flow, installations, installation tokens; GitHub token connections; UI; reconcile and redelivery of failed App deliveries; tests against a recorded fake GitHub | 16 to 23 |
| 3. Core-issued runner credentials | `get_git_credential` with lease checks and audit; `GIT_ASKPASS` in the runner and image; GitHub App one-repo tokens; optional GitLab deploy token; coordinated with the runner install rework (§5.5) | 6 to 10 |
| 4. GitHub Enterprise Server | Base URL handling (`/api/v3`), manifest at the GHES host, minimum version check (the REST API version header), SSRF on private addresses as for GitLab | 3 to 5 |
| **Total** | | **38 to 56** |

Phase 1 is useful on its own (the hospital GitLab plus gitlab.com) and carries the refactor risk early, while only
GitLab is in play. Phase 2 can start once the interface has settled (after phase 1's first half).

## 11. Risks

| Risk | Mitigation |
| --- | --- |
| Moving plan 6 behind an interface breaks working GitLab behaviour | Phase 1 changes no behaviour; the existing GitLab tests run unchanged against the adapter; the adapter wraps the current client before any change to it |
| Lost webhooks (neither host retries on its own) | The nightly reconcile (`gitlab-mr-reconcile`, renamed) runs per connection; for the GitHub App, core also lists failed deliveries and asks GitHub to redeliver them |
| GitHub checks are many and noisy (bots, optional checks) | Aggregation is explicit (§4.4) and shown with a link to the PR's checks; "required checks only" is a later option (D8) |
| GitHub repository ids pass 2^31 | `external_id bigint` from the start |
| Issue and PR numbers share one space on GitHub | Import refuses PR numbers; MR matching uses the PR event, not the number alone |
| Fork PRs linking themselves to work items | Same-repo rule for both hosts (§4.3) |
| Rate limits (GitHub 5,000/h per token or installation, plus secondary limits; GitLab per instance) | Webhooks first, polling only in reconcile; search debounced in the picker; `Retry-After` honoured (as today) |
| Secret migration needs the master key at boot | Idempotent boot step with a "secret unreadable" state (§9) |
| The runner install rework changes the config in parallel | §5.5 lists the touch points; phases 1 and 2 only add fields |
| GHES versions differ | Phase 4 checks the version and refuses below the oldest supported release |
| The App's Contents write permission | Core never mints a token with it except for one repo, for one runner run, under a live lease; the default branch should be protected (§4.6) |

## 12. Decisions for the owner

| # | Decision | Options | Recommendation |
| --- | --- | --- | --- |
| D1 | Order | Multi-GitLab first, then GitHub / both at once | **Multi-GitLab first** (phase 1), then GitHub (phase 2) |
| D2 | GitHub credential for organisations | GitHub App / fine-grained PAT / classic PAT | **GitHub App** for organisations (per-installation tokens, one webhook, one-repo runner tokens); fine-grained PATs accepted for personal accounts; classic PATs accepted with a warning |
| D3 | App creation | Manifest flow / manual paste only | **Manifest flow**, manual paste as a fallback |
| D4 | Runner credentials | Runner-held only / core-issued opt-in per connection | **Runner-held by default; core-issued opt-in** (phase 3): GitHub App one-repo tokens yes; for GitLab only with a separate push-only deploy token, labelled as long-lived |
| D5 | GitHub Enterprise Server | Phase 4 / later / never | **Phase 4**, only if someone needs it; the design keeps it cheap |
| D6 | Draft PRs/MRs | Count as opened / wait until ready | **Count as opened** (today's GitLab behaviour; runners never open drafts) |
| D7 | Deleting the branch after a GitHub merge | Rely on the repo setting / core deletes `yoda/*` branches after merge | **Rely on the repo setting**, warn in the link dialog when it is off |
| D8 | Which GitHub checks count | All checks / required checks only | **All checks** now; required-only later if it proves noisy |
| D9 | Unprotected default branch | Warn / refuse to link | **Warn** (Repositories tab, status page) |
| D10 | Event and job names | Rename to `code.*` with a migration / keep `gitlab.*` for both hosts | **Rename** with compatibility for one release |
| D11 | The settings page name | "Code hosts" (โฮสต์โค้ด) / "Repositories" / "Git" | **Code hosts** |
| D12 | Legacy webhook URL | Keep for ever / keep one release then warn / remove | **Keep**, with a banner on the legacy connection suggesting the new URL |

## 13. Not in scope

- Bitbucket, Gitea/Forgejo, Azure DevOps (the interface leaves room; none is planned).
- Creating repositories or webhooks on the host from Yoda (an admin sets up webhooks; the panel shows exactly
  what to enter). Automatic webhook creation is a later option once tokens have admin rights.
- Mirroring code, reading diffs into knowledge, or code review by AI on the host.
- Per-person host accounts (OAuth on behalf of each user): Yoda acts as its bot/App on every host.
