# Agent tasks: runners for any work, in any step (proposal)

Status: **approved 2026-12-02**: every §11 recommendation stands except **D6**, which the owner changed: web search
and page fetch are on by default for staff-facing AI, the built-in AI included (§6.4). Implementation plan:
`docs/superpowers/plans/2026-12-02-agent-tasks-phase-1.md` (phase 1 and phase 1b).

Owner request: today the built-in AI (core's AI gateway, provider API) drafts intake, the BA/SA/QC texts, the
secretary's answers and briefs, and runners (Claude Code or Codex on a machine, through the `yoda-core` MCP server)
only do `code-change` work. Make runners usable from any step and by any person for heavier work. The work is
**open-ended**: any step or person can give a runner agent a free-form task with a goal, inputs and expected
outputs, and the agent uses whatever tools its runner has. Exploring code, investigating bugs, refreshing knowledge
and building artifacts (meeting notes, agendas, decks, reports, diagrams) are examples, offered as optional
**presets**, next to others such as writing tests, data analysis, document review, translation and research.
Admins and PMs can add their own presets.

Inputs read: the system design (`docs/superpowers/specs/2026-11-24-ai-work-portal-design.md` §8–§11),
`packages/shared/src/{work,runners,knowledge,projects,admin}.ts`, `apps/core/src/mcp/server.ts`,
`apps/core/src/runners/{claims,work,safeguards}.ts`, `apps/core/src/ai/{gateway,drafter,project-context}.ts`,
`apps/core/src/knowledge/context-pack.ts`, `apps/core/src/secretary/tools.ts`, `apps/core/src/work/guards.ts`,
`apps/core/src/discussions/agendas.ts`, `apps/core/src/workflow/templates/*.json`, `apps/runner/src/{config,prompt}.ts`,
`apps/runner/src/executors/*`, `packages/shared/src/ui/vuetify-theme.ts`.

## 1. Where we are

| Piece | Today |
|---|---|
| Template AI tasks | `type: "ai"` with a fixed `capability`: `draft-text` (core drafts it through the gateway) or `code-change` (a runner claims it). `analyze-repo` and `run-tests` exist in the enum; no template uses them. |
| Runner protocol | `list_available_tasks` → `claim_task` (lease, `heartbeat` every minute) → `get_context_pack`, `project_context`, `search_knowledge`, `write_knowledge` (always a draft), `post_progress` → `open_merge_request` → `submit_result` / `ask_human` / `release_task`. Three failed or expired runs hand the task back to people. |
| Runner record | kind (server / dev-machine), mode (on-demand / unattended), account type, capabilities, max concurrent, working hours, pause. Core does not know which repos a machine can reach or which tools it has. |
| Runner tool policy | One profile for all work, aimed at writing code: Claude Code `--allowedTools` (yoda MCP + a few `git` commands), `--permission-mode acceptEdits`; Codex `--sandbox workspace-write`. |
| Context | The context pack (task, work item, confirmed decisions, knowledge hits, latest progress, code links) and `project_context` (repos, runners, members, approvers, knowledge conventions). Both drop "do not send to AI" content. |
| Budgets | Monthly USD budget per project (warn 80%, stop 100%), and a department budget for project-less calls. Runner-reported cost counts toward the project budget. No budget for runner *time*. |
| Autonomy | Per project `propose` (default; the PM confirms) or `auto-assign` (guard rails hand decisions back to the PM). Approvals, merges, releases and decisions are always human. |
| Secretary | Gateway tools: `search_knowledge`, `project_context`, `my_todo`, `project_status`, `work_item`, `propose_work_item`, `propose_priority`, `raise_discussion`, `save_note`, `my_requests`, `request_status`. It cannot hand anything to a runner. |
| Knowledge | Fact / decision / document / progress / memory; draft or confirmed; versioned by lineage; one `sourceKind` + `sourceRef`. No "last checked" date, no source list, no staleness. |
| Meetings | Agendas: title, meeting time, ordered discussions with AI briefs. No notes object, no generated files. |
| Files | Attachments in RustFS on a project, conversation, work item or task, with a `noAi` flag and extracted text. |

The gap: anything that needs the current code, a long read, a tool or a file as output either goes to the gateway
(no repo access, short context, no tools) or nowhere.

## 2. The agent task: one general model

### 2.1 What it is

An **agent task** is a free-form request for an AI agent: a goal, the inputs it may use, what it should hand back,
and what it is allowed to do. It is not a fixed list of kinds. A runner agent works it with whatever tools the
runner offers, inside the permissions the task grants. A **preset** (§3) only pre-fills these fields.

Stored in a new table `agent_tasks` (D1), not as a workflow `tasks` row, because most agent tasks start outside a
step (chat, meeting, schedule, a button) and have no role. It reuses the runner machinery: `agent_runs` gets a
nullable `agent_task_id` beside `task_id`, and claim, lease, heartbeat, strikes, pause, working hours and capacity
work unchanged. Dev tasks (`code-change`) stay as they are; later they can become a built-in preset (D2).

### 2.2 The fields

```ts
AgentTask = {
  // what
  goal: string                         // the person's words, Thai or English; quoted to the agent, never as system text
  instructions?: string                // extra guidance (from a preset, or the person)
  presetKey?: string; presetVersion?: number

  // with what
  projectId: uuid                      // required: budget, visibility and no-AI rules hang off the project
  anchor: { workItemId?, taskId?, discussionId?, agendaId?, knowledgeId?, conversationId? }  // where the result shows
  inputs: {
    workItems?: uuid[]; knowledge?: uuid[]; attachments?: uuid[]; agendas?: uuid[]
    repos?: { repo: string; ref?: string }[]      // host/path, default branch when no ref
    urls?: string[]                               // only if web access is granted
    fields?: Record<string, string>               // a preset's form answers
  }

  // hand back what
  outputs: OutputSpec[]                // at least one; `report` is always implied
  //   { kind: 'report' }                                   markdown answer + summary (always)
  //   { kind: 'knowledge', types?: KnowledgeType[], max?: number }   draft entries / new draft versions
  //   { kind: 'artifact', format: 'md'|'html'|'pptx'|'docx'|'xlsx'|'pdf'|'svg'|'csv'|..., template?: string }
  //   { kind: 'patch' }                                    a diff in the report, not pushed
  //   { kind: 'merge_request', repo: string }              needs repo write (§6.1)
  //   { kind: 'data', schema?: JSONSchema }                structured result a step or preset can read
  //   { kind: 'proposals' }                                follow-up work items / discussions, as proposals

  // allowed to do what
  permissions: {
    repos: { repo: string; access: 'read' | 'write' }[]   // write = push a yoda/agent-* branch + open an MR
    exec: 'none' | 'sandboxed'          // run commands (tests, scripts, converters) in the worktree / scratch dir
    web: boolean                        // web search + page fetch, within the web policy (§6.4); on by default
    needs: string[]                     // runner tool tags the task needs: office, browser, python, db-readonly, ...
  }

  // limits
  timeoutMinutes: number               // soft; hard ceiling 2 h (D11)
  maxCostUsd: number                   // per task
  state: 'queued'|'running'|'submitted'|'accepted'|'discarded'|'cancelled'|'failed'|'expired'
}
```

Core turns it into the context pack it already builds: the goal and inputs, a block that states the outputs and
permissions in plain words, and the project context. The agent learns its limits from `get_agent_task` (§5) and
from the runner profile that enforces them (§6.1).

### 2.3 What comes back

`submit_result` takes an `AgentResult` that matches the requested outputs:

```ts
AgentResult = {
  summary: string                      // 3–6 lines, the requester's language; shown on the card
  report: string                       // markdown, the full answer
  evidence?: { kind: 'repo'|'url'|'knowledge'|'attachment'; ref: string; note: string }[]   // repo refs carry path:line@commit
  confidence: 'high' | 'medium' | 'low'
  knowledge: uuid[]; artifacts: uuid[]; mergeRequests: { repo: string; iid: number }[]
  patch?: string; data?: unknown; proposals?: { kind: 'work_item'|'discussion'; title: string; why: string }[]
  partial?: { reason: 'timeout'|'cost_cap'|'blocked'; missing: string }   // what was not done
}
```

Core checks the result against the spec: a missing required output marks the result partial, an output that was
not asked for is dropped. Every output lands as a **draft** (§6.5).

## 3. Presets (task templates)

A preset is data, like workflow templates: it pre-fills an agent task and adds a small form. Using one is optional;
"งานอื่น ๆ (เขียนเอง)" (free-form) is always offered to people allowed to start tasks.

```ts
AgentPreset = {
  key: string; version: number; scope: 'built-in' | 'department' | 'project'; projectId?: uuid
  name: { th, en }; description: { th, en }; icon?: string
  goalTemplate: string                 // e.g. "ตรวจหาสาเหตุของปัญหา: {{problem}}"
  instructions: string                 // how to work and what a good result looks like
  fields: IntakeField[]                // the same field shape as workflow intake
  outputs: OutputSpec[]                // defaults
  permissions: Permissions             // defaults; also the preset's ceiling
  timeoutMinutes: number; maxCostUsd: number
  startableBy: ('staff' | 'PM' | 'DEV' | 'secretary' | 'schedule' | 'workflow')[]
}
```

**Built-in presets** (shipped, editable copies allowed):

| Preset | Thai label | Default outputs | Default permissions | Timeout / cap |
|---|---|---|---|---|
| Explore code | สำรวจโค้ด | report + evidence | repos read | 20 min / $1 |
| Investigate a bug | ตรวจหาสาเหตุปัญหา | report, patch, proposals | repos read, exec sandboxed | 45 min / $3 |
| Refresh knowledge | ทบทวนความรู้ | knowledge (new draft versions) | repos read, web allowlist if the project allows | 30 min / $2 |
| Meeting agenda / notes | วาระ / บันทึกการประชุม | artifact md (or docx) | no repos | 20 min / $1 |
| Slide deck | สไลด์นำเสนอ | artifact html (or pptx) | repos read optional, needs `office` for pptx | 30 min / $2 |
| Report / diagram | รายงาน / แผนภาพ | artifact md/pdf, svg | repos read | 30 min / $2 |
| Write tests | เขียนชุดทดสอบ | merge_request | repo write, exec sandboxed | 45 min / $3 |
| Data analysis | วิเคราะห์ข้อมูล | report, artifact csv/xlsx, data | exec sandboxed, needs `python` | 30 min / $2 |
| Document review | ตรวจทานเอกสาร | report (comments by section) | no repos | 20 min / $1 |
| Translate | แปลเอกสาร | artifact (same format) | no repos | 20 min / $1 |
| Research | ค้นคว้าข้อมูล | report with sources, knowledge | web allowlist | 30 min / $2 |

**Who adds presets:** admins add department presets; PMs add project presets. A preset's permissions can never
exceed the project policy (§6), so a PM cannot create a preset that writes to repos the project forbids. Presets are
versioned; a task records the version it used. Edited in a simple form in phase 3 (JSON import before that).

## 4. Who starts one

| Starter | How | `propose` project | `auto-assign` project |
|---|---|---|---|
| **Workflow step** | A template task `{ "type": "ai", "capability": "agent", "agent": { "preset": "investigate", "outputs": [...], "permissions": {...} } }`, or a full inline spec. The step task is done when a person accepts the result (as with drafts today). | Queued when the step opens. | Same. |
| **A person** | "ให้ runner ช่วย" (Ask a runner) on a work item, task, discussion, agenda, knowledge entry and in chat. Pick a preset or write a free-form task; the form shows the permissions in plain words and lets the person narrow them. | Read-only tasks queue at once; tasks with repo write or web wait for the permission check (§6.1). | Same. |
| **Secretary / built-in AI** | Tool `propose_agent_task(goal, presetKey?, outputs, permissions, why)` when the answer needs code, a long read, a tool, a file, or fresher facts than knowledge holds. | An action card "เสนอให้ runner …: [ยืนยัน] [แก้ไข] [ไม่ต้อง]"; nothing runs until a person confirms. | Runs at once only if it is read-only, no web, within caps (§6.3); otherwise a card. The secretary can never grant repo write. |
| **Schedule** | Per project: a preset on a schedule (e.g. "ทบทวนความรู้" daily for due entries, "สรุปสถานะเป็นสไลด์" before each agenda). | Off unless the PM turns it on. | Refresh-knowledge on by default (D7); others opt-in. |

Requesters cannot start agent tasks or see them (D9). Staff can share a kept artifact or a plain-language summary
to the request.

## 5. Routing and runners

### 5.1 Built-in model or runner

Routing is decided from the task's **needs**, not its kind. Core runs the task on the gateway itself (a "light"
run: one model call with tool access to Yoda only) when all of these hold:

- no repo access, no `exec`, no `needs` tags (web lookup is fine: the gateway has it, §6.4);
- outputs are report, knowledge, data, proposals or a text artifact (md);
- the inputs fit the gateway's context budget (about 30k tokens after the no-AI filter).

Otherwise it goes to a runner. The secretary and the drafter apply the same test when deciding whether to *propose*
an agent task: code, a file, a long read, a stale or low-confidence answer, or a person asking for a runner. The
card states why ("ต้องอ่านโค้ดปัจจุบัน · ความรู้ที่มีอายุ 4 เดือน").

### 5.2 Runner tags

A runner advertises three groups of tags, set at pairing and re-reported on each `info` call:

- **work:** `code-change` (today), `agent` (any agent task), `agent-write` (may take tasks with repo write).
- **reach:** the repos the machine has clones of or can clone (`host/path`), from its config. Today configured but
  not reported to core.
- **tools:** what the agent can use there: `exec`, `web`, `browser` (headless browser: screenshots, PDF),
  `office` (LibreOffice or similar for pptx/docx/xlsx and PDF renders), `python`, `node`, `db-readonly` (a read
  replica the owner configured), or any custom tag the runner owner adds. Agents keep their own tools (skills,
  other MCP servers on that machine); the tags only tell core what to match on.

