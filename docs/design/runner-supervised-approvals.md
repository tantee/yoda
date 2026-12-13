# Runner coding rounds that work: isolated agents, supervised approvals, per-stack checks (1.80.0)


## What went wrong

A live round on T-HIS (work item `0fa5e671`, dev round 8, `his-service` then `his-ui`) on a macOS runner showed four
problems:

1. **The host user's Claude Code settings leaked into the agent.** The runner starts `claude` as its owner's user,
   so Claude Code loaded `~/.claude/settings.json`: its hooks (RTK rewrites `git status` into `rtk git status`), its
   permissions and plugins. The runner's tool rules (`Bash(git status:*)`) then never matched, so every git command
   asked for a permission nobody could give in a headless run, and the agent stalled.
2. **Plain git in the agent's own worktree needed approval.** Even without the hook, `git branch`, `git show` with
   options or `ls`/`find`/`grep` in the worktree were not on the static lists.
3. **The checks' image could not be pulled.** Docker Desktop's `credsStore` named a helper that was not on the
   service's PATH (`docker-credential-desktop`), so `yoda-check` failed with exit 127 and the agent read "command not
   found" as a fault in the repository.
4. **A later round worked only the first repository.** Both repositories already had their merge requests, so
   `pendingRepos` was empty, the run worked `his-service`, and its result completed the code task. Nothing ever
   visited `his-ui` in that round.

## A. The agent runs with Yoda's settings, not its owner's

Runner config `agentSettings` (`"isolated"`, the default, or `"user"`):

- `isolated` runs Claude Code with `--setting-sources ""` (no user, project or local settings, no `CLAUDE.md` from
  the owner's home). It adds `--settings <file>`, a 0600 temp file the runner writes per run. The file keeps only what
  is needed to sign in and pick a model from the owner's settings (`apiKeyHelper`, cloud auth, `forceLogin*`,
  `model`, `otelHeadersHelper`, and `ANTHROPIC_*` / `CLAUDE_*` env keys, but not `CLAUDE_CONFIG_DIR`). It sets
  `disableAllHooks: true` and `includeCoAuthoredBy: false` (`src/agent-settings.ts`).
- `user` is the old behaviour, for an owner who wants their own setup on purpose.

Belt and braces: the supervisor (below) unwraps `rtk`, `rtk proxy` and `command` before it judges a call, and it
refuses `git` by absolute path with a hint to call plain `git` (the git guard is the `git` first on the agent's
PATH; an absolute path would get around it). The prompt asks the agent to run commands by plain name (rule C6).

## B. Git and reading in the worktree need no approval

The runner's own supervisor (`src/supervisor.ts`, `judgeLocally`) allows these at once. Each argument must stay
inside the run's folders: no `~`, no absolute path outside them, no `..` that climbs out. Redirections must target
those folders too.

- Reading: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `find`, `tree`, `file`, `stat`, `diff`, `sort`,
  `uniq`, `cut`, `tr`, `jq`, `sed -n Np`, and similar commands. Risky options of these (`find -exec/-delete`,
  `rg --pre`, `sort -o`, …) go to the supervisor in core.
- Git: `status`, `log`, `diff`, `show`, `blame`, `grep`, `rev-parse`, `ls-files`, `branch` (listing only), `add`,
  `commit`, `restore`, `rm` and `mv`.
- Git that is never allowed: `push`, `remote`, `config`, `credential`, `submodule`, `worktree`, `gc`, `reflog`
  expiry, any `--force`, and `branch` delete, move, copy, force or upstream changes. The git guard refuses the same
  `branch` options (`src/git-guard.ts`). The runner still pushes the run's branch itself, and only that branch.
  `commit --amend` goes to core's supervisor.
- `yoda-check` (the repository's own checks, in the sandbox).

File tools (`Read`, `Edit`, `Write`, …) are allowed inside the run's folders and refused outside them. Anything else
goes to core's supervisor.

## C. Supervised approvals (borrowed from Orca)

Claude Code's `--permission-prompt-tool` names one MCP tool that answers every permission prompt of a headless run.
The runner registers a tiny stdio MCP server (`yoda_supervisor`, tool `approve`; the agent itself may not call it).
The server forwards each request over a 0700 unix socket to the runner process, which answers in this order:

1. **The runner's policy** (part B): allow or refuse at once, counted per distinct call.
2. **Core** (`request_tool_approval`, runner only), for the rest. Core decides:
   1. **A standing approval of the project** (`rule`): the same command, with wrappers removed, in the same
      repository. A person gives one with **Always for this project**.
   2. **Hard risks go to a person, never to the AI**: the network (`curl`, `ssh`, `git push/fetch`, …), the machine
      (`sudo`, `kill`, `launchctl`, …), containers, secrets (`env`, `.env`, `~/.ssh`, `gh`, cloud CLIs), installs,
      publishing, shells and interpreter one-liners (`bash -c`, `python -c`), and anything the shell reader cannot
      follow (`$()`, backticks, `$VAR`).
   3. **Yoda's AI** (`fast` job, 30 s cap) reads the call against a written policy (`SUPERVISOR_POLICY` in
      `apps/core/src/runners/tool-approvals.ts`). It may approve **low** risk only. It may refuse a call the policy
      rules out, with a note for the agent ("use yoda-check"). Otherwise it leaves the call to a person. If the AI
      is down or not configured, a person decides.
   4. **A person on the task page**: the PMs and the item's lead, and the run's owner, get an **action**
      notification. The panel **คำสั่งที่ AI ขอรัน** (*Commands the AI asked to run*) offers **อนุมัติครั้งนี้**
      (*Approve once*), **อนุมัติถาวรในโครงการนี้** (*Always for this project*, not for hard risks) and
      **ไม่อนุมัติ** (*Refuse*), with an optional note. A PM or admin can take a standing approval back there.
   5. **Nobody in time** (`timeout`): the runner polls every 5 s. It stops at `approvalWaitMinutes` (default 30),
      or a minute before the agent's own time runs out, whichever comes first. It then marks the request expired;
      a later answer is refused. The agent is told it was not run, carries on without it, and says so in its
      summary.

