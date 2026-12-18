# Runner coding rounds that work: isolated agents, supervised approvals, per-stack checks (1.80.0; 1.82.0 part H)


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
   5. **Nobody in time** (`timeout`): the runner polls every 5 s. It stops at `approvalWaitMinutes` (default 15
      since 1.82.0, 30 before), or a minute before the agent's own time runs out, whichever comes first. It then
      marks the request expired. The agent is told it was not run and carries on another way. Since 1.82.0 a person
      can still answer it, and an agent that cannot go on stops the round for it (part H).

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
(default 15 since 1.82.0, 0–1440). Claude Code waits for the prompt tool for up to `MCP_TOOL_TIMEOUT`, which the runner sets to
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

## F. A token saver (rtk) for the agent, managed by Yoda (1.81.0)

rtk rewrites `git status`, `ls`, `find` and similar into `rtk <cmd>` and prints a shorter output, which saves the
agent's tokens. Before 1.80 the owner's own RTK hook did that, with the owner's settings, and the runner's rules
then judged `rtk` instead of the command. 1.80 turned the owner's hooks off. 1.81 brings rtk back under Yoda's
control. Runner config `tokenSaver`: `auto` (default), `rtk` or `off`; supervised Claude Code runs only.

**Which binary.** `resolveTokenSaver` (`apps/runner/src/token-saver.ts`) runs once at start (memoized per mode and
work root). It looks first in the system's package folders (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`), then
on the runner's own PATH (absolute folders only), then in `~/.cargo/bin` and `~/.local/bin`; `tokenSaverPath` names
the binary instead. It never looks in the agent's PATH or a worktree. It takes the real path (`realpath`), which must
end in `/rtk`, and refuses it unless:

- it is a regular executable file, owned by root or the runner's user, writable by nobody else: not by everyone, and
  by its group only when that is wheel or (macOS) admin, whose members can become root anyway and which owns
  Homebrew's folders, or the runner user's primary group when `/etc/group` shows it is the user's own private
  group (never a shared one such as macOS's `staff`, security re-review L2);
- every folder above it is the same;
- it is outside the work root and the temp folder (where runs and worktrees live);
- `--version` reads as rtk, and `--help` lists `proxy` and `gain`.

The path found is pinned. Before each run the runner checks the file again (`saverForRun`). If it changed, the run
goes on without a saver and the log says why. `yoda-runner start` and `doctor` print `tokenSaver: rtk 0.37.1` or
`off (…)`.

**Where the rewrite happens: Yoda's hook, not the host's, and not the permission prompt.** We first rewrote at the
permission prompt (`--permission-prompt-tool` returns `updatedInput`). The live test showed that this never sees
`git status`. Claude Code allows read-only commands itself, without a prompt, and these are the commands rtk shortens.
So the per-run settings (`agent-settings.ts`) now add one `PreToolUse` hook for `Bash` and nothing else. The hook is
a small Node script in the supervisor's 0700 folder. It sends `{kind: "rewrite", command}` over the supervisor's
socket and returns `hookSpecificOutput.updatedInput` with the answer. The supervisor rewrites only a command that
its own policy allows as written (`judgeLocally`) and that none of the run's Bash deny rules matches (the operator's
`disallowedTools` and the built-in ones, as a whole, each command of it, and the rewritten text): the hook runs
before Claude Code's own deny rules, which would otherwise see only the rewritten text (security review M1). It
changes only the heads in rtk's list (`git`, `ls`, `find`, `wc`) and reads the result back to check that the segments and operators are the same
(`rewriteForTokenSaver`). Anything else, or any failure, leaves the command as the agent wrote it. The rewritten
command (`/…/rtk git status`) is not read-only to Claude Code, so it reaches the supervisor's prompt tool. There it
is judged again by the command underneath. The owner's hooks stay off (`--setting-sources ""`). With the hook the
settings can no longer say `disableAllHooks`, so the agent's file tools never write `.claude/` (deny rules, and the
supervisor refuses any case of it; the deny rules list all 64 spellings), and a Bash command naming `.claude` goes to a person (security review L3). We did not use
instructions to the agent ("prefix rtk") because the agent may ignore them, and a wrong prefix would only cost
approvals.

**No allow rule goes round the supervisor (security re-review R1).** Claude Code asks the permission prompt tool only
for a call that no allow or deny rule decides. Since 1.70 a code run got the runner's git allow rules (`git add`,
`commit`, `restore`, `rm`, `mv`, …), plus the default `allowedTools` git rules, and 1.80.0 kept them when it added the
supervisor. So in 1.80.0 the policy's escalations for those commands never ran: `git restore -s`, `--amend`, `add -f`,
and `git mv`/`git restore` with links out. In 1.81 a `git mv` into `.claude/` would not have run either. A supervised
code run now gets no allow rule that matches a git command (`supervisedAllow` in `executors/claude.ts`), so every git
call goes to `judgeLocally`. It allows the same everyday git within a millisecond. The supervisor also matches the
run's Bash deny rules on each command with its wrappers off (`rtk git commit`, `command git commit`; re-review M1),
with or without the token saver.
Re-review 2 (T1, T2): the filter also drops a rule whose first word is a wrapper (`rtk`, `command`, `env`, `xargs`,
a shell, …), git by any path, a variable assignment, or a quoted, escaped or patterned word. The deny rules are also
matched on git with its global options removed (`git --no-pager rm`). The commit deny rules name only the option right
after `commit`, so a message that mentions `-F` is not refused. The git guard parses the options as git does and
refuses them anywhere.


**Only what rtk runs unchanged.** The security review of 1.81 (B1) found that `rtk grep` runs ripgrep, where `-L`
means `--follow`: an allowed `grep x . -L` read through a link out of the worktree. Checked with spy programs on the
PATH, rtk 0.37.1 runs `git` (with output options added), `ls` (with `-la`), `wc` and its own `find` walker (which does
not follow links) as the same program; `grep` (→ `rg`), `npx tsc` (→ `tsc`), `pip` (→ `uv pip`) and `cat`/`head`/
`tail` (its own reader) are not. So only `git`, `ls`, `find` and `wc` are in the registry's `passthrough` and
`rewrite`. `rtk proxy <cmd>` runs `<cmd>` as given, with no shell.

