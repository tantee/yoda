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
  `model`, `otelHeadersHelper`). Of its `env` it keeps an explicit list of sign-in, model and proxy variables
  (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, the AWS and Vertex region, `HTTPS_PROXY`,
  …), never `BASH_ENV` or `CLAUDE_CODE_SHELL_PREFIX`. It sets `disableAllHooks: true` and
  `includeCoAuthoredBy: false` (`src/agent-settings.ts`).
- The agent's environment drops `BASH_ENV`, `ENV`, `CLAUDE_CODE_SHELL_PREFIX` and exported bash functions. Its
  commands run in bash (`SHELL` and `CLAUDE_CODE_SHELL` are `/bin/bash`), which is the shell the supervisor's reader
  models; zsh would also expand glob qualifiers and `=cmd`. `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1` brings the
  shell back to the worktree after each command.
- Checked by hand with Claude Code 2.1.337, and by an opt-in e2e test (`test/agent-isolation.e2e.test.ts`,
  `YODA_E2E_CLAUDE=1`): with these flags and `--strict-mcp-config`, the agent loads no `CLAUDE.md`, agents, skills,
  commands or MCP servers, neither the repository's nor the machine's. Only Claude Code's built-in agents and skills
  remain.
- `user` is the old behaviour, for an owner who wants their own setup on purpose.

Belt and braces: the supervisor (below) unwraps `rtk`, `rtk proxy` and `command` before it judges a call, and it
refuses `git` by absolute path with a hint to call plain `git` (the git guard is the `git` first on the agent's
PATH; an absolute path would get around it). The prompt asks the agent to run commands by plain name (rule C6).

## B. Git and reading in the worktree need no approval

The runner's own supervisor (`src/supervisor.ts`, `judgeLocally`) allows these at once. Since the security review
of this release it works as an allowlist of exact command shapes: anything it does not fully read goes to
supervision.

- **The command line must be fully readable.** The shared reader (`readCommand` in `packages/shared`) refuses
  `$`-expansions (`$'…'`, `$"…"` and `$VAR` included), command and process substitution, brace expansion, unquoted
  globs, `(`/`)` (subshells, zsh glob qualifiers), `=cmd`, `~` expansion, `!` and control characters. Each refusal
  goes to supervision.
- **Each command must have a known shape** (`SPECS`): known options only, clustered or long, with values of the right
  kind (a number, text that is matched or printed, a path), attached short values included (`-f/etc/x` is a path),
  and a bounded number of operands (`uniq` takes one, `diff`, `cmp` and `comm` two). The commands are `ls`, `cat`,
  `head`, `tail`, `wc`, `grep`, `rg`, `find` (tests only), `diff`, `cmp`, `comm`, `sort`, `uniq`, `cut`, `column`,
  `paste`, `nl`, `du`, `strings`, `od`, `hexdump`, the checksums, `file`, `stat`, `realpath`, `readlink`,
  `basename`, `dirname`, `which`, `tr`, `echo`, `printf`, `pwd`, `true`, `false`, `sed -n '<lines>p' <file>` and
  `yoda-check <name>`. Some options are refused outright because they run a program, write a file or follow links
  out: `rg --pre`, `--hostname-bin`, `-z` and `-L`, `grep -f` and `-R`, `sort -o`, `find -exec`, `-delete`, `-L`
  and `-follow`, `diff -r`. `jq`, `xxd`, `tree`, `awk` and `test` are not on the list.
- **Every path is pinned inside the run's folders.** Paths are resolved from the worktree as the kernel does: each
  link replaced by its target, `..` taken after the link. A path that does not exist yet is judged the same way, so
  a new file outside is outside. Outside the run's folders is refused.
- **Not decided here, so supervision decides:** `cd`, `pushd` and `popd`; redirects to or from a file (only
  `/dev/null` and stream redirects such as `2>&1` pass); a program named by a path (`./mvnw`, `bin/x`); leading
  variable assignments; `&`.
