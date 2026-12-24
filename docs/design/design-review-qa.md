# Deep AI review of a design, with questions until nothing is open (1.117.41)

Owner's request: "ใน task อนุมัติการออกแบบ ก็น่าใช้ AI แบบ deep review และถามคำถามให้ตอบจนสิ้นสงสัย เพื่อที่จะพัฒนาต่อได้ง่าย".
Before a design is approved, the AI reads all of it, says what is unclear, and asks. The team answers until no question is
open. The conclusions go with the approval to the people and the AI who build it.

## What happens

1. *อนุมัติการออกแบบ* (`approve-design`) gets an assignee. The job `design-review` starts one review.
2. The review card shows a summary, the risks and gaps found, what is already clear, and numbered questions. Each question
   says why it matters, how severe it is and where it comes from; some offer possible answers.
3. A person answers a question. The AI either settles it with a one-line conclusion or asks once more.
4. When no question is open the card says *ครบแล้ว ไม่มีข้อสงสัยค้าง*.
5. The person approves or asks for changes, as before. Open questions are said beside the buttons and never block them.
6. The decision carries the agreements to the next steps.

A person who is not satisfied with the review can send it to a runner, which also reads the code (see
[A runner looks deeper](#a-runner-looks-deeper)).

It applies to `approve-design` in *New feature* and *Software change*, and to any staff approval of a custom workflow that
works in the design workspace. Other approvals keep the AI draft card of 1.117.28; a design approval has only this one.

## What the AI reads

The task's context pack (the item, its inputs, files, project knowledge and rules), the other accepted results of the item
(requirements, scope sign-off, the look at the existing system, the feasibility review), the design model with the
requirement it is based on, open pins, and the item's discussions with their decisions.

When there is no design or no written requirement the card says which. With neither, the AI is not asked.

The prompt works as a brainstorming and critical review session: the goal and constraints, unstated assumptions, a walk
through every flow with its empty, wrong, late, repeated and concurrent cases, contradictions, other ways, and what hurts
later (migration, access and patient data, other systems, load, testing, rollout). It asks one question per real gap, with its
source. It must not rubber-stamp, pad, or recommend a decision.

## Decisions

| Question | Decision | Why |
| --- | --- | --- |
| Which model | The project's or department's deep model only | The owner asked for a deep review. The gateway falls back to the draft model, so the job checks `hasDeepModel` first and the card says when there is none. |
| No deep model | The card offers a runner for the review; people write the conclusions | A runner task per answer would be slow and cost runner minutes, so only the review itself goes to one. |
| When a runner works | Only when a person presses the button | It costs runner minutes and can take long. Nothing in Yoda starts one by itself here. |
| Who answers | The task's assignee and teammates, the project's SAs, PMs, stream leads and admins | The SA knows the design; the approver decides. Other staff read. Requesters do not see it. |
| A question the AI will not settle | A person writes the conclusion, at any time | After the last answer the AI checks, only a person can close a question. A settled conclusion can be corrected the same way. |
| Open questions at approval | A notice, not a block | The person decides. Open questions go to development marked "ask the team first, do not guess". |
| Asking for changes | Hands on the agreements too | The design step needs them for the new version. |

## Limits

Normal work should never meet a limit: they only stop a runaway. The project's AI budget and runner minutes are the real
guard. All values are at the top of `packages/shared/src/design-review.ts`.

| Limit | Value | At the limit |
| --- | --- | --- |
| AI reviews per task per day (Asia/Bangkok), the automatic one included | 10 | Send it to a runner, keep answering, or review again tomorrow |
| Runner reviews per task per day | 10 | Keep answering, or send it again tomorrow |
| New questions per review | 30 | |
| Answers the AI checks per question | 10 | The team writes the conclusion |
| Answers the AI checks per task per day | 300 | The team writes the conclusions, or sends answers again tomorrow |

The card mentions a limit only when three or fewer are left. A review that never reached the model (no deep model, spent
budget) does not use up one of the day's.

## A runner looks deeper

**ส่งให้ runner ตรวจลึกขึ้น** makes one agent task with the read-only `explore` preset: no commands, no web, no writes.
The person can say what they are not satisfied with; the runner answers that first. It has no time limit of its own: like every
agent task it stops after 60 minutes with no output and no tool call, or after 8 hours in all (a runner older than 1.117.38 stops
60 minutes after it started). The agent is told to aim for about 5 USD; that is a guide and stops nothing. The project's runner
minutes can stop it.

![The review card after a runner's look](screenshots/design-review-1.117.41/done-desktop.png)

- **What it gets.** The design model and the item's inputs and files, the findings so far, every question with its answers
  and conclusion, and the note. It reads the linked repositories and checks the design's claims against the code. It is told
  not to repeat findings or ask again what is settled.
- **What comes back.** The report ends with a `design-review` block. Its findings join the review, marked *จาก runner*, and
  its new questions join the same list with the same answers and conclusions. Repeats are left out by their text. A report
  without a readable block counts as failed; the full report stays with the agent task.
- **On the card.** Waiting (with the reason no runner has taken it yet), working (with its latest progress), done, failed with
  the reason, or stopped. Sending again starts with the same note. The team can keep answering while it works.
- **Without a deep model** the runner's result is the review. The AI cannot check answers then, so the card asks for the
  team's conclusion of each question.
- **The design changed meanwhile.** The result is kept beside the review and marked as out of date. A person adds it with
  **นำผลนี้มารวม**, or sends the design again.
- **One at a time.** One runner per review, and never beside an AI review of the whole design. The decision stops a runner
  that still works. The runner never approves.
- **When it cannot be sent** the card says why: no linked repository, no runner for the project, none online, no runner
  minutes left, or the day's limit. Projects without AI, archived projects, sensitive defects and restricted requests never
  reach a runner either. Such a task cannot be moved to Yoda's own light model.

## Guards

- **Never sent to the AI:** projects without AI, sensitive defects, restricted requests. The card says so. The rule is
  checked again when the job runs. Files marked "do not send to AI" are left out by the context pack.
- **One run at a time.** The job is a singleton per task, and `requested_at` names the run: what comes after a stop, a newer
  run or the decision is not kept.
- **Out of date.** A review records what it was made from (design version, agreed requirement, accepted work, title and
  description). When that changes the card says so and offers a new review. It does not start by itself.
- **Review again** keeps settled questions, drops open ones that no longer matter, and reopens a settled one as a new
  question when the design now contradicts it.
- **Stop** ends the review or the check. The answers stay and can be sent again.
- A run lost for 40 minutes is queued again when someone who may answer opens the task.
- Secrets in answers are redacted before they are stored. Text people wrote is fenced in the prompt as data.

## The agreements

`designAgreements` in `packages/shared` makes the Markdown: settled questions, design decisions to follow, and what is still open.
`submitTask` writes it as `result.agreements` of the decision. The server makes it; what a client sends is ignored.

It then reaches:

- the pages and AI briefs of staff tasks made after the decision, as the input *ข้อตกลงและข้อสรุปจากการตรวจการออกแบบ*, also in the
  phases of a phased item;
- the runner's context for the implementation;
- the AI's phase plan and repository scope;
- the knowledge entry drafted from the approved design.

Requesters never get it.

## Data

Migration `0134_design_reviews`: `design_reviews` (one row per task; `runner` holds the runner's run and what it found), `design_review_questions`, and `design_review_answers`
(every answer and conclusion with who, when, what was asked, and how it ended). Answers are never edited or deleted.

| Route | Does |
| --- | --- |
| `GET /tasks/:id/design-review` | the review, questions and what the caller may do |
| `POST /tasks/:id/design-review` | review again |
| `POST /tasks/:id/design-review/stop` | stop |
| `POST /tasks/:id/design-review/runner` | send to a runner, with an optional `note` |
| `POST /tasks/:id/design-review/runner/stop` | stop the runner |
| `POST /tasks/:id/design-review/runner/add` | add a runner's result that is out of date |
| `POST /tasks/:id/design-review/questions/:questionId/answer` | answer; the AI checks it |
| `POST /tasks/:id/design-review/questions/:questionId/settle` | write or correct the conclusion |

`ai_calls.feature` is `design-review` for reviews and `design-review-answer` for checks.