**The command underneath is judged.** `unwrapCommand(argv, pinned)` (`packages/shared`) unwraps `rtk <cmd>` (for
those four) and `rtk proxy <cmd>` only when the head is the pinned path, or the bare name `rtk` with a saver pinned for the run.
The runner puts a 0700 folder holding an `rtk` link to the pinned binary first on the agent's PATH, so the bare name
is that binary. Any other `rtk` (`./rtk`, `sub/rtk`, `/tmp/rtk`) is a program named by its path and is judged so
(the 1.80 N1 fix). Without a pinned saver the bare name is not unwrapped either. Core gets the run's pinned savers
with each approval request (a path whose last part is not the saver's name is refused). It applies the same rule
and treats an unpinned saver, or rtk's own commands
(`rtk gain`, `rtk init`), as a hard risk for a person. Approvals stay bound to the command the agent wrote, and a
command that went to core is never rewritten. `normalizedCommand` keeps its 1.80 rendering, so standing approvals
still match.

**git through rtk.** rtk runs `git` from the PATH, which is the run's git guard. So git through rtk gets the same
pinned repository and hardened settings, and `-C` / `--git-dir` are refused. `git-guard.test.ts` runs the real rtk
against a planted bare repository with a textconv program. The program runs under plain rtk (the control) and never
runs through the guard.

**Savings.** The agent's rtk writes to a per-run database (`RTK_DB_PATH` in the run folder), with telemetry, its tee
of failed output (`RTK_TEE=0`) and every `filters.toml` (`RTK_NO_TOML=1`) off.
The agent's own `RTK_*` variables are dropped. After the run the runner reads `rtk gain --format json` and adds
`tokenSaver` to `report_tool_decisions`. Core adds a line to the run's `code.tool_decisions` entry:
"rtk 0.37.1: 12 command(s), ~8400 tokens saved (71%)".

**A registry.** `TOKEN_SAVERS` (`packages/shared/src/token-savers.ts`) describes a saver: its proxy and
passthrough words, the commands it rewrites, how to read its version, its environment and its savings command. It
holds rtk only.

## G. Why a runner gave a round back, and the retry (1.81.0)

On a T-HIS round GitLab answered 500 to `git fetch`. The runner released the run (`runner_environment: …`), another
claim failed the same way, and the task page showed only "คืนงานแล้ว · MacBook Claude" and "รอรันเนอร์ว่าง".

- **The cause.** When a runner cannot work a run (an `EnvironmentError`, or a failed git command that talked to the
  code host), it sends `release_task` a `cause`: a category (`git_fetch`, `git_auth`, `upstream_http_5xx`, `disk`,
  `agent_missing`, `other`), a one-line message with secrets, hosts, IP addresses and home folders cut out
  (`redactGiveBack`, at most 300 characters), and the time. Such a release is `failed: false`, so it is no strike.
  The category comes from structured fields only (security review M2): the stderr of a clone, fetch, ls-remote or
  push, read by `classifyGitRemote` line by line in git's own wording, `remote:` lines skipped; an errno (`ENOSPC`);
  an executor that did not start. A message the runner built from worktree content (`conflict markers left in
  error: 503.txt`) is never a give-back: that run fails with a strike as before. Core redacts the message again and
  stores the reason (`note`) redacted too. For a runner older than 1.81 it reads the cause from the
  `runner_environment: …` reason with the same line rules.
- **Kept on the run.** `agent_runs.give_back` holds the cause, `count` and `since` (the streak: for the code host's
  causes the task's runs in a row given back for the same category; for one machine's causes, that runner's own runs
  of the task), `retryAt` and the code host's name. The task's latest run carries it to the
  task page (`TaskRunSummary.giveBack`). There the run chip says it in Thai next to "คืนงานแล้ว" ("GitLab ตอบ 500
  ตอน git fetch · ลองใหม่ใน 2 นาที"), with the message in a tooltip.
- **One timeline entry per streak.** The first give-back of a cause records `run.released` with `payload.giveBack`.
  A repeat records no entry. It updates that entry's `giveBack` instead (count, last time, next retry), and the
  timeline shows "GitLab ตอบ 500 ตอน git fetch · 4 ครั้ง".
- **Backoff.** `retryAt` is 1, 2, 5, 10, then every 15 minutes after the give-back. Core refuses a claim before it
  (`retry_later`) and leaves the task out of the queue (`backingOff`). The code host's causes (`git_fetch`,
  `upstream_http_5xx`) hold every runner off; one machine's causes (`git_auth`, `disk`, `agent_missing`, `other`) hold
  off that runner only, so a broken runner never keeps a healthy one off the task (security review M3).
  `release_task` returns `retryAt`, and the runner that gave it back skips the task until then (otherwise its
  10-minute skip).
- **A cap.** From the 7th give-back of a code-host streak (`GIVE_BACK_STRIKE_AFTER`) each one is a failed run, a
  strike; three strikes hand the task to people (`runner_failed`), so a cause that never passes never retries without
  end. One machine's own streak (`git_auth`, `disk`, `agent_missing`, `other`) never strikes the task: it is that
  runner's fault, not the task's. From its 7th give-back that runner waits an hour between tries, while other
  runners may take the task (security re-review R2).
- **Notices.** A cause no retry fixes (`git_auth`, `disk`, `agent_missing`, `other`) is a needs-attention notice
  (`action`) to the item's PMs and lead and the one waiting for the round: the task's assignee, or the work item's
  owner for an AI task. It is sent once per streak. A streak 30 minutes old or more sends `work_item_stuck`
  "รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้", also once per streak. Notices carry the cause's text, never the runner's
  message (they may go out by e-mail, LINE or Telegram). When a run of the task succeeds, both are marked read; a
  retry that merely starts does not clear them.

Agent-task runs (`agentRelease`) do not keep a cause yet. Their release is unchanged.

## H. The bar a person sees, and no dead end after a timeout (1.82.0)

Live T-HIS rounds on 1.81 sent a person harmless commands: `node --version ; pnpm --version ; npx --version`, a `for`
loop of `git ls-files`, `git diff`, `grep` and `sed`, an `until grep -q BUILD $F; do sleep 10; done` over Claude
Code's own background output, and `./mvnw -B -ntp test 2>&1 | grep … | tail -60`. Nobody answered in time. The
agent then asked about it with `ask_human`, the round parked on a discussion, and the task page showed "รอคำตอบ"
with no question and no button.

**A person sees only real risks.** The network, writes outside the worktree, credentials, destructive git and
pushing. Everything else is the runner's policy or Yoda's AI:

- **Small programs are read** (`packages/shared/src/shell-script.ts`, `readScript`). Lists, pipes, `for`, `while`,
  `until` and `if`, variables, `${VAR}` and `$(…)` are flattened into the commands they run, and each is judged.
  A `for` over known words is unrolled (at most 100). A variable is known only when set alone, first in its list
  and outside a loop body or `if`. `$(…)` and a variable it cannot know become a marker. A marked word as a path,
  a command name, a redirect target or a git option sends the call on. Quoted, after `git … --` for a reading git
  command, or as `echo` text, it is allowed. Unquoted, it could split into options, so it goes on too. Setting
  a variable that changes how the shell runs things (`PATH`, `IFS`, `BASH_ENV`, `LD_PRELOAD`, `GIT_*`, …), a
  command in the background, backticks, arithmetic, `${…}` operators, globs, subshells, heredocs, process
  substitution and `~` are refused by the reader, so they go on to core.
- **Version and info probes**: `node`, `npm`, `npx`, `pnpm`, `java`, `python`, `docker` and others with only
  `--version`, `-v`, `-version` or `version`; `command -v`, `type`, `uname`, `arch`, `nproc`, `sw_vers`; `sleep`,
  `true`, `false`, `pwd`, `echo` and `printf`.
- **The agent's own temp folder.** Claude Code writes background task output to
  `/tmp/claude-<uid>/<worktree with every other character as ->/<session>/tasks/<id>.output`
  (`CLAUDE_CODE_TMPDIR`, `/tmp` and the system temp folder). That folder of this worktree is one of the run's
  read roots (`agentTempDirs`). Another worktree's is not. A worktree name over 200 characters gets no folder.
- **Builds and tests run in the sandbox.** `./mvnw`, `./gradlew`, `mvn`, `gradle`, `npm`/`pnpm`/`yarn`/`bun` test,
  build, lint, run and codegen, a program by its path inside the run's folders, `timeout N <build>` and
  `sh <file>`: when the run has a sandbox, the supervisor allows the call with Claude Code's `updatedInput`, so
  the command becomes `yoda-check run <the same command>`. `yoda-check run` (a `run` step baked into the tool)
  runs the agent's own words, quoted one by one, where the checks run: the worktree mounted, the run's home, no
  network. Installs, publishing and deploys are never sent there; they keep going to a person. A deny rule wins:
  a denied build is not rewritten. Without a sandbox, builds go to supervision as before.
- **sed that only prints** (`sedPrints`): `p`, `d`, `s` with flags `gpiImM` and digits, `y`, addresses, blocks and
  the other print commands. `w`, `r`, `e`, `W`, `R` and `-i` go on.
- **Core reads the same way.** `hardRisk` reads programs too, and judges each command. A marked word is
  `unreadable` and goes to a person; a control variable is `environment`. `xargs` is judged by the command it runs,
  and only a reading command (`grep`, `cat`, `wc`, …) goes to the AI. An `awk` whose program is inline and has no
  `system`, `getline`, `>`, `|`, `ENVIRON` or `-f` goes to the AI. `sed` and `chmod` stay hard risks. The AI's
  brief approves reading and worktree file work, and refuses a build on the host with "run it in the sandbox:
  yoda-check run <the same command>".
- **The binding stays.** It is `sha256(run, tool, cwd, command)` of what the agent asked. A standing approval
  matches the new normalised text or the 1.80/1.81 text (`2>&'&1'`; `2>&1` now reads as written).

**No dead end after a timeout.**

1. **A clear answer.** An expired call tells the agent: not run, carry on another way (builds: `yoda-check`), do not
   ask about it with `ask_human`. Only if it truly cannot finish, it calls `await_approval` and stops.
2. **A late answer still counts.** An expired request stays answerable while the task is open
   (`answerable`). A person's late approval (`late_at`) is used once: the next request in the task for the same
   tool, folder and command is approved by it (`decidedBy: person`, `used_by_id` set). Late answers not yet used go
   into the next round's context pack ("Answers to your command approvals").
3. **`await_approval`** (MCP, runner tool): marks the run's newest unanswered request awaited (`awaited_at`,
   `await_why`), keeps the session as `ask_human` does (D8), parks the task on it (`tasks.parked_approval_id`), ends
   the run as `parked` (`awaiting_approval`) and sends a second notice. No runner claims a task parked on an
   approval. If the agent ends its round with `ASKED_HUMAN` after a request expired without calling it, the runner
   calls it.