`list_available_tasks` offers an agent task to a runner only when its tags cover the task's permissions, `needs`
and repos, and the runner is allowed in the project. Matching is plain set inclusion, so a new tag or preset
needs no code change.

### 5.3 Queueing and no runner online

- Order: urgent work first, then tasks a person is waiting on (started from a button or chat), then dev tasks,
  then scheduled tasks.
- A task with no matching runner waits in `queued`; the card says why: "รอ runner (ไม่มี runner ที่เข้าถึง repo
  นี้ / มีเครื่องมือ office ออนไลน์)".
- After 10 minutes (person-started) or 24 hours (scheduled), one notification to the starter and the PM, and the
  card offers **ลองด้วย AI ในระบบ** (when the task can be reduced to a light run, clearly labelled as without code),
  **ส่งให้ runner ของฉัน** (`yoda-runner work <id>` on their own machine), or **ยกเลิก**.
- Queued tasks expire after 7 days. The optional server runner is the always-on fallback for read-only work.

### 5.4 Knowledge staleness (input to routing and to the refresh preset)

Knowledge entries get `checkedAt` (set when a person confirms or a refresh re-checks it) and `sources`. An entry is
**due** when older than the project's review period (default 90 days) or when a source it cites changed (a push
webhook touching a cited path marks it due at once). Due entries carry an "อาจล้าสมัย" chip in search and context
packs, and count as "stale" for §5.1.

