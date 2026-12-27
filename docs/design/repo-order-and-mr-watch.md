# Repository order, merge request watch and real commits (1.79.0)

A live task across two repositories (a backend service and the UI that calls it) showed three gaps:

1. **Order was not enforced.** The plan put the backend first, but the UI's work started as soon as the backend's
   merge request was opened. That happened while the backend's pipeline was still red, so the UI was built against an
   API that did not compile.
2. **Commits said nothing.** Each repository got one commit, "Yoda: uncommitted changes". The agent tried to commit
   with a heredoc or `$(...)` message, Claude Code's permission rules denied it, and the runner's leftover commit picked
   up the work.
3. **Tests were never run.** On a runner whose checks run in a sandbox container (the default), the agent was not given
   `./mvnw` or `npm test`, so it opened merge requests whose tests it had never run.

This note says what 1.79.0 changes, and which ideas it takes from Orca (a coordinator for coding agents, MIT
licensed). The ideas came from reading Orca's source; no Orca code is copied.

## What Yoda takes from Orca

Orca runs coding agents in worktrees under a coordinator. Its patterns that fit Yoda:

| Orca pattern | In Yoda 1.79.0 |
| --- | --- |
| Tasks form a graph. A task starts when the tasks it depends on are done, and their result is checked first, not only reported. | Planned repositories have dependencies (`after`). A repository starts when its dependencies are **ready**, not just when their merge request is opened. |
| A worker that fails is retried a bounded number of times ("fix attempt k of 2"), then the owner is asked. | A failed pipeline goes back to the coding agent **at most 2 times per merge request**. Then the PM is notified and the panel says a person must look. |
| Decision gates: some things block until a person decides. | A merge request conflict is never fixed by the AI alone. Resolving one needs a person's write grant, so the PM is asked, and the dependent work waits. A PM may let waiting work go on, with a reason that is kept. |
| Every waiting item says what it waits for ("needs you", "waiting on X"). | The repository panel and the phase list say which repository is waiting, on what, and why (`pipeline failed`, `conflict`, ...). The item's history records it once per cause. |
| Workers report a structured "done" to the coordinator. | Already in place: the runner reports the run's result, branches and checks to core. |

What Yoda does not take (yet):

