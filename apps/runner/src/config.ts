import { chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { scrub } from './git.js'

export const expandHome = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)
const localPath = z.string().min(1).transform((p) => resolve(expandHome(p)))

/** A repo the runner can work: an existing local clone, or (server runners) a URL cloned once into workRoot. */
export const RepoSource = z.union([
  z.object({ clonePath: localPath }).strict(),
  z.object({ cloneUrl: z.string().min(1) }).strict(),
])
export type RepoSource = z.infer<typeof RepoSource>

/** Claude Code's `--permission-mode` choices (checked against `claude --help`, 2.1.x). */
export const PermissionMode = z.enum(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'])

/** Core's MCP tools (core: mcp/server.ts). */
export const YODA_TOOLS = [
  'list_available_tasks',
  'claim_task',
  'heartbeat',
  'get_context_pack',
  'project_context',
  'search_knowledge',
  'write_knowledge',
  'post_progress',
  'open_merge_request',
  'submit_result',
  'ask_human',
  'release_task',
  'web_search',
  'fetch_url',
  'list_stale_knowledge',
  'mark_knowledge_checked',
  'get_artifact_template',
  'attach_artifact',
  'read_meeting',
  'read_attachment',
  'infra_context',
  'get_infra_asset',
  'infra_graph',
  'propose_infra_change',
] as const

/** Core's tools the runner calls itself and its agent never may (1.67+): a convention it detected (codegen). */
export const RUNNER_OWN_TOOLS = ['record_convention', 'request_tool_approval', 'tool_approval_status', 'report_tool_decisions', 'get_agent_baseline', 'setup_scan_poll', 'report_setup_scan'] as const

/**
 * Claude Code rules for core tools only the runner itself calls (its convention note, the infra collector): denied to
 * the agent of every run, whatever the operator's `disallowedTools` says (a custom list replaces the default).
 */
/**
 * Security review of #205 (M4): no agent on this machine reads or changes the runner's own folder (its config with
 * tokens and the SSH sealing key) or a sealing key kept elsewhere, with Claude Code's file tools. A shell command is
 * not stopped by these: an SSH runner runs as its own OS user or on its own machine (runbook §8l).
 */
export const RUNNER_SECRET_DENIALS = (cfg?: Pick<RunnerConfig, 'infra'> & { codexHome?: string }): string[] => {
  // 1.117.0 (security review of PR #236, L2): also the agents' own sign-ins and transcripts: a Codex home set
  // elsewhere, OpenCode's data folder (auth.json, other runs' sessions) and Codex's default ~/.codex.
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  // 1.117.19: and its state folder: OpenCode v2 keeps the password of the user's background server there, through
  // which anything could run outside the gate.
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
  const agentDirs = [cfg?.codexHome ? `/${cfg.codexHome}/**` : null, `/${join(dataHome, 'opencode')}/**`, '~/.local/share/opencode/**', `/${join(stateHome, 'opencode')}/**`, '~/.local/state/opencode/**', '~/.codex/**', `/${join(homedir(), '.codex')}/**`].filter((d): d is string => !!d)
  const dirs = ['~/.config/yoda-runner/**', `/${join(homedir(), '.config', 'yoda-runner')}/**`, ...agentDirs]
  const key = cfg?.infra?.sshKeyFile ? [`/${cfg.infra.sshKeyFile}`] : []
  return [...dirs, ...key].flatMap((p) => ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].map((t) => `${t}(${p})`))
}

export const RUNNER_ONLY_TOOL_RULES = (): string[] => [...RUNNER_OWN_TOOLS, ...INFRA_RUNNER_TOOLS].map((t) => `mcp__yoda__${t}`)

/** Core's collector tools (1.23+): an infra runner's own, called by `yoda-runner` itself and never by an agent. */
export const INFRA_RUNNER_TOOLS = [
  'infra_list_sources',
  'report_infra_snapshot',
  'infra_claim_step',
  'report_infra_step',
  'record_infra_verification',
  'infra_ssh_register_key',
  'infra_ssh_claim',
  'infra_ssh_job_active',
  'infra_ssh_ops_progress',
  'report_infra_ssh_job',
  'infra_look_claim',
  'infra_look_next',
  'infra_look_report',
] as const

/**
 * Core's plan tool for infra change tasks (core 1.29+): the agent records the plan it prepared. Allowed only in an
 * `infra-change` task (core refuses it for any other run); nothing it does applies a change.
 */
export const AGENT_INFRA_CHANGE_TOOLS = ['propose_infra_change'] as const

/** Core's web tools (1.19+): agent tasks that allow the web only; core refuses them for any other run (`web_off`). */
export const AGENT_WEB_TOOLS = ['web_search', 'fetch_url'] as const

/**
 * Core's knowledge tools for agent tasks that hand back knowledge (the `refresh` preset, core 1.21+): proposed new
 * versions and "still correct" checks. `list_stale_knowledge` and `mark_knowledge_checked` are for agent tasks only.
 */
export const AGENT_KNOWLEDGE_TOOLS = ['write_knowledge', 'list_stale_knowledge', 'mark_knowledge_checked'] as const
/**
 * Core's file tools for agent tasks that hand back files or read a meeting or input files (core 1.24+): the Yoda
 * templates, attaching a file, the meeting, the input files.
 */
export const AGENT_FILE_TOOLS = ['get_artifact_template', 'attach_artifact', 'read_meeting', 'read_attachment'] as const
const AGENT_ONLY_TOOLS: readonly string[] = [...AGENT_WEB_TOOLS, 'list_stale_knowledge', 'mark_knowledge_checked', ...AGENT_FILE_TOOLS, ...AGENT_INFRA_CHANGE_TOOLS]

/** The yoda tools an agent may call: those `disallowedTools` does not deny as `mcp__yoda__<tool>` (or `mcp__yoda`). */
export const agentYodaTools = (cfg: Pick<RunnerConfig, 'disallowedTools'>): string[] =>
  cfg.disallowedTools.includes('mcp__yoda')
    ? []
    : YODA_TOOLS.filter((t) => !AGENT_ONLY_TOOLS.includes(t) && !cfg.disallowedTools.includes(`mcp__yoda__${t}`))

