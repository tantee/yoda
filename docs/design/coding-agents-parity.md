# Coding agents: Claude Code, Codex and OpenCode at parity (1.117.0)

A Yoda runner starts one coding agent for its work: `"executor": "claude"` (Claude Code, the default), `"codex"`
(OpenAI Codex CLI) or `"opencode"` (OpenCode). Up to 1.116 Codex was "experimental" (untested, refused by `start`
unless `allowExperimentalCodex`) and OpenCode did not exist. 1.117.0 makes both full executors: every kind of runner
work, under the same guards. This page is the parity matrix and how each guard is kept.

Checked against **codex-cli 0.179.0** and **opencode 2.6.7** (the versions the installer and the runner image pin;
1.117.19, before that opencode 1.2.26, which still works: section 5),
offline: each CLI was run against a scripted model on 127.0.0.1 with the network shut (`sandbox-exec`, outbound
traffic denied but localhost), and `apps/runner/test/agents-e2e.test.ts` repeats the main checks with the real
binaries (opt-in: `YODA_E2E_AGENTS=1`). CI runs the same executors against fake binaries that behave like these
versions (`apps/runner/test/fixtures/fake-codex.mjs`, `fake-opencode.mjs`, `fake-opencode2.mjs`).

## 1. The matrix

**done**: the runner gives the agent the feature, with tests. **gap**: possible, not done in 1.117.0.
**not possible**: the agent lacks what the feature needs; the runner does not fake it.

