# Phase coordinator: an AI that runs a phased work item the way a lead engineer would (proposal)

Status: **approved as recommended (D1-D11). Phase A ("watch") shipped in 1.57.0**: the coordinator loop, the panel,
health signals, the daily digest and the settings (§11's `coordinator_runs` table is `coordinator_states`). **Phase B
("act and ask") shipped in 1.59.0**: nudge, re-queue, move and hold within the D7 limits, questions with choices and a
recommendation (D5), and split or send back on a person's answer. Questions use their own table
(`coordinator_questions`) and a To-do section rather than the proposals inbox of §5, because they go to the developer
as well as the PM and have choices beyond accept and reject. **Phase C (the independent review, D3) shipped in
1.60.0**: a runner other than the code's writers reviews each phase's merge request (preset `independent-review`), its
blocking findings go back to the AI implementer through the existing "ส่งให้ AI แก้" path, at most 3 rounds per phase
(D7). The person's code review waits for it (a gate a planner may skip with a reason; it opens by itself after 2 hours
without a reviewer runner, and in noAi projects), and after the third blocking round it asks the phase's DEV, then the
PM (D5). **Phase D (re-plan, merge order and release, D2/D7/D11) shipped in 1.61.0**: the coordinator proposes a
revised phase plan as a question to the PM, applied through `savePhasePlan` and limited to 2 per item together with
splits. It shows a safe merge order of the phase merge requests and updates a branch that is behind only in
auto-assign projects. It proposes the release groups with their blockers and draft notes. Merge, tag and release stay
with people. Main was at 1.56.0 when this proposal was written.

Owner request: "feel I want dev phase as intelligence as Orca"

Inputs read: `docs/design/dev-phases.md` and `apps/core/src/work/phases.ts` (1.53 phases), the 1.25 runner hold,
1.41 agentic chat, 1.44 runner continuity, 1.45 streams and release management, 1.46 conflict resolution and
release trains, 1.49 knowledge capture and 1.50 runner result apply entries in `CHANGELOG.md`,
`apps/core/src/proposals/service.ts` and `packages/shared/src/proposals.ts` (the propose / auto-assign rules and
guard reasons), `apps/core/src/ai/gateway.ts` (budgets, `no_ai`), and `PhasePanel.vue`.

## 1. Summary

- Every work item whose plan has phases gets a **ผู้ประสานงาน AI** (phase coordinator). It does for that item what
  Orca's coordinator does for the owner's development: it keeps the plan, dispatches phases to runners, watches them,
  decides retries, has each phase checked by an **independent reviewer** before people review it, proposes the merge
  and release order, asks people **one question at a time with choices and a recommendation**, and writes a running
  **decision log** and a **daily digest**.
- **It runs in core, not on a runner (D1).** A state machine reacts to events that already exist (task done, run
  held, pipeline failed, branch health changed, MR merged) plus a 10-minute sweep. Rules handle most of it for free;
  the AI is called only for judgments (is this new scope? retry or send back? how to word the question). Work that
  needs the code (independent review, conflict resolution, scope investigation) goes to runners as agent tasks,
  which already exist.
- **It never gets past a gate.** The PM/SA still confirms the phase plan; policy floors, code review by a person,
  approvals and the 1.45 merge and release gates are unchanged. Each coordinator action is classed **ทำเอง**
  (auto), **เสนอ** (propose) or **คนเท่านั้น** (people only), following the project's propose / auto-assign setting.
  Merging and releasing are always people only.
- **It is bounded.** A cost cap per item (AI USD and runner minutes), loop limits (retries, review rounds,
  re-plans), the noAi and sensitive rules, an audit event for every action, pause per item and a kill switch per
  project and department.
- **It is built from what exists**: phases (1.53), session affinity (1.44), the runner hold (1.25), branch health,
  release view and gates (1.45), conflict resolution and trains (1.46), the agentic loop (1.41), runner agent tasks,
  knowledge capture (1.49), proposals, notifications and the AI error log. New are one table set, one job, one panel.
- **Four phases (§11)**: A watch and log (no AI writes), B act and ask, C independent review, D re-plan, merge order
  and release.

## 2. What Orca's coordinator does, and what Yoda has today