/** The yoda MCP tools and the git commands an agent needs to commit its work. */
export const DEFAULT_ALLOWED_TOOLS = [
  'mcp__yoda',
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
]
/**
 * Git commands that would push or leave the run's branch (the push guard refuses those runs anyway), and the
 * run lifecycle tools, which the runner calls itself (the agent keeps context, search, knowledge, progress and
 * ask_human).
 */
export const DEFAULT_DISALLOWED_TOOLS = [
  'Bash(git push:*)',
  'Bash(git checkout:*)',
  'Bash(git switch:*)',
  'Bash(git branch:*)',
  'Bash(git reset --hard:*)',
  'Bash(git remote:*)',
  'mcp__yoda__list_available_tasks',
  'mcp__yoda__my_runs',
  'mcp__yoda__claim_task',
  'mcp__yoda__heartbeat',
  'mcp__yoda__open_merge_request',
  'mcp__yoda__submit_result',
  'mcp__yoda__release_task',
  // The runner's own tools (1.67+, security re-review N1): never the agent's, in any run.
  'mcp__yoda__record_convention',
  // 1.80.0: the supervisor's own calls to core (an agent asking itself for an approval would bypass the runner's policy).
  'mcp__yoda__request_tool_approval',
  'mcp__yoda__tool_approval_status',
  'mcp__yoda__report_tool_decisions',
  // 1.82.0: the runner records the agent's pushes itself.
  'mcp__yoda__record_agent_push',
]

/**
 * Agent tasks (read-only, report out): the yoda tools the agent may call, then the Claude Code tools of the
 * agent profile. Reading files and git history only; `agentExecTools` adds commands when the task allows them.
 */
export const AGENT_YODA_TOOLS = ['get_context_pack', 'project_context', 'search_knowledge', 'post_progress', 'infra_context', 'get_infra_asset', 'infra_graph'] as const
export const AGENT_ALLOWED_TOOLS = [
  ...AGENT_YODA_TOOLS.map((t) => `mcp__yoda__${t}`),
  'Read',
  'Grep',
  'Glob',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git grep:*)',
  'Bash(git blame:*)',
  'Bash(git diff:*)',
  'Bash(git status:*)',
  'Bash(git merge-base:*)',
]
/** The git commands an agent task may run: they read, in the run's own checkouts only (git-guard.ts, `readOnly`). */
export const AGENT_GIT_COMMANDS = ['log', 'show', 'grep', 'blame', 'diff', 'status', 'merge-base'] as const
/**
 * 1.122.2: an agent task works in the folder above its checkouts, where git finds no repository, and a rule for `git
 * log` does not match `git -C <folder> log`. So each checkout gets its own rules, by its exact folder: as the prompt
 * gives it, with `./`, and as an absolute path.
 */
export const agentGitRules = (runDir: string, repoDirs: readonly string[]): string[] =>
  repoDirs
    .flatMap((d) => [d, `./${d}`, `${runDir.replace(/\/+$/, '')}/${d}`])
    // A folder a rule cannot name safely gets none (repository slugs are always safe; a work folder may not be).
    .filter((d) => /^[A-Za-z0-9._/@+-]+$/.test(d))
    .flatMap((d) => AGENT_GIT_COMMANDS.map((c) => `Bash(git -C ${d} ${c}:*)`))
/** Denied in the agent profile whatever else allows them: file changes, commits and pushes, the web, and the run tools. */
export const AGENT_DISALLOWED_TOOLS = [
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Bash(git add:*)',
  'Bash(git commit:*)',
  'Bash(git push:*)',
  'Bash(git checkout:*)',
  'Bash(git switch:*)',
  'Bash(git branch:*)',
  'Bash(git reset:*)',
  'Bash(git remote:*)',
  'Bash(git stash:*)',
  ...YODA_TOOLS.filter((t) => !(AGENT_YODA_TOOLS as readonly string[]).includes(t)).map((t) => `mcp__yoda__${t}`),
  ...INFRA_RUNNER_TOOLS.map((t) => `mcp__yoda__${t}`),
  ...RUNNER_OWN_TOOLS.map((t) => `mcp__yoda__${t}`),
]
/** The yoda web tools as Claude Code tool rules: allowed (and taken off the denials) when the task allows the web. */
export const AGENT_WEB_TOOL_RULES = AGENT_WEB_TOOLS.map((t) => `mcp__yoda__${t}`)

/** The web tools a task may get on this runner: none the operator denied (`mcp__yoda` or `mcp__yoda__<tool>`). */
export const agentWebTools = (cfg: Pick<RunnerConfig, 'disallowedTools'>): string[] =>
  cfg.disallowedTools.includes('mcp__yoda') ? [] : AGENT_WEB_TOOLS.filter((t) => !cfg.disallowedTools.includes(`mcp__yoda__${t}`))

/** The plan tool an infra change task gets on this runner: none when the operator denied it. */
export const agentInfraChangeTools = (cfg: Pick<RunnerConfig, 'disallowedTools'>): string[] =>
  cfg.disallowedTools.includes('mcp__yoda') ? [] : AGENT_INFRA_CHANGE_TOOLS.filter((t) => !cfg.disallowedTools.includes(`mcp__yoda__${t}`))

/** The file tools a task with files may get on this runner: none the operator denied. */
export const agentFileTools = (cfg: Pick<RunnerConfig, 'disallowedTools'>): string[] =>
  cfg.disallowedTools.includes('mcp__yoda') ? [] : AGENT_FILE_TOOLS.filter((t) => !cfg.disallowedTools.includes(`mcp__yoda__${t}`))

/**
 * Where an agent may write when its task hands back files: the `out/` folder of the run directory (its cwd), and
 * nothing else (Claude Code path rules relative to the cwd).
 */
export const AGENT_OUT_RULES = ['Write(./out/**)', 'Edit(./out/**)', 'MultiEdit(./out/**)']
/** A UI mockup (1.52) also writes its pages in mock/, which the runner renders and zips. */
export const AGENT_MOCK_RULES = ['Write(./mock/**)', 'Edit(./mock/**)', 'MultiEdit(./mock/**)']

/** Where a write task's agent may change files: the worktree of its one writable repository (a folder of the cwd). */
export const agentWriteRules = (dir: string): string[] => {
  const d = `./${dir.replace(/^\.\//, '').replace(/\/+$/, '')}/**`
  return [`Write(${d})`, `Edit(${d})`, `MultiEdit(${d})`]
}

