# Infrastructure assets: an inventory Yoda's AI can read and change (proposal)

Status: **approved 2026-12-02**: the owner approved every §12 recommendation (D1–D16) as written.
Phases A and B shipped in 1.28.0; phase C (changes to test, preview and dev through approved plans) in 1.29.0
([runbook, section 8c](../operations.md#8c-infrastructure-changes-1290)).

Owner request: "Can we make Yoda store infrastructure assets, which we may ask AI to manipulate?" The team wants
Yoda to know each project's infrastructure (servers, containers, databases, DNS, certificates, environments) and to
be able to ask Yoda's AI to change it.

Inputs read:

- Yoda: `docs/design/agent-tasks-proposal.md` (approved; phases 1, 1b and 2 shipped), `docs/design/test-environments-proposal.md`
  (approved), `apps/core/src/db/schema.ts` (`projects.noAi`, `autonomy`, budgets, `knowledge_entries` with
  `checked_at` / `due_at` / `sources`, `events`, `settings_audit`, `deploy_environments`, `project_test_environments`,
  `agent_tasks`, `agent_runs`), `apps/core/src/knowledge/due.ts` (staleness rules), `apps/core/src/mcp/server.ts`
  (the 16 runner tools), `packages/shared/src/projects.ts` (roles PM, BA, SA, DEV, QC).
- Prior art, read only: **infra-control-panel** (`infractl` + `appctl`, its README, INSTALL and `docs/ci-previews.md`
  on the `feat/ci-preview-engine` branch: scoped CI tokens, idempotent preview API, `SYNTHETIC_DATA_ONLY`).

## 1. Summary

- **Yes, with one rule: Yoda knows the infrastructure, but never holds the keys to it.** Yoda keeps an
  **inventory** (what exists, where, who owns it, what depends on what, how fresh the facts are). The credentials
  that read or change real systems stay on a dedicated **infra runner** inside the hospital network, and in the
  CI pipelines that already deploy.
- **Yoda is the index, not the source of truth.** The truth stays where it is applied: infrastructure-as-code in
  an ops repository, infra-control-panel's database, Proxmox, compose files in project repos. Yoda imports and
  re-checks them on a schedule, like knowledge refresh, and shows **drift** when what runs differs from what was
  recorded. Things no system can report (an external service, a hospital DNS record, a certificate from the
  internal CA) are entered by hand and re-checked by a review period.
- **No secret values in Yoda, ever.** An asset holds a **secret reference** (a Vault path, a CI variable name, an
  infra-control-panel instance, "on the infra runner"), never the value. Core refuses anything that looks like a
  secret. Nothing secret reaches the AI.
- **AI reads** the inventory through new MCP tools and a short infra block in `project_context`, with the same
  "do not send to AI" and visibility rules as knowledge, plus a per-asset "no AI" flag.
- **AI changes infrastructure as code.** A change is an agent task that ends in a **plan** (a merge request to the
  ops repository with a dry-run output) that a person approves. The pipeline applies it after merge, and Yoda
  verifies the result. Direct commands are allowed only on test and preview environments, only through scoped
  tokens, and only after approval. **Production changes are always merge requests, always approved by two people,
  and never applied by the AI itself.**
- **Phases:** A inventory (read only, hand-entered and imported); B AI can read it; C AI proposes changes to test
  environments; D production changes with approval. Each phase is useful alone.

## 2. Where we are

| Piece | Today |
|---|---|
| Project context | Repos, runners, members, approvers and knowledge conventions (`project_context`). Nothing about servers, databases or DNS. Infrastructure facts live, if anywhere, as free-text knowledge entries. |
| Environments | `deploy_environments` per repo (name, URL, tier, ref, SHA, status) from GitLab/GitHub; `project_test_environments` (one URL per project); `work_item_test_status`. These are deployments, not the machines they run on. |
| Freshness | Knowledge entries have `checked_at`, `due_at`, `due_reason` and `sources`. An entry is due after the project's review period (default 90 days) or when a push touches a cited file. The refresh preset re-checks due entries. |
| Runners | Claude Code or Codex on a staff machine or a server; claim, lease, heartbeat; tags for work, reach and tools; a per-task tool profile built from effective permissions; runner minutes and USD budgets per project. No runner touches infrastructure. |
| Guard rails | `effective = requested ∩ preset ceiling ∩ project policy ∩ starter's rights ∩ runner tags`. Repo write only as a `yoda/agent-*` branch plus an MR, granted by a DEV or PM. Every output is a draft. |
| Autonomy | `propose` (default) or `auto-assign`. Approvals, merges, releases and decisions are always human. |
| Audit | `events` per project (type, actor, actor kind, reason, payload). `settings_audit` for settings, including break-glass sign-ins. |
| infra-control-panel | One Docker host per panel pair. Admin token, a **read-only consumer token** (but it returns database connection details, so Yoda must not use it), and new **scoped CI tokens** (instance id prefix, named templates, limits, TTL). Generates and seals every instance secret. An audit log for container shells. No per-user roles. |

The gap: Yoda cannot answer "where does this project run, what does it depend on, and is that still true?", and
the AI has no safe way to act on the answer.

## 3. What an infrastructure asset is

### 3.1 Kinds

An **asset** is one thing that runs, stores, routes or secures a project. The kinds are a fixed list in phase A
(new kinds are a small code change; attributes per kind are data):

| Kind | Thai label | Examples | Typical source |
|---|---|---|---|
| `host` | เครื่องแม่ข่าย | A Proxmox node, a physical server, a Docker host running infra-control-panel | Proxmox API, by hand |
| `vm` | เครื่องเสมือน | A Proxmox VM or LXC container | Proxmox API, IaC |
| `stack` | ชุดบริการ | A compose project, an `appctl` app instance, an `infractl` infra instance | infra-control-panel, compose file in a repo |
| `service` | บริการ | One container or systemd service inside a stack (frontend, API, worker, Keycloak) | Same as its stack |
| `database` | ฐานข้อมูล | PostgreSQL, MySQL, MongoDB, Redis; a database inside a server | infra-control-panel, IaC, by hand |
| `storage` | ที่เก็บข้อมูล | An object store bucket, an NFS share, a backup target | infra-control-panel, by hand |
| `dns` | ชื่อโดเมน (DNS) | A record or a wildcard (`*.test.example.org`) | IaC, by hand; checked by resolving |
| `certificate` | ใบรับรอง (TLS) | A wildcard certificate, its issuer and expiry | Checked by connecting; infra-control-panel's TLS table |
| `endpoint` | ช่องทางเชื่อมต่อ | A published URL or host:port, a proxy route, a firewall opening | infra-control-panel (Traefik routes), IaC, by hand |
| `environment` | สภาพแวดล้อม | `prod`, `test`, `preview/*`, `dev` of a project | Code host environments (already tracked), by hand |
| `external` | บริการภายนอก | HIS/LIS interface, SMS gateway, LINE OA, a cloud API, the hospital's Keycloak | By hand |

Kept out on purpose: user accounts, firewall rule bodies, network diagrams of the whole hospital, and anything
about patients. Yoda inventories what **its projects** run on and depend on, not the hospital's whole estate.

### 3.2 Fields

```ts
InfraAsset = {
  id: uuid
  kind: AssetKind
  name: string                          // unique within (kind, scope): "appt-api", "pve-02", "*.test.example.org"
  title?: string                        // a human name, Thai or English
  environment: 'prod' | 'test' | 'preview' | 'dev' | 'shared'   // 'shared' = serves several (a Proxmox node)
  criticality: 'normal' | 'high'        // high = clinical service or holds patient data (§7)
  holdsPatientData: boolean             // a database, storage or stack with real patient data
  noAi: boolean                         // never sent to any AI, like knowledge (§5.3)
  owners: { personId?: uuid; team?: string }[]   // who answers for it; at least one person for prod
  projects: { projectId: uuid; relation: 'owns' | 'uses' }[]   // an asset may serve several projects
  repos?: { repo: string; path?: string }[]      // where its definition lives (IaC, compose file)
  attributes: Record<string, string | number | boolean>  // non-secret facts per kind (§3.3)
  secretRefs: SecretRef[]               // §4; never values
  source: { kind: SourceKind; ref: string }     // §3.5
  observedAt?: timestamp                // last time a collector saw it
  checkedAt?: timestamp                 // last time a person confirmed it
  drift?: { state: 'none' | 'drifted' | 'missing' | 'unmanaged'; since: timestamp; summary: string }
  state: 'active' | 'retired'
}
```

### 3.3 Attributes per kind

Attributes are plain facts, validated by a small JSON schema per kind, and never secret:

- `host` / `vm`: hypervisor node, vCPU, RAM, disk, OS and version, IP addresses, VM id, tags.
- `stack` / `service`: image and tag, published ports, memory and CPU limits, health URL, the panel instance id.
- `database`: engine and version, size, backup schedule, last good backup time, replica of.
- `dns`: record type and value, TTL, zone (internal or public).
- `certificate`: names covered, issuer (internal CA, organisation wildcard, Let's Encrypt), not-after date.
- `endpoint`: URL or host:port, who may reach it (LAN, VPN, internet).
- `environment`: tier, URL, the code-host environment it maps to.
- `external`: vendor, contract or contact (a role, not a person's phone number), sandbox available or not.

### 3.4 The dependency graph

Assets link to each other with typed edges (`infra_links`):

| Edge | Meaning | Example |
|---|---|---|
| `runs_on` | placement | `appt-api` (service) → `appt` (stack) → `docker-test-01` (vm) → `pve-02` (host) |
| `depends_on` | needs it to work | `appt-api` → `appt-db` (database), → hospital Keycloak (external) |
| `exposed_by` | reachable through | `appt` → `https://appt.test.example.org` (endpoint) |
| `resolves_to` | DNS | `*.test.example.org` (dns) → `docker-test-01` |
| `secured_by` | TLS | the endpoint → the wildcard certificate |
| `backs_up_to` | backups | `appt-db` → the backup bucket |
| `part_of` | grouping | everything above → `appt / test` (environment) |

The graph answers the questions that matter before a change: **what breaks if this goes down** (walk `depends_on`
and `runs_on` backwards), **where does this run** (walk forwards), and **which projects are affected** (the union of
their `projects`). The plan card (§6.4) shows this "blast radius" for every change.

Environments tie the graph to what Yoda already knows: an `environment` asset maps to the project's code-host
environments (`deploy_environments`) and its test environment URL, so the work item's test environment card can
show the stack and host behind it.

### 3.5 Where the truth lives

| Source | What it gives | How Yoda gets it | Who changes it |
|---|---|---|---|
| **IaC in an ops repository** (Terraform/OpenTofu for Proxmox VMs and DNS, Ansible for hosts, compose files) | The **desired** state | Core reads the files through the existing code-host connection (as it reads repos today), parsed by a small importer per format; a push marks affected assets for re-check, like knowledge sources | Merge requests |
| **Compose files in project repos** | Desired stacks and services | Same | Merge requests |
| **infra-control-panel** | Observed instances, templates, images, routes, TLS domains, drift between template revision and instance | The **infra runner** calls a new read-only inventory API (§9) | The panel, CI tokens |
| **Proxmox** | Observed nodes, VMs, resources, tags | The infra runner, with a Proxmox API token holding the read-only `PVEAuditor` role | Proxmox (via IaC preferred) |
| **DNS and TLS** | Observed records and certificate expiry | The infra runner resolves names and opens a TLS connection | IaC or the hospital's DNS team |
| **Code hosts** | Environments and deployments | Already tracked by core | CI |
| **By hand** | Everything else | Forms in Yoda, or a CSV/YAML import | A person in Yoda |

Recommended rule (D2): **an asset has one source.** An imported asset is read only in Yoda except for the
Yoda-only fields (owners, projects, criticality, `holdsPatientData`, `noAi`, notes). To change an imported fact, you
change its source. A hand-entered asset can be "adopted" later by an importer that finds the same thing.

### 3.6 Freshness and drift

The same idea as knowledge entries, with two clocks:

- **Observed.** A collector run (§5.4) reports a snapshot per source. Core compares it with the stored assets:
  - a fact changed and the source is IaC: **drifted** ("ค่าจริงไม่ตรงกับที่กำหนด"), with the field-by-field diff;
  - a recorded asset is no longer seen: **missing** ("ไม่พบในระบบ");
  - something runs that no source describes (a VM with no IaC, a container started by hand): **unmanaged**
    ("ไม่มีที่มา"), listed for an owner to adopt or retire;
  - otherwise `observedAt` moves forward.
- **Checked.** Hand-entered assets have no collector. They are **due** after the project's review period (the
  same `knowledge_review_days`, default 90) and show "อาจล้าสมัย" until an owner confirms them.
- **Expiry.** Certificates warn at 30 days and 7 days to their owners and the PM; a backup older than its
  schedule allows warns the database owner.
- **Source changed.** A push to the ops repository or a project repo that touches an asset's defining file marks
  the asset due for re-check, reusing `markSourcesChanged`'s matching.

Drift and expiry become notifications and, in `auto-assign` projects, can start a read-only "investigate drift"
agent task (§6.7). Drift is never "fixed" automatically.

## 4. Secrets

**Rule: Yoda stores references, never values.** This holds for core, the database, attachments, knowledge, events
and anything sent to an AI.

```ts
SecretRef = {
  name: string                          // "db password", "Proxmox token"
  where: 'vault' | 'ci-variable' | 'infra-panel' | 'runner-local' | 'other'
  ref: string                           // "kv/appt/test/db", "appt-group / APPCTL_CI_TOKEN", "infractl:appt-db/postgres",
                                        // "infra-runner-01: ~/.config/yoda-infra/proxmox", or a sentence
  rotatedAt?: date                      // when an owner says it was last rotated; a reminder, not proof
}
```

- **Validation.** Core refuses an attribute, note or secret reference that looks like a secret: the gitleaks rule
  set already used in this repository (private keys, tokens with known prefixes such as `rcp_ci_`, `glpat-`,
  `ghp_`), high-entropy strings over 20 characters in fields not meant for them, `password=` / `token:` patterns,
  and PEM blocks. The error says what was found and asks for a reference.
- **Collectors scrub at the source.** The infra runner's collectors send only listed fields. Environment
  variables, compose `.env` files, container command lines and panel responses are never forwarded. The
  infra-control-panel inventory API (§9) returns no credentials by design, as its CI API already does.
- **Core re-checks** every snapshot with the same validator before storing it, drops a matching field and logs
  `infra.secret_rejected` (field name only, never the value).
- **Nothing secret to the AI.** Infra tools return secret **references** only, and only their `name` and `where`
  (not the `ref`) unless the task is an infra-change task on an infra runner that needs to know which credential
  to load. Even then the agent gets a name such as `proxmox-readonly`, and the runner resolves it locally. The
  value never enters the agent's context: tools that use a credential (`terraform plan`, `appctl` calls) read it
  from the runner's environment, which the per-task tool profile does not let the agent print.
- **Where keys live.** Vault (if the hospital runs one) or the runner machine's own protected files for the infra
  runner; CI protected variables for pipelines; infra-control-panel's sealed store for instance credentials.
  Recommended (D3): start with **the runner machine's own files and CI variables**, add Vault paths when there is a
  Vault.

## 5. How the AI reads it

### 5.1 MCP tools for runners

All take the `runId`, act inside the run's effective scope (§6.2), and drop `noAi` assets and those of `noAi`
projects.

| Tool | Returns |
|---|---|
| `infra_context` | The project's assets by environment, as a short outline: environment → stacks → services, databases, endpoints, certificates (with expiry), hosts; owners; drift and due markers. Capped at about 4k tokens; larger projects get the top levels and a hint to call `get_infra_asset`. |
| `get_infra_asset` | One asset: attributes, links, owners, secret reference names, source, observed and checked times, drift diff. |
| `infra_graph` | The neighbours of an asset to a depth (default 2), forwards or backwards: "what depends on `appt-db`". |
| `report_infra_snapshot` | Collector runs only (§5.4): a scrubbed snapshot for one source. |
| `propose_infra_change` | Change tasks only (§6): the plan, its dry-run output, the affected assets and the rollback steps. |
| `record_infra_verification` | Change tasks only: verification checks and their results after an apply. |

`project_context` gains a three-line infra summary ("prod: 2 VMs on pve-02, 1 PostgreSQL; test: appctl on
docker-test-01; 1 certificate expires in 21 days; 2 assets drifted") so agents know the tools are worth calling.

### 5.2 Yoda's own AI (secretary, drafts)

- The secretary gets one tool, `infra_status(project, question?)`, returning the same outline as `infra_context`.
  Staff can ask "ระบบ appt ทดสอบรันอยู่เครื่องไหน", "ใบรับรองใดใกล้หมดอายุ", "ถ้าปิด pve-02 กระทบโครงการใด".
- SA drafts for a change that touches infrastructure (a new service, a new database) get the infra summary as
  context, so the design names real hosts and environments.
- Requesters never see infrastructure: no tool, no card, no mention in requester-visible threads.

### 5.3 Filtering

- **"Do not send to AI".** A `noAi` project gets no infra tools at all. A `noAi` asset is invisible to every AI
  tool, and so are its secret reference names; it appears to the AI only as a count ("1 asset hidden").
- **Patient-data assets** (`holdsPatientData`): the AI sees that the asset exists, its kind, environment, owners
  and links, but not attributes that could locate the data (host addresses, database names, bucket names) unless
  the project's policy allows full detail (D6).
- **Internal addresses.** Host names and IP addresses go to the AI provider like code does today. Projects that
  must not send them set "infra detail to AI" to **summary**: names are replaced with stable aliases
  (`host-1`, `db-2`) in tool results, and the runner maps them back locally for changes.
- **Web queries.** The existing web query filter already refuses internal hosts and private addresses. Asset names
  and addresses are added to its block list, so an agent cannot search the web for them.
- **Visibility.** Staff see the assets of projects they belong to; admins see all. A run sees what its starter can
  see, as for knowledge (agent tasks D8).

### 5.4 Collectors (how assets stay fresh)

A **collector** is a built-in agent-task preset, `infra-collect` ("สำรวจโครงสร้างพื้นฐาน"), that runs on an infra
runner without an AI at all: plain code in `yoda-runner` calls each source's read API, maps the result to assets,
scrubs it and calls `report_infra_snapshot`. No model is involved, so nothing reaches an AI provider and it costs
no tokens. It runs daily per source (admin-set), after a push to an ops repository, and on demand ("สำรวจใหม่").

Core reads IaC and compose files from repos itself (it already has the code-host connection and needs no infra
credential for that). Everything that touches a live system goes through the infra runner.

## 6. How the AI changes it

### 6.1 The shape of a change

An infra change is an **agent task** with the preset `infra-change` ("ขอเปลี่ยนแปลงโครงสร้างพื้นฐาน"). It reuses
everything agent tasks already have (queue, lease, budgets, result card, cancel, events) and adds a fixed flow:

```
request ─▶ plan (runner, dry run) ─▶ approval (people) ─▶ apply ─▶ verify ─▶ done
                 │                        │                  │         └─ fails ─▶ rollback ─▶ verify
                 └─ refused / blocked     └─ rejected        └─ fails ─▶ rollback
```

- **Request.** A person (or the secretary, as a proposal card) states the goal: "เพิ่ม RAM ของ appt-api ทดสอบเป็น
  2 GB", "ต่ออายุใบรับรอง *.test", "เพิ่ม preview ให้โครงการ lab-report". The request names the assets or the
  environment; the form shows the blast radius from the graph before anything runs.
- **Plan.** A runner with the right reach writes the change **as code** in the ops repository (or the project repo
  for a compose file) on a `yoda/infra-<id>-<slug>` branch, runs the dry run (`tofu plan`, `ansible --check
  --diff`, `docker compose config` diff, appctl template revision diff), and calls `propose_infra_change` with the
  diff, the dry-run output (scrubbed), the affected assets, the expected downtime, and the rollback steps. Core
  opens the merge request (as for code today) and shows a **plan card**.
- **Approval.** People approve on the plan card in Yoda, which also approves the MR in the code host (§6.3).
- **Apply.** For changes as code, **the ops repository's pipeline applies after merge**, with its own protected
  credentials. Yoda does not apply anything. For the few direct actions allowed on test (§6.2), the infra runner
  runs exactly the approved plan.
- **Verify.** After the pipeline (or the runner) reports success, an infra runner re-collects the affected
  sources and runs the plan's checks (health URL answers, the new value is observed, the certificate's not-after
  moved). The result is recorded with `record_infra_verification`, and the assets' observed state updates.
- **Rollback.** Every plan carries its rollback: revert the MR (the default for changes as code), restore a
  snapshot (infra-control-panel, Proxmox), or a named step. A failed verify offers **ย้อนกลับ** (rollback) to the
  approvers; it is itself a change that runs the same flow, with the approval pre-filled for test and re-asked for
  production.

### 6.2 Change levels

| Level | What the AI may do | Where | Who applies |
|---|---|---|---|
| **R** read | Read the inventory, read live state through collectors, explain, investigate drift | All environments | Nobody |
| **C** change as code | Write an MR to an ops or project repo with a dry run | All environments | The repo's pipeline, after merge and approval |
| **T** direct on test | Run an approved, scoped action: appctl Update or reseed through a CI-scoped token, restart a test stack, restore a test snapshot | `test`, `preview`, `dev` only | The infra runner, after approval |
| **P** direct on production | None | — | Only people, outside Yoda (break-glass, §6.6) |

Recommended (D4): the AI never applies directly to production. Production changes are level C only. The pipeline
that applies them is the one the infra team already reviews and controls.

### 6.3 Approval rules

| Environment | Who may approve | How many | Extra |
|---|---|---|---|
| `dev`, `preview` | A DEV or PM of the project | 1 | Auto-approve allowed for listed routine actions (§6.7) |
| `test` | A DEV or PM of the project, or an owner of an affected asset | 1 | — |
| `prod` | The project PM **and** an owner of each affected `high` asset (or an infra admin) | 2, and never the requester alone | A change window (admin-set, e.g. weekdays 07:00–17:00 outside clinic peaks unless marked urgent); a written reason; the blast radius acknowledged |
| `shared` (a host serving several projects) | An infra admin, plus the PM of each affected project is notified | 1 + notice | Treated as `prod` if any affected project has a `prod` asset on it |

- The secretary, schedules and presets can never approve.
- A plan is valid for 24 hours. Apply refuses if the plan's base (the ops repository's default branch head, or the
  observed state hash) changed since the plan was made; the runner must re-plan.
- Approving in Yoda approves the MR in the code host through the existing connection, so the code host's own
  approval rules (protected branches, CODEOWNERS) still apply on top. Yoda never weakens them.

### 6.4 The plan card

```
┌ แผนการเปลี่ยนแปลง · appt / ทดสอบ · runner: infra-runner-01 · 6 นาที ──────── รออนุมัติ ┐
│ เป้าหมาย: เพิ่มหน่วยความจำ appt-api เป็น 2 GB                                          │
│ สิ่งที่จะเปลี่ยน: appt-api memory 1 GB → 2 GB (ops/appt/test/compose.yml)             │
│ กระทบ: appt (ทดสอบ) · บริการจะรีสตาร์ต ~30 วินาที · โครงการอื่น: ไม่มี                 │
│ ทดลองรัน (dry run): ผ่าน · ย้อนกลับ: revert MR !42                                     │
│ [ดูแผนเต็ม] [ดู MR] [อนุมัติ] [ขอแก้ไข] [ไม่อนุมัติ]                                   │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

Production cards are red-bordered, show "ระบบใช้งานจริง", list every approver still needed, and disable
**อนุมัติ** outside the change window unless the change is marked urgent with a reason.

### 6.5 Permissions and runners

The agent-tasks formula gains two terms:

```
effective = requested ∩ preset ceiling ∩ project policy ∩ starter's rights ∩ runner tags
            ∩ asset scope ∩ environment level
```

- **Asset scope.** A change task names its assets (or one environment). Its plan may touch only those; core
  rejects a plan whose affected assets are outside the scope and logs it.
- **Environment level.** The project's infra policy (PM, ceilings set by an admin) sets the highest level per
  environment. Default: `dev`/`preview` T, `test` T, `prod` C.
- **Infra runners.** A new runner kind, **infra**, set up by an admin on a server inside the hospital network (not
  a staff laptop). It advertises reach as tags: `infra:collect:<source>`, `infra:plan:<scope>`,
  `infra:apply-test:<scope>`. Its credentials are read only (Proxmox `PVEAuditor`, the panel inventory token) plus
  the scoped CI tokens for test actions. **It holds no production write credential**; production applies happen
  in the ops pipeline. An infra runner never takes ordinary agent or code tasks, so its credentials are never in a
  room with a general-purpose task.
- **Tool profile.** For change tasks the runner allows the agent to edit files in the ops repository worktree, run
  the listed dry-run commands, and call the yoda MCP tools. Commands that apply (`tofu apply`, `ansible` without
  `--check`, `docker compose up`, `ssh`) are not on the allowed list; the runner itself runs the approved action
  for level T after core hands it the approved plan id. The agent cannot print environment variables or read the
  credential files.
- **Core holds no infra credentials.** Core faces the AI providers, the web and every user. If it held infra keys,
  a flaw in core (or a prompt injection that reaches a core tool) would reach the infrastructure. With keys only on
  the infra runner and in pipelines, the worst a core compromise can do is propose. The cost is one more machine to
  run; the hospital already runs servers for this.

### 6.6 Break-glass

- When something is down, people fix it directly, as today. Yoda does not stand in the way and is not in the path.
- Afterwards, the person records it in Yoda with **บันทึกการแก้ไขฉุกเฉิน** (record an emergency change): what, why,
  when. The next collector run shows the change as drift; linking the drift to the record clears it, and the infra
  team then brings the IaC in line (an AI can draft that MR).
- Unrecorded drift on a production asset notifies its owners and the PM within a day.
- The AI never uses break-glass and has no path to it.

### 6.7 Project modes and the existing guard rails

| | `propose` (default) | `auto-assign` |
|---|---|---|
| Collectors | Run on schedule (no AI, read only) | Same |
| Read-only infra questions (agent task, secretary) | As agent tasks today | As agent tasks today |
| Drift or expiry found | A notification | A read-only "investigate drift" agent task starts; its report proposes a change, nothing more |
| Change task starts | Only when a person starts or confirms it | The secretary may start the **plan** for routine items on a list (renew a test certificate, extend a preview TTL, reseed a test environment); anything else is a card |
| Approval | Always people (§6.3) | Always people; `dev`/`preview` routine actions on the admin's list may be auto-approved |
| Production | C only, 2 approvers | Same. Autonomy never changes production rules. |

Other guard rails carry over unchanged: every output is a draft until a person keeps it; runner minutes and the USD
budget count infra tasks; the secretary's daily caps apply; three failed runs hand the task back to people.

### 6.8 Limits

- **Time.** Plan: 30 minutes by default, 1 hour ceiling. Apply and verify for level T: 30 minutes, then the runner
  stops and reports partial; a partial apply on test triggers the rollback offer at once.
- **Size.** At most 20 affected assets per change (admin-set); bigger changes are split.
- **Budget.** Infra tasks count toward the project's runner minutes and USD budget. Collectors count runner minutes
  only (no model).
- **Rate.** At most one change in flight per environment of a project; a second waits ("รอการเปลี่ยนแปลงก่อนหน้า").

### 6.9 Audit

- Every step writes an `events` row: `infra.asset.created/updated/retired`, `infra.snapshot` (counts, drift found),
  `infra.secret_rejected`, `infra.change.requested/planned/approved/rejected/applied/verified/rolled_back/failed`,
  `infra.emergency.recorded`. Approvals record who, when, and the plan hash they saw.
- A new `infra_changes` table keeps the plan, its dry-run output (scrubbed), the MR, approvals, apply and verify
  results, so the history of an asset reads as a list of changes. Rows are never deleted; an admin can export them
  for the hospital's change records.
- Transcripts stay on the runner, as for agent tasks.

## 7. Risks

| Risk | Where it bites | How it is handled |
|---|---|---|
| **A secret leaks into Yoda or to an AI** | A collector forwards an env file; a person pastes a password into a note | References only (§4); collectors send listed fields; core re-validates every write with the gitleaks rules and high-entropy checks; secret names, not refs, to the AI; the panel's inventory API returns no credentials. |
| **Core is compromised** (or a prompt injection reaches a core tool) | Core talks to AI providers and the web | Core holds no infra credentials (§6.5). The worst outcome is a bad proposal, which still needs human approval and a pipeline. |
| **The infra runner is compromised** | It holds read credentials and test-scoped tokens | A dedicated server, admin-paired, no general tasks; read-only and test-scoped credentials only; no production write key; its tokens are revocable in one place (panel CI tokens, Proxmox token). |
| **The AI makes a wrong production change** | A misread plan, a hallucinated value | Production is change-as-code only; dry run attached; two approvers; change window; plan expires and is re-checked against the current state; the pipeline applies; verify and rollback (revert MR). |
| **The AI reaches patient data** | An agent connects to a production database while "investigating" | Infra tasks have no database data access: the runner profile has no database clients and the infra runner has no database credentials. `holdsPatientData` assets hide locating attributes from the AI by default. Data fixes go through the application's own process, never infra tasks. |
| **Clinical service outage** | A restart or migration during clinic hours | `criticality: high` assets need an owner's approval; change window; expected downtime on the plan card; one change in flight per environment. |
| **Real data in test** | A change copies production data to test to "reproduce" | The test-environments rule stands: synthetic data only; the AI's level T actions are limited to the CI-scoped panel API on a `SYNTHETIC_DATA_ONLY` host, which has no import tools. |
| **The inventory is wrong** (stale or hand-entered errors) | The AI plans against a false picture | Observed and checked times shown everywhere; due and drift markers in every AI tool result; plans are made against the live dry run, not the inventory alone. |
| **Internal topology goes to an AI provider** | Host names and addresses in prompts | Same as code today; per-project "summary" mode with aliases (D6); never in web queries. |
| **Approval fatigue** | Many small test changes | Routine `dev`/`preview` actions on an admin list may auto-approve; batched notifications. |
| **infra-control-panel stays pre-1.0** | The panel source and level T actions depend on it | Phases A–B work without it (by hand, Proxmox, IaC); level T actions use only its CI API, which has a test suite; collectors for it are one adapter among several. |
| **People bypass Yoda** | Direct changes, as today | Expected; collectors turn them into drift, and the emergency record closes the loop (§6.6). |

## 8. Data model (sketch)

- `infra_assets`: the fields in §3.2. Unique `(kind, scope, name)` where scope is the source or "manual".
- `infra_asset_projects`: asset, project, relation.
- `infra_links`: from asset, to asset, kind, source.
- `infra_sources`: one row per configured source (kind, label, the infra runner that serves it, schedule, last
  snapshot, status). Config only; no credentials.
- `infra_snapshots`: per source run: when, counts, the drift found (summary), the runner.
- `infra_changes`: agent task, environment, affected assets, plan hash, MR, approvals, apply and verify results,
  rollback of.
- `projects` gains `infra_policy` (levels per environment, AI detail: full or summary, routine auto-approve list).
- `runners.kind` gains `infra`.

## 9. infra-control-panel additions

Made in that repository, like the five previews additions (exact requirements:
[infra-control-panel-inventory-api.md](infra-control-panel-inventory-api.md)):

1. **An inventory API with its own read-only token** (`GET /api/inventory`): instances, templates and their
   revisions, services with image and limits, routes and domains, TLS domains with expiry, snapshots, drift state.
   No credentials, paths, env values or container output. The existing consumer token is not suitable, because it
   returns connection details.
2. **A dry-run flag** on the CI `PUT` (`"dryRun": true`): validate and report what would change (images, template
   revision, seed), without pulling or recreating.
3. **An audit entry per CI call** (token, instance, action, outcome), readable by the inventory token, so Yoda's
   verify step can see what the panel actually did.

## 10. UX (Thai first)

- **Project → โครงสร้างพื้นฐาน (Infrastructure)** tab: environments as columns (ใช้งานจริง / ทดสอบ / พรีวิว), assets as
  a tree (เครื่อง → ชุดบริการ → บริการ), chips for "อาจล้าสมัย", "ค่าจริงไม่ตรงกับที่กำหนด", "ใบรับรองหมดอายุใน 21
  วัน", "มีข้อมูลผู้ป่วย", "ไม่ส่งให้ AI". A graph view ("ความเชื่อมโยง") for one asset and its neighbours.
- **Asset page:** facts, owners, links, secret references (name and where), source and times, drift diff, history of
  changes. Buttons: **ยืนยันว่าถูกต้อง** (confirm), **ขอเปลี่ยนแปลง** (request a change), **สำรวจใหม่** (re-collect),
  **ปลดระวาง** (retire).
- **Admin → แหล่งข้อมูลโครงสร้างพื้นฐาน** (sources): add a source, pick its infra runner, schedule, last result.
- **The work item's test environment card** shows the stack and host behind the environment.
- **Plan card** as in §6.4; **ประวัติการเปลี่ยนแปลง** (change history) per project and per asset.

## 11. Phases

| Phase | Scope | Useful alone because |
|---|---|---|
| **A. Inventory, read only** | Tables (§8); kinds and attributes; hand entry and CSV/YAML import; links and the graph view; owners; secret references with the validator; checked/due rules; certificate expiry reminders from hand-entered dates; the Infrastructure tab; importers for compose files and code-host environments (core reads repos, no credentials). | The team has one place that says where each project runs, who owns it and what depends on it. |
| **B. Collectors and AI read** | The infra runner kind; the `infra-collect` preset (no model) with adapters for Proxmox (read only), infra-control-panel (inventory API, §9 item 1), DNS and TLS checks; snapshots, drift, missing and unmanaged; MCP `infra_context`, `get_infra_asset`, `infra_graph`, `report_infra_snapshot`; the infra block in `project_context`; the secretary's `infra_status`; patient-data and summary-mode filtering. | Answers are live and the AI can explain the infrastructure, plan work around it and spot drift. |
| **C. Changes to test, via MR** | The `infra-change` preset; `propose_infra_change`, `record_infra_verification`; the plan card; approval rules for `dev`/`preview`/`test`; MR to the ops repo, applied by its pipeline; level T actions through the panel's CI API with dry run (§9 item 2); verify and rollback; `infra_changes` and audit events; the emergency record. | The AI does routine test-environment work (resize, reseed, renew, add a preview) with a person approving each step. |
| **D. Production, as code, with approval** | Two-person approval, change windows, `criticality: high` owners, shared-host rules; production plan cards; unrecorded-drift alerts on production; the routine auto-approve list (dev/preview only). | Production changes get the same plan, review and audit trail, with the pipeline still applying them. |

Phase A needs no new infrastructure. Phase B needs one infra runner. Phase C needs an ops repository with a
pipeline (or per-project compose files) and, for level T, the panel additions.

## 12. Decisions for the owner

Approved 2026-12-02: every recommendation as written.

- **D1. Scope of the inventory.** (a) What Yoda's projects run on and depend on (§3.1 kinds), owned per project;
  (b) the hospital's whole estate; (c) only environments and URLs (no hosts or databases). **Recommended: (a).**
- **D2. Source of truth.** (a) Yoda is an index: imported assets are read only in Yoda except Yoda-only fields;
  changes go to the source (IaC, panel, Proxmox); hand entry for the rest; (b) Yoda is the source of truth and
  pushes to systems; (c) hand entry only. **Recommended: (a).**
- **D3. Where secrets live.** (a) References only; the infra runner's own protected files and CI protected variables
  now, Vault paths when a Vault exists; (b) Yoda stores encrypted infra secrets like its other settings; (c) Vault
  required from the start. **Recommended: (a).**
- **D4. Who holds infra credentials.** (a) A dedicated infra runner inside the network (read-only plus test-scoped
  tokens) and the ops pipelines (production); core holds none; (b) core holds read-only credentials for collectors;
  (c) staff runners use their owners' credentials. **Recommended: (a).**
- **D5. How changes are made.** (a) As code (MR to an ops or project repo, applied by its pipeline) everywhere;
  direct scoped actions allowed on test/preview/dev only, after approval; never direct on production; (b) as code
  only, even on test; (c) direct commands with approval everywhere. **Recommended: (a).**
- **D6. Infra detail sent to the AI.** (a) Full detail by default, except `noAi` assets (hidden) and locating
  attributes of `holdsPatientData` assets (hidden); a PM can switch a project to summary mode (aliases);
  (b) summary mode by default; (c) no infra data to AI. **Recommended: (a).**
- **D7. Production approval.** (a) Two people: the project PM and an owner of each affected high-criticality asset
  (or an infra admin), never the requester alone, inside an admin-set change window unless marked urgent;
  (b) one approver; (c) an infra admin only. **Recommended: (a).**
- **D8. Test approval.** (a) One DEV or PM of the project, or an asset owner; routine dev/preview actions on an
  admin list may auto-approve; (b) always one person, no auto-approval; (c) no approval on test. **Recommended:
  (a).**
- **D9. Autonomy modes.** (a) `auto-assign` may start read-only drift investigations and the plan (never the
  apply) of routine changes; production rules never change with mode; (b) infra tasks always start from a person.
  **Recommended: (a).**
- **D10. Collectors.** (a) Plain code on the infra runner, no AI model, daily plus after pushes and on demand;
  (b) an AI agent collects. **Recommended: (a)**: cheaper, deterministic and nothing goes to a provider.
- **D11. Drift handling.** (a) Notify owners and the PM; in `auto-assign` start an investigation; never fix
  automatically; unrecorded production drift alerts within a day; (b) auto-revert drift on test.
  **Recommended: (a).**
- **D12. Break-glass.** (a) People act directly outside Yoda and record it afterwards; drift closes the loop; the
  AI never has a break-glass path; (b) a Yoda break-glass button that lifts approvals. **Recommended: (a).**
- **D13. infra-control-panel's role.** (a) A source (inventory API) and the engine for level T test actions
  through its CI API, after the three additions in §9; (b) a source only; (c) not used. **Recommended: (a).**
- **D14. Patient data.** (a) Infra tasks never read data: no database clients or credentials on the infra runner;
  `holdsPatientData` assets need an owner's approval for any change; synthetic data only on test; (b) allow
  read-only database queries for investigations. **Recommended: (a).**
- **D15. Default limits.** (a) Plan 30 min (ceiling 1 h), apply/verify 30 min, 20 assets per change, one change in
  flight per environment, plans valid 24 h, counted in runner minutes and USD budgets; (b) other values.
  **Recommended: (a).**
- **D16. First phase.** (a) Phase A as in §11, then B; C and D after the owner reviews B in use; (b) A and B
  together. **Recommended: (a)**: the inventory is useful on its own and proves the model before any credential
  is involved.

## 13. Not in scope

- Building or running a CMDB for the whole hospital, or replacing the infra team's tools.
- Monitoring and alerting (uptime, metrics, logs). Yoda may link to dashboards from an asset, not replace them.
- Storing or rotating secret values.
- Changes to the applications' own data, schemas or migrations (those stay in the application's repo and workflow).
- The changes to infra-control-panel in §9 (made in its own repository).
