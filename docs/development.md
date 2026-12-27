# Development

How to run Yoda from source, test it, build the images, and the reference for the GitLab integration and runners.
For the user-facing guides see [the documentation index](README.md); for production see the
[operations runbook](operations.md). Changes per release: [CHANGELOG.md](../CHANGELOG.md).

pnpm monorepo: `apps/core` (Fastify + Drizzle), `apps/portal` (Nuxt 4 SPA), `apps/runner`, `packages/shared`.
## Requirements

- Node 22 (`.nvmrc`), pnpm 10 (via `corepack enable`), Docker
- [gitleaks](https://github.com/gitleaks/gitleaks): `brew install gitleaks`

## Dev setup

```bash
pnpm install            # also installs the lefthook git hooks (gitleaks pre-commit)
cp .env.example .env    # adjust ports if needed
docker compose up -d    # postgres, rustfs (S3), keycloak, mailpit (bound to 127.0.0.1)
pnpm --filter @yoda/core db:migrate
pnpm dev                # core on PORT, portal on PORTAL_PORT
```

The root `.env` is loaded automatically by `pnpm --filter @yoda/core dev`, `db:migrate` and
`pnpm --filter @yoda/portal dev` (so `PORTAL_PORT` and `NUXT_PUBLIC_*` apply). For local dev set
`BOOTSTRAP_ADMINS=somchai` in your `.env` to get an admin on first login. Never set a common real
username against the organisation's Keycloak.

### Object storage (RustFS)

The S3 API is on `127.0.0.1:${S3_PORT:-9000}` and the web console on `127.0.0.1:${S3_CONSOLE_PORT:-9001}`;
log in to the console with `S3_ACCESS_KEY` / `S3_SECRET_KEY`. Both ports are set in `.env`.

**Migrating from MinIO.** The `rustfsdata` volume starts empty. Before switching, copy existing objects
from the old MinIO endpoint to RustFS with `aws s3 sync` (or `mc mirror`) using each endpoint's
credentials. Afterwards remove the old volume with `docker volume rm <project>_miniodata`. A `.env`
copied from the old example still works (compose passes whatever `S3_*` is set) but should switch to
the new dev secret from `.env.example`.

Keycloak dev realm `yoda` is imported from `infra/keycloak` (dev test users, password `dev`; see
`infra/keycloak/README.md`). If you change `KEYCLOAK_PORT`, update `OIDC_ISSUER` and
`NUXT_PUBLIC_KEYCLOAK_URL` to match.

`infra/postgres/init.sql` only creates the `yoda_test` database (the `vector` and `pg_trgm` extensions come from the migrations) and only runs on a fresh Postgres volume. To
re-run it: `docker compose down -v && docker compose up -d` (this deletes dev data).

## Tests

Tests need Postgres and a `yoda_test` database (created by `init.sql`):

```bash
pnpm typecheck
pnpm test            # uses TEST_DATABASE_URL, default postgres://yoda:yoda@localhost:5432/yoda_test
```

## Containers and production

```bash
YODA_IMAGE_PREFIX=yoda YODA_VERSION=latest docker compose -f docker-compose.yml -f docker-compose.prod.yml up --build -d
```

Images: `core` (`node dist/server.js`), `portal` (`node .output/server/index.mjs`), `runner` and `backup`,
named `${YODA_IMAGE_PREFIX}/<name>:${YODA_VERSION}` by the overlay. Both are required (locally `yoda` and
`latest`, giving `yoda/core:latest` and so on; there is no default prefix, so a deploy host never pulls a
`yoda/...` image from Docker Hub by mistake); a deploy host pulls the release from the registry and pins both in
`release.env` (see the runbook, `docs/operations.md`).
The core server runs the migrations itself when `MIGRATE_ON_START=true` (the default, so a plain
`docker run` works). The prod overlay sets it to `false` and runs a one-shot `migrate` service
(`node dist/migrate.js`, same image) first; core starts only after it completes, so only one
container ever migrates. Configuration is environment-only:

- core: `DATABASE_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_JWKS_URL` (optional), `STAFF_GROUP`,
  `BOOTSTRAP_ADMINS`, `MIGRATE_ON_START` (`true`|`false`)
- health: core `GET /health` (liveness, with the version) and `GET /ready` (200 when the database,
  storage and job queue answer within 2 s each, else 503; `{ status, checks }`); portal `GET /health`.
  The overlay's healthchecks use them, and the portal waits for a healthy core.
- core object storage (the compose `rustfs` service): `S3_ACCESS_KEY`, `S3_SECRET_KEY` (required; the
  overlay also uses them as the RustFS credentials), `S3_REGION` (`us-east-1`), `S3_BUCKET` (`yoda`,
  created on startup). `S3_ENDPOINT` is fixed to `http://rustfs:9000` by the overlay.
- RustFS in prod: bind-mounted data directories must be owned by the image's `rustfs` user. The image
  has no healthcheck, so core only waits for the container to start and relies on
  `restart: unless-stopped` if RustFS is not ready on first start.
- core AI: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENAI_BASE_URL` (all optional; jobs whose provider
  has no key are unavailable), `AI_MODEL_DRAFT` (`anthropic:claude-opus-5-5`), `AI_MODEL_FAST`
  (`anthropic:claude-haiku-5-5`), `AI_EMBEDDING_MODEL` (empty = no embeddings, trigram search only),
  `AI_WORKERS` (2). A model id missing from `apps/core/src/ai/prices.json` is logged at startup and
  refused for projects with a budget.
- portal: `NUXT_CORE_URL`, `NUXT_PUBLIC_KEYCLOAK_URL`, `NUXT_PUBLIC_KEYCLOAK_REALM`,
  `NUXT_PUBLIC_KEYCLOAK_CLIENT_ID` (read at runtime, not baked into the image)
- ports: `CORE_PORT` (4000), `PORTAL_PORT` (3000), published on `127.0.0.1` (`CORE_BIND`, `PORTAL_BIND`)
  for a reverse proxy in front; Postgres and RustFS publish no ports in the overlay (use `docker compose exec`)

Inside containers:

- `DATABASE_URL` must use the compose service host (`postgres`), not `localhost`, e.g.
  `postgres://yoda:...@postgres:5432/yoda`. Compose also reads the root `.env` for interpolation, so
  do not leave the dev `localhost` URL there when running the overlay.
- `OIDC_ISSUER` must equal the browser-facing token `iss`. Core fetches the signing keys from
  `OIDC_JWKS_URL` when set (e.g. Keycloak's internal address,
  `http://keycloak.internal.example.org/realms/yoda/protocol/openid-connect/certs`), otherwise from
  `${OIDC_ISSUER}/protocol/openid-connect/certs`, which must then be reachable from the core container.
  Tokens are checked against `OIDC_ISSUER` either way.

- Postgres: the overlay requires `POSTGRES_PASSWORD` (and takes `POSTGRES_USER` / `POSTGRES_DB`,
  default `yoda`) instead of the dev password; `DATABASE_URL` must use the same credentials. Postgres
  only applies them when it creates a fresh `pgdata` volume, so change an existing database's password
  with `ALTER ROLE` as well.
- The dev `keycloak` and `mailpit` services are behind the `dev-only` profile in the overlay and never
  start in production: sign-in uses the organisation's Keycloak at `OIDC_ISSUER`.

- Backups: the overlay's `backup` service (image `backup`, `ops/backup`) writes
  `pg-<YYYYMMDD-HHMM>.dump` (`pg_dump -Fc`) and `storage-<YYYYMMDD-HHMM>/` (a mirror of the bucket) to
  the `backups` volume every day at `BACKUP_AT` (`02:00`, Asia/Bangkok), updates a `latest` marker and
  deletes backups older than `BACKUP_KEEP_DAYS` (14). A failed run is retried 3 times, 15 minutes
  apart; the container turns unhealthy when the last backup is older than 26 hours (a new container
  gets 26 hours for its first one). Only one backup or restore runs at a time (a lock on the volume).
  The volume lives on the same host: copy it off
  the server as well. Back up now with `docker compose ... run --rm backup --now`. To restore, stop
  `core` and `portal`, run `docker compose ... run --rm -e RESTORE_CONFIRM=yes --entrypoint restore.sh
  backup <stamp|latest>` (`pg_restore --clean --if-exists` plus a sync of the bucket), then run
  `migrate` and start the services again. Restoring into an empty database is the clean path: tables
  that are not in the backup are left in place. `ops/backup/restore-check.sh` (dev only) runs the whole
  round trip against the dev stack on a scratch database and bucket and prints `restore ok`.

Production secrets come only from the deploy environment / CI variables, never from committed files.
The dev compose services use throwaway credentials and must not be exposed publicly.

## GitLab integration

GitLab is optional: with `GITLAB_URL` / `GITLAB_TOKEN` unset the portal works as before and GitLab
features show "not connected". Configure core with:

- `GITLAB_URL`: the GitLab base URL, e.g. `https://gitlab.example.org`
- `GITLAB_TOKEN`: a personal (or group/project) access token of a dedicated bot user with the `api`
  scope, and at least Developer access to every repository linked in the portal
- `GITLAB_WEBHOOK_SECRET`: a random string of at least 16 characters
- `PORTAL_URL`: the portal's public base URL (links from GitLab issues back to the portal)

The token and secret come only from the deploy environment; never commit them.

**Webhook.** In each linked GitLab project (or once on the group), Settings → Webhooks:

- URL: `<PORTAL_URL>/api/gitlab/webhook` (shown on the portal's admin GitLab page). The portal's
  `/api` proxy forwards the `X-Gitlab-Token` / `X-Gitlab-Event-UUID` headers and the raw JSON body to
  core's `/gitlab/webhook` unchanged; core's own `/gitlab/webhook` works too if it is reachable.
- Secret token: the value of `GITLAB_WEBHOOK_SECRET`
- Trigger: **Merge request events**, **Pipeline events**, **Comments** (notes)
- Keep SSL verification enabled for an HTTPS portal.

GitLab does **not** retry a failed delivery by itself, and it disables a webhook that keeps failing. If
the portal was down or answered with an error, open the webhook's **Recent events** in GitLab and use
**Resend request** for each failed delivery (re-enable the webhook first if GitLab disabled it). Resending
a delivery that was already processed is harmless: MR states, notes and pipelines are recorded once. As a safety net, core also pulls the
merge requests related to each portal issue when a code-change task starts and on every secretary sweep
(every 15 minutes) for work items whose code is in progress or under review.
That covers items with a portal issue only; since 1.128.5 `code-mr-pipeline-sweep` also asks the host about open merge
requests that something waits for ([design](design/repo-order-and-mr-watch.md#merges-without-a-webhook-11285)).

The admin GitLab page shows whether core is configured, whether GitLab is reachable, the bot user and
the time of the last webhook.

**Branch health and releases (1.45).** Core keeps each open merge request's target branch, commits behind, conflict
flag and changed files (`merge_requests` health columns): the job `code-mr-health` refreshes one after its webhook,
a merge into its target queues the others on that target, and `code-mr-health-sweep` runs nightly (`45 4 * * *`).
Overlaps (other open merge requests changing the same files) are computed when read. Updating a branch on GitLab
opens a temporary merge request from the target into the item's branch, merges it (no squash, source kept) and
closes it on a conflict; on GitHub it is `PUT /pulls/{n}/update-branch`. A confirmed release plan runs as the
`release-merge` job, one merge at a time; it waits 60 s while a pipeline runs and stops at the first refusal
(`host_<code>`). Code lives in `apps/core/src/streams/` and `apps/core/src/releases/`; the host adapters add
`changeRequestHealth`, `updateChangeRequestBranch`, `mergeChangeRequest`, `createBranch`, `createTag`,
`createRelease` and `tagCommit`. On a GitHub App these write calls ask for `contents: write` for their one
repository.

**Conflict resolution and release trains (1.46).** *ให้ AI แก้ conflict* (`POST /merge-requests/:id/resolve-conflicts`)
creates a `conflict_resolutions` row and a `resolve-conflicts` agent task with write access to
`yoda/<8 hex>-resolve-<n>`. Runner 1.46 (`apps/runner/src/resolve.ts`, `git.ts` `startMerge`/`finishMerge`) merges
the target into that branch, lets the agent resolve the conflicted files, refuses to commit while markers remain,
runs the dev-profile checks in its sandbox and opens a merge request into the item's branch; the submission carries
`resolution` (commit, conflicted files, notes, checks, sandbox). The runner also sends the
**resolution delta** (`git merge-tree --write-tree` of the item and target commits, then `git diff` of that tree,
markers included, against the head; capped at 100 000 characters), and a checks-only run computes it again. Core
sets `proposed` only when the checks passed in a sandbox at the pushed commit and confidence is not low, else
`needs_attention`. The page shows the delta (falling back to the host's `compareDiff` item → head without one); a
cut or unreadable diff blocks confirm (`diff_incomplete`). The scope is `known` and clean only when the delta lists
nothing but conflicted files and the host's lists agree (item → head ⊆ the target's merge-base compare ∪ conflicted);
the confirmation records `scoped`, and `releases/gate.ts` follows only scoped resolutions. Editors are the people
whose emails match the commits after the agent's head (`editors`); they, the latest checks' requester and the owners
of the runners that ran either task do not confirm, and an unmatched commit blocks it (`editor_unknown`). Confirming binds both heads with a 60-minute expiry and
queues `conflict-resolution-apply`, which re-checks the confirmer, the expiry and both heads, then merges the
resolution's merge request sha-pinned (`mergeChangeRequest`); the merge commit comes from the host's answer or the
merged change request (`getChangeRequest`), never the branch head. Reject closes it (`closeChangeRequest`); *recheck*
runs a checks-only task on the same branch. The merge gate counts an earlier review across an applied resolution
(`releases/gate.ts` `reaches`) when someone independent confirmed it. Trains (`release_trains`) are ticked by
`release-train-tick` (`*/15 * * * *`, `apps/core/src/releases/trains.ts`): `leadDays` before a departure it opens a
release with the ready items and carries over held or unmerged ones (`release_items.carried_from`), keeping a
person's hold (`held_reason`), then on departure notifies and advances `next_departure`. Code lives in
`apps/core/src/conflicts/` and `apps/core/src/releases/`.

**Local try-out (DEV ONLY).** `FAKE_GITLAB_PORT=4100 FAKE_GITLAB_PROJECTS=demo/app pnpm --filter @yoda/core fake-gitlab`
runs the in-memory FakeGitLab used by the tests. Start core with `GITLAB_URL=http://127.0.0.1:4100`,
any placeholder `GITLAB_TOKEN` (e.g. `fake-dev-token`) and a placeholder `GITLAB_WEBHOOK_SECRET`, then
post webhooks with `curl` using that secret. Never point a real deployment at it. To try a runner
against it, add `FAKE_GITLAB_ANY_BRANCH=1` (the fake hosts no git, so MRs open from any branch) and give
the runner a `clonePath` whose `origin` is a local bare repo.

## Runners

A runner is a program on a staff machine or a server that works AI tasks with a coding agent (Claude
Code, Codex or OpenCode; [parity matrix](design/coding-agents-parity.md)). It talks to core's MCP endpoint (`<core>/mcp`) with a runner token, works in a git
worktree on a `yoda/<8hex>-<slug>` branch, pushes that branch, and core opens the merge request. Runners
act for their owner: results and notes show as "AI on behalf of <owner>".

**Add a runner.** In the portal's **Runners** page, staff add runners for their own machines; admins add
server runners and choose the staff owner. Pick the account type, capabilities (`code-change`, `analyze-repo`,
`run-tests`, `agent`; an **infra** runner has `infra`, and optionally `infra-apply`, see [Infrastructure assets](#infrastructure-assets)), mode (on demand or unattended), max concurrency and optional working hours. The dialog then shows a
**one-time pairing code** (`ABCD-2345`, 15 minutes, once) and the command that installs and pairs the runner on the
machine; the machine trades the code for its token (`POST /runner-pairing`), so the token is never shown or copied.
**Pair a machine…** on an existing runner makes a new code; redeeming it replaces the runner's token. With **Show
the token instead of a pairing code** the token (`yoda_rt_…`) is shown once, for runners configured by hand (the
server runner container). Use a **dedicated runner per machine**, and revoke it in the portal if the machine is
lost; a revoked token stops working at once.

**Account types.** A runner on a **personal subscription** works tasks only on demand
(`yoda-runner work <taskId>`); unattended claims are refused (`personal_unattended_not_allowed`, and
`yoda-runner start` exits with code 2). An admin can turn on "Allow personal subscriptions unattended"
in the runner settings, but only after checking the provider's current terms. API-key and org-plan
runners can work unattended.

**Install.** On macOS and Linux (Windows: inside WSL), as the user the runner works as:

```sh
curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh -s -- --pair https://yoda.example.org ABCD-2345
```

`install-runner.sh` checks Node.js 22+, git and the agent CLI and installs what is missing (asked first), verifies
the release signature (the minisign release key, checked with Node) and the checksum of `yoda-runner-<version>.mjs`
(the runner and its dependencies in one file), installs `yoda-runner` in `~/.local/bin`, then runs `yoda-runner pair`
(or `setup`) and offers the background service. On a runner that is already configured, running it again is an
upgrade in place: no setup, pairing or questions, the config kept, the service restarted (`--setup` or `--pair` to
run those on purpose). Step by step: [install guide, Install a runner](guides/install.md#install-a-runner).
From this repo instead: `pnpm --filter @yoda/runner build:standalone`, then `node apps/runner/dist/yoda-runner.mjs …`.

**Commands.**

- `yoda-runner setup`: asks for the Yoda address and a pairing code (or a token), tests it against core
  (`GET /runner/info`), then the agent (`claude`, `codex` or `opencode`), the repositories (picked from those linked to the
  projects the runner's owner sees: an existing clone, or cloned into the work directory) and the tasks at once.
  `yoda-runner pair <url> <code>` does the same with the code given; `--yes` takes every default. Rerunning
  `setup` or `pair` on an already configured runner offers to change the coding agent (default no; `--yes` or no
  terminal keeps it); `pair` for the same Yoda on a one-instance runner updates that instance.
- `yoda-runner agent [claude|codex|opencode]`: shows the current coding agent and, for each agent, whether its CLI is
  installed (with its version) and signed in (doctor's checks); with no argument on a terminal it asks which to use.
  A name switches `executor` in the runner config (`YODA_RUNNER_CONFIG` honoured; 0600, atomic, schema-validated,
  everything else kept) with no reinstall or upgrade. A missing CLI prints the pinned install
  (`@openai/codex@0.179.0`, `@opencode/cli@2.6.7`, `@anthropic-ai/claude-code@2.1.332`, or
  `install-runner.sh --executor NAME`); a terminal offers the npm install, default no, and non-interactive runs
  print instructions only. Prints the sign-in step (`CODEX_HOME=<codexHome> codex login` or an API key;
  `opencode auth login` or a provider key; `claude` then `/login` or its key), restarts an installed background
  service and prints `doctor` for the new agent. OpenCode login is read from `opencode auth list --format json`
  (v2.x, boolean only) or its text output (1.2.x `N credentials`, v2.x `stored` rows); another 1.x or 2.x than
  the pinned version prints an `ok opencode version` line with the pinned install command, any other major a `fail`.
- `yoda-runner tui`: a dependency-free terminal menu (also bare `yoda-runner` on a terminal; scripts and
  non-terminals keep the usage) showing version, configured instances, current agent with each CLI/sign-in,
  service state, setup scan setting and doctor summary, with actions to switch agent, show sign-in/install
  guidance, run doctor, restart the service, turn the setup scan on or off, scan this machine's Claude Code setup
  (a summary shown there, nothing sent), refresh and exit. Arrows/number keys/Enter/Esc/q and Ctrl+C; restores the terminal.
- `yoda-runner baseline [status]`: whether a Yoda admin may list this machine's Claude Code setup (`allowSetupScan`,
  off by default) and what a scan sends. `baseline allow [on|off]` (or `baseline enable` / `baseline disable`)
  changes it in the runner config (atomic, validated, everything else kept) and restarts an installed service; it
  exits 1 when the service did not restart, because it then still uses the old setting. `baseline scan` prints the
  list here and sends nothing.
- `yoda-runner instance add | list | remove <name>`: the Yoda instances this runner works for.
- `yoda-runner doctor`: the config, each instance's token, mode, limits and clock (a skew over 30 s warns, over 2 min
  fails: leases need it), the agent CLI and its login, git, and `git ls-remote` access to every repository. A
  missing CLI or sign-in message points to `yoda-runner agent <name>` to switch agents.
- `yoda-runner service install | uninstall | start | stop | restart | status | logs [-f]`: a systemd `--user` unit
  (Linux; `loginctl enable-linger` keeps it running after logout) or a launchd agent (macOS, log in
  `~/Library/Logs/yoda-runner.log`) running `yoda-runner start`. It restarts after a failure, but not after exit 1
  (rejected token, bad config) or 2 (on-demand runner, personal subscription unattended).
- `yoda-runner upgrade [--version X.Y.Z]`: downloads the release's signed `SHA256SUMS`, checks `install-runner.sh`
  against it and runs it with `--upgrade`, which checks the runner bundle again, checks that it starts with this
  Node.js, replaces it and restarts the service. It asks nothing, and it uses the mirror the runner was installed from
  (`--base-url`, remembered in `~/.local/lib/yoda-runner/release-base-url`). The runner sends its version to core
  (`x-yoda-runner-version`), and the portal marks a runner older than core.
- `yoda-runner auto-update [status|on|off]` (1.117.16): the installed background service upgrades itself
  (`auto-update.ts`): first check 3 to 15 minutes after the start, then every `autoUpdateHours` give or take 10%, both
  fixed per runner by a hash of its host and instances. A newer release waits until no slot is taken, holds every slot, and runs
  `install-runner.sh --upgrade --unattended`, which replaces the runner and restarts nothing: `systemctl restart` or
  `launchctl kickstart -k` from inside the service would kill the installer too. The service then exits with 75, and
  systemd (`Restart=on-failure`) or launchd (`KeepAlive`) starts the new version. It is off, with one log line, unless the
  process is the service itself (its control group, or launchd's `XPC_SERVICE_NAME`) and would be started again.
- The infra runner (1.124.0): `infra-update.ts` is root's half of its update (systemd timer, `yoda-runner infra-update
  run`), `infra-drain.ts` the service's half, `infra-tui.ts` and `infra-doctor.ts` its menu and doctor. Root's half must
  never read anything the infra user can write; the process ending and the exit code of `infra-contact` are all it learns.
  The same goes for the installer and the person who runs it: root's files are written with `root_write` (the text as an
  argument), never copied from `$tmp`.
  `YODA_SYSTEMD_TEST=1 pnpm exec vitest run --project runner infra-update-systemd` runs the real installer and timer in a
  privileged Debian container with its own systemd (about 5 minutes, needs docker). When `NODE_VERSION` in
  `install-runner.sh` changes, change the two `NODE_SHA256_*` lines with it.
- Linked repositories (1.117.20, `auto-repos.ts`): `yoda-runner start` asks each instance's `GET /runner/info` at the
  first poll and every 5 minutes, and adds the repositories it does not have as `{ "cloneUrl": … }`, to the running
  config (the next poll advertises them) and to the file (under its lock, read again first). Each one is a log line
  `added repo <host>/<path> (linked to project …)`. It never changes or removes an entry, takes repositories only from
  that answer, and a failure is logged once and never holds up polling. When the file cannot be written, the added
  repositories last until the restart, which finds them again. Infra runners and `yoda-runner work` do not do this.
- `yoda-runner config show` (tokens masked), `mcp-config`, `version`.

**The config** lives in `~/.config/yoda-runner/config.json` (0600, or the path in `YODA_RUNNER_CONFIG`). Setup
writes it; by hand it looks like this (placeholders only):

```json
{
  "version": 2,
  "executor": "claude",
  "maxConcurrent": 3,
  "maxTurnsMinutes": 480,
  "idleMinutes": 60,
  "permissionMode": "acceptEdits",
  "extraArgs": ["--model", "sonnet"],
  "autoUpdate": true,
  "autoUpdateHours": 6,
  "autoRepos": true,
  "autoReposOff": ["gitlab.example.org/group/huge"],
  "instances": [
    {
      "name": "yoda",
      "coreUrl": "https://yoda.example.org/api",
      "token": "yoda_rt_<from pairing>",
      "repos": {
        "gitlab.example.org/group/app": { "clonePath": "~/src/app" },
        "gitlab.example.org/group/lib": { "cloneUrl": "https://gitlab.example.org/group/lib.git" }
      },
      "maxConcurrent": 2,
      "pollSeconds": 30
    },
    { "name": "lab", "coreUrl": "https://yoda-lab.example.org/api", "token": "yoda_rt_<from pairing>", "maxConcurrent": 1 }
  ]
}
```

**Time limits (1.117.38).** An agent that keeps working is not stopped after an hour any more. `idleMinutes` (default 60)
stops one that shows no sign of work for that long: no output and no tool call. Waiting for a person's approval does not
count, nor does the time the machine sleeps. A command prints nothing until it ends, so keep it longer than your longest
one. `maxTurnsMinutes` (default 480, at most 1440; it was 60 before) stops an agent however busy it is; a config that
still says `60` keeps the old limit until you raise or remove it. Agent tasks (research, analysis, onboarding, UI mockups, …) follow the
same rule on Claude Code, Codex and OpenCode: no task or preset has a time limit of its own any more. The failure reason names the limit: `timed out: no output for 60 min` or
`timed out after 480 min`, and `yoda-runner doctor` shows both. Core has no limit of its own on a workflow task's run: it
stays live while the runner's heartbeats arrive. It ends an agent task's run 24 hours (the most `maxTurnsMinutes` may be)
plus 10 minutes after its start, a UI mockup's 20 minutes later still, in case a runner never did.

The rule is the runner's, so **update the runner**. One older than 1.117.38 stops every agent at its own
`maxTurnsMinutes`, 60 minutes unless its config says more, however busy the agent is.

Everything outside `instances` is shared (agent, tool lists, `workRoot`, `pollSeconds` default); switch the agent
with `yoda-runner agent <name>` (or `yoda-runner tui`, or by rerunning setup and accepting the offer) rather than
editing this file by hand. Each instance has
its own URL, token, repos, `maxConcurrent` (at most the runner's max concurrency in the portal: core refuses claims
beyond it with `at_capacity`) and work directory (`<workRoot>/instances/<name>` unless it sets `workRoot`). The
top-level `maxConcurrent` caps tasks at once over all instances (default: the sum). One `yoda-runner start` polls
every instance: an instance whose core is down is retried every `pollSeconds`, one that stops (revoked, on demand)
leaves the others working, and a machine that cannot work at all (exit 3) stops them all. `repos` maps
`<host>/<path>` (`gitlab.example.org/group/app`; a bare `group/app` from older configs still works) to an existing local clone (`clonePath`) or a URL cloned once (`cloneUrl`; keep credentials out of the URL
and use a git credential helper). `YODA_CORE_URL` and `YODA_RUNNER_TOKEN` override the URL and token of the only
instance (or of `YODA_RUNNER_INSTANCE`), and `YODA_RUNNER_AUTO_UPDATE` (1 or 0) overrides `autoUpdate`.
`autoRepos` (default true; `YODA_RUNNER_AUTO_REPOS` overrides it) adds linked repositories by itself, for all instances. A
repository deleted from `repos` therefore comes back while it is linked: name it in `autoReposOff` (`<host>/<path>` or the
bare path), delete it from `repos` and restart the service. **A version 1 config** (one instance at the top level: `coreUrl`, `token`,
…) is moved to this format automatically, as instance `default` keeping its `workRoot` and limits, with the old
file kept as `config.json.v1.bak`; a file that cannot be written (a read-only mount) is read as version 2 each
time. `yoda-runner config show` prints the config with the tokens masked, and warns about `bypassPermissions` or a
plain-http `coreUrl` off this machine.

**Checks and evidence (1.42).** On a code change the runner reads the repository's dev profile from
`origin/<default branch>` (`.yoda/dev.yml`, `.yaml` or `.json`; else the project's setting from core; never the
agent's worktree) and gives it to the agent. With `"verify": true` it then runs `install`, `typecheck`, `lint` and
`test` itself (`{files}` and `{port}` are filled in). Failures go back to the agent in the same session up to
`verifyRetries` times (0–5, default 2); each check stops after `verifyTimeoutMinutes` (default 20). Still failing:
the merge request is a draft and the result carries `tests.status: failing`, so core waits for a person (a DEV or PM
who is not the item's requester, creator or owner, nor the runner's owner, may continue with a reason).

**The checks run the agent's code** (package scripts, install hooks, the tests it wrote), so a prompt-injected agent
could use them to read files or credentials on the runner's machine. They are therefore **off by default**
(`"verify": false`, the result says `not_run`) and, when on, run in a throwaway container:

- `"verifySandbox": "docker"` (default) or `"podman"`, image `"verifyImage"` (default `node:22-bookworm`; it needs the
  project's toolchain; since 1.80, while it is the default, Maven or Gradle repositories get `eclipse-temurin:21-jdk`
  and Go, Rust and Python their own image, and Node and everything else `node:22-bookworm`, all pinned by digest, so
  the default tag itself is never pulled; the images are pulled anonymously when a Docker credential helper is
  missing; `"pullCheckImage": false` leaves the pull to the engine's first use). Only the worktree (read-write) and its git directories (read-only) are mounted, at their own
  paths: no home directory, SSH agent, credentials or runner config. `HOME` is a temporary folder, the environment is
  `CI=true` plus the names in `"verifyEnv"` (e.g. a registry mirror), all capabilities are dropped, no privilege
  escalation, `"verifyMemory"` (4g), `"verifyCpus"` (2) and 1024 processes. Only `install` has network (for package
  registries; `"verifyInstallNetwork": false` turns it off); the other checks have none. A check that times out or is
  stopped has its container removed.
- If the engine is not available the checks are skipped (`not_run`, the reason in `runner-checks.txt`); they never
  fall back to the machine itself.
- `"verifySandbox": "none"` runs them on the machine as the runner's user, with only basic variables (`PATH`, `HOME`,
  locale, …) and `"verifyEnv"`. They run only when an admin also turns on **Runners → settings → Allow runners to
  check code without a sandbox**; otherwise they are skipped. Use it only on a machine set aside for runner work.

The agent writes screenshots to an `evidence` folder beside its worktree; the runner uploads them and
`runner-checks.txt` as evidence (png, jpg, webp, webm, mp4, txt, log; at most 10 per run). Text and log files are
redacted (tokens, keys, passwords, cookie and query values, Thai ID and HN numbers) by the runner and again by core,
and a "do not send to AI" project's evidence is never given to AI. The profile's `url` must be a loopback address or
the project's test environment host; another one (production in particular) is ignored by the runner and refused in
the project settings.

```yaml
# .yoda/dev.yml (on the default branch; every key is optional)
install: pnpm install --frozen-lockfile
typecheck: pnpm typecheck
lint: pnpm lint
test: pnpm test
testChanged: pnpm vitest related {files} --run
start: pnpm dev
url: http://localhost:3000
seed: pnpm db:seed:fake        # made-up data only
ui: [apps/web/**]
```

**On demand vs unattended.**

- `yoda-runner work <taskId>` claims one task now (your own assigned task, or an AI task in the
  queue), works it and exits.
- `yoda-runner start` polls every `pollSeconds`, claims and works up to `maxConcurrent` tasks, and
  waits when core refuses with `outside_hours`, a pause or `at_capacity`. SIGINT / SIGTERM stops
  polling and aborts the agents. With core 1.25 or later the runs stay held for this runner (see below) and
  `start` continues them when it comes back; with an older core, or the hold set to 0, their tasks go back to
  the queue (not counted as failures).
  A runner set to **on demand** in the portal may not poll: core refuses (`on_demand_runner`) and
  `start` exits with code 2.
- A run that asks a person (`ask_human`) stops without pushing; it is picked up again once the
  question is decided. A failed run (agent error, refused push) is released as failed; after 3 failed
  runs the task goes back to people.
- A problem with the machine rather than the task (no clone configured for the repo, a clone or fetch
  that fails, a worktree in the way, the agent CLI not installed) gives the task back without counting
  as a failure (reason `runner_environment: …`). `start` skips that task for 10 minutes, and exits with
  code 3 when the agent CLI cannot be started at all. A worktree a killed run left under `workRoot` is
  removed before the next run; if the run's branch is checked out somewhere else (e.g. in your own
  clone), the run is given back with a message saying where.
- When the task is cancelled, reassigned or done while the agent works, core ends the run at the next
  heartbeat and the runner stops (not a failure). Heartbeats go every min(60 s, lease / 3); core's
  `RUNNER_LEASE_SECONDS` is at least 180.

**Network loss, sleep and restarts (1.25).** Core holds a run whose runner went silent for that runner, for
`RUNNER_HOLD_HOURS` (default 24 h) from its last contact: the task stays in progress, no other runner takes it, and
the time held counts neither as runner minutes nor toward an agent task's time limit.

- Every call to core that fails on the network (offline, Wi-Fi dropped, DNS down, core restarting behind its
  proxy) is retried with backoff (2 s doubling, at most a minute apart) until it works or the run's hold (its lease,
  with no hold) runs out. Heartbeats keep going; the log says `cannot reach core (…); core keeps the run until …`
  once, and `core is reachable again` when it is back. A push that fails on the network is retried the same way.
  An answer from core (a refusal) is never retried.
- When Claude Code stops on a network or API error (a connection error, API status 408/429/5xx/529), the runner
  keeps the worktree, waits until core answers, and continues the same session with `claude --resume <run id>` in
  the same directory, up to `agentResumes` times (config, default 5, 0 to turn off). Waiting does not count toward
  `maxTurnsMinutes`. Each run's Claude session id is its run id. 1.117.0: Codex and OpenCode runs resume too (their own thread or
  session id is kept behind the run id in `<workRoot>.agent-sessions`, 0700).
- On a stop (`service stop`, a restart, an update, the machine shutting down) a held run keeps its worktree and a
  small state file (`<workRoot>/<runId>.run.json`, 0600, no secrets). When `start` comes back it asks core for its
  runs (`my_runs`) before polling, and continues each held one from the same worktree and session. A held run the
  machine has no state or worktree for (another machine, a wiped `workRoot`) is given back at once (reason
  `runner_lost_state: …`, not a failure), so the queue does not wait out the hold.
- Past the hold, core's sweep expires the run and the task goes back to the queue. PM or admin can end the wait
  early on the task page (**เลิกรอ ให้รันเนอร์อื่นทำ**), or cancel the task. The next run's context pack has
  **Previous attempts**: how each earlier run ended and why, its progress notes, the knowledge entries the task
  already wrote (writing the same type and title again updates the draft instead of adding a duplicate), and for
  code the hint that the worktree starts from the branch an earlier run pushed.

**The agent's own settings and supervised approvals (1.80).** `"agentSettings": "isolated"` (the default) starts
Claude Code with `--setting-sources ""` and a per-run settings file that keeps only the owner's sign-in and model
settings, with every hook off. The owner's `~/.claude` hooks (RTK, for example), permissions, plugins and `CLAUDE.md`
never reach the agent. `"user"` brings back the old behaviour. With `"supervise": true` (the default), a code run
answers Claude Code's permission prompts itself (`--permission-prompt-tool`, the runner's `yoda_supervisor` MCP
server over a 0700 unix socket). Git and reading inside the worktree are allowed at once, in their known shapes only
(known options, every path resolved inside the run's folders). Pushing, remote and config changes, `--force`,
destructive `git branch`, `git -C`, git by absolute path and paths outside the run's folders are refused. `cd`,
redirects to files, shell globs and expansions go to supervision. The agent's commands run in bash, without
`BASH_ENV` or a shell prefix, and its git is pinned to the run's repository with hardened settings.
Everything else goes to core (`request_tool_approval`): a standing approval of the project, Yoda's AI for a low-risk
call, or a person on the task page. The agent waits up to `"approvalWaitMinutes"` (default 15, never past the run's
time limit). Since 1.82, version probes, small scripts (loops, variables, `$(…)`), the agent's own background output
and builds run in the sandbox (`yoda-check run <command>`) need no person. A request nobody answered can still be
answered later, and an agent that cannot go on without it stops the round for it (`await_approval`); the task page
then shows the command and the buttons to go on. Every answer is bound to the exact command, folder and run, and every decision is on the task's
timeline. See [runner supervised approvals](design/runner-supervised-approvals.md).

**The token saver (1.81).** `"tokenSaver": "auto"` (the default) gives a supervised Claude Code run a trusted rtk, if
one is installed: found at start outside the work root and temp folder, owned by root or the runner's user, not
world-writable, pinned by its real path. Yoda's own `PreToolUse` hook asks the supervisor to rewrite an allowed
`git status` into `<pinned rtk> git status`. The supervisor and core judge the command underneath, and git through rtk
keeps the run's git guard. `"rtk"` warns in `doctor` when none is found; `"off"` turns it off. The run's savings are
added to its `code.tool_decisions` timeline entry. Design: part F of
[runner supervised approvals](design/runner-supervised-approvals.md).

**Claude Code auto mode (1.82).** `"autoMode": "auto"` (the default) runs a supervised code run's agent with
`--permission-mode auto` when the runner's `claude` lists it, the agent uses the runner's own settings
(`agentSettings: "isolated"`) and the project allows it (**auto mode ของ Claude Code** on the project's settings, on by
default). Yoda's rules come first: a `PreToolUse` gate hook on every tool asks the supervisor. The supervisor allows or
refuses as its policy does, and sends every escalation to Yoda's AI and then a person, as without auto mode. Only Yoda's
own tools and Claude Code's bookkeeping tools are left to Claude Code's classifier. `WebFetch` and `WebSearch` are denied
in every code run. When the CLI, the model, the plan or an admin's `disableAutoMode` keeps auto mode off,
the run goes on as before, and the timeline says so. `"off"` never uses it. Design: part H of
[runner supervised approvals](design/runner-supervised-approvals.md).

**The agent's git (1.82).** A supervised code run's agent fetches, pulls (the default branch too) and pushes its own
task branch, a fast-forward or `--force-with-lease`. The run's git guard hands these to the runner, which uses its
own credentials; the agent never holds a token. Each push is on the timeline.

**The agent baseline (1.83).** With `"agentBaseline": true` (the default) an isolated Claude Code run (a code round
or an agent task, `"agentSettings": "isolated"`) gets the org's and its project's published baseline: the context
pack names its revision (`baseline`), and the runner fetches it once with `get_agent_baseline`, checks the
manifest's SHA-256 against the revision and every file against the manifest, and caches it read-only beside the work
root (`<workRoot>.agent-baseline/<revision>`, the newest five kept). Each run checks the cached files again; a file
that changed means the run goes on without the baseline, and the log says why. Claude Code loads it with
`--append-system-prompt-file` (instructions and confirmed shared memory) and one `--plugin-dir` per plugin (the
org's skills and agents are one `yoda-baseline` plugin); the agent may not write there, and Claude Code's own
auto-memory is off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`). An agent shares what it learnt with
`write_knowledge({ type: 'memory', scope: 'project' | 'org' })`: a draft a person confirms, refused when it holds a
secret or personal data. The baseline's token-saver switch turns 1.81's hook off for every runner. MCP servers are
not part of the baseline yet. `yoda-runner baseline allow on` (`"allowSetupScan": true`, default off) lets an admin list this machine's Claude Code
setup from the portal (without `claude mcp list`, which would start every stdio MCP server; the local
`yoda-runner baseline scan` does run it and prints the same list). Neither reads
`.credentials.json`, `~/.claude.json` or any hook command, header or env value. Design:
[a central agent setup](design/runner-agent-baseline.md).

**What the agent may do (Claude Code).** Runs are headless with `--permission-mode` from the config
(default `acceptEdits`; avoid `bypassPermissions` outside a sandbox) and tool lists from
`allowedTools` / `disallowedTools`. The defaults allow the `yoda` MCP tools and `git add` / `commit` /
`status` / `diff` / `log`, and deny `git push` / `checkout` / `switch` / `branch` / `reset --hard` /
`remote` plus the run lifecycle tools (`claim_task`, `heartbeat`, `open_merge_request`,
`submit_result`, `release_task`, `list_available_tasks`, `my_runs`), which the runner calls itself. Whatever the
agent does, the runner refuses to push anything but the run's branch, and core refuses MRs from the
default branch. The default `allowedTools` permit only git. Since 1.70 a **code run** also always gets the git
commands it needs to commit on its branch (`add`, `commit`, `status`, `diff`, `log`, `show`, `restore`, `rm`, `mv`;
a denial in `disallowedTools` still wins), and `"codeBuildTools"` decides whether its agent may run the repository's
build and tests: the dev profile's commands and the build tools the default branch shows (`./mvnw`, `mvn`,
`./gradlew`, `gradle`, the package manager's `install` / `test` / `run`, `make`, `go`, `cargo`, `pytest`, and the
Java version checks). Those run code the agent wrote on the machine as the runner's user, outside the checks'
sandbox, so `"auto"` (the default) gives them only on a runner with `"verifySandbox": "none"` and only where an
admin turned on **Allow runners to check code without a sandbox**; `"on"` gives them on this machine whatever that
says (the owner's choice), `"off"` never. A code run's agent has the agent environment (no SSH agent, askpass,
code-host or package tokens, or variables named like secrets; git with no credential helper, ssh, hooks, fsmonitor
or signing, pushing nowhere; commit identity stays; a private registry's token in a variable does not) and may not
edit `.git`. Its `git` (an agent task's too) is a wrapper the executor puts first on its PATH for the run
(`src/git-guard.ts`): it parses the arguments as git does and, for add, commit, status, diff, log, show, restore, rm
and mv, refuses a path or option value outside the run's folders (symbolic links followed; this catches
`git diff /dev/null <file>`, which implies `--no-index`), `--no-index`, `--output`, `--file`, `--template` in any
abbreviation, `-F`/`-t` among a commit's short options, and global options or `-c` settings that move git elsewhere,
change the worktree or run a program (a pager too). Options that read or write a file or run a program are refused
outright rather than path-checked, in any abbreviation and in short-option clusters: `--no-index`, `--output`,
`--pathspec-from-file`, `-O` / `--orderfile`, a commit's `-F` / `--file` / `-t` / `--template`, an agent task's
`git grep -O` / `--open-files-in-pager` (it runs a program) and `-f` / `--file`, and `git blame --contents` / `-S` /
`--ignore-revs-file` (git reads those from the repository's top, so a path check from the current folder missed
them). Paths are resolved as the system does (symbolic links followed, `..` taken after each link, not lexically), a
relative one from both the folder git works in (after each `-C`) and the repository's top. Only an existing file or folder outside counts, so a message or
pattern starting with `/` passes. One limit: a shell alias or function named `git` in the runner
user's shell profile (Claude Code's shell keeps them) would run instead of the wrapper, so keep none on a runner's
machine. Prefix rules alone cannot: the `Bash(git … --no-index:*)` style denials stay as a first line.
Other git commands pass through (the agent's rules never allow them directly; a build tool may clone). A script the
agent changed still runs as the
runner's user (it can read an unencrypted SSH key, for example), so protected branches on the code host stay the
last line. The task result
lists the commands the tool policy refused the agent, says when the runner committed and pushed what the agent left
uncommitted, and says when a run added no commit to a branch that already had a merge request. Without the build
commands, the runner's own checks (`verify`, in a container whose `verifyImage` has the project's toolchain, e.g. a
Maven image for Java) are what runs the tests. For anything else, add the commands your projects need to
`allowedTools`, per runner and capability, e.g. a `run-tests` or `code-change` runner for a pnpm repo:

```json
"allowedTools": [
  "mcp__yoda", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)",
  "Bash(pnpm install:*)", "Bash(pnpm test:*)", "Bash(pnpm vitest:*)", "Bash(pnpm -r typecheck:*)"
]
```

An `analyze-repo` runner usually needs nothing beyond the defaults (reading files is always allowed).
Setting either list replaces its defaults, so copy them in, and keep the allowed commands narrow: a
build or test script runs whatever the repo's scripts say.

**Stream branches (1.45).** For an item in a stream whose branch `stream/<key>` exists, `RunCode` repos carry
`baseBranch`: the runner branches from it instead of the default branch and core opens the merge request into it.
The context pack names the base and the item's feature flag. Core offers such tasks only to runners 1.45.0 or later
(`runner_too_old` otherwise).

**Imported branches (1.47).** `apps/core/src/imports/service.ts` imports a branch or merge request made outside Yoda
(`routes/branch-imports.ts`: preview, import into an item, a new item from one, unlink). The import is recorded on
`work_item_repos` (`imported_branch`, `imported_head_sha`, `imported_author`, `imported_identities`,
`imported_repo_key`, `imported_by`, `imported_at`; partial unique indexes allow one per item and one per
`imported_repo_key` (`hostRepoKey`: the web URL's host and the host's repository id, the same across projects) and
branch). The preview reads the host through the optional `CodeHost` methods `readChangeRequest` (not
`getChangeRequest`, whose presence turns on the reconcile job's refresh), `changeRequestForBranch`, `branchInfo`, `listBranches`, `changeRequestComments`
and `compareDiff`, and lists `problems` (not linked, fork, default/protected/release branch, linked elsewhere, missing,
not open). Recording links the request with `upsertMergeRequest` (dropping the queued `gitlab-mr-effect`, so the
implement task stays open), backfills its comments through `recordMrNote`, queues branch health and the
`branch-import-summary` job (an AI knowledge entry on the item, plain without AI). The start step moves the item with
`reopenWorkItem` (back) or `jumpToStepForImport` (forward, recording `work_item.step_skipped`, never past a floor
step). A start step past a required review or approval (`requiredApproval`; `importStartSteps` lists each step's
`waives`) needs a PM or admin and `waiveReason` (`checkStart`), recorded as `work_item.approval_waived` events;
`mergeGate`, on an item with a `work_item.step_skipped` of reason `imported`, treats a required gating task never
started as `review_missing` unless such an event waived it (never a floor). `identitiesOf` stores every commit's emails and host login/id plus the request's author;
`importedAuthorsOf` matches them to people by email or username (never display name), and `mergeGate` counts every
match (and the importer, when a writer is unknown or the list was cut) as an implementer. The summary prompt fences
the branch's text with `untrustedBlock` (a random-id marker pair) and the stored entry starts with
`SUMMARY_PROVENANCE`; a new item's description links to the request rather than copying its body.
`RunCode.imported` names the branch; `runCode` uses it instead of `yoda/<id>-…`, claims refuse runners older
than 1.47.0 and repositories off the agent-write list (`importBlocksRunner`), `openMergeRequest` accepts that source
branch, `matchWorkItem` matches it before the `yoda/` prefix, and the runner calls the `check_push` MCP tool (`checkPush`: run live, the branch
still imported, the repository still writable) right before each push of an imported branch; `unlinkBranch`
releases running runs (`import_unlinked`). The runner (`git.ts`) accepts the branch only when the pack says it is imported (`checkRunnerBranch`),
records `fetchedHead`, and `pushBranch(…, { expect })` reads the remote first (`ls-remote`) and throws `RemoteMoved`
instead of pushing when it moved; `work.ts` then parks with `ask_human` and `pushHeld` (`code.push_held`).
`refreshKeptWorkspace` merges commits pushed on top meanwhile (`--no-ff`) when the session continues.

**Kept sessions and follow-ups (1.44).** A code run's worktree and Claude session are kept after it submits (or
parks on `ask_human`), listed in `<workRoot>/kept-sessions.json` (0600). Core records the session on the work item's
code task (`work_sessions`: runner, session id, branch, digest) and, for a follow-up attempt (a change request,
review comments a member sent, a failed pipeline, an answer), sets the task's *home runner* for the admin's affinity
window (**Runners → settings**, 10 minutes by default). While the home runner is online, other runners do not see the
task and the queue says `waiting_for_home_runner`. Nobody waits for a home runner that could not take the task now:
offline, on demand, without `code-change`, at capacity, outside its working hours, paused, or whose owner is no
longer a member of the project.

- The context pack has `session: { id, resume }`. With `resume: true` the runner takes the kept worktree back,
  fetches the branch (fast-forwarding commits someone pushed on top, or resetting to a rewritten branch, and telling
  the agent), and runs `claude --resume <id>` with a short follow-up prompt. If the session is gone, it starts a new
  one in the same worktree. With `resume: false` it starts fresh in a new worktree and the pack's handover has
  **Where the last agent session left off**.
- The agent ends each code run with a digest (`<!--yoda-digest {"decided":[],"tried":[],"open":[]}-->`) that the runner
  strips from the summary and reports with the result; core keeps it redacted (like runner logs) for the next runner,
  and leaves it out of the pack when the item is (or has since become) a sensitive defect or its project is "do not
  send to AI".
- Every 30 minutes the runner sweeps: it keeps the newest kept worktrees within `"keepWorktreesGb"` (config, default
  10, 0 keeps none), then calls `kept_sessions` and drops what core says is done: the item is no longer active, its
  merge requests on the branch are all merged or closed, or the session has been idle for 7 days. Dropping removes
  the worktree, the local branch and the Claude session files (under `CLAUDE_CONFIG_DIR` or `~/.claude`).
- 1.117.0: Codex and OpenCode runs resume their own sessions the same way (a session that is gone: a fresh run with
  the digest). The checks, write policy and git isolation are the same for
  a resumed run as for a new one.

**Agent tasks (1.18.0, read-only).** Staff can ask a runner for help from a work item or one of its tasks ("Ask a
runner": a goal in their own words, or the **Explore code** / **Investigate a bug** presets). Such an *agent task*
is not a workflow task: no branch is pushed and no merge request is opened; the agent reads and hands back a
report (summary, confidence, evidence, and for Investigate a proposed patch shown only to people), which staff
keep or discard. A runner takes agent tasks only when it has the `agent` capability in the portal **and** runs
1.18.0 or later (it lists them with `list_available_tasks({ agent: { repos } })`; older runners never see them).
Every repository of the task must be in the runner's `repos`. The runner checks each one out detached (no
branch) under `<workRoot>/<runId>/`, starts the agent there, and removes it afterwards.

The agent runs with a fixed **read-only profile**, whatever `permissionMode` / `allowedTools` say: Claude Code
with `--permission-mode dontAsk`, only `Read` / `Grep` / `Glob`, `git log` / `show` / `grep` / `blame` / `diff` /
`status` and the yoda tools `get_context_pack`, `project_context`, `search_knowledge` and `post_progress`; edits,
the agent's own web tools, other git commands and every other yoda tool are denied. When the task allows the web
(1.20.0, on by default, and on for the project and department) the agent also gets the yoda `web_search` and
`fetch_url` tools: core runs them with the query filter, the address guard and the domain lists, logs each one in
`web_lookups` and bills searches to the project (operations guide, section 8a); otherwise they answer
`invalid_state` `web_off`. Codex also runs in its own `read-only` sandbox. Core
refuses the write tools for an agent run too (`open_merge_request`, `ask_human`, and `write_knowledge` unless the
task hands back knowledge: `invalid_state` `read_only_task`).

**Applying a result to the work item (1.50.0).** `apps/core/src/agent-tasks/apply.ts`: a submitted or kept result of
a person's (or the assistant's) agent task on a work item is mapped onto the item's current step by one structured AI
call (`generateObject`, job `draft`, feature `agent-apply`; without a model, the report on the step's one target task)
and stored as a draft on `agent_tasks.apply` (`AgentApply` in `packages/shared/src/agent-apply.ts`). Targets are
filtered by `applySkipReason` (never approvals, reviews, gates, floor tasks, REQUESTER / OWNER tasks or AI tasks);
applying runs each part through the normal path as the person (`submitTask` with `via`, `respond`,
`sendBackWorkItem`, `createProposal`) in one transaction. In `auto-assign` projects the `agent-apply-auto` job drafts
at once and `applyHold` decides whether it is scheduled (`apply_due_at`, 10 minutes); the `runner-lease-sweep` job
lands due ones with `acceptRunnerResultAsSystem`. The brief (`currentStepBrief` in `runs.ts`) gives the agent the
step's open tasks and asks for `"missing"` in its result note (`AgentResult.missing`).

**Knowledge refresh (1.21.0).** The `refresh` preset (*ทบทวนความรู้*) is started by core's daily `knowledge-refresh`
job, never by staff: one task per project with knowledge due for review (at most 10 entries a day), with no work
item, reading every repository of the project. Its outputs include `knowledge`, so the runner also gives the agent
`write_knowledge`, `list_stale_knowledge` and `mark_knowledge_checked` (unless the operator denies them in
`disallowedTools`): `list_stale_knowledge` returns the entries to review with their `sources`;
`mark_knowledge_checked({ knowledgeId, commit })` says one is still correct; `write_knowledge` with `supersedes`
(the entry id) and `sources` (`{ repo, path, commit }`, `{ url }`, `{ knowledgeId }`) proposes a new version that
people compare side by side and confirm. Since 1.118.0 it also takes `reason`, `noLongerTrue: true` (proposes to take the
entry out of use) and `design` ([typed design values](design/design-system-structure.md), reads of the code only), and
`list_stale_knowledge` pages with `offset` and returns `total`. Tasks without a work item are listed only to runners that send
`agent: { repos, unanchored: true }` (1.21.0 and later). Workflow runs may pass `sources` (and `supersedes`, an
entry of the run's project) to `write_knowledge` too. A runner-minutes budget per project and for the department
(operations guide, section 8; `projectMinutesLimit` in `agent-tasks/budget.ts` is the one place that says which limit a project has) stops claims and running runs once spent (`budget_exceeded`). When the task allows commands (Investigate does by default), the agent may also
run the commands in `agentExecTools`, empty unless you set it, e.g.:

```json
"agentExecTools": ["Bash(pnpm test:*)", "Bash(pnpm vitest:*)"]
```

A task has no time limit of its own (before 1.117.38: 5 to 120 minutes; a stored value and a `timeoutMinutes` sent by an
older client are ignored): "Time limits" under Runners says when a run is stopped. Its amount (`maxCostUsd`) is a
guide the agent is told about; no runner tool is stopped at it (Codex reports no cost at all, the others only when they
end). The project's AI budget refuses new claims and does not stop a run that is going. The monthly runner minutes do:
the run ends at its next heartbeat (`budget_exceeded`). After 3 failed or expired runs it fails, and one no runner took in 7 days expires.

**Presets, light runs and workflow steps (1.22.0).** Admins and PMs add department and project presets (goal
template, instructions, what the agent may do); a task records the preset's version and instructions, and the
context pack's "How to work" reads those. Commands are allowed only when the project's **Runner commands** switch
is on (`agentExec`). A task that reads no repository, runs no commands and proposes no patch never reaches a
runner: core runs it as one model call with `search_knowledge` (and the web tools when allowed) and submits the same
result card. Workflow templates may use `"capability": "agent"` with an `agent: { preset, goal }` block
(bug-fix `investigate`, software-change `explore-existing`); runners never claim those step tasks as AI tasks. Since
1.30.0 a runner-backed AI template task (a capability or an agent) may name a library template with
`"fileTemplate": "<key>"` (validated by `validateTemplate`); the runner gets it in `in/templates/`. The
assistant's `propose_agent_task` tool always leaves a card in propose mode; in auto-assign a read-only task without the web
starts at once, at most 5 a day per project and 3 per person.

**The agent's session (1.23.0).** Staff watch what the agent does from the task page (**Agent session**,
*การทำงานของ agent*, on a task with a run and on each agent task): live while it runs, and afterwards. Claude Code
runs with `--output-format stream-json --verbose` (the final `result` event still gives the summary, usage and
cost); Codex with `codex exec --json`; OpenCode with `opencode run --format json`. The runner turns the stream into short steps (the agent's text, each tool
call with a short argument summary, each tool result with its status and a short excerpt, errors, the final
result) and posts them in batches to `POST <core>/runner/runs/<runId>/session` with its token. Before a step leaves
the machine the runner cuts it (text 1,500 characters, arguments 240, results 400), never sends file contents (a
`Read` shows only its size, `Write` / `Edit` only the path) and masks secrets and personal identifiers: private
keys, `Authorization` headers and bearer tokens, known token shapes (GitLab, GitHub, OpenAI / Anthropic, Slack,
AWS, Google, JWTs, `yoda_rt_…`), credentials in URLs, `.env`-style `PASSWORD=…` / `API_KEY=…` / `"secret": "…"`
values, Thai ID numbers and HN numbers (`redactSecrets` in `packages/shared`; core applies it again). Sending never
fails or slows a run: steps are buffered (500 at most), each batch is retried twice and then dropped, and after
three lost batches, a refused token or a core without the endpoint (older than 1.23.0) the runner stops sending for
that run. Core keeps at most 2,000 steps per run and removes them 90 days after the run ended. A runner older than
1.23.0 keeps working; its runs show the progress notes only.

**Files: decks, minutes, reports (1.24.0).** A task whose outputs include `artifact` hands back files. The runner
creates `out/` in the task folder, lets the agent write there only (Claude: `Write(./out/**)` and `Edit(./out/**)`;
Codex and OpenCode: the same rules through the runner's gate), and after the run uploads every file in `out/` with `attach_artifact` (originals before
their PDF renders; titles and `previewOf` from the agent's `"artifacts"` note). Input files of the task are copied
into `in/` with `read_attachment` (`binary: true`). The agent calls `get_artifact_template` for the Yoda style guide
and starting files (`packages/artifact-templates`: Markdown agenda, minutes and report, an HTML deck and document,
Mermaid, SVG; HTML gets the IBM Plex Sans Thai fonts embedded at `/*yoda:fonts*/`), and `read_meeting` for an
agenda or minutes task. Office formats and data analysis need tools: list them by tag in the runner config, each
with its Claude Code rules, or `["sandbox"]` to run its commands in the checks' sandbox container (1.99.0,
`apps/runner/src/tool-sandbox.ts`: the agent runs `yoda-check run python3 …` in the tag's image, `toolImages`, with
no network and only `out/` writable), e.g.:

```json
"agentTools": {
  "python": ["sandbox"],
  "office": ["sandbox"]
}
```

`office` runs in the release's office image (1.99.3, `ops/office`: LibreOffice headless, pandoc, Thai fonts; the
release workflow builds it and stamps its digest into the runner with `OFFICE_IMAGE`, see `apps/runner/build.mjs` and
`apps/runner/src/office-image.ts`; a runner run from source has none, so set `toolImages.office`, e.g. an image built
with `docker build -t yoda-office:dev ops/office`), and has no host rules from `tools enable --host` (1.99.1:
`soffice --convert-to` with `--outdir` can write any file). `YODA_E2E_OFFICE_IMAGE=yoda-office:dev pnpm vitest run
--project runner test/tool-office.test.ts` runs detection against such an image for real. The sandboxed tags need the `claude` executor with `agentSettings`
`"isolated"`, which adds the runner's own `yoda-check run` gate hook; other runners do not report them.

Rules other than `["sandbox"]` run on the machine as the runner's user, so the runner applies them only to a task
that may run commands (`exec`: the preset and `project.agentExec`). Since 1.99.0 the runner fills these in itself
(`apps/runner/src/tool-detect.ts`): setup and `yoda-runner tools detect` add `browser`, and `python`, `node` and
`office` as `["sandbox"]`, when the container engine runs them; a command found on the machine is only reported
(`yoda-runner tools enable <tag> --host` sets host rules by hand). Detection never touches a tag set or changed by
hand, treats an auto tag deleted by hand as an opt-out, and keeps out the tags in `agentToolsOff` (`--no-tool`,
`yoda-runner tools disable`); the upgrade and `yoda-runner tools` only look (`--quick`). See the operations guide,
section 8, **Tool tags detected**.

The runner reports the tags (`list_available_tasks` sends `agent.tools`); a task that `needs` a tag is listed only
to runners that have it, and tasks with files, inputs or a meeting only to runners that send tags at all (1.24.0 and
later). When the minutes find decisions (`"decisions": [{ "discussionId", "text" }]` in the result note), keeping
the result proposes each one (`record_decision`); people record it.

**Write access (1.27.0).** A task whose outputs include `merge_request` (preset *Write tests*) changes one
repository: the one a PM allowed for agent tasks (project **Runner code changes**) and a DEV or PM started or
approved. Such tasks are listed only to runners with the `agent-write` capability, 1.27.0 or later, that send
`list_available_tasks({ agent: { repos, write: true } })`, which the runner does when its config has:

```json
"agentWrite": true
```

The context pack's `agent.write` names the repository and its branch (`yoda/agent-<id>-<slug>`). The runner checks
that repository out on that branch (the others stay detached), and lets the agent edit files there only (Claude:
`Write` / `Edit` / `MultiEdit` limited to that folder, `git commit` and `git push` still denied; Codex and OpenCode: the same rules through the runner's gate, Codex
also in its `workspace-write` sandbox). After a successful run the runner commits what changed, pushes the branch, calls
`open_merge_request` (with the pushed `commit`, recorded as `agent_task.pushed`) and submits the result with
`branch`. With no change it submits a partial result and opens nothing. A runner without `agentWrite` that gets a
write task gives it back. Core lists and gives write tasks only to runners whose owner is a DEV or PM of the project.

Nothing the agent writes in the worktree runs in the runner's git: Claude may not write `.git` (or a nested one);
before its own git the runner restores the worktree's `.git` file and runs git with `--git-dir` (the worktree's git
dir in the clone, found from the clone) and `--work-tree`, `-c core.fsmonitor=false -c core.hooksPath=/dev/null`,
and `--no-verify`; only clone, fetch and push see the runner's environment, other commands get a minimal one
(`localGitEnv`). Every agent task runs without the SSH agent, askpass programs, `GIT_SSH*`, `GIT_CONFIG_*` and
code-host tokens, with `GIT_CONFIG_*` set to no credential helper, `core.askPass=false`, `core.sshCommand=false`.
Since 1.27.1 the runner's credentialed git (clone, fetch, push) never reads the clone's config or git's config files:
it runs in a scratch bare repository borrowing the clone's objects (`objects/info/alternates`), against the runner's
own URL (`cloneUrl`, or a `clonePath` clone's origin URL as the process first read it), with `GIT_CONFIG_NOSYSTEM=1`,
`GIT_CONFIG_GLOBAL=/dev/null` and the operator's system and global config as first read passed as `GIT_CONFIG_*`
(`trustedGitConfig`, `credentialedGitEnv`). The fetched branches go into the clone by a push from that scratch dir
with no credentials. Code the agent wrote and a task runs (tests) still runs as the runner's user, so branch
protection on the code host is required before a project allows write (install guide, *A runner that changes
code*).

**Step files and file templates (1.30.0).** The runner sends `files: true` with `list_available_tasks` and
`claim_task`; core offers a step with files only to such runners (`runner_no_files` otherwise, unless a person chose
text only). `get_context_pack` returns `files` (`{id, path, kind, label, contentType, sizeBytes}`) and
`filesLeftOut`; for a workflow task run the runner copies each into `<workRoot>/<runId>/in/<path>` with
`read_attachment` (`binary: true`; Tester logs come back redacted), outside the worktree, and gives the agent that
folder (Claude `--add-dir`, Codex writable root, the same rules for OpenCode). Paths are checked (`safeStepPath`: no `..`, no absolute path). A
step that names a template (`templates/<file>`) also gets `<runId>/out/`; after a successful run every file there
goes back with `attach_artifact` on the run and is kept with the result (deleted if the run does not succeed). Agent
tasks read `agent.files` instead of `agent.inputs` when present. The prompt section comes from `renderStepFiles`
(`packages/shared/src/file-templates.ts`). Design: [runner-step-files](design/runner-step-files.md).

**The agent can read the runner's secrets.** The agent runs as the same OS user as the runner, so it
can read anything that user can: the MCP config file the runner writes for it, the runner config (with
its token), the runner's environment (e.g. via `/proc`) and any credentials in that user's home. Use
scoped credentials only: a runner token per machine with just the capabilities it needs, git
credentials limited to the repos it works, and no personal tokens; on a shared machine run the runner
as its own OS user. Revoke the token if in doubt.

**Interactive Claude Code.** To use the Yoda tools in your own Claude Code session,
`yoda-runner mcp-config` prints the MCP config with `Bearer ${YODA_RUNNER_TOKEN}` (Claude Code expands
the variable from its environment); `--with-token` prints the real token instead, so do not paste that
output anywhere shared. Save it as an MCP config file and start `claude --mcp-config <file>`.

**Your own code agent on a task (1.85).** A developer does not need a runner to work a code step in their own
agent: the task page's **ทำในโค้ดเอเจนต์** card issues a one-time code, and `yoda-runner take <code> --url <core>
--agent claude|codex|opencode|cursor|orca|none` trades it for a task-scoped token (`yoda_ht_…`, kept in `~/.config/yoda`
or `$YODA_HOME`, 0600), makes `~/yoda-work/<key>-…` (`$YODA_WORK_ROOT`) with a worktree per repository, writes
`AGENTS.md`, `CLAUDE.md`, `.yoda/` and a `.mcp.json` whose `headersHelper` is `yoda-runner mcp-header <id>`, and
starts the agent. `sync`, `status`, `hand-back` and `release` work from inside the folder. These commands use no
runner config or runner token. Design: [code agent handoff](design/code-agent-handoff.md).

**Codex and OpenCode (1.117.0).** `"executor": "codex"` runs `codex exec --json` (codex-cli 0.179.0) and
`"executor": "opencode"` runs `opencode run --format json` (opencode 2.6.7 with `--standalone`, or
1.x: the runner asks `opencode --version` first and refuses other majors), each with the yoda MCP server and the
token in the child environment only. Neither has Claude Code's rule flags, so every tool call goes to the runner's
gate first (`apps/runner/src/executors/gate.ts`): Codex through `PreToolUse` / `PermissionRequest` hooks given as
session flags (`--dangerously-bypass-hook-trust`, with the runner's own `CODEX_HOME`, config key `codexHome`,
default `~/.config/yoda-runner/codex-home`), OpenCode through a plugin written per run (`execute.before`), with
OpenCode's own permissions refusing everything until that plugin loads. The gate decides each call by the same rule lists
the Claude executor passes (`claudeRules`), the tool sandbox's hook and the run's supervisor. Codex also keeps its
own sandbox (`workspace-write`, `read-only` for a read-only agent task). The baseline maps to Codex's
`developer_instructions`, skills and roles, and to OpenCode's `instructions`, `skills/` and `agents/`. The full
matrix, what is not possible and why: [coding agents parity](design/coding-agents-parity.md).
`allowExperimentalCodex` is no longer read. `yoda-runner agent [claude|codex|opencode]` shows each CLI and
sign-in and switches the runner's `executor` without editing the JSON; `yoda-runner tui` opens the same actions in
a terminal menu. Tests: `apps/runner/test/agents.test.ts` (fake CLIs in `test/fixtures`), `agent.test.ts` and
`tui.test.ts`, and, opt-in with the real CLIs and a model on 127.0.0.1, `agents-e2e.test.ts` (`YODA_E2E_AGENTS=1`;
`YODA_E2E_OPENCODE` / `YODA_E2E_OPENCODE1` name a 2.x / 1.x binary).

**Server runner container.** `apps/runner/Dockerfile` (node:22-slim, git, a pinned
`@anthropic-ai/claude-code`, `@openai/codex` and `@opencode/cli`, non-root `node` user, no secrets in the image) runs `yoda-runner start`.
With the prod overlay on a deploy host: `dc --profile runner up -d --no-build runner` (`dc` as in
`docs/operations.md`, section 4).
Environment (from the deploy environment only):

- `YODA_RUNNER_TOKEN`: the server runner's token (required); `YODA_RUNNER_CORE_URL` (default
  `http://core:4000` inside the compose network, so `config show` warns about plain http; use https
  when core is elsewhere)
- `YODA_RUNNER_ANTHROPIC_API_KEY`: passed to Claude Code as `ANTHROPIC_API_KEY`
- git credentials for clone and push: `YODA_GIT_USERNAME` (default `oauth2`) / `YODA_GIT_PASSWORD`
  (e.g. a GitLab project or group access token with `write_repository`), answered through the image's
  `GIT_ASKPASS` helper and removed from the agent's environment; or mount your own credential helper.
  Like the MCP token, the push credential is still readable by the agent (same OS user, e.g. via
  `/proc`), so give each runner its own scoped credential: a deploy or project/group access token
  limited to the repos it works, with `write_repository` only, never a personal token.
- `YODA_RUNNER_GIT_NAME` / `YODA_RUNNER_GIT_EMAIL`: the commit identity
- `YODA_RUNNER_CONFIG_FILE` (default `./runner-config.json`): mounted read-only as the config file. It
  holds `repos` with `cloneUrl` entries and executor settings, and no token (that comes from env).
  Create the file before starting, or Docker mounts an empty directory in its place.

Worktrees and clones live in the `runner-work` volume.

## Infrastructure assets

Phases A and B of [the infra assets proposal](design/infra-assets-proposal.md): an inventory of what projects run
on, imported or collected facts, and read access for the AI. Operating it: [runbook, section 8b](operations.md#8b-infrastructure-assets-1280).

- **Data** (`apps/core/src/db/schema.ts`, migration `0045_infra_assets`): `infra_assets` (kind, name unique per kind
  among active assets, environment, attributes, `observed` and `drift_diff`, secret references, source), 
  `infra_asset_projects` (`owns` / `uses`), `infra_links` (`runs_on`, `depends_on`, `exposed_by`, `resolves_to`,
  `secured_by`, `backs_up_to`, `part_of`), `infra_sources` and `infra_audit`; `projects.infra_ai_detail`.
- **API** (`apps/core/src/routes/infra.ts`): `GET/POST /infra/assets`, `GET/PATCH /infra/assets/:id`,
  `POST /infra/assets/:id/confirm|retire`, `GET /infra/assets/:id/graph`, `GET /infra/map` (assets and the links
  among them), `POST /infra/links`, `DELETE /infra/links/:id`, `POST /infra/import` (CSV or JSON from the portal),
  `GET /projects/:id/infra/summary`, and the sources (`/infra/sources`, admins; `POST /infra/sources/:id/collect`).
  Members see the assets of their projects; admins, owners and the PMs and DEVs of an asset's projects change them.
  An imported asset takes only the Yoda-only fields (`SOURCE_EDITABLE_FIELDS`, D2).
- **Secrets**: `findSecret` (`packages/shared/src/infra.ts`) refuses token, key and password shapes and long random
  strings; `assertNoSecrets` and `scrubAttributes` (`apps/core/src/infra/secrets.ts`) apply it on every write and
  snapshot.
- **Snapshots** (`apps/core/src/infra/collect.ts`, `applySnapshot`): matched by the source's own key, then by what
  it observed before, then by kind and name (a certificate also by its `host`; within the source's project when it
  has one, and an item named like another project's asset is skipped); new things from a runner source are
  `unmanaged`, facts that differ from another source's asset are `drifted`, and a complete snapshot marks unseen
  assets `missing`. Core imports compose files (`composeToItems`: image, ports, limits, `depends_on`; never
  environment variables) and code-host environments itself.
- **Infra runner** (`apps/runner/src/infra/`): a runner of kind `infra` gets only `infra_list_sources` and
  `report_infra_snapshot` over MCP (and no task tools); other runners never get those two. `yoda-runner start`
  switches to the collect loop when core offers them; `yoda-runner infra collect [--all]` runs once. Collectors are
  plain code (no model): Proxmox (`PVEAPIToken`), infra-control-panel inventory API, DNS (`node:dns`), TLS
  (`node:tls`, certificate read without trusting it). Credentials come from `infra.credentials` in the runner config
  by name, and only for an HTTPS address whose host the credential lists (`hosts`; `credentialReader`). DNS and TLS
  sources get what an admin listed, or with `fromInventory` the source project's records (`collectorSources`). Item
  names and keys and runner errors pass `scrubText` before they are stored. Tests: `apps/runner/test/infra.test.ts` with a fake core and fake HTTP, DNS and TLS.
- **AI** (`apps/core/src/infra/ai.ts`, `runs.ts`): `infra_context`, `get_infra_asset`, `infra_graph` for a run's
  project (allowed for agent tasks too), the summary line in `project_context`, the assistant's `infra_status`.
  `aiScope` drops noAi assets; a *masked* asset (patient data, or every asset in `summary` mode) gets an alias, loses
  its title, notes, id and locating attributes, and cannot be looked up by its real name (`masked`, `lookupMatches`).
- **Portal**: the project tab (`components/infra/Tab.vue`), `/infra`, `/infra/assets/:id`, `/infra/sources`.

### Infrastructure changes (phase C)

Phase C of the proposal: AI changes to test, preview and dev environments, approved by people. Operating it:
[runbook, section 8c](operations.md#8c-infrastructure-changes-1290).

- **Data** (migration `0046_infra_changes`): `infra_changes` (environment, level `code` | `panel`, state, origin
  `person` | `auto` | `rollback` | `emergency`, scope `asset_ids`, the plan and its hash, the MR, approvals, the
  step an infra runner holds, `before`, apply / verify / rollback results, `rollback_of`), one live change per
  project and environment (a unique partial index), never deleted (trigger `infra_changes_keep`);
  `projects.infra_policy`.
- **Service** (`apps/core/src/infra/changes.ts`): a request inserts an `infra-change` agent task (preset in
  `packages/shared/src/agent-tasks.ts`; write branch `yoda/infra-<8 hex>-<slug>` for a change as code, the phase 5
  write machinery). The run calls `propose_infra_change` (MCP; refused outside the scope, for another panel
  instance or with a secret, logged as `infra.change.refused`); `infraPlanSubmitted` moves it on when the run
  submits. `planHashOf` is what approvers sign (the plan, the MR and each asset's environment, flags and owners);
  `approvalRight` is D8 and D14; `autoApproval` checks the admin's routine list against the panel dry run
  (`routineAllowed`, an allow-list per routine). Level C: approval reads the MR head and files
  (`CodeHost.changeRequestFiles`) and checks them against `InfraPolicy.codePaths`; `infraMrMerged` records the merge
  commit and `infraPipelineResult` accepts only a pipeline of that commit, both from the GitLab and GitHub webhooks;
  `startCodeRollback` on failure (a new plan people approve). Level T: `claimInfraStep`,
  `reportInfraStep`, `recordInfraVerification` for infra runners with `infra-apply` (1.29+), `startPanelRollback`.
  `sweepInfraChanges` runs with the lease sweep (plan failed, plan expired, no infra runner, step timed out).
  Production (phase D, 1.31): `insertChange` needs a reason, an admin's prod change window and prod code paths;
  `approvalRight` and `prodProgress` give the two-person rule (a real PM member plus an owner or admin per asset,
  never the requester or the plan run's owner; `infra.change.signed` per approval); `approveInfraChange` refuses
  outside `changeWindowOpen` (shared) unless `urgent`, wants `blastRadiusAck`, and never calls `approveInHost` for
  prod (and refuses a test-like MR touching a prod glob, `paths_touch_prod`, or prod without a passing
  `prodReady`); `infraMrMerged` takes every pre-apply state and makes a merge without full approval, of another head
  or outside the window `merged_unapproved` (final; admins alerted); `reviewInfraChange` is D12's after-the-fact
  review of emergency records and unapproved merges, reminded by `remindReviews` in the sweep; a revise keeps
  `requestedBy` and appends to `revisedBy`; urgency (`urgentBy`) is a PM's or an admin's, audited
  (`infra.change.urgent`) and counted by `infraChangeSummary`. `src/infra/prod-readiness.ts`: the readiness check
  (`CodeHost.productionProtection`) and the deploy gate (`infraGate`, per-repo `yoda_ig_` tokens, hash only).
  Backstops in migration 0049: `infra_changes_test_like_check` admits prod only as code, asked by a person (or its
  rollback), with a reason and no runner step; `infra_changes_prod_approvals_check` counts, with
  `infra_change_people(approvals, plan_hash, requested_by, revised_by)`, the people who approved this plan hash other
  than the requester and revisers; the trigger `infra_changes_prod_guard` also leaves out the plan run's runner owner.
- **API** (`apps/core/src/routes/infra-changes.ts`): `GET/POST /projects/:id/infra-changes`,
  `POST /projects/:id/infra-changes/emergency`, `GET /infra/assets/:id/changes`, `GET /infra-changes/:id`,
  `POST /infra-changes/:id/approve|reject|revise|cancel|review`, `GET/PUT /projects/:id/infra-policy`,
  `GET /projects/:id/infra-prod-readiness`, `POST /projects/:id/infra-prod-readiness/:repoId`,
  `POST /projects/:id/infra-gate-token/:repoId`, `GET /infra/gate` (gate token, public), `GET /infra/changes/summary`.
- **The request dialog's ways** (`src/infra/request-ways.ts`, 1.125.0, routes in `routes/infra-ops.ts`):
  `GET /infra/request-ways?assetIds=&projectId=` says which of server, panel and code these assets have, why one is off,
  and what approval and the maintenance window still need. It only reads, asks the functions that enforce each rule, and every
  rule is enforced again on the request itself. `POST /infra/server-requests` puts the person's words and the server ids in
  their own conversation; the assistant plans from there with `propose_server_plan`. There is no second engine.
- **One admin approves alone** (1.126.0): the setting and its audit in `src/infra/ssh/one-admin.ts` (`GET/PUT
  /infra/ops/one-admin`), the rule in `approvePlan` (`ops.ts`; only the route passes `page`, so no other caller can), what
  always needs two people in `twoPeopleAlways` (shared) and `neverAlone` (`ops.ts`, with the inventory's part in
  `src/infra/patient-mark.ts`: linked assets, marks taken off lately), the steps ticked one by one in `aloneChecks` (shared), who could approve in `src/infra/approvers.ts` (the request dialog
  and the waiting plan both use it). Tests: `apps/core/test/infra-one-admin.test.ts`, `apps/portal/test/infraOneAdmin.test.ts`.
- **The AI looks at servers** (1.127.0, [design](design/2026-12-25-ai-server-investigation.md)): the contract, masking and personal-data check in
  `packages/shared/src/infra-look.ts`; sessions, terms and the checks before every step in core's `src/infra/ssh/look.ts`; the AI's own run in `look-ai.ts` (job
  `infra-look`, three tools, never the chat's); on the runner `look-sandbox.ts` (unit properties and the check), `look-readers.ts` and `look.ts`. Change `SANDBOX_VERSION` with any
  change to the properties, the check or the copy of `/etc`. The real test needs docker and takes about a minute per system:
  `YODA_SYSTEMD_TEST=1 YODA_LOOK_IMAGE=ubuntu:24.04 pnpm exec vitest run --project runner infra-look-systemd` (default `debian:12`). It leaves out every
  property in turn: a new one must make the check refuse, or be named in `SECOND_LAYER` with a reason. `InaccessiblePaths=` needs a `+` to mean a path in the sandbox's root.
  Whose log or names a reader shows without the person's tick is `SYSTEM_UNITS` and `OPEN` in `look-readers.ts`: name what is open, never what is closed.
  `infra-look-machine` runs the check on CI's own VM, whose mounts are a real server's; it runs nowhere else.
- **Plans after a look** (1.128.0, section 5 of the same design): what may be named, warnings and ways back in `packages/shared/src/ops-remove.ts` (core and the runner both apply it); core's `src/infra/ssh/look-plan.ts` (the press,
  the AI's run with two tools, the second AI), `production.ts`, `propose-switch.ts`, `set-aside.ts`; the runner's `src/infra/ssh/ops-remove.ts`. A step's `expect` holds what the dry run found as JSON (`RemoveSeen`): the page lists it, the digest covers it, the run compares it.
  Real systemd and Docker inside a throwaway container: `YODA_SYSTEMD_TEST=1 YODA_LOOK_IMAGE=ubuntu:24.04 pnpm exec vitest run --project runner infra-remove-systemd`. Never test removal on your own machine or its Docker.
  Core: `apps/core/test/infra-look-plan.test.ts`; pages: `apps/portal/test/infraLookPlan.test.ts`.
- **Runner** (`apps/runner/src/infra/apply.ts`): with `infra.apply` the infra loop also asks for steps every
  `stepSeconds`; dry run, apply (`base_changed` when the panel's fresh dry run differs from the approved one),
  verify (instance, job, the panel's audit) and rollback, over HTTPS with the CI credential pinned to the panel's
  host. Agents get `propose_infra_change` only on an `infra-change` task (`agentInfraChangeTools`).
- **Portal**: `components/infra/ChangeDialog.vue` (ขอเปลี่ยนแปลง), `RequestNeeds.vue` (who
  approves, the window), `ChangeCard.vue` (the plan card), `ChangeHistory.vue`, `AssetChanges.vue` (an asset's tab), `PolicyDialog.vue`, `EmergencyDialog.vue`, `/infra/changes/:id`.
- **Tests**: `apps/core/test/infra-changes.test.ts`, `apps/runner/test/infraApply.test.ts` (fake panel),
  `apps/portal/test/infraChanges.test.ts`, `infraRequest.test.ts` (the dialog and the history tab).

## Yoda Tester by hand (DEV ONLY)

The extension's server side can be driven with curl against the dev stack, signed in to the portal as a staff
member who is a member of a project. Use the official extension ID (it is always allowed) and a PKCE pair:

```bash
EXT=hcnhkfonaflhcknbhcphbfgpdfmgmibm
VERIFIER=$(openssl rand -base64 48 | tr -d '=+/' | cut -c1-64)
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
echo "http://localhost:3000/extension/connect?ext=$EXT&redirect_uri=https://$EXT.chromiumapp.org/&code_challenge=$CHALLENGE&state=dev&browser=curl"
```

1. **Approve.** Open the printed URL in the browser where you are signed in and press Approve. The browser then
   goes to `https://<ext>.chromiumapp.org/?code=yoda_xc_…&state=dev`, which does not load; copy `code` from the
   address bar. It is valid for 60 seconds.
2. **Exchange the code** for tokens:

   ```bash
   curl -s http://localhost:3000/api/extension/token -H 'content-type: application/json' \
     -d "{\"grantType\":\"authorization_code\",\"code\":\"$CODE\",\"codeVerifier\":\"$VERIFIER\",\"extensionId\":\"$EXT\"}"
   ```

   Keep `accessToken` as `XT` (it lives an hour) and `refreshToken` if you want to try a refresh
   (`{"grantType":"refresh_token","refreshToken":"…"}`; using one twice ends the connection).
3. **Read the session** and pick a project id: `curl -s http://localhost:3000/api/extension/session -H "authorization: Bearer $XT"`.
4. **Post a defect** with a small screenshot and console log, built exactly as the extension builds it:
   `YODA_XT=$XT PROJECT_ID=<id> pnpm --filter @yoda/core dev-post-defect`. It prints the work item link; the
   defect card shows on that page.
5. **Revoke**: `curl -s -X POST http://localhost:3000/api/extension/revoke -H "authorization: Bearer $XT"`, or
   from Settings → Connected browsers in the portal.

Tokens are secrets even in dev: never paste them into issues, logs or commits.

## Yoda Tester extension

The extension lives in `apps/extension` (Vue 3, Vuetify, Vite; Manifest V3). Builds:

- `pnpm --filter @yoda/extension build` writes the release build to `apps/extension/dist/`;
- `pnpm --filter @yoda/extension build:zip` makes a clean release build and zips it to
  `apps/extension/release/yoda-tester-<version>.zip` (reproducible: the same commit gives the same bytes), plus
  the store package `apps/extension/release-store/yoda-tester-<version>-store.zip` (the same files, the manifest
  without `key` and `update_url`, for the Chrome Web Store and Edge Add-ons: [docs/store](store/README.md)), and
  `check:dist` checks `dist/` and both zips (the manifest permissions of the proposal §5, no e2e-only code, no
  `eval` or remote code, no private key, the version; the key in the self-hosted zip, none in the store zip);
- `pnpm --filter @yoda/extension build:e2e` (also `dev`) writes `apps/extension/dist-e2e/`, which adds
  `<all_urls>` and a `?tab=<id>` popup target for Playwright. Never load it for real use: `check:dist` refuses it.

**Load it unpacked** (development only; staff install from the store, or IT by policy:
[docs/store](store/README.md), [IT guide](guides/extension-admin.md)). `chrome://extensions` (or `edge://extensions`) → Developer mode → **Load unpacked** →
`apps/extension/dist`. The build's manifest carries the public key `keys/yoda-reporter.pub`, so the unpacked
extension has the official ID `hcnhkfonaflhcknbhcphbfgpdfmgmibm`, which Yoda always allows. A build without that
key (for example with `YODA_EXTENSION_PUBLIC_KEY_FILE` pointing at a missing file) gets an ID derived from its
folder; an admin adds that ID under Admin → Settings → `extension.allowedIds` before it can connect. Then open the
extension's options, paste `http://localhost:3000` and press Connect.

**Tests.** The unit tests run with the rest (`pnpm test`). The end-to-end test drives the e2e build in Chromium
against a stub Yoda (`apps/extension/e2e/stub-yoda.ts`): connect, arm capture, reproduce, screenshot, mosaic, send.

```bash
pnpm --filter @yoda/extension exec playwright install chromium   # once
pnpm --filter @yoda/extension build:e2e && pnpm --filter @yoda/extension e2e
CHROME=/path/to/chromium pnpm --filter @yoda/extension e2e       # another Chromium build
HEADED=1 pnpm --filter @yoda/extension e2e                       # watch it
pnpm --filter @yoda/extension demo                               # the same flow, recorded under test-results/
```

The CI `extension` job runs the same e2e, then `build:zip`, `check:dist` and gitleaks over the release output.

## Hospital Keycloak requirements

- Access tokens must include `preferred_username`.
- A `groups` mapper (Group Membership, **full path** enabled) must add the groups to the access token;
  `STAFF_GROUP` is matched against those paths.
- `azp` must equal the client id (`OIDC_CLIENT_ID`).
- The migrations run `CREATE EXTENSION vector` and `pg_trgm`, which needs a superuser; otherwise a DBA
  must pre-create both extensions in the database.

## CI and releases

`.gitlab-ci.yml`: `secrets` (gitleaks over full history), `test` (pgvector service, typecheck, tests),
`build-core` / `build-portal` / `build-runner` / `build-backup` (on the default branch and on tags: push to
`$CI_REGISTRY_IMAGE/<name>` tagged with the short commit SHA, plus the git tag on tags and `latest` on the
default branch), and a manual `deploy` job on tags that runs `ops/deploy/deploy.sh` on the deploy host over
SSH (pull, migrate, up, wait for `/ready`); it is the optional internal mirror. `.github/workflows/ci.yml` runs
the same checks and builds the images without pushing them. `.github/workflows/release.yml` publishes releases:
on a `v*` tag it pushes the images to `ghcr.io/tantee/yoda/<name>` and creates the GitHub Release with the signed
bundle; on a pull request that touches the release files it runs as a dry run ([docs/releasing.md](releasing.md)).

**Versioning.** Releases follow [semantic versioning](https://semver.org) and are git tags `v<version>`
(`v1.1.0`); the version without the `v` is the image tag and the `YODA_VERSION` a host runs. Bump `version` in the root, `apps/core` and `apps/extension` `package.json` with the
release (core reports it on `/health`) and add a `CHANGELOG.md` entry. Upgrade and rollback steps are in the
[runbook](operations.md#5-upgrade-and-rollback).