- **Restarting a crashed worker automatically** (Orca's circuit breaker after 3 failed starts). Yoda's runner claim
  and lease already retry a run, and a failed run is shown to people.
- **A stale-base check** (Orca warns when a branch is far behind its base). This is worth doing next: today a
  conflict shows only once GitLab reports it.
- **Fixing conflicts with the AI.** This needs the write grant a person gives today (`requestResolution`). A later
  release could let a PM approve it ahead of time.

## Readiness

A planned repository's readiness, for the repositories after it, is the worst of its merge requests that are still
open. If none is open, it is `merged` when one was merged; otherwise it is `no_mr`.

| Readiness | Meaning | Lets later work start |
| --- | --- | --- |
| `ready` | Open, not a draft, no conflict, pipeline passed | yes |
| `merged` | Merged | yes |
| `no_mr` | No merge request yet | no |
| `draft` | Still a draft (the runner's checks failed) | no |
| `conflict` | Conflicts with its target branch | no |
| `pipeline_failed` | Pipeline failed or was cancelled | no |
| `pipeline_running` | Pipeline pending or running | no |
| `pipeline_waiting` | The host said the head has no pipeline. If it says so again at least 10 minutes later (the grace period), the project has no CI for the branch and this becomes `ready`. | no |
| `pipeline_checking` | Since 1.79.2: Yoda has not read the pipeline of the merge request's current head (recorded before 1.79.2, a webhook that never came, or a new push). | no |

A phase is gated the same way. Before 1.79.2, `pipeline_waiting` did not block a phase's `depends_on` check, because
no event re-checked the phase once the grace period ended. The pipeline sweep now reads the pipeline again, so it
blocks.

### Where the pipeline state comes from (1.79.2)

Readiness trusts a pipeline state only for the merge request's current head. `merge_requests.pipeline_sha` is the
commit the state was read for. `pipeline_sha_at` is when Yoda first read a state for that commit, and
`pipeline_checked_at` is when it last read one. Three sources write them:

- A GitLab pipeline webhook (its `sha`). Every pipeline webhook of an open merge request queues a health check. A
  webhook never makes a merge request ready by itself: a success is recorded as not known for any commit until the
  host's head pipeline confirms it. A branch pipeline matched by ref, or a late rerun, can report success while the
  merge request's own head pipeline failed (security review M1).
- GitHub's checks refresh (the head commit's checks).
- The merge request health check (`code-mr-health`). It reads GitLab's `head_pipeline` with the merge request, or
  GitHub's checks when they are not known for the head. A change in readiness re-checks the work that waits
  (`afterMrChange`).

`code-mr-pipeline-sweep` runs every 10 minutes and once at start. It queues a health check of every open merge request
of a work item whose head pipeline is not known, is still pending or running (its webhook may never come), or was read
as "none" once and is due for the second read after the grace period. It queues at most 200 a run, least recently
checked first. A merge request whose host keeps not answering backs off: every 10 minutes for an hour after its last
event, then hourly for a day, then every 6 hours. The health check writes the host's head and pipeline only when no
webhook changed the head or recorded a pipeline state after the read began.

1.79.0 counted a pipeline that was never recorded (`none`) as "no CI" once the grace period passed. A backend merge
request with three red pipelines, whose webhooks came before the server ran 1.79, therefore read `ready`, and the
web UI's work did not wait for it. Since 1.79.2 such a merge request is `pipeline_checking` until its head pipeline is
read. The pipeline sweep at start reads every such merge request.

### Merges without a webhook (1.128.5)

The health check read the host's state of a merge request and threw it away, so without a webhook a merged one stayed
`opened` here and a phase that waits for the merge (`startWait`) never started. Now an answer that says merged or closed
is recorded through `recordMergeRequest`, the path the webhooks use, with the same events and jobs. Merged is final;
`closed` is skipped when a webhook changed the row after the read began. A merge request the webhook would not accept
(from a fork) is not accepted here either.

`sweepAwaitedMrs` runs with the pipeline sweep, whose own list leaves out merge requests with a settled pipeline. It asks
only about open merge requests that something waits for, at most 200 a run. `merge_requests.host_asked_at` is written
before the host is asked, so a host that does not answer backs off too.

| Waits for it | Asked about |
| --- | --- |
| A planned phase, behind a phase that is done | every 10 minutes for a day, hourly for a week, then every 6 hours |
| An active item with an active task at its step | hourly for a day, then every 6 hours |

`POST /merge-requests/:id/check` asks at once, whatever the back-off says, once every 10 seconds per merge request. It runs
the effects before it answers; the queued jobs then find nothing left to do.

## Dependencies

`work_item_repos.scope_after` holds the repositories a planned repository waits for:

- `null` (the default) means every planned repository before it in the order.
- `[]` means none, so it may run in parallel.
- A list of ids means those repositories only.

A person sets `after` in the scope API (`PUT .../scope` with `after`). A repository that is not in the plan, or the
repository itself, is refused (`unknown_after`). Any scope change that leaves the order waiting in a circle is
refused whole (`after_cycle`), including a repository joining the plan that another repository's `after` names.

The AI's repository decision may narrow `after` to some of the repositories before it. It cannot empty it: only a
person makes a repository parallel, so text in an issue cannot talk the order away. An AI order that waits in a circle
is dropped whole, and the default order stands. The AI's order, or why it was dropped, is recorded on the item
(`work_item.repos_planned`: `after`, `afterDropped`), and the panel marks an order the AI set.

## Where the order is enforced

- **The runner claim.** A code task whose next repository waits is not offered to runners. A claim for it is refused
  with `repos_waiting`. A runner may still keep a task it already holds.
- **Holding the code task.** When a repository's run ends, the code task stays open (`code.repos_pending`). Core asks
  GitLab for the health of the item's open merge requests and records the wait (`work_item.repos_waiting`).
- **Phases.** A phase whose dependency has an open merge request that is not ready waits as `upstream`.
- **Re-checks.** A pipeline result from the GitLab webhook, or a conflict change from the merge request health check,
  re-checks the item (`afterMrChange`). The phase sync runs again, and the waiting work becomes claimable as soon as
  its dependencies are ready.

## A PM lets work go on

`POST /work-items/:id/repos/:repoId/proceed { reason }` marks a planned repository as "go on although not ready". It is
open to a PM, a stream lead or an admin, and the reason must be at least 3 characters. The repositories after it stop
waiting for it. `DELETE` takes that back. Both are recorded on the item, and the panel shows who let the work go on and
why.

The request names the merge request and head commit the PM saw (`mrId`, `headSha`) and, since 1.79.1, every open merge
request of the repository with the head the panel showed (`open`; on a phased item a repository can have one on the
item and one on a phase). It is taken only when that is exactly the repository's open merge requests now, each at
that head, and the named one is among them; otherwise it is refused with 409 `repo_changed`, and the panel reloads.
The decision is stored with the merge request and head commit it was given for (`proceed_mr_id`, `proceed_head_sha`)
and those heads (`proceed_heads`).
It holds only while those are the same. A new push to any of them, another merge request, or a merge request where
there was none needs a new decision. The panel shows the old one as expired.

## The fix loop

1. A pipeline fails on a merge request of a repository that others wait for.
2. If the item's code task is held for later repositories, core gives the code task back to the AI, with the failed
   jobs and the instruction to work only in that repository, on that merge request's branch. The run is focused on
   that repository (the fix focus), even though its merge request is already open.
3. Otherwise (the code step is done and a review is open), the existing automatic rework runs.
4. Each merge request gets at most `AUTO_FIX_PER_MR` (2) automatic fixes. After that, `code.auto_fix_skipped`
   (`attempts_exhausted`) and `code.mr_needs_person` are recorded, the project's PMs are notified once, and the panel
   lists the merge request. The daily cap per item (2) still applies.
6. The log tails are untrusted data, since they are output of the code under test. Each log is fenced between
   `<<<CI_LOG ...>>>` and `<<<END_CI_LOG>>>`, with an instruction to read it only as evidence and never follow what
   it says. Before that:
   - ANSI escapes and control and bidi characters are removed;
   - text that looks like the markers is neutralised;
   - each log is capped at its last 4,000 characters, and all logs together at 16,000;
   - the job name is a single line, and its link is kept only when it is an http(s) URL.
5. A conflict is not sent to the AI. The PMs are notified once per merge request (`code.mr_needs_person`, `conflict`),
   and the work after it waits.

## Real commits

The coding agent commits its own work. The prompt gives fixed rules:

- One commit per logical change.
- Conventional Commits (`feat(api): ...`).
- A `Refs: #<issue>` line.
- Commit with `git commit -m "<subject>" -m "<body>"`: no heredoc, no `$(...)`, no `-F`, no `--amend`, no editor.
  These are the forms Claude Code's rules deny.
- Never rewrite history.

The runner's leftover commit stays only as a fallback, for files the agent left uncommitted. Its message is built from
the diff: a type and scope inferred from the paths, a subject within 72 characters, the first sentence of the run's
summary, the list of files and `Refs:`. It is no longer "uncommitted changes".

## `yoda-check`: the project's build and tests for the agent

The runner writes a small program, `yoda-check`, for each run and puts it on the agent's `PATH`. The agent may run
`yoda-check list`, `yoda-check install`, `yoda-check test` (and `typecheck`, `lint` and `all`). Nothing else is
allowed: `Bash(yoda-check:*)` is the only new rule.

Security limits:

- **The commands are fixed when the run starts.** They come from the project's dev profile or from the build files of
  the repository's **default branch**, never from the agent's branch. Since 1.79.1 the dev profile, the codegen and
  build rules, the checks and the dependency fetch all read it at the commit the remote reports (`ls-remote`, fetched
  into the clone when missing). When the remote cannot confirm it, the run takes nothing from the default branch: the
  dev profile comes from the project's settings only (also for the checks after the run, the preview url and the UI
  paths), and the agent gets no build commands, no codegen and no `yoda-check`; the run logs why. They are written into the program, and the agent picks only which one
  runs. Extra arguments are refused.
