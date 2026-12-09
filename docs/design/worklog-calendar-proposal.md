# Work log and calendar: บันทึกงานประจำวัน และ ปฏิทินนัดประชุม (proposal)

Status: **proposal, waiting for the owner's decisions (§12)**. No product code until approved.
Based on main at 1.65.0. Independent of the multi-repo work running in parallel (no shared tables or files beyond
`schema.ts`, `nav.ts` and the locale files).

เจ้าของระบบอยากให้ Yoda ช่วยดูแล "ชีวิตการทำงาน" ของทีมงานอีกสองเรื่อง:

1. **บันทึกงานประจำวัน (work log sheet):** ทุกคนบันทึกว่าวันนี้ทำอะไร ใช้เวลาเท่าไร กับโครงการ / งาน / ขั้นตอนไหน
   โดยพิมพ์คุยกับผู้ช่วย AI ภาษาไทยหรืออังกฤษธรรมดา ("วันนี้แก้ bug หน้า login 2 ชม. แล้วประชุมกับทีม 1 ชม.")
   แล้ว AI กรอกให้ ผูกกับงานที่ถูกต้อง และถามกลับทีละคำถามพร้อมตัวเลือกเมื่อไม่แน่ใจ มีหน้าตารางให้ดู แก้ และเพิ่มเองได้
2. **ปฏิทินและนัดประชุม:** ปฏิทินของแต่ละคนและของแต่ละโครงการ (ประชุม กำหนดส่ง วันปล่อยรุ่น วันลา/ไม่อยู่)
   สร้างนัดประชุม เชิญ ตอบรับ/ปฏิเสธ ตรวจเวลาชน หาเวลาว่าง เตือน ประชุมซ้ำ และต่อกับระบบวาระ สไลด์ บันทึกการประชุม
   และผลลัพธ์ที่มีอยู่แล้ว สร้างนัดผ่านแชตได้ และส่งออกเป็น .ics

## 1. Summary

- **Build on what exists, do not duplicate.** Yoda already has meetings: `agendas` (title, time, attendees, chair),
  their topics (`agenda_items` with minutes and outcome), the deck builder and PPTX export, the `agenda` and
  `minutes` agent presets, decision records and `topic_actions` that turn outcomes into work items, tasks, todos and
  knowledge. The calendar **turns `agendas` into full meetings** (end time, place or online link, project, RSVP,
  recurrence) instead of adding a second meeting table. Everything that hangs off an agenda today keeps working.
- **Work log** is a new, small table (`time_entries`) owned by each person. Three ways in: the secretary chat (web,
  LINE, Telegram, since channel chat already goes to the secretary), the sheet page (week grid + day list), and
  one-click **suggestions** built by plain SQL from what Yoda already knows (tasks the person moved, runner sessions
  they own, merge requests on their items, meetings they attended, topics they answered). Suggestions need no AI, so
  they work for "do not send to AI" projects too.
- **Chat** gets a handful of tools that follow the existing patterns exactly: read tools, `propose_*` cards applied
  in the reply's transaction, and **one choice question per reply** with 2–6 buttons (as `ask_project_choice` and the
  intake question do today).
- **Privacy:** a person's log is theirs. Their PMs see only entries on their project, a stream lead only on their
  stream, admins see all. A private note field is visible to its writer only. Logs are never ranked, never compared
  between people in the UI and never sent to the AI except the person's own entries in their own personal chat
  (the same spirit as `task_kudos`, which is "never ranked and never in a report").
- **Reminders and invites** use the existing `notify()` pipeline (in-app, email, LINE, Telegram, per-kind prefs) with
  two new kinds, `worklog` and `meeting`. Email invites carry an **.ics attachment**, so a meeting lands in Outlook or
  Google Calendar without any sync. A per-person **iCal subscription URL** follows in a later phase. Two-way sync with
  Google / Microsoft 365 / CalDAV is **later, as its own proposal**.
- **Ships in four phases** (§10): work log first (standalone, highest daily value), then meetings in the calendar,
  then recurrence / free time / away / feeds / xlsx, and external sync last.

## 2. What Yoda has today

Verified on main (1.65.0):

