import { statSync } from 'node:fs'
import { ApiError, updateState, updateTurn, type Fetch } from './api.js'
import type { RunnerConfig } from './config.js'
import { INFRA_DIR, infraAuto, readUpdateState, updateStatePath, type InfraAuto } from './infra-place.js'
import type { Slots } from './loop.js'
import { sleepFor, type Sleep } from './net.js'

/**
 * 1.124.0: the infra runner's half of its automatic update (root's half: infra-update.ts). It installs nothing. Root's
 * updater sends SIGUSR2; then this asks Yoda whether another runner of the site is updating, waits until nothing runs while
 * no new job starts, and ends the process with `EXIT_RESTART`: systemd or the updater starts it again.
 */

/** Asked again this often while another runner updates or Yoda does not answer, and to keep the turn while a job ends. */
const ASK_AGAIN_MS = 30_000
const KEEP_TURN_MS = 5 * 60_000
/** A request older than this is the updater's that gave up (it waits 3 hours). */
const REQUEST_MS = 3 * 3_600_000
const REPORT_EVERY_MS = 3_600_000

export type DrainDeps = {
  cfg: RunnerConfig
  slots: Slots
  signal: AbortSignal
  log: (l: string) => void
  fetch?: Fetch
  sleep?: Sleep
  now?: () => number
  proc?: Pick<NodeJS.EventEmitter, 'on' | 'off'>
}

/** Registers for the updater's signal at once (its default action would end the process), and returns the waiter for it. */
export function infraDrain(proc: DrainDeps['proc'] = process) {
  let wake: (() => void) | null = null
  let requestedAt: number | null = null
  const onSignal = () => {
    requestedAt = Date.now()
    wake?.()
  }
  proc.on('SIGUSR2', onSignal)

  /** Resolves with true once an update may go on (every slot held), or false when `signal` aborts. */
  return async function drain(d: Omit<DrainDeps, 'proc'>): Promise<boolean> {
    const sleep = d.sleep ?? sleepFor
    const now = d.now ?? Date.now
    const log = (l: string) => d.log(`yoda-runner: update: ${l}`)
    try {
      for (;;) {
        if (requestedAt === null) {
          await new Promise<void>((resolve) => {
            wake = resolve
            if (d.signal.aborted) resolve()
            else d.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          wake = null
        }
        if (d.signal.aborted) return false
        if (requestedAt === null) continue
        const until = now() + REQUEST_MS
        requestedAt = null
        log('an update is ready: it goes on when no job runs and no other runner of the site is updating')
        let said = ''
        while (now() < until) {
          if (d.signal.aborted) return false
          const turn = await updateTurn(d.cfg, d.fetch).catch((err: unknown) => (err instanceof ApiError && err.code === 'not_found' ? true : err instanceof Error ? err.message : 'no answer'))
          if (turn !== true) {
            const why = turn === false ? 'another runner of the site is updating' : `cannot ask Yoda (${turn})`
            if (why !== said) log(`${why}: waiting`)
            said = why
            await sleep(ASK_AGAIN_MS, d.signal)
            continue
          }
          // The turn runs out by itself: it is asked for again while a long job goes on. Nothing new starts once it is free.
          if (await d.slots.hold(AbortSignal.any([d.signal, AbortSignal.timeout(KEEP_TURN_MS)]))) {
            log('no job runs: ending this process for the update; the service starts again')
            return true
          }
        }
        log('the update waited too long and is left for the next check')
      }
    } finally {
      proc.off('SIGUSR2', onSignal)
    }
  }
}

/** Tells Yoda how the automatic update is set and went: at the start, when it changes, and every hour. Never fails. */
export function updateReporter(o: { cfg: RunnerConfig; fetch?: Fetch; now?: () => number; dir?: string; timerLink?: string; run?: Parameters<typeof infraAuto>[2] }) {
  const now = o.now ?? Date.now
  const dir = o.dir ?? INFRA_DIR
  let last = ''
  let at = 0
  let started = true
  let auto: InfraAuto = 'none'
  let asked = -Infinity
  return async () => {
    // Asked of systemd once a minute at most (a round may be seconds).
    if (now() - asked >= 60_000) [auto, asked] = [infraAuto(dir, o.timerLink, o.run), now()]
    let mtime = 0
    try {
      mtime = statSync(updateStatePath(dir)).mtimeMs
    } catch {
      // Not checked yet.
    }
    const key = `${auto} ${mtime}`
    if (key === last && now() - at < REPORT_EVERY_MS) return
    const s = readUpdateState(dir)
    try {
      await updateState(o.cfg, { auto, checkedAt: s?.checkedAt ?? null, latest: s?.latest ?? null, result: s?.result ?? null, ...(started ? { started } : {}) }, o.fetch)
      started = false
    } catch (err) {
      // An older Yoda has no such route; anything else is tried again at the next round.
      if (!(err instanceof ApiError && err.code === 'not_found')) return
    }
    last = key
    at = now()
  }
}
