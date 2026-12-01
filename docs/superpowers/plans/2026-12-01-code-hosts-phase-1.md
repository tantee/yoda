# Code hosts, phase 1 (several GitLab instances): implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking. Review each task (diff read, its tests, typecheck) before the
> next one.

**Goal:** Yoda talks to more than one GitLab: several instances (the hospital GitLab and gitlab.com), and several
credentials on one instance (one group access token per group). Repository links reference a connection. The
current single GitLab becomes the first connection on upgrade, losslessly and without admin action. Release
**1.9.0**.

**Spec:** `docs/design/code-hosts-proposal.md`, approved 2026-12-01 with D1–D12 as recommended. This plan covers
phase 1 (§10). Phase 2 (GitHub) gets its own plan and PR.

**Not in phase 1** (moved to phase 2, where the second host type makes them pay off; the owner's decisions are
unchanged):

- The `CodeHost` interface (§4.1). With one host type, phase 1 adds a **connection registry** that returns a
  `GitLabClient` per connection; phase 2 extracts the interface from the GitLab client when the GitHub adapter
  arrives.
- D10's rename of `gitlab.*` events and `gitlab-*` jobs to `code.*`, and `gitlab_project_id` → `external_id bigint`
  (GitHub repository ids). Phase 1 data is GitLab only; renaming twice would only churn.
- `code_host_installations`, GitHub columns, HMAC webhooks.

**Design choices within the spec:**

- **The legacy connection keeps its credentials in the `gitlab.*` settings** (environment or stored), instead of
  moving them into the connection row (§9 step 2). This keeps env locking (`GITLAB_*` set in `.env` stays locked
  in the UI), the settings audit and a clean rollback to 1.8.x without a boot-time re-encryption. The row holds
  its id, name, slug, default and enabled flags. New connections store their token and webhook secret sealed
  in the row (`SettingsStore.seal`, AAD `code_host:<id>:<field>`).
- **Host grouping is computed, not stored**: connections whose base URLs have the same origin form a host group.
  A webhook through any connection of a group matches repos linked through every connection of that group
  (§3.3); calls back to GitLab use each repo's own connection. Uniqueness: a project cannot link the same
  GitLab project id twice within one host group (checked on link, under the project lock).
- `gitlab_deliveries` stays keyed by event UUID (GitLab UUIDs are globally unique); `gitlab_settings` stays for
  rollback; each connection gets its own `last_webhook_at`.

---

## Task 1: Schema and shared types

**Files:** `apps/core/src/db/schema.ts`, `apps/core/drizzle/0029_code_hosts.sql` (generated), `packages/shared/src/code-hosts.ts`,
`packages/shared/src/gitlab.ts`, `packages/shared/src/index.ts`, `apps/core/test/helpers.ts`.

- [ ] `code_host_connections`: `id`, `slug` (unique), `name`, `type` (`gitlab` | `github`, check), `base_url`
      (null for the legacy row), `credential_type`, `token_blob`/`token_key_id`, `webhook_secret_blob`/
      `webhook_secret_key_id`, `scope_label`, `is_default` (partial unique), `enabled`, `legacy` (partial unique),
      `runner_credentials` (`runner` only for now, check), `bot_user_id`, `bot_login`, `last_webhook_at`,
      `last_test_at`, `last_test_ok`, `created_by`, `created_at`, `updated_at`, `version`.