| Area | What exists | Where |
| --- | --- | --- |
| People | `people` (staff flag via Keycloak + `staff_override`, `is_admin`, `skills`). No manager / team hierarchy. | `db/schema.ts` `people` |
| Projects and roles | `project_members.roles` ⊂ PM, BA, SA, DEV, QC, OPS, OWNER, MEMBER. The shared space (`kind = 'shared'`, งานส่วนกลาง) holds non-project work. `projects.no_ai`, `ai_budget_usd`. | `projects`, `project_members` |
| Streams | `streams.lead_id`: a stream lead, the only "lead" concept below PM. | `streams` |
| Work and tasks | `work_items` (owner, requester, `target_date`), `tasks` (assignee, state, step, attempt), the `events` timeline (actor per event). No due date on tasks; phases (`work_item_phases`) have no dates, a started phase becomes a child work item with its own `target_date`. | `work_items`, `tasks`, `events`, `work_item_phases` |
| Runner work | `agent_runs` (owner, runner, start/end, held seconds), `work_sessions` (runner session per item + task), `run_session_events`. | `agent_runs`, `work_sessions` |
| Merge requests | `merge_requests` per work item (title, url, state, pipeline); no author person id, so "my MRs" means "MRs on items where I hold the code task". | `merge_requests` |
| Releases | `release_trains` (cadence, day, time, `lead_days`, `next_departure`), `releases.target_date`. | `release_trains`, `releases` |
| Meetings | `agendas`: `title`, `meeting_at`, `attendee_ids uuid[]`, `chair_id`. No end time, place, link, project, RSVP or recurrence. Editors: admins and PMs of any project (`canEditAgendas`); every staff member views. | `discussions/agendas.ts` |
| Meeting topics | `discussions` (topics) on an agenda through `agenda_items` (summary, options, decision needed, minutes allowed, `notes` = minutes, `outcome`), deck versions, PPTX (`deck-pptx.ts`), present mode. | `discussions/*`, `pages/agendas/[id]/*` |
| Outcomes | `topic_actions` (work_item / task / topic / todo / knowledge, owner, due date, overdue cron `topic-actions-overdue` 08:00), decision records feeding knowledge. | `discussions/actions.ts`, `decision-records.ts` |
| Meeting AI | Agent presets `agenda` and `minutes` (minutes from agenda + decisions + attached transcript; decisions proposed, never recorded by the AI). | `packages/shared/src/agent-tasks.ts` |
| Notifications | `notify()` with dedupe key, live event, `notify-deliver` job; channels in-app, email (SMTP via nodemailer, text only), LINE, Telegram; per-kind prefs; 13 kinds (`task_assigned` … `action`). | `notifications/*` |
| Channel chat | LINE and Telegram messages go to the secretary as one turn (debounced); replies and cards rendered as text. | `channel-chat/*` |
| Secretary tools | read tools (`my_todo`, `project_status`, `work_item`, `search_knowledge` …), `propose_*` cards applied after the reply, `ask_project_choice` (one per reply, 2–6 buttons + "none of these"), intake `ask` (one question per reply with choices). | `secretary/tools.ts`, `project-tools.ts`, `intake.ts` |
| AI guard | `AiGateway` refuses `no_ai` projects and exhausted budgets; project budget + department budget for project-less calls; `ai_calls.feature` for cost attribution. | `ai/gateway.ts` |
| Scheduling | pg-boss crons in Asia/Bangkok (`SCHEDULES`), e.g. `weekly-summary` Monday 08:00, `secretary-sweep` every 15 min. | `jobs/queue.ts` |
| Exports | Runners can produce csv/xlsx artifacts; core has `fflate` (zip) and `pptxgenjs`, no xlsx or iCal writer. | `artifact-templates`, `apps/core/package.json` |
| Not present | Time tracking, leave / away, public holidays, working hours, RSVP, recurrence, iCal, external calendar sync. | — |

**Naming clash.** "Work log" already means the AI step log (`AiWorkLog.vue`, `ai_step_runs`, "การทำงานของ AI").
This proposal calls the new feature **บันทึกงาน** in Thai and **Timesheet** in English UI and code (`time_entries`,
`/timesheet`) so the two never mix (D1).

## 3. Feature 1: บันทึกงาน (timesheet)

### 3.1 What an entry is

One row = one piece of work by one person on one day.

| Field | Notes |
| --- | --- |
| `date` | Asia/Bangkok date. Required. |
| `minutes` | 5 … 1440, in steps of 5 (the sheet shows hours `1.5 ชม.`). Required. Optional `start_time` / `end_time` when the person gave them ("9 โมงถึงเที่ยง"). |
| `project_id` | Nullable: none = "ไม่ระบุโครงการ" (shown under the shared space in reports). |
| `work_item_id`, `task_id` | Optional, must belong to the project. A task implies its item. |
| `agenda_id` | Set when the entry is a meeting (from a suggestion or the chat). |
| `category` | `dev`, `design`, `review`, `test`, `meeting`, `support`, `ops`, `doc`, `learning`, `admin`, `other`. A small fixed list, Thai labels, so reports can group without free text (D4). |
| `description` | What was done, 1 … 500 chars. Visible to whoever may see the entry. |
| `private_note` | Up to 2000 chars, **visible only to the writer**, never exported for others, never sent to the AI. |
| `source` | `manual`, `chat`, `suggestion`. |
| `created_by` | Normally the person; an admin entering on someone's behalf is recorded. |

No approval workflow and no "submitted" state in phase 1: a timesheet that needs approving is an HR tool, which
Yoda is not (D5). Entries older than the **edit window** (department setting, default 35 days) are read-only to
their owner; admins can still correct them, and every change after the first save goes to `events` (who, what, when).

### 3.2 Logging by chat

The person writes in their personal chat (web, LINE or Telegram):

> วันนี้แก้ bug หน้า login 2 ชม. แล้วประชุมกับทีม 1 ชม.

The secretary:

1. Splits it into pieces with a duration each (the model does this; durations and dates are then **validated by
   code**: Thai and English units, "ครึ่งชั่วโมง", "เมื่อวาน", "เมื่อเช้า", ranges; the total of one day above 16 h is
   refused with a question).