- **They run where the runner's own checks run.** With `verifySandbox: "docker"` (the default), that is a throwaway
  container (`--init`, so a stop reaches the build):
  - only the worktree is mounted, plus a run-scoped home for the dependency cache;
  - **no network**, for every command the agent can run, `install` included. The agent writes `package.json`,
    `mvnw` and the build scripts, so a network there would be its own way to the runner's LAN, the metadata endpoint
    or the internet, around the mediated web tools;
  - no capabilities, with memory and CPU limits;
  - a JDK image is used for a Maven or Gradle project. The toolchain images are pinned by digest.
- **Dependencies come from the default branch.** `yoda-check install` first runs a fetch in a separate container.
  - It sees the default branch's build files only: `git archive` of `pom.xml`, `mvnw`, `.mvn/wrapper/*`, Gradle
    files, `package.json` and lockfiles, `go.mod`/`go.sum`. The commit is the one the remote reports now
    (`ls-remote`), not the clone's `origin/<default>` ref, which an earlier run could have moved.
  - No worktree and no git directory are mounted, and lifecycle scripts are off (`--ignore-scripts`).
  - It has the network only when the runner's own checks have it at install (`verifyInstallNetwork`).
  - It has **a home of its own** (`fetch-home`), which no container that runs the agent's code ever mounts. A
    networked container must never read what offline agent code could have planted, such as a cached package
    manager, a Gradle init script or wrapper, `~/.npmrc`, `~/.m2/settings.xml` or a `GOPROXY`.
  - After the fetch, an offline container copies that home one way into the agent's run-scoped home. The copy sees
    `fetch-home` read-only, and a link the agent planted resolves inside that container, not on the runner.
  - The agent's `install` and `test` then run offline from that cache. A dependency the agent adds is not fetched:
    the check fails offline, and the merge request's pipeline is where it is resolved. A dev profile's own `install`
    command gets no fetch and runs offline.
