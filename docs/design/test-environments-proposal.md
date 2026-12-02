# Test environments: a place to test each change before release (proposal)

Status: **approved 2026-12-02**, with every §11 recommendation (D1–D12) as written. The owner added: if
infra-control-panel does not fit or should be improved, improve it. So the five infra-control-panel additions in
§7.3 are being made now, in that repository, rather than left in its backlog. Implementation plan for Yoda's
phase 1: `docs/superpowers/plans/2026-12-02-test-environments-phase-1.md`.

Owner request: when a change (a new function or a bug fix) is made through Yoda, it should be deployed somewhere
testers can try it before release. Testers report defects with the Yoda Tester extension, and those defects should
reach the right work item.

Inputs read:

- Yoda: `apps/core/src/workflow/templates/{software-change,bug-fix,defect}.json`, `apps/core/src/gitlab/{environments,webhook}.ts`,
  `apps/core/src/github/host.ts` (environments and deployments), `apps/core/src/code-hosts/host.ts`,
  `apps/core/src/db/schema.ts` (`merge_requests`, `deploy_environments`), `apps/core/src/extension/mappings.ts`,
  `apps/core/src/defects/{service,upload}.ts`, `packages/shared/src/extension.ts` (mapping rules, defect build),
  `apps/extension/src/{rules/match,capture/build,sw/buffer,sw/offscreen}.ts`, `docker-compose.prod.yml` and
  `ops/proxy/Caddyfile` (the bundled Caddy), `docs/architecture.md`, `docs/design/code-hosts-proposal.md`,
  `docs/design/extension-proposal.md`, and `docs/design/agent-tasks-proposal.md` (approved, PR #69).
- Prior art, read only: the owner's **infra-control-panel** repository (remote on the hospital GitLab) and
  **rama-host-agent** (also on the hospital GitLab).

## 1. Summary

- **Recommended:** project CI deploys; Yoda tracks the deployment and runs the testing around it. Yoda does not
  hold deploy credentials or run containers in the first phases.
- **Phase 1** is small and almost all inside Yoda. Each project keeps (or gets) **one shared test environment**
  that follows the default branch. Yoda already stores GitLab environments and GitHub deployments; it learns which
  work items each deployment contains. The QC "verify" task then shows an **Open the test site** button and the
  deployed version. The extension files defects **against the work item under test**.
- **Later phases** add a "wait for deployment" step, tester assignment, defects that can send the work back, and
  then optional **per-MR preview environments** on a dedicated test host. infra-control-panel's `appctl`/`infractl`
  is the engine for those, driven by CI rather than by Yoda.
- **Test data is always synthetic.** Real patient data never goes into a test environment. Copying production
  into one is forbidden, not just discouraged.
- **rama-host-agent is not a deploy tool.** It is a workstation agent for ID-card readers, scanners and printers.
  It matters only as something testers may need on their own machines.

## 2. Prior art

### 2.1 infra-control-panel (`rama-control-panel`)

**What it is.** Two self-hosted Go control panels for **one Ubuntu host running Docker**. They ship as one
tarball and install as systemd units.

| Panel | Port | Owns |
|---|---|---|
| `infractl` | 8890 | Infrastructure "instances": sets of PostgreSQL, MySQL, MongoDB, Redis, MinIO, Keycloak and similar, each on its own Docker network with data bind-mounted under `/srv/infractl/<instance>/data/<service>`. |
| `appctl` | 8891 | Application instances: frontend, API and worker containers pulled from a registry by tag, attached to an infra instance's network, and published on a domain through a shared **Traefik** reverse proxy. |

**How it deploys.**

- **Docker Compose only.** No k8s, no VMs, no agents on other hosts, and one Docker daemon per panel pair. Each
  instance is a generated `docker-compose.yml` plus a `.env` file (mode 0600). Every Docker call goes through an
  allow-listed `docker compose` wrapper that cannot destroy data volumes.
- **Templates and revisions.** A template picks service types from a catalog stored in the database. Saving a
  template writes an immutable revision, and an instance materialises one revision. Changing a template marks its
  instances "drifted" until they are applied.
- **Images.** It never builds images or reads a repository; CI builds them. An app instance can **override the
  image per service** (`/instances/{id}/images`, web UI). An **Update** action pulls the image and recreates the
  containers, so a moving tag such as `:test` can be refreshed.
- **Reverse proxy and domains.** There is one Traefik for the host, routing by `Host()` + `PathPrefix()` from
  container labels (`exposedByDefault: false`). Each app instance has one domain plus optional nested
  "extra-host" subdomains (`admin.<instance domain>`), so **one wildcard certificate per instance** covers them.
  TLS uses Let's Encrypt **DNS-01**, which also works for internal-only hosts and for wildcards, with several
  provider backends. The README's "Status" section still says HTTP only; the code has moved past it.
- **Databases and seed data.**
  - **Clone** an infra instance with its data (a cold copy).
  - **Snapshots and point-in-time restore**: a stopped instance's `data/` tree.
  - **Instance tools** that load data in: pgloader, SeaTunnel, Airbyte helpers, and S3 object sync.
  - **Note for us:** the clone design names "a test environment holding real data" as a use case. We must not
    adopt that use.
- **Secrets.** Every instance gets freshly generated credentials, sealed with AES-256-GCM under a per-panel
  `SECRET_KEY`. Secrets never appear in rendered compose files or API responses. `appctl` reads connection
  details from `infractl` with a separate read-only consumer token.
- **Access.**
  - Each panel has one admin token, plus a browser session login. There is no per-user role model and no OIDC.
  - Open mode (no token) is supported on a trusted network.
  - There is a web UI with a live shell into containers (xterm.js over WebSocket).
- **Built-in app shapes** match the hospital stack: `nuxt-frontend`, `rama-ui`, `spring-backend` (a
  rama-spring-starter service: Mongo, JDBC, object store, Keycloak), and `ramaservice`. Each is a "copy me"
  example.

**State.**

- Active from 2026-08-20 to 2026-10-04: 667 commits, tags up to `v0.9.0`.
- Specs and plans are kept for every feature, with a large unit test suite and a Docker integration suite.
- Pre-1.0 and single-host. Its own non-goals: no multi-host, no blue/green, and no per-user access control.
- No commits since early October. Whether it runs anywhere today cannot be told from the repository.

**What is reusable for test environments.**

| Piece | Reuse | How |
|---|---|---|
| `infractl` instance = a per-environment database set with generated secrets | **Yes** | One infra instance per preview or per shared test environment, seeded from synthetic data. |
| `appctl` instance + Traefik + DNS-01 wildcard TLS | **Yes** | Each test environment is an app instance on `<name>.test.<domain>`. |
| Per-instance image override, Update (pull + recreate) | **Yes, with an API addition** | Today these are web-UI routes. CI needs them on the REST API (§8.2). |
| Snapshots / restore | **Yes** | "Reset the test data" between test rounds is a snapshot restore. |
| Resource limits per service type (`deploy.resources.limits`) | **Yes** | Memory and CPU ceilings per preview. |
| Clone with data, pgloader / Airbyte / object sync from external sources | **No, for test environments** | These are the paths by which real data gets in. Keep them off the test host, or limit them to sources on a synthetic-data allow-list. |
| Admin-token-only access | **Gap** | CI needs a token limited to test instances (a name prefix), not the host admin token. |

### 2.2 rama-host-agent

**What it is.**

- An ASP.NET Core (.NET 8) service that runs on **hospital workstations**, not servers.
- It exposes local hardware to browser apps over HTTP and WebSocket on `127.0.0.1:1234` (HTTPS on 1235): Thai
  national ID card readers (PC/SC), scanners (TWAIN/WIA, SANE/eSCL via NAPS2) and printers.
- It ships as a Windows MSI, a Linux `.deb` and macOS tarballs, built by GitLab CI.
- Active through 2026-11-26 (106 commits, tags up to `1.1.0.0`). Its README is still GitLab's template text, while
  `CLAUDE.md` describes it fully.

**Relation to this proposal.** It does not deploy anything and has no server-side role, so there is nothing to
reuse for deployments. It matters in two ways:

- A feature that reads an ID card or prints needs a tester whose machine runs the agent, plus a card reader or
  printer. The test site calls `localhost` exactly as production does, so no extra setup is needed on the test
  environment. The work item should say "needs host agent" so the right testers are assigned (§6.3).
- Test ID cards. Reading a real person's card on a test site puts real personal data into test data. Testers use
  test cards or the agent's sample data, never a patient's card (§5.3).

## 3. How Yoda works today (the parts this touches)

| Area | Today |
|---|---|
| Workflow templates | **Software change**: intake → BA → SA → **dev** (`implement` (runner, `code-change`), `draft-tests` (AI drafts test cases), `review-code`) → **qc** (`verify` (QC, human), `approve-release` (QC approval)) → close (requester accepts, PM closes). **Bug fix**: intake → dev → qc → close. **Defect report** (from the extension): triage → fix → **verify / retest** (`retest` by the reporter, `close-defect` by QC). No step knows where the change is deployed. |
| Runners | Claim `code-change` tasks over MCP, work in a git worktree, push `yoda/<id>-<slug>`, and core opens the MR/PR. Agent tasks (approved) extend runners to any work with a permission model. No runner deploys anything, and none should (§7.1). |
| Code hosts | Several GitLabs and GitHub. `merge_requests` stores state, source branch, head SHA, draft flag and **pipeline status** (`none/pending/running/success/failed/canceled`) from webhooks and checks. |
| Deployments | `deploy_environments` per repo: name, external URL, **tier**, ref, SHA, status, deployed at. GitLab: `deployment` webhook + Environments API (nightly `gitlab-env-sync`). GitHub: Environments + Deployments + deployment statuses (`environment_url`, `production_environment`). Deployments are shown nowhere on the work item. |
| Extension URL rules | `/extension/mappings` returns `MappingRule`s: Application URLs a PM entered (with a production flag), plus **every environment with an external URL** (`source: 'gitlab'`, `production: tier === 'production'`, with the deployed repo/ref/SHA as the page's `build`). The extension picks the most specific matching rule. A page counts as production if any non-tester rule says so: no video, logs off by default, and core refuses video from production URLs. |
| Build stamp | A page can state its build with `<meta name="yoda-build" content="repo=…;branch=…;commit=…;env=…">`, `/.well-known/yoda-build.json` or an `X-Yoda-Build` header. Otherwise the extension falls back to the GitLab deployment's ref and SHA. |
| Defects | `createDefect` makes a **new** work item (template `defect` or `bug-fix`) in the rule's project. It stores the page URL and build, but **does not link to the work item that was being tested**. |
| Bundled Caddy | Yoda's own HTTPS front: its server address, the public name, and internal-CA / organisation / Let's Encrypt certificates, managed by core with rollback. Extra `*.caddy` site files can be mounted (`proxy/sites`). |

The building blocks are already in place: deployments are tracked, and URLs map to projects with build stamps.
Three things are missing:

1. **Deployment → work item.** Which work items does a deployment contain?
2. **Work item → deployment.** Where can a tester open this change?
3. **Defect → work item under test.** Which change was the tester checking when they filed it?

## 4. Options

| | A. Per-MR preview environments | B. Shared test environment per project | C. Yoda-managed deploys (via infra-control-panel) | D. Project CI deploys, Yoda only tracks |
|---|---|---|---|---|
| **What** | Each open MR/PR gets its own stack at its own URL, created by the pipeline and destroyed when the MR merges or closes. | One long-lived test (UAT) stack per project, redeployed by CI when the default branch (or a `test` branch) changes. | Yoda (core or a runner) calls `appctl`/`infractl` to create, update and delete environments. | Each project's CI deploys wherever it already does; Yoda reads environments and deployments from GitLab/GitHub. |
| **Effort (Yoda)** | Medium: map MR → environment (simple, by branch), lifecycle UI. | Low–medium: map a deployed SHA → the merged work items it contains. | High: deploy credentials, a job runner for deployments, failure handling, and a second source of truth beside CI. | **Lowest**: mostly built. Needs the mapping above and the UI. |
| **Effort (per project)** | High: a seedable stack per MR, CI jobs for create and stop, image per branch. | Low: most teams have, or can quickly add, one UAT server and a deploy job. | Low for the team, but each project's stack must be modelled as appctl templates. | Varies: what the team already does. |
| **Cost (hardware)** | Highest. A Spring backend, a Nuxt frontend and a database are about 1.5–3 GB RAM per preview, so 10 open MRs × 3 projects needs a dedicated 64 GB+ host. | Lowest: one stack per project. | Same as A or B, whichever it runs. | Whatever teams have. |
| **Isolation** | **Best**: one change per environment, so a defect clearly belongs to one MR. | Poor: several merged changes share one environment, so a defect may belong to another change. | As A or B. | As the team chose. |
| **Data safety** | Good if every preview is seeded from a synthetic fixture (fresh each time, nothing accumulates). | Risky over time: a long-lived database is where someone "just loads a copy of production". | As A or B, plus the infra panel's clone and import tools must be fenced (§2.1). | Unknown: Yoda cannot see what data a team loads. |
| **Hospital LAN fit** | Needs wildcard DNS on the hospital DNS and a wildcard certificate (internal CA, or DNS-01). Fine on one LAN host. | **Excellent**: one name per project, like existing UAT servers. | Yoda would need network reach and admin authority over the test host: a larger blast radius on the LAN. | Excellent: nothing new. |
| **Testing happens** | **Before merge**: QC can reject before main is touched. | **After merge**: a failed test means a follow-up fix or a revert. | Either. | Either. |

**Reading the table.**

- D is the base layer in every case. Yoda must understand deployments that CI makes, because CI is where images
  are built and where teams already deploy.
- B is the cheapest useful step and fits how hospital teams already work.
- A is the better end state for busy projects. It needs a test host and a seeding discipline, so it should be
  opt-in per project.
- C as "Yoda deploys" is not worth the authority it needs. infra-control-panel is still the right **engine on the
  test host** for A, driven by CI (§8).

## 5. Recommended design

### 5.1 Who triggers a deploy

| Who | Role |
|---|---|
| **Project CI pipeline** | **The only thing that deploys.** It builds the image, deploys it and reports a GitLab environment / GitHub deployment with the URL and a non-production tier. It uses the code host's own credentials, which Yoda never sees. |
| **Yoda step** | Never deploys directly. In phase 4 (optional) a step may **ask the code host to run** the project's own manual deploy job ("play" a GitLab manual job, or a GitHub `workflow_dispatch`) through the existing code-host connection. The pipeline still does the deploying. |
| **Runner** | Never deploys. Runners run on staff machines with their owners' credentials. Giving them deploy rights would bypass review, which the agent-tasks permission model rules out. A runner may *read* a test site (agent task with `web`) to reproduce a defect. |

### 5.2 Where it runs, URLs and domains

- **A dedicated test host** (or the project's existing UAT server). **Not the Yoda host**, and never a production
  host. Test workloads are heavy and unpredictable. Yoda's host runs its own Postgres, backups and Caddy, and a
  runaway preview must not take the portal down.
- **Names.**
  - Shared environment: `<project>.test.<org domain>`.
  - Preview: `<project>-mr<iid>.test.<org domain>`.
  - One label is at most 63 characters. Project slugs are cut short and the MR number is never cut.
- **Wildcard DNS.** One record, `*.test.<org domain>` → test host, on the hospital DNS (LAN only). No per-preview
  DNS changes.
- **TLS.** One wildcard certificate for `*.test.<org domain>`:
  - **from the hospital's internal CA**, or the organisation's wildcard certificate, if it has one (recommended:
    browsers on hospital machines already trust it);
  - or Let's Encrypt **DNS-01**, only if the domain is public. infra-control-panel's Traefik already supports this.
  - The certificate lives on the test host's proxy.
- **The bundled Caddy?** It is not recommended as the front for test environments:
  - its configuration is core-managed and tuned for Yoda's own name;
  - routing test traffic through the Yoda host couples two failure domains.
  - If a site has only one server, Yoda's Caddy *can* forward `*.test` to another port through a
    `proxy/sites/*.caddy` file. That is a documented workaround, not the design.
- **Production stays distinct.** Test environments are reported with GitLab tier `testing` or `staging` (GitHub:
  not `production_environment`). Yoda refuses to treat an environment as a test environment when its URL also
  matches an Application URL a PM marked production, and it shows a warning on the project page.

### 5.3 Test data

- **Rule: no real patient data in any test environment.** Not production copies, not "only a few rows", and not
  real ID-card reads.
- **Synthetic seed in the repository** is required for any project that uses Yoda test environments. Examples:
  Liquibase `context: test` changesets or a fixtures script that the deploy job runs on an empty database. It
  includes synthetic HNs with a visible prefix (for example `T-`), checksum-valid fake national IDs from a
  generator, made-up names, and test user accounts per role.
- **Fresh per preview.** Previews always start from the seed. A shared environment can be **reset** on demand,
  through an infra-control-panel snapshot restore or a "reseed" job, so test rounds start from a known state.
- **Anonymised copies** of production data come only through a process the hospital's DPO approves, done outside
  Yoda and outside these tools, with a record of who made it. That is out of scope for phase 1–3 (D6).
- **Visible marking.** Test sites show a "ระบบทดสอบ / TEST" banner, and their build stamp says `env=test`. Then a
  screenshot can never be mistaken for production, and the extension keeps its production guards for anything
  unmarked.
- **Yoda side.** The extension's existing privacy confirmations stay. A defect from a test environment is not
  automatically "safe": the tester still confirms there is no patient data.

### 5.4 Secrets

- **Generated per environment.** Database passwords and similar are generated per environment (infractl does
  this, sealed at rest) or come from CI's protected variables for the **test** scope. Production secrets are never
  available to test jobs: separate CI environments and separate variables.
- **No live integrations.** Test environments never get credentials for real external systems: the HIS/LIS, SMS,
  LINE official accounts, e-mail to real people, or payment. Those are stubbed or point at sandboxes, and the deploy
  template sets them by default.
- **Sign-in.** Test environments sign in against a **test realm** in Keycloak (or a test Keycloak), with test users
  only. They are never wired to the production realm.
- **Yoda holds no deploy secret** in phases 1–3. In phase 4, triggering a manual job uses the existing code-host
  connection (GitLab bot or GitHub App), which is already stored encrypted.

### 5.5 Teardown, limits and access

- **Teardown.**
  - Previews stop when the MR/PR merges or closes: the GitLab environment's `on_stop` job, or a GitHub workflow on
    `pull_request: closed`.
  - They also stop after **7 days without a deployment** (`auto_stop_in`).
  - Yoda's nightly environment sync lists previews whose MR is closed but which are still running, and tells the
    project's DEVs once.
- **Limits.**
  - A memory and CPU limit on every preview container (the deploy template sets them; appctl supports per-service
    limits).
  - At most **5 previews per project** at once. The deploy job refuses a sixth and says why.
  - A host-level alert at 80% memory.
- **Access.**
  - Test hosts are **LAN-only**, reachable from hospital machines and the VPN, never published to the internet.
  - Sign-in inside the app uses test accounts (above).
  - Optional later: Traefik/Caddy forward-auth against Keycloak, so only staff reach the test sites at all.

## 6. How it ties into Yoda

### 6.1 Deployment ↔ work item

Core already receives deployments with **ref** and **SHA**. It gains one job, *resolve deployment contents*,
which links each non-production deployment to work items:

- **Preview (branch deploy).** The deployment's ref equals an open MR's `sourceBranch` (and usually its `headSha`).
  That gives one MR, and through it one work item. Exact.
- **Shared environment (default-branch deploy).** A work item is *on test* when its MR is **merged** and the
  merge commit is an ancestor of the deployed SHA. Core asks the code host:
  - GitLab: `repository/compare` or `merge_base`;
  - GitHub: `compare/{merge}...{deployed}` with `status` `ahead` or `identical`.

  It checks only the work items whose MRs merged since the environment's previous deployment, so the calls stay
  few.
- **Stored.** The result goes in a new table, `work_item_deployments`: work item, repo, environment name, URL, SHA,
  `contains: 'exact' | 'merged'`, status, and deployed at. It updates on every deployment event and sync.

Without merge-commit data (squash merges, old MRs), the item shows "อาจอยู่ในระบบทดสอบ (ไม่ยืนยัน) / probably on
test (unconfirmed)" instead of guessing.

### 6.2 The deployment URL on the work item

A **Test environments** card on the work item (staff only) shows each environment:

- name, URL, short SHA and deployed time;
- **pipeline status** from `merge_requests.pipeline`;
- a state: `deploying`, `ready`, `failed`, `stale` (a newer commit exists on the MR than the one deployed), or
  `stopped`;
- an **เปิดระบบทดสอบ / Open the test site** button.

The same button appears on the QC `verify` task and in the tester's notification.

### 6.3 Testers: assigned, notified, open from the work item

- **Testers.** A work item gets an optional **Testers** list, defaulting to the project's QC members.
  - The PM or QC adds people for this change, such as ward staff who know the process or someone with a card
    reader for host-agent features.
  - In v1 testers are **staff members** of the project, as the extension requires today. Requesters as testers
    (the extension's planned phase 4) come later (D10).
- **Notification.** When a work item's change first reaches `ready` on a test environment, Yoda notifies the
  testers (bell, LINE, e-mail per their preferences) with the link and the drafted test cases (`draft-tests` output).
  The message reads: "WI-123 พร้อมทดสอบที่ <url> (commit 3f9c2e1)".
- **Change during testing.** If a new deployment changes the SHA while testing is open, testers get one "updated"
  note, and the card shows what changed (the commits since).

### 6.4 The extension: preview URL and defects to the right work item

- **Rules.** `MappingRule` gains optional `workItems: { id, ref, title }[]`:
  - a preview's rule carries its one work item;
  - a shared environment's rule carries the work items currently "on test" there.

  Rules for environments already flow to the extension (`source: 'gitlab'`). The source enum becomes
  `'app_url' | 'deployment'`, keeping `'gitlab'` as an accepted alias for one release.
- **Report form.** It gets **ทดสอบงาน / Testing work item**:
  - On a preview it is pre-filled and locked.
  - On a shared environment it is a picker of that environment's work items. The tester's assigned item comes
    first, and "ไม่เกี่ยวกับงานใด / none of these" is always offered.
- **Defect link.** `DefectReportCreate` gains `testingWorkItemId?`. Core checks that it belongs to the same
  project and is on that environment, then:
  - creates the defect work item as today;
  - records `found_in` (the defect points to the tested item, with the environment and SHA);
  - adds an event to the tested item ("พบข้อบกพร่อง D-45 ระหว่างทดสอบ").
- **Build stamp.** The page's build stamp (meta, well-known or header) still wins for the build fields. Deploy
  templates set `env=test` and `branch`, so the extension matches the build to the MR even when the URL rule is
  coarse.
- **Production detection.**
  - Unchanged: an environment with tier `production`, or an Application URL marked production, is production.
  - Added: a test environment whose URL also matches a production rule is reported as a configuration error on
    the project page and is **not** offered as a test environment. Production wins.

### 6.5 Status from pipelines and deployments

No new integration is needed:

- MR pipeline status is already tracked;
- deployments come from the existing GitLab `deployment` webhook and GitHub `deployment_status` events;
- the nightly environment sync stays as the safety net.

Additions:

- A **failed deployment** to a test environment (status `failed`) notifies the work item's DEV assignee once, like
  a failed pipeline.
- The secretary's `work_item` tool includes the test environment state. Then "งานนี้ทดสอบได้หรือยัง" gets a real
  answer.

### 6.6 Workflow: a "ready for test" step and pass/fail

New task type: `wait` with `until: 'deployed'`. It is a **system task**: no person works it, and it completes
itself when §6.1 finds the work item `ready` on a non-production environment of the project. It never blocks for
ever: after a timeout (default 2 working days) it notifies the PM, who can complete it by hand ("ทดสอบที่อื่น /
tested elsewhere").

The templates change like this:

**Shared environment (B), the default:**

```
dev:  implement → review-code (merge)          [draft-tests in parallel]
qc:   wait-deployed  "รอขึ้นระบบทดสอบ"           (system, new)
      verify          "ทดสอบระบบ"  (testers)     (existing, gets the Open button)
      approve-release (QC)                      (existing; blocked while blocking defects are open)
```

**Preview environments (A), per project opt-in:** testing moves **before** merge. `review-code` and `verify` run
side by side, and the merge happens after both pass:

```
dev:  implement → wait-deployed (preview) → verify (testers) ┐
                                           review-code (DEV)┴→ merge
qc:   approve-release (QC)
```

**Pass and fail.**

| Outcome | What moves |
|---|---|
| **Pass** | The tester completes `verify` with "ผ่าน / passed" (comment optional). `approve-release` opens for QC as today. |
| **Fail, blocking defect** | A defect of severity `high`/`critical`, or one the tester marks "ขวางการปล่อย / blocks release", linked through `testingWorkItemId`. `approve-release` stays blocked. **Shared environment**: the defect's own workflow (triage → fix → retest) carries the fix, and the tested item waits for it. **Preview**: the tested item's `verify` task goes back to "changes requested". The runner or DEV fixes it on the same branch, the preview redeploys, and testers are told. |
| **Fail, minor defect** | A separate defect work item, linked as "found in". It does not block the release, and the PM decides. |
| **Can't test** | The tester reports "ทดสอบไม่ได้" with a reason (site down, no data). `wait-deployed` reopens and the DEV is notified. |

The **defect** template's `retest` task gets the same treatment: it waits for the fix to reach a test environment,
then the reporter is notified with the link.

## 7. Build in Yoda or keep separate

### 7.1 In Yoda

- Deployment → work item resolution (`work_item_deployments`) and the Test environments card.
- `wait` / `until: deployed` system tasks and the template changes.
- The Testers list and notifications.
- `MappingRule.workItems`, `testingWorkItemId` on defects, `found_in` links, and release blocking.
- Optional (phase 4): "run the deploy job" through the code-host connection.

### 7.2 Separate (infra-control-panel or the project's CI)

- Building images, deploying, DNS, certificates, the test host itself, seeding and resetting data.
- Yoda stays an orchestrator of **people and status**, not of infrastructure. That keeps the hospital's blast
  radius small and lets teams keep the deploy method they already have.

### 7.3 What to reuse from infra-control-panel, and the additions it would need

For phase 3 previews, used **by CI on the test host**:

1. A REST endpoint to set an instance's image overrides and run **Update** (today they are web-only).
2. A **scoped API token** that may only create, update and delete instances whose id starts with a configured
   prefix (for example `preview-`), separate from the admin token.
3. An instance **TTL** (or a "delete after" timestamp), so a missed stop job cannot leave a preview behind.
4. A **"synthetic data only" host setting** that disables clone-from-external, pgloader, SeaTunnel, Airbyte and
   external object-sync sources on that host.
5. Optional: a template parameter for the seed job (a one-shot container run after the database is up).

Update after approval: the owner asked for these to be done now, so they are being built in the
infra-control-panel repository itself (on the hospital GitLab), in parallel with Yoda's phase 1. Yoda's own code
does not depend on them: phase 1 works with any deploy method that reports a GitLab environment or a GitHub
deployment.

Nothing from **rama-host-agent** is reused for deployment. Its only link is §2.2: a host-agent-dependent work item
should name it, so testers with the hardware are chosen.

## 8. Reference setups for project CI

### 8.1 Shared environment (phase 1)

A GitLab job on the default branch that deploys to the project's test server and declares the environment:

```yaml
deploy-test:
  stage: deploy
  rules: [{ if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH' }]
  environment:
    name: test
    url: https://appt.test.example.org
    deployment_tier: testing
  script:
    - ./ops/deploy-test.sh "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA"   # the team's own method: compose over SSH, appctl, …
```

GitHub: a workflow job with `environment: { name: test, url: … }` sets the deployment's `environment_url` itself.

### 8.2 Preview (phase 3) with appctl on the test host

```yaml
deploy-preview:
  rules: [{ if: '$CI_MERGE_REQUEST_IID' }]
  environment:
    name: review/$CI_MERGE_REQUEST_IID
    url: https://appt-mr$CI_MERGE_REQUEST_IID.test.example.org
    deployment_tier: development
    on_stop: stop-preview
    auto_stop_in: 7 days
  script:
    - ./ops/preview.sh up "preview-appt-$CI_MERGE_REQUEST_IID" "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA"   # calls appctl with the scoped token
stop-preview:
  rules: [{ if: '$CI_MERGE_REQUEST_IID', when: manual }]
  environment: { name: review/$CI_MERGE_REQUEST_IID, action: stop }
  script: [./ops/preview.sh down "preview-appt-$CI_MERGE_REQUEST_IID"]
```

Yoda can ship these as a documented CI template (`include:`) in phase 2. Projects copy it; Yoda never edits their
pipelines.

## 9. Phases

| Phase | Scope | Size |
|---|---|---|
| **1. Track and open (small)** | (a) Resolve deployments to work items (§6.1), both preview-by-branch and shared-by-ancestry. (b) The Test environments card and **Open the test site** on `verify`. (c) Notify QC/testers when a work item first reaches `ready`. (d) `MappingRule.workItems` + `testingWorkItemId` + the `found_in` link (extension and core). (e) The production-overlap check. (f) A guide: "set up a test environment for your project" (§8.1, test data rules). Pilot with **one project** that already has a UAT server. | 4–6 days |
| **2. Workflow** | The `wait` / `until: deployed` system task; template changes for the shared model; the Testers list; pass/fail outcomes and blocking defects; defect `retest` waits for the fix; the failed-deployment notice; the CI template for the shared environment. | 5–8 days |
| **3. Previews** | Per-project "preview environments" switch; the preview template variant (test before merge); stale and orphan reporting; a dedicated test host with infra-control-panel (its additions in §7.3, done in that repo), wildcard DNS and certificate; the preview CI template. | Yoda 4–6 days + infra-control-panel 5–8 days + host setup |
| **4. Optional** | Yoda triggers the project's manual deploy or reset job from the work item ("ขึ้นระบบทดสอบ" / "รีเซ็ตข้อมูลทดสอบ"); requesters as testers through the extension's phase 4; forward-auth on test sites; runner agent tasks that reproduce defects on the test site. | 5–8 days |

Phase 1 needs no new infrastructure: it uses whatever test servers projects already deploy to, as long as their CI
declares a GitLab environment or GitHub deployment with a URL.

## 10. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Someone loads production data into a test environment | Medium | Written rule; seed required; banner; fenced data tools (§7.3 item 4); DPO review of the guide before rollout. |
| Teams do not declare environments in CI, so Yoda sees nothing | Medium | Phase 1 guide and CI template; the project page shows "no test environment reported" with the fix. |
| Ancestry check is wrong after squash or rebase merges | Medium | Use the MR's recorded merge commit (squash commit on GitLab, `merge_commit_sha` on GitHub); otherwise show "unconfirmed" rather than guess. |
| Previews exhaust the test host | Medium (phase 3) | Per-project cap, container limits, TTL, orphan report. |
| A test URL also matches production | Low | Production wins; configuration error on the project page (§6.4). |
| infra-control-panel stays pre-1.0 and unmaintained | Medium | Phase 1–2 do not depend on it; phase 3 can use plain compose over SSH instead (the CI template hides which). |

## 11. Decisions for the owner

| # | Decision | Options | Recommendation |
|---|---|---|---|
| **D1** | Which kind of test environment first | Shared per project / per-MR previews / both at once | **Shared per project first**; previews as an opt-in per project in phase 3. |
| **D2** | Who deploys | Project CI / Yoda (core) / runners | **Project CI only.** Yoda tracks; in phase 4 it may *ask* CI to run its own deploy job. Runners never deploy. |
| **D3** | What the shared test environment follows | The default branch (production from tags) / a separate `test` branch | **The default branch**: no extra merge to keep in sync, and it matches how Yoda's MRs already target it. Projects with a `test` branch can still declare that environment; Yoda checks ancestry the same way. |
| **D4** | Where test environments run | A dedicated test host / the Yoda host / each project's existing UAT server | **Each project's existing UAT server in phase 1; a dedicated test host for previews in phase 3. Never the Yoda host.** |
| **D5** | Domains and certificates | Wildcard `*.test.<org domain>` with the hospital's internal CA or org wildcard certificate / Let's Encrypt DNS-01 / plain HTTP on the LAN | **Wildcard DNS on the hospital DNS + an internal-CA or org wildcard certificate.** DNS-01 only if the domain is public. No plain HTTP: the extension and sign-in both need HTTPS. |
| **D6** | Test data | Synthetic seed only / synthetic + DPO-approved anonymised copies / anything the team chooses | **Synthetic seed only** in phases 1–3. Anonymised copies only later, through a DPO-approved process outside Yoda. Never production copies. |
| **D7** | Role of infra-control-panel | Engine on the test host for previews, driven by CI / Yoda calls it directly / don't use it | **Engine on the test host, driven by CI** (phase 3), after the five additions in §7.3. Yoda does not call it. |
| **D8** | Test before or after merge | After merge (shared) / before merge (previews) | **After merge for the shared model; before merge for projects that turn previews on.** |
| **D9** | What a failed test does | Blocking defects hold the release and send the work back / every defect blocks / defects never block | **High/critical or tester-marked "blocks release" defects hold `approve-release`**; minor ones become linked work items for the PM to schedule. |
| **D10** | Who tests | QC members only / QC + named testers per work item / requesters too | **QC + named staff testers per work item** now; requesters (ward users) later with the extension's phase 4. |
| **D11** | Who can reach test sites | LAN + app test accounts / Keycloak forward-auth in front / public with a password | **LAN only + test accounts in a test Keycloak realm**; forward-auth as a phase 4 option. |
| **D12** | Teardown and limits for previews | Stop on merge/close + 7 days idle, 5 per project / no limit / manual cleanup | **Stop on merge/close, auto-stop after 7 idle days, at most 5 per project, memory limits required.** |

## 12. Not in scope

- Production deployment and release management. Yoda's `approve-release` stays a human approval; how a release
  reaches production is unchanged.
- Building images or editing projects' pipelines from Yoda.
- Load or performance test environments.
- Changes to infra-control-panel or rama-host-agent in this repository (the §7.3 additions are made in
  infra-control-panel's own repository).