## 6. Safety: one permission model for every task

### 6.1 Effective permissions

```
effective = requested ∩ preset ceiling ∩ project policy ∩ starter's rights ∩ runner tags
```

- **Project policy** (PM, per project): which repos agent tasks may read, which they may write, whether `exec` and
  web are allowed, and the web block/allow lists (added to the department's). Default: read all linked repos, write
  none, `exec` allowed, web on.
- **Starter's rights:** any staff member of the project may start read-only tasks. Repo write needs a DEV or PM on
  that project to start it or approve it; the secretary, schedules and presets alone can never grant write.
- **Write means review:** a write task pushes only a `yoda/agent-<id>-<slug>` branch and opens a merge request
  through core; never the default branch; the MR is reviewed in GitLab/GitHub as today.
- **Core enforces** what it controls: `open_merge_request` refuses runs without write on that repo; a run reporting
  a pushed branch on a read-only task fails and is logged; `fetch_url` refuses domains off the list; inputs and
  tool results never include items outside the effective scope.
- **The runner enforces** the rest with a profile built per task from the effective permissions: a detached
  worktree at the requested ref for read-only repos; Claude Code with read tools, `git log/show/grep/blame`, yoda
  MCP, writes only under `out/` and, with `exec`, `Bash` limited to the worktree and scratch dir; Codex with
  `--sandbox read-only` or `workspace-write` to match. Web tools only with `web`.
- **Honest limit:** on a staff machine core cannot stop a determined local agent from using the owner's own
  credentials. The profile, core's refusals and the audit trail make misuse visible; the server runner can enforce
  fully with read-only deploy tokens.

### 6.2 Do-not-send-to-AI and visibility

- A `noAi` project gets no agent tasks: buttons hidden, the secretary's tool refuses, as today.
- `noAi` knowledge entries and attachments are never returned by any tool and cannot be named as inputs.
- A run sees what **the person who started it** can see, intersected with what the runner's owner can see (D8).
  Scheduled and workflow tasks act as the project: its members' knowledge, no other project.
- Repo content goes to the runner's own AI account, as with dev work today.

### 6.3 Budgets

- Runner-reported cost counts toward the project's USD budget as today; agent tasks also count **runner minutes**.
- New: a monthly runner-minutes budget per project (default 600) and one for the department, with the same 80%
  warning and 100% stop (D10). Staff-machine runs often report no cost, so minutes are the real limit.
- Per task: the timeout and cost cap from the preset or the starter (admin-set ceilings). At a cap the agent is
  told to submit what it has; the result is marked partial.
- Secretary-started tasks: a daily cap per project (default 5) and per person (default 3), after which they turn
  into cards even in `auto-assign`.

### 6.4 Web

Web lookup is **on by default for staff-facing AI**: the built-in AI (secretary, planning, intake, drafts) and runner
agent tasks may search the web and read pages when the answer needs fresher or outside facts (D6, as changed by the
owner).

- **Search.** The provider's native web search tool when the configured provider has one (Anthropic's web search;
  OpenAI's web search on the Responses API; OpenRouter's web plugin, which covers Gemini and others where
  supported). Optionally an admin-configured search backend instead: self-hosted SearXNG (a URL), or Brave or Tavily
  (an API key, stored encrypted like the other secrets). Runner agents search through core's `web_search` MCP tool,
  which uses the backend, or a small gateway call with the native tool when no backend is set.
