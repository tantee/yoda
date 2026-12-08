# Agentic steps: AI ที่ "เตรียมงาน" ทีละขั้นแบบ Claude Code / Orca (proposal)

Status: **approved 2026-12-08: every §11 decision as recommended (a), with two changes from the owner. Limits: "don't give
too much limit to AI, team needs quality work"**. Quality comes before cost: the §6 limits are much higher than first
proposed, the budget fallback only applies when the budget really cannot pay for the loop, and a step that runs out of
steps or time hands in its best draft and says what it could not finish (§4, §6). **Runners:** "for work that needs a lot of effort,
AI can ask a runner to do the task for them and pick up the outcome" (§8, D8). Built in waves (§9).
Based on main at 1.62.0.

เจ้าของระบบอยากให้ทุกขั้นที่ AI ทำ ไม่ใช่แค่งานเขียนโค้ด แต่รวมถึงงาน "เตรียม" (ร่างเอกสาร บรีฟการประชุม
แผนเฟส ฯลฯ) ทำงานแบบ Claude Code / Orca: วางแผน หาข้อมูลด้วยเครื่องมือ ร่าง ตรวจเอง แก้ แล้วค่อยส่ง และให้คนเห็น
ได้ว่า AI กำลังทำอะไรอยู่ แทนที่จะเป็นการเรียก API ครั้งเดียวแล้วรอผล

## 1. Summary

- Yoda already has the engine: `AiGateway.chat` (`apps/core/src/ai/gateway.ts`) is a tool loop with step, time,
  token and budget limits, a wrap-up step when a limit is hit, streamed events and a hard stop. The secretary
  (`secretary/chat.ts`, `secretary/agentic.ts`) and light agent tasks (`agent-tasks/light.ts`) use it. This proposal
  adds **no new engine**: a thin **step loop** (`ai/steps.ts`) gives each preparing step a *profile* (tools, limits,
  done criteria, output contract) and runs it through `chat`.
- **Wave 1:** task drafts (`ai/drafter.ts`) and discussion briefs (`discussions/brief.ts`). **Wave 2:** phase plans,
  agenda decks, ถาม AI on the task page. **Wave 3:** coordinator re-plan. The rest stay one call, with reasons (§3).