**Bound to the exact call.** Each request carries the run, the tool, where it runs and the exact command. Core stores
`binding = sha256(run, tool, cwd, command)`. The runner checks that the answer's binding matches the call it asked
about before letting it through. An answer for another call, run or folder is a refusal. A standing approval matches
on the normalised command (wrappers removed) and the repository. Secrets in a command (tokens, `Authorization:`
headers, `user:password@` in URLs, `*_TOKEN=`) are cut out before the command is stored or shown.

**Recorded.** The timeline has `code.tool_approval_requested` and `code.tool_approval_decided` for each request
(who decided: rule, AI, person or timeout; the scope and the note). It has one `code.tool_decisions` per run: the
runner's own allow and refuse counts, sent once before the run's result (or on a failure or a park). It also has
`project.command_allowed` and `project.command_allowance_revoked`.

**What does not change.** The agent's network stays as designed. The agent gets no secrets: the supervisor's socket
and program sit in a 0700 temp folder, and the agent may not call the supervisor's tool. Approvals widen only what
the agent may *ask*. The git guard, the push guard (the run's branch only) and core's merge request checks still
apply after an approval.

Data: `tool_approvals` (one row per agent tool call, unique `(run_id, request_key)`), `project_command_allowances`
(revoked rows are kept). Migration `0094_tool_approvals`.

Runner config: `supervise` (default `true`; `false` keeps the old static lists only) and `approvalWaitMinutes`
(default 30, 0–1440). Claude Code waits for the prompt tool for up to `MCP_TOOL_TIMEOUT`, which the runner sets to
the run's time limit.

## D. Checks: an image per stack, pinned, with the real reason on failure

- The check image follows the repository's top-level files: Maven or Gradle uses `eclipse-temurin:21-jdk`, Go uses
  `golang`, Rust `rust`, Python `python`, and Node `node:22-bookworm`. Each is pinned by digest. The Maven and
  Gradle wrappers' caches stay in the run's home, filled by the network-on fetch step from the default branch's
  build files only. An owner's own `verifyImage` still wins.
- Before installing `yoda-check`, the runner makes sure the image is there (`src/sandbox-image.ts`): it inspects the
  image, then pulls it. If the pull fails on a missing credential helper, it retries once with an anonymous
  `DOCKER_CONFIG` (the same context, no `credsStore`). The images are public and need no login. If the pull still
  fails, the run says why (engine not running, image not found, helper missing) and does not offer `yoda-check`.
- When a check fails, `yoda-check` prints `FAIL (exit N): <why>` from the exit code and the end of the engine's
  stderr: a missing credential helper, the engine not running, an image that cannot be pulled, a timeout (124), out
  of memory (137), a command missing in the image (127), or a command that cannot run (126). It says whether the
  fault is the runner's setup or the code.

## E. A later round works every repository, in order

`roundRepos` (`apps/core/src/work/repo-plan.ts`) applies to a code task that started after the item's planned
repositories already had open merge requests (a send-back or a failed check). Not for phases, and not for an attempt
reopened only for repositories added to the plan later. For such a task, each repository with a merge request from
before the task, not yet worked by a run of this task, is due in this round.

- `runCode` marks them `pending` in plan order (after the repositories without a merge request), so each run works the
  next one. It pushes to the same merge request's branch, or changes nothing if the feedback does not concern it.
- `holdForRepos` keeps the task open after each run (`code.repos_pending`, with `workedRepoId`) until every
  repository of the round has been worked. The MR effect does not complete the task early.
- `upstreamWait` holds the next repository's run until the earlier ones are ready (pipeline green for the current
  head, no conflict). The task becomes claimable again by itself once the earlier merge request is green: the next
  repository's run is queued automatically.

The context pack tells the agent how a later round works.

## Test plan

Unit and integration tests: `packages/shared/test/tool-approvals.test.ts`, `apps/runner/test/supervisor.test.ts`,
`sandbox-image.test.ts`, `executors.test.ts`, `check-tool.test.ts`, `git-guard.test.ts`,
`apps/core/test/tool-approvals.test.ts`, `multi-repo-work.test.ts` (the round tests),
`apps/portal/test/toolApprovals.test.ts`. The live check is a T-HIS round on the macOS runner (see the pull request).
