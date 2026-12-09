import {
  COORDINATOR_THRESHOLDS,
  SIGNAL_LEVEL,
  type CoordinatorLevel,
  type CoordinatorLogCode,
  type CoordinatorParams,
  type CoordinatorSignal,
} from '@yoda/shared'
import type { CoordinatorSnapshot } from '../db/schema.js'

/**
 * The phase coordinator's health watch (phase A), as pure functions over facts read from the database: which
 * signals hold now (`observe`) and what changed since the last tick (`diffObservation`). No text from runners,
 * phases or the AI goes into a signal: parameters are runner names (set by staff), numbers, codes and dates.
 */

const MIN = 60_000

export type RunFact = {
  runId: string
  runnerName: string
  runnerLastSeenAt: Date | null
  startedAt: Date
  leaseExpiresAt: Date
  holdUntil: Date | null
  /** The newest step the run's agent reported (run_session_events), if any. */
  lastStepAt: Date | null
}

export type PhaseFact = {
  id: string
  number: number
  /** The stored phase state (planned, running, held, done, cancelled). */
  state: string
  /** Running runs of the phase item's tasks. */
  runs: RunFact[]
  /** Runs of the phase item that expired (their hold passed) recently. */
  expiredRuns: { runId: string; runnerName: string; endedAt: Date }[]
  /** Open merge requests of the phase item whose pipeline failed. */
  failedMrIids: number[]
  /** The newest event on the phase item (or when it started). */
  lastEventAt: Date | null
  progress: { done: number; total: number }
  /** 1.67.0: repositories (paths) the done phase was to change that have no merge request from it. */
  untouchedRepos?: string[]
}

export type BudgetFact = { usd: number; capUsd: number; minutes: number; capMinutes: number }

export type Observed = { signal: CoordinatorSignal; phaseId: string | null; phaseNumber: number | null; params: CoordinatorParams }
export type Observation = {
  signals: Record<string, Observed>
  phases: Record<string, { state: string; done: number; total: number; number: number }>
  /** `runner_offline` keys whose run is still running and whose runner is in touch again (hysteresis). */
  recovering: Set<string>
}

const iso = (d: Date) => d.toISOString()
const minutesSince = (d: Date, now: Date) => Math.floor((now.getTime() - d.getTime()) / MIN)

export function observe(phases: PhaseFact[], budget: BudgetFact | null, now: Date, uncoveredRepos: string[] = []): Observation {
  const T = COORDINATOR_THRESHOLDS
  const signals: Record<string, Observed> = {}
  const recovering = new Set<string>()
  const add = (key: string, o: Observed) => (signals[key] = o)
  // 1.67.0: every phase finished, but a repository the work needs has no merge request (the item is sent back).
  for (const repo of uncoveredRepos) add(`repo_untouched:item:${repo}`, { signal: 'repo_untouched', phaseId: null, phaseNumber: null, params: { repo } })
  for (const p of phases) {
    const at = (signal: CoordinatorSignal, sub: string, params: CoordinatorParams) =>
      add(`${signal}:${p.id}:${sub}`, { signal, phaseId: p.id, phaseNumber: p.number, params })
    if (p.state === 'done') for (const repo of p.untouchedRepos ?? []) at('repo_untouched', repo, { repo })
    if (p.state !== 'running') continue
    // One no-progress signal per phase (the longest-silent run), not one per run.
    let stalled: { runner: string; minutes: number } | null = null
    for (const r of p.runs) {
      if (now > r.leaseExpiresAt) {
        // Past its lease the run is held for its silent runner (1.25) until holdUntil.
        const left = r.holdUntil ? Math.floor((r.holdUntil.getTime() - now.getTime()) / MIN) : null
        if (left !== null && left <= T.holdExpiringMinutes) at('hold_expiring', r.runId, { runner: r.runnerName, holdUntil: iso(r.holdUntil!), minutesLeft: Math.max(0, left) })
        else at('run_held', r.runId, { runner: r.runnerName, holdUntil: r.holdUntil ? iso(r.holdUntil) : null })
        continue
      }
      if (!r.runnerLastSeenAt || minutesSince(r.runnerLastSeenAt, now) >= T.runnerOfflineMinutes) {
        at('runner_offline', r.runId, { runner: r.runnerName, lastSeenAt: r.runnerLastSeenAt ? iso(r.runnerLastSeenAt) : null })
        continue
      }
      if (minutesSince(r.runnerLastSeenAt, now) < T.runnerBackMinutes) recovering.add(`runner_offline:${p.id}:${r.runId}`)
      const last = r.lastStepAt && r.lastStepAt > r.startedAt ? r.lastStepAt : r.startedAt
      const quiet = minutesSince(last, now)
      if (quiet >= T.noProgressMinutes && (!stalled || quiet > stalled.minutes)) stalled = { runner: r.runnerName, minutes: quiet }
    }
    if (stalled) at('no_progress', 'phase', stalled)
    for (const e of p.expiredRuns) {
      if (minutesSince(e.endedAt, now) < T.expiredRecentMinutes) at('run_expired', e.runId, { runner: e.runnerName, endedAt: iso(e.endedAt) })
    }
    for (const iid of p.failedMrIids) at('checks_failed', String(iid), { mrIid: iid })
    if (!p.runs.length && p.lastEventAt && minutesSince(p.lastEventAt, now) >= T.phaseIdleMinutes) {
      at('phase_idle', 'item', { hours: Math.floor(minutesSince(p.lastEventAt, now) / 60) })
    }
  }
  if (budget) {
    for (const [dim, used, cap] of [['usd', budget.usd, budget.capUsd], ['minutes', budget.minutes, budget.capMinutes]] as const) {
      // A cap of 0 turns that cap off.
      if (cap <= 0) continue
      const params = { dim, used: Math.round(used * 100) / 100, cap }
      if (used >= cap) add(`budget_cap:item:${dim}`, { signal: 'budget_cap', phaseId: null, phaseNumber: null, params })
      else if (used >= cap * T.budgetWarnRatio) add(`budget_warn:item:${dim}`, { signal: 'budget_warn', phaseId: null, phaseNumber: null, params })
    }
  }
  const out: Observation['phases'] = {}
  for (const p of phases) out[p.id] = { state: p.state, done: p.progress.done, total: p.progress.total, number: p.number }
  return { signals, phases: out, recovering }
}

