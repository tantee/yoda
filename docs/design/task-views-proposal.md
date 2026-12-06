# Task views: a page made for each kind of task, with the text box as fallback (proposal)

Status: **approved 2026-12-06**: the owner approved every §10 recommendation (D1–D13) as written. Phase A shipped in
1.51.0, phase B (the AI task brief) in 1.54.0 and phase C (the remaining pages and the workflow editor's task page
section) in 1.55.0, and phase D (ทำได้ดี, my progress, optional badges, learning tips and the drafter returning view
JSON, §7.3) in 1.56.0. Tips are tagged with a `#tip-<view>` hashtag in a knowledge entry's title or body. The mockup pages used for the screenshots are dev-only (`nuxt dev`) and are not in production
builds. Main was at 1.47.2 when it was written.

Owner request: "In each working step, showing a plain textbox to respond doesn't make the job fun and doesn't
motivate low-skill juniors. Can we design a dedicated display for each task (may use AI to create a presentation),
with text and a box as fallback?"

Inputs read: `apps/portal/app/pages/todo/[id].vue` (today's task page), `packages/shared/src/work.ts` (`TemplateTask`,
`TaskResult`, `TaskInput`, `TaskWithContext`), the thirteen built-in workflows in `apps/core/src/workflow/templates/`,
`apps/core/src/routes/work.ts` (submit), `apps/core/src/ai/gateway.ts` (budgets, `no_ai`), `apps/core/src/releases/changelog.ts`
and `defects/ai-view.ts` (restricted and sensitive items), the portal design refresh (`portal-design-refresh.md`),
the workflow customization proposal (`workflow-customization-proposal.md`) and the agent tasks proposal.

## 1. Summary

- Every task page gets the same **frame**: a progress strip with the one **next action**, a **บรีฟงาน** (briefing)
  that explains what to do, why and when it is done, a **เกณฑ์ตรวจรับ** checklist, a **ตัวอย่างคำตอบที่ดี** card for
  juniors, and an **ถาม AI** panel that only knows this task.
- Inside the frame, the work area is a **view made for the kind of task**: confirm chips for intake, user stories
  for requirements, choice cards for questions, sections and screen mockups for design, a table for test cases, a
  file summary and comments-to-AI for code review, pass/fail rows with Yoda Tester evidence for testing, an evidence
  and risk summary for approvals, a timed runbook for deploys, and a delivery summary for acceptance.
- **The text box never goes away.** Every view has a **แบบฟอร์ม / ข้อความ** switch. A template with no view, an old
  result, a project without AI or a person who prefers typing all get today's page, framed.
- The form **composes the same result as today**: `result.text` (markdown, written from the form), the attachments,
  and a new `result.data` (the structured fields). Runners, the AI drafter and the inputs wiring keep reading
  `text`; later tasks can also read `data` (test cases from acceptance criteria, testing from test cases).
- The briefing is **AI-prepared, cached and refreshed when its inputs change**. It is structured data drawn by our
  own components (cards, numbered steps, facts with their sources, link cards), never AI-written HTML. Without AI
  (a `noAi` project, a restricted item, budget spent, the call failed) the same layout is filled from the template
  and the inputs directly.
- Motivation stays light and professional: a clear next action and progress, **ทำได้ดี** from reviewers and
  **ขอบคุณทีม** from requesters, a private "this month" card, and tips linked to knowledge. Badges and streaks exist
  only behind an admin switch that is **off by default**, and are never ranked or reported.
- **Four phases** (§9). Phase A builds the frame, the result mapping and the four views used most by juniors and
  requesters; the AI briefing comes in B.

## 2. What the page is today

The task page (`pages/todo/[id].vue`) shows, top to bottom: the header, the template's instructions as one
pre-wrapped text block, each input ("จากขั้นก่อนหน้า") as a card of rendered markdown, and a card with one
`v-textarea`, an attach button and Submit (or Approve / Request changes for review and approval tasks). The side
column has the work item, the assignee and the dates.

That works for an experienced person who already knows what a "clarify requirements" task expects. For a junior it
leaves three gaps:

1. **What does good look like?** The instructions are one paragraph written for every project; there is no example,
   no checklist and no idea when the work is "done".
2. **Where are the facts?** They are spread over two to five inputs of long markdown, the request, the chat and the
   project's knowledge. The junior reads all of it or asks someone.
