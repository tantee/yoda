import type { RunUsage } from '@yoda/shared'
import type { SessionListener } from '../session.js'

export type ExecutorInput = {
  /** The worktree the agent works in (its cwd). */
  dir: string
  prompt: string
  /** Claude Code MCP config file (see `mcpConfigFile`); executors that configure MCP otherwise ignore it. */
  mcpConfigPath: string
  /** Hard timeout: the whole process tree is killed and the result is `ok: false`. */
  timeoutMs: number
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
    /** A write task (phase 5): the folder (relative to the cwd) of the one repository the agent may change. */
    write?: string | null
    /** An infra change task (core 1.29+): the agent may record its plan (`propose_infra_change`). */
    infraChange?: boolean
    /** A UI mockup (1.52): the agent writes its pages in mock/ as well as out/. */
    mockup?: boolean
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
  code?: { allow: string[] }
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
  /** 1.70.0: tool calls the permission policy refused the agent (a Bash command, or a tool's name). */
  denied?: string[]
}

export type Executor = { name: string; run(input: ExecutorInput): Promise<ExecutorResult> }

export type ExecutorOptions = {
  /** The child's environment (default `process.env`); runner secrets are removed from it. */
  env?: NodeJS.ProcessEnv
  /** Time between SIGTERM and SIGKILL when the tree is killed (default 5 s). */
  killGraceMs?: number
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
 * The environment of an agent task's agent (and every command it runs): `childEnv`, without the owner's SSH agent,
 * askpass programs, credential variables and code-host tokens, and with git told to use no credential helper, no
 * askpass and no ssh (`GIT_CONFIG_*`, the highest-priority config). An agent task never pushes: the runner does, with
 * its own environment. A script the agent wrote can still undo this (it runs as the runner's user), which is why the
 * code host must protect its branches (operations guide, section 8).
 */
export function agentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = childEnv(env)
  for (const k of Object.keys(out)) if (AGENT_CREDENTIAL_ENV.test(k)) delete out[k]
  const config: [string, string][] = [
    ['credential.helper', ''],
    ['core.askPass', 'false'],
    ['core.sshCommand', 'false'],
    ['core.hooksPath', '/dev/null'],
  ]
  out.GIT_CONFIG_COUNT = String(config.length)
  config.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k
    out[`GIT_CONFIG_VALUE_${i}`] = v
  })
  out.GIT_TERMINAL_PROMPT = '0'
  return out
}

/** The result when the executor's command could not be started (`spawnError` from `runProcess`). */
export const notStarted = (cmd: string, code: string): ExecutorResult => ({
  ok: false,
  summary: `${cmd} could not be started (${code}): is it installed and on the runner's PATH?`,
  needsHuman: false,
  notStarted: true,
})

/** The tail of a process's stderr for an error summary. */
export const tail = (s: string, n = 500) => (s.length > n ? `…${s.slice(-n)}` : s).trim()