export type LogDraft = {
  code: CoordinatorLogCode
  level: CoordinatorLevel
  phaseId: string | null
  signal: CoordinatorSignal | null
  params: CoordinatorParams
  /** The signal key (raised / cleared), for notifications. */
  key?: string
}

/**
 * What changed since the last tick: signals raised (new keys) and cleared (keys gone), phases that changed state or
 * progress. The first tick (no snapshot) logs that the watch started and the signals that hold, not every phase.
 */
export function diffObservation(prev: CoordinatorSnapshot | null, next: Observation, now: Date): { entries: LogDraft[]; snapshot: CoordinatorSnapshot } {
  const entries: LogDraft[] = []
  const signals: CoordinatorSnapshot['signals'] = {}
  if (!prev) entries.push({ code: 'watch_started', level: 'info', phaseId: null, signal: null, params: { phases: Object.keys(next.phases).length } })
  else {
    for (const [id, p] of Object.entries(next.phases)) {
      const before = prev.phases[id]
      if (!before) continue
      if (before.state !== p.state) entries.push({ code: 'phase_state', level: p.state === 'held' || p.state === 'cancelled' ? 'warning' : 'info', phaseId: id, signal: null, params: { from: before.state, to: p.state, phase: p.number } })
      else if (p.state === 'running' && before.done !== p.done) entries.push({ code: 'phase_progress', level: 'info', phaseId: id, signal: null, params: { done: p.done, total: p.total, phase: p.number } })
    }
  }
  for (const [key, o] of Object.entries(next.signals)) {
    const was = prev?.signals[key]
    if (was) {
      // Still holding: a recovery that had started is over.
      signals[key] = { since: was.since, params: o.params }
      continue
    }
    signals[key] = { since: iso(now), params: o.params }
    entries.push({ code: 'signal_raised', level: SIGNAL_LEVEL[o.signal], phaseId: o.phaseId, signal: o.signal, params: { ...o.params, phase: o.phaseNumber }, key })
  }
  for (const [key, was] of Object.entries(prev?.signals ?? {})) {
    if (next.signals[key]) continue
    // Hysteresis: a runner reported offline clears only after it has been in touch again for runnerBackMinutes.
    if (next.recovering.has(key)) {
      const backSince = was.backSince ?? iso(now)
      if (now.getTime() - new Date(backSince).getTime() < COORDINATOR_THRESHOLDS.runnerBackMinutes * MIN) {
        signals[key] = { ...was, backSince }
        continue
      }
    }
    const [signal, phaseId] = key.split(':') as [CoordinatorSignal, string]
    // A phase that left the plan has no row to point at any more.
    const pid = phaseId === 'item' || !next.phases[phaseId] ? null : phaseId
    entries.push({ code: 'signal_cleared', level: 'info', phaseId: pid, signal, params: { ...was.params, phase: pid ? next.phases[pid]!.number : null }, key })
  }
  const phases: CoordinatorSnapshot['phases'] = {}
  for (const [id, p] of Object.entries(next.phases)) phases[id] = { state: p.state, done: p.done, total: p.total }
  return { entries, snapshot: { signals, phases, notified: prev?.notified ?? {} } }
}