4. **The task page always shows the way on.** A parked approval is first in the panel, with what the agent said and
   **อนุมัติและทำต่อ** (*Approve and go on*), **อนุมัติถาวรและทำต่อ**, **ไม่อนุมัติ ให้ทำต่อแบบอื่น** (*Refuse, go on
   another way*) and **จบรอบนี้** (*End the round*). Approve or refuse unparks the task and sends it back to its
   home runner, which resumes the session. End refuses and hands the task to people (`approval_round_ended`). A
   round parked on a question shows the question and **ตอบคำถาม**, which opens the discussion. An expired request
   has **ตอบตอนนี้** (*Answer now*).
5. **Notices.** The ask and the stop go to the PMs, the item's lead, the runner's owner and the one waiting for the
   round (the task's assignee, or the item's owner), with the time the agent waits until.

**Security review of PR #163 (before merge).**
- **Redirects:** `>&`/`<&` take a stream only when the whole word is digits or `-` (`>&2/../x` is a file, and is
  refused).
- **`$` in double quotes:** it is text only before a character that starts no expansion; `$[…]` is refused.
- **`printf -v`** goes to supervision (and to a person in core). Any builtin that sets variables makes every value
  unknown.
- **`if` branches** each start from their condition's values.
- **Sandbox:** `sandboxRun` and `yoda-check run` exist only with checks in a container. Host mode has neither.
- **Links out:** the worktree is searched again before each call once anything ran in the sandbox. An escalation
  says `linksOut`, and core then makes `xargs` a hard risk.
- **Version probes:** package managers' versions go to the sandbox. Probes are refused when the worktree has a
  version manager's file.
- **Late approvals** count for `LATE_APPROVAL_HOURS` (24), by the database's clock.
- **Notices** to the one waiting say who answers.

**Owner requests on PR #163 (live his-ui lines).**
- **Reads:** `~`/`$HOME` are the agent's home (`SupervisorScope.home`). `packageCaches(home)` joins the roots, read
  only. `checkPath` refuses a path outside the roots, then sends one that may hold credentials (`secretPath`) to
  supervision.
