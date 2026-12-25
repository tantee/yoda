import { existsSync } from 'node:fs'
import { chmod, readdir, rm } from 'node:fs/promises'
import { delimiter, isAbsolute, sep } from 'node:path'
import { TOKEN_SAVERS, type PinnedTokenSaver, type RunUsage } from '@yoda/shared'
import type { SessionListener } from '../session.js'
import { canon } from '../supervisor.js'

export type ExecutorInput = {
  /** The worktree the agent works in (its cwd). */
  dir: string
  prompt: string
  /** Claude Code MCP config file (see `mcpConfigFile`); executors that configure MCP otherwise ignore it. */
  mcpConfigPath: string
  /** The longest the agent may work: the whole process tree is killed and the result is `ok: false`. */
  timeoutMs: number
  /** The same after this long without a sign of work (output, or a tool call at the gate). Not set: `timeoutMs` only. */
  idleMs?: number
  /** The agent waits for something that is not its own (an approval by a person): that time is not idle. */
  waiting?: () => boolean
  signal?: AbortSignal
  /**
   * An agent task (read-only, report out): the executor uses the read-only agent profile instead of the code
   * profile; `exec` adds the runner's `agentExecTools` (commands the agent may run).
   */
  /** `knowledge`: the task hands back knowledge (core 1.21+ `refresh`): the yoda knowledge tools are allowed. */
  /**
   * `files`: the task hands back files (written in `out/`) or reads a meeting or input files: the yoda file tools are
   * allowed, and writes under `out/` only. `toolRules`: the commands of the tool tags the task needs (`agentTools`).
   */
  agent?: {
    exec: boolean
    web?: boolean
    knowledge?: boolean
    files?: boolean
    toolRules?: string[]
    /** 1.99.0: folders first on the agent's PATH (the sandboxed tool tags' `yoda-check`, tool-sandbox.ts). */
    pathDirs?: string[]
    /** 1.99.1: the tool sandbox's gate (tool-sandbox.ts), the agent's one PreToolUse hook for Bash. */
    gate?: string
    /** A write task (phase 5): the folder (relative to the cwd) of the one repository the agent may change. */
    write?: string | null
    /** An infra change task (core 1.29+): the agent may record its plan (`propose_infra_change`). */
    infraChange?: boolean
    /** A UI mockup (1.52): the agent writes its pages in mock/ as well as out/. */
    mockup?: boolean
    /** 1.122.2: the run's checkouts (folders of the cwd): the agent's read-only git works in these and nowhere else. */
    repoDirs?: string[]
  }
  /**
   * Folders outside `dir` the agent uses (a workflow step's `in/` with its files, and `out/` for a filled template):
   * Claude Code gets each with `--add-dir`; Codex may write the `writable` ones (it reads anywhere already).
   */
  extraDirs?: { path: string; writable: boolean }[]
  /**
   * 1.70.0: a code run: more Claude Code rules it may use besides `allowedTools` (the git commands to commit, and the
   * repository's build and test commands unless `codeBuildTools` is off).
   */
  code?: {
    allow: string[]
    /** 1.79.0: folders put first on the agent's PATH (the run's `yoda-check`, check-tool.ts). */
    pathDirs?: string[]
    /**
     * 1.80.0: the run's supervisor (supervisor.ts): Claude Code asks this MCP tool (in the run's MCP config) about a
     * call its rules neither allow nor deny, and waits for the answer.
     */
    supervisor?: {
      tool: string
      server: string
      /** 1.117.0: the supervisor's socket: the gate of Codex and OpenCode asks it directly (gate.ts). */
      socket?: string
      /**
       * 1.87.0: the supervisor's PreToolUse hook (PRE_TOOL_HOOK_SOURCE) outside auto mode, on Bash, Read and Grep: a
       * .env file is read through its masked copy (and with a token saver, allowed calls go through it).
       */
      hook?: string
    }
    /**
     * 1.81.0: the token saver the runner pinned (token-saver.ts), with a supervisor only: the agent's bare name finds
     * it, its variables are set (no telemetry, its savings in `db`), and `hook` (the supervisor's PreToolUse hook)
     * is the one hook in the agent's isolated settings, which puts the calls the policy allows through it.
     */
    tokenSaver?: { name: PinnedTokenSaver['name']; path: string; db: string; hook?: string }
    /**
     * 1.82.0: the runner's git broker (git-broker.ts): the git guard sends the agent's fetch, pull and push of its task
     * branch there, and `git push` is no longer denied outright.
     */
    gitBroker?: { socket: string; branch: string; defaultBranch: string }
    /**
     * 1.82.0: run in Claude Code auto mode, with the supervisor's gate (`hook`, AUTO_GATE_HOOK_SOURCE) as the
     * PreToolUse hook on every tool: Yoda's rules first, every escalation to the supervisor; the classifier only
     * for Yoda's own tools and Claude Code's bookkeeping.
     */
    autoMode?: { hook: string }
  }
  /**
   * 1.83.0: the run's agent baseline (baseline.ts): Claude Code arguments that load it (`--append-system-prompt-file`,
   * `--plugin-dir`) and its read-only cache folder. Only with isolated settings; other executors ignore it.
   */
  baseline?: { args: string[]; dir: string }
  /** The agent's steps as they happen (the task page's session view); executors without a stream ignore it. */
  onSession?: SessionListener
  /**
   * The agent session (a UUID; the runner uses the run id). `resume: false` starts it under that id, `resume:
   * true` continues it (`prompt` is then the message that continues it). Executors that cannot resume ignore it.
   */
  session?: { id: string; resume: boolean }
}