/** The group a signal key belongs to for notifications: the signal on one phase (or the item), whatever the run. */
export const signalGroup = (key: string) => key.split(':').slice(0, 2).join(':')

/**
 * Which raised signals to tell people about (warnings and errors only), with the cooldown: one notification per
 * group (signal and phase) per notifyCooldownMinutes, so a flapping signal or several stalled runs of a phase do not
 * repeat. In `summarize` mode (the first look, or the watch switched back on) nothing is sent one by one: the caller
 * sends one summary of every open problem instead, and all their groups start their cooldown. Returns the updated
 * `notified` map (old entries dropped).
 */
export function planNotifications(
  entries: LogDraft[],
  snapshot: CoordinatorSnapshot,
  now: Date,
  summarize: boolean,
): { send: LogDraft[]; summary: { key: string; signal: CoordinatorSignal; params: CoordinatorParams }[]; notified: Record<string, string> } {
  const cooldown = COORDINATOR_THRESHOLDS.notifyCooldownMinutes * MIN
  const notified: Record<string, string> = {}
  for (const [g, at] of Object.entries(snapshot.notified ?? {})) if (now.getTime() - new Date(at).getTime() < cooldown) notified[g] = at
  if (summarize) {
    const summary = Object.entries(snapshot.signals)
      .map(([key, s]) => ({ key, signal: key.split(':')[0] as CoordinatorSignal, params: s.params }))
      .filter((s) => SIGNAL_LEVEL[s.signal] !== 'info')
    for (const s of summary) notified[signalGroup(s.key)] = iso(now)
    return { send: [], summary, notified }
  }
  const send: LogDraft[] = []
  for (const e of entries) {
    if (e.code !== 'signal_raised' || e.level === 'info' || !e.key) continue
    const g = signalGroup(e.key)
    if (notified[g]) continue
    notified[g] = iso(now)
    send.push(e)
  }
  return { send, summary: [], notified }
}

/** Thai lines for notifications and the digest (staff notifications are written in Thai, as elsewhere). */
export function signalText(signal: CoordinatorSignal, params: CoordinatorParams): string {
  const runner = String(params.runner ?? '')
  const time = (v: unknown) => (typeof v === 'string' ? bkkTime(new Date(v)) : '')
  switch (signal) {
    case 'no_progress':
      return `ไม่มีความคืบหน้า ${params.minutes} นาที (runner ${runner})`
    case 'runner_offline':
      return `runner ${runner} ขาดการติดต่อ`
    case 'run_held':
      return params.holdUntil ? `งานพักไว้รอ runner ${runner} ถึง ${time(params.holdUntil)}` : `งานพักไว้รอ runner ${runner}`
    case 'hold_expiring':
      return `เวลาพักงานรอ runner ${runner} ใกล้หมด (${time(params.holdUntil)}) แล้วงานจะกลับเข้าคิว`
    case 'run_expired':
      return `งานบน runner ${runner} หมดเวลาพักและกลับเข้าคิวแล้ว`
    case 'checks_failed':
      return `การตรวจของ MR !${params.mrIid} ไม่ผ่าน`
    case 'phase_idle':
      return `ไม่มีความเคลื่อนไหว ${params.hours} ชั่วโมง`
    case 'budget_warn':
      return params.dim === 'usd' ? `ใช้งบ AI ไปแล้ว ${params.used} จาก ${params.cap} USD` : `ใช้เวลา runner ไปแล้ว ${params.used} จาก ${params.cap} นาที`
    case 'budget_cap':
      return params.dim === 'usd' ? `ใช้งบ AI ครบ ${params.cap} USD แล้ว` : `ใช้เวลา runner ครบ ${params.cap} นาทีแล้ว`
    case 'repo_untouched':
      return `repository ${String(params.repo ?? '')} ยังไม่มี merge request ทั้งที่แผนต้องแก้: ส่งงานกลับไปทำให้ครบ`
  }
}

export function bkkTime(d: Date): string {
  return new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(d)
}

/** The Asia/Bangkok calendar date (YYYY-MM-DD), for the digest's once-a-day key. */
export function bkkDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(d)
}
