import type { CoordinatorAsk, CoordinatorLogEntry, CoordinatorReleasePlan, MergeStep, ReplanChange, CoordinatorPeriodKind, CoordinatorPhase, CoordinatorPhaseSignal, CoordinatorSignal, PhaseShownState, ReviewSeverity, ReviewState } from '@yoda/shared'

/**
 * The phase coordinator panel (phase A, docs/design/phase-coordinator-proposal.md): pure helpers for its timeline,
 * phase cards and decision log. Every text is drawn from our own translations with parameters from core (codes,
 * numbers, runner names, dates); nothing is rendered as HTML.
 */

export const STATE_COLOR: Record<PhaseShownState, string> = {
  planned: 'grey',
  waiting: 'grey',
  running: 'primary',
  held: 'warning',
  done: 'success',
  cancelled: 'grey',
}

export const SIGNAL_ICON: Record<CoordinatorSignal, string> = {
  no_progress: 'mdi-timer-sand-paused',
  runner_offline: 'mdi-lan-disconnect',
  run_held: 'mdi-pause-circle-outline',
  hold_expiring: 'mdi-timer-alert-outline',
  run_expired: 'mdi-timer-off-outline',
  checks_failed: 'mdi-close-circle-outline',
  phase_idle: 'mdi-sleep',
  budget_warn: 'mdi-cash-alert',
  budget_cap: 'mdi-cash-remove',
  repo_untouched: 'mdi-source-repository-multiple',
}

/** Phase C, the independent review: a finding's severity and a round's state (or verdict). */
export const REVIEW_SEVERITY_COLOR: Record<ReviewSeverity, string> = { blocking: 'error', should_fix: 'warning', note: 'info' }
export const REVIEW_STATE_COLOR: Record<ReviewState, string> = { queued: 'grey', running: 'primary', clean: 'success', blocking: 'error', failed: 'warning', cancelled: 'grey' }

export const LEVEL_COLOR = { info: 'info', warning: 'warning', error: 'error' } as const

/** The worst level among signals (a card's border), or null. */
export function worstLevel(signals: CoordinatorPhaseSignal[]): 'warning' | 'error' | null {
  if (signals.some((s) => s.level === 'error')) return 'error'
  if (signals.some((s) => s.level === 'warning')) return 'warning'
  return null
}

type Fmt = (iso: string) => string