/**
 * What a write task's agent may never change in its repository: `.git` (the file git made, or any nested one). The
 * runner's own git ignores it anyway (explicit `--git-dir`, `.git` restored first), but the agent has no reason to.
 */
export const agentGitDenials = (dir: string): string[] => {
  const rel = dir.replace(/^\.\//, '').replace(/\/+$/, '')
  // `.` (or ''): the agent's own working directory, a code run's worktree.
  const d = rel === '.' || rel === '' ? '.' : `./${rel}`
  // Security re-review N4: every case of `.git` (macOS file systems ignore case: `.GIT/config` is `.git/config`).
  const names = ['g', 'G'].flatMap((g) => ['i', 'I'].flatMap((i) => ['t', 'T'].map((t) => `.${g}${i}${t}`)))
  return ['Write', 'Edit', 'MultiEdit'].flatMap((t) => names.flatMap((n) => [`${t}(${d}/${n})`, `${t}(${d}/${n}/**)`, `${t}(${d}/**/${n})`, `${t}(${d}/**/${n}/**)`]))
}

/** The knowledge tools a task that hands back knowledge may get on this runner: none the operator denied. */
export const agentKnowledgeTools = (cfg: Pick<RunnerConfig, 'disallowedTools'>): string[] =>
  cfg.disallowedTools.includes('mcp__yoda') ? [] : AGENT_KNOWLEDGE_TOOLS.filter((t) => !cfg.disallowedTools.includes(`mcp__yoda__${t}`))

/** A credential an infra collector uses, by name: an environment variable or a private file (its first line). */
/**
 * Where a credential may be sent: host names (`pve.example.org`), with an optional port (`pve.example.org:8006`)
 * or a leading wildcard for one level of subdomain (`*.pve.example.org`). A source whose address is not listed is
 * refused before the credential is read, so core (or a person editing sources) cannot send it elsewhere.
 */
const CredentialHost = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/, 'a host name, optionally with :port or a leading *.')
const credentialHosts = { hosts: z.array(CredentialHost).min(1, 'list the hosts this credential may be sent to') }
const InfraCredential = z.union([
  z.object({ env: z.string().min(1), ...credentialHosts }).strict(),
  z.object({ file: localPath, ...credentialHosts }).strict(),
])

/**
 * Infra runner settings (runner kind `infra`, core 1.23+): the credentials its sources name, by name only in core.
 * Shared by every instance.
 */
export const InfraConfig = z
  .object({
    credentials: z.record(z.string().regex(/^[A-Za-z0-9._-]{1,80}$/, 'letters, digits, ".", "_" or "-"'), InfraCredential).default({}),
    /** A private CA (PEM) trusted on top of the system's, for internal HTTPS APIs. */
    caFile: localPath.optional(),
    /** How often to ask core for due sources. */
    pollMinutes: z.number().int().min(1).max(24 * 60).default(15),
    timeoutSeconds: z.number().int().min(5).max(300).default(30),
    /**
     * Infra changes (core 1.29+, phase C): this runner also runs approved direct changes on test-like environments
     * through infra-control-panel's CI API (dry run, apply, verify, rollback). Off by default; core also needs the
     * runner's `infra-apply` capability (an admin's choice). The CI token is a credential like any other
     * (`infra.credentials`, pinned to the panel's host).
     */
    apply: z.boolean().default(false),
    /** How often to ask core for a change step when `apply` is on. */
    stepSeconds: z.number().int().min(5).max(600).default(30),
    /**
     * Server operations over SSH (core 1.101+): this runner opens the credentials sealed to its own key and runs
     * read-only fact runs, host key scans and key generation for its site. Off by default; core also needs the
     * runner's `infra-ssh` capability and an admin's confirmation of the key's fingerprint.
     */
    ssh: z.boolean().default(false),
    /** How often to ask core for an SSH job when `ssh` is on. */
    sshSeconds: z.number().int().min(5).max(600).default(15),
    /** The runner's sealing key (X25519, a 0600 file made on first start). Default: next to the config, per instance. */
    sshKeyFile: localPath.optional(),
    /** Hosts at once in one fact run. */
    sshParallel: z.number().int().min(1).max(8).default(4),
    /**
     * The trust anchor for sealing (security review of #205, B2): the fingerprints (`SHA256:…`) of the other runner
     * keys of this site, read on those runners. A generated key and a re-seal go only to this runner's own key and these;
     * core cannot add a recipient. Empty: this runner seals only to itself.
     */
    sshPeers: z.array(z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, 'a runner key fingerprint (SHA256:…)')).max(20).default([]),
    /**
     * Server operations phase 3 (core 1.107+, O10): the Proxmox VE cluster a `vm.snapshot` step snapshots a VM in before
     * a compose upgrade. `credential` names an API token in `infra.credentials` (pinned to the cluster's host) with
     * VM.Snapshot on the VMs; this runner never deletes or rolls back a snapshot. Absent: plans with a snapshot fail
     * that step.
     */
    proxmoxSnapshot: z
      .object({ url: z.string().url().startsWith('https://'), credential: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/), verifyTls: z.boolean().default(true) })
      .strict()
      .optional(),
    /**
     * The AI looking at a server (core 1.127+), this runner's own switch, off by default; core has one too and the lower of
     * the two counts. `readers`: Yoda's fixed readers. `commands`: also commands the AI writes, in a sandbox that is checked before
     * each one. `servers`: only these addresses (as Yoda has them); empty is every server of the site.
     */
    look: z
      .object({ mode: z.enum(['off', 'readers', 'commands']).default('off'), servers: z.array(z.string().trim().min(1).max(253)).max(1000).default([]) })
      .strict()
      .default({}),
    /** The runner-side log of server operations (30 days, 0600). Default: next to the SSH key, per instance. */
    opsLogDir: localPath.optional(),
  })
  .strict()
export type InfraConfig = z.infer<typeof InfraConfig>

/**
 * The renderer's image, pinned by digest (security review of PR #194, M2: detection may pull it, so a moved tag never
 * changes what runs). The digest of the multi-arch list (amd64 and arm64) of `v1.49.1-noble`.
 */
export const DEFAULT_MOCKUP_IMAGE = 'mcr.microsoft.com/playwright:v1.49.1-noble@sha256:70e367e0cbf60340a5b5fd562f6247a34eb3196efab9f88a3dd56482d9fe09d2'