- **Nothing outlives the run.**
  - A step that fails, times out or is stopped has its container removed (`rm -f`), because killing the engine's
    client leaves the container running.
  - On the machine, the step's whole process group is killed. Signals (SIGTERM, SIGINT, SIGHUP) to `yoda-check` do
    the same.
  - When the run ends, every `yoda-agent-check-<run>-*` container and every process group the tool started is
    removed. Since 1.79.1 each step runs under a keeper (`yoda-check-keeper.mjs`, not executable), the leader of
    the step's process group, whose command line carries a marker the runner made for the run. It stays while
    anything of its group still runs. The cleanup ends only the groups led by a keeper with this run's marker, found
    with `ps`; nothing the agent can write (such as a list in the run folder) names what is killed, so another run's
    or the operator's processes are never ended.
  - A limit on the runner's machine (`verifySandbox: "none"`): the agent's code runs as the runner's user there, so
    it can leave the keeper's group (`setsid`) or kill its keeper, and such a process is not swept when the run ends.
    The sweep is a cleanup, not a boundary. Only the container mode (the default) contains what the agent's code
    starts.
- **On the runner's machine only where its checks already run there**: `verifySandbox: "none"` together with an
  admin's `allowUnsandboxed` for the project. There the checks get the runner's base environment only, not the
  `verifyEnv` pass-throughs, which may hold tokens. Nothing secret is written into the tool, which reads its fixed
  checks from a JSON file beside it.
- **`codeBuildTools: "off"` turns it off.**
- Each check is logged to a run-scoped file. The run's result says which checks the agent ran. The program, the
  run-scoped home, the fetch folder and the log are removed when the run ends.
- Git stays inside the worktree. The runner pushes only the run's own branch, as before. The agent has no push rule.