| Orca coordinator | Yoda 1.56 today | With the coordinator |
|---|---|---|
| Breaks a goal into deliverables, parallel where safe | AI phase plan with `depends_on`, confirmed by PM/SA (1.53) | Same plan; the coordinator **re-plans** when a phase finds new scope (§4.1) |
| One tracked item per deliverable with "done means", status, log | Child work item per phase with acceptance and state | Plus a **live phase card** (runner, progress, last activity, stall) and a **decision log** (§6) |
| Watches workers: stalled, idle, offline, logged out; nudges, restarts, retries | Runner hold 24 h (1.25), pipeline auto-fix twice a day (1.44); nobody looks across phases | **Health watch** per phase with one decision per symptom (§4.3) |
| Independent review before merge, re-review after blocking | Code review by a person; AI only writes | **ผู้ตรวจอิสระ** step before the person's code review (§4.4) |
| Orders merges, renumbers versions and migrations, tells others to rebase | Release view proposes an order (1.45); conflict resolution (1.46) | **Phase-aware merge order**, migration-number collisions, update-from-main proposals (§4.5) |
| Watches CI, tags, releases, verifies, tells people | Release trains and tagging (1.45/1.46) by a PM | Coordinator **proposes** the train and drafts the upgrade note; people release (§4.6) |
| Asks the human only for real decisions, one at a time, with a recommendation | Proposals and To-do decisions, no single voice | **One question per person per item at a time** (§5) |
| Remembers preferences and carries context | Session digest, earlier-phase context pack, knowledge capture | **Coordinator notes** per project and the item's log feed each call (§4.8) |

## 3. Where it runs (D1)

Two options were considered.

| | **Server loop in core** (recommended) | Long-lived runner session |
|---|---|---|
| State | Reads the database directly: phases, tasks, runs, MRs, health, budgets | Must poll core through MCP; can drift from the truth |
| Availability | Runs whenever core runs | Needs a runner online for the whole item (days); the 1.25 hold shows how often they go away |
| Cost | Rules first; AI called only at decision points (a few calls per phase) | A model context kept alive and re-summarised for days |
| Safety | Every action goes through the same services, locks and audits as a person's | A runner agent with write access to the workflow, a new trust boundary |
| Code-reading work | Dispatches agent tasks to runners (review, conflicts, investigation) | Does it in the session |