- The loop: plan → gather (read-only tools) → draft → **self-check against the step's done criteria and view fields,
  checked by code** → revise (up to the step's check rounds, 3 for drafts and briefs) → submit. At most **one** question, and only when something is truly
  missing; the draft still comes back with the question on it (§4).
- Every run keeps a **work log** (plan, steps, tool calls, short reasoning summary, cost) shown live on the task page
  and kept to read later, in the same "กำลังคิด / ขั้นตอน" style as the secretary (§7).
- The one-call path stays as the **fallback** when the budget is low, the model cannot call tools, the provider
  misbehaves, or the loop fails (§6). Nothing that works today stops working.
- When a part of a step needs heavy work (explore a whole repository, try something out, design captures, a large
  analysis), the step **asks a runner itself** through `ask_runner`, waits for it (the runner hold, about 24 hours) and
  continues with the outcome; read-only toward the repos, never for requester-facing steps (§8).

## 2. What Yoda has today

Verified on main (1.62.0):

| Already agentic | How |
| --- | --- |
| Secretary chat | `chat` + plan tool (`update_plan`), knowledge, project, repo (`list_files`, `read_file`, `search_code`), web, propose tools; limits from department `chatAgent` lowered per project (`chatAgentLimits`); live `chat.progress`, `ChatTrace` kept on the reply. |
| Light agent tasks | `chat` with `search_knowledge`, web (D6), `write_knowledge`; `LIGHT_MAX_STEPS = 8`. |
| Runner agent tasks | Real Claude Code / Codex sessions on runners (`code-change`, presets, independent review). |

One call, no tools (every one goes through `generateText` or `generateObject`):

| Step | File | Call | Model tier | Input |
| --- | --- | --- | --- | --- |
| Task draft (`draft-text`) | `ai/drafter.ts` | `generateText` | draft | context pack (≤ 60 000 chars), view fields as a `yoda-view` note |
| Discussion brief | `discussions/brief.ts` | `generateObject` | draft | topic, linked items, knowledge |
| Agenda deck | `discussions/decks.ts` | `generateObject` | draft | agenda topics |
| Topic actions | `discussions/actions.ts` | `generateObject` | fast | one topic's talk |
| Decision records | `discussions/decision-records.ts` | `generateObject` | draft | a decided discussion |
| Knowledge capture | `knowledge/capture.ts` | `generateObject` | draft | a finished item / thread |
| บรีฟงาน + ถาม AI | `work/briefing.ts` | `generateObject` ×2 | fast | the task page's material (≤ 30 000 chars) |
| Phase plan | `work/phases.ts` | `generateObject` | draft | the work item |
| Coordinator act | `coordinator/act.ts` | `generateObject` | draft | health signals of one item |
| Coordinator re-plan | `coordinator/replan.ts` | `generateObject` | draft | plan + phase states |
| Workflow select | `workflow/select.ts` | `generateObject` | fast | the request |
| Adaptive steps | `workflow/adaptive.ts` | `generateObject` | fast | the item entering a step |
| Agent result apply | `agent-tasks/apply.ts` | `generateObject` | draft | an agent's result + the item's open tasks |

The one-call steps share one weakness: they get **what code guessed was relevant** (a context pack, a prompt built by
the caller) and cannot look further. A draft of requirements cannot open the repository to see what the system does
today, a discussion brief cannot read the earlier decision it contradicts, and nothing checks the answer against the
task's done criteria before people see it.

## 3. Which steps become agentic, and in what order

Rule of thumb: a loop is worth its cost when the step **has to find things** (the input is not all given) or **has a
checkable definition of done** that one call often misses. It is not worth it when the input is complete and small,
the output is a choice among few options, or the step runs often and must be fast.

| Wave | Step | Why a loop helps | Tools (§5) |
| --- | --- | --- | --- |
| 1 | **Task drafts** (`draft-text`: requirements, design, test cases, release notes, any template task) | Biggest value: people rewrite weak drafts today. The draft must meet the task's done criteria and the view's fields (§7.3 of task views); the loop can look up the code, earlier decisions and similar items. | knowledge, decisions, related items, repo (read), web |
| 1 | **Discussion briefs** | Options and a recommendation are only as good as the facts behind them: past decisions, what the linked items say, what the code does, outside facts. | knowledge, decisions, related items and discussions, repo, web |
| 2 | **Phase plan** | Splitting into phases needs to know the code's shape (modules, where things live); today the plan is a guess from the text. | repo, knowledge, related items |
| 2 | **Agenda deck** | Each slide can pull a current number or status instead of restating the agenda. | project status, related items, knowledge |
| 2 | **ถาม AI** on the task page | It is already a conversation; it should behave like the secretary (look things up, say sources). | as the secretary, scoped to the task's project |
| 3 | **Coordinator re-plan** | Re-planning after a failed phase can read the MR and the review findings. Wave 3 because the coordinator is new (1.57–1.61) and its limits (D7 there) should settle first. | MR / review findings (read), repo, plan |

**Stay one call** (no loop):

| Step | Why not |
| --- | --- |
| บรีฟงาน (`briefing.ts`) | Made on first open while someone waits; a summary of material already on the page; fast model and cached. A loop would make the page slow for no new facts. |
| Topic actions (`actions.ts`) | Extraction from one topic's talk; all input given; fast model, rate-limited per topic per day. |
| Decision records, knowledge capture | Extraction from a given, finished text. The useful "check" (every decision has an owner, no invented facts) is better done by code on the output than by more model calls. |
| Workflow select, adaptive steps | A choice among few options from a small input, on the fast model; the result is shown to a person who confirms. |
| Coordinator act | Runs on every tick of a watched item; its input is the signals code already gathered; its actions are bounded (D7). A loop would multiply the most frequent AI cost in the system. |
| Agent result apply | Maps a finished result onto the item's open tasks; all input given; a person confirms in the Apply dialog. |

These may still get a **code-side self-check** (validate the object, retry once with the problems listed), which costs
at most one extra call and needs no tools. That is listed as an optional follow-up, not part of this proposal's waves.

## 4. The loop

One loop for every agentic step, built on `AiGateway.chat` and the pieces the secretary already has:

```
 plan ──► gather (tools) ──► draft ──► self-check ──► ok ──► submit
   ▲                                      │
   └────────── revise (≤ 3 rounds) ◄──────┘  problems found
                                          │
                                          └─► truly missing → ask one question (on the draft)
```

1. **Plan.** The model calls `update_plan` (moved from `secretary/agentic.ts` to `ai/steps.ts` and shared) with 2–6
   items; the last item is always "ตรวจกับเกณฑ์งานเสร็จ" (self-check). Same rules text as `agentRules`, worded for a
   document instead of a reply.
2. **Gather.** Read-only tools of the step's profile (§5). Tool results are fenced as data (as `repo-tools.ts` and
   `context-pack.ts` do) and trimmed after `TOOL_RESULTS_KEPT` steps, as the gateway already does.
