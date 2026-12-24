import { spawn } from 'node:child_process'

export type ProcessResult = {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** `timedOut` because it printed nothing for `idle.ms`, not because `timeoutMs` passed. */
  idle?: boolean
  aborted: boolean
  /** The command could not be started (e.g. `ENOENT`: not installed or not on PATH); null when it ran. */
  spawnError: string | null
}

const MAX_OUTPUT = 16 * 1024 * 1024
/** The longest stdout line handed to `onStdoutLine` (a final result is far smaller). */
const MAX_LINE = 4 * 1024 * 1024

function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig)
  } catch {
    // Already gone.
  }
}

/** How often a run's quiet time is counted, at most. */
const IDLE_TICK_MS = 15_000

/**
 * Runs `cmd` in its own process group (detached), writing `stdin` to it. On timeout, silence (`idle`) or abort the whole group
 * gets SIGTERM, then SIGKILL after `killGraceMs`. When the main process exits, leftover processes in its group
 * are terminated too. POSIX only.
 */
export function runProcess(
  cmd: string,
  args: string[],
  opts: {
    cwd: string
    env: NodeJS.ProcessEnv
    stdin: string
    /** The longest it may run, whatever it does. */
    timeoutMs: number
    /**
     * Also stop it after `ms` without output (stdout or stderr). `busy` is asked while it is quiet: true counts as
     * output (it waits for a person, or works in a way that prints nothing).
     */
    idle?: { ms: number; busy?: () => boolean }
    signal?: AbortSignal
    killGraceMs?: number
    /** Each complete stdout line as it arrives (an event stream); errors it throws are ignored. */
    onStdoutLine?: (line: string) => void
    /** Past the 16 MB cap, keep the newest output instead of the oldest (line-oriented output read from the end). */
    keepStdoutTail?: boolean
  },
): Promise<ProcessResult> {
  const grace = opts.killGraceMs ?? 5000
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let idle = false
    let aborted = false
    let killTimer: NodeJS.Timeout | undefined
    let settled = false
    let spawnError: string | null = null

    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const pid = child.pid

    const terminate = () => {
      if (!pid) return
      killGroup(pid, 'SIGTERM')
      killTimer ??= setTimeout(() => killGroup(pid, 'SIGKILL'), grace)
      killTimer.unref()
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, opts.timeoutMs)
    // Quiet time is counted in ticks, not by the clock: a machine that slept wakes to one tick, not to a passed limit.
    let quietMs = 0
    const tick = opts.idle ? Math.max(10, Math.min(IDLE_TICK_MS, Math.ceil(opts.idle.ms / 10))) : 0
    const idleTimer = opts.idle
      ? setInterval(() => {
          if (timedOut || aborted) return
          quietMs = opts.idle!.busy?.() ? 0 : quietMs + tick
          if (quietMs < opts.idle!.ms) return
          timedOut = true
          idle = true
          terminate()
        }, tick)
      : undefined
    const onAbort = () => {
      aborted = true
      terminate()
    }
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })

    let partial = ''
    const emitLine = (line: string) => {
      try {
        opts.onStdoutLine?.(line)
      } catch {
        // A listener's failure never affects the run.
      }
    }
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      if (partial) emitLine(partial)
      partial = ''
      clearTimeout(timer)
      clearInterval(idleTimer)
      if (killTimer) clearTimeout(killTimer)
      opts.signal?.removeEventListener('abort', onAbort)
      if (opts.keepStdoutTail && stdout.length > MAX_OUTPUT) stdout = stdout.slice(-MAX_OUTPUT)
      resolve({ code, signal, stdout, stderr, timedOut, ...(idle ? { idle } : {}), aborted, spawnError })
    }

    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      quietMs = 0
      if (opts.keepStdoutTail) {
        stdout += d
        if (stdout.length > MAX_OUTPUT * 2) stdout = stdout.slice(-MAX_OUTPUT)
      } else if (stdout.length < MAX_OUTPUT) stdout += d
      if (!opts.onStdoutLine) return
      const parts = (partial + d).split('\n')
      partial = parts.pop() ?? ''
      // One line longer than the cap is not an event worth reading whole: keep its start only.
      if (partial.length > MAX_LINE) partial = partial.slice(0, MAX_LINE)
      for (const line of parts) emitLine(line)
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      quietMs = 0
      stderr = (stderr + d).slice(-64 * 1024)
    })
    child.stdin.on('error', () => undefined) // the child may exit without reading
    child.stdin.end(opts.stdin)
    child.on('error', (err: NodeJS.ErrnoException) => {
      stderr += String(err.message)
      if (!pid) spawnError = err.code ?? 'spawn_failed'
      finish(null, null)
    })
    // The leader exiting does not end its group: stop whatever it left running, so 'close' can follow.
    child.on('exit', () => {
      if (pid) killGroup(pid, 'SIGTERM')
    })
    child.on('close', (code, signal) => finish(code, signal))
  })
}