export const RunnerConfig = z.object({
  /** The Yoda instance this config is for (`instances[].name` in the config file). */
  name: z.string().default('default'),
  coreUrl: z.string().url(),
  token: z.string().startsWith('yoda_rt_', { message: 'must be a runner token (yoda_rt_…)' }),
  /** The coding agent: Claude Code, OpenAI Codex CLI or OpenCode (1.117.0: all three at parity, docs/design/coding-agents-parity.md). */
  executor: z.enum(['claude', 'codex', 'opencode', 'fake']).default('claude'),
  /** Worktrees go to `<workRoot>/<runId>/<repo-slug>`; cloneUrl repos to `<workRoot>/clones/<path>`. */
  workRoot: localPath.default(join(homedir(), '.local', 'share', 'yoda-runner')),
  /** Keyed by `<host>/<path>` (`gitlab.example.org/group/repo`), or the bare path with namespace (`group/repo`). */
  repos: z.record(z.string(), RepoSource).default({}),
  pollSeconds: z.number().int().min(5).max(3600).default(30),
  /**
   * Tasks `start` works at once. Set it to the runner's max concurrency in the portal: core refuses claims
   * beyond that (`at_capacity`), and the runner then waits for the next poll.
   */
  maxConcurrent: z.number().int().min(1).max(4).default(1),
  /**
   * The longest an agent may work on a task, in minutes, however busy it is (time spent waiting for the network does
   * not count). Agent tasks (research, analysis, …) follow it too. 8 hours by default (was 60 minutes before 1.117.38,
   * which stopped agents that were still working): an agent that hangs is stopped by `idleMinutes`.
   */
  maxTurnsMinutes: z.number().int().min(1).max(24 * 60).default(8 * 60),
  /**
   * 1.117.38: stop an agent that shows no sign of work (no output, no tool call) for this many minutes. Time spent
   * waiting for a person's approval does not count. A command prints nothing until it ends, so keep this longer than
   * the longest one. At or above `maxTurnsMinutes`, only that one counts.
   */
  idleMinutes: z.number().int().min(1).max(24 * 60).default(60),
  /**
   * How many times a run's agent session is resumed after it stopped on a network or API error (Claude Code;
   * the runner waits for the network first). 0: such a run fails as before.
   */
  agentResumes: z.number().int().min(0).max(20).default(5),
  /**
   * Large projects D12: after a code run the runner runs the repo's dev profile checks (install, typecheck, lint, test)
   * itself; when they fail it gives the agent the failures, in the same session, up to `verifyRetries` times. The checks
   * run the agent's code (package scripts, install hooks, tests), so they run in a throwaway container
   * (`verifySandbox`): only the worktree and its git directory mounted, no home directory, no credentials, no network
   * except for install, limited CPU, memory and processes. Opt-in (off by default): off, the agent's own word stands
   * (`tests: not_run`).
   */
  verify: z.boolean().default(false),
  /**
   * Where the checks run: a `docker` or `podman` container (the default), or `none`: on this machine as the runner's
   * user, which an admin must also allow (Runners → settings); otherwise the checks are skipped.
   */
  verifySandbox: z.enum(['docker', 'podman', 'none']).default('docker'),
  /** The container image the checks run in: it needs the project's toolchain (Node.js, a JDK, …). */
  verifyImage: z.string().min(1).max(300).default('node:22-bookworm'),
  /** Whether the install check may use the network (package registries); the other checks never do. */
  verifyInstallNetwork: z.boolean().default(true),
  verifyMemory: z.string().regex(/^\d+[kmg]$/i).default('4g'),
  verifyCpus: z.number().min(0.5).max(32).default(2),
  /** Environment variables (names) passed into the checks, e.g. a registry mirror; nothing else is. */
  verifyEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(20).default([]),
  verifyRetries: z.number().int().min(0).max(5).default(2),
  /** The longest one check command may run. */
  verifyTimeoutMinutes: z.number().int().min(1).max(120).default(20),
  /**
   * Large projects D8/D9: after a code run the runner keeps its worktree and agent session, so a follow-up (review
   * comments, changes requested, a failed pipeline, an answer) continues the same session (`claude --resume`). Kept
   * worktrees go when core says the work is done (merge request merged or closed, item closed, 7 days idle) and,
   * oldest first, beyond this many GB. 0: keep nothing (every follow-up starts a fresh session with a digest).
   */
  keepWorktreesGb: z.number().min(0).max(1000).default(10),
  permissionMode: PermissionMode.default('acceptEdits'),
  /**
   * 1.82.0: run code tasks' agents in Claude Code auto mode where the CLI and the model support it and the project
   * allows it (`runnerAutoMode`, on by default). Yoda's rules still come first (a PreToolUse gate: the runner's
   * policy on every tool, every escalation to Yoda's AI and a person); auto mode decides only Yoda's own tools and
   * Claude Code's bookkeeping.
   * `"auto"` (default): when supported; `"off"`: never.
   */
  autoMode: z.enum(['auto', 'off']).default('auto'),
  /**
   * 1.70.0: may the agent of a code run run the repository's build and test commands (its dev profile's commands, and
   * the build tools its default branch shows: `./mvnw`, `mvn`, `./gradlew`, the package manager's install / test / run,
   * `make`, …) besides `allowedTools`? They run code the agent wrote on this machine as the runner's user, outside the
   * checks' sandbox (with the agent's environment: no SSH agent, tokens, credential helper or other secrets, and git set
   * to push nowhere). `auto` (default): only on a runner whose own checks already run code on this machine
   * (`verifySandbox: "none"`) and where an admin allows that (Runners → "Allow runners to check code without a
   * sandbox"); a runner with a docker or podman sandbox keeps its builds in it. `on`: always (the owner's choice for
   * this machine); `off`: never (only `allowedTools`, as before 1.70). A code run always gets the git commands it needs
   * to commit on its branch, never on `.git` itself or outside the worktree.
   */
  codeBuildTools: z.enum(['auto', 'on', 'off']).default('auto'),
  /**
   * 1.80.0: which Claude Code settings the agent of an agent task or code run loads. `isolated` (default): none of this
   * machine's user, project or local settings (no hooks such as one that rewrites commands, no permission rules,
   * plugins or CLAUDE.md memory), only how Claude Code authenticates and its model (agent-settings.ts). `user`: the
   * settings of the user the runner runs as, as before 1.80 (their hooks run on every call of the agent).
   */
  agentSettings: z.enum(['isolated', 'user']).default('isolated'),
  /**
   * 1.81.0: a token saver for the agent of a code run (docs/design/runner-supervised-approvals.md, part F). `auto`
   * (default): rtk, when a trusted rtk is found when the runner starts (in /opt/homebrew/bin, /usr/local/bin,
   * /usr/bin, then on its PATH, then ~/.cargo/bin, ~/.local/bin; owned by root or this user, writable by nobody else
   * than this user, root and the admin group, outside the run folders and the temp folder), else none. `rtk`: the same, said in the log when none is found. `off`: none.
   * The supervisor puts the git and read commands its policy allowed through the pinned binary (`supervise` on, Claude
   * Code), and judges every call by what runs underneath.
   */
  tokenSaver: z.enum(['auto', 'off', 'rtk']).default('auto'),
  /**
   * 1.83.0: the agent baseline (docs/design/runner-agent-baseline.md): the instructions, shared memory, skills, agents
   * and plugins Yoda keeps for the organisation and the project, given to a Claude Code agent with isolated settings.
   * Checked against its hashes and cached read-only beside the work root. Off: the agent gets none of it.
   */
  agentBaseline: z.boolean().default(true),
  /**
   * 1.83.0: an admin may ask this runner to list its host's Claude Code setup (names, sources and sizes, never a
   * secret) and to upload picked text (instructions, local skills, memory files), for the org baseline. Off (the
   * default): such a request is refused. `yoda-runner baseline scan` shows the same list here.
   */
  allowSetupScan: z.boolean().default(false),
  /**
   * 1.81.0: the token saver's binary, instead of looking for it (an absolute path ending in `/rtk`). Checked like a
   * found one; when it fails the check, the runner uses none.
   */
  tokenSaverPath: z.string().regex(/^\/[^\0\n]*\/rtk$/, 'an absolute path to rtk').optional(),
  /**
   * 1.80.0: supervised approvals in code runs (docs/design/runner-supervised-approvals.md). A call Claude Code's rules
   * neither allow nor deny goes to the runner's supervisor (its written policy), then to core (a standing approval,
   * Yoda's AI for low-risk calls, then a person on the task page) while the agent waits. Off: such calls are refused,
   * as before 1.80.
   */
  supervise: z.boolean().default(true),
  /**
   * How long the agent waits for a person to answer one approval (minutes; never past the run's own time). 0: it never
   * waits for a person (only a standing approval or Yoda's AI can allow a call). 1.82.0: 15 by default (was 30): the
   * agent then carries on without the call, or stops for the answer (`await_approval`), and a later answer still counts.
   */
  approvalWaitMinutes: z.number().int().min(0).max(24 * 60).default(15),
  /**
   * 1.80.0: pull the checks' image when a code run starts, so `yoda-check` works at once and a pull failure (a missing
   * credential helper: retried without credentials) is said plainly. `false`: the engine pulls it on first use.
   */
  pullCheckImage: z.boolean().default(true),
  /** Claude Code `--allowedTools`: headless runs deny anything not allowed (MCP tools, Bash). */
  allowedTools: z.array(z.string().min(1)).default(DEFAULT_ALLOWED_TOOLS),
  /** Claude Code `--disallowedTools`: denied even when another rule would allow them. */
  disallowedTools: z.array(z.string().min(1)).default(DEFAULT_DISALLOWED_TOOLS),
  /** Before 1.117.0 `start` refused Codex unless this was true. Codex is supported now: the key is read and ignored. */
  allowExperimentalCodex: z.boolean().default(false),
  /**
   * 1.117.0: the runner's own Codex home (`CODEX_HOME`): Codex's login and sessions only. Codex runs a home's hooks.json
   * even with `--ignore-user-config`, so the runner never uses the user's ~/.codex: sign Codex in here once
   * (`CODEX_HOME=<this folder> codex login`, or an OPENAI_API_KEY / CODEX_API_KEY in the runner's environment). Default
   * `~/.config/yoda-runner/codex-home`.
   */
  codexHome: localPath.optional(),
  /** Appended to the executor's command line (e.g. `["--model", "sonnet"]`). */
  extraArgs: z.array(z.string()).default([]),
  /**
   * Commands an agent task may run when it allows commands (Claude Code rules, e.g. `"Bash(pnpm test:*)"`): the
   * Investigate preset runs tests this way. Empty: agent tasks read only.
   */
  agentExecTools: z.array(z.string().min(1)).default([]),
  /**
   * The runner's tool tags (§5.2): what agents can use on this machine, each with the commands it allows (Claude Code
   * rules), e.g. `{ "office": ["sandbox"], "python": ["Bash(python3:*)"] }` (office on the host is an arbitrary file write,
   * so the runner never writes host rules for it). Core offers a
   * task that needs tags (a pptx needs `office`, data analysis `python`) only to runners that report them all; the
   * agent of such a task may run the commands of the tags it needs.
   */
  agentTools: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'lowercase tag'), z.array(z.string().min(1))).default({}),
  /**
   * 1.99.0 (tool-detect.ts): the tags in `agentTools` the runner added itself because it found the machine can do
   * them (setup, `yoda-runner tools detect`, upgrade). Only these does a later detection take away again, and only
   * while their rules are exactly the ones it wrote; a tag set or changed by hand is never touched, and an auto tag the
   * owner deleted from `agentTools` goes to `agentToolsOff` (security review of PR #194, M1).
   */
  agentToolsAuto: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).default([]),
  /** 1.99.0: tags the owner opted out of (`--no-tool`, `yoda-runner tools disable`, deleting an auto tag): never added by detection. */
  agentToolsOff: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).default([]),
  /**
   * 1.99.0 (tool-sandbox.ts): the image a sandboxed tool tag (`"python": ["sandbox"]`) runs its commands in, per tag.
   * Defaults: `python` and `node` the checks' digest-pinned toolchain images; `office` (1.99.3) the release's own
   * image with LibreOffice, pandoc and Thai fonts, pinned by digest (office-image.ts; none in a runner built from
   * source). An owner's office image needs LibreOffice (soffice), pandoc and Thai fonts: detection converts with both.
   */
  /** 1.99.1 (re-review of PR #194, N2): the most a sandboxed tool tag's commands may write in a task's out/ (MB). */
  toolOutputMaxMb: z.number().int().min(10).max(100_000).default(1024),
  toolImages: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), z.string().min(1).max(300)).default({}),
  /**
   * Take agent tasks that write to a repository (phase 5: Write tests): the agent changes files in that repository only,
   * then the runner commits, pushes a `yoda/agent-*` branch and opens a merge request through core. Core also needs
   * the `agent-write` capability on this runner (set in the portal). Off by default.
   */
  agentWrite: z.boolean().default(false),
  /**
   * UI mockups (1.52, the `browser` tool tag): the container image the runner renders the agent's mockup pages in, with
   * Chromium for Playwright (the sandbox of the checks: `verifySandbox`, `verifyMemory`, `verifyCpus`; no network while
   * rendering). `mockupPlaywright`: the Playwright version installed into the run folder when the image has none
   * (`npm`, with the network only when `verifyInstallNetwork` allows it); match the image's version.
   */
  mockupImage: z.string().min(1).max(300).default(DEFAULT_MOCKUP_IMAGE),
  mockupPlaywright: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.49.1'),
  /**
   * 1.117.16: the background service installs new releases by itself when nothing runs (auto-update.ts), and how often
   * it looks, in hours. `YODA_RUNNER_AUTO_UPDATE` (1 or 0) overrides `autoUpdate`.
   */
  autoUpdate: z.boolean().default(true),
  autoUpdateHours: z.number().int().min(1).max(168).default(6),
  /**
   * 1.117.20: the background service adds the repositories linked to this runner's projects to `repos` by itself
   * (auto-repos.ts). `YODA_RUNNER_AUTO_REPOS` (1 or 0) overrides it. `autoReposOff`: repositories it never adds, keyed as
   * in `repos`.
   */
  autoRepos: z.boolean().default(true),
  autoReposOff: z.array(z.string().min(1)).default([]),
  /** Infra runners only: the credentials the collectors use (see `InfraConfig`). */
  infra: InfraConfig.optional(),
})
export type RunnerConfig = z.infer<typeof RunnerConfig>

