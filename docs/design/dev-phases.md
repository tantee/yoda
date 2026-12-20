# Development phases (1.53.0)

Owner's ask: "If the plan splits dev into multiple phases, Yoda should handle the line of dev too." When an approved
design splits development into phases, each phase runs its own development loop (branch, merge request, checks,
evidence, release item) and the work item moves on when all phases are done.

## Model

- **Phases are child work items.** A phase that starts becomes a work item with `parent_id` set, the parent's
  workflow template, starting at the *repeat per phase* step and a phase that ships with the item
  finishes when that step is done (QC, acceptance and the release approvals run on the parent); one that ships
  separately goes on through the later steps itself (its own QC and approve-release floor) before it is release-ready. Everything per item already exists for it: tasks, runner sessions, branches, merge requests, the
  merge gate, branch health, release items, notifications, the timeline. Nothing new to keep in sync.
- **`phase_plans`** (one per item and step): `state` planning → proposed → confirmed, or `single` (run as one);
  `branch_mode` default; `source` ai | person; the AI's reason; who confirmed it.
- **`work_item_phases`**: position, title, scope, acceptance, test cases, `depends_on` (phase ids), ships separately
  (+ feature flag, required then), branch mode override, `state` planned | running | held | done | cancelled,
  `child_id`, cancel reason, redo feedback.
- **Workflow:** `TemplateStep.repeatPerPhase`. `workflowProblems` rejects it on the first step, on a step without a
  code change task, on an optional step, or on more than one step, and on the defect workflow (defect items never get phases). The built-in *new-feature* and *software-change*
  templates set it on `dev`.

## Flow

1. **Planning starts** when the step before the repeat step completes and its accepted text names at least two
   distinct phases (`mentionsPhases`: `เฟส 1`, `ระยะที่ 2`, `phase 1`…), unless the project is "do not send to AI".
   A `planning` plan is inserted and the `phase-plan` job queued. A person can ask for one any time before a phase
   starts (`POST …/phases/propose`) or write one by hand. Deterministic markers keep every other item free of an
   AI round trip before development.
2. **The step waits** (`phaseTurn` returns `wait`) while the plan is `planning` (stale after 15 minutes) or `proposed`.
   The AI's plan (`generateObject`, feature `phase-plan`) is `proposed` and the PMs and SAs are notified. In an
   auto-assign project it is confirmed at once, unless someone already started the step's tasks (then it waits as
   proposed, as when a phase ships separately: only a PM or SA confirms that; the fallback is recorded as
   `auto_ships_separately` / `auto_dev_started`). Confirming hands over: the step's own unstarted tasks are stopped (`handOverToPhases`).
3. **Phases start** when the parent is at the repeat step and every dependency is done (after-merge: its merge
   requests merged) or, stacked, its code review is done. `phaseBaseBranch` gives a stacked phase's runner the earlier
   phase's source branch as base; the merge request still targets the default branch. In a release-train project an
   after-merge phase whose dependency ships with the parent is stacked instead (that merge waits for the parent's
   release: no deadlock). A separate phase may not depend on a shared one (`ships_alone_on_shared`). The child's code task's home
   runner is the previous phase's (`carryHomeRunner`).
4. **Phase inputs** (context pack): the parent's approved design text, "This phase: n of m" (scope, acceptance, test
   cases), and "Earlier phases" (results, merge requests, session digest).
5. **Done.** A child finishing the repeat step (`state = 'running'` re-checked under the lock: a held phase is not
   finished) marks its phase done and queues `phase-sync` on the parent (a child
   never locks its parent; lock order is parent → child → phase rows). A merged merge request on a child queues it
   too. The parent's step is complete when every phase is done or cancelled, at least one done
   (`phasedStepComplete`).

## Changes, send-back, cancel

- `PUT /work-items/:id/phases` replaces the plan; the diff is audited as add / split / remove / edit / move ops on
  `work_item.phases_changed`. Started phases cannot be removed or edited. A reason is required once confirmed.
