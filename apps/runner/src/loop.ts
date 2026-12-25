import type { AvailableTask, MyRun } from '@yoda/shared'
import { McpToolError } from './core.js'
import { advertisedTools } from './tool-sandbox.js'
import { shortError, workTask, type WorkDeps, type WorkResult } from './work.js'
import { sweepKept } from './kept.js'
import { restoreAllVaults, vaultRoot } from './env-vault.js'
import { setupScanTick } from './setup-scan.js'
import { REPO_SYNC_MS, type RepoSync } from './auto-repos.js'

export type LoopDeps = Omit<WorkDeps, 'signal'> & {
  /** Aborted on SIGINT / SIGTERM (see `stopOnSignals`): polling stops and running work is released. */
  signal?: AbortSignal
  /** Waits between polls (tests replace it); resolves early when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Clock for the skip list (tests replace it). */
  now?: () => number
  /** Adds newly linked repositories to `cfg.repos` (auto-repos.ts), beside the first poll and then every `REPO_SYNC_MS`. */
  syncRepos?: RepoSync
  /** Task slots shared with the other instances' loops (the global `maxConcurrent`); none: no global cap. */
  slots?: Slots
}

/** A counting semaphore without waiting: a loop takes a slot before each claim and gives it back when the work ends. */
export class Slots {
  private used = 0
  private others = 0
  private held = false
  private waiting: (() => void) | null = null
  constructor(readonly max: number) {}
  get free(): number {
    return this.held ? 0 : this.max - this.used
  }
  /** Tasks and other work (an infra runner's round) going on now. */
  get busy(): number {
    return this.used + this.others
  }
  get isHeld(): boolean {
    return this.held
  }
  /** Someone waits for all work to end (`hold`): work of several steps stops after the one it is at. */
  get isWanted(): boolean {
    return this.waiting !== null
  }
  tryTake(): boolean {
    if (this.held || this.used >= this.max) return false
    this.used++
    return true
  }
  give(): void {
    if (this.used > 0) this.used--
    this.freed()
  }
  /** Work that takes no task slot but must not be cut off by an update; false: held, do not start it. */
  enter(): boolean {
    if (this.held) return false
    this.others++
    return true
  }
  leave(): void {
    if (this.others > 0) this.others--
    this.freed()
  }
  /**
   * Waits until nothing runs, then keeps every slot in the same step, so nothing can start in between (auto-update.ts).
   * A claim takes its slot before it asks core, so a claim on its way counts as running. False: `signal` aborted first.
   */
  hold(signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        this.waiting = null
        signal?.removeEventListener('abort', onAbort)
        this.held = ok
        resolve(ok)
      }
      const onAbort = () => done(false)
      if (signal?.aborted) return done(false)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiting = () => done(true)
      this.freed()
    })
  }
  release(): void {
    this.held = false
  }
  private freed(): void {
    if (this.busy === 0) this.waiting?.()
  }
}

/** Claim refusals that pass with time or an admin's action: wait for the next poll. */
const WAIT = new Set(['outside_hours', 'runner_paused', 'all_runners_paused', 'at_capacity'])
/** Refusals after which polling cannot succeed: exit (code 1). */
const FATAL = new Set(['runner_revoked'])

export const EXIT_PERSONAL_UNATTENDED = 2
/** This machine cannot work any task until fixed (e.g. the executor is not installed). */
export const EXIT_ENVIRONMENT = 3
/** A task this runner gave back (failed, or this machine could not work it) is not claimed again for this long. */
export const SKIP_MS = 10 * 60_000
/** D9: how often the loop checks its kept worktrees with core (and its disk cap). */
export const SWEEP_MS = 30 * 60_000
/** The runner is on demand in the portal: it may not poll the queue. */
export const EXIT_ON_DEMAND = 2

const ON_DEMAND_MESSAGE =
  'this runner is set to on demand in the portal, so it may not poll for tasks. Use `yoda-runner work <taskId>`, ' +
  'or set the runner to unattended in the portal.'

const PERSONAL_MESSAGE =
  'this runner uses a personal subscription, which may not work tasks unattended. Use `yoda-runner work <taskId>` ' +
  'on demand, or ask an admin to allow personal subscriptions unattended (after checking the provider terms).'

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })

/** Aborts `controller` on SIGINT / SIGTERM. Returns a function that removes the handlers. */
export function stopOnSignals(
  controller: AbortController,
  proc: Pick<NodeJS.EventEmitter, 'on' | 'off'> = process,
): () => void {
  const onSignal = () => controller.abort()
  proc.on('SIGINT', onSignal)
  proc.on('SIGTERM', onSignal)
  return () => {
    proc.off('SIGINT', onSignal)
    proc.off('SIGTERM', onSignal)
  }
}

/**
 * Unattended mode. Each poll lists available tasks and claims and works up to `cfg.maxConcurrent` at once; core's
 * `at_capacity` refusal is the source of truth for the runner's real limit. A task whose run failed or that this
 * machine could not work is skipped for `SKIP_MS`. Returns the exit code: 0 when stopped (or after one poll with
 * `once`, once its work is done), 2 for `personal_unattended_not_allowed` or an on-demand runner
 * (`on_demand_runner`), 3 when this machine cannot work tasks (a fatal `EnvironmentError`, e.g. the executor is
 * not installed), 1 for a revoked runner or a rejected token.
 */
export async function startLoop(deps: LoopDeps, opts: { once?: boolean } = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => void process.stderr.write(`${l}\n`))
  const sleep = deps.sleep ?? defaultSleep
  const signal = deps.signal
  const now = deps.now ?? Date.now
  const active = new Set<Promise<WorkResult | void>>()
  const max = deps.cfg.maxConcurrent
  /** Task id → when it may be claimed again (in-process only). */
  const skipUntil = new Map<string, number>()
  /** Set when a run hit a fatal environment error: no more claims, and the loop exits with code 3. */
  const fatal = new AbortController()
  const sleepSignal = signal ? AbortSignal.any([signal, fatal.signal]) : fatal.signal
  let exit = 0

  // The owner's decision on the re-review of PR #170: real .env files a crash or a kill left in the vault, put back
  // before any run starts.
  const restored = restoreAllVaults(vaultRoot(deps.cfg.workRoot), log)
  if (restored) log(`yoda-runner: put back ${restored} real .env file(s) an earlier run left masked`)

  const slots = deps.slots
  const startWork = (
    task: { taskId: string; capability?: AvailableTask['capability'] },
    claim: { runId: string; leaseExpiresAt: string; holdUntil?: string },
    resume = false,
  ) => {
    const { runId } = claim
    const p = workTask(
      // The service keeps a run core holds for it when it stops, and continues it after its restart.
      { ...deps, log, signal, holdOnStop: true },
      { runId, alreadyClaimed: true, capability: task.capability, leaseExpiresAt: claim.leaseExpiresAt, holdUntil: claim.holdUntil, resume },
    )
      .then((r) => {
        // 1.81.0: a give-back core retries at `retryAt` (its backoff) is tried again then; otherwise `SKIP_MS`.
        const retryAt = r.status === 'environment' && r.retryAt ? Date.parse(r.retryAt) : NaN
        if (r.status === 'failed' || r.status === 'environment') skipUntil.set(task.taskId, Number.isFinite(retryAt) ? retryAt : now() + SKIP_MS)
        if (r.status === 'environment' && r.fatal && !fatal.signal.aborted) {
          log(`yoda-runner: stopping: this machine cannot work tasks until fixed (${r.error})`)
          fatal.abort()
        }
        return r
      })
      .catch((err: unknown) => log(`run ${runId}: ${shortError(err)}`))
      .finally(() => {
        active.delete(p)
        slots?.give()
      })
    active.add(p)
  }

  /**
   * Before the first poll: this runner's own runs that core still holds (the runner restarted, or the machine woke
   * up), continued from their worktree and agent session, each in a slot; a run without local state is released
   * (core hands its progress to the next run). An older core without `my_runs` is skipped.
   */
  let reclaimed = false
  const reclaim = async (): Promise<void> => {
    let runs: MyRun[]
    try {
      ;({ runs } = await deps.core.myRuns())
    } catch (err) {
      if (err instanceof McpToolError && err.code !== 'unauthorized') {
        reclaimed = true
        return
      }
      throw err
    }
    // An update is being installed: these runs are continued at the next poll, or after the restart.
    if (slots?.isHeld) return
    reclaimed = true
    for (const run of runs) {
      if (signal?.aborted || fatal.signal.aborted) break
      if (slots && !slots.tryTake()) break
      log(`yoda-runner: run ${run.runId} was held for this runner; continuing it`)
      startWork({ taskId: run.taskId, capability: run.kind === 'agent' ? 'agent' : undefined }, run, true)
    }
  }

  /** 1.83.0: an admin's request for this host's Claude Code setup (setup-scan.ts), checked beside each poll. */
  let scanOn = true
  let scanBusy = false
  const scanTick = () => {
    if (!scanOn || scanBusy) return
    scanBusy = true
    setupScanTick(deps.cfg, deps.core, log)
      .then((known) => {
        if (!known) scanOn = false
      })
      .catch((err: unknown) => log(`yoda-runner: setup scan: ${shortError(err)}`))
      .finally(() => (scanBusy = false))
  }

  /** 1.117.20: beside the polls, never in their way; the poll after it advertises what it added. */
  let syncedAt = -Infinity
  let syncBusy = false
  const syncTick = () => {
    if (!deps.syncRepos || syncBusy || now() - syncedAt < REPO_SYNC_MS) return
    syncedAt = now()
    syncBusy = true
    deps
      .syncRepos(deps.cfg, log)
      .catch((err: unknown) => log(`yoda-runner: auto-repos: ${shortError(err)}`))
      .finally(() => (syncBusy = false))
  }

  /** One poll; returns an exit code to stop with, or null to keep going. */
  const poll = async (): Promise<number | null> => {
    if (!reclaimed) await reclaim()
    scanTick()
    syncTick()
    if (active.size >= max || (slots && slots.free <= 0)) return null
    // Agent tasks too (core offers them only to runners with the `agent` capability): with the repos this machine has.
    // `files`: this runner copies a step's files and templates into in/ (1.30+), so core offers steps that have them.
    const { tasks } = await deps.core.listAvailableTasks({
      agent: { repos: Object.keys(deps.cfg.repos), unanchored: true, tools: advertisedTools(deps.cfg), write: deps.cfg.agentWrite === true },
      files: true,
    })
    for (const [id, until] of skipUntil) if (until <= now()) skipUntil.delete(id)
    for (const task of tasks) {
      if (active.size >= max || signal?.aborted || fatal.signal.aborted) break
      if (skipUntil.has(task.taskId)) continue
      // Another instance's loop may have taken the last slot meanwhile.
      if (slots && !slots.tryTake()) break
      try {
        const claim = await deps.core.claimTask({ taskId: task.taskId, files: true })
        startWork(task, claim)
      } catch (err) {
        slots?.give()
        if (!(err instanceof McpToolError)) throw err
        const reason = err.reason ?? err.code
        if (reason === 'personal_unattended_not_allowed') {
          log(`yoda-runner: ${PERSONAL_MESSAGE}`)
          return EXIT_PERSONAL_UNATTENDED
        }
        if (err.code === 'unauthorized' || FATAL.has(reason)) {
          log(`yoda-runner: core refused the runner (${reason}); check the runner token in the portal`)
          return 1
        }
        if (WAIT.has(reason)) {
          log(`yoda-runner: not claiming now (${reason}); waiting for the next poll`)
          break
        }
        // already_claimed, task_unavailable, needs_decision, no_ai, budget_exceeded, not_found: try the next task.
        log(`yoda-runner: skipped task ${task.taskId} (${reason})`)
      }
    }
    return null
  }

  let sweptAt = -Infinity
  while (!signal?.aborted && !fatal.signal.aborted) {
    let code: number | null = null
    if (now() - sweptAt >= SWEEP_MS) {
      sweptAt = now()
      await sweepKept({ cfg: deps.cfg, core: deps.core, log }).catch((err: unknown) => log(`yoda-runner: kept worktree sweep failed: ${shortError(err)}`))
    }
    try {
      code = await poll()
    } catch (err) {
      if (err instanceof McpToolError && err.reason === 'on_demand_runner') {
        log(`yoda-runner: ${ON_DEMAND_MESSAGE}`)
        code = EXIT_ON_DEMAND
      } else if (err instanceof McpToolError && err.code === 'unauthorized') {
        log('yoda-runner: core rejected the runner token (revoked or wrong)')
        code = 1
      } else {
        log(`yoda-runner: poll failed: ${shortError(err)}`)
      }
    }
    if (code !== null) {
      exit = code
      break
    }
    if (opts.once) break
    await sleep(deps.cfg.pollSeconds * 1000, sleepSignal)
  }
  // On a stop, each running workTask sees the aborted signal, aborts its executor and releases its run.
  await Promise.all([...active])
  return fatal.signal.aborted && exit === 0 ? EXIT_ENVIRONMENT : exit
}