export const defaultConfigPath = () => join(homedir(), '.config', 'yoda-runner', 'config.json')
/** Where an instance's SSH sealing key lives unless `infra.sshKeyFile` says otherwise. */
export const defaultSshKeyPath = (instance: string) => join(homedir(), '.config', 'yoda-runner', `infra-ssh-${instance}.key.json`)
export const DEFAULT_WORK_ROOT = '~/.local/share/yoda-runner'

/** Config errors name the field and the problem only: never a value (the token could be one). */
export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** An instance name: short, lower case, usable in a path. */
export const INSTANCE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/
/** Settings of one Yoda instance; everything else in the file is shared by all instances. */
const INSTANCE_KEYS = ['name', 'coreUrl', 'token', 'repos', 'maxConcurrent', 'pollSeconds', 'workRoot'] as const

/** One Yoda instance as the config file holds it (`coreUrl` and `token` may come from the environment instead). */
export type RawInstance = { name: string; coreUrl?: string; token?: string; repos?: Record<string, unknown>; maxConcurrent?: number; pollSeconds?: number; workRoot?: string }
/**
 * The config file (version 2): settings shared by every instance (executor, workRoot, tool lists, …), an optional
 * global `maxConcurrent` (tasks at once over all instances), and `instances`.
 */
export type RawFile = { version: 2; maxConcurrent?: number; instances: RawInstance[]; [key: string]: unknown }