3. **Draft.** The model writes the draft in the step's output contract:
   - text steps (task drafts): today's format, Markdown plus the `<!--meta …-->` and `<!--yoda-view …-->` notes, so
     `parseDraftMeta` and `submitAiResult` stay as they are;
   - object steps (brief, phase plan, deck): a **`submit_result` tool whose input schema is the step's existing zod
     schema**. A tool call is validated by the AI SDK on every provider that supports tools, which also avoids the
     `json_object` quirks of OpenAI-compatible providers (DeepSeek needs the word "JSON", no schema is sent;
     `ai/json-output.ts`).
4. **Self-check.** A `check_draft` tool runs **code**, not another model call: the view's field validation (the same
   check the server runs on submit), required headings or fields of the task template, the step's done criteria as a
   checklist the model must tick with a pointer into its draft, length limits, and "every claim of a decision or file
   names its source". It returns a list of problems. The system prompt asks the model to call it before submitting;
   the step loop calls it itself on the final text if the model did not, and records the result.
5. **Revise.** Up to the step's check rounds (3 for drafts and briefs, §6). After that the draft goes out with the
   remaining problems listed in its `missing`, and `confidence: low`.
6. **Ask one question.** An `ask_question` tool records **one** question (with 2–4 suggested answers where possible)
   when the draft cannot be right without a fact no tool can find (a business rule, a person's choice). It does **not**
   stop the run: the model drafts with a stated assumption, and the question appears on the draft for the task's
   assignee (the same place `missing` is shown today, with the answer box of ถาม AI to re-draft). A second call is
   refused ("one question only; state an assumption instead").

Limits are enforced by the gateway as today (`limits.seconds`, `tokens`, `maxSteps`, budget) with `wrapUp` telling the
model to submit what it has. **A step that hits its step or time limit with checks still failing hands in its best
draft, never a silent fallback**: the draft is marked incomplete (`ChatResult.truncated`), `confidence: low`, and
its `missing` lists what it could not finish (the open plan items and the self-check problems still failing), which
the task page shows above the draft. The one-call path is only for a loop that could not run at all (§6).

**Where it runs:** in the same jobs (`draft-task`, `discussion-brief`, `phase-plan`, …), so retries, final attempts
and failure reasons are unchanged. A run must fit the job queue's 10 minutes (`EXPIRE_IN_SECONDS`), with the margin and
hard stop the secretary uses (`runSeconds`, `HARD_STOP_GRACE_MS`).

## 5. Tools per step

All tools are **read-only by default**. Each is a small wrapper over code Yoda already has:

| Tool | Backed by | Notes |
| --- | --- | --- |
| `search_knowledge` | `knowledge/search.ts` (`forAi: true`) | Project + department knowledge; noAi entries never returned. |
| `past_decisions` | decision records (`decisionTitle` keeps their standing) | Decisions and open questions of the project, by query. |
| `related_items` | work items / tasks of the same project | Titles, states, final drafts of done tasks; never another project's. |
| `related_discussions` | discussions visible to the system actor in the project | Skips withheld topics (`topicWithheld`). |
| `project_context` | `ai/project-context.ts` | As the secretary's. |
| `list_files`, `read_file`, `search_code` | `secretary/repo-tools.ts` | The project's linked repositories only; secret-like paths never read, secrets masked, per-call and per-run caps (`REPO_CALLS_PER_TURN` style, per step profile). |
| `web_search`, `fetch_url` | `web/lookup.ts`, `web/tools.ts`, `web/policy.ts` | D6 as decided: on by default for staff-facing AI, off in noAi projects and anything a requester reads, PM switch per project, public terms only, SSRF guard, logged; pages read are cited. |
| `update_plan`, `check_draft`, `ask_question`, `submit_result` | the step loop | Change nothing outside the run. |

**Rules that hold for every tool:**

- **"Do not send to AI".** A noAi project never starts a run (as today: `buildContextPack` throws `AiRefused('no_ai')`,
  `runPhasePlan` fails). noAi entries and attachments are filtered inside every tool, not only in the first prompt.
- **Project scoping.** Tools run as the system actor (`SYSTEM_ME`) but always with the step's `projectId` fixed by the
  step loop, never taken from the model's input. Department knowledge is the only thing outside the project.
- **Permissions.** What the step's audience may see bounds what the tools may read: a step whose output a requester
  reads (requester tasks, requester-facing threads) gets no web, no repo, and no other items, only its own item and
  knowledge marked for requesters. The result is shown to the same people who see the task today; the work log (§7)
  follows the task's visibility, and requesters see only a generic plan (`genericPlan`).
- **Writes.** None in waves 1–2. A write tool (e.g. a draft knowledge entry, as `write_knowledge` in light tasks) needs
  its own decision (D7).
- **Prompt injection.** Every tool result is data, fenced, and the rules say so (the same sentence as `LIGHT_SYSTEM`).
  Because tools are read-only and project-scoped, the worst an injected instruction can do is bend the draft, which a
  person reviews anyway.

## 6. Limits, cost and fallback

**Per step-type defaults** (department setting `stepAgent`; department admins may raise or lower them, a project may
only lower them, like `chatAgent`). Quality comes before cost, so these are generous starting values:

| Step | Steps | Time | Tokens (in+out) | Check rounds |
| --- | --- | --- | --- | --- |
| Task draft | 40 | 15 min | 1 000 000 | 3 |
| Discussion brief | 30 | 10 min | 800 000 | 3 |
| Phase plan | 30 | 10 min | 800 000 | 3 |
| Agenda deck | 20 | 8 min | 500 000 | 2 |
| ถาม AI | the secretary's `chatAgent` limits | | | 0 |
| Coordinator re-plan | 25 | 8 min | 500 000 | 2 |

They are tuned from the cost report and the drafts' quality after a month (§10). A 15-minute run is longer than the job
queue's 10 minutes (`EXPIRE_IN_SECONDS`), so the agentic jobs get their own expiry: the step's time limit plus the
hard stop and margin (`HARD_STOP_GRACE_MS`, `JOB_MARGIN_MS`).

**Cost.** A loop costs several times one call (mostly re-sent context per step; the gateway already trims old tool
results). Expected: a draft goes from one draft-model call to roughly 5–20. The existing project and department budgets
(`ai_budget_usd`) and the gateway's per-call guard stay the only money limit; every step is logged in `ai_calls` with
its feature, so the cost report already splits it.

**When the step takes the one-call path instead** (recorded on the run as `fallback: <reason>`):

| Reason | Check |
| --- | --- |
| `budget_low` | Only when the remaining project (or department, for project-less steps) budget cannot cover the step's estimated loop cost (estimate = the step's token limit × the model's price). Crossing 80 % of a budget only alerts admins (the existing budget alerts); it never thins the drafts. A budget with no limit never falls back. |
| `no_tools` | The draft model cannot call tools. A per-model setting `toolUse: auto | off` in AI settings; `auto` turns itself off for the month (and tells admins) after a run fails with a "tools not supported" error. |
| `provider_quirk` | Known models whose tool calling is unreliable for long runs (a list in `ai/catalog.ts`, empty to start; e.g. a reasoning-only endpoint, or a DeepSeek model that returns tool calls inside its reasoning). |
| `loop_failed` | The loop failed with a non-permanent error on the final attempt: the last attempt is a one-call draft, so a task never ends `ai_failed` just because the loop was tried. |
| `switched_off` | The step kind is off in department or project settings (§9). |

The fallback is today's code path, kept as it is. The draft says on it which path made it ("ร่างแบบเร็ว" vs.
"ร่างแบบค้นข้อมูล") so people know why one looks thinner.

