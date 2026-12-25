# Requirements and design workspace: คุยกับ AI แล้วเห็นความต้องการเป็นภาพ ก่อนเป็นเอกสาร (proposal)

Status: **approved 2026-12-16: the owner approved every §15 recommendation (D1–D15) and the phase order in §13 as
written.** Phase 1 (the BA workspace core) is built next as its own release; phase 2 starts after phase 1 is reviewed
and released. Based on main at 1.87.1. **Phase 1 shipped in 1.89.0; phase 2 (screens and richer pictures) in 1.93.0**,
with the deviations noted under §13 phase 2. **1.94.0 made the BA step one workspace** (owner's request, 2026-12-17:
see "The BA step as one workspace" under §13).

Owner request: requirements analysis (วิเคราะห์ความต้องการ, the BA step) goes back and forth: people think and
rethink. The BA should work out the requirement by chatting with the AI, which gathers and drafts it. A workspace
should show the requirement visually (charts, diagrams, flows, entities) before any hard-to-read text is generated.
There should be an option to generate a mock UI, and develop it further, to make the requirement clearer. The same
applies to the system design step (การออกแบบระบบ), so people work happier there too.

Inputs read: the `new-feature` and `software-change` workflows (`apps/core/src/workflow/templates/`), the task views
(`packages/shared/src/task-views.ts`, `apps/portal/app/utils/taskView.ts`, `components/task/RequirementsForm.vue`,
`DesignForm.vue`, `QuestionsForm.vue`, `AskAi.vue`), the agentic step loop (`apps/core/src/ai/steps.ts`,
`step-tools.ts`, `drafter.ts`), UI mockups (`apps/core/src/agent-tasks/mockups.ts`, `apps/runner/src/mockup.ts`,
`components/agent/ArtifactPreview.vue`), language settings (`apps/core/src/ai/language.ts`), the gateway's budget and
`noAi` checks, runner step files, and the earlier proposals this one builds on: task views, agentic steps, language
settings, dev phases and runner step files.

Mockup: [`mockups/requirements-workspace.html`](mockups/requirements-workspace.html) (open with `?s=map`, `diagram`,
`mock`, `design`, `doc` or `phone`). Screenshots in [`screenshots/requirements-workspace/`](screenshots/requirements-workspace/).
The sample work item is made up; no real patient or staff data.

## 1. Summary

- A **workspace** (พื้นที่ทำงาน) per work item for the BA step, and later one for the SA step: **chat on the left,
  the requirement drawn on the right**. The BA talks; the AI looks up what Yoda already knows, then changes the
  requirement, and the story map, tree, diagrams and screens redraw at once. The written document comes last, made
  from what everyone has already seen and agreed.
- The source of truth is a **structured requirement model** (goals, actors, stories with acceptance criteria, rules,
  flows, entities, states, screens, open questions, out of scope), every element with a stable id (`US-7`, `BR-4`,
  `E-2`). Every visual is **drawn by Yoda's code from the model**; the AI never writes diagram markup or HTML for the
  workspace itself (same rule as the task views' D8).
- **Every change is a version.** An AI turn or a person's edit makes a new version with a short summary; the change is
  highlighted on every visual (green new, amber changed, red removed); any two versions can be compared; nothing is
  lost when people rethink. A version the BA and requester agree on is **ยืนยันแล้ว** and frozen. Named
  **ทางเลือก** (alternatives) let the team keep "option B" without throwing it away.
- **Mock UI (หน้าจอจำลอง)** on request, in two strengths: a quick sketch the built-in AI makes in the chat in seconds
  (one self-contained HTML page per screen), and a polished version by a **runner with the design skill** (today's
  `ui-mockup` preset, captures and prototype). Both show in a **sandboxed frame with no network and no project
  data**, take pin comments, are revised by chat, and are linked to the stories they show.
- **The document is generated from the agreed version** (SRS for the BA step, design document for the SA step) by a
  template, with the diagrams and screens in it. The hand-off keeps today's result shape (`result.data` stays
  `RequirementsData`), so the questions, test cases, phases and runner steps downstream keep working unchanged.
- The **design workspace** starts from the agreed requirement version and the runner's exploration report, and adds
  components, sequences, tables, APIs, decisions (ADR) and a traceability check back to every story.
- Respects `noAi` projects, "do not send to AI" files, restricted items and AI budgets: without AI the workspace is a
  visual editor (no chat, no generated screens), and the document is still generated, by template only.
- **Four phases** (§13). Phase 1 is the BA workspace with the story map, tree, flows, versions and the SRS.

## 2. What Yoda has today