- **Git**, each subcommand in its own shape (`GIT_SPECS`): `status`, `log`, `diff`, `show`, `blame`, `grep`,
  `ls-files`, `ls-tree`, `rev-parse`, `describe`, `merge-base`, `show-ref`, `branch` (listing only), `add`,
  `commit`, `restore`, `rm` and `mv`. The global options `-C`, `-c`, `--git-dir`, `--work-tree` and `--exec-path`
  are refused. On every subcommand, options that write a file, run a program or read outside are refused, written
  in full or abbreviated: `--output`, `--ext-diff`, `--textconv`, `--open-files-in-pager`, `--no-index`,
  `--contents`, `--file`, `--template` and others.
- Git that is never allowed: `push`, `remote`, `config`, `credential`, `submodule`, `worktree`, `gc`, `reflog`
  expiry, any `--force`, and `branch` delete, move, copy, force or upstream changes. The git guard refuses the same
  `branch` options (`src/git-guard.ts`). The runner still pushes the run's branch itself, and only that branch.
  `commit --amend` goes to core's supervisor.

File tools (`Read`, `Edit`, `Write`, …) are allowed inside the run's folders and refused outside them, with the same
path resolution. The write tools never write under a `.git`. The `Glob` tool's pattern and `Grep`'s glob are
checked as well (`/etc/*`, `~/…` and `../…` are refused). Anything else goes to core's supervisor.

**Links out of the worktree.** When the run starts, the supervisor looks for links in the worktree that point
out of the run's folders (`findLinksOut`). It checks each path when the call is made, so a parallel call could
change the path afterwards and race the check. If any such links exist, the git commands that move or restore files
(`mv`, `restore`, `checkout`, `reset`, `stash`, …) are refused. `git restore --source` always goes to supervision,
since another commit's tree can hold such a link. What remains: a call a person approves can still create such a
link, and a read can still race that call. The walk is capped; a walk cut off before its end counts as if such a
link were there.

