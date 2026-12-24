# AI draft for every step's task (1.117.28)

Owner's request: "step ต่างๆ ให้ AI ช่วยได้เลย". A person who opens a task should find a draft to check and edit, not a
blank form. The AI helps by default; the person still submits, approves or asks for changes themselves.

## What happens

1. A human, review or approval task gets an assignee. In the same transaction a row is added to `task_ai_drafts` and the
   job `task-ai-draft` is queued.
2. The job writes the draft with the project's deep model, or hands it to a read-only runner.
3. The task page shows it in a card above the work card: **use**, **draft again**, **discard**.
4. The row is deleted when the task is accepted or sent back. A runner still working on it is stopped.

## Who writes it

| Situation | Order |
| --- | --- |
| Most tasks | the project's deep model, then the department's; without either, a runner |
| Code review (view `code-review`) and the added security review step | a runner that can read the code, then the deep model |
| A requester's approval | a deep model only, from what the requester may see |

- **The light draft model is not a substitute.** The gateway's `deep` job falls back to the draft model when no deep model
  is chosen, so the job checks `hasDeepModel` first. No deep model and no runner: the card says so.
- The runner task is an `explore` agent task (origin `step`): it reads and never changes a repository. It needs a repository
  on the item, a runner online and runner minutes left. If it fails, the deep model is tried; otherwise the card says it failed.

## What a draft may hold

- For a form task: the form's fields, checked with the same schema a submit uses, plus text. For others: text.
- For a review or an approval: findings, each with its source, and what the person should check. The prompt forbids a
  decision or a recommendation, and `suggestedViewData` removes what only a person can say: verdicts, ticks, test
  results, times, the rollback record.
- A deploy link stays only when its address is in the material the AI was given.

## Which tasks get none

| Task | Why |
| --- | --- |
| AI tasks, including a data check the AI runs itself | the AI already does them |
| Gates | Yoda completes them |
| The approval of a design | it has the [deep design review](design-review-qa.md) instead (1.117.41) |
| Human tasks with a requirements or design workspace | the workspace has its own AI draft |
| A requester's own tasks: answers, UAT, trying it out | only the requester knows the answer; a made-up one would be harmful |
| Tasks with no assignee, or only proposed | nobody would read it |
| A form an earlier AI step already fills | the draft is there |
| Projects without AI or not active, sensitive defects, restricted requests | the same rules as the AI brief; an existing draft is deleted |

None of these shows a message. A spent budget, a model that cannot be used, a failure and "no helper" do, to staff.

## Guards

- **One automatic draft per attempt.** The row's key is the task, and each attempt is its own task. A new assignee or a
  second open adds none. A task assigned before 1.117.28 gets its draft when its assignee opens it.
- **Draft again:** 3 times per task per day (Asia/Bangkok), the assignee only. The last draft stays until the new one is ready.
- `requested_at` names the run. Every write of a run is conditional on it, so a late answer never replaces a newer one and
  never comes back after a discard.
- A working row whose job was lost (30 minutes, or its runner ended) is queued again when the assignee opens the task.
- Nothing goes to the timeline. The draft is separate from the person's saved work (`task_drafts`).
- The task never waits for the draft, and no failure of it stops the work.

## On the page

- The form is filled by itself only when all of this holds: staff, not a decision, a form task, nothing typed or saved, not
  sent back, and the draft was ready when the page opened. **Undo** puts the empty form back.
- Otherwise the person clicks **use**. With work of their own in the card, a dialog asks before replacing it; undo is
  offered until they change something.
- Plain text is never filled in by itself, because a text result is sent without a preview.
- Other staff of the project may read the draft. Only the assignee may use, redraft or discard it. A requester sees a plain
  summary, without confidence, reasons or draft again.

## API

`GET /api/tasks/:id/ai-draft`, `POST` (draft again; `429 ai_draft_limit`) and `DELETE` (discard). All answer
`{ state, reason, draft, runsLeft, mine }`. Whoever cannot see the task gets `404`.