## 7. Live progress and the work log

**What is kept.** A new table `ai_step_runs`: `id`, `kind` (draft, brief, phase_plan, …), `subject` (task, discussion,
work item id), `project_id`, `state` (running, done, failed, fell_back), `path` (loop / one_call + reason), `plan`
(`ChatPlanItem[]`), `steps` (`ChatStep[]`, at most `STEPS_KEPT` = 60), `reasoning` (provider's summary, clipped to
2 000 chars, never encrypted reasoning), `question`, `check` (last self-check problems), `stats` (steps, tokens, cost,
ms, model), timestamps. A step keeps a **label and a short input**, e.g. "ค้นความรู้: ระบบนัดหมาย OPD", "อ่านไฟล์
`apps/api/src/booking.ts` 1–200", "เปิดเว็บ: https://…", never the tool output (that stays out of the database, as
`chat_repo_reads` keeps paths, not content). Kept 180 days (setting), then reduced to `stats`.

**Live.** The step loop turns the gateway's `ChatEvent` stream into a throttled live event `ai_step.progress` (the same
tracker as the secretary's, `PROGRESS_THROTTLE_MS`), sent to people who can see the subject; requesters get the
generic plan only.

**Where it shows.** One component, `AiWorkLog` (reusing the secretary's step panel), in:

- **The task page**: while the AI drafts, the work area shows the work log instead of the empty form: plan with ticks,
  the step list (tool icon + label, running / done / failed), the reasoning summary tail, time and steps used, and a
  "หยุด" button (cancels the job; the person then writes by hand or re-drafts). After the draft is in, it collapses
  into one line above `AiDraft` ("AI ทำ 9 ขั้นใน 1 นาที 40 วินาที · ค้นความรู้ 3 · อ่านโค้ด 4 · ตรวจ 1 รอบ") that
  opens the full log. It works the same for every dedicated view (requirements, design, test cases, …) and the
  text-box fallback, because it sits above the view, not inside it; the view's fields still fill from `yoda-view`.
  The one question (§4) shows as a card at the top of the draft with its suggested answers; answering re-drafts with
  the answer added.
- **The discussion page**: the brief section shows the same log while the brief is pending, and a "ดูขั้นตอน" link
  after.
- **The work item / coordinator panel** (wave 2–3): phase plan and re-plan logs, linked from the plan.

## 8. Relationship to runners: the step hands heavy work to a runner itself

Owner's change (2026-12-08): *"for work that needs a lot of effort, AI can ask a runner to do the task for them and
pick up the outcome."* A preparing step stays on the gateway while reading is enough, and **hands a heavy part of its
work to a runner itself**, then continues with the result.

**When.** The model decides, through an `ask_runner` tool, when a part of the work needs more effort than its own loop:
deep repository exploration (past the repo-read caps), trying something out (running code, a query, a script), design
captures or mockups for a design step, a large analysis. The rules text gives these examples and says: ask for one
clear sub-task, not the whole step; do not ask for what the tools can find.

**The tool.** `ask_runner({ goal, why, expected })`: a clear sub-task spec (what to find or make, why the step needs it,
what to hand back). The step loop turns it into an ordinary agent task (`insertAgentTask`) with:

- `origin: 'step'` (a new `AgentOrigin` value), linked to the step run (`ai_step_runs.id`) and its subject;
- preset `research` (or `design-capture` for a design step), **read-only toward the project's repos**: no write repo,
  no pushes, no merge requests in waves 1–2 (`insertAgentTask` already refuses write without a person: `write_needs_person`);
- the step's project and its repos (`taskRepos`), web per D6, `exec` per the project's `agentExec` (D5 of agent
  tasks); billed to the project (or department) budget like any agent task.

At most **one runner sub-task per step run at a time** and **2 per run** in total (profile setting), so a draft cannot
fan out.

**Waiting.** A runner task takes minutes to hours, far longer than a job. So the loop **suspends**: the step run saves
its conversation (messages so far, plan, the pending tool call id) in `ai_step_runs.state = 'waiting_runner'`, the
`ask_runner` tool call stays open, and the job ends. The task page shows the step as "รอ runner" with the runner session
embedded as runner sessions already are (`TaskCard`, its live log and evidence). The wait follows the runner hold
(`runners.holdHours`, 24 hours by default): a silent runner is held, then expired by the existing sweep.

**Picking up the outcome.** When the agent task reaches `submitted` (or `failed`, `cancelled`, `expired`), an event
handler queues `step-resume` for the waiting run. It loads the saved conversation, answers the open tool call with the
runner's result (summary, report clipped, evidence, confidence; artifacts by reference), and the loop continues: it
reads the outcome, checks it like any other tool result, and uses it in the draft, citing the runner task. The result
is **not** applied to the item by itself: the step's draft is still what people review. The agent task stays on the
item as evidence, already `kept` by the step (no separate "keep / decline" for people).

**When the runner cannot help.** The step never stalls the task silently:

| Case | What the step does |
| --- | --- |
| No runner online, or none with the needed skill (`runnerSkills` match), when it asks | The tool answers at once "no runner available"; the step does its best without it and lists the missing part in `missing`. |
| The runner restarts | Nothing: the hold keeps the run, the same runner continues. |
| The runner times out, fails, is cancelled, or the hold expires | The step resumes with what it has and says what is missing. |
| The step's own time limit | Time spent waiting does **not** count toward the step's time limit (as held time does not count toward runner minutes); the resumed part gets the step's remaining time. |
| Budget cannot cover the runner task | The tool answers "budget" and the step goes on without it. |

**Rules.** Runner delegation respects everything else in this proposal: never in a "do not send to AI" project;
the project fixed by the step loop, never by the model; **requester-facing steps never start a runner**; and a
switch per project for admins and PMs (`stepAgent.runners: on | off`, default on), next to the step-kind switches.

Tasks whose executor is already a runner (`code-change`, independent review) are unchanged. Runner delegation
ships with task drafts in wave 1; discussion briefs and later steps get it in their own wave.

## 9. Risks, migration and rollout

**Risks**

| Risk | Mitigation |
| --- | --- |
| Cost grows several times on drafts and briefs (accepted: quality first) | Per-type limits, `budget_low` only when the budget cannot pay, 80 % alerts to admins, the cost report by feature; a switch per step kind and per project. |
| Slower drafts (from ~30 s to several minutes) | The work log makes the wait visible; people can stop and write; drafts are background jobs already. |
| Data leak through tools (noAi, other projects, requesters) | Scoping fixed by the step loop, filters inside each tool, tests per rule (§10). |
| Prompt injection from repo / web / knowledge | Read-only tools, fenced data, a person reviews every output. |
| Provider differences (no tools, tool calls in reasoning, JSON quirks) | `toolUse` per model, `provider_quirk` list, one-call fallback; `submit_result` avoids JSON mode. |
| Job time limit | `runSeconds` budget per run; the hard stop already exists. |
| Worse drafts in some cases (the model wanders) | Plan + self-check; compare loop vs. one call on samples before turning on by default (§10). |
| Work log growing the database | Labels only, 60 steps max, retention. |
| Runner delegation fans out or stalls a task | One sub-task at a time, 2 per run; no runner means best effort said plainly; failures, timeouts and hold expiry resume the step; read-only toward repos; per-project switch. |

**Migration and rollout**

1. **1.63.0 — the step loop + task drafts.** `ai/steps.ts` (profile, tools, check, log), `ai_step_runs` (one
   migration), shared plan/progress pieces moved out of `secretary/agentic.ts`, department/project settings
   (`stepAgent`) on the AI tab, `AiWorkLog` on the task page, and **runner delegation for task drafts** (§8:
   `ask_runner`, suspend and `step-resume`, `origin: 'step'`). Drafts: default **on** for staff tasks; requester
   tasks get knowledge only and never a runner.
2. **1.64.0 — discussion briefs** on the same runner; brief schema becomes `submit_result`.
3. **1.65.0 — phase plan, agenda deck, ถาม AI.**
4. **Later — coordinator re-plan**, after the coordinator's limits have run a while.

No data migration: old drafts and briefs have no work log and show nothing extra. Turning a step kind off returns it
to today's path at once.

## 10. Test plan

- **Unit (mock model, as `test/ai-gateway.test.ts`):** the loop submits through `submit_result` / text notes; the
  self-check finds a missing view field and the model revises; at most the step's check rounds; at a step or time limit with checks failing the best draft is handed in with what is unfinished (no fallback); `ask_question` once, the second call
  refused; wrap-up at each limit marks the draft incomplete; every fallback reason picks the one-call path and records
  it; a loop failure on the final attempt falls back to one call.
- **Runner delegation:** `ask_runner` creates a read-only agent task (`origin: 'step'`, no write repo) and suspends the
  run; the submitted result resumes it and lands in the draft with its evidence; failed / cancelled / expired resume
  with the gap in `missing`; no runner online answers at once; the per-project switch, noAi, requester steps and an
  exhausted budget refuse the tool; at most 2 per run; waiting time is not counted toward the step's time limit.
- **Scoping and permissions:** each tool with a noAi entry, a noAi project, another project's item, a withheld topic,
  a requester task (no web/repo), a secret-like repo path; the model's `projectId` in tool input is ignored.
- **Progress:** events throttled; the log keeps labels not outputs; requesters get the generic plan; the log survives
  a reload and shows after the draft is in.
- **Integration (test DB):** `draft-task` and `discussion-brief` jobs end to end with the mock model; `ai_calls`
  rows per step; budget guard stops mid-run and the result is a partial draft.
- **Real providers (manual, before turning on by default):** 20 sample tasks of 4 kinds and 10 discussions, loop vs.
  one call, on Anthropic, OpenAI and DeepSeek (OpenRouter): quality score by the owner, time, cost; DeepSeek with and
  without `toolUse`.
- **UI (Playwright):** the work log while drafting, stop, collapsed line after, the question card and re-draft, the
  discussion brief log; Thai and English; phone width.

## 11. Decisions (decided 2026-12-08)

The owner approved every recommendation (a), with two changes. D8 changed: steps hand heavy work to a runner
themselves (§8). D5 changed: the limits are the higher values in §6, department admins
may raise or lower them, and the budget only forces the one-call path when it cannot pay for the loop (80 % only
alerts).

| # | Decision | Options | Decided |
| --- | --- | --- | --- |
| D1 | Which steps, in which order | (a) drafts + briefs first, then phase plan / deck / ถาม AI, coordinator re-plan last, the six others stay one call; (b) every AI step | **(a)** decided: the stay-one-call steps gain little and some run very often. |
| D2 | Default on or off | (a) on for staff-facing steps from their release, with a switch per step kind (department) and per project; (b) off until each project turns it on | **(a)** decided: the fallback keeps it safe, and the owner asked for it everywhere. |
| D3 | Questions while drafting | (a) at most one, the draft still comes with a stated assumption; (b) stop and wait for the answer; (c) none | **(a)** decided: work does not stall on a question, and the answer re-drafts. |
| D4 | Self-check | (a) code checks (view fields, template, done criteria, sources) + up to 3 revise rounds; (b) a second model as reviewer | **(a)** decided: cheaper and deterministic; a model reviewer can come later for high-stakes steps. |
| D5 | Limits and budget | (a) per-type defaults in §6, department setting, project can only lower; one-call fallback when < estimated loop cost left; (b) no special budget rule | **(a), changed by the owner**: the higher limits in §6 (task draft 40 steps / 15 min / 1 000 000 tokens / 3 rounds, …); department admins raise or lower, projects lower only; one-call fallback only when the budget cannot cover the loop; 80 % alerts admins only; at a limit the best draft is handed in with what is unfinished. |
| D6 | Repo and web in preparing steps | (a) repo read and web (per D6 of agent tasks) on for staff steps, never for requester-facing ones; (b) knowledge only | **(a)** decided: reading the code is most of what makes a requirements or design draft better. |
| D7 | Writes from a step | (a) none in waves 1–2; (b) allow draft knowledge entries as light tasks do | **(a)** decided, revisit after wave 2. |
| D8 | Escalating to a runner | (a) the step suggests, a DEV/PM starts it; (b) the step starts a runner by itself within budget | **(b), changed by the owner**: the step's AI asks a runner itself (`ask_runner`) for heavy sub-tasks and continues with the outcome; read-only toward the repos in waves 1–2; respects noAi, project scoping, permissions and budget; never for requester-facing steps; a per-project switch; no runner available means best effort, said plainly (§8). In wave 1 for task drafts. |
| D9 | Work log kept | (a) labels and short inputs, no tool outputs, 180 days; (b) full tool outputs | **(a)** decided: enough to see how the AI worked, without copying repo or web content into the database. |