**The agent's PATH** keeps only absolute folders outside the run's folders (`agentPath`). Relative and empty
entries are dropped, so a bare name never finds a program in the worktree. Both sides are compared by their real
paths (the supervisor's `canon`), links followed even through a folder that does not exist yet.

**No heredoc.** The reader reads no heredoc, the commit one included: each goes to supervision, and the agent
commits with `git commit -m … -m …` (prompt rule C4). Bash versions do not agree on where a heredoc inside `$( )`
ends. bash 4 and 5 end it only on an exact delimiter line. macOS's `/bin/bash` 3.2 ends the substitution at the
first `)` in the body, so text after it runs as shell code. `.github/scripts/heredoc-bash32.sh` shows this in CI,
in a pinned `bash:3.2` image.

**The git guard pins the repository.** A code run's guard (`installGitGuard(…, { repo })`) reads the worktree's
git dir before the agent starts. It runs every git with `GIT_DIR`, `GIT_WORK_TREE` and `GIT_CEILING_DIRECTORIES`
set, and refuses `-C`, `--git-dir`, `--work-tree` and `--bare`. Every git also gets hardened `-c` settings: no
hooks, fsmonitor, pager, editor, credential helper, ssh, askpass or gpg program, `safe.bareRepository=explicit`,
and `protocol.ext.allow=never`. `diff`, `log` and `show` get `--no-ext-diff --no-textconv`; `blame` and `grep` get
`--no-textconv`. git runs with `GIT_CONFIG_NOSYSTEM=1` and, as its global config, a file holding only the owner's
name and e-mail. A repository the agent writes into its worktree (a bare one with a textconv driver) is never the
one git reads. `AGENT_GIT_CONFIG` adds `safe.bareRepository=explicit`, `core.pager=cat` and `core.editor=false`
for every process of the agent.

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
      follow (`$()`, backticks, `$VAR`). The same goes for anything that runs the worktree's code, which the agent
      wrote: a program by its path, an interpreter with a file, build tools, test runners, compilers, linters,
      formatters, `make`, npm scripts, `chmod`, `sed`, `awk`, `xargs`, `ln`, `cd` (an `rtk` named by a path
      included: only the bare `rtk` is a wrapper). It also covers any operand, option value (`--opt=`, `key=` or
      attached, as in `cp -t/abs`) or redirect that names a place by an absolute path, `~` or `..`, or inside `.git`
      (any case), because core does not know where the worktree is. Core cannot see links either, so the runner
      sends the words of the call that, links followed, name a place outside the run's folders (`mv x out/evil`
      with `out` a link out): any such word makes it a hard risk, never a standing approval. It covers archive tools
      too (`tar`, `unzip`, `cpio`, `7z`, `unar`, `dpkg-deb`, `rsync`, `hdiutil`, …, and any name that looks like an
      archiver or extractor, so the list fails closed) and a compressor that decompresses, since an archive's
      entries can point anywhere.
   3. **Yoda's AI** (`fast` job, 30 s cap) reads the call against a written policy (`SUPERVISOR_POLICY` in
      `apps/core/src/runners/tool-approvals.ts`). It sees the command and the runner's reason, never the agent's own
      description of the call. It may approve **low** risk only: plain file work inside the worktree. It may refuse a call the policy
      rules out, with a note for the agent ("use yoda-check"). Otherwise it leaves the call to a person. If the AI
      is down or not configured, a person decides.
   4. **A person on the task page**: the PMs and the item's lead, and the run's owner, get an **action**
      notification. The panel **คำสั่งที่ AI ขอรัน** (*Commands the AI asked to run*) offers **อนุมัติครั้งนี้**
      (*Approve once*), **อนุมัติถาวรในโครงการนี้** (*Always for this project*: a PM or an admin only, the same
      people who can revoke it, for the request's repository, not for hard risks; a runner's owner or the item's
      lead approves once) and
      **ไม่อนุมัติ** (*Refuse*), with an optional note. A PM or admin can take a standing approval back there.
   5. **Nobody in time** (`timeout`): the runner polls every 5 s. It stops at `approvalWaitMinutes` (default 30),
      or a minute before the agent's own time runs out, whichever comes first. It then marks the request expired;
      a later answer is refused. The agent is told it was not run, carries on without it, and says so in its
      summary.

**Bound to the exact call.** Each request carries the run, the tool, where it runs and the exact command. Core stores
`binding = sha256(run, tool, cwd, command)`. The runner checks that the answer's binding matches the call it asked
about before letting it through. An answer for another call, run or folder is a refusal. The folder is always the
worktree: `cd` is never allowed by the policy, and Claude Code returns to the worktree after each command. A call
without Claude Code's `tool_use_id` gets a fresh request key, so one answer never covers a later call. Core
recomputes the normalised command itself (wrappers removed) and ignores the runner's. A standing approval matches it
and the request's repository; a request without a repository never matches one. Secrets in a command (tokens, `Authorization:`
headers and other credential headers such as `X-Api-Key` and `Private-Token`, `user:password@` in URLs, `*_TOKEN=`)
are cut out before the command is stored or shown. The same is done for the agent's purpose, the runner's reason,
the AI's reason and the notification.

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

The security review of this release (before merge) has one regression test per bypass. These cover every line of
its policy table (`supervisor.test.ts`), the reader's refusals (`packages/shared`), and the planted bare repository
with a control that shows plain git running its textconv (`git-guard.test.ts`). They also cover the environment and
settings drops (`executors.test.ts`), the AI's narrower brief, `always` and the redaction (`apps/core`), and the
pinned default image and the error masking. `agent-isolation.e2e.test.ts` runs the real Claude Code when
`YODA_E2E_CLAUDE=1`.
