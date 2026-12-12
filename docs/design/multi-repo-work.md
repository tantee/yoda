# Work across repositories (1.67.0)

Owner's report: a project with two repositories, a GraphQL backend and a web UI that generates its types from the
backend's schema (codegen). A work item that needed both was developed in the backend only; nothing happened in the
UI repository, and the item finished as if done. A person would work it in phases: the backend first, then in the UI
regenerate the GraphQL types from the updated schema and build the UI change on top.

## Why it collapsed into one repository (before 1.67.0)

1. **The runner worked one repository per run.** `pickRepo` took the first repository with a default branch (ordered
   by path); the others were only named in a note. Nothing ran another run for them.
2. **The code task was done on the first result.** Core accepted the code-change task on any runner submit, and the
   merge request effect accepted it on the first opened merge request, whichever repository it was in.
3. **Phases were only planned when the design said "phase".** `maybeStartPlanning` looked for phase words in the
   design; a two-repository change without them ran as one.
4. **Phases had no repository.** `spawnPhase` linked every repository of the item to every phase, so even a phased
   item's phases each worked "the first repository".
5. **Nothing checked the repositories at the end.** No completion check or coordinator signal knew which repositories
   the work needed, and every work item links all of the project's repositories by default, so "linked" said nothing.

## Model

- **`project_repos.role`**: the project's words for a repository ("GraphQL backend: the schema source", "web UI:
  codegen from the backend schema"). Planning, the design AI and the runner's pack read it.
- **`work_item_repos.scope`**: per work item and repository, `change` | `no_change` | null, with `scope_reason`
  (what changes there, or why not; shown on the work item), `scope_order` (the order of work), `scope_source`
  (ai | person), `scope_by`, `scope_at`. Every decision is an event (`work_item.repo_scope`).
- **The planned set** (`plannedRepos`) is the links with `change`. Every work item links all of the project's
  repositories by default, so linking means nothing on its own: only planning (or a person) puts a repository in the
  set. Null means "not in the plan", the same as `no_change` without a reason.
- **`work_item_phases.repo_ids`**: the repository a phase works. When two or more are planned, each phase works exactly
  one, and every planned repository has a phase (`phase_repo_required`, `repo_not_covered`). A phase links only its
  repository, with scope `change`.
- **Across repositories** (`acrossRepos`) means two or more planned. Anything else, including a two-repository project
  whose change needs one, behaves exactly as a single-repository item did before. A phase of an item across
  repositories checks its own one repository (`checksRepos`).
- **Pending repositories** (`pendingRepos`): planned, without an opened or merged merge request on the item or one of
  its live phases. Repositories outside the plan never wait.

## Flow

1. **Design.** The design AI is asked to name the repositories the change touches and their order (contract first).
2. **Plan the repositories.** At design approval an item linked to two or more repositories goes to the phase-plan AI
   (the development step waits for it), which reads the repositories and decides per repository `change` (and what)
   or not (and why). If it plans one repository and does not split, the plan becomes `single`: no phases, the item
   runs as an ordinary one-repository item (`work_item.repos_planned`; the row stays, so coming back to the step does
   not plan again). With two or more it plans one phase per
   repository, a dependent repository's phase depending on the phase whose contract it consumes. The plan check
   (`checkPhasePlan`) sends back a plan that misses a repository, leaves a reason out, or does not split two planned
   repositories; if the AI still answers with one phase for two, `applyAiPlan` makes one phase per repository in the
   AI's order. A workflow without phases (a bug fix) gets the decision from the `repo-scope` job (`maybeDecideRepos`,
   one AI call before its code step). It holds the code step: `work_items.repos_deciding_at` is set, and no runner is
   offered or may claim the code task (`repos_deciding`) for up to 5 minutes (`REPO_SCOPE_HOLD_MS`). The job clears
   it when it ends; a person's decision clears it too. Past 5 minutes runners go on as before (the first repository)
   and the work item page says the decision timed out; when the AI fails or names nothing it says so
   (`work_item.repos_plan_failed`, reason `no_ai` | `failed` | `none`). An answer that arrives once the item is past
   its code step is dropped (`late`): a repository added then would never be worked (1.70.0: at the code step it is
   used, and an accepted code task works the new repository again). A person's decision is never overwritten by the
   AI. A PM, SA or DEV can add or remove a repository while the item is at or before its code step; adding one after
   it is refused (`code_step_passed`: send the item back first), and a repository with a merge request cannot be
   taken out (`repo_has_mr`).
   **Re-planning the phases.** When a person adds a repository that no live phase works, or takes out one that a
   planned phase still works, on an item with a confirmed plan at or before its phased step (`replanForRepos`), the
   event `work_item.repos_replan` is recorded. Where the coordinator watches the project it re-plans
   (`replanItem`, trigger `repos_changed`): the AI adds a phase for the repository (`repo` names it, placed after the
   phases it builds on) or removes the planned phases that work only the removed one (kind `remove`; their dependants
   wait for what they waited for), and the PM approves or keeps the plan, like any re-plan (neither proposing nor
   applying it is held by the two-re-plan limit, which is for the AI's own, and the applied one is logged as
   `replan_repos`, which that limit does not count). `remove` is accepted only in such a re-plan and only for a phase
   that works no repository still in the plan. With no proposal (the AI proposes none, or none that applies) the
   planners are told to edit the plan. Where the coordinator does not watch, the planners are told at once, and if it
   starts watching later it still takes the change while it holds. An item planned as one repository by the AI (no
   plan, or `single`) that gets a second one before its code started is planned again. Left as it is, a repository
   still pending once every phase is finished gets a phase of its own (step 6).