2. Calls `timesheet_context` (below) to see the person's own recent work: open and recently moved tasks, today's
   meetings they attended, items with recent MRs, their focus project. "bug หน้า login" is matched against these
   first, then against `find_project` / work-item search, all limited to projects the person belongs to and **never
   `no_ai` projects** (they are not listed to the AI at all).
3. When one piece is unclear it asks **one** question with choices (`ask_timesheet_choice`, the same contract as
   `ask_project_choice`: 2–6 buttons + "อื่น ๆ / ไม่ผูกกับงาน", at most one per reply):

   > "แก้ bug หน้า login" เป็นงานไหนครับ
   > [ระบบลงทะเบียน · แก้ login ค้าง (#412)] [Portal · ปรับหน้า login ใหม่ (#398)] [ไม่ผูกกับงาน]

   "ประชุมกับทีม 1 ชม." matches today's meeting the person accepted, so it needs no question. If two pieces are
   unclear, the second question comes in the next reply (one at a time, per the intake preference).
4. Saves the entries with `log_time` (a pending action applied in the reply's transaction, like `save_note`) and
   attaches a **timesheet card**: the rows it saved, the day's total, and buttons **แก้ไข** (opens the sheet on that
   day) and **ยกเลิก** (deletes exactly these rows, for 24 h). On LINE / Telegram the card is rendered as text with
   the portal link, as cards are today.

Saving straight away (with undo) rather than a confirm-first card is a deliberate exception to the `propose_*`
pattern: the entries only affect the person's own log and are fully reversible, and the owner wants logging to be
fast (D3). A piece the AI could not link is still saved, unlinked, with its text, so nothing is lost.

The person can also ask "สัปดาห์นี้ฉันลงเวลาไปเท่าไร" or "เมื่อวานฉันทำอะไรบ้าง" (`my_timesheet`, own entries only,
private notes and `no_ai`-project entries left out), and "ย้าย 1 ชม. เมื่อวานไปงาน #412" (`edit_time`, own entries
inside the edit window).

### 3.3 Suggestions (fast logging without AI)

The sheet and the end-of-day reminder show **"วันนี้คุณน่าจะทำ…"**: candidate rows for a day built by SQL from:

| Signal | Suggested row | Time |
| --- | --- | --- |
| Meetings the person attended (accepted, or attendee of a past meeting) | category `meeting`, project of the meeting, `agenda_id` | the meeting's length (known once meetings have an end) |
| Tasks the person moved that day (`events` by actor: claimed, submitted, reviewed, approved) | the task, its item and project | empty: the person types the hours |
| Runner runs they own (`agent_runs.owner_id`) and their task | "ดูแล agent run" on that task | empty; the run's minutes are shown as context, not as the person's time |
| MRs updated on items where they hold the code task | the code task | empty |
| Discussion responses, review comments sent, topic actions done | the topic / item | empty |

One click adds a row (focus goes to the hours cell); **ไม่ใช่** dismisses it for that day
(`time_entry_dismissals`). Suggestions are computed on read, not stored, and never cost AI budget. The chat uses
the same query (`timesheet_context`), so the AI's guesses start from real work, not from the model's memory.

### 3.4 Reminders

- **End of day** (default 17:30, working days only): if the person logged nothing today, `notify(kind 'timesheet')`
  "ยังไม่ได้บันทึกงานวันนี้" with today's suggestions in the body and a link. On LINE / Telegram the person can simply
  reply with what they did; the reply goes to the secretary and is logged as in §3.2.
- **Weekly** (Friday 16:00): the week's total and days with nothing logged.
- Personal settings on the notifications page: on/off, time, which days. A department default (on or off, D6).
- Skips public holidays (`holidays`, admin-managed) and days the person marked away (§4.7). The cron job
  (`timesheet-reminders`, every 15 minutes) uses a dedupe key `timesheet:<person>:<date>` so a person is told once.

### 3.5 Views

| View | Who | What |
| --- | --- | --- |
| **บันทึกงานของฉัน** `/timesheet` | everyone on staff | week grid (rows project / item / task, columns Mon–Sun, cells hours, day totals), day list with descriptions, suggestions strip, "คัดลอกจากสัปดาห์ก่อน", month summary by project and category. |
| **บันทึกงานของทีม** `/timesheet/team` | PMs, stream leads, admins | filters: project, stream, person, week / month / range, category. Pivots: person × project, project × category, week × person. Rows open the entries (description shown, private notes never). |
| Project tab **เวลา** on `/projects/[id]` | PMs of the project, admins | the project's hours by month, by work item, by person, next to the project's **AI cost and runner minutes** for the same month (from `ai_calls` and `agent_runs`), so the PM sees human and AI effort side by side. |
| Work item side panel | PMs, the item's owner | "เวลาที่ใช้: 14.5 ชม. (คน) · 38 นาที runner · $1.20 AI". |

No ranking, no "least hours" sort by default, no leaderboard; the team view sorts by name.

### 3.6 Export

- **CSV** (UTF-8 with BOM so Excel opens Thai correctly) from every view, with the filters applied: date, person,
  project, work item, task, category, hours, description, source. Private notes only in the person's own export.
- **XLSX** in phase 3: one sheet of rows + one pivot-style summary sheet, IBM Plex Sans Thai as in the artifact
  templates. Written by a small writer on `fflate` (already a dependency) or by adding a library (D8).
- Exports are built in core, never by the AI.

### 3.7 AI budget and "do not send to AI"

- Chat logging is ordinary secretary chat: it is billed like any personal-chat turn (department budget for
  project-less calls, `ai_calls.feature = 'timesheet'` so admins see what it costs). One log turn is small; the
  chat limits that already exist apply.
- `no_ai` projects: their projects, items and tasks are **never offered to the AI** in `timesheet_context` or
  choices. If the person writes about such work, the AI saves the row unlinked with the text and says "ผูกกับงานเองได้ที่
  หน้าบันทึกงาน" (the text was the person's own choice to send). Linking by hand in the sheet, suggestions, reminders,
  views and exports involve no AI and work fully for `no_ai` projects.
- `my_timesheet` never returns entries on `no_ai` projects, nor private notes.
- With the department AI budget exhausted, chat logging stops like any chat; the sheet and suggestions still work.

## 4. Feature 2: ปฏิทินและนัดประชุม (calendar and meetings)

### 4.1 Meetings are agendas, grown up

`agendas` becomes the meeting row. New columns (all nullable or defaulted, so existing agendas stay valid):

| Column | Notes |
| --- | --- |
| `ends_at` | Default `meeting_at + 60 min` for existing rows (migration). |
| `project_id` | Optional: a project meeting shows on the project calendar and its members can see it. Today agendas are department-wide; that stays the default (null). |
| `location`, `online_url` | Free text room; an https link (Teams / Meet / Zoom). Yoda does not create the online room (D11). |
| `description` | Short purpose. The agenda proper stays the topics (`agenda_items`) plus a new `extra_points jsonb` list for items that are not decision topics ("อัปเดตความคืบหน้า", "อื่น ๆ"). |
| `general_notes` | Minutes text for the meeting as a whole (per-topic minutes stay in `agenda_items.notes`). |
| `state` | `scheduled`, `cancelled`, `held` (set once minutes or outcomes are saved or the end has passed). |
| `visibility` | `staff` (today's behaviour: every staff member sees title and time) or `private` (attendees, the creator and admins only; others see "ไม่ว่าง" on the free-time view). |
| `series_id`, `occurrence_date` | Recurrence (§4.6). |
| `reminder_minutes int[]` | Default `{15}`; the chair can change it. |

`attendee_ids` moves to a table so each person has a response:

`meeting_attendees(agenda_id, person_id, role ('chair' | 'required' | 'optional'), response ('pending' | 'accepted' |
'declined' | 'tentative'), comment, responded_at)`. The migration copies `attendee_ids` (+ the chair as `chair`,
`accepted`). `attendee_ids` stays for one release as a read-only mirror, then is dropped.

**Who may create.** Today only admins and PMs create agendas. A calendar needs everyone on staff to book a meeting,
so the proposal is: **any staff member creates and edits their own meetings**; putting topics on the agenda keeps
today's rule (the topic must be visible to them), and managing a topic's actions and decision records keeps
`canManageActions` (PM or stream lead, chairing never grants more) (D9). Requesters (non-staff) are not invited in
phases 1–3; external guests by email address come with external sync or as a small later step (D10).

URLs: `/agendas/[id]` stays (links in old notifications keep working) and is titled **การประชุม**; the nav item
"วาระการประชุม" becomes **การประชุม**, and the agenda becomes a tab of the meeting page.

### 4.2 What the calendar shows

The calendar is a read model (a union of queries), not a table of copies:

| Source | Shown as | Personal calendar | Project calendar |
| --- | --- | --- | --- |
| Meetings | timed block, RSVP chip | where attendee / creator | project meetings |
| Work item `target_date` | all-day "กำหนดส่ง" | items they own or hold an open task in | all the project's open items |
| Release trains | "ปล่อยรุ่น" at departure, "ปิดรับงาน" at departure − `lead_days` | projects they belong to | the project's trains |
| `releases.target_date` | all-day | as above | as above |
| `topic_actions.due_date` (open) | all-day "ครบกำหนดงานจากที่ประชุม" | their own | the project's |
| Away (§4.7) | all-day band "ไม่อยู่" | their own, with kind | members' (kind hidden) |
| Public holidays | shaded day | always | always |

Phases have no dates of their own, so they show through their child items' target dates; adding phase dates is
out of scope (it belongs to the phase plan, not the calendar).

### 4.3 Creating a meeting and inviting

Dialog **นัดประชุม** (from the calendar, a project, a discussion topic, or the meeting list): title, date, start / end,
attendees (people picker, with project-member shortcuts "ทีมโครงการ", "PM", "stream"), location / link, project,
visibility, recurrence, reminder, short description, and "เพิ่มหัวข้อจากเรื่องที่รอตัดสินใจ" (picks open discussions of
the project, as agendas do today).

While picking people and time it shows **conflicts** inline (warn, never block): overlapping accepted or pending
meetings, away days, holidays, outside working hours. A button **หาเวลาว่าง** opens §4.5.

On save: each attendee gets `notify(kind 'meeting')` "คุณได้รับเชิญประชุม …" with **ตอบรับ / ไม่แน่ใจ / ปฏิเสธ**.
Email invites carry an **.ics attachment** (`METHOD:REQUEST`, stable `UID` per meeting, `SEQUENCE` bumped on change)
so Outlook / Google / Apple add it to the person's own calendar with one click. Changes of time or place send an
update (`SEQUENCE+1`), cancellation sends `METHOD:CANCEL`. RSVP is recorded **in Yoda only** in phases 1–3; replies
from an external calendar app are not read back (that needs a mailbox listener, D11). The email channel's message
type gains an optional attachment list; everything else in `deliver` stays.

The chair sees responses on the meeting page and gets one notification when someone declines.

### 4.4 Agenda, deck, minutes and outcomes (the existing flow, now on the meeting)

Meeting page tabs: **รายละเอียด** (time, place, link, attendees with responses) · **วาระ** (topics + extra points,
as today) · **สไลด์** (deck builder, PPTX, present mode, as today) · **บันทึกการประชุม** (general notes + per-topic
notes; "ให้ AI ช่วยเขียน" starts the existing `minutes` preset with the meeting's data and an attached transcript) ·
**ผลลัพธ์** (decisions and `topic_actions` → work items, tasks, todos, knowledge, as today).

New glue only:

- **Before:** the day before, the chair gets "วาระพรุ่งนี้" with topics lacking a decision-needed line or a deck.
- **After:** when the meeting ends, the chair gets "บันทึกผลการประชุม" (once); attendees get the meeting as a
  timesheet suggestion with its length (§3.3). Saving minutes or an outcome sets `state = 'held'`.
- A topic decided in the meeting flows into knowledge and actions exactly as today; the calendar adds nothing there.

### 4.5 Free time

`findFreeSlots(attendees, duration, range, workingHours)`: pure code over meetings (accepted + pending, not declined),
away days and holidays; returns the earliest slots that fit everyone required, then slots that miss only optional
people (named). Working hours: a department setting (default Mon–Fri 08:30–16:30, lunch 12:00–13:00 avoided). Used
by the dialog and by the chat (`find_free_time`). Only Yoda's own data is known until external sync exists, which the
dialog says plainly ("ดูจากปฏิทินใน Yoda เท่านั้น").

### 4.6 Recurring meetings

`meeting_series(id, rule, until, count, template jsonb, created_by)` with a deliberately small rule set: daily on
working days, weekly on chosen weekdays, every 2 weeks, monthly on the n-th weekday (stored as an RFC 5545 `RRULE`
string so .ics export is direct). Occurrences are **materialised** as `agendas` rows 12 weeks ahead (a daily cron
tops them up), each with its own topics, deck, minutes and outcomes, which is what a recurring team meeting needs.
Editing offers "เฉพาะครั้งนี้" (edits the row) or "ครั้งนี้และครั้งต่อไป" (ends the series at this date, starts a new
one). Topics not finished in one occurrence can be carried to the next (as "continued" works today).

### 4.7 Away and holidays

- `away_periods(person_id, start_date, end_date, part ('full' | 'am' | 'pm'), kind ('leave' | 'training' | 'offsite'
  | 'other'), note)`. The person sets it on the calendar or by chat ("พรุ่งนี้ลาครึ่งวันเช้า"). It is a planning marker,
  **not** a leave request: no approval, no balance, no HR export (D7). Others see only "ไม่อยู่"; kind and note are
  visible to the person and admins.
- `holidays(date, name_th, name_en)`, edited by admins in settings (one list for the department), with a button to
  load the year's Thai public holidays from a bundled list the admin then edits.
- Used by: conflict checks, free-time, timesheet reminders, the team view (expected days).

### 4.8 Reminders

Cron `meeting-reminders` every 5 minutes: for each upcoming occurrence and attendee not declined, at each
`reminder_minutes` offset, `notify(kind 'meeting')` with dedupe key `meeting:<agenda>:<person>:<offset>`. Plus an
08:00 "ประชุมวันนี้" digest (one notification listing the day's meetings) for people who turn it on. Channels follow the
person's per-kind preferences as today (in-app, email, LINE, Telegram).

### 4.9 iCal export and subscription

- **Download** a single meeting as .ics (phase 2).
- **Subscribe** (phase 3): per person `GET /cal/<token>.ics`, a read-only feed of their meetings (not declined),
  their deadlines and their own away; per project a feed for members. Tokens are random, stored hashed
  (`calendar_feeds(id, person_id, scope, project_id, token_hash, busy_only, created_at, last_used_at)`), revocable on
  the profile page, and a **busy-only** option (titles replaced by "ไม่ว่าง") for people who subscribe from a personal
  phone. Private meetings and `no_ai` flags do not matter to a feed (no AI involved) but private meetings show only to
  their attendees' feeds.
- **Two-way sync** with Google / Microsoft 365 / CalDAV: **later, own proposal** (D11). It needs OAuth app
  registration per organisation, admin consent, token storage, webhooks or polling, conflict rules for edits on both
  sides, and a privacy review of reading people's whole calendars. Email invites (.ics) + subscription feeds cover
  most of the value without any of that.

### 4.10 Creating a meeting by chat

> นัดประชุมทีมระบบลงทะเบียนพฤหัสนี้บ่ายสอง ชั่วโมงนึง คุยเรื่อง login ค้าง

The secretary resolves the project (existing tools), the people (`find_people`: names, nicknames, "ทีม…" = project
members), the time (code-validated, Asia/Bangkok), and the topic (open discussions of the project). It asks **one**
question at a time when needed: which "พี่เอ" (choices), or, when no time is given or the time conflicts, offers up to
three free slots from `find_free_time` as choices. Then `propose_meeting` attaches a **meeting card** (title, time,
people, place, topics, conflicts) with **นัดเลย / แก้ไข**: nothing is created or sent until the person taps, because a
meeting notifies other people (unlike a timesheet row). `my_calendar` answers "พรุ่งนี้มีประชุมอะไร", and
`respond_meeting` handles "ประชุมบ่ายนี้ไปไม่ได้" (asks which meeting if more than one).

## 5. Data model

New tables (migration numbers taken at build time; see the release checklist):

```text
time_entries(id, person_id → people, date, minutes, start_time, end_time,
             project_id → projects null, work_item_id → work_items null, task_id → tasks null,
             agenda_id → agendas null, category, description, private_note, source,
             created_by → people, created_at, updated_at)
  checks: minutes between 5 and 1440, minutes % 5 = 0, category in (...), source in ('manual','chat','suggestion')
  index (person_id, date), (project_id, date), (work_item_id)
time_entry_dismissals(person_id, date, signal_key)              -- "ไม่ใช่" on a suggestion
timesheet_prefs(person_id pk, reminder boolean, reminder_time, weekly boolean, days int[])

meeting_attendees(agenda_id, person_id, role, response, comment, responded_at)  pk (agenda_id, person_id)
meeting_series(id, rule, until, count, template jsonb, created_by, created_at)
agendas + ends_at, project_id, location, online_url, description, extra_points jsonb, general_notes,
          state, visibility, series_id, occurrence_date, reminder_minutes int[], updated_at
away_periods(id, person_id, start_date, end_date, part, kind, note, created_at)
holidays(date pk, name_th, name_en, updated_by)
calendar_feeds(id, person_id, scope, project_id null, token_hash unique, busy_only, created_at, last_used_at)

department_settings + working_hours jsonb, timesheet jsonb {reminderDefault, editWindowDays}
NotificationKind + 'timesheet', 'meeting'
```

Deletion: entries keep `project_id` / `work_item_id` with `on delete set null` (hours stay in the person's log when
an item is removed); a person's entries are kept when they leave (reports still add up) and removed only with the
person row.

## 6. Chat AI tools

All staff-only, personal chat only (not team or work-item threads, where others read the reply), all refusing
`no_ai` projects the way existing tools do.

| Tool | Kind | What |
| --- | --- | --- |
| `timesheet_context` | read | The person's day(s): suggestions (§3.3), entries already logged, focus project. |
| `ask_timesheet_choice` | question | One question per reply, 2–6 choices + "ไม่ผูกกับงาน"; same contract as `ask_project_choice`. |
| `log_time` | write (own data, applied with the reply) | Saves 1–10 rows; returns the timesheet card with undo. |
| `edit_time` | write (own data) | Change or delete own rows inside the edit window. |
| `my_timesheet` | read | Own totals and rows for a range; no private notes, no `no_ai` rows. |
| `find_people` | read | Staff by name / nickname / username, or a project's members by role. |
| `my_calendar` | read | Own meetings, deadlines, away for a range. Private meetings of others never appear. |
| `find_free_time` | read | §4.5 for named people and a duration. |
| `propose_meeting` | card (confirm first) | Creates and invites only when the person taps นัดเลย. |
| `respond_meeting` | write (own response) | Accept / tentative / decline with an optional comment. |
| `set_away` | write (own data) | Adds an away period; shows it in the reply. |

Prompt rule added to the secretary: for time logging and meetings, ask at most one question per reply, always with
choices, and save what is clear even while asking about the rest.

## 7. Permissions and privacy

| | Own | PM of project P | Stream lead of S | Admin | Other staff | Requester |
| --- | --- | --- | --- | --- | --- | --- |
| Timesheet rows | all, edit in window | rows on P (no private note) | rows on S's items | all (no private note) | — | — |
| Private note | read / write | — | — | — | — | — |
| Team / project reports + export | own | P | S | all | — | — |
| Meeting (staff visibility) | — | see | see | see | see title, time, attendees | — |
| Meeting (private) | if attendee / creator | — | — | see | "ไม่ว่าง" only | — |
| Edit meeting | creator, chair | P's meetings | — | all | — | — |
| Away | all fields | "ไม่อยู่" | "ไม่อยู่" | all fields | "ไม่อยู่" | — |
| Calendar feed | own token | project feed if member | — | revoke any | — | — |

Principles: no one but the person and admins sees a person's whole log; timesheets are not a performance score (no
ranking, no cross-person comparison widgets); every access is through server-side checks in core, the portal only
hides buttons. Admin views of other people's full logs are written to `events` (who looked, when) — a light audit
that reassures staff (D12).

## 8. UI pages (Thai-first, existing style)

Same shell, rail and theme tokens as today (primary blue accents, dark-blue rail, gray surfaces, IBM Plex Sans Thai,
Vuetify components, `PageHeader`, `EmptyState`, `SkeletonList`). Nav: **ของฉัน** gains **ปฏิทิน** and **บันทึกงาน**;
**การประชุม** group becomes เรื่องที่รอตัดสินใจ · การประชุม.

`/timesheet` (week view):

```text
บันทึกงาน                                   ‹ 7–13 ธ.ค. 2569 ›   [สัปดาห์|วัน|เดือน]  [+ เพิ่ม] [ส่งออก ▾]
┌ วันนี้คุณน่าจะทำ ──────────────────────────────────────────────────────────────┐
│ ● ประชุม Sprint review 10:00–11:00 (1 ชม.)  [เพิ่ม] [ไม่ใช่]                     │
│ ● ส่งงาน "แก้ login ค้าง" (#412)            [เพิ่ม] [ไม่ใช่]                     │
└────────────────────────────────────────────────────────────────────────────────┘
งาน                                     จ.   อ.   พ.   พฤ.  ศ.  ส. อา.  รวม
ระบบลงทะเบียน · แก้ login ค้าง #412       2    1.5  –    –    –   –  –   3.5
ระบบลงทะเบียน · ประชุม                    1    –    1    –    –   –  –   2
งานส่วนกลาง · ดูแลระบบ                    –    2    –    –    –   –  –   2
                                  รวม    3    3.5  1    0    0   –  –   7.5
```

`/calendar` (week, with month and list tabs; project calendar is the same component on the project page):

```text
ปฏิทิน          ‹ สัปดาห์นี้ ›  [วัน|สัปดาห์|เดือน|รายการ]  [ของฉัน ▾ โครงการ ▾]  [+ นัดประชุม] [หาเวลาว่าง]
        จ. 8        อ. 9          พ. 10 (วันหยุด)   พฤ. 11           ศ. 12
ทั้งวัน  กำหนดส่ง #412            ▒▒▒▒▒▒▒▒▒▒▒       ปิดรับงาน r2.3    ไม่อยู่ (ครึ่งเช้า)
10:00  ■ Sprint review ✓                         ■ ทีมลงทะเบียน ?
14:00                ■ ทบทวนออกแบบ ✓              ■ login ค้าง (นัดใหม่)
```

Meeting page: header (title, time, place / link button "เข้าร่วมออนไลน์", RSVP buttons for me), tabs as §4.4.
Settings: notifications page gains "บันทึกงาน" (reminder on/off, time, days) and "การประชุม"; profile gains "ปฏิทินของฉันใน
แอปอื่น" (feed URL, busy-only, revoke); admin settings gain a category **เวลาทำงานและวันหยุด** (working hours,
holidays, timesheet defaults). Mockups in `apps/portal/app/mockups/` per the usual flow before building, checked in
both light and dark themes and at phone width (staff log from phones).

Calendar rendering: Vuetify 3.10's `VCalendar` is still in labs; phase 2 starts with a small spike to decide between
it and our own week / month grid (a few hundred lines, full control of Thai Buddhist-era dates and dark mode). No
third-party calendar library unless the spike shows both are poor.

## 9. Risks

| Risk | Mitigation |
| --- | --- |
| Timesheets feel like surveillance and people stop using Yoda's chat. | Privacy matrix §7, private notes, no ranking, audited admin views, the person sees exactly who can see their rows (a line on the page). |
| The AI links time to the wrong task. | Matching starts from `timesheet_context` (real recent work), one question with choices when unsure, the card shows what was saved with undo, unlinked rows allowed. |
| Wrong durations / dates from free text ("บ่ายสอง", "เมื่อวานซืน"). | Code parses and validates; the card shows the dates; >16 h a day asks; tests with a Thai phrase corpus. |
| Moving `attendee_ids` to a table breaks agenda pages, chair logic or actions. | Mirror column for one release, migration test on a copy of production data, existing agenda tests kept green. |
| Opening meeting creation to all staff floods the meeting list. | Meeting list defaults to "ของฉัน"; staff meetings without a project stay visible as today, private meetings hide. |
| Notification fatigue (reminders + invites + digests). | Per-kind prefs, defaults conservative (one 15-minute reminder, end-of-day timesheet reminder only on working days with nothing logged). |
| .ics quirks across Outlook / Google / Apple (time zones, updates). | Always `TZID=Asia/Bangkok` with a VTIMEZONE block, stable UID + SEQUENCE, tested by importing into all three. |
| Feed URLs leak. | Hashed random tokens, revoke, busy-only option, no private meetings in other people's feeds, rate-limited endpoint. |
| Recurrence edge cases (holidays, DST-free Bangkok but attendees abroad). | Small rule set, materialised occurrences, skip-on-holiday option, times stored with time zone. |
| Scope creep into HR (leave approval, payroll, overtime). | Explicit non-goals (D5, D7). |

## 10. Phased delivery

| Phase | Version (indicative) | Ships |
| --- | --- | --- |
| **1. Timesheet core** | 1.66 | `time_entries` + dismissals + prefs; `/timesheet` week and day views, add / edit / delete, copy last week; suggestions from tasks, runs, MRs, existing agendas (`meeting_at` + 60 min); chat tools `timesheet_context`, `ask_timesheet_choice`, `log_time`, `edit_time`, `my_timesheet` (web, LINE, Telegram); end-of-day and weekly reminders; team view for PMs / stream leads / admins; project tab เวลา with AI cost and runner minutes; CSV export. |
| **2. Meetings in a calendar** | 1.67 | `agendas` columns + `meeting_attendees` (migration); create / edit dialog for all staff, RSVP, conflict warnings; `/calendar` (mine and project) with meetings, deadlines, releases, topic-action dues; meeting reminders and day digest; email invites with .ics, single .ics download; meeting page tabs, before / after nudges; timesheet suggestions from meetings with real length; chat `find_people`, `my_calendar`, `propose_meeting`, `respond_meeting`. |
| **3. Planning** | 1.68 | Recurring series; free-time finder (dialog + chat); away periods + holidays + working hours (settings, conflicts, reminders); subscription feeds; XLSX export; chat `find_free_time`, `set_away`; edit-window lock. |
| **4. External** | own proposal | Two-way sync Google / Microsoft 365 / CalDAV; reading RSVP replies; external guests by email; online room creation. |

Each phase follows the release checklist (version bump, migration, CHANGELOG, operations notes) and lands as its own
PR with mockups first.

## 11. Test plan (for the build)

- **Unit (core):** duration / date parsing corpus (Thai and English, ranges, relative days, totals > 16 h); suggestion
  query per signal; permission checks per row of §7 (each role, each direction, private notes never leaked through
  any endpoint, export or tool); free-slot finder (overlaps, optional people, holidays, half-day away, working hours);
  RRULE expansion and "this and following" split; .ics output (VTIMEZONE, UID, SEQUENCE, CANCEL) against fixtures.
- **Secretary tools:** `log_time` saves only after the reply commits and undo removes exactly those rows; one question
  per reply enforced; `no_ai` projects never appear in context, choices or `my_timesheet`; `propose_meeting` creates
  nothing until confirmed; team / work-item threads do not get the tools.
- **Migration:** `attendee_ids` → `meeting_attendees` on a copy of production data; every existing agenda page,
  chair, deck and action test unchanged and green.
- **Jobs:** reminders fire once per dedupe key, skip holidays / away / already-logged days, respect prefs and channels.
- **E2E (Playwright):** log a day by chat → card → edit in sheet → CSV contains it; PM sees project rows, not other
  projects', never private notes; create meeting with conflict warning → attendee accepts from notification → reminder
  → minutes → action → timesheet suggestion; LINE path with the fake channel; light / dark and phone width.
- **Manual:** import invites and the feed into Outlook, Google Calendar and Apple Calendar; Thai text in Excel from CSV
  and XLSX.

## 12. Decisions for the owner

| # | Decision | Options | Recommendation |
| --- | --- | --- | --- |
| D1 | Name | (a) บันทึกงาน / Timesheet (code `time_entries`); (b) Work log (clashes with the AI step work log) | **(a)**: no confusion with "การทำงานของ AI". |
| D2 | Which feature first | (a) timesheet first, calendar second; (b) calendar first; (c) both together | **(a)**: standalone, daily value, and its suggestions improve once meetings have lengths. |
| D3 | Chat saves timesheet rows | (a) save at once with an undo card; (b) confirm card first, like `propose_*` | **(a)**: own data, reversible, fast; meetings stay confirm-first because they notify others. |
| D4 | Category list | (a) fixed list of 11 in §3.1; (b) admin-editable list | **(a)** for phase 1; editable later if reports need it. |
| D5 | Approval of timesheets | (a) none, edit window + audit; (b) weekly submit and PM approval | **(a)**: Yoda is not an HR system; add approval only if a real process needs it. |
| D6 | Reminder default | (a) on for all staff, each can turn off; (b) off, each turns on | **(a)**: logging only works if it is a habit; the reminder skips days already logged. |
| D7 | Leave / away | (a) simple "ไม่อยู่" marker for planning, no approval; (b) none; (c) full leave requests | **(a)**, in phase 3. |
| D8 | XLSX writer | (a) small writer on `fflate` (no new dependency); (b) add a library (e.g. `exceljs`) | **(a)** if the spike keeps it under ~300 lines with Thai fonts and a summary sheet, else (b). |
| D9 | Who creates meetings | (a) any staff member (topics and actions keep today's rules); (b) admins and PMs only, as now | **(a)**: a calendar where most people cannot book a meeting does not get used. |
| D10 | Requesters and outside guests | (a) staff only now, guests by email in phase 4; (b) invite requesters in phase 2 | **(a)**: requester-visible meetings need their own privacy rules (topics are staff content). |
| D11 | External calendars | (a) email invites with .ics (phase 2) + subscription feeds (phase 3), two-way sync later as its own proposal; (b) Google / M365 sync now | **(a)**: most of the value, none of the OAuth / consent work; revisit once people use the calendar. |
| D12 | Admin access to others' logs | (a) full rows (no private notes), each view audited; (b) aggregates only; (c) full, not audited | **(a)**: admins need to fix mistakes, staff get transparency. |