export type ExecutorResult = {
  ok: boolean
  summary: string
  /** The agent asked a person (`ask_human`) and stopped: no push, no submit. */
  needsHuman: boolean
  /** A failed protection check ends the whole run, even on a verification retry. Safe to show in Core without local paths. */
  protectionFailure?: string
  usage?: RunUsage
  /** The executor could not be started (binary missing): nothing ran, and no run on this machine can. */
  notStarted?: boolean
  /**
   * The agent stopped on a network or API error (connection lost, API overloaded or down), not on its work: the
   * runner waits for the network and resumes the session (`session.resume`) instead of failing the run.
   */
  retryable?: boolean
  /** A resume found no such session (the agent's transcript is gone): the run cannot be continued here. */
  sessionLost?: boolean
  /** 1.82.0: the permission mode the agent's session ran in, as Claude Code reported it (`auto` when auto mode took). */
  permissionMode?: string
  /** 1.70.0: tool calls the permission policy refused the agent (a Bash command, or a tool's name). */
  denied?: string[]
}

export type Executor = { name: string; run(input: ExecutorInput): Promise<ExecutorResult> }

export type ExecutorOptions = {
  /** The child's environment (default `process.env`); runner secrets are removed from it. */
  env?: NodeJS.ProcessEnv
  /** Time between SIGTERM and SIGKILL when the tree is killed (default 5 s). */
  killGraceMs?: number
  /**
   * Tests only: let a Codex run keep its own folder under a temp folder (a test's work root is one). A runner never
   * sets it: Codex's sandbox lets the agent's commands write there, hook included (security review of PR #236, L4).
   */
  allowRunDirInTemp?: boolean
}

/** The agent's final message starts with this line when it called `ask_human` (see prompt.ts). */
export const ASKED_HUMAN_MARKER = 'ASKED_HUMAN'

/** Splits the marker off a final message. */
export function readMarker(message: string): { needsHuman: boolean; summary: string } {
  const text = message.trim()
  if (text === ASKED_HUMAN_MARKER || text.startsWith(`${ASKED_HUMAN_MARKER}\n`) || text.startsWith(`${ASKED_HUMAN_MARKER} `)) {
    return { needsHuman: true, summary: text.slice(ASKED_HUMAN_MARKER.length).trim() }
  }
  return { needsHuman: false, summary: text }
}

/**
 * The child env without the runner's own secrets: the agent gets MCP access only through its config, and the
 * git push credentials of the server image (`YODA_GIT_USERNAME` / `YODA_GIT_PASSWORD`) stay with the runner.
 */
export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env }
  delete out.YODA_RUNNER_TOKEN
  delete out.YODA_RUNNER_CONFIG
  delete out.YODA_GIT_USERNAME
  delete out.YODA_GIT_PASSWORD
  return out
}

/** Variables that would let an agent's git (or a script it wrote) reach the owner's credentials. */
const AGENT_CREDENTIAL_ENV = /^(SSH_AUTH_SOCK|SSH_AGENT_PID|SSH_ASKPASS|SSH_ASKPASS_REQUIRE|GIT_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_SSH_VARIANT|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM)|GIT_CREDENTIAL_[A-Z_]+|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GITLAB_TOKEN|GL_TOKEN|GITLAB_PRIVATE_TOKEN|CI_JOB_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN)$/