- `POST …/phases/single` (run as one) and `POST …/phases/:phaseId/cancel` (cancels the child item too) take a reason.
- Send-back from a child delegates to the parent under the parent's D14 rules (`sendBackFromPhase`). Any send-back or
  reopen of the parent whose span includes the repeat step (`redoPhases`) holds every running, held or done phase,
  keeping the reason as `redo_feedback`; when the parent is back at the step they resume (`resumePhaseItem`, locked and
  re-checked): done children are reactivated, their tasks superseded and redone with the feedback, so the parent never
  passes the step again without rework. A child reopens or is sent back only within its phase (`phase_item`).
- Cancelling the parent cancels its children; a child is cancelled only through `…/phases/:phaseId/cancel` (a planner,
  a reason, audited; the child item locked and the row read again). A held phase whose item had finished is cancelled
  too: the item is cancelled, `shipsWithParent` reports every cancelled phase as never approved (release view and
  trains), and its open merge requests are closed on the host (since 1.110.0 by the `work-cleanup` job, which also deletes the
  branches Yoda made for it: `work/cleanup.ts`, `work_item.mr_closed`, `work_item.branch_deleted`; before, `phase-sync`
  with `work_item.phase_mr_closed`). Only merge requests Yoda opened (`code.mr_requested`, or from a branch recorded in
  `work_item_branches`) are closed; others linked to the item stay open (`work_item.mr_left_open`). A branch's recorded
  commit comes only from the runner's own report or the merge commit of Yoda's update from main, never from the head
  the host shows. Known window: neither host deletes a branch conditionally, so a push between the last `branchInfo`
  and `deleteBranch` (one round trip) is lost. GitLab's update from main reports its merge commit only when the commit's
  first parent is the head the update was made from. A merge request whose create answer was lost (no
  `code.mr_requested`) arrives by webhook and is left open on cancel, the safe side. A split (coordinator) cancels the stuck phase, so its branch goes too. A held phase's item opens no attempts (its stopped tasks are superseded).
- A phase that ships separately and went on past the repeat step (QC) sends back within its own steps; only a child at
  its repeat step, with the parent there too, sends the parent back.
- Moving items to a newer workflow version refuses (`unsafe: phases`) an item in phases, or a phase item, when the new
  version repeats another step or none. Asking the AI for a new plan over a confirmed one needs a reason and records `phases_changed`
  (`replan`). Children and parents with started phases cannot be moved or switched to another workflow; a child past
  the repeat step by any route still finishes its phase (`phaseItemPassed`).
- Guard rails G1-G3 at the repeat step count the phase items' tasks too.
- Sensitivity: `sensitiveDefectIds` treats a child as its parent; the phase-plan prompt uses `aiTitle`.

## Releases

- The merge gate reads a child's earlier-step reviews and approvals from the parent's tasks; its own code review
  counts.
- A phase that ships with the item is "approved" for a release only once the parent is past its release approvals
  (`shipsWithParent`, `pastReleaseApprovals`); release trains skip it until then. A phase that ships separately goes
  into a release on its own behind its feature flag, once its own item passed its release approvals.
- Children get no issue (`queueIssueSync` skips them), so a phase merge request never closes the parent's issue.

## API

| Method | Path | |
|---|---|---|
| GET | `/work-items/:id/phases` | `PhasePlanView`: step, plan, phases with state, wait reason, child, tasks, MRs |
| POST | `/work-items/:id/phases/propose` | ask the AI for a plan |
| PUT | `/work-items/:id/phases` | confirm or change (`PhasePlanInput`) |
| POST | `/work-items/:id/phases/single` | run as one phase (`{ reason }`) |
| POST | `/work-items/:id/phases/:phaseId/cancel` | cancel a phase (`{ reason }`) |

PMs, SAs, the stream lead and admins plan; anyone who can see the item reads.