- [ ] `project_repos.connection_id` → `code_host_connections(id) on delete restrict`, nullable (backfilled at
      boot; `not null` in phase 2's constraint migration).
- [ ] Shared zod: `CodeHostConnection` (view: no secrets, `tokenSet`, `webhookSecretSet`, `envLocked`, `hostGroup`,
      `repoCount`, `webhookPath`), `CodeHostCreate`, `CodeHostPatch` (secrets write-only: string sets, `null`
      clears, absent keeps), `CodeHostTestResult`, `RepoLink` gains `connectionId?` and `url?`, `Repo` gains
      `connection: { id, slug, name, type }`, `RepoSearchResult`.
- [ ] `truncateAll` includes the new table.
- [ ] Review: migration SQL reads right, `pnpm -r typecheck`.

## Task 2: Connections service and registry

**Files:** `apps/core/src/code-hosts/{connections,registry,legacy}.ts`, `apps/core/src/local/master-key.ts`,
`apps/core/src/app.ts`, `apps/core/src/server.ts`, tests `apps/core/test/code-hosts.test.ts`.

- [ ] `normaliseBaseUrl` (http(s), no credentials, query or fragment; trailing slash dropped; a relative URL root
      kept), `hostKey` (origin, default port made explicit).
- [ ] Sealed secrets via `settings.seal/open`; a row whose secret does not open reports `secretUnreadable` and gets
      no client.
- [ ] `ensureLegacyConnection(db, settings, opts)` at app build: when `gitlab.url` is set (env or stored), a GitLab
      client is injected (tests), or any `project_repos` row exists, and no legacy row exists, insert it
      (`slug: gitlab`, default when no other default) under an advisory lock; then set `connection_id` on every
      repo that has none. Idempotent.
- [ ] `CodeHostRegistry` (`deps.codeHosts`): `connections()`, `client(connectionId)`, `clientForRepo(repo)`,
      `hostGroup(connectionId)` (ids sharing the origin), `defaultConnection()`, `anyConnected()`, `botUserId(id)`.
      The legacy connection's client is `live.gitlab` (settings-built, unchanged); others are built from their row
      with the outbound policy. Reload after a write here and on `NOTIFY code_hosts` from another instance.
- [ ] Master key rotation, `--finish` and the lost-key reset handle the connection blobs like TOTP seeds.
- [ ] Review + tests: URL rules, seal round trip and AAD binding, legacy creation and backfill, host groups,
      rotation re-wraps blobs.

## Task 3: Wire the registry through core

**Files:** `apps/core/src/gitlab/{webhook,sync,environments,reconcile,import}.ts`, `apps/core/src/runners/merge-requests.ts`,
`apps/core/src/secretary/sweep.ts`, `apps/core/src/routes/gitlab.ts`, `apps/core/src/status/*`, `apps/core/src/knowledge/context-pack.ts`.

- [ ] Every `deps.gitlab` use becomes the repo's connection client (issue sync per link, environments per repo,
      reconcile per link, opening the runner's MR, import). `deps.gitlab` stays as the legacy client only.
- [ ] `handleWebhook(deps, connectionId, …)`: repo lookups (`reposOf`, notes, pipelines, deployments,
      `upsertMergeRequest`) are limited to the receiving connection's host group; `last_webhook_at` per connection
      (and `gitlab_settings` for the legacy one).
- [ ] Routes: `POST /webhooks/gitlab/:id` (token of that connection; unknown, disabled or mismatched → the same
      401); `/gitlab/webhook` reaches the legacy connection only.
- [ ] Review + tests: the existing GitLab suites pass unchanged in behaviour; two connections on two fake GitLabs:
      each repo's calls go to its own GitLab with its own token; a webhook on connection A never touches a repo of
      a different host; the same host with two tokens shares webhooks.

## Task 4: Admin and project API

**Files:** `apps/core/src/routes/code-hosts.ts`, `apps/core/src/routes/gitlab.ts`, `apps/core/src/settings/tests.ts`.

- [ ] `GET /admin/code-hosts`, `POST`, `PATCH /:id` (with `version`), `DELETE /:id` (409 while repos are linked; the
      legacy row cannot be deleted), `POST /admin/code-hosts/test` (draft values, or `id` for saved secrets),
      `POST /admin/code-hosts/:id/default`. The legacy row's URL, token and secret are edited through the existing
      `gitlab.*` settings (env locks shown).
- [ ] Settings audit rows for every write (`code_host.created/updated/deleted`, fingerprints only).
- [ ] Test: SSRF guard, `GET /user`, token scopes and expiry (warning under 30 days), cached bot user.
- [ ] `GET /projects/:id/repo-search?connectionId&search` (project managers; GitLab `membership=true&search=`, 20
      per page); `POST /projects/:id/repos` takes `{ connectionId?, path }` or `{ url }` (the host picks the
      connection; default otherwise); duplicate within the host group → 409.
- [ ] `GET /admin/gitlab` keeps answering for the legacy connection; `GET /admin/code-hosts/:id/status` per connection.
- [ ] Review + tests (auth, write-only secrets, audit, test endpoint against the fake, search, link by URL).

## Task 5: Portal

**Files:** `apps/portal/app/components/settings/CodeHosts.vue` (+ dialog), `apps/portal/app/pages/admin/settings/[page].vue`,
`apps/portal/app/utils/settings.ts`, `apps/portal/app/components/project/ReposTab.vue` (+ link dialog),
`apps/portal/app/components/workItem/CodePanel.vue`, `apps/portal/i18n/locales/{th,en}.json`.

- [ ] *System settings › Code hosts* (the GitLab page renamed; path kept): the list (name, base URL, credential,
      status chip, default star, repos, last webhook), add/edit dialog (GitLab only in phase 1), test result,
      webhook URL and secret per connection, delete/disable/default. The legacy connection's edit shows the
      existing GitLab settings card (env locks, generate secret).
- [ ] Repository tab: host and connection per repo; "Link a repository" dialog with connection picker, debounced
      search and "paste a URL".
- [ ] Review + component tests where the portal has them (i18n keys, settings nav).

## Task 6: Runner repo identity (additive; §5.5)

**Files:** `apps/core/src/knowledge/context-pack.ts`, `apps/runner/src/{core,git}.ts`, `apps/runner/test/*`.

- [ ] Context pack repos gain `host` (`gitlab.example.org`) and `connection` (slug). The runner looks up
      `repos["<host>/<path>"]` first, then `repos["<path>"]`; nothing else changes (another worker owns the runner
      install).
- [ ] Review + tests.

## Task 7: Docs and release 1.9.0

- [ ] `docs/operations.md` GitLab section → code hosts (several connections, per-connection webhook URL, group
      tokens, the legacy URL), `docs/design/code-hosts-proposal.md` status, CHANGELOG `1.9.0`, versions as in 1.8.2.
- [ ] Full core, portal and runner suites; typecheck; PR with a checkbox test plan; CI green.