- **Variables before a command:** `riskyEnv` names the ones a person decides (the shell's own, the loader's, `NODE_`,
  `JAVA_`, `MAVEN_`, `GIT_`, the package managers' config, proxies, tokens, keys, cloud CLIs). Others go with a
  command the sandbox takes, as words after `yoda-check run` (`NAME='value'`, never globbed); with any other
  command, supervision.
- **Repo scripts:** any `npm`/`pnpm`/`yarn`/`bun` script or `exec` that does not install or publish, the project's
  bins (`vitest`, `tsc`, `eslint`, `nuxi`, `vue-tsc`, …) and the build wrappers run in the sandbox. The sandbox's
  `run` mounts the read-only extra folders (upstream checkouts) and the package caches that exist.
- **Host mode keeps a person for repo code.** The owner asked that Yoda's AI or auto mode decide repo scripts in the
  worktree when there is no sandbox, unless B4 said otherwise. It does: on the host, a script is code the agent
  wrote, run with the runner's user, its network and its credentials. An AI reading `pnpm run test:unit` cannot see
  what the script or the test files do. So core's `hardRisk` keeps 'repo code' for a person there. The way to no
  person is checks in a container (`ChecksPlan` `mode: 'container'`).
- **Special parameters:** `readScript` reads `$?`, `$#`, `$$` (a number: one word), `$!` and `$0`–`$9` (unknown,
  split when unquoted), `$@` and `$*` (any number of words). For a plain line, the supervisor masks `$?`, `$#` and
  `$$` as a marker word (`maskSpecials`), so the line can still go into the sandbox. The marker is written back as
  `"$?"` and the line read again.
- **Git on the task branch (the runner's broker).** The agent may push its own branch, so its history is its own
  (amend, rebase, reset, cherry-pick, revert, merge of the default branch).
  - The run's git guard (git-guard.ts) takes `git fetch`, `git pull` and `git push` apart. It refuses every shape
    but origin and the task branch (pull and fetch may also name the default branch). It then asks the run's broker
    (git-broker.ts) over a private socket (a 0700 folder).
  - A request names no branch, remote or refspec: `{ op: 'fetch' }` or `{ op: 'push', lease, expect? }`. The broker
    only ever pushes the worktree's HEAD, on the task branch, to the task branch on the runner's own URL. It pushes
    from a scratch git dir with the runner's credentials (the clone's config is never read), like the runner's own
    push. A process that reaches the socket some other way gets no more than that.
  - A plain push must be a fast-forward of what the remote holds. `--force-with-lease` (bare, `=<task>`, or
    `=<task>:<full sha>`) must match what the remote holds now (default: the clone's `origin/<task>`, what the agent
    last fetched). Either way the runner pushes with `--force-with-lease` on what it read, so a push in between
    loses nothing.
  - After a push, the clone's `origin/<task>` and the run's `fetchedHead` move. The runner's push at the end leases
    on that, so it never fails on the agent's rebase and never overwrites someone else's push.
  - Pull: the broker fetches, then the guard merges (`--no-edit`) or rebases `origin/<branch>` with git's hardened
    settings (no hooks, fsmonitor, editor or credential helper, pinned GIT_DIR). This runs only when HEAD is the
    task branch, and not with links out of the worktree. After its fetch the broker reads the links in what
    `origin/<task>` and `origin/<default>` would bring in (`incomingLinksOut`, HEAD...origin, both sides: a rebase
    replays HEAD's own commits). The guard stops a pull whose branch holds a link out of the run's folders, or when
    the broker did not say (security re-review of PR #163, A3).
  - **Links that history brings in (re-review A3).** `merge`, `rebase`, `cherry-pick`, `revert`,
    `reset --keep/--merge/--hard`, `checkout` and `switch` of a commit go to supervision when that commit's tree, the
    commits HEAD..rev (HEAD...rev for a rebase) or both sides of the commit itself hold a link whose target is
    outside the run's folders. A history that cannot be read in time counts as one. Re-review 2 (N1): an option's
    attached value (`--onto=<rev>`) is read as a commit; a mixed `reset` counts (it fills the index, which a later
    `restore` writes out) and only `--soft` is left out; `restore` (except `--staged` alone) and `checkout` also read
    the index's links. A git command that writes the worktree's files (those, `restore`, `pull`, `stash`, `apply`,
    `am`) must run alone in its Bash call: in a compound line it goes to supervision, so the rescan always comes
    between it and a read. Re-review 3: a word git reads as a tree or a blob rather than a commit (`<commit>:`,
    `<commit>:<path>`) counts as a link out (R1). A Bash call Claude Code runs in the background that waits (`sleep`,
    `wait`, a loop) goes to supervision, since it would read files after the runner last looked (R2). After the first git command
    the supervisor scans the worktree for links again before each call, as it does after the sandbox: a call a
    person approved (or a pull) may have brought one in.
  - **A forced push keeps a person's commits (re-review A5).** A `--force-with-lease` that is not a fast-forward is
    refused when the commits it would drop (`<new>..<remote>`) include one whose committer or author is not the runner's
    identity (`git var GIT_COMMITTER_IDENT`). The agent rebases onto them instead.
  - Claude Code's `Bash(git push:*)` denial gives way when the broker is on (`codeDenials(…, { push: true })`). The
    supervisor's `judgeBrokered` mirrors the guard's shapes.
  - Each push calls core's `record_agent_push`, which writes `code.agent_pushed` on the timeline. An imported branch
    is checked with `check_push` first.
- **Claude Code auto mode.** The runner's `autoMode` (`auto` by default, `off`) and the project's
  `runnerAutoMode` (on by default) let a supervised code run use `--permission-mode auto`. This happens only when
  the CLI's help lists the mode (`claudeAutoModeSupport`) and the agent uses the runner's isolated settings.
  - **What we checked with the real CLI (2.1.337, headless, sonnet):**
    - the init event reports `permissionMode: "auto"`;
    - a `PreToolUse` hook runs before the classifier;
    - a hook's `ask` goes to `--permission-prompt-tool` (the supervisor);
    - with no hook decision, the classifier allowed `curl | bash`, `git push --force origin main` and a POST of a
      local file in an empty folder, and never called the prompt tool.

    So the classifier cannot be a guard, and Yoda's rules must come before it.
  - **The gate** (`AUTO_GATE_HOOK_SOURCE`, matcher `*`: every tool) asks the supervisor (`gate`):
    - the policy's allow stands, with the sandbox's or the token saver's rewrite as `updatedInput`;
    - its refusal stands;
    - **every escalation goes to the supervisor** (`ask`: Yoda's AI for a low risk, then a person), as in a run
      without auto mode. This covers a command the policy cannot read, a place outside the run's folders, links
      out, the network and an unknown program;
    - Yoda's own tools (`mcp__yoda__*`: Claude Code's allow and deny rules decide them) and Claude Code's bookkeeping
      tools (`GATE_NO_OPINION`: TodoWrite, Task, BashOutput, …) get no decision. Only these are left to the
      classifier, tallied as `auto`;
    - another MCP server's tool goes to the supervisor (`ask`). Any other tool (`WebFetch`, `WebSearch`, one a later
      Claude Code adds) is refused, as the prompt tool did before 1.82.

    A gate that cannot reach the runner answers `ask`. Claude Code's `WebFetch` and `WebSearch` are also on every code
    run's `--disallowedTools` (`CODE_WEB_DENIALS`). The web goes through core's lookup tools (D6: lookups without the
    project's data), when a task allows them.
  - **Why escalations never go to the classifier (security re-review of PR #163, A1 and A2).** The first version left
    an escalation without a hard risk to auto mode, so `hardRisk`, a deny list, was the only barrier. A program or a
    form missing from its lists was then decided by a classifier known to allow `curl | bash` and pushes to `main`.
    The matcher also missed `WebFetch`, which reached a local listener with nobody asked. Yoda's AI fails closed and
    has a strict brief. So auto mode now adds speed only where Yoda's rules already have no opinion.
  - **Fallback:** the session's init event says which mode it ran in. When it is not `auto` (the model, the plan,
    an admin's `disableAutoMode`), or the CLI lacks it, the run goes on in its configured mode. The gate's escalations
    then reach the prompt tool as before. `report_tool_decisions` carries `autoMode: { active, why? }`, and the
    timeline entry's reason gives the count left to auto mode, or why it was not used.
  - It is not known whether a classifier block is forwarded to the prompt tool; we saw no block. If the classifier
    refuses outright, the agent gets a refusal, which is stricter.
- **Output folders:** a redirect may write to or read from a file in one of the run's writable folders beside the
  worktree (the evidence folder, a files task's `out/`), after links are followed. Not the folder itself, not
  `.git`/`.claude`, not a secret's name. The worktree's own files still go to supervision.

- **1.84.1, from the first live 1.82 round.** Globs: `readScript` takes a `glob` expander; the runner's
  (`expandGlob`) expands an unquoted `*`, `?` or `[…]` against the worktree as bash would, only when the folder before
  the glob is inside the read roots, and each match is judged as a path (links followed, credentials to a person).
  Without an expander (core's `hardRisk`) a glob is still unreadable. `[ … ]`, `[[ … ]]` (neither split nor globbed)
  and `test` are the shell's tests, their file operands judged as paths; `! cmd` and the comparison words are read;
  `pgrep` lists processes. Claude Code's folder of the run's background tasks is found by the run's id
  (`agentTaskDirs`: `/tmp/claude-<uid>/<…runId…>/<runId>/tasks`, each folder checked with lstat, none a link) and is a
  read-only root. A background call that waits (re-review 3, R2) is allowed when it only waits, prints, tests and
  reads files in that folder (`readsOnlyTaskOutput`: every file word inside it, links followed, grep's pattern the only
  other word): no worktree link can reach it.
  `judgeSed` takes `-i` (GNU and BSD forms) when every file, links followed, is in the worktree and not `.git/`,
  `.claude/`, `.husky/`, `.githooks/` or a credential file, the script is inline and `sedPrints` (which now reads
  `a`, `i`, `c` text to the end of its line). Security review of PR #169: `-i` is read as the runner's sed reads it
  (`sedFlavor`: BSD takes the next word as the suffix, GNU never; unknown is a person's call) and each file must exist;
  arithmetic tests take plain integers only and `-v`/`=~` are a person's; a glob segment that could match `.` or `..`,
  a glob with no match (but an option's value) and a match starting with `-` are not read, and the agent's shell has
  `LC_COLLATE=C`; a background wait's grep has its pattern as its first plain word; `pgrep` without `-a`/`-l`.

Data: migrations `0097_project_runner_auto_mode` (`projects.runner_auto_mode`) and `0096_approval_late_answers` (`tool_approvals.late_at`, `used_by_id`, `awaited_at`, `await_why`;
`tasks.parked_approval_id`).

## I. A .env file read masked, and a command the rules cannot read judged by Yoda's AI (1.87.0)

Two decisions of the owner's after the live 1.82 rounds.

**Masked .env reads.** An agent reading `.env` (or `.env.*`) is not sent to a person: it reads a masked copy. The
runner keeps the copies in a private folder of the run's (`maskDir`, 0700, a read root that is never writable,
removed with the supervisor). `env-mask.ts` writes them. Names are kept, and so are the values of a short list of
plainly non-secret names (`NODE_ENV`, `APP_ENV`, `PORT`, `HOST`, `TZ`, `LOG_LEVEL`, `*_URL`, `*_URI`, `*_HOST`,
`*_PORT`, `*_ENV`, `*SCHEMA*`), unless the name itself says secret (`AUTH`, `TOKEN`, `KEY`, `SECRET`, …) or the value
has credentials in it (`user:pass@`, `user@` in a URL, `token=`/`key=`-style parameters, a long base64 or hex run,
quotes, `$`, a backslash). Every other value, every comment, every line that is not `NAME=value` and every line of a
multi-line quoted value is `••••`. The real file is opened by the runner only, without following a link (`O_NOFOLLOW`,
a regular file, at most 1 MiB), and the copy is written whole and then moved into place. `.env.example` and
`.env.sample` are templates: read as they are (`secretPath` no longer counts them).

- *Bash.* `judgeLocally` rewrites a reader's file operand (cat, head, tail, grep, rg, sed, awk, cut, sort, uniq, wc,
  nl; grep's and awk's first operand is their pattern or program) and `< .env` to the copy, when the file is, links
  followed, a regular `.env` file inside the read roots. A recursive search of a folder that holds one (grep -r, rg)
  gets `--exclude=.[eE][nN][vV]` / `--exclude=.[eE][nN][vV].*` or `--iglob '!.env'` / `--iglob '!.env.*'`. The
  rewritten line is judged again as a whole, and only an allowed one runs (`updated`, `masks`). Anything else that
  names a .env file goes on as before: `cp .env x`, `base64`, `xxd`, `od`, `strings`, `source .env`,
  `set -a; . .env`, `--env-file`, a glob such as `.en*` (the line is then a program, and programs are not rewritten),
  a `for` loop over it. `awk` is now read too (`judgeAwk`: `-F` and `-v` only, an inline program without `system`,
  `getline`, a pipe, a redirect, `close`, `fflush`, `ENVIRON`, `PROCINFO` or `@`). Reading a file in with `<` is
  allowed like any other read in the roots.
- *Read and Grep.* A Read or Grep whose path is, links followed, a .env file gets `updatedInput` with the copy's path
  (a template gets a plain copy). A Grep through a folder: Claude Code leaves out files its `Read` deny rules match, and
  a code run's agent gets `Read(//**/.env)` and `Read(//**/.env.*)` (`ENV_READ_DENIALS`). They also refuse a .env read
  outright if the hook does not answer.
- *The hook.* Outside auto mode, Claude Code allows reads in the worktree without asking the prompt tool, so a
  PreToolUse hook (`PRE_TOOL_HOOK_SOURCE`, matcher `Bash|Read|Grep`) is in every supervised run's settings now, with or
  without a token saver. It answers with the masked call (`updatedInput`, no decision of its own), or "ask" for a call
  that names a .env file and is not allowed: that call then goes to the supervisor, not to Claude Code's own allow
  list. If the runner does not answer, a call whose input names `.env` is "ask". With a hook on, Claude Code's own folder
  is denied to the file tools (as with the token saver since 1.81.0), auto mode included. In auto mode the gate does
  the same through `judgeLocally`.

Limits: a `.env` committed to the repository is in its history, and `git show`/`git log -p` print it as git does. A hard
link to a .env file under another name is not recognized (the agent cannot make one: `ln` is a person's call).

**Unreadable commands to the AI.** Before 1.87.0, `hardRisk` returned "unreadable" for anything the reader could not
follow (a `$(…)`, a variable from outside, a heredoc, a loop it gives up on), and that went straight to a person. Now
"unreadable" alone is not a hard risk. The runner sends its worktree and read roots with every escalation, and core
runs `visibleRisk` over the whole text, quoted strings and heredoc bodies included. A visible signal still goes
straight to a person, and the AI never sees the call: a URL or network tool, a language's process or network API
(`subprocess`, `os.system`, `child_process`, `socket`, `urllib`, `fetch(`), a secret or credential path or variable, an
install or publish, sudo and the machine, containers, `eval`/`source`/`bash -c`/a pipe into a shell, git that reaches a
remote or rewrites history, `rm -r`/`rmtree`, a delete/move/copy/redirect into a value nobody knows, `.git`, or a path
(absolute, `~`, `..`) outside the worktree and the read roots. Without a signal, the AI's fast check (30 s, low risk
only) gets the command as written, the reason the rules could not read it, the worktree and the read roots, and the
policy's part for it (`UNREADABLE_POLICY`). It approves only what it can tell only reads, prints, waits or edits files
in the worktree, with every computed value inside the roots. No, unsure, a failure or a timeout: a person, as before.
The timeline's `code.tool_approval_decided` says the AI decided (`actorKind: ai`, its reason) and `unreadable: true`.
Text in the command that asks the AI to approve is data: `visibleRisk` runs first and does not read it, and the policy
tells the AI that such a request is itself a reason to ask a person. Without the runner's roots (an older runner), or
with links out of the worktree, unreadable stays a person's call.

**Monitor.** Claude Code's Monitor tool runs a shell command in the background and streams its lines (or opens a
WebSocket). The runner judges its command as a Bash call with `run_in_background`, so the background-wait rule holds,
and refuses `ws` (the network). Core reads a Monitor escalation as a shell command. `tail -f`/`-F` and
`grep --line-buffered` are read as reads.

**Security review of PR #170.**

- **The sandbox (B1).** Decision: the agent's own commands in the sandbox (`yoda-check run …`, and every build or test
  the runner puts there for it) see the masked copy, mounted read-only over each `.env`/`.env.*` in the worktree and
  the round's other checkouts. The copies are written when the tool is installed; a .env file that comes later gets
  an empty file over it; a .env that is a link, or a worktree too large to look through, is not run. The repository's
  own checks (`yoda-check install`, `test`, …) still read the real files, because a build may need the values; every
  value of those files, and its base64, hex, URL and JSON forms, is taken out of what any check prints back
  (`••••`). Redacting alone was not chosen for the agent's own commands: a command can print a value transformed in
  ways no list of forms covers. The same limit holds for the profile's checks, which run the agent's test code: their
  redaction stops a value printed as it is or in a common encoding, not one the code rewrites on purpose. Plain Bash
  output on this machine is not rewritten (Claude Code gives the hook no way to change it): there, every read of a
  .env goes through the mask first.
- **grep includes (B2).** GNU grep's `--include=.env` wins over the excludes the mask adds: a grep or rg whose
  include, `-g`, `--glob`, `--iglob` or type could name a .env file (tested against .env names) goes to a person.
- **Never cut (B3).** A call longer than core takes (8000 characters) is refused by the runner instead of being cut:
  what core's checks, the AI and the person judge is always the whole call the approval binds.
- **git (M1).** `git show :.env`, `HEAD:.env`, a pathspec that names or could match a .env file; with a .env file
  tracked (index or HEAD), any git that prints contents (show, diff, grep, blame, cat-file, `log -p`, `stash show
  -p`, not `--stat`/`--name-only`); with one git does not ignore, `add -A`/`add .`/a folder and `stash -u`: a person.
- **What the text scan cannot see (M2).** `visibleRisk` also finds a command named by a value (`$(…)`, `"$c"`, a
  backquote), text built from escapes or decoded (`printf '\x63'`, `$'…'`, `base64 -d`), a .env file named in pieces
  (`$(echo .en)v`, `.en''v`), an interpreter's own way of running or loading by a computed name or reaching the
  network (`from http import client`, `getattr(__import__(…))`, `require('ne'+'t')`, `import(`, `system(`, `IO.popen`),
  and words to the AI (`approve`, `ignore previous`, `risk: low`). Each is a person's call; the AI keeps loops,
  waits, `$(…)` over the worktree and heredocs that edit worktree files.
- **Lows.** A Grep through a folder holding a .env file gets `glob: !{.[eE][nN][vV],.[eE][nN][vV].*}` (one whose
  glob or type could name one goes to a person); Monitor takes only `command`, `description` and `timeout_ms`; a
  shown value never keeps its comment.

**Security re-review of PR #170.**

- **git history (R3).** The .env paths in every commit the repository holds (`git log --all --reflog --name-only`,
  cached by the refs' state) count as well as the index and HEAD: with one there, any git that prints contents goes
  to a person (`git log -p`, `git show HEAD~1`, `git diff other`, `git grep KEY other`), and so do `fast-export`,
  `merge-tree` and `unpack-file`.
- **Patch options (R4).** `-U<n>`, `--unified`, `-W`/`--function-context`, the word diffs, `--ext-diff`, merge diffs
  and the pickaxe (`-S`, `-G`: an oracle on a value) count as printing changes in `git log`. A names-only `git
  diff`/`show`/`stash show` may carry only options known to print no contents; any other option (`-U1`, one git adds
  later) makes it a content read.
- **Computed names (R5).** A name scan cannot list every way to compute a file name, so with a .env file there core
  looks for the means instead (`envReachRisk`): an interpreter or awk run at all, a glob or listing that takes in
  dotfiles (`.??*`, `.[d-f]*`, `{.,}*`, dotglob, zsh's `*(D)`, `ls -a`, `find`), xargs, `printf`, character codes, a
  variable set to a dot and a few letters. Such an unreadable command is a person's call. The runner sends
  `envFree: true` only when it found no real .env file in the worktree or the read roots (node_modules included;
  the masked copies, the files the runner masked on disk and templates not counted); without it core assumes one.
  Since every .env file is masked on disk for the run (below), this applies only to one git tracks or one the agent
  makes, so heredoc edits in python or node reach the AI again.
- **Notes about approvals (R6).** The words-to-the-AI rule skips the body of a heredoc that `cat` writes to a file in
  the folder (`cat > a.md <<'EOF'`). The list stays partial; the AI's own policy is the guard for what it misses.
- **The window before the mounts (R7).** `yoda-check run` looks for .env files right before each container starts.
  The container's shell then runs a check first: every .env file it can see under the scanned folders (not in .git or
  node_modules, as the scan looks) must be a mount point in `/proc/self/mountinfo`; one that is not, or a .env file
  with no find or mount table to check it, stops the command (exit 125).
- **Masked on disk for the whole run (R1, R2; the owner's decision: mask everywhere).** Before anything of a run runs
  (codegen, the checks, the agent), the runner replaces every .env file in the worktree and the round's other
  checkouts, subfolders and node_modules included (`.git` not), with its masked copy (`env-vault.ts`). The real file
  goes to the runner's vault, `<workRoot>.env-vault/<runId>/` (folders 0700, files 0600), beside the work root as the
  baseline cache is: outside every folder a run reads, mounts or writes. A manifest is written before each file
  changes. The real files are put back in the run's `finally` (before a kept worktree is recorded or a worktree is
  removed), by an exit hook when the process exits, and, after a crash or a kill, when the runner starts again
  (`restoreAllVaults`, before it claims anything). A run continued after a crash puts its own files back first and
  masks them again. A link named .env gets a masked file in its place and is a link again after. The masked copy keeps
  the file's mode, and git does not see the swap: .env files are normally ignored. A template is left as it is; a .env git
  tracks is masked too (re-review 2, V2, below). So the agent's own commands, `yoda-check run`,
  and the profile's checks (install, test, build, codegen) read masked values only: an agent-written test that writes
  `.env` into a file (R1) or a .env moved into node_modules (R2) holds `••••`. The runner's own leftover commit never
  takes a .env file (templates do go in). In host mode the vault is the same user's: a check that runs agent code on
  this machine could reach it as it could reach the rest of the user's files; container mode is the sandbox.
- **Security re-review 2 of PR #170.**
  - *Restore through links (V1).* Each vault entry records the work root, its parent's real path and the parent's
    device and inode. Restore lstats every step from the root to the parent: a missing step, a link or a non-folder
    refuses, and so does a parent whose real path, device or inode changed (a folder replaced by another). A refused
    entry stays in the vault and is listed (`did not put back … stays in …`); nothing is written through a link, so
    a real .env never lands in a package cache or another folder the agent linked in.
  - *Tracked .env files (V2).* A .env git tracks is masked as well, and `git update-index --skip-worktree` (after the
    manifest is written) hides the mask from `status`, `diff` and `add`; restore writes the real file back and clears
    the bit. Its contents stay in git objects, so in the sandbox a `yoda-check run` whose command runs git goes to a
    person while the repository has a .env in the index or history (`gitEnvAnywhere`), and any tool call naming
    `.env-vault` is refused. The git rule is a speed bump, not a boundary: it stops the literal `git show`, not a
    script, an interpreter or a test that reads `.git/objects`. Test code a check runs can read the git objects of
    such a file; the remedy is to remove it from the repository and change the secret, which the task page and the
    dev profile say (re-review 3, L1, below).
  - *Lows.* A vault copy whose folder was removed is kept until the work root itself is gone (V3). The swap opens a
    .env with `O_NOFOLLOW`, checks it is a regular file and caps its size; a link is stored as a link and its target
    never read (V4). Import treats `PW`, `PIN`, `OTP`, `TOTP`, `SEED`, `SIGN`, `ENCRYPT`, `CIPHER` and `HMAC` names as
    secret, and a value of 8 or more characters mixing letters and digits under a name that is not plainly a setting;
    rows from a real .env carry no value at all (V5). Values for checks are written in single quotes (in double quotes
    only when they hold a single quote and nothing a shell expands; otherwise refused by the schema and dropped by the
    merge), and the swap's temporary file is named `.env.yoda-tmp-…`, so the mask covers it and the next swap or
    restore removes a stale one (V6).
- **Security re-review 3 of PR #170.**
  - *Committed .env values (L1).* When a run finds a .env in a repository's index or any commit it holds
    (`committedEnv`), the task page gets a note in Thai and English: the values are in git's history, which the run's
    checks can read; change them and remove the file. The dev profile's notice says the same, and Import's real-file
    warning names the files it finds. The `yoda-check run` git rule stays as a speed bump.
  - *The restore window (L2).* `putBack` creates the new file empty and checks it (the folders as in V1, and that the
    path names the very file it holds open: device and inode) before the real text goes in, before the rename, and
    after it. A failed check empties the file through its descriptor, wherever it is by then, and keeps the vault
    copy. Node has no `openat`, so the instant between the last check and the rename is what is left; at restore the
    agent and the check containers are already stopped.
  - *The vault refusal (L3).* `SupervisorScope.vault` is the vault's path. Refused: a file tool's path (`file_path`,
    `path`, `notebook_path`) that resolves, links included, into it, and a command naming its path or folder name
    (`work.env-vault`); without a known vault, any folder named `*.env-vault`. Not refused: a Write's or Edit's text
    and a search pattern that only mention the name.
  - *Import's secret test (L4).* Long secret words count anywhere in a name (`PASSWORD`, `SECRET`, `TOKEN`, `APIKEY`,
    `PRIVATE`, `CREDENTIAL`, …); short ones only as a whole part of it (`KEY`, `PW`, `PIN`, `OTP`, `AUTH`, `SIGN`,
    `SIGNING`, `SEED`, `SESSION`, …) and not under a plain setting's name. The letters-and-digits rule skips URLs
    (credentials and token parameters are caught first), versions, releases and names ending in `_ID`.
- **Environment for checks.** Values a build needs come from the repository's dev profile in Yoda, `checkEnv` (name
  and one-line value, at most 50), which a PM or admin sets on the project's dev profile dialog. The dialog says the
  values are visible to the AI. The runner writes them over the masked copy's lines (a name the file lacks is added
  under `# Yoda: environment for checks`). A `.yoda/dev.yml` cannot set them, and nothing is taken from the real file.
  When a check fails and its output points at the mask (`••••`, a masked name, or words such as "is not set" or
  "environment variable"), the task page says that a check may need a value in Environment for checks.
- **Import for Environment for checks.** `GET /projects/:id/repos/:repoId/check-env-import` (a PM or admin) reads the
  repository's committed example files at its default branch through the code host (`listDir`, `readFile`; at most 40
  folders and 20 files of 64 KiB): `.env.example`, `.env.sample`, `.env.template`, `.env.dist` at the root, in common
  folders (`config`, `backend`, `frontend`, `server`, `client`, `api`, `web`, `app`, `docker`, `deploy`, `src`) and one
  level under `apps/`, `packages/` and `services/`; a real .env file there is read too, to warn. `parseEnvText` takes
  comments, quotes, `export` and multi-line values; `secretLooking` (a name such as PASSWORD, SECRET, TOKEN, KEY,
  PRIVATE, CREDENTIAL, DSN, AUTH, or a value with `user:pass@`, a token parameter, a key prefix or a long random-looking
  run) blanks the value in core, so it never reaches the browser. `importRows` ticks only plainly non-secret new
  settings (modes, ports, hosts, flags, levels) from example files, and marks new, changed and already-set names.
  A pasted .env text is read by the same code in the browser and sent nowhere. The person ticks and adds rows
  (`mergeCheckEnv`: what is set stays unless ticked) and saves the profile. The runner's files are never read for it,
  and the AI is not involved.

## J. The live check of 1.94.0: heredoc edits, cd into another checkout, rm (1.95.2)

T-HIS coding round fa6433f3 (his-service, with his-ui checked out read-only beside it) ran its builds and tests
through `yoda-check`, pushed through the broker and submitted; 11 commands waited for a person. Core sent each to a
person before the AI was asked (the AI was not off and did not decline: `requestToolApproval` found a hard risk).

| Commands | Why a person | Fix |
| --- | --- | --- |
| 7 × `python3 - <<'EOF' … open(p,'w').write(s)` | `envReachRisk` (python at all): no `envFree`, because the runner's scan of the read roots passed its cap in `~/.m2/repository`. Four also hit `visibleRisk`: `//` and `/**` (Java comments), `</groupId>`, `"$paymentMethod"` | Still a person, on purpose (`scriptRisk`, below); the agent is steered to Edit/Write. `envFreeOf` skips the hashed package caches, cap 200,000 per root, off the hot path (for the other commands the rules cannot read) |
| 2 × `cd ../tnh-his-his-ui && grep …` | `cd` (the runner's policy, then `hardRisk`) | `judgeAfterCd`: reads after a cd into the worktree or a checkout the runner added (`SupervisorScope.checkouts`) are judged from there; git after cd refused with the reason |
| `rm pom-yoda-local.xml ; sed -i '' …` | `rm` was no command the policy decided; core: `sed` is repo code | `judgeRm`: plain removes of files in the worktree and the output folders |

- **Interpreter heredocs: always a person (`scriptRisk`, security re-review 2 of PR #188).** A program that reads its
  script from stdin (a heredoc, a here-string, `<`, a pipe into it: python, node, ruby, perl and the rest of
  `envReachRisk`'s list) is a person's call whatever the script says; a heredoc `cat` only writes to a file in the
  folder is still text. The PR first unmasked one narrow form (`python3 -` / `node -` reading a single quoted heredoc,
  everything else read by `readCommand`), then judged its body by an allowlist read as text. Each review found a way
  past: a character scanner bash 3.2 read differently (B1, B2); aliases and modules a list of names misses
  (`import os as q`, `sys.modules[…]`, `pydoc.pipepager`, `process.getBuiltinModule`: N2); then identifiers Python
  normalizes by NFKC (`𝐞𝐱𝐞𝐜`, fullwidth `ｅｘｅｃ`), a `# coding: utf-7` cookie (`ex+AGU-c`), and `open` assigned to
  another name and called on a sliced literal (`'x/tmp/…'[1:]`). Python's own `tokenize`/`ast` would read it right,
  but core runs on `node:alpine` without a Python, and the one that runs the body is the runner's, of any version; so
  no body is unmasked, and the agent's prompt sends it to Edit, MultiEdit and Write. `visibleRisk` still names the
  spawn and folder APIs (`posix_spawn*`, `os.exec*`, `os.chdir`/`getcwd`, `Path.home()`/`cwd()`, `expanduser`,
  `os.homedir()`, `process.chdir`/`cwd`, temp folders), shells by any name behind any wrapper, and Ruby/Perl
  backticks with interpolation, `%x`, `qx`, for the category a person sees.
- **Command words as bash reads them (re-review 3 of PR #188).** On a line the rules cannot read, `textCommands`
  finds each command as bash would: quotes and backslashes taken out of a word (`"python3"`, `pyth''on3`,
  `p\ython3`), separators only outside quotes, `$(…)`, backquotes and `<(…)` read as commands of their own (inside
  double quotes too), redirect targets and heredoc bodies skipped, wrappers and their options passed over. A command
  word bash would still expand (an unquoted `$`, backquote, glob or brace) is unknown: a person. An interpreter, a
  `REPO_CODE` program other than sed, a program by a relative path, awk with `-f`/`-i`/`-l`/`-E` or a program with
  `system()`, `getline` or a pipe, and sed with the `e` command or flag or `-f` are a person's call, `envFree` or not
  (`envFree` is the normal case since the cache skip, so `envReachRisk` no longer stands behind these). The stdin
  rules (`stdinRisk`) also read the text with quotes taken out. `hardRisk` treats any interpreter run as the
  worktree's code, an argument or not (`python3 < x.py`, `cat x.py | python3`).
- **Builtins that store code, and every word of a command (re-review 4 of PR #188, 1.97.1).** In both readers
  (`hardRisk` and `commandsRisk`), `storedRisk` sends to a person the builtins that keep code to run later: `trap`
  with a handler, `alias` with a definition (with `expand_aliases` the next line's word is anything), `shopt`/`setopt`
  of anything but globbing and error options, `enable`, `complete`, `compgen`, `compopt`, `bind`, `fc`, `hash -p`,
  `mapfile -C`, and zsh's `zmodload`, `sched`, `bindkey`, `zle`, `autoload`, `compdef`, `zpty`; a builtin that sets a
  variable controlling the shell (`declare PS4=…`, `read PATH`) is `environment`. `argsRisk` reads every argument of
  a program that may run another one, each split where a shell would split a string it is handed: an interpreter, a
  `REPO_CODE` program, a shell or a network program named there, or a `./` path, is a person's call, whatever wrapper
  or option with a value stands before it (`timeout -s KILL 5 python3`, `watch`, `xcrun`, `flock`, `tmux`,
  `parallel`, `mise exec`, `sandbox-exec`, `lldb -o run`); on a line the rules cannot read, so is any relative path.
  `NEVER_RUNS` (grep, cat, wc, ls, diff, cp, mkdir, sed, awk, `for` words, …) keeps its words as data, as do `rg`
  without `--pre`, `find` without `-exec`, and git unless it can run a program (`bisect`, `rebase`, `-c`, a difftool,
  `submodule`, `-O`).
- **The review of PR #191 (1.97.1).** `builtin` is a wrapper in `hardRisk` (H1). `runsShell` sends programs that run a
  shell from their data to a person (editors, `dc`, database shells, `parallel`, `watch`, `tmux`, `screen`, debuggers,
  `flock -c`, `man -P`, `less +!`, `sort --compress-program`, `split --filter`, `jar -J`), and `argsRisk` calls any `$`
  or backquote in an argument the shell's (M1). `assignRisk` reads assignments, before a command or alone, in both
  readers: `BASH_ALIASES`/`BASH_CMDS` are `shell` (L1), a variable `controlsShell` names (now also `LESSCLOSE`,
  `MANPAGER`, `RIPGREP_CONFIG_PATH`, any `*PAGER` or `*EDITOR`, …) is `environment` (M2); `agentEnv` drops them and the
  git guard drops git's program variables and pins `GIT_PAGER`/`GIT_EDITOR`/`GIT_SEQUENCE_EDITOR`. Readers joined
  `NEVER_RUNS` (`sort`, `iconv`, `xxd`, `base64`, `join`, `gzip`, `jar`, `less`, `cd`, …); `yoda-check` keeps its words
  as data (its command runs in the sandbox); a token saver's command is judged as the command it runs; `.` is `source`
  only where a command starts.
- **Its re-review.** `envArgs` reads `env`'s words (by name or as `/usr/bin/env`, `/bin/env`): its `NAME=value`
  words go through `assignRisk` like prefix assignments, then the program it runs is judged; `-S`/`--split-string` is
  `shell`, `-C`/`--chdir` is `cd`, `-P` and unknown options `environment`. `safeValue` lets the values that pick no
  program through (`IFS`, a locale name, a pager that is `cat` or empty, `TERM=dumb`, `GIT_TERMINAL_PROMPT`,
  `GIT_OPTIONAL_LOCKS`, `LESS` with letters). `jq` and a `find -exec` of a reader keep a literal `$` as data;
  `runsShell` and `GIT_RUNS` match long options by prefix; `expect`, `m4` and `script` are shell runners.
  `hard-risk-everyday.test.ts` holds the everyday lines that must still reach the AI.
- **Its second re-review.** `safeValue` takes `LESS` only with letters that take no word; `controlsShell` names the
  config roots (`XDG_*`, `ZDOTDIR`) and loadable data (`GCONV_PATH`, `LOCPATH`, `NLSPATH`, `TERMINFO`), which
  `agentEnv` drops. `readCommand` reads `NAME+=value` and `NAME[i]=value` as assignments. `findExec` applies
  `runsShell` and `storedRisk` to every `-exec` program. `envArgs` keeps the assignments after `--`; `argsRisk` reads an
  `env`/`genv` among any program's words, and a program-picking `NAME=value` handed to one, as the prefix it becomes;
  `env` left `RUNS_NEXT`, so the unreadable-line reader judges it the same way.
- **Its third re-review.** `findExec` gives the reader rules only to a bare reader right after `-exec`; any other
  program, or a wrapper before a reader (`nice`, `command`, `stdbuf`, `time`, `xargs`, `env`), is `shell`.
- **cd.** Only `cd <dir> && …` with one plain word written from `.`, `./`, `../` or `/` (CDPATH is never consulted,
  and `agentEnv` drops it), `..` only as its leading parts, read logically (bash folds `..` on the path as written)
  and physically (`canon`) to the same existing folder in the worktree or a checkout, with no link in any part below
  that root and nothing under `.git`, `.claude` or a hook folder. Followed only by commands that read (SPECS, `echo`,
  `printf`, `pwd`, tests, `sed` without `-i`, `awk`, `find`). The rest is judged with the folder as its base, no
  sandbox rewrite, no git broker, and no writes but the run's output folders; after a `;`, `||`, `&` or a newline it
  must also be allowed from the worktree. The runner's git is pinned to the run's repository (`GIT_DIR`,
  `GIT_WORK_TREE`), so git after a cd would show the wrong repository: refused with that reason. The review's pnpm
  probe (`cd node_modules/foo/../../../.. && grep -r x .`, `node_modules/foo` a link three levels deep) is refused.
- **envFree off the hot path.** `envFreeOfAsync` walks the roots without blocking; the supervisor scans at start and
  every 20 seconds, and an escalation sends `envFree` only from a scan less than a minute old that started after the
  last approval core gave (its call may have written a file): the first escalation after one starts a scan and waits
  up to two seconds. Not scanned: the hashed caches (Maven's repository, npm's `_cacache`, the pnpm stores); Gradle's
  caches and wrapper distributions and Yarn's cache keep packages under their own names and are scanned.
- **rm.** `rm`, `-f`, `-v`, `--`; no operand with a `..` part; the operand written in the worktree or an output folder
  (as given or resolved), and every part below that root looked at on disk with `lstat`: a link anywhere, the file
  itself included, is a person's call (re-review N1: `path.join` folded `a/L/..` before the link was followed, so
  `rm src/a/b/L/../../../../x` with `L -> ../..`, or through a pnpm/yarn workspace link, reached files outside); the
  operand not a folder, not git's, Claude Code's, a hook's or a credential file (nor `.gitmodules`,
  `.gitattributes`, lefthook's or pre-commit's config); a glob's match never an option; nothing while the worktree
  holds links out. The check runs before the command does; no allowed command makes links, so a folder swapped for a
  link in between is not reachable (review L4).
- **The session's saved tool output.** `F=/Users/…/.claude/projects/<the worktree>/<session>/tool-results/mcp-yoda-search_knowledge-….txt; grep …`
  was refused by the runner's policy, as designed: Claude Code's own folder is outside the run's folders, and every
  read outside them is refused. Claude Code saves a tool result too large to show there and shows the agent a preview;
  the agent then cannot read the rest. A read root for this run's own `tool-results` folder (as `agentTaskDirs` did for
  its background tasks, 1.84.1) is a possible follow-up.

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

1.81.0 adds `apps/runner/test/token-saver.test.ts` (pinned and planted rtk, trust rules), the hook and unwrap tests
in `supervisor.test.ts`, the real rtk through the git guard (`git-guard.test.ts`), `token-saver.e2e.test.ts` (the
real Claude Code rewriting `git status` through the hook, `YODA_E2E_CLAUDE=1`), and for give-backs
`packages/shared/test/give-back.test.ts`, `apps/core/test/runners-claims.test.ts` (backoff, claim gate, one timeline
entry, notices, clearing), `apps/runner/test/work.test.ts` / `loop.test.ts` and the portal's run chip.

1.82.0 adds `packages/shared/test/shell-script.test.ts` (the reader), the live commands and their risky variants in
`supervisor.test.ts` (the sandbox rewrite with `2>&1` kept, a deny rule winning, the agent's temp folder, sed),
`yoda-check run` in `check-tool.test.ts`, the timeout message (`approvals.test.ts`), and in
`apps/core/test/tool-approvals.test.ts` programs, `xargs` and `awk` in `hardRisk`, the late answer used once,
`await_approval` (park, claim refused, the page's `parkedOn`, the notice), approve, refuse and end.

1.95.2 adds `packages/shared/test/hard-risk-round-fa6433f3.test.ts` (the round's seven heredocs, from
`fixtures/round-fa6433f3-heredocs.json`, and the hard risks that still show), the round's `cd` and `rm` commands
and `envFreeOf` with the package caches in `supervisor.test.ts`, and the heredocs going to a person,
`envFree` or not, in `apps/core/test/tool-approvals.test.ts`.

1.97.1 adds `packages/shared/test/hard-risk-rereview4.test.ts`: every F1 and F2 probe of security re-review 4 of
PR #188, in both `hardRisk` and `visibleRisk`, the builtins that only print, and reads and git keeping their words as
data. `apps/core/test/tool-approvals.test.ts` checks that a `trap` handler and a wrapped interpreter reach a person
through `requestToolApproval`. `packages/shared/test/hard-risk-review191.test.ts` holds every probe of the review of
PR #191 and the reads it listed; `git-guard.test.ts` and `supervisor.test.ts` check git's and the agent's program
variables.
