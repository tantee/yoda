# Code hosts, phase 2 (GitHub): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking. Review each task (diff read, its tests, typecheck) before the
> next one.

**Goal:** GitHub (github.com) as a code host next to GitLab: a **GitHub App** for organisations (the manifest flow,
installations, per-installation tokens, one webhook) and **personal access tokens** (fine-grained or classic) for
personal accounts. Repos, issues, pull requests, comments, checks and deployments work as they do with GitLab: a
pull request opened accepts the implement task, and every repo merged approves the review. Release **1.14.0**
(after phase 1's 1.9.0, the runner install's 1.10.0, the secretary intake's 1.11.0, the chat composer's 1.12.0 and the extension store's 1.13.0).

**Spec:** `docs/design/code-hosts-proposal.md` §3–§8, §10 phase 2, approved with D1–D12 as recommended (D2 App for
organisations, D3 manifest flow, D6 drafts count as opened, D7 rely on the repo's delete-branch setting, D8 all
checks count, D10 rename events). Builds on phase 1 (`2026-12-01-code-hosts-phase-1.md`, PR #59).

**Not in phase 2:** core-issued runner credentials (phase 3; runners keep their own git credentials), GitHub
Enterprise Server (phase 4: only `https://github.com` connections are accepted now), the GitHub App's failed-delivery
redelivery (the nightly reconcile catches lost pull request events; redelivery comes with phase 3's App work).

**Decisions within the spec:**

- **D10, events:** `gitlab.*` event types become `code.*` (`code.mr_opened` … `code.note`, `code.issue_synced`),
  with `host` and `connectionId` in new payloads; a migration renames stored rows, and the timeline labels become
  host-neutral. **Job queue names stay** (`gitlab-issue-sync`, `gitlab-mr-effect`, …): they are invisible, and
  renaming a pg-boss queue risks stranding jobs queued before an upgrade. Task reasons (`mr_opened_in_gitlab`,
  `merged_in_gitlab`) stay, as stored history reads them; the note texts name the host.
- **`external_id bigint`:** `project_repos.gitlab_project_id` becomes `external_id bigint` (GitHub repository ids
  are past one billion and grow); the shared `Repo` keeps `gitlabProjectId` one more release as an alias.
- **The `CodeHost` interface** (§4.1) is extracted now: `GitLabHost` wraps today's client, `GitHubHost` is new, and
  sync, reconcile, environments, import, the repo picker and opening the runner's change request call the interface.
- GitHub repos are addressed by `owner/repo` (kept current from webhook payloads) and matched by repository id.

---

## Task 1: Schema, shared types, event rename

- [ ] Migration `0032_code_hosts_github`: `code_host_connections` gains `app_id`, `app_slug`, `client_id`; the
      credential check allows `app`, `fine_grained_pat`, `classic_pat`; `code_host_installations` (`connection_id`,
      `installation_id bigint`, `account_login`, `account_type`, `repository_selection`, `suspended_at`, unique per
      connection); `project_repos.gitlab_project_id` → `external_id bigint` and `installation_id bigint`;
      `merge_requests.head_sha`, `draft`; `UPDATE events SET type = 'code.' || substr(type, 8) WHERE type LIKE 'gitlab.%'`.
- [ ] Shared: `EventType` `code.*`; `CodeHostCreate` as a union (GitLab, GitHub token); `CodeHostConnection` gains
      `appSlug`, `installations`; `GitHubManifestStart`, `GitHubManifestComplete`; `Repo.externalId`.
- [ ] Portal timeline labels for `code.*`.
- [ ] Review: migration SQL, typecheck, existing suites green after the mechanical renames.

## Task 2: The `CodeHost` interface and the GitLab adapter

- [ ] `code-hosts/host.ts`: neutral types (`HostRepo`, `HostIssue`, `HostChangeRequest`, `HostEnvironment`,
      `HostDeployment`), the interface, `hostFor(deps, connection)` / `hostForRepo(deps, repo)`.
- [ ] `GitLabHost` over `GitLabClient` (behaviour unchanged); callers move to the interface: issue sync, reconcile,
      environments, import, repo search, link, opening the runner's MR.
- [ ] Review: all GitLab suites unchanged.

## Task 3: GitHub client and adapter

- [ ] `github/client.ts`: requests through `outboundFetch` (the connection's policy), `Bearer` token, API version
      header, retries like the GitLab client, errors without URL or token. App auth: an RS256 JWT from the private key
      (node `crypto`), installation tokens (`POST /app/installations/{id}/access_tokens`, narrowed to one repository and
      the permissions core needs, cached until five minutes before expiry).
- [ ] `GitHubHost`: whoami, getRepo, searchRepos (PAT: `/user/repos`; App: `/installation/repositories` per
      installation), issues (create, get refusing PRs, update body, comment, find by marker among the bot's issues),
      pull requests (open, idempotent on "already exists"; related to an issue through its timeline's cross-references),
      environments (environments + the latest successful deployment status's `environment_url`; `production_environment`
      → tier `production`), checks (§4.4 aggregation over check runs and commit statuses), default branch protection.
- [ ] `test/fake-github.ts` and `github-client.test.ts`.

## Task 4: GitHub webhooks and checks

- [ ] `POST /webhooks/github/:id`: raw JSON body (an encapsulated content-type parser), `X-Hub-Signature-256` HMAC
      verified in constant time before parsing, `X-GitHub-Delivery` de-duplicated, the same 401 for every refusal.
- [ ] Events: `ping`; `pull_request` → `upsertMergeRequest` (fork rule: head repo id = base repo id; draft kept; head
      sha stored); `issue_comment` on issues → the note path (bot by id, marker); `check_suite`, `check_run`, `status`,
      `workflow_run` → queue `code-checks-refresh` for open PR rows with that head sha; `deployment_status` (success)
      → `upsertDeployment`; `installation`, `installation_repositories` → installations; repository renames → path.
- [ ] `code-checks-refresh`: aggregate, store, record `code.pipeline` and notify on failure exactly as GitLab
      pipelines do (shared helper).
- [ ] Review + tests: signatures, replay, forks, drafts, checks aggregation, notes, deployments, installations, and the
      step logic (PR opened accepts implement; all repos merged, mixed GitLab and GitHub, approves the review).

## Task 5: Admin API for GitHub

- [ ] `POST /admin/code-hosts` takes a GitHub token connection (base URL `https://github.com`); test: `GET /user`,
      token kind (fine-grained `github_pat_` / classic, classic scopes from `X-OAuth-Scopes`), rate limit.
- [ ] Manifest flow: `POST /admin/code-hosts/github/manifest` (owner, app name, slug) → the GitHub form URL, the
      manifest and a `state` (random, single use, bound to the admin and the draft, one hour); `POST
      /admin/code-hosts/github/manifest/complete` (`code`, `state`) → converts within GitHub's hour, stores the App id,
      slug, client id, private key and webhook secret sealed, drops the client secret, creates the connection.
- [ ] `POST /admin/code-hosts/:id/installations/refresh`; the installation webhook does the same.
- [ ] Review + tests against the fake.

## Task 6: Portal

- [ ] Code hosts: "Add" menu (GitLab, GitHub App, GitHub token); GitHub token dialog; the App dialog posting the
      manifest to GitHub; `/admin/code-hosts/github/callback` page completing it; installations under an App row with
      "Install on another account" and Refresh; GitHub webhook panel (App: nothing to set up; token: repo/org webhook
      steps, JSON content type, the events).
- [ ] Repository tab, work item code panel, timeline: host icons and reference style (`group/app!7`, `owner/app#7`).
- [ ] Component tests; i18n th/en.

## Task 7: Docs and release 1.14.0

- [ ] Operations section 7, admin guide, proposal status; CHANGELOG `1.14.0`; versions.
- [ ] Full suites, PR with a checkbox test plan, CI green.
