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
  }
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

/** The result when the executor's command could not be started (`spawnError` from `runProcess`). */
export const notStarted = (cmd: string, code: string): ExecutorResult => ({
  ok: false,
  summary: `${cmd} could not be started (${code}): is it installed and on the runner's PATH?`,
  needsHuman: false,
  notStarted: true,
})

/** The tail of a process's stderr for an error summary. */
export const tail = (s: string, n = 500) => (s.length > n ? `…${s.slice(-n)}` : s).trim()