- **Fetch.** Always through core's `fetch_url` (built-in AI tool and MCP tool): `GET` only, `http(s)` only, the
  SSRF guard (no private, loopback, link-local or internal addresses, checked after DNS resolution and on every
  redirect), a size and time cap, HTML reduced to text, every URL logged as an event.
- **Never send project data out.** Queries are written by the AI from public terms only. The prompt rule forbids
  patient data, HN (hospital numbers), people's names, internal system, server or project names and anything from
  Yoda's knowledge or code in a query; a simple filter refuses queries with an HN-like or ID-card-like number,
  an email address, an internal host or a private address, or the name of a project member. A refused query is
  logged and the AI is told why.
- **Where it is off.** "Do not send to AI" projects, requester chats and requester-visible threads (requester scope)
  never get web tools. An admin turns web access off for the whole department (global switch), a PM per project.
  Both can set a domain blocklist and an optional allowlist (when an allowlist is set, only those domains are
  fetched; search results outside it are dropped).
- **Citations.** Answers that used the web list their sources (title, URL, fetch date) under the reply; knowledge
  drafts record them in `sources`; agent task results carry them as `url` evidence.
- **Budget.** Native search calls and backend searches count toward the AI budget of the project (or the department
  for project-less chats): provider search fees are priced per search in `prices.json`, a backend search at a
  configurable price per call (default 0).

### 6.5 Drafts and audit

