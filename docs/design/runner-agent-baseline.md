# A central agent setup for every runner (built in 1.83.0)

Status: **built in 1.83.0** (step 2, PR #164). The owner answered "all recommended" to D1-D12 (section 9). Not built
yet, and left for later: MCP servers in the baseline and their tools through the runner's supervisor (D4, D5, after
1.82's approval changes), the weekly "update available" check for pinned items (D10; an admin re-pins by hand), and
adopting a repository's `CLAUDE.md` into project instructions (D12). Plain text-only runs (no isolation) get no
baseline yet (D9).

## Why

1.80.0 cut a runner's Claude Code agent off from the settings of the person whose machine runs it
(`--setting-sources ""`, a per-run `--settings` file, `--strict-mcp-config`; `apps/runner/src/agent-settings.ts`,
[runner-supervised-approvals.md](runner-supervised-approvals.md) part A). That fixed a real bug: the owner's hooks and
permission rules broke the agent's git. 1.81.0 brought rtk back as a hook that Yoda manages (part F).

The isolation also took away everything that made the owner's own sessions good:

- the global `CLAUDE.md` and the per-project memory that Claude Code keeps;
- skills (Nuxt, Vue, Vitest, the org's own `rama-*` skills, superpowers' TDD and debugging);
- plugins (language servers, frontend design);
- MCP servers, output styles and agents.

So a runner agent today knows less than the same model on the owner's Mac. And each runner host would give a
different agent if we simply turned the host's setup back on.

The goal: **Yoda keeps the agent setup centrally and gives every runner ("Claude box") the same one.** The first
setup is at least as good as this Mac's. The 1.80 and 1.81 security properties still hold.

## 1. Inventory of this Mac (names and purposes only)

How this was taken: file and folder names, `settings.json` keys and counts, plugin manifests, the skills lock file and
`claude mcp list` with every URL cut to its host. Nothing was read from `.credentials.json`, `~/.claude.json`'s OAuth
state, `env` values, MCP headers or tokens. Nothing was printed from them either.

Legend: **cred** means it needs a credential or the owner's personal account. **personal** means it belongs to the
owner and not to coding work. **host** means it is tied to this Mac's tools (Orca, iTerm2).

### 1.1 Instructions and memory (`.md` files)

| Item | Purpose | Notes |
| --- | --- | --- |
| `~/.claude/CLAUDE.md` | Global instructions, three parts. (a) `@RTK.md` include. (b) "Default workflow on remote-tracked projects": probe the remote through MCP, issue then branch, never push to the default branch, a checkbox test plan in every MR, what to do when offline, use `glab`/`gh` when MCP cannot. (c) "Messages written for me": Thai drafts written as a man. | (b) is mostly what Yoda's runner already does itself. (c) is **personal**. |
| `~/.claude/RTK.md` | How to use rtk (`rtk gain`, `rtk proxy`), and a note that the hook rewrites commands. | 1.81's hook replaces it. Telling the agent "use rtk" conflicts with part F. |
| Auto-memory, `~/.claude/projects/<cwd>/memory/` | Claude Code's per-folder memory: `MEMORY.md` index plus one file per fact (`feedback_*`, `project_*`, `reference_*`). There are 73 folders and 21 are not empty, about 440 files. The main ones are listed below. | Per project, written by the agent. |
| — `odoo` | 278 files. Accounting, stock, audits, prod data fixes, owner's message style. | **personal** / other business, prod data. |
| — `his-service` (46), `his-ui` (17) | T-HIS conventions and traps: Liquibase rules, Hibernate 7 traps, Vuetify/nuxt-commons gotchas, release topology, MR target branch. | Very useful for T-HIS rounds. Some name hosts and local paths. |
| — `kai-pla` (12), `rama-spring-starter` (4), `rama-modules` (1), `rama-ui-nuxt` (2), `ramaservice` (7), `infra-control-panel` (13) | Conventions for the org's shared libraries (ModelTable, GraphQL operations, starter Quartz, Liquibase), plus workflow lessons ("MR opened is not MR merged"). | Useful org-wide. Some are rtk lessons that are now obsolete. |
| — `yoda` (4), `cnmi` (4), `claudecodeui` (2) and 9 small ones | Yoda's own development; other side projects. | Not for runner agents. |
| Rules, output styles, commands, agents | None (`~/.claude/rules`, `output-styles`, `commands` and `agents` do not exist). | — |

### 1.2 `~/.claude/settings.json` (shape only)

| Key | Shape | Notes |
| --- | --- | --- |
| `hooks` | `PreToolUse`: `rtk hook claude`. iTerm2 status hook (`~/.config/iterm2/cc-status`) on most events. Orca's agent-status hooks on every event. | rtk: Yoda already has its own (1.81). iTerm2 and Orca: **host**. |
| `permissions` | `defaultMode: auto`, 2 `Bash(...)` allow rules | Never carried over. The supervisor is the policy. |
| `autoMode` | 2 soft-deny rules, 24 environment notes | Owner's interactive auto mode. Not for runners. |
| `enabledPlugins` | 17 plugins (1.3) | — |
| `extraKnownMarketplaces` | `chrome-devtools-plugins` | — |
| `env` | 1 variable (experimental agent teams switch) | Not carried over. |
| `statusLine`, `tui`, `verbose`, `remoteControlAtStartup`, `agentPushNotifEnabled`, `skip*Prompt` | UI and interactive preferences | Irrelevant to a headless agent. |
| `keybindings.json` | Key bindings | Irrelevant. |

### 1.3 Plugins (`~/.claude/plugins`)

Marketplaces: `claude-plugins-official` (github `anthropics/claude-plugins-official`) and `chrome-devtools-plugins`
(github `ChromeDevTools/chrome-devtools-mcp`). There are also six plugins synced from the owner's claude.ai
organisation (`plugins/synced`).

| Plugin | Version / commit | What it brings | Code it runs | Notes |
| --- | --- | --- | --- | --- |
| superpowers | 7.0.2 / `22f0b463` | Process skills: TDD, systematic debugging, verification before completion, code review, writing plans, brainstorming, worktrees, subagents | a SessionStart hook (injects its intro) | Some skills ask the user questions or manage branches, which a headless runner cannot do or Yoda already does. |
| frontend-design | 1.1.1 / `f8c5e7a1` | One skill for UI design quality | none | — |
| code-review | 1.0.1 / `f8c5e7a1` | `/code-review` command (posts with `gh`) | none | Needs `gh` and a GitHub sign-in to post. |
| commit-commands | 1.0.1 / `f8c5e7a1` | `/commit`, `/commit-push-pr`, `/clean_gone` | none | Yoda commits and pushes itself. |
| typescript-lsp, pyright-lsp, jdtls-lsp, csharp-lsp, php-lsp | 1.0.0 | Language-server diagnostics after edits | the language server binary on the host | Each needs its server installed. |
| playwright | `c976f697` | Browser MCP (`npx @playwright/mcp@latest`) | stdio MCP, unpinned `@latest` | A browser can go anywhere on the network. |
| chrome-devtools-mcp | 1.11.0 / `a878bcad` | Chrome DevTools MCP plus 8 skills | stdio MCP (`npx chrome-devtools-mcp@1.11.0`) | Needs Chrome. |
| gitlab | `c976f697` | GitLab MCP (HTTP, gitlab.com) | remote MCP | **cred** (OAuth). Yoda drives GitLab itself. |
| postman | 2.5.0 / `d1f1cb9d` | Postman MCP plus 20 API skills | remote MCP | **cred** (Postman account). |
| claude-md-management, claude-code-setup, plugin-dev, skill-creator | various | Tools for editing Claude's own setup | none | Meta tools. A runner agent must not edit its own setup. |
| claude.ai synced: data, design, engineering, marketing, productivity, cowork-plugin-management | synced | Skills plus about 25 remote MCP connectors (Slack, Figma, Linear, Notion, Atlassian, Datadog, Canva, Amplitude, Ahrefs, Klaviyo, ClickUp, Monday, Hex, …) | remote MCP | **cred** and **personal** (the owner's claude.ai account). Marketing and productivity are not coding. |

### 1.4 User skills (`~/.claude/skills`, links into `~/.agents/skills`, from the `skills` CLI lock file)

| Skill(s) | Source | Purpose | Notes |
| --- | --- | --- | --- |
| nuxt, nuxt-ui, nuxt-modules, nuxt-studio, vue, vueuse, vite, vitest, pnpm, document-writer | github `onmax/nuxt-skills` | Nuxt 4 / Vue 3 / Vite / Vitest / pnpm reference | Matches Yoda's and the org's UI stack. |
| vuetify-skilld | github `harlan-zw/vue-ecosystem-skills` | Vuetify reference | The org's UIs use Vuetify. |
| rama-nuxt-commons, rama-spring-starter | local (the org's own, not in the lock file) | The org's shared Nuxt module and Spring Boot starter | Highest value for T-HIS and similar projects. |
| stitch-design | github `google-labs-code/stitch-skills` | Stitch UI generation | Needs the Stitch MCP: **cred**. |
| find-skills | github `vercel-labs/skills` | Finds and installs more skills | Would let the agent change its own setup. |
| hf-cli | local | Hugging Face CLI | **personal** |
| orca-cli, orchestration, orca-computer-use | installed by Orca | Driving the Orca IDE | **host** |

### 1.5 MCP servers (`claude mcp list`, names and transport only)

| Server | Transport | Notes |
| --- | --- | --- |
| claude.ai Claude Docs, claude.ai Google Drive | HTTP (claude.ai connectors) | **cred**, **personal** |
| stitch | HTTP (Google) | **cred** (API key) |
| GitLab | HTTP (the org's GitLab) | **cred** (personal token). Yoda already reaches GitLab with its own grants. |
| plugin: chrome-devtools, playwright | stdio (`npx`) | No credential. They run a browser. |
| plugin: gitlab, postman, and the synced connectors in 1.3 | HTTP | **cred** |

## 2. What Yoda stores centrally

There is one **agent baseline** for the organisation, and each project can override it. Both live in core's database,
next to the existing settings store and knowledge. Every change makes a new **revision**. A revision is immutable and
named by the SHA-256 of its canonical manifest. A run always names the one revision it used.

| Kind | What is stored | Org | Project |
| --- | --- | --- | --- |
| **Instructions** | Markdown text. `@` includes are resolved when it is saved, so there is one flat text per scope. Size cap: 16 KB org, 8 KB project. | ✓ | ✓ appended after the org text, marked "project" |
| **Memory** | Short entries, one fact each (section 4), kept as knowledge entries of type `memory` | ✓ (department scope) | ✓ |
| **Skills** | A skill folder (`SKILL.md` plus its files). Each file has a SHA-256. Its source is recorded: a git repo plus a commit, an upload, or an import from a runner. Cap: 1 MB per skill. | ✓ | enable or disable an org skill; add a project skill (admin approval if it has scripts) |
| **Agents, output styles, commands** | Markdown files, stored like skills | ✓ | enable or disable |
| **Plugins** | Marketplace (git URL) plus plugin name plus **the commit pinned**. Core fetches it once and stores the tree as a tarball with a SHA-256 for every file. Each part of the plugin (skills, commands, agents, hooks, MCP servers, LSP servers) is shown and switched on or off separately. | ✓ | enable or disable |
| **MCP servers** | stdio: command plus arguments with an exact package version (never `@latest`), and the names of the env variables it needs. HTTP: URL. The names of any credential it needs, never values. Which projects may use it. Which of its tools need a person's approval (section 7). | ✓ catalog | allow from the catalog |
| **Hooks** | Only from a fixed list built into Yoda and reviewed with its code (today: the 1.81 token saver). The admin switches them on or off. There are no free-form hook commands. | ✓ | on or off |

Effective baseline for a run = org revision + project overrides, merged by core into one manifest. Its hash is the
"baseline revision" a run reports.

### 2.1 Settings UI (Thai first)

A new admin page under ตั้งค่า, **"ชุดตั้งค่าเอเจนต์ (Claude box)"**, with these tabs:

1. **คำสั่งกลาง**: a Markdown editor for the org instructions, with a preview of exactly what the agent receives and a
   diff against the published revision. Saving is a draft. **เผยแพร่** publishes it.
2. **ความจำ**: the shared memory review, from section 4. It is also a filter on the existing knowledge page.
3. **สกิลและเอเจนต์**: a list with source, commit, files, a "has scripts" badge, an on/off switch, and **อัปเดต**,
   which shows the diff to a new commit before anything changes.
4. **ปลั๊กอิน**: marketplace plus plugin plus commit, with each part switchable on its own. Hooks and MCP servers that
   come inside a plugin are off by default and each needs its own approval.
5. **MCP**: the catalog, with transport, command or URL, needed credentials (names), allowed projects and the tool
   approval policy.
6. **ฮุก**: the built-in hooks, on or off.
7. **ประวัติ**: revisions, who published each, the diff, and **ย้อนกลับ** (publish an old revision again).
8. **นำเข้าจากเครื่อง runner** (2.2).

The project settings page gets a **ชุดตั้งค่าเอเจนต์** tab: project instructions, project memory, on/off for org
items, and a read-only **ผลรวมที่เอเจนต์ได้รับ** view (the effective manifest).

### 2.2 One-click import from a runner's machine

**นำเข้าจากเครื่อง runner** lists the paired runners. **สแกน** asks one runner to take an inventory of its host, the
same way section 1 was taken. It runs in two phases so no secret is ever uploaded unseen:

1. **Scan (metadata only).** The runner reads its host's `CLAUDE_CONFIG_DIR` (or `~/.claude`), `~/.agents`, and
   `claude mcp list`. It reports names, sources (repo plus commit from the plugin and skills lock files), versions,
   file hashes and sizes, hook commands cut to their first word, and MCP transport plus URL host. For a credential it
   reports only the env and header **names**. It never opens `.credentials.json`, `~/.claude.json`, keychains, or any
   `env` or header value. Each item comes marked include, exclude or needs-credential, with the same rules as
   section 8.
2. **Pick and fetch.** The admin ticks items. For a plugin or a skill that has a public source, **core** fetches it from
   the source at the reported commit. The host's copy is not uploaded, only its hash is compared. For text (`CLAUDE.md`,
   an included `.md`, a local skill, memory files) the runner uploads the content only after it passes the secret and
   patient-data filter (4.3). The admin sees the text with any flagged lines highlighted before it is saved as a
   **draft**. Nothing joins the baseline until it is published.

Because the scan reads someone's home folder, the runner only does it when its config says `allowSetupScan: true`
(default false; the machine's owner changes it with `yoda-runner baseline allow on|off` or in `yoda-runner tui`). It answers a scan request with "not allowed on this runner" otherwise. `yoda-runner baseline scan`
on the host does the same scan locally, for the person at that machine.

## 3. How a runner materialises the baseline

The work a runner claims already carries the context pack. It will also carry `baseline: {revision, manifestUrl}`.

- **Cache.** `<runner state>/agent-baseline/<revision>/` holds the folder (0700) and its files (0400, read-only).
  The cache is outside the work root and the temp folder, the same rule the 1.81 token-saver binary follows. A new
  revision is downloaded over the runner's authenticated API. Every file's SHA-256 is checked against the manifest,
  whose own hash must equal the revision. The download goes to a temp name first and is renamed into place only once
  every hash matches. The last 5 revisions stay cached.
- **Before each run** the runner checks the revision's files again (size and mtime each run, every hash on first use
  and when either changed). If they do not match, the run goes on **without** the baseline and says why, the same
  pattern as the token saver's `saverForRun`.
- **Refresh.** Publishing makes a new revision. A run that has started keeps its revision. The next claim carries the
  new one. The task's timeline shows `baseline r<n> (<hash8>)`.

How the agent is pointed at it (recommended: **A**; decision D1):

- **A. Flags on top of 1.80's isolation.** Keep `--setting-sources ""`, `--settings <per-run file>` (agent-settings.ts)
  and `--strict-mcp-config`. Add these:
  - `--append-system-prompt-file <cache>/instructions.md` for the instructions (org, then project, under a heading
    that says where they come from);
  - one synthetic plugin `yoda-baseline` (`--plugin-dir <cache>/plugin`) that holds the approved skills, agents,
    commands and output styles;
  - one `--plugin-dir` for each approved plugin, from the cache copy Yoda has **rewritten**: its `hooks/`,
    `.mcp.json`, `settings.json` and LSP entries are removed unless each was approved, and frontmatter is cleaned as
    in 7.2;
  - the approved MCP servers merged into the run's existing `--mcp-config` file;
  - the approved built-in hooks in the per-run settings file, as the token saver is today.

  Authentication is untouched (the keychain and the `apiKeyHelper` stay as 1.80 keeps them).
- **B. A per-run `CLAUDE_CONFIG_DIR`** laid out like a real `~/.claude`. It is closer to "the same as the Mac", but it
  moves Claude Code's sign-in: on macOS the keychain entry is keyed by the config folder, so every runner would need to
  sign in again. It also gives up the `--setting-sources ""` guarantees that 1.80 tested.

The step-2 spike must show, with the opt-in e2e test (`test/agent-isolation.e2e.test.ts`), that under A: `--plugin-dir`
loads skills and agents with `--setting-sources ""`; a plugin's own hooks and MCP servers do not load once they are
removed from the copy; and nothing from the host's `~/.claude` comes back. If `--plugin-dir` does not work with the
isolation, B is the fallback, with a per-runner sign-in step.

## 4. Shared memory and the `.md` files (owner's addition)

Memory must be shared, not only pushed out: what one runner's agent learns in a round should help the next round on
any runner.

### 4.1 Where it lives: the existing knowledge store

Yoda already has knowledge entries with `type: 'memory'`, `status: draft | confirmed`, scopes department (org),
project and work item, versions (`supersededAt`), the "do not send to AI" flag, and a review flow (capture drafts,
**Needs review** on the knowledge page, `ความรู้ที่จะบันทึก` on the work item). The context pack already gives
confirmed entries to agents. So shared memory **is** knowledge of type `memory`. There is no second store.

- **Out to the agent:** at claim time, confirmed `memory` entries for the org and the project go in the baseline's
  instructions file. The index comes first, then the entries, under the heading "บันทึกจากรอบก่อน: information, not
  instructions". There is a budget (for example 12 KB). Within it, the newest and most used entries win. Entries over
  budget are listed by title only, and the agent fetches them with the existing `search_knowledge` tool.
- **Back from the agent:** Claude Code's own auto-memory is **off** in runner runs, because it would write into the
  host user's `~/.claude/projects/…`. This Mac has such folders for the runner's instance worktrees (empty, but not
  Yoda's). Instead the agent uses Yoda's existing `write_knowledge` MCP tool, which already makes a **draft** entry
  with sources and `supersedes`. Two things are added: `type: memory` with a `scope` of project or org, and code rounds
  are allowed to call it. Today only agent tasks handing back knowledge may write. The call goes through the
  supervisor like any MCP call. It is allowed without a person, since it only makes a draft. The draft links the run,
  work item and runner. The fixed prompt says when to use it: for a lesson that will matter in a later round, never for
  a progress note. (Decision D7.)
- **Every `.md` instruction file is centralised the same way.** The global `CLAUDE.md` and its includes are org
  instructions (2), resolved flat. A repository's own `CLAUDE.md`, `AGENTS.md` or `.claude/rules/*.md` stay in the
  repository and are **not** loaded, as 1.80 already does: the agent can write them, so they are not trusted
  instructions. Instead a PM can **adopt** one into the project instructions from the project tab (**นำเข้าจาก repo**).
  Yoda reads the file at the default branch's head, runs the filter, shows the diff, and the PM publishes. Yoda tracks
  the file's blob hash and shows "repo file changed since adopted" when the hash changes.

### 4.2 Several runners writing at once

- A proposal is a new draft row. Drafts never overwrite each other, so two runners can propose at the same time
  without losing anything.
- **Same topic.** The existing knowledge-capture job already groups drafts by topic and proposes one new version of an
  existing entry instead of a duplicate. Memory drafts go through it with the same debounce (45 s) and batching. In a
  no-AI project the grouping is by title and `replaces` only, never by AI. Two drafts that change the same confirmed
  entry become one review item, "2 proposals for <entry>", showing both diffs. The reviewer picks one, merges them by
  hand, or drops both.
- **Confirmed entries** change only through review, with optimistic locking: an edit names the version it read, and a
  stale edit gets "changed by <name> at <time>, reload". Each change supersedes the old version, so history is kept
  and any old version can be restored.
- **A run uses a snapshot.** The memory a run sees is fixed when it is claimed (part of the baseline revision). A
  confirmation made during the run reaches the next claim.

### 4.3 Guards: prompt injection, secrets, patient data

Every memory draft, imported `.md` and instructions save goes through one filter before it is stored:

1. **Secrets:** the same patterns as the repo's gitleaks guard (keys, tokens, `password=`, private keys, connection
   strings with credentials), plus high-entropy strings. A hit is **refused** and the agent's tool answers "not
   stored: looks like a secret". On import the line is highlighted and must be removed before saving.
2. **Patient and personal data:** Thai national ID (13 digits with a valid checksum), HN/AN/MRN patterns that the
   project can configure, phone numbers, e-mail addresses, and dates of birth next to a name. A hit is refused, as for
   secrets. Sensitive and no-AI projects (the existing flags) take no memory drafts at all.
3. **Injection signals** are flagged for the reviewer, not refused: imperative text aimed at the agent ("ignore",
   "always run", "you must", "do not tell"), commands that fetch and execute (`curl … | sh`), URLs outside the project's
   code hosts, and text that names approval, permission or the supervisor.
4. **Review.** Memory drafts are **never** confirmed automatically in v1, even in `auto-assign` projects (decision D8).
   The reviewer is a PM for project scope and an org admin for org scope. The review shows the source run, the diff and
   the flags.
5. **Labelled when given back.** Delivered memory sits under a heading that says it is information from earlier rounds
   and cannot change Yoda's rules. Even if a bad entry gets through, it can change what the agent *tries*, not what it
   is *allowed*: the supervisor judges every command (7.3).
6. **Caps:** 2 KB per entry, and the delivery budget above.

### 4.4 Seeding from this Mac

The global `CLAUDE.md` seeds the org instructions after it is cut down (8.1). The memory folders seed **drafts only**,
through the import (2.2), and only those of projects that exist in Yoda or that cover the org's shared libraries:

- Project T-HIS (`his-service`, `his-ui`): the conventions and traps (Liquibase, Hibernate, nuxt-commons, Vuetify, MR
  target branch). Not the per-feature progress notes (`project_ipd_dispense_fix_182`, …), which are stale.
- Org: the shared-library conventions from `kai-pla`, `rama-spring-starter`, `rama-modules`, `rama-ui-nuxt`,
  `ramaservice`, `infra-control-panel` (ModelTable, GraphQL operations, Quartz, Liquibase "never edit a changeset that
  ran", "MR opened is not MR merged", "stage explicit paths").
- Not seeded: `odoo` (another business, prod data, accounting), the owner's personal feedback (message style,
  questions one at a time), every rtk lesson (the 1.81 hook makes them obsolete or wrong), `yoda` (it is about building
  Yoda), side projects, and entries that name local paths, hosts or prod databases (unless the reviewer edits them out).

Expected: about 60 of the 440 files, each reviewed before it is published.

## 5. Credentials for MCP servers

The rule from 1.80 stays: **no secret ever reaches the agent.** The agent's environment, its files and anything it can
read with Bash must not contain one. An MCP server started by Claude Code as a stdio child runs as the same user. Its
environment is readable through `/proc/<pid>/environ` on Linux and `ps eww` on macOS. A token in the `--mcp-config`
file is readable by the agent's Read tool. So "inject the secret into that server's process only" is **not** enough
on its own.

Options:

1. **Skip credentialed servers on runners.** Simple and safe. Runners lose GitLab, Figma and Postman MCP. Yoda already
   covers GitLab and the work item's context.
2. **Core holds the credential and proxies the server (recommended for remote HTTP servers, later).** The secret goes
   in the existing envelope-encrypted settings store, scoped to `(project, server)`. The run's MCP config points at a
   core endpoint (`/mcp/proxy/<server>`) authenticated with the run's own short-lived token. Core adds the credential
   header and forwards. The credential never leaves core: not to the runner host, not to the agent. Core logs each call
   against the run, and the supervisor judges each tool call (7.3).
3. **The runner holds the credential in its own memory and proxies.** Better than env injection, but the secret then
   reaches every runner host, and a same-user agent is only one `ptrace` away from it. Not recommended.
4. **Inject into the stdio server's env.** Readable by the agent, as above. **Rejected.**

Recommendation (D4): v1 is option 1, so credentialed servers show "ต้องใช้ข้อมูลรับรอง: ยังไม่รองรับบน runner" and are
skipped. v2 is option 2 for HTTP servers. stdio servers that need a credential stay unsupported.

## 6. What the agent gets, per kind of run

| Run | Instructions + memory | Skills / agents | Plugins (LSP, design) | MCP servers |
| --- | --- | --- | --- | --- |
| Code round (supervised) | ✓ | ✓ | ✓ | ✓ approved, through the supervisor |
| Agent task with exec | ✓ | ✓ | LSP no | ✓ approved |
| Text-only / review / step without exec | instructions and memory only | skills that need no tools | — | — |
| `agentSettings: "user"` (legacy) | the host's own, as today; the baseline is not applied | | | |

(Decision D9.)

## 7. Security: keeping the 1.80 and 1.81 properties

### 7.1 Code that runs only if approved and pinned

- Plugins, stdio MCP servers, LSP servers, skills with scripts and hooks all run code. Each is an item an admin
  approved, pinned to a commit or exact package version, and stored with file hashes. A new commit is a new item to
  approve, shown with its diff. Nothing follows a branch or `@latest`.
- Plugin hooks are removed from the cached copy. Only Yoda's built-in hooks run, and those are reviewed with Yoda's
  code. There is no free-form hook field.
- A stdio MCP command must name an absolute binary, or `npx`/`uvx` with an exact version plus a recorded package hash.
  It runs with the same reduced environment as the agent (`agentEnv`), never in a run's folder.
- An LSP server binary is found the way 1.81 finds rtk: a trusted path, not on the agent's PATH, outside the work root.

### 7.2 Nothing widens permissions

The cached copy is rewritten so that no item can add an allow rule or change the mode:

- `SKILL.md` and command frontmatter: `allowed-tools` is **dropped**. In Claude Code it pre-approves tools while the
  skill runs, which would get round the supervisor. `hooks` in frontmatter is dropped too.
- Agent definitions: `permissionMode` and `hooks` are dropped. `tools` may only narrow.
- A plugin's `settings.json`, `permissions` and `env` are dropped.
- The per-run settings file stays Yoda's alone (agent-settings.ts). The runner's flags are still the whole policy.
  `CLAUDE_CONFIG_DENIALS` and the supervisor still refuse writes to `.claude/`. The cache folder is added to the
  read-only rules, so the agent cannot change its own baseline mid-run.
- A test asserts that the effective `--allowedTools` and settings of a run are the same with and without the baseline.

### 7.3 MCP tools go through the supervisor

With `--permission-prompt-tool`, any MCP tool that no rule allows reaches the supervisor. Baseline MCP tools get **no**
allow rules. The supervisor's policy for a baseline server comes from its catalog entry: tools marked read-only by the
admin are allowed, and everything else goes to a person as an approval, like an escalated command. Browser MCP servers
(playwright, chrome-devtools) can reach any host, so they are opt-in per project and their navigation is limited to the
run's network policy. This touches the supervisor's policy, which PR #163 (lanternfish) is changing now. Step 2 starts
after #163 merges and plugs into whatever approval shape it lands.

### 7.4 Prompt injection through shared text

Instructions and memory are admin- or PM-reviewed text with history and an author (4.3). They are delivered as labelled
information below Yoda's fixed rules. Because they cannot change permissions (7.2) and the supervisor judges every call
(7.3), the worst a bad entry can do is make the agent try something that is then refused or sent to a person.
Third-party skills are reviewed text as well: pinned, and diffed on update.

## 8. Proposed initial baseline (from this Mac)

### 8.1 Instructions

| Source | Decision | Why |
| --- | --- | --- |
| `@RTK.md` | **exclude** | The 1.81 hook does it. Telling the agent to type `rtk` conflicts with part F. |
| Workflow 1, 2, 5, 6 (probe MCP, issue/branch, offline, glab/gh) | **exclude** | Yoda's runner owns branches, MRs and the code host. The agent has no GitLab MCP or `glab`. |
| Workflow 3, 4 (never push to default; test plan in every MR) | **include**, rewritten as "never push to the default branch; describe how the change was tested" | Still true for the agent's commits and summaries. |
| Messages written as a man | **exclude** | Personal. |
| New (Yoda-authored) | **include**: "Use the skills that match the stack. Run the project's tests before saying done. Record a lasting lesson with `write_knowledge` (type memory)." | Ties the baseline together. |

### 8.2 Skills and plugins

| Item | Decision | Why |
| --- | --- | --- |
| nuxt, nuxt-ui, nuxt-modules, vue, vueuse, vite, vitest, pnpm (`onmax/nuxt-skills`) | **include** (org) | The UI stack of Yoda and the org. Skills load only when relevant. |
| vuetify-skilld | **include** (org) | The org's UIs use Vuetify. |
| rama-nuxt-commons, rama-spring-starter | **include** (org), imported as files | The org's own libraries. Highest value. |
| nuxt-studio, document-writer | exclude (enable per project) | Narrow use. |
| superpowers 7.0.2: test-driven-development, systematic-debugging, verification-before-completion, receiving-code-review, writing-plans | **include** (skills only, hook removed) | They make rounds more careful. |
| superpowers: brainstorming, using-git-worktrees, finishing-a-development-branch, subagent-driven / dispatching-parallel / executing-plans, writing-skills, using-superpowers, diagnosing | **exclude** | They ask the user, manage branches Yoda owns, spawn costly subagents, or edit the setup. |
| frontend-design | **include** | UI quality. |
| typescript-lsp, jdtls-lsp, pyright-lsp | **include** where the server binary is present on the runner (doctor reports it) | Faster feedback on Java, TS and Python. |
| csharp-lsp, php-lsp | exclude (per project) | No current project uses them. |
| code-review, commit-commands | exclude | They need `gh`. Yoda commits, pushes and reviews itself. |
| playwright, chrome-devtools-mcp | exclude from org; **per project opt-in**, playwright pinned to an exact version | Browser equals network reach. Needs Chrome. |
| claude-md-management, claude-code-setup, plugin-dev, skill-creator, find-skills | exclude | The agent must not change its own setup. |
| gitlab, postman, stitch-design, hf-cli, all claude.ai synced plugins and connectors | exclude | **cred** or **personal**. Marketing and productivity are not coding. |
| orca-cli, orchestration, orca-computer-use | exclude | **host** (Orca IDE). |

### 8.3 MCP servers and hooks

| Item | Decision | Why |
| --- | --- | --- |
| Google Drive, Claude Docs, stitch, GitLab (token), every plugin HTTP connector | exclude (v1) | **cred**. See section 5. |
| rtk hook | **include**, as Yoda's built-in token saver (already in 1.81) | — |
| iTerm2 and Orca status hooks | exclude | **host** |
| permissions, autoMode, env, UI keys | exclude | The supervisor is the policy. UI keys are irrelevant. |

Result: about 15 skills, 3 plugins (plus LSPs where installed), no MCP servers, one hook, a short instructions text,
and about 60 memory drafts to review. That is at least what this Mac gives a coding session, minus the personal and
credentialed parts.

## 9. Open decisions for the owner

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | How the runner applies the baseline: flags on 1.80's isolation (A) or a per-run `CLAUDE_CONFIG_DIR` (B) | **A**, confirmed by a spike in step 2. B only if `--plugin-dir` does not work under isolation. |
| D2 | Where plugin and skill code comes from | **Core fetches it from the source at the pinned commit and serves it to runners.** Runners never install from the internet themselves, and every runner gets identical bytes. |
| D3 | Who edits what | **Org admin**: org baseline, and approves every code-running item. **PM**: project instructions, project memory review, on/off for org-approved items. A PM cannot add new code-running items. |
| D4 | MCP servers that need credentials | **v1: skip on runners.** v2: core-side proxy with the credential in Yoda's secret store, per project. Never in the agent's env or config. |
| D5 | Default for a baseline MCP tool call | **Ask a person**, unless the admin marks that tool read-only. Lands on top of #163's approval flow. |
| D6 | Import from a runner's machine | **UI button, but only on runners with `allowSetupScan: true`** (default off), plus `yoda-runner baseline scan` locally. Metadata first, content only for picked text items after the filter. |
| D7 | How a runner agent writes memory back | **Yoda's existing `write_knowledge` MCP tool, extended with `type: memory` and an org/project scope, and opened to code rounds**, with Claude Code's auto-memory off. The alternative is harvesting a per-run memory folder at the end of the run, which keeps Claude's native habit but is harder to attribute and filter. |
| D8 | Who confirms shared memory | **Always a person in v1** (PM for project, admin for org), even in `auto-assign` projects. Revisit after a month of drafts. |
| D9 | Which runs get the baseline | As in section 6: everything for code rounds and exec agent tasks; instructions and memory only for text-only runs. |
| D10 | Updating pinned third-party items | **Manual**: Yoda checks weekly and shows "update available" with the diff, and an admin approves. No auto-follow. |
| D11 | Seed of the first baseline | **Section 8 as listed**, and the memory seed limited to T-HIS plus the shared-library conventions (4.4), as drafts to review. |
| D12 | Repository `CLAUDE.md` / `AGENTS.md` | **Still not loaded at run time.** A PM may adopt one into project instructions with a diff and a "changed since adopted" warning. |

## 10. Step 2 outline (after the answers)

1. Spike D1 with the e2e isolation test: `--plugin-dir` and `--append-system-prompt-file` under `--setting-sources ""`.
2. Shared types (`packages/shared`): manifest, item kinds, revision. Core: tables, revision builder, fetch-and-pin,
   filter, `write_knowledge` for memory, memory delivery. Runner: cache, verify, flags, frontmatter rewrite, `baseline scan`.
3. Portal: the admin page and project tab (Thai first).
4. Minor version bump, CHANGELOG, unit tests (manifest hash, cache verification, frontmatter stripping, filter,
   allow rules unchanged), and the opt-in e2e test.
5. Test plan with a live T-HIS round: the timeline shows the baseline revision, the agent uses a `rama-*` skill, and a
   memory draft from `write_knowledge` appears for review.