/** The translation key and parameters of a signal's line ("runner lab-mac-02 ขาดการติดต่อ"). */
export function signalText(s: { signal: CoordinatorSignal; params: Record<string, unknown> }, time: Fmt): { key: string; params: Record<string, string | number> } {
  const p = s.params
  const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
  const key = s.signal === 'budget_warn' || s.signal === 'budget_cap' ? `coordinator.signal.${s.signal}.${p.dim === 'usd' ? 'usd' : 'minutes'}` : `coordinator.signal.${s.signal}`
  return {
    key: s.signal === 'run_held' && !p.holdUntil ? 'coordinator.signal.run_held_open' : key,
    params: {
      runner: str(p.runner),
      minutes: Number(p.minutes ?? 0),
      minutesLeft: Number(p.minutesLeft ?? 0),
      hours: Number(p.hours ?? 0),
      until: typeof p.holdUntil === 'string' ? time(p.holdUntil) : '',
      mr: str(p.mrIid),
      used: Number(p.used ?? 0),
      cap: Number(p.cap ?? 0),
      repo: str(p.repo),
    },
  }
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const ACTIONS = ['nudge', 'retry', 'move', 'hold', 'resume', 'split', 'send_back', 'take_over', 'give_back', 'review_fix', 'review_attach', 'replan', 'replan_repos', 'update_branch']
const REASONS = ['runner_gone', 'repeated_rework', 'checks_failing', 'retries_used', 'moves_used', 'review_limit', 'replan']
const CHOICES = ['move_now', 'wait', 'retry', 'split', 'send_back', 'take_over', 'person_review', 'fix_again', 'apply_replan', 'keep_plan']
const GATE_REASONS = ['clean', 'limit', 'skipped', 'no_runner', 'no_ai', 'budget', 'no_diff', 'no_mr', 'failed', 'stopped', 'paused', 'manual', 'unchanged', 'timeout']
const TRIGGERS = ['new_scope', 'split', 'send_back', 'repos_changed']
const trigger = (v: unknown) => (TRIGGERS.includes(String(v)) ? String(v) : 'new_scope')
const askReason = (v: unknown) => (REASONS.includes(String(v)) ? String(v) : 'retries_used')
const choice = (v: unknown) => (CHOICES.includes(String(v)) ? String(v) : 'wait')

/** The question's text: why it asks, with its counts (rounds of changes, failed checks, re-queues, moves). */
export function askText(q: Pick<CoordinatorAsk, 'reason' | 'params'>): Text {
  const p = q.params
  return {
    key: `coordinator.ask.reason.${askReason(q.reason)}`,
    params: { changes: Number(p.changes ?? 0), trigger: str(p.trigger), runner: str(p.runner), rounds: q.reason === 'review_limit' ? Number(p.rounds ?? 0) : Math.max(0, Number(p.attempts ?? 1) - 1), findings: Number(p.findings ?? 0), checks: Number(p.checks ?? 0), retries: Number(p.retries ?? 0), moves: Number(p.moves ?? 0) },
  }
}

export const LOG_ICON: Partial<Record<CoordinatorLogEntry['code'], string>> = {
  acted: 'mdi-robot-outline',
  asked: 'mdi-help-circle-outline',
  answered: 'mdi-account-check-outline',
  reminded: 'mdi-bell-ring-outline',
  escalated: 'mdi-arrow-up-bold-circle-outline',
  forwarded: 'mdi-share-outline',
  withdrawn: 'mdi-close-circle-outline',
  phase_hold: 'mdi-hand-back-left-outline',
  phase_resume: 'mdi-play-circle-outline',
  skipped: 'mdi-alert-circle-outline',
  review_started: 'mdi-shield-search',
  review_done: 'mdi-shield-check-outline',
  review_skipped: 'mdi-shield-off-outline',
  review_limit: 'mdi-shield-alert-outline',
  review_gate: 'mdi-lock-open-variant-outline',
  replan: 'mdi-file-tree-outline',
  merge_order: 'mdi-source-merge',
  release_plan: 'mdi-package-variant-closed',
}

export const CHOICE_ICON: Record<string, string> = {
  move_now: 'mdi-swap-horizontal',
  wait: 'mdi-timer-sand',
  retry: 'mdi-refresh',
  split: 'mdi-call-split',
  send_back: 'mdi-undo-variant',
  take_over: 'mdi-account-hard-hat-outline',
  person_review: 'mdi-account-check-outline',
  fix_again: 'mdi-wrench-clock',
  apply_replan: 'mdi-file-tree-outline',
  keep_plan: 'mdi-file-check-outline',
}

/** The translation key and parameters of a decision log entry. */
export type Text = { key: string; params: Record<string, string | number> }
export function logText(e: CoordinatorLogEntry, time: Fmt): Text & { inner?: Text } {
  const phase = e.phaseNumber ?? (typeof e.params.phase === 'number' ? e.params.phase : 0)
  switch (e.code) {
    case 'signal_raised':
    case 'signal_cleared': {
      const inner = signalText({ signal: e.signal!, params: e.params }, time)
      const where = phase ? 'Phase' : 'Item'
      return { key: e.code === 'signal_raised' ? `coordinator.log.raised${where}` : `coordinator.log.cleared${where}`, params: { phase }, inner }
    }
    case 'phase_state':
      return { key: 'coordinator.log.phase_state', params: { phase, from: String(e.params.from ?? ''), to: String(e.params.to ?? '') } }
    case 'phase_progress':
      return { key: 'coordinator.log.phase_progress', params: { phase, done: Number(e.params.done ?? 0), total: Number(e.params.total ?? 0) } }
    case 'watch_started':
      return { key: 'coordinator.log.watch_started', params: { n: Number(e.params.phases ?? 0) } }
    case 'digest_sent':
      return { key: 'coordinator.log.digest_sent', params: { n: Number(e.params.recipients ?? 0) } }
    case 'paused':
    case 'resumed':
      return { key: `coordinator.log.${e.code}`, params: { name: e.actorName ?? '' } }
    // Phase B: what it did, asked and heard back.
    case 'acted': {
      const action = ACTIONS.includes(String(e.params.action)) ? String(e.params.action) : 'nudge'
      const who = e.kind === 'person' ? 'Person' : ''
      return { key: `coordinator.log.acted.${action}${who}`, params: { phase, runner: str(e.params.runner), minutes: Number(e.params.minutes ?? 0), changes: Number(e.params.changes ?? 0), name: e.actorName ?? '' } }
    }
    case 'asked':
      return { key: 'coordinator.log.asked', params: { phase, person: str(e.params.person) }, inner: { key: `coordinator.ask.short.${askReason(e.params.reason)}`, params: {} } }
    case 'answered':
      return { key: 'coordinator.log.answered', params: { phase, name: e.actorName ?? '' }, inner: { key: `coordinator.choice.${choice(e.params.choice)}`, params: {} } }
    case 'withdrawn': {
      const why = e.params.why === 'stopped' ? 'withdrawnStopped' : e.params.why === 'runner_back' || e.params.why === 'run_ended' ? 'withdrawnRunnerBack' : 'withdrawn'
      return { key: `coordinator.log.${why}`, params: { phase } }
    }
    case 'reminded':
      return { key: `coordinator.log.${e.code}`, params: { phase } }
    case 'forwarded':
      if (e.params.why === 'no_access') return { key: 'coordinator.log.rerouted', params: { phase, person: str(e.params.person) } }
      return { key: `coordinator.log.${e.code}`, params: { phase, person: str(e.params.person), name: e.actorName ?? '' } }
    case 'escalated':
      return { key: `coordinator.log.${e.code}`, params: { phase, person: str(e.params.person), name: e.actorName ?? '' } }
    case 'phase_hold':
    case 'phase_resume':
      if (e.params.why === 'stopped') return { key: 'coordinator.log.phaseReleased', params: { phase } }
      return { key: `coordinator.log.${e.code}`, params: { phase, name: e.actorName ?? '' } }
    case 'skipped':
      return { key: `coordinator.log.skipped.${e.params.why === 'question_limit' ? 'question_limit' : e.params.why === 'no_one' ? 'no_one' : 'no_runner'}`, params: { phase, runner: str(e.params.runner) } }
    // Phase C: the independent review.
    case 'review_started':
      return { key: 'coordinator.log.review_started', params: { phase, round: Number(e.params.round ?? 1), max: Number(e.params.max ?? 3) } }
    case 'review_done': {
      const verdict = e.params.verdict === 'blocking' ? 'blocking' : 'clean'
      return { key: `coordinator.log.review_done.${verdict}`, params: { phase, round: Number(e.params.round ?? 1), max: Number(e.params.max ?? 3), blocking: Number(e.params.blocking ?? 0), shouldFix: Number(e.params.shouldFix ?? 0), notes: Number(e.params.notes ?? 0) } }
    }
    case 'review_skipped': {
      const why = ['no_ai', 'budget', 'no_diff', 'failed', 'cancelled'].includes(String(e.params.why)) ? String(e.params.why) : 'cancelled'
      return { key: `coordinator.log.review_skipped.${why}`, params: { phase, round: Number(e.params.round ?? 0) } }
    }
    case 'review_gate': {
      const why = GATE_REASONS.includes(String(e.params.reason)) ? String(e.params.reason) : 'clean'
      return { key: `coordinator.log.review_gate.${why}`, params: { phase, name: e.actorName ?? '' } }
    }
    case 'review_limit':
      return { key: 'coordinator.log.review_limit', params: { phase, max: Number(e.params.max ?? 3) } }
    // Phase D: re-plan, merge order and release.
    case 'replan': {
      const outcome = ['proposed', 'none', 'invalid', 'skipped'].includes(String(e.params.outcome)) ? String(e.params.outcome) : 'none'
      const sub = outcome === 'skipped' ? `.${['limit', 'no_ai', 'no_one'].includes(String(e.params.why)) ? String(e.params.why) : 'limit'}` : ''
      return { key: `coordinator.log.replan.${outcome}${sub}`, params: { phase, changes: Number(e.params.changes ?? 0) }, inner: { key: `coordinator.replan.trigger.${trigger(e.params.trigger)}`, params: { phase } } }
    }
    case 'merge_order':
      return { key: 'coordinator.log.merge_order', params: { order: str(e.params.order).split(',').filter(Boolean).join(' → '), ready: Number(e.params.ready ?? 0), waiting: Number(e.params.waiting ?? 0) } }
    case 'release_plan':
      return { key: 'coordinator.log.release_plan', params: { groups: Number(e.params.groups ?? 0), blockers: Number(e.params.blockers ?? 0) } }
    default:
      return { key: 'coordinator.log.notified', params: { n: Number(e.params.signals ?? 0), people: Number(e.params.notified ?? 0) } }
  }
}

/** Phase D: a change of a proposed re-plan ("Add: …", "Split …", "Move … to 3"). The titles are the AI's: plain text. */
export function changeText(c: ReplanChange): Text {
  return { key: `coordinator.replan.op.${['add', 'split', 'edit', 'move', 'remove'].includes(c.op) ? c.op : 'edit'}`, params: { title: c.title, from: c.from ?? '', position: c.position ?? 0 } }
}

export const NEED_ICON: Record<MergeStep['needs'][number]['code'], string> = {
  after_phase: 'mdi-timer-sand',
  stacked_on: 'mdi-layers-outline',
  review_open: 'mdi-account-eye-outline',
  checks_failing: 'mdi-close-circle-outline',
  checks_running: 'mdi-progress-clock',
  conflicts: 'mdi-source-branch-remove',
  behind: 'mdi-source-branch-sync',
  migration_collision: 'mdi-database-alert-outline',
}
/** What a merge request waits for, as text ("after phase 2", "3 commits behind"). */
export function needText(n: MergeStep['needs'][number]): Text {
  return { key: `coordinator.merge.need.${n.code}`, params: { phase: Number(n.params.phase ?? 0), by: Number(n.params.by ?? 0), number: str(n.params.number) } }
}
/** What stands between a release group and its release. */
export function blockerText(b: CoordinatorReleasePlan['groups'][number]['blockers'][number]): Text {
  return { key: `coordinator.release.blocker.${b.code}${b.phaseNumber ? 'Phase' : ''}`, params: { n: b.phaseNumber ?? 0, phase: Number(b.params.phase ?? 0), by: Number(b.params.by ?? 0) } }
}

export type Segment = { kind: CoordinatorPeriodKind; left: number; width: number; from: string; to: string }
export type Bar = { id: string; number: number; state: PhaseShownState; left: number; width: number; segments: Segment[]; spent: Record<CoordinatorPeriodKind, number> }

/**
 * The timeline: one bar per phase that started, from its start to its end (or now), scaled over the span from the
 * first start to now. Phases that have not started have no bar. Widths are at least 2% so a short phase shows. A bar's
 * segments (its periods) are placed within the bar; `spent` is the time of each kind in milliseconds.
 */
export function timelineBars(phases: CoordinatorPhase[], now: Date): { bars: Bar[]; from: Date | null; to: Date } {
  const started = phases.filter((p) => p.startedAt)
  if (!started.length) return { bars: [], from: null, to: now }
  const from = new Date(Math.min(...started.map((p) => Date.parse(p.startedAt!))))
  const to = new Date(Math.max(now.getTime(), ...started.map((p) => (p.endedAt ? Date.parse(p.endedAt) : 0))))
  const span = Math.max(1, to.getTime() - from.getTime())
  const bars = started.map((p) => {
    const s = Date.parse(p.startedAt!)
    const e = Math.max(s, p.endedAt ? Date.parse(p.endedAt) : now.getTime())
    const left = Math.min(98, ((s - from.getTime()) / span) * 100)
    const width = Math.min(Math.max(2, ((e - s) / span) * 100), 100 - left)
    const own = Math.max(1, e - s)
    const spent = { work: 0, people: 0, idle: 0 }
    const segments = p.periods.map((x): Segment => {
      const a = Math.min(e, Math.max(s, Date.parse(x.from)))
      const b = Math.min(e, Math.max(a, Date.parse(x.to)))
      spent[x.kind] += b - a
      return { kind: x.kind, left: ((a - s) / own) * 100, width: ((b - a) / own) * 100, from: x.from, to: x.to }
    })
    return { id: p.id, number: p.number, state: p.state, left, width, segments, spent }
  })
  return { bars, from, to }
}

/** A length of time in its two largest units: "1 day 3 hours", "3 hours 20 minutes", "5 minutes". */
export function durationParts(ms: number): { unit: 'days' | 'hours' | 'minutes'; n: number }[] {
  const min = Math.floor(ms / 60_000)
  const [d, h, m] = [Math.floor(min / 1440), Math.floor((min % 1440) / 60), min % 60]
  const parts = d ? [{ unit: 'days' as const, n: d }, { unit: 'hours' as const, n: h }] : [{ unit: 'hours' as const, n: h }, { unit: 'minutes' as const, n: m }]
  const shown = parts.filter((x) => x.n > 0)
  return shown.length ? shown : [{ unit: 'minutes', n: 0 }]
}

/** A phase card's state in words and colour: one under way that only people can move on does not read as work by the AI. */
export function phaseStatus(p: Pick<CoordinatorPhase, 'state' | 'waitsForPeople'>): { key: string; color: string } {
  if (p.state === 'running' && p.waitsForPeople) return { key: 'coordinator.phaseState.people', color: 'secondary' }
  return { key: `coordinator.phaseState.${p.state}`, color: STATE_COLOR[p.state] }
}

export function percent(done: number, total: number): number {
  return total > 0 ? Math.round((done / total) * 100) : 0
}
