# Teammates in a workspace: ชวนเพื่อนร่วมทีมมาทำงานออกแบบด้วยกัน (proposal)

Status: **approved 2026-12-18: the owner approved every §12 recommendation (D1–D15) as written ("Yes, as
recommended").** Phase 1 (§11) is built next as its own release. Based on main at 1.96.0.

Owner's idea (2026-12-18): "For one work like designing, that we now have a workspace, can we support adding a
teammate to finish it together?"

Inputs read: the requirements and design workspace proposal (`requirements-workspace.md`, built in 1.89.0 – 1.96.0),
the workspace code (`apps/core/src/workspace/service.ts`, `turn.ts`, `screens.ts`, `design.ts`, `asks.ts`,
`routes/workspaces.ts`), the live stream (`routes/stream.ts`, `live/bus.ts`, `live/viewers.ts`), project visibility
(`work/queries.ts`), notifications and their channels (`notifications/`), and the workspace page
(`apps/portal/app/pages/workspaces/[id].vue`).

## Summary

- **Yes, and most of the hard part is already built.** A workspace keeps every change as a version with its author,
  merges two people's edits when they touch different elements, refuses a clash with a clear message
  (`changed_since`), runs one AI turn at a time, and shows who agreed which version. What is missing is the
  **people part**: there is no way to name a teammate, you cannot see who else is in the workspace, and the page
  does not refresh when someone else changes something.
- **A teammate (เพื่อนร่วมทีม) is added to the workspace, not to the workflow.** The step keeps one task and one owner
  (the assignee). The owner hands in, as today. Teammates edit, chat with the AI and comment. The timeline, the
  step and the hand-off shape do not change.
- **Who adds whom:** the task's assignee, a PM of the project or an admin adds **project members** (phase 1). People
  outside the project come later and only with care, because the AI chat reads the project's knowledge and code.
- **Roles:** co-editor (แก้ไขร่วม) in phase 1; commenter (แสดงความเห็น) and viewer (ดูอย่างเดียว) in phase 2.
- **Working together live:** avatars of who is here and what they are looking at, an "editing US-7" hint, the page
  refreshing by itself when someone else makes a version (over the live stream Yoda already has), and **one shared
  AI chat** where everyone sees whose turn is running.
- **Splitting the work** (phase 2): give a story activity, a screen or a diagram to a teammate, and a short checklist
  of who does what, inside the same workspace.
- **Three phases** (§11). Phase 1 is small: add and remove co-editors, presence, live refresh, per-person history,
  and notifications.

## 1. What Yoda has today (1.96.0)

| Part | Today | What it means for teammates |
| --- | --- | --- |
| Who may change a workspace | `canEditWorkspace`: an admin, any **BA, PM or SA member of the project**, or the **assignee** of the workspace's live task. | A BA, PM or SA of the project can already edit. A **DEV, QA, UX person or a second BA from another project cannot**, even when the owner wants them. That is the gap a teammate fills. |
| Who may see it | `visibleWorkspace`: staff who are **members of the project** (or an admin). Requesters get the plain view of their own task only. | A person outside the project sees nothing today. Adding them means a new, narrow grant (§9.2). |
| Versions | Every person's edit, restore and AI turn is a version with `authorId`, a summary and counts; one person's edits within a minute fold into one version. 500 versions kept. | Per-person history is mostly a filter and a colour; the data is there. |
| Two people editing | `POST /workspaces/:id/ops` sends a `base` version. If the head moved, operations on other elements apply on top; one on an element that changed since is refused with `409 changed_since` and the ids, and the page reloads. | **Merge by element with a conflict notice already works.** No hard locks are needed for the model. |
| Mock screens | Saving a screen by hand names its `baseRoundId`; a newer round gives `409 screen_changed`, a sketch or polish running gives `screen_busy`. | A whole page is one unit: two people editing the same screen by hand means one of them loses their work. This needs a soft lock per screen (§5.3). |
| AI chat | One thread per workspace (and per alternative). One turn at a time (`turnStartedAt`, `409 turn_running`). 60 turns a day per workspace, 120 a day per person. The live steps go to **the asker only**. | A shared thread exists; others just cannot see a turn running or whose it is. |
| Agreeing | Any editor may agree a main-line version. 1.95.1 shows "agreed by its own editor" in the history and on the timeline (`own_edits`), and does not block it (owner decision). | The rule stays. With several editors it matters more to see **who** edited since the last agreement. |
| Hand-in | Only the assignee of a person's task hands in (`canHandOff`). | Stays: the owner hands in. |
| Live stream | `GET /stream` (SSE) per person. Every recorded event is published after commit to staff who can see the project, including `workspace.version_created` and `workspace.agreed`. | The events teammates need are **already sent**; the workspace page does not listen to them yet. |
| Notifications | In Yoda (bell), email, LINE and Telegram, by each person's preferences. | "You were added", "@mention" and "your part is ready" fit the existing kinds. |

## 2. Who adds a teammate, and whom

### 2.1 Who may add or remove

| Who | Add | Remove |
| --- | --- | --- |
| The task's assignee (the owner of the work) | yes | yes |
| A PM of the project | yes | yes |
| An admin | yes | yes |
| A BA / SA member (edits by role today) | no (proposal), see D1 | no |
| A teammate | no | only themselves (leave) |

The owner of the work decides who helps; the PM can step in when the owner is away. Allowing every editor to add
people quickly turns a small team into the whole department.

### 2.2 Whom

| Whom | Phase | How |
| --- | --- | --- |
| **Project members** (any role: DEV, QA, BA, SA, PM) | 1 | Picked from the project's people. No new visibility: they already see the project. |
| **Any staff, not in the project** | 3 (D2) | Either add them to the project first (the normal way, with the PM's say), or a narrow **guest** grant that shows this workspace only and turns the AI chat off for them (§9.2). |
| **People outside the organisation, requesters** | not as teammates | Requesters already get the plain view and asks (1.94.0). That stays their way in. |

A workspace takes **at most 8 teammates** (D13): enough for a design team, small enough to keep presence and
notifications calm.

## 3. Roles

| | Co-editor (แก้ไขร่วม) | Commenter (แสดงความเห็น) | Viewer (ดูอย่างเดียว) |
| --- | --- | --- | --- |
| Read, history, compare | ✓ | ✓ | ✓ |
| Pins and comments on elements and screens | ✓ | ✓ | – |
| Edit by hand (story map, diagrams, screens), alternatives, restore | ✓ | – | – |
| AI chat (counts on their own daily turns) | ✓ | – | – |
| Sketch screens, send a polish round to a runner | ✓ | – | – |
| Agree a version | see D5 | – | – |
| Generate the document (preview) | ✓ | ✓ | ✓ |
| Hand in the task | – (owner only) | – | – |
| Add or remove teammates | – | – | – |

Project members already read every workspace of their project, so "viewer" only matters for guests (phase 3) and to
put someone in the people list so they get notified. **Phase 1 ships co-editor only** (D3).

People who edit by role today (BA, PM, SA members, admins) keep doing so. In the people panel they show as
"แก้ไขได้ตามบทบาท" (can edit by role), so the team sees everyone who can change the work, not only the added ones
(D4).

## 4. How it fits the workflow step

### 4.1 One task, several people (recommended)

```mermaid
flowchart LR
  O["Owner<br/>(task assignee)"] -->|adds| T1["Teammate A<br/>co-editor"]
  O -->|adds| T2["Teammate B<br/>co-editor"]
  subgraph W["One workspace, one task"]
    direction TB
    V["Versions<br/>(each with its author)"]
    C["Shared AI chat<br/>(one turn at a time)"]
  end
  O --> W
  T1 --> W
  T2 --> W
  W -->|"agree a version"| A["Agreed version"]
  A -->|"owner hands in"| N["Next step<br/>(as today)"]
```

- The step keeps **one task**. Its assignee stays the **owner**: they are on the task card, the timeline, the due
  date, the SLA and the reports, as today. Teammates show as small avatars on the task card ("+2 ช่วย").
- Teammates do not get their own task, so the step does not wait for anyone extra and no workflow template changes.
- **The owner hands in.** A teammate can tell the owner "my part is done" (phase 2 checklist, §6), which notifies
  them.
- **Reassigning the task** keeps the teammates: they were added to the workspace, and the new owner sees them and may
  remove them. The old owner stays as a teammate only if the new owner keeps them (they are listed as "previous
  owner" and removed after 7 days unless kept; D12).
- **A send-back** (the item comes back to the step) keeps the teammates: the workspace moves to the new attempt of the
  task as today (`takesOver`), and the people list moves with it.
- **Time:** a teammate's time is not on the task. Phase 3 suggests worklog lines for them from their versions and
  turns, as the worklog does for tasks today.

### 4.2 Sub-tasks per teammate (not recommended now)

A real task per teammate inside the step ("design the payment screens", assigned to B) gives each its own due date,
place in "my work" and hand-in. It is heavier: the step's completion rule, send-back, reassign, phases and reports all
learn about extra tasks that no template defines, and the workspace must decide which task "owns" a version. The
light checklist in §6 gives most of the benefit. Keep sub-tasks as a later option if teams ask for due dates per part
(D6).

## 5. Working together live

### 5.1 Presence: who is here, and what they are doing

- A row of **avatars** at the top of the workspace: everyone with the page open in the last 30 seconds, with a dot in
  their colour. Hover: name, the tab they are on (story map, diagrams, screens, document) and what they have open
  ("กำลังแก้ US-7", "กำลังแก้หน้าจอ ชำระเงิน").
- The element someone has open in an edit dialog, or the screen in the hand editor, gets a small coloured ring and
  their initials on the story map, the tree and the screen list.
- How: the page sends a small **heartbeat** every 15 seconds and whenever the focus changes
  (`POST /workspaces/:id/presence { tab, elementId, editing }`). Core keeps it in memory, per workspace, like
  `live/viewers.ts` does for the stream, and publishes a `workspace.presence` live event (only to people who may see
  the workspace). Nothing is written to the database; a person who closes the tab fades out after 30 seconds.

### 5.2 Live updates

- **Transport: the SSE stream Yoda already has** (`/stream`, D7). The events are already there:
  `workspace.version_created` and `workspace.agreed`. New ones: `workspace.presence`, `workspace.message` (a chat
  message was added), `workspace.turn` (an AI turn started or ended, and by whom), `workspace.members` (people
  changed). All carry ids and short labels only; the page then reads the view through the normal route, so every
  read goes through the same checks.
- **On a new version by someone else:** the page refreshes the model in the background (debounced, at most once a
  second) and briefly marks the changed elements in the author's colour ("ภัทรา เพิ่ม US-12"). If the person has an
  edit dialog or the screen editor open, nothing under them moves: a bar says "มีฉบับใหม่ (ฉบับ 42) โดย ภัทรา" with
  **ดูการเปลี่ยนแปลง**, and their save still goes through the `base` check.
- **Fallback:** when the stream is down (a proxy that buffers SSE), the page looks again every 20 seconds while it is
  visible, as the first-draft poll already does.
- WebSocket is not needed: everything a person sends goes through the normal HTTP routes, and the stream only tells
  the page to look again.

### 5.3 Conflicts: merge by element, soft locks only where merging cannot work

| Where | Rule | Why |
| --- | --- | --- |
| The model (stories, rules, flows, entities, diagram nodes, story map moves) | **Merge by element, as today.** Different elements: both changes go in. The same element changed since my base: `409 changed_since`, and the page shows "ภัทรา เพิ่งแก้ US-7" with their version and mine side by side, **ใช้ของฉัน** (apply mine on top) or **ใช้ของเขา**. | It already works and almost never blocks. Presence makes clashes rare: you see the ring before you open the element. |
| A mock screen in the hand editor | **Soft lock per screen.** Opening the hand editor takes the screen for that person ("ภัทรา กำลังแก้หน้าจอนี้"); others can look, not open it. The lock ends on save, on close, after 2 minutes without a heartbeat, or when the person who holds it is removed. The owner or a PM may **take it over** (the holder is told; their unsaved work stays in their browser to copy). | A page is saved whole; merging two people's edits of one page would lose one of them. |
| The AI chat | One turn at a time per workspace (as today). See §5.4. | The AI changes many elements in one turn. |
| Last writer wins | **Not used.** | Silently losing someone's work is the one thing a team tool must not do. |

### 5.4 The shared AI chat

- **One thread that everyone sees** (D8). Each message shows its author's avatar, so "add a field for the
  insurance number" is clearly ภัทรา's, and the AI's reply is under it. A thread per person would split the
  reasoning, and the AI would not know what it agreed with the others.
- **Whose turn runs:** one at a time per workspace, as today. While ภัทรา's turn runs, everyone sees its live steps
  (today they go to the asker only) and a line "AI กำลังทำตามที่ ภัทรา ขอ". In phase 1 a second person gets the
  friendly "wait for ภัทรา's turn" (today's `turn_running`), with the button turning back on when the turn ends.
  Phase 2 adds a short queue: one waiting message per person, at most 3 in line, run in order.
- **Who can stop a turn:** the asker, the owner or a PM. Today a turn stops when the asker's request closes; with
  others watching it keeps running until it ends, unless it is stopped.
- **Budget:** a turn counts on the asker's daily turns (120) and on the workspace's (60), as today. With three or four
  people 60 a day may be tight: phase 2 lets the PM raise the workspace's daily turns, up to a project setting (D9).
  The project's AI budget and `noAi` apply as always. Each person sees "เหลือ 12 ครั้งวันนี้ (ของคุณ) · 31 (ของงานนี้)".
- **Alternatives:** a teammate can work on an alternative (ทางเลือก) while the owner works on the main line. The chat of
  an alternative is that alternative's thread, as today. This is the clean way for two people to try two directions
  at once.

## 6. Splitting the work (phase 2)

- **Give a part to a teammate:** a story activity (a column of the story map), a screen, a diagram or a group of
  entities gets an **ผู้รับผิดชอบ** (person in charge). It is a small tag on the element, shown as their avatar. It does
  not lock anything: everyone may still edit it; it says whose job it is.
- **Who does what (checklist):** a short list at the top of the workspace, one line per part: the part, the person,
  and a tick "เสร็จแล้ว". Lines are made from the tags above, or typed ("ตรวจ rule ทั้งหมดกับฝ่ายการเงิน"). Ticking a
  line notifies the owner. The owner sees at a glance what is still open before agreeing and handing in.
- **The AI respects it:** "do my part" in the chat means the elements tagged to the asker; the AI's change card warns
  when a turn changes someone else's part ("เปลี่ยน 2 อย่างในส่วนของ ภัทรา").
- The tags and the checklist live in the workspace (not in the requirement model), so they never reach the SRS, the
  design document or the next step.

## 7. Notifications

| Event | Who | In Yoda | LINE / Telegram / email |
| --- | --- | --- | --- |
| You were added to a workspace (with the owner's note) | the teammate | ✓ | ✓ (by their preferences) |
| You were removed | the teammate | ✓ | – |
| @mention in the chat or a comment | the person mentioned | ✓ | ✓ |
| A part was given to you / ticked done | the teammate / the owner | ✓ | ✓ for "given to you" |
| A version was agreed | owner and teammates | ✓ | – |
| Someone else made a version | nobody | – | – (shown live on the page only; too noisy) |
| The task was reassigned or sent back | teammates | ✓ | – |

LINE and Telegram messages hold only the work item's title, the person and a link, never model text: the chat can
hold requirement details, and those channels are outside Yoda.

## 8. History, audit and agreeing

### 8.1 Per-person history

- The history list already shows each version's author. It gains a **person filter** ("แสดงเฉพาะของ ภัทรา"), and each
  version shows its author's avatar in their colour.
- **"What changed since I last looked":** the page remembers, per person, the head they last saw, and marks
  everything newer with the author's colour, as the new/changed marks do today.
- Folding stays per person: a person's edits within a minute make one version; two people's edits never fold into
  one.
- On the timeline of the work item: `workspace.member_added`, `workspace.member_removed`, `workspace.member_left`,
  `workspace.screen_taken_over` (phase 2), with who did it. Versions stay out of the timeline as today.

### 8.2 Agreeing (ยืนยันฉบับนี้) with several editors

- **Owner decision kept:** an author may agree their own version. 1.95.1 already flags it ("ยืนยันโดยผู้แก้เอง").
- With teammates the history shows **everyone who edited since the last agreed version** next to the agree button
  ("แก้ไขโดย: ภัทรา, สมชาย, AI"), so the person agreeing knows whose changes they are agreeing to.
- **Who may agree** (D5, recommended): the owner, and the people who may agree today (BA / PM / SA members, admins).
  A co-editor who is only a teammate may not agree in phase 1: agreeing says "this is what we take to the requester",
  which is the owner's call. The team can change this per workspace later if it wants.

## 9. Security

### 9.1 Rules for every route

- **One check function**, `workspaceAccess(db, me, ws) → 'owner' | 'editor' | 'commenter' | 'viewer' | null`, used by
  every workspace route instead of `canEditWorkspace` and `visibleWorkspace` today. It reads, in order: archived
  project (read only), admin, the live task's assignee, BA / PM / SA project roles, and the workspace's members (not
  removed, and for project members only while they are still in the project).
- **Project membership still counts:** a teammate who leaves the project or stops being staff loses access at once,
  even if the member row is still there (as the shared space does today).
- **Cross-project:** a member row belongs to one workspace; the person picker searches only people of the workspace's
  project (phase 1), and the add route checks it again on the server. Ids from another project give 404, as today.
- **Restricted and sensitive items:** a teammate is never added to a restricted item's workspace unless they could
  see the item already; guests (phase 3) are never added to one.
- **Every read, not just writes:** screen pages, versions, diffs, the document preview, pins and the presence stream
  all go through the same check. Live events carry ids only and go to people the check allows.

### 9.2 People outside the project (phase 3)

The AI chat reads the project's knowledge, decisions, related items and linked repositories. A guest who could chat
would see project data they cannot see on its own. So a **guest** (staff, not a project member) is limited to:
the workspace's model, screens and document, comments, and hand edits if they are a co-editor; **no AI chat, no
polish, no project knowledge panel**; their reads and changes are audited like any member's. The PM must approve a
guest (the owner proposes). The simpler alternative is to add the person to the project the normal way (D2).

### 9.3 Removing a teammate mid-work

- Access ends **at once**: the next request gets 403 and the page closes the workspace with "คุณถูกนำออกจากงานนี้".
- Their versions, messages and comments stay, under their name; nothing is rolled back.
- An AI turn they started is **stopped** (it would change a model they can no longer see); a runner polish round they
  started finishes (it has been paid for) and its result comes in as a version by the system, noting who asked.
- A screen lock they hold is released; their presence is removed; parts given to them become unassigned and the owner
  is told.

### 9.4 Rate limits

- Adding or removing people: 20 an hour per person, 8 teammates per workspace.
- Presence heartbeats: 8 a minute per person per workspace (the page sends 4), dropped quietly above that.
- Every existing limit (changes 60 a minute, 600 an hour; sketches, pins, polish, hand saves, turns) stays **per
  person**, so a team gets more room than one person, while the workspace's daily turns stay shared.

## 10. Data and API sketch

```text
workspace_members
  workspace_id, person_id, role ('editor' | 'commenter' | 'viewer'), guest boolean,
  added_by, added_at, note, removed_by, removed_at, reason
  unique (workspace_id, person_id) where removed_at is null

workspace_parts            (phase 2)
  workspace_id, element_ids text[], label, person_id, done_at, done_by

workspace_screen_locks     (phase 2; or in memory, with the row as the fallback)
  workspace_id, screen_key, person_id, taken_at, heartbeat_at
```

| Route | Who |
| --- | --- |
| `GET /workspaces/:id/members` | anyone who may see the workspace |
| `POST /workspaces/:id/members { personId, role, note }` | owner, PM, admin |
| `DELETE /workspaces/:id/members/:personId { reason }` | owner, PM, admin; a member for themselves |
| `POST /workspaces/:id/presence { tab, elementId, editing }` | anyone who may see the workspace |
| `POST /workspaces/:id/screens/:key/lock` / `DELETE …/lock` (phase 2) | co-editors |
| `POST /workspaces/:id/turn/stop` | the asker, owner, PM |

The view (`WorkspaceView`) gains `members`, `myAccess`, `turn: { busy, byName }` and `lastSeenN`. Core runs as one
process today (the live bus and the viewers map are in memory), so presence in memory is enough; if core ever runs as
several processes, presence and the bus move to Postgres `LISTEN/NOTIFY` together.

## 11. Phases

**Phase 1: work on it together (one release).**
- `workspace_members` with the co-editor role; add and remove by the owner, a PM or an admin; project members only;
  8 at most; the people panel (added people and people who edit by role).
- `workspaceAccess` on every route; removal mid-work (§9.3).
- Presence avatars and "editing US-7" rings; live refresh from the stream with the 20-second fallback; changed
  elements marked in the author's colour; the "new version by X" bar while editing.
- Shared chat: author avatars on messages, "AI กำลังทำตามที่ X ขอ" and the live steps for everyone; the turn stop
  button for the asker, owner and PM.
- Per-person history filter and "edited since the last agreement by …" next to the agree button.
- Notifications: added, removed, reassigned or sent back; LINE / Telegram for "added".
- Timeline events for members. Both workspaces (requirements and design) from the start.

**Phase 2: split the work and comment.**
- Commenter and viewer roles; @mentions in the chat and comments.
- Parts given to people and the who-does-what checklist; the AI's "your part / someone else's part" warning.
- The soft lock per screen in the hand editor, with take-over.
- A short turn queue (3 in line); the PM may raise a workspace's daily turns up to a project setting.

**Phase 3: beyond the project.**
- Guests (staff outside the project) with the PM's approval and no AI chat (§9.2).
- Worklog suggestions for teammates from their versions and turns.
- Sub-tasks per teammate, only if teams ask for their own due dates (§4.2).

## 12. Decisions (decided 2026-12-18: every recommendation approved)

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| D1 | Who may add or remove a teammate? | (a) owner (assignee), PM, admin; (b) also BA / SA members; (c) any editor. | **(a).** The owner of the work picks their helpers; the PM covers when the owner is away. |
| D2 | Whom may they add? | (a) project members only; (b) any staff, by adding them to the project; (c) any staff as a guest of this workspace only; (d) people outside the organisation. | **(a) in phase 1; (c) in phase 3 with the PM's approval and no AI chat.** (d) no: requesters keep the plain view and asks. |
| D3 | Which roles, and when? | (a) co-editor only; (b) co-editor, commenter, viewer at once. | **(a) in phase 1**, commenter and viewer in phase 2. Project members can already read every workspace. |
| D4 | Do BA / PM / SA members keep editing by role, without being added? | (a) yes, and they show as "can edit by role"; (b) no, only the owner and added teammates edit. | **(a).** It is how teams work today; (b) would take access away from people who use it. |
| D5 | Who may agree a version (ยืนยันฉบับนี้)? | (a) the owner and today's agreers (BA / PM / SA, admin); (b) any co-editor too; (c) only someone who did not edit since the last agreement. | **(a)**, keeping your rule that an author may agree their own version (flagged), and showing everyone who edited since. (c) would contradict that rule. |
| D6 | How does it fit the step? | (a) one task with several people, the owner hands in; (b) a sub-task per teammate. | **(a).** No workflow change; the checklist (phase 2) covers "who does what". (b) later only if teams ask for due dates per part. |
| D7 | How do pages see changes live? | (a) the existing SSE stream, with a 20-second poll when it is down; (b) a new WebSocket; (c) polling only. | **(a).** The events are already published; reads stay on the normal checked routes. |
| D8 | One AI chat or one per person? | (a) one shared thread, one turn at a time, everyone sees the steps; (b) a private thread per person on the same model. | **(a).** The AI and the team see the same conversation; alternatives cover "I want to try my own direction". |
| D9 | AI budget with a team | (a) keep 60 turns a day per workspace and 120 per person; (b) the PM may raise the workspace's turns up to a project setting; (c) add turns per teammate automatically. | **(a) in phase 1, (b) in phase 2.** (c) lets a big team spend a lot without anyone choosing to. |
| D10 | Conflicts | (a) merge by element (today) plus a soft lock only for a screen in the hand editor; (b) soft locks on every element; (c) last writer wins. | **(a).** Element merge already works; a whole-page save is the one place merging cannot. |
| D11 | Notifications outside Yoda | (a) LINE / Telegram / email only for "added" and @mentions; (b) also every agreed version; (c) none. | **(a).** Useful and quiet. |
| D12 | When the task is reassigned | (a) teammates stay, the old owner stays as a teammate for 7 days unless the new owner keeps them; (b) teammates are cleared; (c) everyone stays forever. | **(a).** The team carries on; the new owner decides. |
| D13 | How many teammates per workspace? | 4 / 8 / no limit. | **8.** |
| D14 | Which workspaces? | (a) requirements and design together; (b) design first. | **(a).** It is the same code; both benefit. |
| D15 | Removing a teammate during their AI turn | (a) stop the turn; (b) let it finish. | **(a).** It would change a model they can no longer see. A runner polish round finishes (already paid for). |

## 13. Risks

- **Noise.** Live marks and notifications can distract. Mitigation: marks fade after a few seconds, versions never
  notify, presence only shows people active in the last 30 seconds.
- **The AI changing someone else's work.** One turn can touch many elements. Mitigation: the turn's change card
  lists whose parts it changed (phase 2), and every turn can be undone as today.
- **Access that outlives the need.** Teammates stay after the step ends. Mitigation: a teammate's edit right ends when the
  item moves past the step (they keep reading, as project members); a send-back gives it back. Members are listed on
  the item so the PM can clean up; guests (phase 3) lose all access when the item moves past the step.
- **More load on the stream.** Presence events go to the project's staff, the people who may see that workspace (as
  built in 1.98.0: the stream addresses projects, and each stream caches its project check for these frequent events);
  a heartbeat is a few bytes and rate limited per person per workspace.

## 14. Follow-up: teammates on every task (built in 1.106.0)

Owner (2026-12-19): "I want to be able to add teammates in every task, not only for a workspace. They should add a
teammate to the task and it auto adds to the workspace."

- **The team belongs to the task**, keyed by its template task in the work item (`task_teams`, `task_teammates`), so
  every attempt shares it: a send-back or a PM's reopen keeps the teammates (§4.1), and a reassignment keeps the
  previous owner for 7 days (D12) on any task. 1.98.0's `workspace_members` rows moved onto their workspace's task.
- **One list with the workspace.** A workspace's team is the team of the task it is bound to; adding in either place
  adds to both. A design workspace moving from a review or an approval to the step's person's design task carries its
  teammates along (each recorded as added, `carriedFrom`; the new owner told in Yoda). Only that: never across steps
  (a closed step's workspace re-enabled from a later step), never onto a review, an approval, the requester's task or an
  AI's, and only people still staff members of the project; a kept previous owner stays with the old slot (#212 M1).
- **Which tasks.** Every person's task of every step type, while it is open, in progress or proposed. Chosen: **not the
  requester's own task** (the requester is outside the staff; their way in stays the plain view and asks, D2 d) and
  **not while an AI does the task** (an AI draft or a runner's task has no person to help; once a person takes it over,
  teammates may be added). A closed or older attempt is history. A team already on such a task (handed to the AI, or
  moved there by the migration) is dormant: no teammate rights and not on the to-do list until a person takes the task
  over (#212 M2). The owner, a PM or an admin may still remove someone from a team that takes nobody new; removal from
  the project ends a person's rows on every team in it (`project`, #212 L1).
- **What a teammate does** follows §3 and D5/D6 a: opens the task and its workspace, edits and chats there, comments,
  raises a discussion on the task; only the owner hands it in. Access follows `canSeeProject` and the §9.1 checks.
- **The to-do list** gets *ทำร่วมกับคนอื่น*: the tasks I am a teammate on, with the owner, the part given to me (the
  note when I was added, which the owner may change) and what changed since I last opened the task or its workspace
  (that task's events and its workspace's versions by others, for at most 50 tasks; #212 L4). They count in the tab
  badges and the rail badge.
- **Notifications** as §7: added (Yoda and, by preference, LINE, Telegram or email: title, who and note only);
  removed, a changed part, a new owner and a send-back in Yoda only.
- Not in this step: the per-element parts and the who-does-what checklist of §6 (phase 2); the note is the part.