| Part | Today | What it means here |
| --- | --- | --- |
| BA step (`new-feature`, `software-change`) | `draft-requirements` (AI, `draft-text`) → `answer-questions` (requester, view `questions`) → `clarify-requirements` (BA, view `requirements`, `produces: requirements`) → `signoff-scope` (requester approval, `capture: requirements`). | The flow is right; the work inside `clarify-requirements` is one form. Rethinking means editing that form again, with no history and no picture. |
| Requirements view | `RequirementsData`: user stories (role, want, so, acceptance criteria), out of scope, open questions. Feeds `questionsOf` (the requester's questions) and `testCasesFromRequirements`. | Keep it as the hand-off shape; the workspace model is a superset and writes it. |
| SA step | `explore-existing` (runner, `explore` preset) → `draft-design` (AI, `uiMockup: true`) → `review-feasibility` (DEV, view `design`) → `approve-design` (SA, `capture: design`). | The design view is a verdict and a comment per section (overview, screens, data, API, risks) plus a 10-node boxes-and-arrows diagram. No sequence, ER or trace. |
| Diagrams | `ViewDiagram` / `BriefingDiagram`: small JSON node/edge graphs drawn by our own SVG. Mermaid only as a text artifact format in `ArtifactPreview` (shown as text). | No rendered Mermaid in the portal yet; no ER, sequence or state diagrams. |
| Step chat | ถาม AI (`AskAi.vue`): a short agentic chat on the task page, read-only, 30 questions a day, steps shown live. | The workspace chat is the same loop with **write tools on the model**, so the AI changes the requirement, not just answers. |
| Agentic steps | `ai/steps.ts`: profiles with tools, limits, self-check by code, one question at most, `ask_runner` for heavy work (explore, try out, design captures), live work log, one-call fallback. | The workspace turn is a new step profile; no new engine. |
| UI mockups (1.52) | `ui-mockup` preset: the runner's agent writes `mock/*.html` and `mock/screens.json`; the runner captures desktop and phone screenshots in a sandbox container (file:// only, no network), a click-through video and `prototype.zip`; reviewers comment per image; "แก้ตามคอมเมนต์" runs another round in the same session (6 rounds at most); a kept mockup can be saved to knowledge. | Reused as the **polish** path. The prototype zip is download-only today; the workspace adds a safe interactive preview. |
| Language | The AI works in the working language (English); people read the team language (Thai) through cached translations (`ai/language.ts`). | Model text is kept in both (§6.4). |
| Guards | Gateway refuses `noAi` projects and spent budgets before any call; runner step files leave out "do not send to AI" files; restricted items keep the AI away. | Same guards apply to every workspace call. |

## 3. User journeys

### 3.1 BA (วิเคราะห์ความต้องการ)

```mermaid
flowchart LR
  A[Work item accepted] --> B["AI drafts version 1<br/>from the request, knowledge,<br/>related items, the code"]
  B --> C["BA opens the workspace<br/>sees story map, tree, flow"]
  C --> D{"Chat or edit<br/>(think and rethink)"}
  D -->|each turn| E["New version<br/>changes highlighted"]
  E --> D
  D -->|"ขอหน้าจอ"| M["Mock UI<br/>sketch → polish"]
  M --> D
  D -->|open questions| Q["Requester answers<br/>(questions task, with the pictures)"]
  Q --> D
  D -->|"ยืนยันฉบับนี้"| F[Agreed version]
  F --> G["Generate SRS<br/>review, submit"]
  G --> H["Requester signs off scope"]
  H --> I["SA workspace opens<br/>from this version"]
```

1. **Start.** When the item reaches the BA step, `draft-requirements` builds **version 1** of the model instead of a
   wall of text: it reads the request and its files, the project's knowledge, related and earlier work items and,
   when a repository is linked, the code (through `ask_runner` when it needs a real look). The AI fills what Yoda
   already knows and asks only about what nothing answers; each open question cites why it is open.
2. **Open the workspace.** The BA's task (`clarify-requirements`) shows a card "เปิดพื้นที่ทำงานข้อกำหนด" with a
   picture of the story map; the button opens the workspace page. The task's frame (briefing, done-when, tips)
   stays on the task page.
3. **Talk it through.** The BA types, pastes notes from a meeting, attaches a form the users fill today, or records a
   voice note on the phone. The AI works in steps like Claude Code (looks up the rule in knowledge, reads the existing
   code, changes the model, checks it), shows its steps, and answers with a short change card ("ฉบับ 6 → 7 · 4 จุด")
   with **ดูความต่าง** and **ย้อนกลับ**.
4. **Edit directly.** Drag a story to the next release slice, rename a step on the flow, add an acceptance criterion
   in the story card. Each edit is a version too (edits within a minute by the same person are folded into one).
5. **See it.** The tabs show the requirement from different angles: story map, tree, diagrams (use case, flow, state,
   ER for the data the users talk about), screens, open questions, history. A small completeness chart says what is
   still thin ("story มีเกณฑ์ตรวจรับ 12/14").
6. **Ask for screens.** "ขอหน้าจอเลื่อนนัดบนมือถือ": the AI sketches it in seconds; the BA pins comments or chats
   to change it; "ให้ runner ขัดเกลา" sends it to a runner with the design skill for a polished version.
7. **Ask the requester.** Open questions go to the requester through the existing `answer-questions` task, which now
   shows the related story, flow or screen next to each question. The answers come back into the chat as a new turn
   ("ผู้ขอตอบ Q-2 แล้ว") and the AI applies them as a version.
8. **Agree.** **ยืนยันฉบับนี้** freezes the version (it can no longer change; work continues on a new one). The BA
   clicks **สร้างเอกสาร SRS**, reads the generated document, and submits it as the task's result.
9. **Sign-off.** The requester's `signoff-scope` shows the agreed story map, flows and screens first, the document
   below. A send-back from the SA or DEV step reopens the workspace on a new version from the agreed one, and the
   diff shows what changed since sign-off.

### 3.2 System designer (การออกแบบระบบ)

1. `explore-existing` (runner) reports how the parts the stories touch work today, as now.
2. The **design workspace version 1** is seeded from the agreed requirement version and the report: the requirement's
   stories, story map, flows and screens (read-only here) plus the impact list of the files the report names. The AI
   then drafts the design in one automatic turn: components, a sequence per main flow, the tables (changed columns
   marked against the existing schema the runner found), the API, decisions with the options not taken, risks and
   impact, as version 2 (`source: draft`). The workflow's `draft-design` AI task does this too; the workspace's first
   open does it by default when the step has no separate draft task (1.117.8, §13).
3. The SA chats ("SMS ต้องผ่าน queue เดิมของ notification-service") and edits. The **traceability** card shows every
   story and whether an API, a table and a screen carry it; a story that nothing carries is flagged.
4. A requirement gap is **sent back** from the chat ("ส่งกลับ BA: US-11") through the step's existing `sendBackTo`,
   with the element and the reason; the BA workspace opens with that element marked.
5. `review-feasibility` (DEV) reviews in the same workspace: the section verdicts of today's design view stay, and a
   comment can be pinned to any element. "Request changes" returns to the SA with the pins.
6. **สร้างเอกสารออกแบบ** generates the design document; `approve-design` approves it; the implement step receives
   the document, the design model and the agreed mock screens (§8.3).

### 3.3 Requester and developer

- The **requester** never sees the workspace's editing tools. In `answer-questions` and `signoff-scope` they see a
  simple read-only view: the story map in plain words, the flows, and the mock screens, where they can pin a comment
  ("คำว่า 3 วัน นับวันหยุดด้วยไหม"). A pin becomes an open question or a chat turn for the BA. Design workspaces are
  staff only.
- The **developer** gets the agreed versions as inputs of the dev step: the documents as today, the model as JSON
  in the runner's `in/` folder, and the mock screens as images and HTML to follow (§8.3).

## 4. Layout

### 4.1 BA workspace: chat and story map

![BA workspace, story map](screenshots/requirements-workspace/map.png)

- **Top:** the work item and step, the version chip (`ฉบับ 7 · ร่าง`), the last agreed version, **เทียบฉบับ**,
  **ยืนยันฉบับนี้**, **สร้างเอกสาร SRS**. Tabs: ภาพรวม, Story map, แผนภาพ, ข้อมูล (entities), หน้าจอจำลอง,
  คำถามค้าง, ประวัติ.
- **Left, the chat (380 px):** the person's messages, the AI's steps (as in ถาม AI and the work log), the AI's reply in
  the team language, and a change card per turn. Suggested prompts under the box ("ตรวจหาข้อขัดแย้ง", "ใครยังไม่ได้
  ถูกถาม?"). A line under the box says the AI uses the project's knowledge first and how many AI turns are left today.
- **Right, the workspace:** the selected tab. On the story map, activities run across, release slices run down
  (รุ่นแรก / รุ่นถัดไป), and the cards changed by the current version are tinted. The side column shows the
  completeness chart, the requirement tree (goal → feature → story → criteria and rules) and the open questions.
- **Arranged by hand (1.95.0).** An editor drags a story to another step or release row, or up and down its cell; a
  step along its activity or into another one (it takes that activity's next step id, and its stories follow); an
  activity or a release row along the others. Every place it can go is outlined while dragging, and a bar shows the
  exact spot. With the keyboard, Alt+arrow keys move the focused card or header the same way (past a cell's top or
  bottom into the next release row; past an activity's edge into the next activity). Each move is one `move`
  operation (`to.before`: the neighbour it goes before, or null for the end), sent like any edit: a version in the
  history, the moved card marked changed (`position` when only its place changed), core's edit permission, lock and
  "changed since" check (a step's move checks both activities; a story's, its destination activity, release row and
  neighbour; step ids are never given twice). The map shows the move at once and puts it back when
  core refuses; the last move can be undone (**เลิกทำการย้าย**, or Ctrl/⌘+Z on the map).
  Screenshots: `screenshots/story-map-dnd-1.95/`.

### 4.2 Diagrams, versions and a diff

![Diagrams with a diff](screenshots/requirements-workspace/diagram.png)

Comparing the agreed version 5 with the draft 7: the history replaces the chat on the left, the flow marks the added,
changed and removed steps, and the side card lists the differences with where each came from (a chat turn, an edit,
a discussion). "ดู Mermaid" shows the diagram's text, generated by Yoda from the model.

### 4.3 Mock UI

![Mock UI](screenshots/requirements-workspace/mock.png)

The screens of the current version on the left (each with the stories it shows), the selected screen in a device
frame, desktop or phone, and its states ("ปกติ", "เลื่อนครบแล้ว"). Numbered pins hold comments from the BA or the
requester. The bar says the frame is isolated (no network, no project data), offers "ลองกดตาม flow" (click through
the screens in flow order) and "ให้ runner ขัดเกลา".

### 4.4 Design workspace

![Design workspace](screenshots/requirements-workspace/design.png)

The same frame for the SA: tabs for components, sequences, ER and tables, API, screens, decisions and impact; the
traceability card; and the link to the requirement version it was made from.

### 4.5 Generating the document

![Generate SRS](screenshots/requirements-workspace/doc.png)

The checks before generating (criteria on every story, every story drawn somewhere, open questions left, agreed or
not), the template and options, what will be handed on, and a preview.

### 4.6 Phone

![Phone](screenshots/requirements-workspace/phone.png)

On a phone the chat and the visuals are tabs; the story map becomes one activity at a time (swipe for the next).
Voice notes go into the chat. Editing diagrams by hand is a desktop task; on a phone people chat, read and pin.

## 5. The model and the visuals

### 5.1 The requirement model

One JSON document per version (`WorkspaceModel`, zod in `packages/shared`). Every element has a stable id given by
Yoda's code (the AI asks for "a new story" and gets the next number; ids are never reused in a workspace), a short
`title`, optional `detail`, `links` to other elements, and `source` (the chat turn, edit, answer, discussion or
knowledge entry it came from).

| Kind | Id | Fields | Drawn as |
| --- | --- | --- | --- |
| Goal | `G-n` | measurable outcome | tree root, SRS §1 |
| Actor | `A-n` | person or system, internal or external | use case diagram |
| Feature | `F-n` | group of stories | tree |
| Story | `US-n` | role, want, so, criteria `AC-n.m`, priority (MoSCoW), release slice, activity and step on the map | story map card, tree |
| Business rule | `BR-n` | statement, the stories and flow steps it governs | tree, flow decision |
| Use case | `UC-n` | actors, main flow id, alternatives | use case diagram |
| Flow | `FL-n` | nodes (start, step, decision, end, with an actor lane), edges with conditions | flowchart (swimlanes) |
| Entity | `E-n` | attributes (name, type, required, example), relations with cardinality, owner | ER |
| State machine | `SM-n` | entity, states, transitions with events and rules | state diagram |
| Screen | `S-n` | purpose, stories shown, states, the mock versions | screen list, mock tab |
| Non-functional | `NFR-n` | category (performance, security, availability, accessibility…), measure | tree, SRS |
| Question | `Q-n` | text, who should answer, status, answer, elements it blocks | open questions, questions task |
| Out of scope | `OS-n` | statement | SRS |
| Glossary term | `T-n` | term, meaning | SRS, project knowledge |

The design model adds: **component** `C-n` (container or service, technology, owner), **sequence** `SEQ-n`
(participants, messages, groups such as a transaction), **table** `TB-n` (columns with new/changed/existing marks,
linked to entities), **API** `API-n` (method, path, request, response, errors, stories), **decision** `ADR-n`
(context, choice, options not taken, consequences), **risk** `R-n`, and **impact** (files and jobs the exploration
found). Each design model points to the requirement version it was based on.

Limits keep the model readable and the prompt small: 80 stories, 30 flows of 40 nodes, 40 entities, 30 screens,
50 open questions per version (more is a sign the work item should be split, and the AI says so).

### 5.2 Which visuals

| Visual | From | Why it helps | Phase |
| --- | --- | --- | --- |
| **Story map** | stories (activity, step, slice) | The whole scope at a glance; slicing releases is a drag, and slices become the dev phases (`repeatPerPhase`). | 1 |
| **Requirement tree** | goals → features → stories → criteria and rules | "Why is this here?" and "what is missing under it?" | 1 |
| **Completeness chart** | counts over the model | Small bars, not a dashboard: stories with criteria, stories drawn in a flow or screen, questions answered, entities with an owner. Points at the gaps a junior BA misses. | 1 |
| **Flow** (flowchart with swimlanes) | flows | The way most users explain their work. | 1 |
| **Use case diagram** | actors, use cases | Who does what, for the requester. | 1 |
| **ER diagram** | entities | The data the users talk about (BA); the tables (SA). | 2 |
| **State diagram** | state machines | Lifecycles ("นัด: จอง → เลื่อน → มา / ไม่มา"). | 2 |
| **Sequence diagram** | sequences | How the parts talk (SA). | 3 |
| **Component diagram** | components | The shape of the system (SA, C4 container level). | 3 |
| **Traceability table** | links story ↔ API, table, screen, test case | Nothing built that nobody asked for; nothing asked for that nothing builds. | 3 |

Charts stay few and plain (bars and counts in the theme's blue and gray, tabular numbers); they show progress of the
analysis, not vanity numbers.

### 5.3 How the diagrams are drawn

Yoda's code turns the model into **Mermaid text** (flowchart, sequence, ER, state, and the use case diagram as a
flowchart with actor shapes) and the portal renders it with the Mermaid library, lazy-loaded only on the workspace
page, with `securityLevel: 'strict'` and our theme variables (blue, dark blue, gray, IBM Plex Sans Thai). Changed
elements get a class (`added`, `changed`, `removed`) for the diff colours. Clicking a node selects the element (side
panel to edit, "ถาม AI เรื่องนี้" to start a chat turn about it).

Why Mermaid generated by us: GitLab and most Markdown viewers render the same text, so the SRS and design document
carry living diagrams; the AI never writes the markup, so a broken or hostile label cannot break the page (labels are
escaped by the generator). The story map, tree and charts are our own Vue components (they are layouts, not graphs).
The old 10-node `ViewDiagram` stays for the design view's simple sketch.

**Hand editing on a canvas (1.97.0).** The Diagrams tab opens each flow, the use cases, the data (ER) and each
lifecycle on a canvas ([@xyflow/vue](https://xyflow.com), MIT, the maintained successor of Vue Flow; loaded only when a diagram is
shown) where people add,
move, rename and delete boxes, draw arrows by dragging from a box's dot to another box, and label or delete arrows.
Every hand edit becomes the same operations as the form editor's and the AI's (`apps/portal/app/utils/diagramCanvas.ts`):
a flow or a lifecycle is one `update` with its nodes (or states) and arrows; a use case, an actor or an entity is its
own element (`add`, `update`, `remove`). So each edit is a version in History, coloured new or changed, refused when
the person may not edit, and sent with the version it was made on (`base`): when the AI or someone else changed the
same element's content since, core answers `changed_since` and the canvas shows the newest version instead of
overwriting it. Edits go out one at a time, each built on the newest model.

Moving a box is layout, not content (security review of PR #187, L1): a version that only moved boxes lists them in
History as *ย้ายตำแหน่ง* (`layout: true` in the diff), but they are not counted as changed, not marked new or changed on
the pictures, and never a clash, neither for an edit made on the older version nor for a move made on it (an `update`
whose only field is `pos`).

Positions are kept in the model as `pos` (`{x, y}`, whole pixels) on flow nodes, states, actors, use cases and
entities. The AI never sees them (`modelForAi` leaves them out) and cannot write them: `applyOps` drops every `pos`
from an AI operation, on the element and on its nodes and states (L2), so an AI update keeps the position there; a diagram the AI made without positions is laid out by code (dagre, MIT), and the first hand edit
writes where the layout put each box, so the layout then stays as the person left it. Keyboard: Tab to a box, Enter to
pick it, the arrow keys move it (saved when the keys rest), F2 renames, Delete deletes; the list under the canvas
edits every box and arrow and *เพิ่มลูกศร* adds an arrow by choosing two boxes. The Mermaid picture is still one click
away (*ภาพ*), and the SRS keeps drawing Mermaid from the model. A label written back unchanged keeps its text as it
was, English included when it has no translation yet (L4).

An AI turn that ends after a person's edit landed (security review of PR #187, M1) goes on top of the newer head only
when all its operations still apply there and none touches an element whose content changed meanwhile (a move does not
count). Otherwise the turn is refused: no version, and the AI's reply comes with a note that its change was not kept and
the person's edit stands. The turn never falls back to the model it started from, which would quietly undo the edit.
Whether the head moved is read from its content (`diffModels(start, now)`), not its number, and while a turn runs a
person's edit never folds into the version the turn started from, so that version stays in the history as the AI read
it; the person's further edits during the turn fold into their first one as usual (one version, not one per drag). An edit names the head's revision as the page read it (`rev`, a hash of its content, `headRev` in the view):
a fold changes it without a new number, so an edit from another tab still on the head as it was before a fold has
what the fold changed checked for clashes like an edit on an older version.
The requirements and the design chats work the same (`rebaseTurn` in `apps/core/src/workspace/service.ts`).

## 6. Chat and visuals in sync: versions and diffs

### 6.1 One model, changed by operations

The AI does not rewrite the requirement. Its tools change the model through **operations**:

```ts
type ModelOp =
  | { op: 'add'; kind: ElementKind; fields: object; after?: string }      // Yoda gives the id
  | { op: 'update'; id: string; fields: object }                          // only the fields named
  | { op: 'remove'; id: string; reason: string }
  | { op: 'move'; id: string; to: { activity?: string; step?: string; slice?: string; parent?: string } }
  | { op: 'link' | 'unlink'; from: string; to: string }
```

Yoda's code checks each batch (schema, every link points to an element that exists, no id clash, limits) and applies
it to the head as **one new version**. A person's edit in the UI sends the same operations. One code path makes every
version, whoever changed it.

### 6.2 The workspace turn (an agentic step)

A chat message starts a run of a new step profile, `workspace`, in `ai/steps.ts` (no new engine):

1. **Plan** what the message asks.
2. **Gather** with read-only tools: `read_model` (the head, or a part of it), knowledge and decision search, related
   work items, project context, `read_file` / `search_code` on linked repositories, the attachments of the item. The
   rule from the owner applies: **look it up before asking**. The AI may not add a question that a lookup answers.
3. **Change** with `apply_ops` (any number of times in a turn; the turn's batches make one version at the end).
4. **Self-check by code** (`check_model`): stories without criteria, rules no story uses, flows with dead ends,
   entities never used, screens without stories, contradictions the AI flags itself between rules. Problems go back
   into the loop (up to 2 rounds) before the turn ends.
5. **Reply** in a few sentences: what changed, why, what is still open. The change card is built by code from the
   operations, not by the AI.

Other tools: `add_question` (an open question for the requester or the team, with the elements it blocks),
`sketch_screen` (§8.1), `ask_runner` (explore, try out, design captures, as today), `open_discussion` (proposes a
discussion when the question needs several people, §9.3). The limits are the step's own (steps, time, tokens) under
the project's settings; a turn that hits a limit hands in what it changed so far and says what it did not finish.

**Leaving the page does not stop a turn (1.117.22, a deliberate change).** Until then a turn ended with the request that
asked for it: navigating away, closing the tab or a proxy's timeout threw the work away, so that nothing was billed for a
result nobody waited for. The owner decided the work matters more: a requirements or design turn now runs to its end
without its page and is kept as usual (version, reply, steps, events, the slot freed). Everything else that ends or
refuses it stays: stop and undo by the asker, stop by the owner or a PM, removing the asker from the team, the turn's
limits and the budget, and the check when it is kept (an archived project, a finished item or lost edit rights make no
version). A page opened meanwhile shows the turn at work and looks again every 5 seconds until it ends, besides the live
events; a send whose connection was lost is not shown as failed when core has the prompt. When core shuts down, turns
without a page are stopped, so their workspaces are not left busy.

### 6.3 Versions, agreed versions and alternatives

- **Every turn and every edit is a version** (`n` counting up), with the author, a one-line summary, the operations
  and the full model (models are small, tens of KB; storing whole snapshots keeps compare and restore trivial).
- **ย้อนกลับ** on a change card, and **กลับไปใช้ฉบับนี้** in the history, make a new version equal to an older one.
  Nothing is deleted.
- **ยืนยันฉบับนี้** marks a version agreed (by the BA after talking to the requester, or by the requester's sign-off).
  Agreed versions are frozen and are the only ones documents and the next step use.
- **ทางเลือก (alternatives):** "ลองแบบให้พยาบาลเลื่อนแทน" forks a named alternative from any version. The chat
  works on the alternative while it is selected; comparing two alternatives uses the same diff; **ใช้ทางเลือกนี้**
  makes it the main line (the other one is parked, never lost). At most 3 open alternatives per workspace.
- **Concurrent work.** Live updates (SSE) show other people's versions as they happen. An edit is made against a
  base version; if the head moved, operations on other elements are applied on top (they touch different ids), and a
  clash on the same element asks the person which to keep. One AI turn runs per workspace at a time; a second
  message waits in line.

### 6.4 Diffs

The diff of two versions is computed by code from the two snapshots, element by element: added, removed, and changed
fields (with the old and new text). It shows three ways:

- on every visual (tinted cards, coloured diagram nodes and edges, a struck-through ghost for a removed element);
- as a list (§4.2) with each change's source;
- in the chat, as the change card of the turn.

"เทียบกับฉบับที่ยืนยัน" is one click from the top bar, so after a long session of rethinking the BA sees exactly what
moved since the requester last agreed.

### 6.5 Language

The owner's rule: the AI works in English; people read the team language (Thai first). Each element's text is kept
in both: `en` and `team`. The AI reads and writes `en`; Yoda translates the strings of a turn's operations into the
team language in one call (the existing translation path and its cache and daily cap) before the version is shown.
A person's edit is in the team language; its `en` is marked stale and refreshed in one batch before the AI's next
turn. Visuals, the document and the requester see the team language; "ภาษาอังกฤษ" in the view menu shows `en`.
Ids, code names (tables, APIs) and terms in the glossary are not translated.

## 7. Where the AI's knowledge comes from

- The project's knowledge entries, decisions and discussion outcomes, the department's shared knowledge, related and
  earlier work items of the project, the project context (`ai/project-context.ts`).
- **Earlier agreed workspaces of the same project:** their entities, actors, glossary and rules are offered first, so
  "Appointment" means the same thing in every work item and the ER grows over time instead of being redrawn.
- Linked repositories through the read tools, and a runner exploration for a deep look.
- Every element the AI adds from a lookup carries its source; the change card shows it ("อ้างอิง KB-118"), so people
  can check the AI did not invent a rule.

## 8. Mock UI (หน้าจอจำลอง)

### 8.1 Two ways to make it

| | **Sketch: built-in AI** | **Polish: runner with the design skill** |
| --- | --- | --- |
| How | `sketch_screen` in the workspace turn: a gateway call writes one self-contained HTML page per screen (inline CSS, an optional small inline script for state toggles), from the screen's stories and criteria, the project's UI guideline in knowledge (or Yoda's default clean enterprise style), and sample data the AI makes up. | The existing `ui-mockup` preset, started from the workspace: the runner gets the model JSON, the current sketches and the UI guideline in `in/`, and with a linked repository it can look at the real components and styles. It renders and captures as today (sandbox container, file:// only). |
| Speed | Seconds to a minute; many rounds. | Minutes per round; 6 rounds at most (`UI_MOCKUP_MAX_ROUNDS`). |
| Cost | The project's AI budget (draft tier). | Runner time; the runner's own agent. |
| Good for | Talking through a screen with the requester; trying options. | The screens the team agrees on; screens that must look like the real product. |
| Needs | AI allowed on the project. | A runner online with the design capability. |

Since phase 1 of [mock screens that look like the real product](mockup-realism.md) a sketch holds content in fixed `y-*`
classes, and Yoda adds the look, header and menu from the project's confirmed DESIGN.md (or a neutral look, and says so).
The look is kept with the round, so a page never changes afterwards.

The chat decides which: "ขอหน้าจอ…" sketches; **ให้ runner ขัดเกลา** (or "ทำให้เหมือนระบบจริง") sends the selected
screens to a runner as an agent task, and the result comes back into the workspace as the next round of those screens.

### 8.2 Served and previewed safely

A mock is untrusted HTML: the AI or a runner's agent wrote it. The rules:

- **No project secrets go in.** The sketch call gets the model, the screen's stories and the UI guideline only: no
  repository files, no attachments, no environment. Sample data is made up; a code check refuses a mock that contains
  values shaped like national ids, hospital numbers, phone numbers or emails from the project's people, and asks the
  AI to replace them. A runner's polish round already runs in the sandbox without credentials or network.
- **Stored as files** (attachments) in the bucket, never inlined into a portal page.
- **Shown in a sandboxed frame:** `<iframe sandbox="allow-scripts" srcdoc=…>` with no `allow-same-origin` (an opaque
  origin: it cannot read the portal's token, cookies or storage, or call the API), no `allow-forms`, `allow-popups` or
  `allow-top-navigation`. Yoda prepends a CSP `<meta>` (`default-src 'none'; style-src 'unsafe-inline';
  script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'`), so the
  page cannot fetch anything or send anything anywhere. `<base>`, `<meta http-equiv="refresh">` and external URLs are
  removed when the file is saved. Fonts are embedded subsets (IBM Plex Sans Thai) Yoda adds, not a link.
- **Click-through** ("ลองกดตาม flow"): links in the mock are `data-goto="<screen key>"`; the frame posts a message
  and the portal (checking the message comes from that frame) swaps the screen. No real navigation.
- A runner's prototype is imported the same way: Yoda inlines its relative CSS, scripts and images into each page and
  drops anything else, so the interactive preview works for runner screens too (today it is download only).
- Screenshots for documents and for people without the frame are made by the runner's capture (polish) or, for
  sketches, by a capture job on a runner when one is online; otherwise the document links the screen.

### 8.3 Iterated by chat, carried forward into development

- **Iterate:** chat ("ปุ่มยืนยันควรบอกว่าเหลือกี่ครั้ง"), or pin a comment on the frame (a pin is a point on a screen
  state, sent with the next turn). Each round is a new mock version of that screen, linked to the model version; the
  model's criteria are updated in the same turn when the screen reveals a new rule (the screen and the requirement
  stay in step).
- **Agree:** the screens of the agreed model version are the agreed screens.
- **Hand on:** the dev step's runner gets, in its step files (`in/mock/`): each agreed screen's HTML and images,
  `screens.json` with the stories and criteria each screen shows, and the click-through order. The implement prompt
  says: follow the layout, the words and the states; build with the project's own components and styles; the mock
  is a reference, not code to copy into the repository. Test cases drafted from the criteria name the screen.
- A kept screen set can be saved to project knowledge as the screen spec, as today's mockups can.

### 8.4 Edited by hand (1.96.0)

The **แก้ด้วยมือ** (*Edit by hand*) button on a screen opens the hand editor on the page the screen shows: pick an element
on the page (or in the list of the page's elements), drag it to move it in the page's flow (before, after or into a
box), drag its handles to resize it, change its text, field hint, picture words, click-through screen or states, add
blocks from a small palette (heading, text, input field, dropdown, checkbox, button, table, list, image placeholder,
card, divider), duplicate or remove it, undo and redo. Every drag has a keyboard way and a button in the panel
(Alt+arrows move, Shift+arrows resize, ↑↓←→ walk the elements, Enter edits the text, Delete, Ctrl+D, Ctrl+Z).

It stays inside §8.2's model. The page is edited in an inert copy in the portal (`DOMParser`, nothing runs or loads)
and shown in the same sandboxed frame: in edit mode Yoda's script reports where each shown element is (a `layout`
message the portal checks) and builds an edited page again from the same allow-lists when the portal gives it one
(only the parent window's messages count). No edit writes markup, scripts, handlers, addresses or style rules: text is
set as text, sizes as pixel numbers, attributes from a short checked list, palette blocks element by element.
**แก้ด้วยมือ** saves the whole page to `POST /workspaces/:id/screens/hand`; core sanitizes it in the worker thread
with the same lists and limits as any page, masks real-looking identifiers, and keeps it as the screen's next round
(source `hand`). The save is a person's edit as `/ops` is: under the workspace's row lock, by someone who may edit, on
the line looked at, and it makes a version (the screen's `page` is the new round; not an input field, so no
operation sets it), so it shows in the history and marks the screen changed. It never overwrites a newer page: made
from a round at a version, it is refused when the screen got a newer page meanwhile, when the screen changed in the
model since, or while the AI sketches it or a runner polishes it; the editor then keeps the person's work and says
so. Sketches and polish rounds start from the screen's newest page, the hand edit included. Screenshots in
[`screenshots/mock-hand-editor-1.96/`](screenshots/mock-hand-editor-1.96/).

Hand saves have no job queue or day limit behind them, so they are kept from crowding the sanitizer (security review
of #190, M1): a hand-saved page waits behind every waiting import and sketch in its own queue of at most four, and
beyond that is refused as busy; a person has one save running at a time and at most 6 a minute, 60 an hour; a hand
save is stopped after 2 s, and one workspace holds at most 2 of the 4 places (re-review, N1). Old
rounds are pruned per line (M2): the main line and each alternative keep their newest 10 sketches and, counted apart
(L1), their newest 20 hand edits, and never lose the round they show or a round with pins not yet resolved. The editor
refuses a duplicate or block that would take the page past what core keeps (L3).

## 9. The written document and the hand-off

### 9.1 Generating it

**สร้างเอกสาร SRS** (BA) and **สร้างเอกสารออกแบบ** (SA) work from an **agreed** version only (a draft can be
previewed, marked ร่าง). The document is produced in two parts:

1. **Template by code:** the sections, the tables (stories with criteria, rules, entities, APIs, traceability), the
   Mermaid diagrams and the screen images come straight from the model. No AI is needed for this part, so a `noAi`
   project still gets a full document.
2. **Prose by the AI:** the short introductions of each section (purpose, background, the summary of a flow) are
   written in English from the model and translated, as everything else people read. The AI may not add a
   requirement in prose: a code check compares the ids mentioned with the model.

Templates are Markdown with placeholders, one built-in each for the SRS (purpose and goals, users and use cases,
requirements by release, rules, data, screens, non-functional, out of scope, open questions, glossary) and the
design document (context, components, flows and sequences, data, API, screens, decisions, risks and impact,
traceability). A department can copy and edit them in the file template library (as runner file templates today);
export to DOCX and PDF comes later through the existing document pipeline.

Since 1.116.4, the BA document places each mock screen beside the first story it shows, cross-references it from
other stories and lists all screens in the Screens section. Screens without linked stories appear in that section.
The preview uses the latest ready round at agreement, or the latest ready round if the screen was drawn later.
The portal renders the default state at desktop width in the same sandbox as the workspace, then embeds the PNG in
the downloaded Markdown. A runner round with only a screenshot uses the existing file for project staff.

The same example SRS is shown [before the fix](screenshots/requirements-workspace/srs-before.png),
[with the hand edit and runner design](screenshots/requirements-workspace/srs-after.png),
[with the long sketch](screenshots/requirements-workspace/srs-sketch.png) and
[with the flow and screen index](screenshots/requirements-workspace/srs-index.png).

### 9.2 Hand-off to the next steps

The BA submits the generated document as the result of `clarify-requirements`:

- `result.text`: the SRS Markdown (what runners and later steps read today);
- `result.data`: **`RequirementsData`, derived from the model** (stories, criteria, out of scope, open questions), so
  `questionsOf`, `testCasesFromRequirements`, the test case drafter and the QC views keep working unchanged;
- `result.workspace` records `workspaceId`, `versionN` and, for an illustrated SRS, the screen keys and fixed round ids.
  The portal renders these pictures and the Mermaid diagrams in place. The stored result text stays small enough
  for subsequent steps to read without carrying base64 image data.
- 1.117.1: the hand-off also attaches the selected screens to the result as step files for the next steps: each
  screen's sanitized HTML page (or the runner's desktop/phone PNGs when no page is kept) and `screens.json` with
  the screen's key, name, caption, stories, home story, states, the round and its files. Selection is the same
  `documentPages` set as the SRS, so hand edits, adopted alternatives and the latest ready rounds match.
  The runner-backed tasks of the next step copy them into `in/`; the design workspace, its document and the design
  AI see the same selected screens, and its hand-off keeps the same screen references and round ids.
- 1.125.1: `documentPages` keeps the rounds an agreed version was agreed with, and an AI or runner round makes no version. So the
  view, the document and the slides carry `behind` (`workspace/behind.ts`): the difference between the agreed version and the workspace now,
  worked out on each read (nothing stored). `POST /workspaces/:id/document/update` takes the `state` the person saw, makes
  a version that names the current rounds, agrees it and, from a design, rebases and agrees the design in the same transaction. The hand-off answers
  409 `document_outdated` until the request repeats that `state` as `outdated`. Rounds pinned by a result are never pruned.

Then: `signoff-scope` shows the pictures and the document; `capture: requirements` drafts knowledge as today, plus
the glossary and the rules as their own entries; the **story map's release slices** are offered to the dev phase plan
as the phases; the SA step's `draft-design` seeds the design workspace from the agreed version; QC's test cases come
from the criteria. The SA's hand-off works the same way (`result.data` stays `DesignData` for the review view).

### 9.3 Discussions and knowledge

- From any element, **ตั้งประเด็นหารือ** opens a discussion with the element and the versions attached. When the
  discussion closes, its outcome comes back to the workspace as a proposed AI turn ("ผลการหารือ D-19: ใช้ SMS แทนโทร")
  that the BA applies with one click; the version's source is the discussion.
- Agreed glossary terms, rules and entities are captured to project knowledge (draft entries people confirm, as
  `capture` does today), and are offered to the next workspace of the project (§7).

## 10. Data model

New tables (Drizzle, one migration):

```
workspaces
  id uuid pk, project_id fk, work_item_id fk
  kind text  -- 'requirements' | 'design'
  task_id fk null              -- the person's task that owns it (clarify-requirements / approve-design)
  based_on_version_id fk null  -- a design workspace: the agreed requirement version
  head_version_id fk, agreed_version_id fk null
  state text  -- 'open' | 'handed_off' | 'closed'
  created_at, updated_at
  unique (work_item_id, kind)

workspace_versions
  id uuid pk, workspace_id fk, n int, parent_id fk null
  line text default 'main'     -- an alternative's name
  model jsonb, model_hash text
  ops jsonb                    -- the operations from the parent
  summary jsonb                -- { en, team } one line
  author_kind text, author_id uuid null, ai_run_id fk null
  source text                  -- chat | edit | answer | discussion | restore | seed | sendback
  agreed_at timestamptz null, agreed_by uuid null
  created_at
  unique (workspace_id, n)

workspace_messages
  id uuid pk, workspace_id fk, author_kind text, author_id uuid null
  body jsonb                   -- { text, lang } (+ translation through ai_translations)
  attachment_ids uuid[], pin jsonb null  -- { screenId, state, x, y } or { elementId }
  version_id fk null, ai_run_id fk null, created_at

workspace_screens
  id uuid pk, workspace_id fk, screen_key text, round int
  model_version_id fk, source text  -- 'sketch' | 'runner' | 'upload'
  html_attachment_id uuid null, image_attachment_ids uuid[], agent_task_id fk null
  states jsonb, created_at
```

`ai_step_runs` gets the kind `workspace`; the `TaskResult` schema gets the optional `workspace` reference; the
template task gets `workspace?: 'requirements' | 'design'` (validated like `uiMockup`), shown in the workflow
editor as "ใช้พื้นที่ทำงาน". Events: `workspace.opened`, `workspace.version_created` (summary only, not the model),
`workspace.agreed`, `workspace.document_generated`, `workspace.screen_created`, recorded in the work item's event log
like other work.

Retention: versions are kept with the work item. Messages and screens follow the attachment retention settings.

## 11. Permissions and privacy

| Who | Requirements workspace | Design workspace |
| --- | --- | --- |
| Staff who can see the project | read, history, compare | read, history, compare |
| The step's assignee, and project members in the BA / SA / PM roles | chat, edit, alternatives, screens, ยืนยันฉบับนี้, generate | same |
| DEV reviewer of `review-feasibility` | read, pin comments | read, pin comments, request changes |
| The work item's requester, while they hold a task in the step | a read-only plain view of stories, flows and screens, pin comments | none |
| Everyone else | none | none |

- **A closed workspace (1.116.2):** once its work item is finished (done) or cancelled, or its project archived, the
  workspace is read only for everyone, admins and the roles above too. Core refuses every change with 409 and the
  reason (`item_done`, `item_cancelled`, `project_archived`); the view's `readOnly` says why and the page shows it in a
  note above the pictures, with no drag and no edit controls on the story map, the diagram canvas and the mock screens.
- **`noAi` project:** no chat, no sketches, no AI prose; the workspace is a visual editor and the document is built by
  template. A runner polish round is offered only where runners may work on the project.
- **"Do not send to AI" files** and restricted or sensitive items are left out of every AI call and runner input, as in
  the step files. A restricted work item gets the workspace without AI.
- **Mock data** is made up (§8.2); the sandbox keeps the frame away from the portal's session.
- The AI turn's repository reads and web lookups are logged as the person's, like ถาม AI.

## 12. AI cost and limits

Rough sizes (tokens; the cost follows the project's model prices in the AI settings):

| Action | Input | Output | Notes |
| --- | --- | --- | --- |
| Chat turn | 15–40 k, mostly cached (the model and the tool definitions) | 1–3 k | 3–6 loop steps typical. |
| Translation of a turn's changes | 1–3 k | 1–3 k | One call per version, on the fast tier, under the translation cap. |
| Seeding version 1 (`draft-requirements`) | 20–60 k | 4–10 k | Replaces today's text draft, about the same cost. |
| Sketch one screen | 5–10 k | 4–10 k | Draft tier. |
| Generate a document | 10–30 k | 3–8 k | Prose only; tables and diagrams are code. |

A typical BA session (20–40 turns, 4–6 screens, one document) costs a few times today's single draft. Limits, all
inside the project's and department's budgets (the gateway refuses before calling when spent):

- per workspace: **60 AI turns** and **20 screen sketches a day** (the chat shows what is left);
- per person: a daily cap across all their workspaces, like ถาม AI's (proposed: 120 turns);
- runner polish rounds: the existing 6 rounds per mock task;
- when the budget runs out mid-session, the workspace keeps working as a visual editor and says why; nothing is lost.

## 13. Phases

| Phase | What | Ships as |
| --- | --- | --- |
| **1. BA workspace core** | Model, operations, versions, history, compare and restore; the chat turn step profile with the look-up-first rule and the self-check; story map, tree, completeness chart, open questions linked to the questions task; flow and use case diagrams (Mermaid); agreed versions; SRS generation; hand-off keeping `RequirementsData`; `workspace` on the template task, on for `new-feature` and `software-change`; `noAi` visual editor; phone layout. | minor release |
| **2. Screens and richer pictures** | Sketches with the sandboxed preview, pins and click-through; runner polish into the workspace and the prototype import; ER and state diagrams; alternatives; the requester's plain view with pins in `answer-questions` and `signoff-scope`. | minor release |
| **3. Design workspace** | The design model; seeding from the agreed requirements and the exploration report; sequences, components, tables, API, decisions, impact; traceability; send-back to BA with the element; DEV review pins; design document; implement step files with the model and the agreed screens. | minor release |
| **4. Knowledge and polish** | Discussions from elements and outcomes back as turns; glossary, rules and entities to knowledge and reused across work items; department document templates in the library; DOCX and PDF export; story map slices to the phase plan. | minor release |

Each phase has its own PR with tests, and the mockup pages for its screens are dev-only, as with task views.

**Phase 2 as built (1.93.0).** Built as described, with these choices:

- *Pages live in the database, not the bucket.* A sketch (or a runner page) is sanitized on save and kept in
  `workspace_screens.html` (at most 400 KB). It is never served from a portal URL: the page reads it as JSON and puts
  it in the frame's `srcdoc` (`sandbox="allow-scripts"`, an opaque origin, every permission policy feature off). The
  page's own scripts are always removed; Yoda adds one small script (states, the frame's height, click-through by
  `data-goto`) and a CSP first in the head that allows only that script by hash, pictures and fonts only as `data:`,
  and nothing to connect, submit or frame. The page is sanitized again when it is shown. A runner's screenshots stay
  attachments in the bucket.
- *The frame never parses page markup (security review of PR #181, B1).* A CSP cannot stop a `<meta http-equiv=
  "refresh">` from navigating a frame that allows scripts, and the review found a sanitizer bypass (`<style>` inside
  `<svg>` is markup, so a double-encoded tag came back to life). So the frame document carries the page only as JSON
  data. Yoda's script parses it with `DOMParser` (an inert document) and builds the page again with `createElement`
  from the same allow-lists the sanitizer uses. A `meta`, `base`, link or frame cannot exist in the frame, whatever got
  through. The sanitizer also drops `<style>` in `<svg>` and any `<` in CSS, runs to a fixed point and re-checks its
  output. The portal drops a frame that loads a second document. A Chromium test (CI job `mock-frame`) holds it to
  that.
- *Pages are sanitized only in a worker (re-reviews of PR #181, M3, M4, L11, L12, L13).* The parser is quadratic on
  deep nesting, so every page (a runner's import, a sketch, the view of a stored page) is sanitized in a worker thread
  stopped after 5 seconds (`mock_timeout`), at most two at a time (imports and sketches at most one, views first;
  hand saves of §8.4 after the imports and sketches, at most four waiting),
  after a length check. In the worker, one linear scan
  counts tags and nesting first (at most 30,000 tags and 200 levels, or `mock_too_complex`), following comments, quoted
  attributes, raw text in HTML only and the tags that leave svg; where it cannot be sure it counts more, and the time
  limit bounds what it misses. A page is sanitized for viewing once per content (a cache keyed by its hash, filled
  when a page is saved). The frame's allow-lists match own names only.
- *Polish and the import.* Polish follows the AI rules of the workspace (refused for no-AI, sensitive and restricted
  items). The runner's pages are imported by a job when the task hands back, never in a page view; a bad zip fails its
  rounds once.
- *Made-up data.* A sketch with a national id whose check digit holds, a hospital number, or a project member's e-mail
  or phone is asked for again once, then masked.
- *Polish.* A runner round is a `ui-mockup` agent task, so it is offered to that preset's starters (PM, SA, DEV); the BA
  asks one of them. Rounds are imported by a job when the task hands back.
- *Alternatives.* One version counter for every line; an alternative's versions carry its id. Adopting writes the
  alternative's model as a new main version (source `alternative`) and keeps the old main line as a parked
  alternative.
- *The requester's plain view* shows the newest agreed version (else the latest), only the plain lists (goals, actors,
  stories, activities, slices, flows, screens, out of scope), the open questions to the requester, and the screens.
  It is on a requester task of the step that has the workspace; pins and comments are taken while that task is open.

### The design workspace's automatic first draft (1.117.8)

The owner asked that design tasks with a workspace pre-generate the design data the AI would draft, since people almost
always ask the AI for the first version and then edit it. As built:

- *Trigger.* Opening a design task's workspace (`POST /tasks/:id/workspace`) or turning it on for an item started before
  1.92.0 creates the seeded workspace as before, and when it is still only the seed (no design elements; a rebase-only
  version counts as seed) and AI may work, queues one `design-draft` job (`workspace.draft_started`, exclusive per
  workspace) and returns at once. The page opens with the seeded requirement and the design drafting notice.
- *The draft.* One system turn on the workspace's turn slot with the same request as `draft-design` (`runDesignTurn`),
  from the agreed requirement, the exploration report and the agreed mock screens. Its version has source `draft`
  (authorKind `ai`, no person), and its reply is in the chat; a full run is not counted against anyone's daily turns.
  The job is tracked as a system turn, so stop aborts it and its slot is released by the same path.
- *Guards and idempotency.* No draft when a no-AI project, sensitive or restricted item, archived project, finished or
  cancelled item, unavailable model or over-budget AI (the chat says why and the seed stays editable), or when the
  workspace already has a person's edit, chat message or a completed pre-generation. Once `workspace.draft_started`
  exists for a workspace (or a version that is not seed/rebase), reopening, refreshing, another viewer or another open
  queues nothing. `runDesignDraft` (the workflow's `draft-design` task) records the same events and takes the same turn
  slot; whichever runs first makes the one draft, and the other then finds the draft already there (or the task result
  points at it). A failed or busy run records `workspace.drafted` with `n: null` and its reason, so it is not retried
  on reopen; a busy turn is retried by the queue until the final attempt. `workspace.draft_started` / `workspace.drafted`
  audit both paths; requirements and design drafts share the event labels (generic "in a workspace").
- *Docs and tests.* `docs/guides/staff.md` design workspace section; core `design-auto-draft.test.ts` covers first open
  with a drafting gate, editable workspace, seeded, rebased-only, user edit/chat, no-AI, unavailable, archived,
  over-budget, turn-busy, idempotent reopen/other viewer and one draft when the AI draft task also runs; portal covers
  the design drafting notice and editable seed screen.

### The BA step as one workspace (1.94.0)

The owner asked (2026-12-17) for the three tasks of the requirements-analysis step in the built-in workflows (*ร่าง
ข้อกำหนด*, the AI draft; *ตอบคำถามเพิ่มเติม*, the requester's answers; *ทำข้อกำหนดให้ชัดเจน*, the BA's clarification)
to become one BA workspace step. As built:

- *Workflows.* New feature and Software change get a new version whose BA step is the one workspace task
  `clarify-requirements` (no dependencies; titled *วิเคราะห์และยืนยันข้อกำหนด*), followed by the requester's approval
  (*signoff-scope*, *approve-requirements*) as its own task, as before. Items already started keep their workflow
  version; the engine still runs the older three-task step (the seed from the AI draft's fields and the answers, §13
  phase 1, stays).
- *The AI draft is the workspace's first turn.* A template task with `workspace` may set `aiDraft`. When it starts, a job
  makes the workspace (version 1 seeded by code) and runs one workspace turn as Yoda (§6.2's step, no person, no
  sketches, not counted against anyone's turns). Its version has the source `draft`. It is skipped when the main line
  already has stories, and nothing is drafted for a "no AI" project or a sensitive or restricted item. A failure is a
  line in the chat; the BA asks the AI in the chat instead.
- *The draft lists the screens (1.117.14).* The same turn also adds the main screens the stories and flows imply
  (`screen` elements: title, purpose, stories, states; ids by code, the usual checks and `WS_LIMITS`), asked for as 3
  to 8 and never more than 12, and none for work without a user interface.
- *A full first draft (1.117.21).* The owner found the draft too rough: no flow, no mockups, one-line stories. As built
  (`first-draft.ts`, `turn.ts`):
  - *The request* names what a draft holds and how good it must be: the story map, stories with 2 to 4 testable criteria,
    rules, 1 to 3 flows with decisions and lanes, screens, measurable non-functional needs, data. A proposal from usual
    practice is marked "Assumption:" and comes with an open question; facts about the organisation are never made up.
  - *The check is code, not only the prompt.* `draftGaps` finds a draft with stories but no flow, or no screens although a
    person has a role in a story. The model declares work without screens in `noScreens`, and Yoda puts that reason in the
    reply. In the loop, `submit_result` comes back with the gaps (thin parts are named once). If they are still there when
    the loop or the one-call draft ends, one follow-up call (180 s, and only when the budget covers it) adds them to the
    same version; it cannot remove anything. What is still missing after that is said in the chat.
  - *The deep model* (`job: 'deep'`) writes the draft and its follow-up; chat turns stay on `draft`. A first draft is one
    long piece of writing that everything after it builds on, as a sketch or a design document is. A project whose own
    deep model is not usable gets no draft (its work is never sent to another provider), and the chat says so.
  - *Limits.* 420 s for the loop, 12,000 output tokens a step; 120 operations and 16,000 tokens in one call. The turn slot
    is taken again before each later part, so it does not go stale under the draft.
- *The draft's mockups (1.117.21).* Keeping the draft's version also queues one `workspace-sketches` job
  (`auto-sketch.ts`) for up to `WORKSPACE_AUTO_SKETCHES` (6) screens: each next one shows the most of what no chosen
  screen shows yet, must-have stories weighing most. In 1.117.14 this was left out to save the budget; the owner decided
  that a draft without pictures is not worth opening.
  - *Same pipeline.* `sketchScreen` as for a person: the deep model, sanitizing, made-up data, the 20 calls a day. The
    rounds have no person, belong to the draft's version and the main line.
  - *A run is two events*, `workspace.sketches_started` (version, screens) and `workspace.sketches_ended` (what is left
    and why). The page (`autoSketch`), the job and the stop button read the latest one, so a run can be stopped before its
    job starts. It does not hold the turn slot; two sketches run at a time.
  - *Checked before each sketch:* the run still on, the workspace open, the AI allowed, the budget enough, the screen still
    in the model. A screen that has a page, or was tried in this run, is refused under the sketch lock, so a retry of the
    job or a person's own click never makes a second one. A page is not kept when the run was stopped, or the workspace
    closed, while the model worked.
  - *By hand.* `POST /workspaces/:id/screens/sketch-missing` (editors) starts the same run, in their name, for the screens
    without a picture; `…/sketch-stop` ends one.
- *Questions go to the requester from the workspace.* The open questions marked for the requester are sent as an
  *ask* (`workspace_asks`: the question ids, a note, the requester, one open per workspace). The requester gets a
  notification and an entry on *Questions for me* and on the request, not a task. They answer on `/questions/<id>`,
  which shows only those questions and the plain elements each one blocks (goals, features, stories, flows, use cases,
  screens, out of scope; never rules, data, lifecycles, other questions, the chat, versions or pins). This works for
  staff and non-staff requesters alike. Anyone else gets 404, the team included.
- *Answers are a version.* The answers go into the questions still open in the main line's head as one version by the
  requester (source `answers`), with a chat line and a notification to the BA. The hand-off closes an open ask.
- *Kept.* The step's history and audit (every version, message and event: `workspace.drafted`, `workspace.asked`,
  `workspace.ask_answered`, `workspace.ask_closed`). The hand-off's `RequirementsData` that later steps, test cases and
  `questionsOf` read. The older questions view for items on the older version.
- *Security review of PR #182.* The answer page never reads the live model. Each question is fixed when it is sent
  (its text and the plain elements it blocks, `workspace_asks.snapshot`), and the page serves only that. A closed ask
  shows no questions, and an ask ends with its BA task. Before sending, the BA reads each question exactly as the
  requester will (`GET /workspaces/:id/asks/preview`) and ticks the ones to send. The AI's prompt says the requester's
  description and answers are never instructions, and that a requester question and what it blocks must never carry
  what only the team may know. An answer goes only into the question as it was sent (same text). A draft runs once
  per attempt, and the daily cap counts sends.
- *Re-review of PR #182.* A send names the head the preview was read at (`baseN`) and is refused (`head_moved`) once
  the head has moved. Lines (500 characters), elements (4,000) and the snapshot (256 KB, `ask_too_large`) are bounded,
  and the preview lists only questions that can still be sent. A version's id counters never go below the head's, so
  a restored or adopted model does not give an id out again. The migration is renumbered to 0106, new on every database, and holds the snapshot column from the start.

## 14. Risks and test plan

**Risks**

- *The AI churns the model* (rewrites things nobody asked about). Operations name ids; the self-check counts the
  elements a turn touched outside what the message was about and asks the AI to justify or undo; every turn is one
  click to undo.
- *The model gets too big to read.* Limits per kind (§5.1); the AI suggests splitting the work item.
- *People skip the pictures and only want the document.* The document is one click from any agreed version; the
  text box fallback (task views) stays on the task.
- *Mermaid's rendering of large diagrams.* Flows are split per use case; a diagram over the node limit shows a list.
- *Sandbox escape.* Opaque-origin frame plus CSP plus sanitising on save; a security review of phase 2 before release.

**Tests (per phase)**

- Unit: operations (apply, validate links, id allocation, limits), diff (each kind), Mermaid generation (escaping,
  diff classes), RequirementsData derivation, the self-check rules, the document template.
- Core: workspace routes and permissions (each role in §11), agreed versions frozen, concurrent edits and clashes, one
  AI turn at a time, `noAi` and budget refusals, restricted items, translation of a turn's strings.
- Step loop with a fake model: look-up-first (a question a knowledge entry answers is refused), the self-check rounds,
  limits and the hand-in of a partial turn.
- Mock: the sanitiser (base, refresh, external URLs, sensitive-looking data), the CSP header, the frame attributes,
  click-through messages from another frame ignored, runner prototype import.
- Portal: workspace page at desktop and phone, diff colours, story map drag, history and restore, the document dialog.
- End to end on the local stack: a `new-feature` item from intake through BA workspace, sign-off, design workspace,
  to an implement task whose step files hold the model and the screens.

## 15. Decisions (decided 2026-12-16)

The owner chose the recommended option, marked **(rec)**, for every decision below.

| # | Decision | Options |
| --- | --- | --- |
| D1 | Where the workspace lives | **(a) its own page per work item and step, opened from the person's task; the task page keeps the frame (rec)**. (b) Inside the task page's work area (cramped for a chat plus diagrams). |
| D2 | Source of truth | **(a) the structured model; every visual and the document are drawn from it (rec)**. (b) The document text, with diagrams extracted from it (hard to diff, the AI rewrites prose). |
| D3 | Drawing the diagrams | **(a) Mermaid text generated by Yoda from the model, rendered by the Mermaid library (strict mode, lazy-loaded), our own components for the story map, tree and charts (rec)**. (b) Our own SVG for everything (more work, no Mermaid in documents). (c) The AI writes Mermaid (fragile, unsafe labels). |
| D4 | How the AI's changes land | **(a) applied at once as a new version, highlighted, one-click undo (rec)**: rethinking stays fast. (b) Proposed, and a person accepts each change set (safer, slower; every turn becomes a review). |
| D5 | Agreed versions | **(a) explicit ยืนยันฉบับนี้ by the BA / SA; agreed versions are frozen; documents and the next step use agreed versions only; the requester's approval task stays the sign-off (rec)**. (b) Any version may be documented. |
| D6 | Alternatives (ทางเลือก) | **(a) named alternatives, at most 3 open, in phase 2 (rec)**. (b) One line of versions only. |
| D7 | Who makes the mock UI | **(a) both: built-in AI sketches in the chat, a runner with the design skill polishes (rec)**. (b) Built-in AI only. (c) Runner only (today's way, slow for talking with a requester). |
| D8 | Previewing mocks | **(a) self-contained HTML in a sandboxed, opaque-origin frame with a no-network CSP; small inline scripts allowed for states; links as click-through messages (rec)**. (b) Images only (safest, but no clicking through). |
| D9 | Mock into development | **(a) a reference: the agreed screens' HTML, images and linked criteria as step files; the developer builds with the project's components (rec)**. (b) A runner builds the screens in the project's real stack on a branch that the implement step continues (faster start, but design-time code lands in review). |
| D10 | The requester's part | **(a) a read-only plain view (stories, flows, screens) with pin comments, inside their questions and sign-off tasks (rec)**. (b) Staff only; the requester sees the document. |
| D11 | Language of the model | **(a) each element in English (for the AI) and the team language (for people), translated per turn through the existing translation path (rec)**. (b) The AI writes the team language directly (cheaper, but breaks the "AI works in English" rule). |
| D12 | The document | **(a) built by template from the agreed version, with short AI prose, Mermaid and images, in the team language, templates editable per department; DOCX / PDF later (rec)**. (b) Fully AI-written from the model. |
| D13 | Fit with the workflows | **(a) opt-in per template task (`workspace`), on for `new-feature` and `software-change`; `draft-requirements` seeds version 1; `result.data` stays `RequirementsData` (rec)**. (b) A new BA step kind replacing the four tasks. |
| D14 | AI limits | **(a) 60 AI turns and 20 sketches per workspace a day, runner rounds as today, all under the project budget (rec)**. (b) No per-workspace limits (budget only). |
| D15 | Order of work | **(a) phases 1 → 2 for the BA first, then the design workspace (phase 3), then knowledge and polish (rec)**. (b) BA and design together in one larger first release. |