- Every output is a draft until a person keeps it: the report card, knowledge (draft status, or a draft version with
  a diff), artifacts (marked "ร่าง"), proposals, MRs (reviewed in the code host). Same in both autonomy modes; the
  modes only change whether the task *starts* without a click (§4).
- Events: `agent_task.created` (by whom, preset, effective permissions, the secretary's reason), `.queued`,
  `.claimed`, `.progress`, `.tool` (each knowledge write, attachment, URL fetch, MR), `.submitted`, `.accepted`,
  `.discarded`, `.cancelled`. Transcripts stay on the runner; core keeps usage, minutes, tool calls and URLs.

## 7. MCP additions

All take the `runId`, act inside the run's effective scope, and refuse "do not send to AI" items.

| Tool | Purpose |
|---|---|
| `get_agent_task` | Goal, instructions, inputs, output spec and effective permissions in plain words. |
| `read_work_item` | A work item the run may see: summary, steps, tasks, results, discussions. |
| `read_meeting` | An agenda: time, discussions with briefs, responses and decisions. |
| `read_attachment` | Extracted text of an input attachment; the binary for runners with `office` (old decks, spreadsheets). |
| `write_knowledge` (extended) | `sources: [{repo, path, commit} \| {url, fetchedAt} \| {knowledgeId}]`, and `supersedes` to write a new draft version of an existing entry. |
| `list_stale_knowledge` / `mark_knowledge_checked` | Due entries with why; "still correct as of commit X" without a new version. |
| `attach_artifact` | Upload a file (≤ 20 MB; pre-signed URL for large ones) with title, format and an optional `previewOf` (a PDF render of a pptx/docx). Lands as a draft on the anchor. |
| `get_artifact_template` | The Yoda template files for a format (§9). |
| `web_search` / `fetch_url` | Search and page fetch through core, within the web policy (§6.4, D6). |
| `submit_result` (extended) | The structured `AgentResult`. |
| `request_more_time` | Extend the soft timeout once by up to 50%, within the hard ceiling and cost cap. |

`open_merge_request` is reused for write tasks and refused for the rest (`reason: read_only_task`).

## 8. UX

### 8.1 Starting

The "ให้ runner ช่วย" dialog: a preset list (built-in, department, project) and "เขียนเอง"; the goal box; inputs
pre-filled from where it was opened; outputs as chips; permissions as plain sentences the person can narrow:
"อ่าน repo: lab-report-api · ไม่แก้โค้ด · ไม่ใช้อินเทอร์เน็ต · สูงสุด 30 นาที / $2". A write task shows "ต้องให้
DEV หรือ PM อนุมัติการแก้โค้ด" when the starter cannot grant it.

### 8.2 The result card

On the anchor (work item activity and step, discussion, agenda, knowledge entry, or a chat action card):

```
┌ ตรวจหาสาเหตุปัญหา · runner: somchai-mbp · 12 นาที · $0.42 ────────── ร่าง ┐
│ เป้าหมาย: หน้ารายงานผลแล็บแสดงค่าซ้ำเมื่อเลือกหลายวัน                      │
│ สรุป: query ใน LabReportService ไม่ distinct เมื่อช่วงวันคร่อมเดือน …      │
│ หลักฐาน 5 รายการ · ความมั่นใจ: สูง · แพตช์ที่เสนอ 1 · ความรู้ร่างใหม่ 1   │
│ [อ่านรายงานเต็ม] [เก็บไว้] [ทิ้ง] [ถามต่อ] [สร้างงานแก้ไข]                 │
└───────────────────────────────────────────────────────────────────────────┘
```

**ถามต่อ** starts a new task with the previous report as input. **สร้างงานแก้ไข** turns proposals or a patch into a
proposed work item. Evidence links open the file at the commit (staff only).

### 8.3 Progress and cancel

While running: the latest `post_progress` note, elapsed time against the timeout, and **ยกเลิก** (starter, PM,
admin). Cancel ends the lease; the runner sees `run_not_active` on its next call and stops. Live over the existing
SSE stream. The runners page lists queued and running agent tasks beside dev tasks.

### 8.4 Knowledge and artifacts

A new knowledge version shows a side-by-side diff against the confirmed one, with its sources, and **ยืนยันฉบับใหม่**
/ **คงฉบับเดิม** / **แก้ไขก่อนยืนยัน**. Artifacts list under the anchor's files with a "สร้างโดย runner" badge and a
preview: Markdown rendered, HTML in a sandboxed iframe (no scripts or network), SVG inline, pptx/docx/xlsx through
their PDF render. **เก็บไว้** removes the draft mark; **สร้างใหม่** reruns with a comment.

## 9. Meeting and presentation artifacts

| Kind | Formats | Built from |
|---|---|---|
| Agenda | md, pdf | An agenda's discussions and briefs; time per item, the decision each needs. |
| Notes / minutes | md (default), docx | Agenda, recorded decisions, an attached transcript or scribe notes. Decisions found become proposals on their discussions, never recorded directly (D14). |
| Slide deck | self-contained HTML (default), pptx, pdf | Work item, project status, knowledge, the person's brief. |
| Report | md, pdf, docx | Findings, status, long-form weekly summary. |
| Diagram | Mermaid source + svg | Architecture, data flow, sequence from code. |

**Yoda style templates** in the repo (`packages/artifact-templates`), versioned with releases, served by
`get_artifact_template`; admins may add department templates as attachments later.

- Colours from the portal theme: blue `#1F5FBF`, dark blue `#0B2545`, gray background `#F4F6F9`, text `#1A2433`,
  soft blue `#E8F0FB` for callouts.
- IBM Plex Sans Thai, embedded in HTML and PDF; named in pptx/docx with a Tahoma fallback.
- Thai first: Thai titles and body, English terms in parentheses where the team uses them; Thai dates
  (2 ธ.ค. 2569) in Thai documents.
- Deck layouts: title, agenda, section, two columns, chart/diagram, decision needed, summary. The organisation name
  from settings; a logo only if an admin uploads one.
- HTML decks are self-contained (inline CSS and fonts, no external scripts), so they preview safely and can be sent.

Storage: attachments in RustFS with new fields `agentTaskId`, `draft`, `format`, `previewAttachmentId`. They inherit
the anchor's visibility; a requester sees one only after staff share it to the request.

## 10. Phases

**Phase 1 — Ask a runner (read-only, report out).** `agent_tasks` with the general fields; runs on the existing
claim/lease; runner tags (`agent`, reach, tools) reported on `info`; the read-only runner profile; MCP
`get_agent_task`, `read_work_item`, structured `submit_result`; the "ให้ runner ช่วย" dialog on work items and tasks
with free-form plus the two built-in presets Explore and Investigate; outputs report and patch; the result card with
progress and cancel; runner minutes counted and shown; queue and no-runner messages; audit events. Useful alone:
any staff member can hand any read-only question about the code to a runner.

**Phase 2 — Knowledge outputs and refresh.** `checkedAt` and `sources`; due rules and the push trigger;
`write_knowledge` with sources and `supersedes`, `list_stale_knowledge`, `mark_knowledge_checked`; the diff view;
the Refresh preset and its schedule; the runner-minutes budget enforced.

**Phase 3 — Presets for everyone, secretary and workflow.** Department and project presets (form editor);
`propose_agent_task` with the per-mode rules and caps; the light gateway run (§5.1); `"capability": "agent"` in
workflow templates (first uses: SA design on existing systems, bug-fix "investigate before implement"); chat entry.

**Phase 4 — Artifacts.** `attach_artifact`, `read_meeting`, `read_attachment` binaries, the templates package,
previews; agenda and minutes first, then HTML decks, then pptx/docx/xlsx and PDF on `office` runners; the meeting,
deck, report, translate, document-review and data-analysis presets.

**Phase 1b — Web lookup (D6).** Native web search for the built-in AI (secretary and drafts) where the provider has
it, `fetch_url` with the SSRF guard, the query filter, the department and project switches with block/allow lists,
the optional SearXNG / Brave / Tavily backend, citations, search costs in the budget, and `web_search` / `fetch_url`
for runner agent tasks. Released separately from phase 1 to keep each pull request small.

**Phase 5 — Write access.** Project policy for repo write; the approval step for write; `merge_request` outputs
(Write tests preset); the Research preset.

## 11. Decisions

Approved 2026-12-02: every recommendation (a), except D6 as changed by the owner.

- **D1. One general model.** (a) Agent tasks are free-form (goal, inputs, outputs, permissions); kinds exist only
  as optional presets; (b) a fixed list of task kinds. **Recommended: (a)** (the owner's direction).
- **D2. Where they live.** (a) A new `agent_tasks` table sharing the runner machinery; dev tasks stay as they are
  and may become a preset later; (b) widen workflow `tasks` to exist without a work item. **Recommended: (a).**
- **D3. Who adds presets.** (a) Built-in set shipped; admins add department presets, PMs add project presets,
  never above project policy; (b) admins only; (c) built-in only. **Recommended: (a).**
- **D4. Repo write in agent tasks.** (a) Allowed per task, only as a `yoda/agent-*` branch plus an MR, granted or
  approved by a DEV or PM of the project, never by the secretary or a schedule; (b) never; code changes only through
  `code-change` tasks. **Recommended: (a).**
- **D5. Running commands (`exec`).** (a) Allowed by default inside the worktree and a scratch folder, on runners
  tagged `exec`, PM can turn it off per project; (b) off by default. **Recommended: (a)**: tests, scripts and
  converters are most of what makes a runner better than the gateway.
- **D6. Web access.** ~~(a) Off by default; per-project plus department domain allowlists; fetch only, through
  core's `fetch_url`, logged.~~ **Owner's decision:** on by default for staff-facing AI, the built-in AI and runner
  agent tasks alike; the provider's native search, or an optional SearXNG / Brave / Tavily backend; fetch through
  core's `fetch_url` with the SSRF guard and logging; queries from public terms only, with a prompt rule and a
  filter; no web in no-AI projects or requester scope; admin switch for the department, PM switch per project, with
  optional block and allow lists; citations in answers and knowledge drafts; counts toward the AI budget (§6.4).
- **D7. Scheduled knowledge refresh.** (a) On by default in `auto-assign` projects, opt-in in `propose` projects,
  at most 10 entries per project per day, review period 90 days; (b) manual only. **Recommended: (a).**
- **D8. Whose visibility a run uses.** (a) The starter's, intersected with the runner owner's; scheduled and
  workflow tasks act as the project; (b) the runner owner's only. **Recommended: (a).**
- **D9. Requesters.** (a) Cannot start or see agent tasks; staff may share kept artifacts or a summary to the
  request; (b) requesters may ask directly. **Recommended: (a).**
- **D10. Runner time budget.** (a) A monthly runner-minutes budget per project (default 600) and for the department,
  beside the USD budget; (b) USD only. **Recommended: (a).**
- **D11. Default limits.** (a) Per-preset timeouts and caps as in §3; free-form default 30 min / $2; hard ceiling
  2 h and $10 per task; admin-editable; (b) other values. **Recommended: (a).**
- **D12. Secretary-started tasks.** (a) `propose`: always a card; `auto-assign`: read-only, no-web tasks run at once
  within daily caps (5 per project, 3 per person), others a card; (b) always a card. **Recommended: (a).**
- **D13. No runner online.** (a) Wait, notify after 10 min (24 h scheduled), offer the light gateway run or the
  person's own runner, expire after 7 days; (b) fall back to the gateway automatically. **Recommended: (a)**: a
  silent fallback would answer code questions without the code.
- **D14. Meeting minutes and decisions.** (a) Minutes propose decisions; a person records each on its discussion;
  (b) record them automatically. **Recommended: (a).**
- **D15. Default deck format.** (a) Self-contained HTML slides, with pptx and PDF on `office` runners; (b) pptx
  first. **Recommended: (a)**: safe preview in the portal, no office software needed.
- **D16. First phase.** (a) Phase 1 as in §10: read-only, report out, free-form plus Explore and Investigate,
  work items and tasks only; (b) also ship presets and the secretary tool in the first phase. **Recommended: (a)**:
  small, useful alone, and it proves the general model before write access and web.
