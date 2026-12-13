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