/**
 * Other secrets by name (1.70.0, security review B1): tokens, passwords, API and access keys. Claude Code's own
 * credentials stay (`ANTHROPIC_*`, `CLAUDE_*`, Codex's `OPENAI_*`, and the cloud provider's when Claude Code uses Bedrock or Vertex).
 */
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|(^|_)AUTH(_|$))/i
/** Never secrets, though their names look so (security re-review N2): git's commit identity, X11's cookie file path. */
const NOT_SECRET_ENV = /^(GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)|XAUTHORITY)$/
/** 1.117.0: OpenCode reaches many providers: their usual key variables stay for it (never for a code run's own commands: see opencode.ts). */
const OPENCODE_PROVIDER_ENV = /^(ANTHROPIC|OPENAI|OPENROUTER|GEMINI|GOOGLE_GENERATIVE_AI|GROQ|MISTRAL|DEEPSEEK|XAI|TOGETHER|FIREWORKS|CEREBRAS|AZURE|GITHUB_COPILOT)_/
const keepForExecutor = (k: string, env: NodeJS.ProcessEnv, executor: AgentEnvKind): boolean =>
  (executor === 'codex' ? /^(OPENAI|CODEX)_/ : executor === 'opencode' ? OPENCODE_PROVIDER_ENV : /^(ANTHROPIC|CLAUDE)_/).test(k) ||
  (!!env.CLAUDE_CODE_USE_BEDROCK && /^AWS_/.test(k)) ||
  (!!env.CLAUDE_CODE_USE_VERTEX && /^(GOOGLE|GCLOUD|CLOUD_ML|VERTEX)_/.test(k))

/**
 * Git settings an agent's git (and anything it runs) gets, above every config file (`GIT_CONFIG_*`): no credential
 * helper, askpass or ssh; no hooks, fsmonitor or signing program (each runs a command a config file could name); and
 * a push URL that goes nowhere: the runner pushes, with its own environment.
 */
export const AGENT_GIT_CONFIG: readonly (readonly [string, string])[] = [
  ['credential.helper', ''],
  ['core.askPass', 'false'],
  ['core.sshCommand', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  // 1.80.0 (security review B1): a bare repository only when named, no pager or editor program.
  ['safe.bareRepository', 'explicit'],
  ['core.pager', 'cat'],
  ['core.editor', 'false'],
  ['commit.gpgSign', 'false'],
  ['tag.gpgSign', 'false'],
  ['remote.origin.pushurl', 'file:///dev/null/yoda-runner-pushes'],
]

/**
 * The environment of an agent (and every command it runs): an agent task's, and since 1.70.0 a code run's too
 * (security review B1: its build and test commands run code the agent may have changed). `childEnv`, without the
 * owner's SSH agent, askpass programs, credential variables, code-host tokens and other secrets by name, with git
 * told to use no credential helper, askpass, ssh, hooks or fsmonitor and to push nowhere (`AGENT_GIT_CONFIG`). The
 * runner pushes with its own environment. A script the agent wrote can still undo this (it runs as the runner's user,
 * so it can read files such as an unencrypted SSH key), which is why the code host must protect its branches
 * (operations guide, section 8) and why `codeBuildTools` gives build commands only where an admin allows code to run
 * without a sandbox.
 */
/** Variables that choose a program another one runs, or the shell's options (security review of PR #191, M2). */
const AGENT_PROGRAM_ENV = /(PAGER|EDITOR)$|^(VISUAL|LESSOPEN|LESSCLOSE|LESSKEY|LESSKEYIN|LESSKEY_CONTENT|LESS|MANOPT|RIPGREP_CONFIG_PATH|BROWSER|SHELLOPTS|BASHOPTS|BASH_XTRACEFD|GIT_EXTERNAL_DIFF|GIT_SSH|GIT_SSH_COMMAND|GIT_SSH_VARIANT|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|GIT_ASKPASS|SSH_ASKPASS|VIMINIT|EXINIT|MYVIMRC|PSQLRC|INPUTRC|XDG_CONFIG_HOME|XDG_CONFIG_DIRS|XDG_DATA_HOME|XDG_DATA_DIRS|ZDOTDIR|GCONV_PATH|LOCPATH|NLSPATH)$/

export type AgentEnvKind = 'claude' | 'codex' | 'opencode'
export function agentEnv(env: NodeJS.ProcessEnv, executor: AgentEnvKind = 'claude'): NodeJS.ProcessEnv {
  const out = childEnv(env)
  for (const k of Object.keys(out)) if (AGENT_CREDENTIAL_ENV.test(k) || (SECRET_ENV.test(k) && !NOT_SECRET_ENV.test(k) && !keepForExecutor(k, env, executor))) delete out[k]
  out.GIT_CONFIG_COUNT = String(AGENT_GIT_CONFIG.length)
  AGENT_GIT_CONFIG.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k
    out[`GIT_CONFIG_VALUE_${i}`] = v
  })
  out.GIT_TERMINAL_PROMPT = '0'
  // 1.80.0 (security review M5, B2, B4): nothing runs before or around each of the agent's commands (BASH_ENV, ENV,
  // CLAUDE_CODE_SHELL_PREFIX), its commands run in bash (the shell the supervisor's reader models, not zsh with its
  // glob qualifiers and =command), and Claude Code returns to the worktree after each one, where the supervisor
  // resolves every path from.
  // Security review of PR #188 (L2): and CDPATH, which would send `cd name` elsewhere than the folder the policy judges.
  for (const k of ['BASH_ENV', 'ENV', 'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_ENV_FILE', 'PROMPT_COMMAND', 'CDPATH']) delete out[k]
  for (const k of Object.keys(out)) if (k.startsWith('BASH_FUNC_')) delete out[k]
  // Security review of PR #191 (M2): no variable picks a program another one runs (a pager, an editor, less's input
  // filter, ripgrep's config, git's ssh or diff program) or changes how the shell runs (SHELLOPTS, BASH_XTRACEFD);
  // pagers print as cat. Core sends a line that sets one to a person.
  for (const k of Object.keys(out)) if (AGENT_PROGRAM_ENV.test(k)) delete out[k]
  out.PAGER = 'cat'
  out.MANPAGER = 'cat'
  out.GIT_PAGER = 'cat'
  // 1.81.0: a token saver's own variables (an owner's RTK_TRUST_PROJECT_FILTERS would apply filters the agent wrote);
  // the runner sets the ones it wants for its pinned saver (token-saver.ts).
  for (const spec of Object.values(TOKEN_SAVERS)) for (const k of Object.keys(out)) if (k.startsWith(spec.envPrefix)) delete out[k]
  if (existsSync('/bin/bash')) {
    out.SHELL = '/bin/bash'
    out.CLAUDE_CODE_SHELL = '/bin/bash'
  }
  out.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = '1'
  // Security review of PR #169, S5: the shell sorts a glob's matches by the locale's collation; byte order is the
  // supervisor's (expandGlob). LC_ALL would override it, so it goes. Re-review N4: what LC_ALL set (UTF-8 text, a
  // host's language) stays, category by category: only the collation changes.
  const all = out.LC_ALL
  delete out.LC_ALL
  if (all) {
    out.LANG = all
    for (const k of ['LC_CTYPE', 'LC_NUMERIC', 'LC_TIME', 'LC_MONETARY', 'LC_MESSAGES']) out[k] = all
  }
  out.LC_COLLATE = 'C'
  if (out.PATH !== undefined) out.PATH = agentPath(out.PATH)
  return out
}