**Recommendation: a server loop in core**, event-driven with a sweep, calling the AI through the gateway
(feature `coordinator`, the project's model, budgets and `no_ai` apply). It is the same shape as `phase-sync` and
the release train jobs. Runners stay workers, never coordinators.

```
events (task done, run held/expired, pipeline, branch health, MR merged, answer given)
        │                                    ▲
        ▼                                    │ 10-min sweep (stalls, timers)
  coordinator-tick job (per item, locked) ───┘
        │  1. read state  2. rules → candidate actions  3. AI only if a rule says "judge"
        ▼
  action: auto → apply through existing services + audit
          propose → a proposal / one question to the right person
          people-only → a To-do with the coordinator's recommendation
        ▼
  coordinator_log row (what, why, evidence, cost) → panel, digest, notifications
```

## 4. What it does

### 4.1 Plan and re-plan

The 1.53 plan stays the starting point and the PM/SA still confirms it. The coordinator adds:

- **New scope detection.** When a phase's session digest, a runner result's `missing` note (1.50) or a change
  request names work outside the phase's scope, the coordinator asks the AI to classify it: *inside this phase*,
  *a new phase*, *another item*, *needs the requester*. Anything but the first is a question (§5) with choices such
  as "split into phase 2b", "widen phase 2", "open a new item" and its recommendation, cost and schedule effect.
- **Applying a re-plan** uses the existing `PUT /work-items/:id/phases` with a reason, so the diff is audited as
  today (`phases_changed`). Re-plans are always **เสนอ** (a person picks) and limited to two per item without a
  person starting one (D7).

### 4.2 Dispatch and balance

- Phases start under the existing rules (dependencies, stacked or after-merge, parallel). The coordinator chooses
  **which runner** within what the queue already allows: the home runner first (1.44 affinity), then capability
  (`code-change`, platform labels such as iOS simulator), then load and working hours.
- **Parallel only where safe**: before starting two phases at once it checks the plan's files and modules and
  branch health's overlap; if they touch the same files it proposes stacking instead.

### 4.3 Health watch and decisions

| Symptom (rule) | Decision (default class) |
|---|---|
| No runner activity for 30 min while a run is active | Nudge the runner (auto); log a stall warning on the card |
| Runner offline, run held (1.25) | Wait; after 1 h propose or move to another capable runner with the session digest (auto, D2) |
| Run expired past the 24 h hold | Re-queue with the digest (auto) |
| Network or API error (408/429/5xx) | Retry with backoff, at most two per phase per day (auto) |
| Pipeline failed | Classify: flaky or infra → re-run once; code → send to the AI with the log (1.44 auto-fix, counted in the same limit) |
| Same failure twice, or three review rounds | Stop and ask: split, send back, or a person takes over (propose) |
| Runner logged out of the code host or the model | Tell the runner's owner; move the phase if another runner can take it (auto) |
| Phase took twice its estimate | Mention in the digest; ask the PM only if it blocks other phases |
| Budget at 80% / 100% | Tell the PM / stop acting, keep watching (auto) |

### 4.4 Independent review (ผู้ตรวจอิสระ)

Before a phase's code review task opens for a person, the coordinator dispatches a **review agent task** to a
runner that did not write the code, using a **different model** from the writer's (D3), at the MR's head commit.
It checks security, correctness against the phase's acceptance criteria and test cases, tests covering each
criterion, reversible migrations and files outside the phase's scope. Findings are **บล็อก**, **ควรแก้** or
**ข้อสังเกต**:

- Blocking and should-fix findings go back to the phase's code task as review comments through the existing
  **ส่งให้ AI แก้** path (same session, 1.44). After a new commit the reviewer runs again; at most three rounds,
  then a question to the DEV or PM.
- Notes are posted on the MR as comments and never block.
- A clean review opens the person's code review, with the reviewer's report attached. **It never counts as the code
  review**; the 1.45 merge gate is unchanged (`code.review_missing` still holds).
- Sensitive defects and noAi projects: no independent review by AI (the person's review is the only one).

### 4.5 Merge order and conflicts

When two or more phase MRs are open the coordinator proposes an order on the item: dependencies first, then the
1.45 rules (fixes first, no overlap first, fewer files, breaking last). For each later MR it lists what must happen
first: **อัปเดตจาก main** after the earlier merge, a conflict to hand to the 1.46 resolution flow, or a
**migration number collision** (two branches adding the same next number) with the renumber it proposes as a
change request to the later phase. A PM confirms the order; merging still happens through the release view and its
gates. When an MR merges, the coordinator tells the later phases' code tasks (a follow-up on the home runner) to
update from main.

### 4.6 Release order

For phases that ship with the item nothing changes: they go out with the item's release. For phases that ship on
their own (behind a flag) the coordinator proposes the release train and the order, drafts the upgrade note and the
requester's message from the phases' results, and after a person releases it checks that the tag points at the
merged commits and the release exists on the host, then tells the requester. Tagging and publishing remain people
only (1.45 rules).

### 4.7 Log and digest

- **Decision log** (`coordinator_log`): every observation and action with time, phase, class (เฝ้าดู / ทำเอง /
  เสนอ / คน), the reason, the evidence (links to runs, MRs, findings) and its AI cost. Shown on the panel and in the
  item's timeline as summarised events.
- **Daily digest** at 17:30 (D8) to the PM, SA and each phase's assignee, in Yoda and on their channel (LINE or
  Telegram): what moved today, what is stuck and why, open questions, what the coordinator will do tomorrow, and
  spend against the cap. Nothing is sent on days with no change.

### 4.8 Memory and context

- **Within an item** the coordinator reads its own log (summarised past 50 entries) and the phases' session digests,
  so a decision on day 5 knows what was tried on day 2.
- **Across items**, a project's **coordinator notes**: short preferences learned from people's answers ("this
  project always splits migrations into their own phase", "Wipa wants to be asked about scope, not the PM"). Drafted
  by the coordinator after a person's answer, confirmed by the PM through the 1.49 knowledge capture flow (tagged
  `#coordinator`), never applied unconfirmed.
- **To workers**: the existing phase context pack gets a "Coordinator notes for this phase" section (decisions that
  changed the phase's scope, review findings already fixed).

## 5. People and questions

- **Who is asked.** Scope and design questions go to the SA (or the item's design approver), schedule and priority
  to the PM, technical ones (a failure it cannot classify, a review the AI cannot settle) to the phase's DEV,
  anything the requester must accept to the requester through the existing requester question flow. If that person
  is away (a leave flag, or no answer for 48 h) it goes to the PM.
- **One at a time.** At most one open coordinator question per person per item; others queue in order of how much
  they block. A question has a title, the evidence, two to four choices each with its effect, one marked **แนะนำ**,
  an optional note, and **ส่งต่อให้ PM**.
- **No silent defaults on decisions (D5).** A question never resolves itself on a timeout. It is reminded after
  24 h and moved to the PM after 48 h. Only actions classed ทำเอง happen without an answer.
- Questions are proposals (a new `coordinator_question` proposal kind), so they appear in To-do, notifications and
  the channels like any other decision, and their answers are audited.

## 6. UI

### 6.1 The coordinator panel on the work item

Above the existing **เฟสการพัฒนา** card: status and mode, budget and loop counters, **หยุดชั่วคราว / ทำต่อ** and
**สั่งเอง** (override: run an action by hand, or tell the coordinator not to do one), a timeline of the phases, a
live card per phase (runner, MR and checks, progress from the run's step files, last activity, stall warning with
**ย้าย runner เลย / รอต่อ**), the open question and the decision log.

![Coordinator panel, desktop](screenshots/coordinator/panel-desktop.png)

![Coordinator panel, phone](screenshots/coordinator/panel-mobile.png)

Paused: no new dispatches, retries or questions; runs already on runners finish their turn; it still logs what it
sees.

![Paused](screenshots/coordinator/paused-desktop.png)

As built in 1.128.2: a phase card says **รอคน** when only people can move the phase on, and lists what it waits for with
links. The discussion points come from the engine's own gate (`holdingDiscussions`), and why a planned phase has not
started from the phases card's (`phaseWait`). The timeline shows time, not progress: each phase's work, waiting for
people and idle periods (`periodsOf`, from its runs, tasks and discussions), with a legend.

### 6.2 A question

![Question, desktop](screenshots/coordinator/question-desktop.png)

![Question, phone](screenshots/coordinator/question-mobile.png)

### 6.3 Independent review of a phase

![Independent review](screenshots/coordinator/review-desktop.png)

### 6.4 Merge and release order

![Merge order](screenshots/coordinator/merge-desktop.png)

### 6.5 Daily digest

![Digest, desktop](screenshots/coordinator/digest-desktop.png)

![Digest, phone](screenshots/coordinator/digest-mobile.png)

### 6.6 Project settings (AI tab)

![Settings](screenshots/coordinator/settings-desktop.png)

## 7. Human gates

- The PM/SA confirms the phase plan (1.53), and every re-plan.
- Policy floors, person code review, approvals, the 1.45 merge gate and release gates are unchanged. The coordinator
  never submits a review or approval task, never confirms a release merge, never tags.
- Each action has a class; the project's setting picks the default (table in §6.6):

| Action | `propose` project | `auto-assign` project |
|---|---|---|
| Watch, log, digest | ทำเอง | ทำเอง |
| Nudge, network retry, pipeline re-run | ทำเอง | ทำเอง |
| Send findings or failures to the AI | ทำเอง (within limits) | ทำเอง (within limits) |
| Move a phase to another runner | เสนอ | ทำเอง after 1 h held |
| Start the independent review | ทำเอง | ทำเอง |
| Re-plan (split, add, cancel a phase) | เสนอ | เสนอ |
| Send back to an earlier step | เสนอ | เสนอ (D14 rules) |
| Merge order, update from main | เสนอ | ทำเอง for update-from-main, เสนอ for order |
| Merge, release, tag | คนเท่านั้น | คนเท่านั้น |

A PM can lower any row for the project; nobody can raise "people only" rows.

## 8. Budget and safety

- **Cost cap per item** (D6): AI USD and runner minutes, defaulting to the department's values (proposed: 15 USD,
  600 minutes). At 80% the PM is told; at 100% the coordinator stops acting and only watches. The project's and
  department's monthly AI budgets still apply first.
- **noAi projects**: the coordinator runs rules only (watch, log, digest, retries); no AI calls, no independent
  review, no re-plan suggestions; questions are written from templates.
- **Sensitive defects** never get phases (1.53); a child of a sensitive item is treated as its parent. Prompts use
  `aiTitle`; logs that reach the AI are redacted as session digests are.
- **Loop limits** (D7): network retries 2 per phase per day; AI fix rounds 3 per phase; review rounds 3; runner
  moves 2 per phase; re-plans 2 per item; questions 5 open per item. Hitting a limit is itself a question.
- **Audit**: every action is an audit event (`coordinator.*`) with the coordinator as actor and the rule or AI call
  that caused it; the AI call is on `ai_calls` with feature `coordinator`; failures go to the AI error log.
- **Kill switch**: pause per item (PM, SA, stream lead), off per project (PM), off for the department (admin). Off
  stops new actions at once; work already on runners finishes its current turn.
- **Idempotency**: one tick per item at a time (item lock, the same lock order as `phase-sync`); every action
  re-checks its preconditions under the lock, so a person acting at the same moment wins.

## 9. Reuse

| Exists | Used for |
|---|---|
| Phases, `phase_plans`, `work_item_phases`, `phase-sync` (1.53) | The plan, states, re-plan API and audit |
| Runner hold and retries (1.25) | Stall and offline detection; what "held" means |
| Session affinity, digest, review comments, pipeline auto-fix (1.44) | Moves, follow-ups, sending findings back |
| Branch health, release view, merge gate (1.45) | Overlap, behind, conflicts, merge order, release gates |
| Conflict resolution, release trains (1.46) | Conflicts; which train a phase rides |
| Agentic loop and gateway limits (1.41) | The AI judgment calls, with steps and token limits |
| Runner agent tasks and result apply (1.50) | Independent review and scope investigation runs |
| Knowledge capture (1.49) | Coordinator notes |
| Proposals and guard reasons | Questions and propose-class actions |
| AI error log, `ai_calls` | Cost and failures |

New: `coordinator_runs` (item, state, mode, caps, counters, paused by), `coordinator_log`, the
`coordinator_question` proposal kind, the `coordinator-tick` job, the `independent-review` agent preset, the panel
and the settings section.

## 10. Mockups

All screenshots are real portal pages rendered with the portal's theme, rail and components, from sample data, at
`/_mockups/coordinator/<view>` under `nuxt dev` only (registered in `apps/portal/nuxt.config.ts`; no sign-in, no
calls to core). Desktop 1440 px, phone 390 px.

| Screen | Desktop | Phone |
|---|---|---|
| Panel | [panel-desktop](screenshots/coordinator/panel-desktop.png) | [panel-mobile](screenshots/coordinator/panel-mobile.png) |
| Paused | [paused-desktop](screenshots/coordinator/paused-desktop.png) | |
| Question | [question-desktop](screenshots/coordinator/question-desktop.png) | [question-mobile](screenshots/coordinator/question-mobile.png) |
| Independent review | [review-desktop](screenshots/coordinator/review-desktop.png) | |
| Merge order | [merge-desktop](screenshots/coordinator/merge-desktop.png) | |
| Digest | [digest-desktop](screenshots/coordinator/digest-desktop.png) | [digest-mobile](screenshots/coordinator/digest-mobile.png) |
| Settings | [settings-desktop](screenshots/coordinator/settings-desktop.png) | |

## 11. Phasing

| Phase | Builds | Why this order |
|---|---|---|
| **A. Watch and log** | `coordinator_runs`, `coordinator_log`, the tick job with rules only, the panel (timeline, live cards, stall warnings, log), pause and kill switch, the digest | No AI writes, no new risk; shows whether the signals are right |
| **B. Act and ask** | Auto actions (nudge, retry, move, pipeline triage), questions (proposal kind, one at a time, routing), caps and loop limits, settings | Uses A's signals; the highest daily value |
| **C. Independent review** | The review preset on runners, the different-model rule, findings → comments → re-review loop, the report on the code review task | Separate and testable on its own |
| **D. Re-plan, merge and release** | Scope detection and re-plan proposals, phase-aware merge order, migration collisions, update-from-main, release proposals and the upgrade note, coordinator notes | Needs real logs from A–C to tune |

Each phase is one PR with tests and a minor version. Rules are pure functions with unit tests over recorded phase
states.

## 12. Decisions

| # | Decision | Recommendation |
|---|---|---|
| D1 | Where the coordinator runs | A server loop in core, event-driven plus a 10-minute sweep; runners only for code-reading tasks (§3) |
| D2 | How much it does alone | Per-action classes (§7) driven by the project's propose / auto-assign; merge, release and tag are people only |
| D3 | Independent reviewer | A runner agent task on another runner with a different model from the writer; before the person's code review; never counts as it |
| D4 | Turn it on | Per project, off by default in phase A, on by default for new phased items from phase B |
| D5 | Unanswered questions | Never auto-resolve; remind at 24 h, move to the PM at 48 h |
| D6 | Cost cap per item | 15 USD AI and 600 runner minutes by default (department setting, project can lower); 80% warns, 100% stops acting |
| D7 | Loop limits | Retries 2/phase/day, fix and review rounds 3/phase, runner moves 2/phase, re-plans 2/item |
| D8 | Digest | 17:30 Asia/Bangkok, only on days with a change, in Yoda and the person's channel |
| D9 | Memory | Coordinator notes per project via knowledge capture, confirmed by the PM |
| D10 | Scope | Only items with phases; a single-phase item gets the watch (phase A) later if wanted, not now |
| D11 | Order | A → B → C → D |

## 13. Out of scope

- A coordinator for a whole project or stream across items (this is per item; it can grow there later).
- The coordinator writing code itself, or merging, tagging or approving anything.
- Replacing the person's code review with the AI review.
- Runner-hosted coordinator sessions.