/** A version 1 file: one instance at the top level (`coreUrl`, `token`, `repos`, …). */
export const isLegacyFile = (raw: Record<string, unknown>) => raw.version === undefined && !('instances' in raw)

/**
 * A version 1 file as version 2: its instance becomes `default`, keeping its workRoot (so its clones are reused) and
 * its maxConcurrent (no global cap: an instance added later gets its own slots).
 */
export function migrateLegacy(raw: Record<string, unknown>): RawFile {
  const { coreUrl, token, repos, maxConcurrent, pollSeconds, workRoot, ...shared } = raw
  const instance: Record<string, unknown> = { name: 'default', coreUrl, token, repos, maxConcurrent, pollSeconds, workRoot: workRoot ?? DEFAULT_WORK_ROOT }
  for (const k of Object.keys(instance)) if (instance[k] === undefined) delete instance[k]
  const out: Record<string, unknown> = { version: 2, ...shared }
  if (workRoot !== undefined) out.workRoot = workRoot
  out.instances = [instance]
  return out as RawFile
}

/** The config file as stored: `legacy` when it is version 1 (`file` is then its version 2 form). */
export type LoadedFile = { path: string; exists: boolean; legacy: boolean; file: RawFile }

/** An on/off environment variable: 1/true/yes/on or 0/false/no/off; anything else does not count. */
export function envSwitch(value: string | undefined): boolean | null {
  const v = (value ?? '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  return null
}

export const configPath = (env: NodeJS.ProcessEnv) => env.YODA_RUNNER_CONFIG || defaultConfigPath()

/**
 * Other yoda-runner config files this OS user can read (in the default config folder and next to the active file):
 * JSON files naming a core (`instances`, `coreUrl` or `token`). An SSH runner refuses to start SSH jobs while there
 * are any (security re-review M4/N6): another runner of this user could read the sealing key file. The check is of
 * files only; Codex or shell runs of this user are not seen, which is why the SSH runner gets its own OS user.
 */
export function otherRunnerConfigs(activePath: string, dirs: string[] = [dirname(defaultConfigPath()), dirname(activePath)]): string[] {
  const active = resolve(activePath)
  const found = new Set<string>()
  for (const dir of new Set(dirs.map((d) => resolve(d)))) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const path = join(dir, name)
      if (!name.endsWith('.json') || path === active) continue
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && ('instances' in raw || 'coreUrl' in raw || 'token' in raw)) found.add(path)
      } catch {
        // not a config file
      }
    }
  }
  return [...found].sort()
}