3. **Upstream.** The pack of a run gets `upstream`: the merge requests of its dependency phases in other repositories
   (or, for an item without phases, its own merge requests in other repositories), at the source branch while open or
   the target branch once merged. The runner (1.67.0) checks each out read-only beside the worktree, lists the
   contract files there (`*.graphql(s)`, `*.gql`, `schema.json`, OpenAPI/Swagger), and finds the repository's codegen:
   the dev profile's `codegen`, a package.json script that reads as one or calls a known generator, or a codegen
   config. A codegen learnt from the repository is written as a project knowledge fact ("Convention: codegen in …").
   When the schema can only come from a running server or the checkout failed, the agent calls `ask_human` with what
   is missing; it does not skip the codegen or hand-write generated files. The pack names the planned set; with one
   planned, the run is told to work there.
4. **Merge requests.** One per repository. When the item is across repositories its description links the work item
   and the other repositories' merge requests, and those get a comment naming the new one.
5. **Completion.** Across repositories, `submitResult` holds the code task open while a planned repository is pending
   (`code.repos_pending`; outcome `repos_pending` for a 1.67 runner, which then works the next one). An older runner
   always works the first repository, so instead the AI gives up on the task (`ai.failed`, `runner_upgrade_needed`),
   the PMs are told to upgrade it and the work item page says so. A run that opened nothing in its planned repository
   must end its summary with `YODA-NO-CHANGE: <reason>` (the repository leaves the plan with that reason); without it
   the AI gives up (`ai.failed`, `repo_untouched`) and a person decides. A run that worked a repository that no longer
   waits and opened no new merge request there (the imported branch's repository again, or a fallback past a planned
   repository with no default branch) also stops for a person (`ai.failed`, `repo_not_pending`), so the task is never
   sent to the AI in a loop. An imported branch's repository comes first only while it is pending; after that the run
   works the next pending repository on the item's own branch. A person's submit is refused with `repos_pending` and
   the list (`blockingRepos`); so is an automatic apply of an agent task's result onto a code task
   (`reposBlockingCode`). The merge request effect does not accept the code task while a
   planned repository is pending; `acceptWhenAllRepos` accepts the held task once nothing is pending. A phased step
   is complete only when no planned repository is pending.
6. **Sent back, not finished.** When every phase is finished (done or cancelled) and a planned repository is still
   pending, `coverMissingRepos` adds a phase for it after the done phases and tells the planners; the coordinator raises
   `repo_untouched` (per done phase whose repository is still pending without a merge request, and for the item). A
   phase's "no change" (from its run or a person) is the work item's too, so neither happens for it.

## Work already under way (1.70.0)

The live install had an item designed before 1.67: no plan, its code ran in the backend only, testing sent it back,
and "add to the plan" for the UI was refused as `code_step_passed` while the item was at its code step (its code task
of that round was accepted). Planning ran only at design approval (`maybeStartPlanning`) or right before a step
without phases (`maybeDecideRepos`), so an item that reached its code step any other way was never planned.