3. **What do I type?** An empty text box gives no structure, so results vary, and the next person (and the AI) has
   to read prose to find, for example, the acceptance criteria.

## 3. The task page

![Task page, desktop](screenshots/task-views/overview-desktop.png)

<details><summary>Phone (390 px)</summary>

![Task page, phone](screenshots/task-views/overview-mobile.png)

</details>

### 3.1 Header and progress

- The header keeps today's chips (state, type, priority) and adds the **view's name** (e.g. "ข้อกำหนด (user stories)")
  so people learn the vocabulary. The meta line links the work item and shows project, assignee and due date.
- **ขั้นของงาน**: the work item's step track with names (the existing `StepTrack`, `showNames`), so the person sees
  where their task sits in the whole job.
- **งานนี้**: a ring with the checklist count ("ครบ 3 จาก 5 ข้อ").
- **ขั้นต่อไป**: one sentence, always present, saying what to do now ("เขียนเกณฑ์ยอมรับของเรื่องที่ 3 'ยกเลิกนัด' ให้ครบ
  แล้วกดส่ง…"). It comes from the first unmet checklist item and the view (no AI needed); the AI briefing may phrase it
  better when it is on.

### 3.2 บรีฟงาน (the briefing)

A card with an indigo top edge (the AI colour from the design refresh) or a grey one when it was made without AI:

| Part | Content | Without AI it is filled from |
|---|---|---|
| **ทำอะไร** | One or two sentences: the task in this item's words | The template's instructions |
| **ทำไม** | Why the work item exists, why this task matters | The work item's description (first paragraph) |
| **เสร็จเมื่อ** | The done-when, in one sentence | The checklist |
| **ทำอย่างไร** | Three to five numbered steps | The view's default steps |
| **ข้อมูลสำคัญ** | Three to six facts, each with its **source tag** (คำขอ, คำตอบผู้ขอ ข้อ 2, ความรู้โครงการ, นโยบายข้อมูล) | The inputs' titles and authors |
| **เปิดดู** | Link cards: earlier results, attachments, MRs, screens, knowledge entries | The same, without the AI's ordering |

The meta line says what it was built from and when ("สรุปจาก 4 แหล่ง … อัปเดต 10:42 · ข้อมูลเปลี่ยนจะสรุปใหม่ให้เอง"), and a
refresh button asks for a new one. In the views other than the overview the briefing is folded to its three tiles
with "ดูวิธีทำ ข้อมูลสำคัญ และลิงก์" to open it; a person who has seen it once gets it folded after that.

The raw inputs are still one click away (every link card opens the full markdown, as today), so the briefing never
hides anything.

### 3.3 The work area

A card with a blue top edge, titled **ผลงานของคุณ** (requesters: **คำตอบของคุณ**), holding the view (§4) and the
**แบบฟอร์ม / ข้อความ** switch. The footer shows the autosave time and the task's actions (Submit; Approve and Request
changes; a view's own actions such as "ส่งความเห็นให้ AI แก้"). Drafts save on the server as the person types (§7.4),
so a phone and a desktop see the same draft.

### 3.4 Side column

- **ถาม AI**: a short chat that only knows this task: its briefing sources, inputs, the work item and the project's
  knowledge, read-only. It offers two or three questions for the view ("เรื่องไหนยังขาดเกณฑ์ยอมรับ", "ช่วยร่างเกณฑ์ของ
  'ยกเลิกนัด'") and shows the source of each answer. It reuses the chat assistant (with the lookup-first prompts of
  1.47.1) given the task as its scope; a question that needs the code or a long investigation is handed to the
  existing agent task panel below the page. On a phone it is a floating **ถาม AI** button that opens a sheet. It is
  hidden for `noAi` projects and restricted items.
- **เกณฑ์ตรวจรับ**: the done-when checklist. Items the view can check itself are ticked by the form and tagged
  "ตรวจจากแบบฟอร์ม"; items from the template are ticked by hand. Unmet items warn on submit, they do not block (D7).
- **ตัวอย่างคำตอบที่ดี**: a short good example, two or three tips and a "อ่านเพิ่ม" link to a knowledge entry. Examples
  come from the view's defaults, overridden by the template or by a department knowledge entry (§6.4).

## 4. The views

Eleven views, a fixed set in the portal (D2). Each one is a form that composes `result.text` and `result.data`
(§7). The table says which built-in tasks use each one by default (§7.3).

| View | Key | Built-in tasks |
|---|---|---|
| ข้อความ (today's box) | `text` | anything without a better view: `do-task`, `grant-access`, `run-query`, `restore-service`, `findings`, … |
| รับเรื่อง | `intake` | `accept-intake`, `accept-bug`, `triage-defect`, `acknowledge` |
| ข้อกำหนด | `requirements` | `clarify-requirements` (and the AI's `draft-requirements` result) |
| ถาม-ตอบ | `questions` | `answer-questions` (requester) |
| การออกแบบ | `design` | `review-feasibility`, `approve-design` (and `draft-design`'s result) |
| กรณีทดสอบ | `test-cases` | the AI's `draft-tests` result, edited by a person when a template adds that task |
| ตรวจโค้ด | `code-review` | `review-code`, `review-fix` |
| ทดสอบ / UAT | `verify` | `verify`, `uat`, `requester-check`, `retest`, `smoke-check`, `confirm-restored` |
| อนุมัติ | `approval` | `approve-*`, `signoff-scope`, `confirm-tested`, `pm-review`, `close-*` |
| นำขึ้นระบบ | `deploy` | `deploy-production`, `infra-change` (alongside its gate) |
| ส่งมอบ / ตรวจรับ | `acceptance` | `accept-delivery`, `confirm-access`, `confirm-effect` (requester) |

### 4.1 รับเรื่อง (intake)

![Intake](screenshots/task-views/intake-desktop.png)

The requester's own words first (from the chat, linked), then the secretary's summary as **chips** (type, system,
requester, urgency, users, wanted-by). Each chip opens a small editor; a chip the secretary could not fill is dashed
amber. The workflow the AI chose is shown with its confidence and reason and a **เปลี่ยน** button (the existing
switch dialog). "ข้อมูลที่ยังขาด" lists the gaps as checkboxes; the ticked ones go to the requester as questions
with the decision. Actions: **รับเรื่อง**, **ขอข้อมูลเพิ่ม**, **ไม่รับ…** (reason required).

### 4.2 ข้อกำหนด (requirements)

Shown in §3. User stories as cards with the three parts (ในฐานะ / ฉันต้องการ / เพื่อ), each with its acceptance
criteria (`AC-1.1`…) underneath; criteria the AI drafted keep an "AI ร่าง" tag until a person edits them. A story
with fewer than two criteria is outlined amber. Below: **ไม่อยู่ในขอบเขต** and **คำถามค้าง** (each with "ถามผู้ขอ",
which raises a question to the requester's task or a discussion). Toolbar: add a story, **AI ช่วยร่างเกณฑ์ที่ขาด**.

### 4.3 ถาม-ตอบ (answer questions, requester)

![Questions, phone](screenshots/task-views/questions-mobile.png)

One card per question with large **choice buttons** (44 px on phones), a free-text answer, and **ไม่แน่ใจ
ให้ทีมตัดสิน**. A question may carry "ทำไมถามข้อนี้". A progress bar counts answers. The questions come from the
earlier task's `data.openQuestions` (requirements) with the choices the AI suggested; when the earlier result has
only text, the AI splits it into questions once (or, without AI, the requester sees the text and one box, as today).

### 4.4 การออกแบบ (design)

![Design](screenshots/task-views/design-desktop.png)

The design by section (ภาพรวม, หน้าจอ, ข้อมูล, API และระบบที่เชื่อม, ความเสี่ยง) with a section list that shows each
one's verdict. **หน้าจอ** is a gallery of screen mockups: attached images, or drawn by the AI when a runner with that
ability exists (phase C; the gallery works with attachments alone). Diagrams are drawn by our own SVG component from
a small node-and-edge spec (at most about ten boxes) that the AI or a person writes; no AI-made images in phase A or
B. Each section gets **ทำได้ / มีความเห็น / ทำไม่ได้** and a comment.

### 4.5 กรณีทดสอบ (test cases)

![Test cases](screenshots/task-views/test-cases-desktop.png)

A table: รหัส, กรณีทดสอบ, ขั้นตอน, ผลที่คาดหวัง, ความสำคัญ, เกณฑ์. Above it, the **coverage** of the acceptance criteria
from the requirements' `data` (a missing one is amber, "ขาด AC-3.2"). **AI ร่างกรณีให้เกณฑ์ที่ขาด**, add, import CSV. On
a phone each case is a card (the mockup shows the desktop table scrolling).

### 4.6 ตรวจโค้ด (code review)

![Code review](screenshots/task-views/code-review-desktop.png)

The MR with pipeline and test counts; **เปลี่ยนอะไรบ้าง**: one line per file in plain words (AI summary from the diff,
cached with the briefing), with the AI's flags ("บรรทัด 88 ล็อกมี HN ผู้ป่วย"). **ความเห็นที่จะส่งให้ AI แก้**: comments
tied to a file and line. **ส่งความเห็นให้ AI แก้ (n)** sends them back as the change request (the existing request
changes path, so the AI implementer picks them up as feedback); **อนุมัติ** approves. The checklist (ตรงกับแบบระบบ,
มีเทสต์, ไม่มีข้อมูลผู้ป่วยในล็อก, pipeline ผ่าน) is in the side column.

### 4.7 ทดสอบ / UAT (verify)

![Verify](screenshots/task-views/verify-desktop.png)

The test cases from the earlier task's `data` (or the template's checklist when there are none), each a row with
**ผ่าน / ไม่ผ่าน / ข้าม**, a note, and its evidence. The current case is highlighted with its steps and expected result.
When Yoda Tester is connected, the screenshots and console it records attach to the row being tested; a failing row
offers **แจ้งข้อบกพร่อง** (the existing defect flow, linked back). The same view, worded for requesters, is UAT.

### 4.8 อนุมัติ (approval)

![Approval](screenshots/task-views/approval-desktop.png)

**คุณกำลังอนุมัติ** in one dark block (what, which MRs, when, by whom), four **evidence tiles** (tests, UAT, blocking
defects, rollback plan) read from earlier results and the defect list, then the **risks** (AI-gathered, each with
its mitigation, confirmed by the approver). **อนุมัติ** is one click. **ไม่อนุมัติ…** asks for a reason: one of the
reason chips plus text. Policy-floor approvals keep their rules (the AI never completes one; held by blocking defects).

### 4.9 นำขึ้นระบบ (deploy / release)

![Deploy](screenshots/task-views/deploy-desktop.png)

Whether now is inside the approved window, then the runbook as a **timed checklist** (each tick records the time
and the person), and link cards (pipeline, release notes, rollback plan, the project's runbook from knowledge). The
runbook comes from the template's checklist, the project's knowledge entry for deploys, or the AI briefing.
**ถอยกลับ…** records a rollback with a reason.

### 4.10 ส่งมอบ / ตรวจรับ (acceptance, requester)

![Acceptance](screenshots/task-views/close-desktop.png)

What was delivered in the requester's words ("ผู้ป่วยนัดคลินิกอายุรกรรมผ่าน LINE ได้แล้ว"), **ได้อะไรบ้าง** (one tick
per story, with what is not included as agreed), **ลองใช้งาน** (steps and a guide), and **ขอบคุณทีม**: optional thanks
to the people who worked on it, with a message. **รับงาน** / **ยังไม่ได้…** (reason) as today.

### 4.11 Fallback: no AI, or the text box

![Fallback](screenshots/task-views/fallback-desktop.png)

A `noAi` project: the briefing is grey, tagged "ไม่ใช้ AI", built from the template and the inputs; there is no ถาม AI.
The person chose **ข้อความ**: the box is today's box, with attachments. Text typed here is kept even when the person
switches back to the form (§7.2).

## 5. The AI briefing

### 5.1 What it is

A JSON object, validated by a shared zod schema and drawn by the frame:

```ts
TaskBriefing = {
  what: string, why: string, doneWhen: string,     // one or two sentences each
  how: string[],                                    // 3–5 steps
  facts: { text: string, source: SourceRef }[],     // 3–6, each must cite a source it was given
  links: SourceRef[],                               // ordered: most useful first
  next?: string,                                    // a better wording of the next action
  questions?: string[],                             // suggestions for the ถาม AI panel
  diagram?: { nodes: …, edges: … }                  // optional, small, drawn by our SVG component
}
```

`SourceRef` points at something Yoda already has (an input task, an attachment, the request, a knowledge entry, an
MR, a test environment). A fact whose source is not in the list the AI was given is dropped, so the briefing can
only restate what Yoda knows. No AI-written HTML, markdown layout or images reach the page (D8).

### 5.2 When it is made and refreshed

- Made the **first time a person opens** the task (D4). The page shows the plain briefing at once and swaps in the
  AI one when it arrives (a few seconds; a "กำลังสรุป…" chip meanwhile). Tasks nobody opens (skipped, done by AI)
  cost nothing.
- Cached in a `task_briefings` row keyed by task and an **inputs hash**: the input tasks' results and attachments,
  the work item's title and description, the task's feedback (a send-back), and the knowledge entries it cited.
- **Refreshed when the hash changes** and someone opens the task again, or on the refresh button. At most three
  refreshes per task per day; after that the last one stays, marked with its time.

### 5.3 Cost and budget

- One call per opened task per change of inputs, on the **light model** the drafter already uses for short work
  (input around 4–8 k tokens after trimming, output under 1 k). That is a small fraction of a draft or a runner
  run; phase B measures it per workflow and shows it on the AI usage page as "บรีฟงาน".
- It is charged to the project's AI budget like every other call. When the project or department budget is spent
  (`budget_exceeded`), the page uses the plain briefing; the work never waits on the briefing.

### 5.4 noAi and sensitive items

- `noAi` project: never a call; plain briefing; no ถาม AI; no AI summaries in the views (code review shows the file
  list without notes).
- **Restricted items** (the patient-data and access workflows that the changelog already treats as restricted) and
  **sensitive defects**: plain briefing by default (D6). An admin may allow the AI briefing for them later; it is
  not part of this proposal.
- The briefing prompt follows the same rules as the drafter: only this project's data, no data from other projects,
  the department's data policy (e.g. never quote a diagnosis) in the system prompt.

### 5.5 Without AI

The plain briefing (§3.2 table) is built by a pure function in `@yoda/shared` from the template task, the view and
the inputs, so it is tested and always available, and the AI briefing is only an improvement on it.

## 6. Motivation for juniors

The tone is a professional tool, not a game. Everything here is about knowing what to do and seeing that the work
mattered.

![Done, with feedback](screenshots/task-views/done-desktop.png)

### 6.1 Clear next action and progress

The **ขั้นต่อไป** line (§3.1), the checklist ring, the step track, and after submitting, **งานถัดไปของคุณ** with a
"เริ่มงานถัดไป" button, so nobody has to go back to the list to find out what is next.

### 6.2 "ทำได้ดี" from reviewers

Review and approval tasks get an optional **ทำได้ดี** toggle on approve, with tags for what was good (from the view:
"เกณฑ์ทดสอบได้", "ขอบเขตชัด", …) and a note. It is stored as a kudos on the reviewed task (who gave it, tags, note) and
shown on that task's done page, in the person's notifications and on their own "this month" card. Requesters can
do the same with **ขอบคุณทีม** at acceptance (§4.10). A send-back stays as today (a reason, required), and the
reviewer is offered a tip to link (§6.4).

### 6.3 A private "this month" card

Tasks done, accepted the first time, and ทำได้ดี received, **visible only to the person** (D9). No leaderboard, no
comparison with others, not on the status or PM pages, not in any report.

### 6.4 Learning tips

The "ตัวอย่างคำตอบที่ดี" card and the "เรียนรู้ต่อ" card after a send-back link to **knowledge entries** (department or
project) tagged for the view. Departments write these once ("แนวทางเขียน user story ของฝ่าย"); the view ships with a
short default so the card is never empty.

### 6.5 Badges and streaks: off by default

A switch in settings (display), **off by default** (D10). When on: a few badges for craft, not volume ("ครั้งแรกที่
เขียนเกณฑ์ยอมรับครบ", "10 งานผ่านครั้งแรก"), shown only to the person, with the same rule as §6.3. Fun mode (the existing
cosmetic switch) is not tied to this.

## 7. How results map to today's task result

### 7.1 The result

```ts
TaskResult = {
  text: string,                 // as today: markdown, max 50 000
  decision?: 'approve' | 'changes',
  attachmentIds: uuid[],
  confidence?, missing?, tests?,
  data?: {                      // new, optional
    view: TaskViewKey,          // 'requirements', 'verify', …
    version: number,            // the view's schema version
    …                           // the view's fields, validated by its zod schema; max 64 KB
  },
  kudos?: { tags: string[], note?: string }   // on review/approval results (§6.2)
}
```

`data` is optional, so every existing result, runner, test and API client is unchanged. A result whose `data` has
an unknown view or version is shown as its `text`.

### 7.2 Text is always written

On submit, the portal (and core, again, to be safe) writes `text` from `data` with a shared pure function per view
(`viewText.requirements(data, locale)`, …), then appends whatever the person typed in the **ข้อความ** tab under a
heading. So:

- runners, the AI drafter, discussions, the chat secretary and `TaskInput.result.text` read exactly what they read
  today, now in a predictable shape;
- the **submit preview** shows both before sending:

![Submit preview](screenshots/task-views/submit-desktop.png)

### 7.3 Inputs wiring and prefill

- `TaskInput` already carries the earlier tasks' `result`; it now carries `data` too. A view may **prefill** from an
  input's `data`: test cases from the requirements' criteria, verify rows from the test cases, approval evidence
  from verify, acceptance "ได้อะไรบ้าง" from the requirements' stories.
- The AI drafter, for a `draft-text` task whose dependents use a view, is asked for the view's JSON and the text
  together (phase C). If the JSON does not validate, the draft is text only and the view starts empty with the
  text shown beside it, as today.
- Agent and runner results stay text; a view may still offer "แยกเป็นรายการด้วย AI" once.

### 7.4 Drafts

A `task_drafts` row per task (the assignee's draft: `data`, extra text, attachment ids, updated at), saved a second
after typing stops. It replaces the in-page `text` ref, survives reloads and devices, and is deleted on submit.

### 7.5 Templates name a view

![Workflow editor](screenshots/task-views/editor-desktop.png)

`TemplateTask` gets four optional fields, edited in the workflow editor's new **มุมมองงาน** tab:

| Field | Meaning |
|---|---|
| `view` | The view key. Absent: inferred from the task's key and type (the §4 table), else `text` (D3) |
| `briefing` | `false` turns the AI briefing off for this task (the plain one stays) |
| `checklist` | Up to ten extra done-when items (localized), ticked by hand; the view's own items are locked |
| `example` | A knowledge entry key (or a short localized text) for the ตัวอย่างคำตอบที่ดี card |

Validation: a view must fit the task (an `approval` view on an approval task; `questions` and `acceptance` on
requester tasks; no view on AI tasks), and JSON import and export carry the fields. Built-in templates get explicit
`view` fields in the same release, so inference only serves older department copies.

## 8. Mockups

All screenshots are real portal pages rendered with the portal's own theme, rail and components, from sample data.
They live at `/_mockups/task-views/<view>` and exist only under `nuxt dev` (a page registered by a dev-only module in
`apps/portal/nuxt.config.ts`; no sign-in and no calls to core). Desktop at 1440 px, phone at 390 px.

| View | Desktop | Phone |
|---|---|---|
| Task page (requirements) | [overview-desktop](screenshots/task-views/overview-desktop.png) | [overview-mobile](screenshots/task-views/overview-mobile.png) |
| รับเรื่อง | [intake-desktop](screenshots/task-views/intake-desktop.png) | [intake-mobile](screenshots/task-views/intake-mobile.png) |
| ถาม-ตอบ (requester) | [questions-desktop](screenshots/task-views/questions-desktop.png) | [questions-mobile](screenshots/task-views/questions-mobile.png) |
| การออกแบบ | [design-desktop](screenshots/task-views/design-desktop.png) | [design-mobile](screenshots/task-views/design-mobile.png) |
| กรณีทดสอบ | [test-cases-desktop](screenshots/task-views/test-cases-desktop.png) | [test-cases-mobile](screenshots/task-views/test-cases-mobile.png) |
| ตรวจโค้ด | [code-review-desktop](screenshots/task-views/code-review-desktop.png) | [code-review-mobile](screenshots/task-views/code-review-mobile.png) |
| ทดสอบ / UAT | [verify-desktop](screenshots/task-views/verify-desktop.png) | [verify-mobile](screenshots/task-views/verify-mobile.png) |
| อนุมัติ | [approval-desktop](screenshots/task-views/approval-desktop.png) | [approval-mobile](screenshots/task-views/approval-mobile.png) |
| นำขึ้นระบบ | [deploy-desktop](screenshots/task-views/deploy-desktop.png) | [deploy-mobile](screenshots/task-views/deploy-mobile.png) |
| ส่งมอบ / ตรวจรับ (requester) | [close-desktop](screenshots/task-views/close-desktop.png) | [close-mobile](screenshots/task-views/close-mobile.png) |
| ไม่ใช้ AI + ช่องข้อความ | [fallback-desktop](screenshots/task-views/fallback-desktop.png) | [fallback-mobile](screenshots/task-views/fallback-mobile.png) |
| งานเสร็จ: ทำได้ดี | [done-desktop](screenshots/task-views/done-desktop.png) | [done-mobile](screenshots/task-views/done-mobile.png) |
| ตรวจก่อนส่ง | [submit-desktop](screenshots/task-views/submit-desktop.png) | [submit-mobile](screenshots/task-views/submit-mobile.png) |
| ตัวแก้ขั้นตอนงาน: มุมมองงาน | [editor-desktop](screenshots/task-views/editor-desktop.png) | [editor-mobile](screenshots/task-views/editor-mobile.png) |

To run them: `pnpm --filter @yoda/portal dev`, then open `http://localhost:3000/_mockups/task-views`.

## 9. Phasing

| Phase | Builds | Why first |
|---|---|---|
| **A. Frame and four views** | `result.data` with the text writers, `task_drafts`, the frame (progress, next action, plain briefing, checklist, example card, ข้อความ switch, submit preview), view inference, and the views **ข้อกำหนด, ถาม-ตอบ, ทดสอบ / UAT, อนุมัติ** | The views juniors and requesters meet most; proves the result mapping end to end with no AI cost |
| **B. AI briefing and ถาม AI** | `task_briefings`, the briefing call with sources and the hash refresh, budget and noAi rules, the ถาม AI panel (desktop panel, phone sheet), AI usage line | Adds the "presentation" once the frame is stable |
| **C. The other views and AI data** | **รับเรื่อง, การออกแบบ, กรณีทดสอบ, ตรวจโค้ด, นำขึ้นระบบ, ส่งมอบ**; prefill from inputs' `data`; drafter returns view JSON; the editor's มุมมองงาน tab and the template fields; built-in templates name their views | Most of these read the data phase A and B produce |
| **D. Motivation** | ทำได้ดี and ขอบคุณทีม, the private month card, learning tips from knowledge, the off-by-default badges switch | Needs real use of A–C to choose good tags and tips |

Each phase is one PR with its own tests (the text writers and the plain briefing are pure functions with unit
tests; each view gets a component test and an accessibility pass) and a minor version.

## 10. Decisions

All approved by the owner on 2026-12-06 as recommended.

| # | Decision | Approved (2026-12-06) |
|---|---|---|
| D1 | Where the structured result lives | In `result.data` beside `text`; `text` is always written from `data`, plus the person's own text (§7) |
| D2 | Who defines views | A fixed set in the portal (eleven, §4); departments choose among them, they do not build new ones |
| D3 | How a task gets its view | The template's `view` field; inferred from key and type when absent; `text` otherwise |
| D4 | When the AI briefing is made | On first open, cached by inputs hash, refreshed on change or by the button (max three a day per task) |
| D5 | Briefing cost | Light model, charged to the project budget; over budget means the plain briefing, never waiting |
| D6 | noAi and restricted items | Plain briefing and no ถาม AI for `noAi` projects, restricted workflows and sensitive defects |
| D7 | Checklist on submit | Warn about unmet items, do not block (approvals' policy rules are unchanged) |
| D8 | What "AI presentation" means | Structured JSON drawn by our own components (cards, steps, facts with sources, small diagrams); no AI-written HTML; screen mockups as attachments, AI-drawn later only through runners |
| D9 | Who sees ทำได้ดี and stats | The person; ทำได้ดี also the giver and the project's PMs; never ranked or in reports |
| D10 | Badges and streaks | Built in phase D behind an admin switch, off by default, private to the person |
| D11 | Requester views | ถาม-ตอบ and ส่งมอบ use requester wording in the same frame, without the staff chips and side facts |
| D12 | Drafts | Saved on the server per task (`task_drafts`), deleted on submit |
| D13 | Order | A (frame and four views) → B (AI briefing, ถาม AI) → C (other views, AI data, editor) → D (motivation) |

## 11. Out of scope

- Department-built views or a form builder (D2).
- AI-generated images or HTML in the briefing (D8).
- Changing how AI tasks, runners or agents produce results (they stay text; phase C only asks the drafter for JSON
  as well).
- Performance reporting of any kind from kudos, stats or badges.
