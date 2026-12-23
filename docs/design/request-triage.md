# Request triage: a request inbox before work is created (proposal)

Status: **approved 2026-12-16**: the owner approved every §16 recommendation (D1–D17) as written and the phase
order in §15. **Changed 2026-12-23 (1.116.4, the owner's test):** a PM's or admin's confirmation no longer starts work
by itself (D2, D6), and the AI's skip (D13) is off, until the project turns on *Confirmed requests may start at once*
(`triage.autoAccept`). Incidents still start at once (D7), now a visible setting (`triage.incidentsAtOnce`). Phase A (the inbox) is being built; phase B starts after phase A is reviewed and released. Main was at
1.87.1 when it was written.

Owner request: "Not every requirement that comes in should create a task immediately. People should be able to
categorize, prioritize, and merge or consolidate requests before real tasks are created."

In Yoda's words, the "task" the owner means is a **work item** (งาน): the thing that runs a workflow and creates
step tasks (`tasks`) for people and the AI. This proposal puts a new record, the **request** (คำขอ), in front of it.
A request is what someone asked for. A work item is what the team agreed to do.

Inputs read: `apps/core/src/secretary/intake.ts` (`confirmIntake`, `heldReason`), `secretary/tools.ts`
(`propose_work_item`), `channel-chat/service.ts` (LINE / Telegram intake buttons), `project-bots/` (project chats and
LINE groups), `defects/service.ts` (`createDefect`, Yoda Tester), `discussions/actions.ts` (`applyAction`, decisions
and minutes), `agent-tasks/apply.ts` (runner follow-ups), `routes/gitlab.ts` (issue import), `imports/service.ts`
(branch import), `routes/work.ts` (the create dialog), `proposals/service.ts` (`create_work_item` accept),
`work/engine.ts` (`createWorkItem`), `work/guards.ts` (guard rails), `work/queries.ts` (`getMyPendingRequests`),
`workflow/sla.ts`, `workflow/select.ts`, the 13 built-in workflows in `workflow/templates/`, `ai/gateway.ts`
(`embed`), `db/schema.ts` (`knowledge_chunks.embedding`, `proposals`, `intake_sessions`, `topic_actions`,
`defect_reports`, `holidays`), `docs/guides/requester.md`, and the proposals for workflow customization, task views,
large projects, language settings and the portal design refresh.

Mockup: `docs/design/mockups/request-triage.html` (`?s=list|board|matrix|merge|convert|requester|phone`). The
screenshots are in `docs/design/screenshots/request-triage/`. All data in them is made up.

## 1. Summary

- **A request inbox (กล่องคำขอ)** per project and across projects. Every source (secretary chat, LINE, Telegram,
  project bots, Yoda Tester, discussions and meetings, runner follow-ups, GitLab issues, the create dialog) files a
  **request**, not a work item. Nothing becomes a work item until someone triages it, or until the rules of an
  auto-assign project let the AI triage it (§5).
- **Triage** means four things: **categorize** (the request type plus project labels), **prioritize** (impact ×
  urgency, which gives the existing four priorities), **consolidate** (find duplicates and similar requests, merge
  them, split one into several, or attach one to work already running), and **decide** (make work, ask for more
  information, defer to a date, park, or reject with a reason).
- **The AI suggests; a person decides.** For every request the AI suggests a category, labels, impact, urgency,
  workflow and duplicates, each with a short reason. The suggestion is stored apart from the decision, so the team
  can see how often the AI was right (§7, §13).
- **Duplicates are caught twice:** in the chat, before the request is sent ("there is already a similar request;
  join it?"), and in the inbox, where requests are compared by embeddings and then checked by a small AI call (§8).
- **Every requester stays linked.** Merging keeps every requester as a co-requester. They are all told, see the
  request on **My requests**, and get the progress of the work item it becomes (§9, §12).
- **Converting** makes one work item, several, one item with several phases, or adds the request to an existing work
  item or phase. The AI picks the workflow as today, and the PM's triage counts as the workflow's **รับเรื่อง**
  (accept intake) step, so nobody approves the same thing twice (§10).
- **Views:** list (default, with a detail panel), board by state, and an impact × urgency matrix. Filters, saved
  views and bulk actions on all three (§11).
- **Requesters see plain states** (ได้รับแล้ว, ทีมกำลังพิจารณา, ทีมขอข้อมูลเพิ่ม, รวมกับคำขออื่น, เลื่อนไว้ถึง…,
  ไม่ดำเนินการ + reason, เริ่มงานแล้ว) and a date by which the team will decide. **Triage SLAs** per priority use
  business hours and the holidays Yoda already has (§12).
- Built in **four phases** (§15). The first one already replaces today's `create_work_item` proposals, which are the
  closest thing Yoda has to an inbox now.
- **17 owner decisions (D1–D17)** are in §16, each with a recommended option.

![The inbox, list view, with the AI's suggestions and duplicates for the selected request](screenshots/request-triage/list.png)

## 2. How a request becomes work today

| # | Source | Code | What happens today | Who decides |
|---|---|---|---|---|
| 1 | Secretary chat (web), requester | `confirmIntake` | The intake asks one question at a time (at most 6), then shows a summary. After **ยืนยันส่ง**, a `create_work_item` **proposal** goes to the PM. In an auto-assign project with AI intake on, a complete, confident, not-urgent summary whose workflow choice passes D3 creates the **work item at once**, with the intake step done by the AI. | PM, or the AI within the rules |
| 2 | Secretary chat, staff member of the project | `confirmIntake` | The **work item is created at once**, owned by the staff member. | The staff member |
| 3 | LINE / Telegram (personal) | `channel-chat/service.ts` | The same intake and the same `confirmIntake`, with buttons in the chat app. | As 1 and 2 |
| 4 | Project bots (project chat, LINE groups) | `project-bots/` | The bot talks inside one project. Requests go through the secretary tools, so as 5. | As 5 |
| 5 | Secretary tool `propose_work_item` (staff asks the AI to create work) | `secretary/tools.ts` | A `create_work_item` **proposal** with a confirmation card. | Whoever confirms (a member) |
| 6 | Incident ("the system is down") | `confirmIntake`, `fastTracked` | A confirmed incident on a fast-track workflow **starts at once** in every project mode, and the PMs are told. | Nobody: by design |
| 7 | Yoda Tester (extension) and the portal tester page | `createDefect` | A **work item is created at once** on the `defect` or `bug-fix` workflow. The `defect` workflow starts with a QC **triage step** (`triage-defect`). | The QC in that step |
| 8 | Discussion decisions and meeting minutes | `discussions/actions.ts` | The AI proposes actions; a `work_item` action needs a person to confirm it (never automatic, even in auto-assign). Confirming **creates the work item**. | Whoever manages the topic |
| 9 | Runner follow-ups ("I found more work") | `agent-tasks/apply.ts` | A `create_work_item` **proposal** on the item's project. | PM |
| 10 | GitLab / GitHub issue import | `routes/gitlab.ts` | A staff member picks one issue; a **work item is created at once**, linked to the issue. There is no automatic sync that creates items from new issues. | The staff member |
| 11 | Branch import | `imports/service.ts` | A **work item is created at once**, starting at a later step. | The staff member |
| 12 | The create dialog (งานใหม่) | `routes/work.ts` | A **work item is created at once**. | The staff member |
| 13 | A new project asked for in chat | `create_project` proposal | Not a request for work; out of scope. | Admin or PM |

What already behaves like triage:

- The `create_work_item` proposal (sources 1, 5, 9) is a one-request-at-a-time queue: the PM accepts or rejects it on
  **งานของฉัน**. The requester sees it on **My requests** as *ส่งเรื่องแล้ว / รอทีมรับเรื่อง*, and a rejection shows
  for 30 days without the PM's note.
- Almost every workflow starts with an **intake step** whose task is a PM approval (`accept-intake`, or
  `accept-bug`). The `defect` workflow starts with `triage-defect` (QC), and `incident` with `acknowledge` (DEV). So a
  work item is created first and the PM accepts it second, inside the item.
- The **guard rails** of auto-assign projects (`GuardReason`: rework, repeated rework, unsure AI, high priority, AI
  budget, daily cap, no assignee, requester changes, plus `workflow_choice` since the workflow library) hand
  decisions back to the PM as proposals.
- **Priority** is `low | normal | high | urgent` on the work item. Intake sets it from the requester's urgency; the
  defect service maps severity to it.
- **Request types** (`bug`, `incident`, `access`, `data`, `feature`, …) are declared by workflows, carry policy floors
  (D5 of the workflow library), and the AI picks the workflow (`workflow/select.ts`).
- **Embeddings** exist (`ai.embed`, 1024 dimensions, HNSW index on `knowledge_chunks`), used only for knowledge search.
- **SLAs** exist for step tasks (`respondMinutes`, `completeHours`, swept every 15 minutes) but not for requests.

What is missing: no categories beyond the request type, no labels, no impact or urgency, no place that shows all
waiting requests together, no duplicate detection, no merge or split, no way to attach a request to existing work,
no defer or park, and most sources (2, 7, 8, 10, 12) skip the PM entirely.

## 3. Principles

1. **A request is not work.** It costs nothing to keep, and it never creates step tasks, runner jobs or AI drafting.
2. **One inbox, every source.** The same record whatever the channel, with the source kept for filters and reports.
3. **The AI suggests, a person decides**, except where a project's auto-assign rules allow the AI to act (as today).
4. **Every requester is a person to keep informed**, not a field. Merge and split never lose one.
5. **Nothing is triaged twice.** Triage replaces the PM's accept-intake approval; it does not add a second one.
6. **The AI works in English; people read the team's language.** Stored text follows the language settings (1.84):
   the requester's words as given, the AI's working text in the working language, and what people read in the team
   language (Thai first).
7. **Same privacy as today:** `noAi` projects, sensitive defects and restricted requests get no AI and no
   embeddings, and a requester never sees another person's request unless they joined it.

## 4. The request and its life

### 4.1 States

| State | Thai (team) | Thai (requester) | Meaning |
|---|---|---|---|
| `new` | ใหม่ | ได้รับแล้ว | Filed, nobody has looked yet. The triage SLA runs. |
| `triaging` | กำลังพิจารณา | ทีมกำลังพิจารณา | A person opened it, set something, or is assigned to triage it. |
| `needs_info` | รอข้อมูลผู้ขอ | ทีมขอข้อมูลเพิ่ม | The team asked the requester something (through the secretary, §12.2). The SLA pauses. |
| `ready` | พร้อมสร้างงาน | ทีมกำลังพิจารณา | Triaged and agreed, not yet made into work (waiting for capacity or a release). |
| `deferred` | เลื่อน | เลื่อนไว้ถึง {date} | Not now; comes back to `new` on a date, with a reason. |
| `parked` | พักไว้ | พักไว้ | Kept in the backlog with no date, with a reason; reviewed in the monthly digest. |
| `merged` | รวมแล้ว | รวมกับคำขออื่น | Merged into another request; its requesters follow that one. |
| `split` | แยกแล้ว | แยกเป็นหลายเรื่อง | Split into child requests. |
| `converted` | สร้างงานแล้ว | เริ่มงานแล้ว | Became a work item (or was added to one). |
| `rejected` | ไม่ดำเนินการ | ไม่ดำเนินการ + reason | The team will not do it, with a reason the requester reads. |
| `withdrawn` | ผู้ขอถอน | ถอนแล้ว | The requester withdrew it. |

`merged`, `split`, `converted`, `rejected` and `withdrawn` are final, except that a merge or split can be undone
until the result is converted, and a rejected request can be reopened by a PM within 30 days.

### 4.2 Where requests live

- **Per project:** a new **คำขอ** tab on the project page, the project's inbox.
- **Across projects:** a new menu item **กล่องคำขอ** (`/inbox`) for anyone who triages somewhere. It shows every
  project the person triages, and the shared space's inbox (งานส่วนกลาง: the **unassigned** requests, no project
  matched, D11) for the people who may read it (§14.3).
- The name avoids today's `/requests`, which is the requester's **My requests** and stays theirs.

### 4.3 What happens at each source

| Source | With triage on (proposed) |
|---|---|
| Secretary, LINE, Telegram, project bots (requester or staff) | The confirmed intake summary becomes a request (`source: chat / line / telegram / bot`). The AI's suggestions come from the same intake call (§14). |
| `propose_work_item` (staff asking the AI) | A request instead of a proposal. A PM who asks for it may tick **เริ่มงานเลย** on the card (D2). |
| Incident | Unchanged: starts at once. A request is recorded as `converted` at the same moment, so later reports of the same outage can be merged into it (D7). |
| Yoda Tester | A request of category `defect` with severity mapped to priority. Blocker and critical defects, and ones that block the release of the item under test, become work items at once as today (D5). |
| Discussion and meeting actions | Confirming a `work_item` action files a request linked to the topic. A PM confirming it may choose **สร้างงานเลย** (D6). |
| Runner follow-ups | A request (`source: agent`) linked to the work item that found it, instead of a proposal. |
| GitLab / GitHub issues | Importing one issue stays direct (a person chose it). New: **นำเข้าเป็นคำขอ** imports several issues into the inbox at once (D12). |
| Branch import | Unchanged (the code already exists; it is not a request). |
| Create dialog | Unchanged for PMs. Other members create a request unless they are allowed to start work (D2). Both see duplicate warnings. |

## 5. Triage and the project modes

A new per-project setting **การคัดแยกคำขอ** (triage) sits next to the autonomy mode, set by the PM:

| | `propose` project | `auto-assign` project |
|---|---|---|
| **Triage on** (proposed default, D1) | Every request waits in the inbox. The AI suggests; the PM (or a triager, D4) decides. | The AI triages. A request that passes every **skip rule** below becomes a work item at once, marked "AI คัดแยก". Any other waits in the inbox with the rule that held it, as guard rails do today. |
| **Triage off** | Today's behaviour (proposals, direct creation). | Today's behaviour. |

**Skip rules** (auto-assign only, D13). All must hold; the first that fails is shown as the reason:

1. Today's intake gates (`heldReason`): AI intake on for the project, the summary complete, confidence high, nothing
   missing, urgency not high or urgent.
2. Today's workflow gate (`autoApplyHold`, D3 of the workflow library) and the policy floors.
3. **New `possible_duplicate`:** no open request or active work item at or above the "similar" score (§8).
4. **New `triage_category`:** the category is not one the PM marked "always review" (for example access and data
   requests, which also need the system owner's approval).
5. **New `triage_capacity`:** the project has fewer than N work items waiting in their first step (the PM sets N;
   empty means no limit), so the AI cannot flood the team.
6. The AI budget guard (below 80 % of the month's budget), as today.

The new reasons join `GuardReason`, so they show and are counted like the existing guard rails.

## 6. Categories and labels

- **Category = the request type** the workflows already declare (`bug`, `feature`, `data`, `access`, `incident`,
  `document`, `research`, `infra`, `defect`, …), shown with its Thai name. It already drives the policy floors and the
  workflow choice, so a second, unrelated category list would only disagree with it. Changing the category re-checks
  the floors and may change the suggested workflow.
- **Labels (ป้าย)** are free tags for everything else: module or screen ("คัดกรอง", "ห้องยา"), clinical area,
  customer group, a release theme. Two scopes (D14): **department labels** set by admins (for example "ความปลอดภัย
  ผู้ป่วย", "กฎหมาย/PDPA") and **project labels** set by the project's PM. Each has a Thai and an English name and one
  of eight muted colours from the theme.
- **The AI suggests labels only from the existing sets**, with a reason. When nothing fits it may add a **new label
  suggestion** shown apart ("AI เสนอป้ายใหม่: …"), which a PM can create with one click. This keeps the label list from
  growing by itself.
- **Streams** (สายงาน, large projects) are a third dimension: the AI suggests one where the project has streams.
- Labels move with the request into the work item (a new `work_items.labels` column), so work lists can filter by them.

## 7. Priority

### 7.1 Impact × urgency (recommended, D3)

Two questions people can answer, three levels each, give the existing `Priority`:

| Impact ↓ / Urgency → | Low (ไม่เร่ง) | Medium (ปานกลาง) | High (เร่ง) |
|---|---|---|---|
| **High** (many people, patient safety, money, law) | normal | high | urgent |
| **Medium** (one unit, a workaround is painful) | normal | normal | high |
| **Low** (one person, a workaround exists) | low | normal | normal |

- **Impact** guides: how many people or units, patient safety (the project's `clinical` flag or the "patient
  safety" label raises it), money or law, whether a workaround exists.
- **Urgency** guides: a deadline the requester named, harm growing with time, the requester's own urgency from intake.
- A PM may **override** the cell's priority (for example a director's request), with a note; the matrix shows the
  override with a pin.
- Why not MoSCoW as the main scale: MoSCoW ranks scope inside one release or project and does not say how soon a single
  request needs an answer, which is what the triage SLA and the auto-assign guard rails need. It is offered as an
  optional **release label set** (Must / Should / Could / Won't) for PMs who plan releases with it.

![Impact × urgency matrix: dashed tiles are AI suggestions nobody confirmed yet](screenshots/request-triage/matrix.png)

### 7.2 The AI suggests, a person decides

- The AI fills impact and urgency with a one-line reason each, and the confidence. Suggested values show in italic
  with the AI mark (dashed in the matrix) until a person confirms them, by **ใช้ทั้งหมด** (use all), by changing them,
  or by converting the request.
- The suggestion and the decision are stored apart (`ai_suggestion` and the fields), so reports show the AI's
  agreement rate per field, and the prompts can be tuned from real disagreements.
- In auto-assign projects the AI's values apply when the request skips triage (§5); a high or urgent result never
  skips (rule 1), as today.

## 8. Duplicates and similar requests

### 8.1 How they are found

1. **When a request is filed**, the AI's English working summary (title + summary, at most ~400 words) is embedded
   with the existing `ai.embed` (the department's embedding model).
2. **Candidates:** the nearest 10 by cosine similarity among, in the same project, open requests, active work items,
   and work items done in the last 90 days; plus requests in the shared space and unassigned requests. Work items get
   an embedding of their title and description the same way (backfilled once, refreshed when edited).
3. **Thresholds** (department setting, defaults): **0.88 and above = likely the same**, **0.78–0.88 = similar**.
   Below 0.78 is ignored.
4. **A check by the fast model** runs only when a candidate is at or above 0.78: it reads the new request and up to 5
   candidates and answers per pair `same | related | different` with one reason ("same, only the screen name
   differs"). A `different` verdict hides the pair. This removes most false matches of short Thai texts that share
   words.
5. Results are stored as `request_links` (kind `possible_duplicate` or `similar`, the score, the verdict). A person
   dismisses a pair with **ไม่ใช่เรื่องเดียวกัน**, which is remembered.

When no embedding model is configured, or for a `noAi` project or sensitive request, Yoda falls back to Postgres
full-text and trigram matching on the title only, with no AI check, and labels the match "จับคู่จากชื่อเรื่อง" (title
match). Thai word breaking makes this weaker; it is a fallback, not the plan.

### 8.2 In the chat, before the request is sent (D8)

During intake, once the secretary knows the project and the gist, it runs the same search. When a **likely same**
open request or active work item exists, and the project is neither `noAi` nor restricted, it asks one more question
with buttons:

> ทีม IT มีคำขอที่คล้ายกันอยู่แล้ว: "บันทึกและแจ้งเตือนการแพ้ยาที่จุดคัดกรอง" (กำลังพิจารณา) ต้องการร่วมคำขอนั้นไหมครับ

- **ใช่ ร่วมคำขอนี้** makes the person a **co-requester** (`me_too`) of that request or work item. Their own words so far
  are attached as a comment, so nothing they said is lost.
- **ไม่ใช่ เรื่องของฉันต่างออกไป** continues the intake; the link is still recorded as `similar` for the triager.
- What the requester sees is only the **title the team wrote** and its plain state, never who asked, the description
  or comments. Titles of restricted requests and of sensitive defects are never shown.

![Joining a similar request in the chat, and My requests on a phone](screenshots/request-triage/phone.png)

## 9. Merge, consolidate and split

### 9.1 Merge several requests into one

From the list (select 2 or more, **รวมคำขอ**) or from a duplicate pair (**รวม**):

- Pick the **primary** request; it keeps its number. The oldest is preselected, so the first requester keeps the
  first number.
- The AI drafts a **consolidated title and summary** that names what each request adds ("ER also wants a warning before
  prescribing"). The triager edits it. Differences are kept in the text, not dropped.
- Every other request becomes `merged` with `merged_into_id`. **All their requesters become co-requesters** of the
  primary, all attachments and intake answers go with it, and their labels are combined.
- Priority becomes the highest of the merged requests unless the triager sets it.
- **Every requester is told** in their channel (web, LINE, Telegram, email): "คำขอของคุณถูกรวมกับคำขอที่คล้ายกันเป็น
  R-1031 เพื่อให้ทีมทำครั้งเดียว คุณจะได้รับความคืบหน้าทุกครั้ง".
- **Undo:** until the primary is converted, **แยกออก** on a merged request restores it with its own requesters.

![Merging three requests: the primary, the AI's consolidated summary, and everyone who will be told](screenshots/request-triage/merge.png)

### 9.2 Attach to work that already exists

A request that duplicates an **active work item** (found in §8 or picked by hand) is attached with **แนบเข้างาน**:

- Its requesters become co-requesters of the work item and are told it is already being worked on, with its current
  step in plain words.
- If the request adds something new, the triager chooses: **ข้อมูลเพิ่มเติม** (added as a comment on the item for the
  team, no change of scope), **ขอบเขตเพิ่ม** (sent back to the requirements step with the existing send-back, when the
  item is past it; or added to the requirement draft when it is not), or **เฟสใหม่** (a new phase on a phased item,
  through the phase plan a person confirms).
- A request that duplicates a **done** work item (last 90 days) is shown with it, so the triager can answer "this was
  delivered in 2.3" and close it as `rejected` with that reason, or reopen.

### 9.3 Split one request into several

**แยกคำขอ** on a request that asks for several things. The AI proposes the split ("3 asks: a field, a warning, a
report") from the summary. Each child is a new request with the parent's requesters, attachments and labels, and a
`split_from_id`. The parent becomes `split`; requesters see one line that says it was split, with its children.

### 9.4 Consolidate into one work item with phases

When several requests are one feature delivered in stages, **สร้างงาน → งานเดียวแบ่งหลายเฟส** creates one work item
and seeds its phase plan with one phase per request (titles from the requests). The phase plan is `proposed` and a
person confirms it, as in the existing development phases.

## 10. Converting to work

![Converting a request: one item, several, into an existing item, or one item with phases](screenshots/request-triage/convert.png)

**สร้างงาน** opens one dialog with four choices:

| Choice | Result |
|---|---|
| **งานใหม่ 1 งาน** | One work item. The default. |
| **แยกเป็นหลายงาน** | Several work items from one request (the AI proposes the split, §9.3), each linked to the request. |
| **เพิ่มเข้างานที่มีอยู่** | Attach to an active work item or one of its phases (§9.2). |
| **งานเดียวแบ่งหลายเฟส** | One work item with a proposed phase plan (§9.4). |

For each new work item the dialog shows, prefilled from triage:

- **Workflow:** the AI's choice (`suggestWorkflow`, as today) with its confidence; only workflows the project offers
  and that keep the request's policy floors are listed (`createWorkItem` checks them again).
- **Priority, owner, target date, stream, labels,** and the release it is planned for, if any.
- **Bulk convert:** select several `ready` requests and **สร้างงาน** makes one work item each, with each request's own
  suggestions; one dialog lists them with a workflow column to correct before confirming.

What triage does to the work item:

- The work item's `intake` is the request's summary (`WorkItemIntake`, as today), its `requester_id` is the primary
  requester, and the new `work_item_requesters` lists every co-requester (§12.3).
- **The intake step counts as done** (D15): when a PM or triager converts a request whose summary is complete, the
  workflow's `accept-intake` / `accept-bug` task is closed as accepted, recorded as "รับเรื่องจากการคัดแยก by …", and
  the item moves on. When the summary is not complete, the intake step stays, as today when AI intake is held. Tasks
  that need someone else (the system owner's `approve-access`, `approve-data-use`) are never skipped. The defect
  workflow's `triage-defect` is closed the same way when the defect was triaged in the inbox by a QC or PM.
- Converting is one transaction: the request becomes `converted`, the work item is created, and every requester is
  told **เริ่มงานแล้ว** with a link.

### When auto mode still skips triage

1. An **incident** confirmed by the person, on a fast-track workflow (unchanged, D7).
2. A **blocker or critical defect**, or one marked as blocking the tested item's release (D5).
3. In an **auto-assign** project, a request that passes every skip rule in §5.
4. A **PM's own** request when they choose **เริ่มงานเลย** (D2), and **branch import**.

Each still creates a request record (state `converted`, `converted_by: auto | person`), so the inbox's numbers and
duplicate search see everything.

## 11. Views, filters and bulk actions

**List (รายการ)** is the default: a dense table (request, category and labels, priority, requesters, age / SLA) with
the selected request in a side panel: the requester's confirmed words, the AI's suggestions with **ใช้ทั้งหมด**,
duplicates and similar items with **รวม** or **แนบเข้างาน**, requesters, and the decision buttons. Keyboard: `j/k`
to move, `a` to accept the AI's suggestions, `m` merge, `c` convert, `e` needs info, `d` defer.

**Board (บอร์ด)** has one column per state (ใหม่, กำลังพิจารณา, รอข้อมูลผู้ขอ, พร้อมสร้างงาน, เลื่อน/พักไว้).
Dragging a tile changes its state; dropping on **เลื่อน** asks for a date and reason, on **พร้อมสร้างงาน** confirms
the AI's suggestions.

![Board view](screenshots/request-triage/board.png)

**Matrix (เมทริกซ์)** places open requests in the impact × urgency grid (§7). Dragging a tile to another cell sets
both values; dashed tiles are unconfirmed AI suggestions.

**Filters:** project, state, category, labels, source (chat, LINE, Telegram, bot, Tester, meeting, discussion,
runner, GitLab, manual), priority, impact, urgency, requester or requester's unit, triager, age and SLA (late, due
soon), "possible duplicate", "AI suggestion not confirmed", stream, and free-text search (title, summary, number,
requester). **Saved views** per person, and PMs can share one with the project (for example "Tester defects this
week").

**Bulk actions** on a selection: set category or labels, set impact/urgency or priority, accept the AI's suggestions,
assign a triager, merge, convert, ask for information (one question to each requester), defer or park (one date and
reason), reject (one reason; the AI can draft the requester-facing wording), move to another project. Every bulk
action records one event per request, so each request's history stays complete.

**Header numbers:** waiting to triage, past the triage SLA, possible duplicates, waiting for requesters, average time
to triage over 30 days.

## 12. Requesters: what they see and how they are told

![My requests on the desktop: the request's states, the decide-by date and co-requesters](screenshots/request-triage/requester.png)

### 12.1 What they see (D10)

- **My requests** lists requests and work items together. Today's **ส่งเรื่องแล้ว** group becomes the request's
  plain state (§4.1).
- For a waiting request: the state, **"ทีมจะตัดสินใจภายใน {date}"** (from the triage SLA), the team contact (the
  project's triager or PM), the number of co-requesters (not their names), and **ถอนคำขอ** (withdraw).
- Not shown: priority, impact, labels, internal notes, the AI's suggestions, or other people's requests.
- **Rejected, deferred and parked** requests show the **reason written for the requester**. Each decision has two
  fields: the note to the team (internal, as today) and the reason to the requester (required for reject, defer and
  park). The AI can draft a polite reason in the team language from the internal note; the person edits it.

### 12.2 Asking the requester for more information

**ขอข้อมูลเพิ่ม** sends one or more questions. They arrive through the secretary in the requester's channel, one at a
time with answer buttons where possible, exactly like intake questions, and on **คำถามถึงฉัน**. The answers are added
to the request's summary as a new version, and the request returns to `triaging`. Reminders at 3 and 7 days; after 14
days without an answer the request is closed as `withdrawn` with a notice, and can be reopened by answering (D16).

### 12.3 Co-requesters after conversion

A new table `work_item_requesters` lists everyone linked to the work item. They all:

- see the work item on **My requests** with its progress, and get its requester notifications;
- may add comments and answer questions addressed to "the requesters".

Only the **primary requester** accepts the delivery (D9), as today; the others are told when it is accepted and can
say "ยังไม่ตรงกับที่ฉันต้องการ", which reaches the PM as a comment, not a rejection.

### 12.4 Notifications

Through the existing channels and preferences (web, email, LINE, Telegram), in the person's language: received (only
for sources other than chat, which already confirms), needs information, merged, split, deferred (and back on the
date), parked, rejected, converted. One message per event, batched into a daily summary when a person has more than
three in a day.

## 13. SLAs, aging and review

- **Triage SLA** per priority (D11), counted in business hours (a new department setting, default 08:30–16:30, Monday to
  Friday, Asia/Bangkok), skipping the `holidays` table. Defaults: urgent 2 hours, high 1 business day, normal 3 business days, low 5 business days. The
  PM can tighten them per project. "Triaged" means the request left `new`/`triaging` (needs info, ready, deferred,
  parked, rejected, merged or converted).
- A **breach** is recorded once (`request.sla_breached`) and sent to the project's triagers and PMs, by the same
  15-minute sweep as the step SLAs. `needs_info` pauses the clock.
- **Aging** badges: due soon (last 20 % of the SLA), late, and an age column; `ready` requests older than 30 days are
  flagged "พร้อมแต่ยังไม่เริ่ม" for the PM's capacity review.
- **Deferred** requests return to `new` on their date (at most 6 months ahead, D17), and the requester is told.
- **Parked** requests are listed in a **monthly digest** to the PM: keep, reject, or wake up.
- **Reports** (project and department): requests in and out per week, time to triage, SLA met, share converted /
  merged / rejected, top labels, and **AI agreement** per field (category, labels, impact, urgency, workflow,
  duplicate verdicts).

## 14. Design details

### 14.1 Data model

New tables (Drizzle, `apps/core/src/db/schema.ts`):

```ts
requests: {
  id uuid pk, number int unique            // R-1042: one department-wide sequence (D17)
  projectId uuid null → projects           // null = unassigned (no project matched)
  title text, summary text                 // the team-language title and summary people read
  workingText text null                    // the AI's English working copy (language settings 1.84)
  intake jsonb null                        // the IntakeSummary the requester confirmed (versioned, §12.2)
  source text                              // chat | line | telegram | bot | tester | discussion | meeting | agent | gitlab | manual | migrated
  sourceRef jsonb                          // { intakeSessionId | defect | topicActionId | agentTaskId | issue | proposalId }
  requestType text null                    // the category (§6), same shape as work_items.request_type
  labelIds uuid[]                          // → request_labels
  streamId uuid null → streams
  impact smallint null, urgency smallint null   // 1..3
  priority text                            // low | normal | high | urgent (from the matrix or overridden)
  priorityOverride boolean
  aiSuggestion jsonb null                  // { type, labelIds, newLabel, impact, urgency, workflow, streamId, confidence, reasons, model, at }
  state text                               // §4.1
  stateReason text null                    // to the requester (required for reject/defer/park)
  stateNote text null                      // internal
  deferUntil date null
  triagerId uuid null → people
  mergedIntoId uuid null → requests, splitFromId uuid null → requests
  restricted boolean, noAi boolean         // copied from the source (sensitive defect, noAi project, restricted)
  embedding vector(1024) null, embeddedAt timestamptz null
  dueAt timestamptz null                   // the triage SLA deadline; null while paused
  firstTriagedAt, convertedAt, createdBy, createdAt, updatedAt
}
request_requesters: { requestId, personId, role (original | merged | me_too | added), addedAt }   pk (requestId, personId)
request_links:      { id, requestId, targetKind (request | work_item), targetId, kind (possible_duplicate | similar | merged | split | converted | attached), score real null, aiVerdict text null, reason text null, dismissedBy, createdAt }
request_labels:     { id, projectId null (= department), name jsonb {th,en}, color, archived, createdBy }
work_item_requesters: { workItemId, personId, role (primary | co), fromRequestId }
```

Changes to existing tables:

- `projects.triage jsonb`: `{ enabled, alwaysReview: string[] (categories), maxWaiting: int|null, sla: {urgent, high, normal, low} (minutes, business), triagerIds: uuid[] }`.
- `work_items.labels uuid[]`, `work_items.request_id uuid null` (the request it came from), and
  `work_items.embedding vector(1024) null` for duplicate search.
- `events.request_id uuid null` for `request.*` events (`request.filed`, `request.suggested`, `request.state_changed`,
  `request.merged`, `request.split`, `request.converted`, `request.sla_breached`, …), so the existing timeline, audit and
  reports code reads them.
- `GuardReason` gains `possible_duplicate`, `triage_category`, `triage_capacity`.
- `ProposalKind` keeps `create_work_item` for projects with triage off; with triage on, no new ones are created.
- An HNSW index on `requests.embedding` and on `work_items.embedding` (as on `knowledge_chunks`).

`requests` is not append-only; every change is an event, as for work items.

### 14.2 Code

- A new `apps/core/src/requests/` module: `service.ts` (file, update, state changes, merge, split, convert),
  `suggest.ts` (the AI suggestion job), `similar.ts` (embedding, search, the AI check), `sla.ts` (the sweep),
  `queries.ts` (the inbox, My requests), `routes/requests.ts`.
- One entry point, `fileRequest(ctx, me, input, opts)`, called by every source in §4.3 where `createWorkItem` or
  `createProposal('create_work_item')` is called today. It applies §5 and either returns the request or converts it at
  once, so the skip logic lives in one place.
- `convertRequest` calls `createWorkItem` unchanged (policy floors, workflow offered, repos), then closes the intake
  step (D15) through the engine's normal accept path, so events and notifications are the usual ones.
- The secretary gets two tools: `find_similar_requests` (used during intake, §8.2) and `join_request` (adds the person
  as a co-requester after they pressed the button). Both see only what the person may see.
- Portal: `pages/inbox/index.vue` (cross-project), a **คำขอ** tab in `pages/projects/[id]/index.vue`, shared
  components `RequestList`, `RequestBoard`, `RequestMatrix`, `RequestPanel`, `MergeDialog`, `ConvertDialog`, and
  changes to `pages/requests/` (My requests) for the new states. Built with Vuetify and the design-refresh tokens;
  Thai and English strings in `i18n/`.

### 14.3 Permissions

| Action | Requester | Project member | Triager (D4) | PM / admin |
|---|---|---|---|---|
| See own requests; withdraw; answer questions | ✓ | ✓ | ✓ | ✓ |
| See the project's inbox (read, to find duplicates); team notes are for triagers | – | ✓ (not the shared space's) | ✓ | ✓ |
| File a request in any active project | ✓ | ✓ | ✓ | ✓ |
| Join (me-too) a request | via chat (§8.2) | ✓ | ✓ | ✓ |
| Set category, labels, impact, urgency; ask for information; merge; split; mark ready | – | – | ✓ | ✓ |
| Convert to work; reject; defer; park; override priority; move to another project | – | – | D4 | ✓ |
| Edit labels and triage settings | – | – | – | ✓ (department labels: admin) |

- **Restricted** requests (access to patient data, sensitive defects) are visible only to the project's PMs, its
  triagers and the requester, never in another project's duplicate search, and never shown to a requester in §8.2.
- **Moving a request between projects** needs triage rights in both, or an admin. Its requesters are told the new
  project's name only.
- **Unassigned** requests (no project matched, held in the shared space's inbox, including those the 1.90 migration
  moves) are read and triaged only by administrators, the shared space's PMs and BAs, and the PM of any project, as
  the project-less proposals were before (D11; security review of #175, B1). Every staff member is a member of the
  shared space, so membership alone grants nothing here: other staff get 404, and the shared space's timeline leaves
  those requests' events out for them. The requester still sees their own on My requests. Creating work directly in
  the shared space stays open to every staff member (D2 applies to projects); only its inbox is restricted.

### 14.4 Migration of open requests

One migration and a one-off job, both idempotent:

1. Every **pending `create_work_item` proposal** becomes a request (`source: migrated`, the payload's title,
   description, intake, attachments, request type, workflow choice, `onBehalfOf` as the original requester, and
   `sourceRef.proposalId`). The proposal is marked `superseded` with note "moved to the request inbox". Its age is
   kept (`createdAt`), so SLAs start honestly; breaches from before the migration are not notified.
2. **Rejected proposals of the last 30 days** become `rejected` requests, so My requests keeps showing them for the
   rest of their 30 days.
3. **Topic actions** of kind `work_item` still `proposed` stay as they are; when confirmed after the migration they file
   a request (§4.3).
4. **Work items still in their intake step** (the `accept-intake` task open) are not moved back; they are already
   work. They are embedded so duplicates of them are found.
5. A background job **embeds** the migrated requests and the active work items and work items done in the last 90 days
   (in batches, within the AI budget), then runs duplicate detection once on the migrated requests.
6. **Triage is turned on** per project as decided in D1. Projects that stay off keep today's behaviour exactly.

### 14.5 AI cost

Prices from `ai/prices.json` (Haiku 5.5: $0.10 / $0.50 per million tokens in / out; the embedding model: $0.02 per
million). The exact figures depend on the models the department configured.

| Call | When | Tokens (about) | Cost per request |
|---|---|---|---|
| Suggestions for a chat request | Folded into the intake summary call that already runs (adds impact, labels, stream, English working text) | +400 in, +250 out | ≈ $0.0002 |
| Suggestions for other sources (Tester, meetings, runner, GitLab, manual) | Once when filed, fast model | 2,000 in, 400 out | ≈ $0.0004 |
| Embedding | Once when filed or edited | 500 | ≈ $0.00001 |
| Duplicate check | Only when a candidate scores ≥ 0.78 (expected 20–40 % of requests) | 3,000 in, 300 out | ≈ $0.0005 |
| Me-too search in the chat | Once per intake, embedding only | 300 | ≈ $0.00001 |
| Merge summary, split proposal, requester-facing reason | On demand, draft model (Sonnet-class) | 3,000 in, 600 out | ≈ $0.012 each |
| One-off backfill | 2,000 work items | 1M | ≈ $0.02 |

At 300 requests a month, the automatic calls cost well under $1 a month; the on-demand drafts are the main cost and
follow how often people press the buttons. All calls go through the gateway, so the project's AI budget, the
80 % guard, `noAi` and restricted handling apply unchanged.

## 15. Phases

| Phase | Scope | Replaces |
|---|---|---|
| **A. The inbox** | `requests` and related tables, `fileRequest` from every source in §4.3, the project setting (§5) with today's gates as skip rules, the list view and panel, convert one (new item, existing item), needs info, defer, park, reject with two reasons, withdraw, My requests states, intake step closed by triage (D15), migration (§14.4) | `create_work_item` proposals |
| **B. AI triage** | Category, labels (department and project), impact × urgency, AI suggestions and agreement tracking, embeddings and the duplicate search with the AI check, me-too in the chat, the matrix view, new skip rules `possible_duplicate`, `triage_category`, `triage_capacity` | – |
| **C. Consolidate** | Merge and undo, split, co-requesters on work items (`work_item_requesters`), convert many / into phases, the board view, bulk actions, the cross-project `/inbox`, GitLab bulk import to the inbox, saved views | – |
| **D. Service levels** | Triage SLAs with business hours and holidays, breach notices, aging badges, the deferred wake-up, the parked digest, the daily summary for requesters, reports | – |

**Changes to phase A while it was built (2026-12-16):**

- **Yoda Tester defects stay direct in phase A** (the coordinator's answer on D5). Every defect still becomes a work
  item at once, as today, and is recorded as a converted request with source `tester`, so reports and later merges
  see it. Defects are keyed by work item throughout Yoda Tester's contract, so the inbox for minor and major defects
  moves to **phase C**, together with an extension update. That update must keep working with older Yoda servers
  (an extension talking to a server without the inbox files defects as today).
- **The deferred request returns on its date** in phase A: a daily job puts a deferred request whose date has come
  back in the inbox as *triaging* and tells the triagers. Without it, *Defer until* would only be a label. Phase D
  keeps the rest of the wake-up (reminders to the requester, the parked digest).

Each phase is a release on its own, with the usual guides (`docs/guides/staff.md`, `requester.md` and the Thai
versions) updated in the same release. Phase A alone already answers the request "nothing becomes work before it is
triaged"; B and C make triage fast; D keeps it honest.

## 16. Decisions for the owner

**Decided 2026-12-16: the recommended option of every row (D1–D17), as written.** D5 is applied in two steps: in phase A
every Tester defect stays direct and is recorded as a converted request; option (a)'s inbox for minor and major
defects ships in phase C with the extension update (§15).

| # | Decision | Options | Recommended (approved) |
|---|---|---|---|
| D1 | Triage on by default? | (a) on for every project after migration; (b) on only for new projects; (c) off until a PM turns it on | **(a)**: the request is "nothing becomes work until triaged". Auto-assign projects keep moving because the AI triages within the rules. |
| D2 | Staff filing work in their own project | (a) PMs (and admins) may start work at once (**เริ่มงานเลย**), other members file requests; (b) everyone files requests; (c) staff create directly as today | **(a)**: a PM starting work is triage; others still go through the inbox. |
| D3 | Priority scale | (a) impact × urgency 3×3 giving the 4 existing priorities, MoSCoW as optional release labels; (b) MoSCoW only; (c) a 1–5 score | **(a)** |
| D4 | Who triages | (a) PM and admin decide; BA (and QC for defects) may triage: categorize, label, merge, split, ask, mark ready, but not convert or reject; (b) PM only; (c) any member | **(a)** with the PM able to name extra triagers per project |
| D5 | Yoda Tester defects | (a) inbox, except blocker / critical / blocks-release, which start at once; (b) all direct as today; (c) all through the inbox | **(a)** |
| D6 | Discussion and meeting actions | (a) a confirmed action files a request; a PM confirming may choose **สร้างงานเลย**; (b) always a request; (c) direct as today | **(a)** |
| D7 | Incidents | (a) start at once as today and record a converted request so later reports merge into it; (b) through the inbox with a 15-minute SLA | **(a)** |
| D8 | Me-too in the chat | (a) offer to join a likely-same request, showing only the team's title and state, never in `noAi` or restricted projects; (b) only tell the triager; (c) off | **(a)** |
| D9 | Accepting the delivery with co-requesters | (a) the primary requester accepts; others are told and can comment; (b) every requester must accept; (c) any one of them | **(a)** |
| D10 | What requesters see | (a) state, decide-by date, reason, co-requester count; no priority; (b) also the priority | **(a)**: priority invites negotiation the team cannot run in a chat |
| D11 | Triage SLA defaults and unassigned requests | (a) urgent 2 h, high 1 day, normal 3 days, low 5 days (business), PMs may tighten; unassigned requests to admins and shared-space PMs (read and triaged by admins, shared-space PMs and BAs, and project PMs only: B1); (b) no SLA | **(a)** |
| D12 | GitLab / GitHub issues | (a) single import stays direct; add bulk **import to inbox**; (b) a webhook files every new issue as a request; (c) as today | **(a)**: (b) can come later per repository |
| D13 | Auto-assign skip rules | (a) today's intake and workflow gates plus no duplicate, not an "always review" category, under the waiting cap, budget guard; (b) today's gates only | **(a)** |
| D14 | Labels | (a) department labels (admin) and project labels (PM); the AI picks only existing ones and suggests new ones apart; (b) project labels only; (c) free tags | **(a)** |
| D15 | The workflow's intake step after triage | (a) closed as accepted by the triage when the summary is complete; owner approvals still run; (b) kept as a second approval | **(a)** |
| D16 | Requests waiting for the requester | (a) reminders at 3 and 7 days, closed as withdrawn at 14 days, reopened by answering; (b) wait forever | **(a)** |
| D17 | Numbering and limits | (a) one department-wide `R-` sequence; defer at most 6 months ahead; reject reopenable for 30 days; (b) per-project sequences | **(a)**: requests move between projects, so a per-project number would change |

## 17. Out of scope

- Email as an intake channel (no inbound email today); when it comes, it files requests like the others.
- Voting or public request boards: requesters never see other people's requests except through me-too.
- Capacity planning and scheduling of `ready` requests into releases beyond the release label; the release train
  planning covers that.
- Changing how work items, phases or workflows run after conversion.

## 18. Related

- `docs/design/requirements-workspace.md` (PR #173): the BA's workspace starts from the work item that triage creates;
  the request's summary and the merged requesters' words are its first input.
- `docs/design/workflow-customization-proposal.md` (request types, policy floors, D3 workflow choice).
- `docs/design/large-project-proposal.md` (streams, releases, send-back) and `phase-coordinator-proposal.md`.
- `docs/design/language-settings.md` (working, team and commit languages).