| Feature | Claude Code | Codex | OpenCode | Notes |
| --- | --- | --- | --- | --- |
| **Kinds of runner work** | | | | |
| Code rounds (worktree, checks, commit and push by the runner, MR) | done | done | done | The runner commits and pushes; the agent never can (git guard, deny rules). |
| Follow-up rounds, review comments, pipeline fixes | done | done | done | Resume the agent's own session (below). |
| Reviews and other read-only runs | done | done | done | Codex also runs in its own read-only sandbox for a read-only agent task. |
| Design / UI capture (mockups) | done | done | done | The browser runs through `yoda-check` in the tool sandbox; the gate checks the run line like Claude's hook. |
| Office work (agent tasks with files in `out/`) | done | done | done | Writes allowed under `out/` only, by the same rules. |
| Infra plans (`propose_infra_change`, infra context tools) | done | done | done | Same Yoda tool list per task. |
| Handoff / `yoda-runner take` | done | done | done | Codex and OpenCode get the task token in their environment (no headers helper); both print a note. |
| **Guards** | | | | |
| Git guard (no push, no credentials, no `.git` edits) | done | done | done | Same `installGitGuard` wrapper and git env for all three. |
| Deny / allow rules of the runner (`disallowedTools`, `allowedTools`, task tool rules) | done (Claude Code) | done (runner gate) | done (runner gate) | Section 3. The gate evaluates the same rule lists the Claude executor passes. |
| Tool sandbox (`yoda-check`, sandboxed tool tags) | done | done | done | 1.99.1 left Codex out; the gate now runs the same sandbox hook, so Codex and OpenCode runners advertise sandboxed tags. |
| Command supervision and approval (policy, Yoda's AI judge, a person) | done | done | done | The gate asks the run's supervisor over its socket (`pre`, then the prompt answer), as Claude's hook and prompt tool do. |
| Claude Code auto mode (its classifier) | done | not possible | not possible | A Claude Code feature. Codex and OpenCode runs are supervised the normal way. |
| Masked `.env` reads | done | done | done | The supervisor's `pre` answer rewrites a read onto the masked copy; `Read(//**/.env)` stays denied. For Codex and OpenCode the gate also refuses, in every mode, a read of a `.env` file, a grep through a folder holding one (unless its include glob cannot match one) and a write to one (review of #236, B2). Paths are resolved through every link first: a link to a `.env`, or a search root that is or passes through a link to a folder holding or reaching one, counts as the `.env` itself, and a link that leads out of the run's folders is refused (re-review, B2-R). A hard link to a `.env` of the run's folders (same device and inode) is the `.env` too (re-review 2). |
| Runner's own folder and secrets out of reach | done | done | done | Same `RUNNER_SECRET_DENIALS`, plus the agents' own sign-ins (`codexHome`, `~/.codex`, OpenCode's data folder); the token, provider keys and Codex's home removed from the commands' environment; none of the host's `OPENCODE_*` / `CODEX_*` settings reach the agent. |
| Agent's own sandbox as an extra wall | — | done | not possible | Codex: `workspace-write` (or `read-only`). A call asking to leave it is never allowed by the gate or the runner's policy: it goes to Yoda's AI and a person as a call leaving the sandbox, and is refused in a run without a supervisor (review of #236, M3). OpenCode has no OS sandbox; the gate is the wall (as with Claude Code). |
| Fail closed if the agent's hook or plugin does not load | done | done | done | Codex: a hook that fails, cannot start or cannot reach the gate blocks the call (exit 2); a run with one more command, patch or MCP item than hook calls is stopped (after the fact: that item may have run). OpenCode 2.x: its own permissions are `ask` for everything, which a run without a terminal refuses, and only the runner's plugin turns that into a yes; the plugin reports to the gate before the model is asked, and a run whose first step starts without that report is stopped. OpenCode 1.x: `"*": "deny"` until the plugin loads. Codex blocks on exit 2 only with a reason on stderr, so the hook's command line ends `|| { echo …>&2; exit 2; }` (re-review, M1-R). |
| **Yoda tools** | | | | |
| Yoda MCP tools (yoda, file, knowledge, web, infra-change) per task | done | done | done | Codex: `enabled_tools` plus the gate (its hook sees `mcp__yoda__<tool>`). OpenCode: remote MCP server plus the gate (`yoda_<tool>`). |
| Web lookup only through Yoda (`web_search`, `fetch_url`) | done | done | done | Codex `web_search="disabled"`; OpenCode `webfetch`/`websearch` refused unless a rule allows them. |
| **Sessions and reporting** | | | | |
| Session keep / resume / follow-ups | done | done | done | Codex thread id and OpenCode `ses_` id kept behind Yoda's session id (`<workRoot>.agent-sessions`, 0700, 60 days). A lost session reruns fresh with the digest, as for Claude. |
| Progress steps on the task page | done | done | done | `codexStream`, `opencodeStream` map tools to the same step names. |
| Stop reasons (time, turns, network, refusals, lost session) | done | done | done | Same `ExecutorResult` fields; refusals listed. |
| Token usage | done | done | done | Codex `turn.completed` usage; OpenCode `step_finish` tokens. |
| Cost in USD | done | not possible | done | Codex reports tokens only; the runner keeps no price list. |
| Model choice | done | done | done | `extraArgs` (`--model`, `-m`); OpenCode also the user's `model` from its config. |
| **Central setup (agent baseline)** | | | | |
| Instructions and shared memory | done (CLAUDE.md) | done (`developer_instructions`) | done (`instructions` file) | Repository `AGENTS.md` / `CLAUDE.md` not loaded (as Claude's isolated settings). |
| Skills | done | done (`~/.agents/skills` in a run HOME) | done (config `skills/`) | |
| Agents (subagents) | done | done (Codex roles) | done (config `agents/`, `mode: subagent`) | |
| Plugin commands (slash commands) | done | gap | gap | Headless runs do not type commands; skills cover the same text. |
| Baseline hooks and MCP servers | not carried (cleaned) | not carried | not carried | Dropped by the baseline's cleaning for every agent. |
| Agent's own extras off (its bundled skills, memories, formatters, LSP, snapshots, auto-update, sharing) | done | done | done | Codex: `skills.bundled.enabled=false`, memories off, analytics off. OpenCode: `formatter`, `lsp`, `snapshots` (1.x `snapshot`) false, `share` disabled, `update` "disable" (1.x `autoupdate` false) (formatters and LSP servers would run project programs outside the gate). |
| Token saver (rtk) | done | done | done | Through the supervisor's rewrite, as for Claude. |
| `agentSettings: "user"` (the host user's own agent setup) | done | not possible | not possible | Codex and OpenCode always run with the runner's settings; doctor warns. |
| Host setup scan (import a host's setup into the baseline) | done | gap | gap | The scan reads Claude Code's layout only. |
| **Operations** | | | | |
| `yoda-runner setup` | done | done | done | Asks claude, codex or opencode; says how to sign in. |
| `yoda-runner doctor` | done | done | done | Codex: runner Codex home and `codex login status`; OpenCode: a provider key or `opencode auth list` (v2 JSON first, then text), the tested version named when another 1.x or 2.x is installed; another major is a failed check. |
| Installer (`install-runner.sh --executor`) | done | done | done | `@openai/codex@0.179.0`, `@opencode/cli@2.6.7`. |
| Runner image | done | done | done | All three CLIs, pinned. |

## 2. Sign-in and settings

- **Codex** runs with a home of the runner's own: `codexHome` in the config, default
  `~/.config/yoda-runner/codex-home` (never `~/.codex`: Codex runs `$CODEX_HOME/hooks.json` even with
  `--ignore-user-config`). Sign in there once: `CODEX_HOME=~/.config/yoda-runner/codex-home codex login`. The runner
  refuses to start Codex while that home holds settings (`config.toml`, `hooks.json`, `AGENTS.md`, `rules`,
  `skills`, `plugins`, …); it keeps only the login and Codex's sessions.
- **OpenCode** keeps the user's sign-in (`opencode auth login`) or a provider key in the service's environment. Of
  the user's `opencode.json` the run keeps only the model and provider settings (`model`, `small_model`, `provider`,
  `enabled_providers`, `disabled_providers`; 2.x's `providers` and `identities`); everything else (permissions, plugins, MCP servers, instructions, agents) comes from the
  runner. Project config, `.opencode/`, Claude Code compatibility files and default plugins are switched off with
  OpenCode's own flags. Doctor detects the sign-in through `opencode auth list --format json` (v2.x, boolean only)
  or the text list (1.2.x `N credentials` and v2.x `stored` rows); another 1.x or 2.x than the
  tested 2.6.7 is named on an information line (see [install guide](../guides/install.md#install-a-runner)).

## 3. The runner's gate

Claude Code enforces the runner's rules itself (`--allowedTools`, `--disallowedTools`, `--permission-mode`) and asks
the runner's supervisor about the rest. Codex and OpenCode have no such rule language, so each of their tool calls
is sent to a gate in the runner (`apps/runner/src/executors/gate.ts`) before it runs:

- Codex: `PreToolUse` and `PermissionRequest` hooks (session flags, `--dangerously-bypass-hook-trust` so they load;
  project hooks are still never loaded). The hook is a small Node script that asks the gate over a private unix
  socket and fails closed.
- OpenCode: a plugin written per run (2.x `ctx.tool.hook('execute.before')`, 1.x `tool.execute.before`) that asks the
  gate and throws its refusal, for built-in tools, MCP tools and a subagent's calls alike.

Each run's own files (the run's HOME and config, Codex's hook script, OpenCode's plugin) are in a private folder
beside the work root (`<workRoot>.agent-runs/`, 0700), not in the temp folder: Codex's `workspace-write` sandbox
lets the agent's commands write the worktree, `/tmp` and `$TMPDIR`, but not the runner user's home (checked with
`codex sandbox -P :workspace`). The gate's socket stays in the temp folder (a socket path is short); the same
sandbox lets no command bind a socket, so a command could at most remove it, and the hook then refuses everything.
A Codex run whose `workRoot` is itself in a temp folder is refused (doctor says so too).

The gate puts the call in Claude Code's terms (`policy.ts`: `exec_command` → `Bash` with its working folder,
`apply_patch` → `Write`/`Edit` per file, read the way Codex's own parser reads it: lines trimmed, and anything it
cannot read for certain refused, OpenCode `read`/`edit`/`grep`/… → `Read`/`Edit`/`Grep`/…) and decides it
as Claude Code would with the same flags: the supervisor's `pre` answer (masked `.env`, token saver), the deny
rules, the allow rules, the tool sandbox's check of a `yoda-check` line, then the supervisor's answer (its policy,
Yoda's AI, a person) in a supervised code run, or a refusal (`dontAsk`). A Bash allow rule covers a line only when
every command in it matches and nothing else (no assignments, no redirects but `/dev/null`, no `&`). Nothing in a
guard was loosened to fit an agent. A control character or any white space or invisible character but a space and a tab is refused wherever it could change how a line is read: a line's first character after its spaces and tabs, every `***` / `@@` line and the envelope's first and last lines. So the runner never depends on trimming exactly as Codex does (U+0085 is white space to Rust, not to JavaScript; re-review, B1-R). The text of a changed line may hold any Unicode (an emoji with a ZWJ, NBSP, bidirectional text), and lines may end in CRLF (re-review 2). After every agent turn, Codex's and OpenCode's alike, the runner compares the SHA-256 of what no agent may change with what it was before the run. That covers git's config, hooks (their listing too), `HEAD`, `commondir`/`gitdir`, `objects/info/alternates`, `info/attributes` and `.gitmodules`; the `.env` files; and the runner user's own folder (`~/.config/yoda-runner`), shell, git, ssh and login settings. A change stops the run, and git's files are put back.

## 4. Known limits

- Codex and OpenCode scan up to 50,000 entries per root for `.env` files, skipping the contents of `.git` and
  `node_modules`. If the scan is incomplete, the gate refuses hard-linked files and folder searches. If the
  runner cannot verify the worktree or a writable extra folder, it fails the run and reports the scan limit and
  read permission guidance to Core without local paths. After the agent exits, the runner checks again and
  restores protected Git files changed during the run or shutdown, even if the scan failed.
- Codex reports no cost; the task page shows its tokens only.
- Auto mode and `agentSettings: "user"` are Claude Code only.
- Plugin slash commands and the host setup scan are Claude Code only for now (gaps above).
- Codex's MCP calls reach the hook as `mcp__<server>__<tool>` (checked with 0.179), so the gate decides them by the
  same rules; `enabled_tools` narrows the Yoda tools Codex sees in the first place, and core checks every Yoda tool
  call against the run anyway.
- Handoff: Codex and OpenCode read the task token from their environment, so the commands they run can read it too
  (the developer's own machine, the developer's own token for one task).

## 5. OpenCode 2.x and 1.x (1.117.19)

The runner asks `opencode --version` before each run, with the run's own `PATH`, and speaks that major. Any other major
is refused before it starts. What differs, checked with 2.6.7 (its source and the real binary against a model on
127.0.0.1) and 1.2.26:

| | 1.x (`opencode-ai`) | 2.x (`@opencode/cli`) |
| --- | --- | --- |
| Who runs the tools | The `opencode run` process | A server: `opencode run` joins the user's running background service, unless `--standalone` |
| Config keys | `provider`, `permission`, `plugin`, `snapshot`, `autoupdate`, `mcp` | `providers`, `permissions` (a list), `plugins`, `snapshots`, `update`, `mcp.servers` |
| Plugin | A file; exports a function returning hooks | A folder with an `index`; default export `{ id, setup(ctx) }`. A file is skipped with a log line |
| Tools | `bash`, `apply_patch`, `task`, `filePath` | `shell`, `patch`, `subagent`, `path`; also `execute` (Code Mode) and `cd` |
| Unknown `--session` | An error | A new, empty session with that id |

- **The background service is the reason for `--standalone`.** The service has the user's own config, so a run that
  joins it never sees the runner's config, plugin or gate: with the runner before 1.117.19 and a 2.x service running, a
  command ran without being asked about. The runner now always gives 2.x a private server, and refuses `extraArgs` that
  would undo this or approve calls (`--server`, `--auto`, `--yolo`, `--session`, …).
- **The gate refuses what it cannot judge:** `execute` and `cd` (also taken out of the tools offered), a shell command
  kept running after the call (`persistent`), a path that starts with `~`, `skill://` or a machine's name, and a read of
  a file that does not exist (2.x would open one with a similar name).
- **A resumed session** must be older than the run and of the same folder; otherwise it counts as lost before the model
  is asked, and the round runs fresh with the digest.
- The 2.x service's password (`~/.local/state/opencode`) is among the files no agent may read.
- On its first start 2.x imports 1.x's sign-in (`auth.json`).