- **Decided before every code run.** `decideReposBeforeCode` runs when a code task attempt is created
  (`createTaskAttempt`, trigger `code_task`) and from the 15-minute sweep for items already at their code step
  (`sweepUndecidedRepos`, trigger `sweep`; the AI call is in the `repo-scope` job). It applies to a top-level item at
  a step with a code task, with no phase plan or a `single` one (planning failed), two or more linked repositories and
  none decided, in a project that sends work to the AI, once per attempt of the code task (no decision event since
  that attempt's `task.created`). It holds runners like the step-entry decision (`work_item.repos_deciding`). The
  sweep's query only narrows the candidates (it cannot read the workflow); each is checked without a lock
  (`repoDecisionDue`) and locked only when due, and the candidates are read page by page to the end, so items past
  their code step never use up the sweep (security review M3).
- **A repository with the item's merge request is planned** (`planReposWithMr`), whatever the AI says: the work there
  happened.
- **`code_step_passed` means past the code step**: the current step comes after every step with a code task
  (`stepAfterCode`). At the code step a repository may be added even when this round's code task is accepted;
  `reopenCodeForRepos` then gives the code task another attempt for the planned repositories without a merge request
  (open reviews of it are rejected as a send-back rejects them, with no result written in the reviewer's name, and
  accepted ones superseded, so the review is done again; a pending `step_advance` proposal is superseded), recorded as
  `work_item.code_reopened_for_repos`. The AI's answer does the same; it is dropped as `late` only past the code step.
  The view carries `canAdd` (the same rule, so the card hides "add" past the code step) and `unplanned`
  (`before_code`, `code_ran`, `past_code`, `no_ai`) for the card's text.
- **Runner (1.70.0).** A code run always gets the git commands to commit (`CODE_GIT_RULES`) and, with `codeBuildTools`
  (`auto`: on a runner with `verifySandbox: "none"` where the admin allows code outside a sandbox; `on`; `off`), the
  repository's build and test commands (`codeBuildRules`: the dev profile and the default branch's build files). The
  agent has `agentEnv` (no credentials or secret-named variables; git with no credential helper, ssh, hooks,
  fsmonitor or signing, and a push URL that goes nowhere), `agentGitDenials('.')`, `CODE_GIT_DENIALS` (prefix rules,
  a first line only), and the git wrapper (`git-guard.ts`), which parses the arguments as git does and refuses any
  path or option value outside the run's folders, `--no-index`/`--output`/`--file`/`--template` in any abbreviation
  and `-F`/`-t` among a commit's short options (security re-review N1), and an agent task's `git grep -O` / `git blame
  --contents` / `-S` (H1). Refused commands are listed with token-like
  values redacted. Claude Code's `permission_denials` are read
  from the result and listed on the task, with a note when the runner committed for the agent; a run that added no
  commit to a branch with earlier commits says its merge request is unchanged. The owner's runner had no way to run
  `./mvnw`, `mvn` or `java` (the defaults allow only git), which is why the tests never ran.

## Where it shows

- Work item → **งานแยกตาม repository** (two or more linked): the planned set, then one row per repository with its
  role, status (to do, MR open, merged, not in the plan), the AI's or a person's reason and who decided, its phases and
  merge requests. A PM, SA or DEV adds a repository to the plan or takes one out (a reason is optional for a person);
  a repository with a merge request cannot be taken out. A warning shows when an older runner must be upgraded (on the
  item or one of its phases), and while the AI decides the repositories of an item without phases (or when it timed
  out, failed or answered too late).
- Phase editor: the repository of each phase. Project → Repositories: the role, and the dev profile's `codegen`.
- The coordinator's re-plan question names the trigger ("a repository was added to or taken out of the plan") and
  lists added and removed phases.

## Runner safety (security review of PR 143)

- The codegen command is detected from the repository's default branch (`origin/<default>`, like the dev profile),
  never the run's branch, and only from a plain package.json script name (`[\w:.-]`).
- The convention note goes through the runner's own tool `record_convention`, which the agent of every Claude run is
  denied (agent tasks and code runs alike, added to whatever `disallowedTools` the runner sets; Codex allowlists core's
  tools); the agent's `write_knowledge` writes on the work item only.
- `record_convention` takes structured fields, not text: `{ runId, repoId, command, by, configs }`. Core checks that the
  repository is linked to the run's work item, that the command is `<pnpm|yarn|bun|npm> run <script>` or
  `npx graphql-codegen`, that `by` names that script (or a codegen config for graphql-codegen) and that the configs are
  known codegen file names, then writes the note itself, once per project and repository.
- A read-only folder (an upstream checkout, a step's `in/`) is denied file edits by Claude Code rules too, not only by
  the prompt.

## Order, readiness and the fix loop (1.79.0)

A later repository starts when the planned repositories it depends on are ready, not merely opened. A failed pipeline
goes back to the coding agent at most twice per merge request, and then a person is asked. See
[repo-order-and-mr-watch.md](repo-order-and-mr-watch.md).

## Not in scope

- Starting a backend from the runner to introspect a schema over HTTP. The agent says what is missing instead.
- Several repositories in one phase: a phase works one repository, so its branch, merge request, checks and review stay
  one-to-one.