/**
 * Security re-review 2, R4: the agent's PATH holds only absolute folders outside the run's folders. A relative entry
 * (`.`, `bin`, `node_modules/.bin`), an empty one (the current folder) or one inside the worktree would let a bare
 * name such as `cat` or `rtk` find a program the agent wrote.
 */
export function agentPath(path: string, folders: string[] = []): string {
  // Security re-review 3, S1: both sides by the supervisor's `canon`, links followed whether or not the path exists yet
  // (`/var/…` and `/private/var/…` on macOS; a `node_modules/.bin` the agent could still create is inside).
  const real = (p: string) => canon(p)
  const roots = folders.map(real)
  return path
    .split(delimiter)
    .filter((d) => d && isAbsolute(d))
    .filter((d) => {
      const c = real(d)
      return !roots.some((r) => r === '/' || c === r || c.startsWith(r + sep))
    })
    .join(delimiter)
}

/** The result when the executor's command could not be started (`spawnError` from `runProcess`). */
export const notStarted = (cmd: string, code: string): ExecutorResult => ({
  ok: false,
  summary: `${cmd} could not be started (${code}): is it installed and on the runner's PATH?`,
  needsHuman: false,
  notStarted: true,
})

/** Why an agent was stopped for time, for its summary. */
export const timedOutText = (cmd: string, p: { idle?: boolean }, input: Pick<ExecutorInput, 'timeoutMs' | 'idleMs'>): string =>
  p.idle ? `${cmd} timed out: no output for ${Math.round((input.idleMs ?? 0) / 60_000)} min` : `${cmd} timed out after ${Math.round(input.timeoutMs / 60_000)} min`

/**
 * The idle limit of an agent's process. `calls` counts the tool calls its gate judged: a subagent's work shows there
 * and not always on stdout.
 */
export function idleLimit(input: Pick<ExecutorInput, 'idleMs' | 'waiting'>, calls?: () => number): { idle?: { ms: number; busy: () => boolean } } {
  if (!input.idleMs) return {}
  let seen = calls?.() ?? 0
  return {
    idle: {
      ms: input.idleMs,
      busy: () => {
        const now = calls?.() ?? 0
        const moved = now !== seen
        seen = now
        return moved || !!input.waiting?.()
      },
    },
  }
}

/** The tail of a process's stderr for an error summary. */
export const tail = (s: string, n = 500) => (s.length > n ? `…${s.slice(-n)}` : s).trim()

/** Removes a folder the runner made, read-only parts included (a copied baseline is 0400/0500). */
export async function rmTree(dir: string): Promise<void> {
  const open = async (d: string): Promise<void> => {
    await chmod(d, 0o700).catch(() => undefined)
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) await open(`${d}/${e.name}`)
  }
  await open(dir)
  await rm(dir, { recursive: true, force: true })
}