/** Reads the config file (`YODA_RUNNER_CONFIG` or `~/.config/yoda-runner/config.json`); a missing file is empty. */
export function readConfigFile(env: NodeJS.ProcessEnv = process.env): LoadedFile {
  const path = configPath(env)
  let text: string | undefined
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new ConfigError(`cannot read config file ${path}`)
  }
  if (text === undefined) return { path, exists: false, legacy: false, file: { version: 2, instances: [] } }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    // JSON.parse's message quotes the text around the error, which may be the token.
    throw new ConfigError(`config file ${path} is not valid JSON`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`config file ${path} must hold a JSON object`)
  const obj = raw as Record<string, unknown>
  if (isLegacyFile(obj)) return { path, exists: true, legacy: true, file: migrateLegacy(obj) }
  if (obj.version !== 2) throw new ConfigError(`config file ${path}: unknown version (this runner reads version 2)`)
  if (!Array.isArray(obj.instances)) throw new ConfigError(`config file ${path}: instances must be a list`)
  return { path, exists: true, legacy: false, file: obj as RawFile }
}

/** Writes the config file privately (directory 0700, file 0600), replacing it in one step. */
export function writeConfigFile(path: string, file: RawFile): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${basename(path)}.${process.pid}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

/**
 * 1.99.0 (security review of PR #194, L6): reads the file, changes it with `change` and writes it, under a lock file
 * beside it (`<file>.lock`, created exclusively; one older than a minute is a crashed writer's and is taken over), so
 * two commands that change it at once (`tools detect` and `instance add`) do not lose one's change. Gives up after
 * `waitMs` (it blocks the process meanwhile).
 */
export function updateConfigFile<T>(env: NodeJS.ProcessEnv, change: (file: RawFile, path: string) => T, waitMs = 10_000): T {
  const path = configPath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const lock = `${path}.lock`
  const until = Date.now() + waitMs
  let fd: number | null = null
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw new ConfigError(`cannot lock ${path}: ${(err as Error).message}`)
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { force: true })
      } catch {
        // gone meanwhile
      }
      if (Date.now() >= until) throw new ConfigError(`${path} is being changed by another yoda-runner command (${lock}); try again`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
  try {
    const loaded = readConfigFile(env)
    const out = change(loaded.file, loaded.path)
    writeConfigFile(loaded.path, loaded.file)
    return out
  } finally {
    closeSync(fd)
    rmSync(lock, { force: true })
  }
}

/**
 * Rewrites a version 1 config file as version 2, keeping the old one as `<file>.v1.bak` (0600). Returns a line to
 * show, or null when there was nothing to do. A file that cannot be written (a read-only mount) stays as it is:
 * it is migrated in memory each time.
 */
export function migrateConfigFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const loaded = readConfigFile(env)
  if (!loaded.legacy) return null
  try {
    copyFileSync(loaded.path, `${loaded.path}.v1.bak`)
    chmodSync(`${loaded.path}.v1.bak`, 0o600)
    writeConfigFile(loaded.path, loaded.file)
  } catch {
    return `yoda-runner: note: ${loaded.path} is a version 1 config and cannot be rewritten here; it is read as version 2 (instance "default")`
  }
  return `yoda-runner: moved ${loaded.path} to the multi-instance format (instance "default"); the old file is ${loaded.path}.v1.bak`
}

/** Every instance resolved to its full config, and the global cap on tasks at once. */
export type Resolved = { path: string; instances: RunnerConfig[]; maxConcurrent: number }

/**
 * Resolves the file to one config per instance. `YODA_CORE_URL` and `YODA_RUNNER_TOKEN` override the URL and token of
 * the only instance (or the one `YODA_RUNNER_INSTANCE` names; with no instance at all, they make one, "default").
 */
export function resolveConfig(env: NodeJS.ProcessEnv = process.env, loaded: LoadedFile = readConfigFile(env)): Resolved {
  const { path } = loaded
  const file = loaded.file
  const instances = file.instances.map((i) => ({ ...i }))
  if (env.YODA_CORE_URL || env.YODA_RUNNER_TOKEN) {
    const named = env.YODA_RUNNER_INSTANCE
    let target = named ? instances.find((i) => i.name === named) : instances.length === 1 ? instances[0] : undefined
    if (!target && instances.length === 0) {
      target = { name: named || 'default' }
      instances.push(target)
    }
    if (!target) {
      throw new ConfigError(
        named
          ? `YODA_RUNNER_INSTANCE names no instance in ${path}`
          : `YODA_CORE_URL / YODA_RUNNER_TOKEN: ${path} has several instances; set YODA_RUNNER_INSTANCE to the one they are for`,
      )
    }
    if (env.YODA_CORE_URL) target.coreUrl = env.YODA_CORE_URL
    if (env.YODA_RUNNER_TOKEN) target.token = env.YODA_RUNNER_TOKEN
  }
  const shared: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(file)) if (k !== 'version' && k !== 'instances' && k !== 'maxConcurrent' && k !== 'pollSeconds') shared[k] = v
  const sharedRoot = typeof file.workRoot === 'string' ? file.workRoot : DEFAULT_WORK_ROOT
  const seen = new Set<string>()
  const configs = instances.map((inst, n) => {
    const where = `instances[${n}]`
    if (!inst || typeof inst !== 'object' || typeof inst.name !== 'string' || !INSTANCE_NAME_RE.test(inst.name)) {
      throw new ConfigError(`invalid runner config (${path}): ${where}.name: lower-case letters, digits, ".", "_" or "-" (at most 40)`)
    }
    if (seen.has(inst.name)) throw new ConfigError(`invalid runner config (${path}): ${where}.name: "${inst.name}" is used twice`)
    seen.add(inst.name)
    const unknown = Object.keys(inst).filter((k) => !(INSTANCE_KEYS as readonly string[]).includes(k))
    if (unknown.length) throw new ConfigError(`invalid runner config (${path}): ${where}: unknown setting ${unknown.join(', ')}`)
    const parsed = RunnerConfig.safeParse({
      ...shared,
      pollSeconds: inst.pollSeconds ?? file.pollSeconds,
      ...inst,
      workRoot: inst.workRoot ?? join(sharedRoot, 'instances', inst.name),
    })
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
      throw new ConfigError(`invalid runner config (${path}): ${where} (${inst.name}): ${issues}`)
    }
    return parsed.data
  })
  // Security review of #205 (M4): the SSH sealing key opens a site's credentials. Agent runs of another instance in the
  // same process would share this OS user and its files: an SSH runner's config holds only that instance.
  const ssh = configs.find((c) => c.infra?.ssh)
  if (ssh && configs.length > 1) {
    throw new ConfigError(`invalid runner config (${path}): ${ssh.name}: infra.ssh needs a config file with this instance only (run other instances as another OS user)`)
  }
  const sum = configs.reduce((n, c) => n + c.maxConcurrent, 0)
  const cap = file.maxConcurrent
  if (cap !== undefined && !(Number.isInteger(cap) && cap >= 1 && cap <= 16)) {
    throw new ConfigError(`invalid runner config (${path}): maxConcurrent: a whole number from 1 to 16`)
  }
  return { path, instances: configs, maxConcurrent: Math.max(1, Math.min(cap ?? sum, sum || 1)) }
}

/**
 * The config of one instance: `name` (or `YODA_RUNNER_INSTANCE`), else the only one. A missing file is fine when env
 * supplies the URL and token.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, name?: string): RunnerConfig {
  const { path, instances } = resolveConfig(env)
  const want = name ?? env.YODA_RUNNER_INSTANCE
  if (want) {
    const found = instances.find((c) => c.name === want)
    if (!found) throw new ConfigError(`no instance "${want}" in ${path} (yoda-runner instance list)`)
    return found
  }
  if (instances.length === 1) return instances[0]!
  if (instances.length === 0) throw new ConfigError(`no Yoda instance configured in ${path}: run yoda-runner setup (or yoda-runner pair <url> <code>)`)
  throw new ConfigError(`${path} has several instances (${instances.map((c) => c.name).join(', ')}): choose one with --instance <name>`)
}

/** The token reduced to its prefix, for display. */
export const maskToken = (token: string) => (token.startsWith('yoda_rt_') ? 'yoda_rt_…' : '…')

/** The config as `config show` prints it: the token masked, credentials removed from clone URLs. */
export const maskedConfig = (cfg: RunnerConfig) => ({
  ...cfg,
  token: maskToken(cfg.token),
  repos: Object.fromEntries(
    Object.entries(cfg.repos).map(([path, r]) => [path, 'cloneUrl' in r ? { cloneUrl: scrub(r.cloneUrl) } : r]),
  ),
})

/** The config file as `config show` prints it: tokens masked, credentials removed from clone URLs. */
export function maskedFile(file: RawFile): RawFile {
  return {
    ...file,
    instances: file.instances.map((i) => ({
      ...i,
      ...(typeof i.token === 'string' ? { token: maskToken(i.token) } : {}),
      ...(i.repos && typeof i.repos === 'object'
        ? {
            repos: Object.fromEntries(
              Object.entries(i.repos).map(([path, r]) => [
                path,
                r && typeof r === 'object' && typeof (r as { cloneUrl?: unknown }).cloneUrl === 'string'
                  ? { ...r, cloneUrl: scrub((r as { cloneUrl: string }).cloneUrl) }
                  : r,
              ]),
            ),
          }
        : {}),
    })),
  }
}

const isLocalHost = (host: string) =>
  ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host) || host.endsWith('.localhost')

/** Risky settings worth a warning: bypassed permissions, or the token sent over plain http off this machine. */
export function configWarnings(cfg: RunnerConfig): string[] {
  const out: string[] = []
  if (cfg.permissionMode === 'bypassPermissions') {
    out.push('permissionMode is bypassPermissions: the agent runs any command without asking (use only in a sandbox)')
  }
  if (cfg.verify && cfg.verifySandbox === 'none') {
    out.push('verifySandbox is none: the checks run the agent\'s code on this machine with your files in reach (they run only if an admin allows it)')
  }
  const url = new URL(cfg.coreUrl)
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) {
    out.push(`coreUrl uses plain http to ${url.hostname}: the runner token is sent unencrypted (use https)`)
  }
  return out
}

const warned = new Set<string>()

/** Writes each config warning to stderr (or `write`) once per process. */
export function warnConfigOnce(cfg: RunnerConfig, write: (line: string) => void = (l) => process.stderr.write(l)): void {
  for (const w of configWarnings(cfg)) {
    if (warned.has(w)) continue
    warned.add(w)
    write(`yoda-runner: warning: ${w}\n`)
  }
}

/** Core's MCP endpoint: `<coreUrl>/mcp`, keeping any path prefix of coreUrl. */
export const mcpUrl = (cfg: Pick<RunnerConfig, 'coreUrl'>) => `${cfg.coreUrl.replace(/\/+$/, '')}/mcp`

/** The Claude Code MCP config for core's server. Holds the token: write it only to a private file. */
export const mcpConfig = (cfg: Pick<RunnerConfig, 'coreUrl' | 'token'>, extra: Record<string, McpServerEntry> = {}) => ({
  mcpServers: { ...extra, yoda: { type: 'http', url: mcpUrl(cfg), headers: { Authorization: `Bearer ${cfg.token}` } } },
})

/** Another MCP server of a run (1.80.0: the supervisor's permission prompt tool, a local program). */
export type McpServerEntry = { type: 'stdio'; command: string; args: string[] }

/**
 * Writes the MCP config to `<private temp dir>/mcp.json` (dir 0700, file 0600) and returns its path. Remove it
 * with `removeMcpConfigFile` (or use `withMcpConfigFile`) as soon as the run ends.
 */
export function mcpConfigFile(cfg: Pick<RunnerConfig, 'coreUrl' | 'token'>, extra: Record<string, McpServerEntry> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'yoda-runner-mcp-'))
  chmodSync(dir, 0o700)
  const path = join(dir, 'mcp.json')
  try {
    writeFileSync(path, JSON.stringify(mcpConfig(cfg, extra)), { mode: 0o600, flag: 'wx' })
    chmodSync(path, 0o600)
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
  return path
}

/** Deletes a file made by `mcpConfigFile`, with its private dir. */
export function removeMcpConfigFile(path: string): void {
  rmSync(path, { force: true })
  const dir = dirname(path)
  if (basename(dir).startsWith('yoda-runner-mcp-')) rmSync(dir, { recursive: true, force: true })
}

/** Runs `fn` with a fresh MCP config file that is deleted afterwards, even when `fn` throws. */
export async function withMcpConfigFile<T>(cfg: Pick<RunnerConfig, 'coreUrl' | 'token'>, fn: (path: string) => Promise<T>, extra: Record<string, McpServerEntry> = {}): Promise<T> {
  const path = mcpConfigFile(cfg, extra)
  try {
    return await fn(path)
  } finally {
    removeMcpConfigFile(path)
  }
}
