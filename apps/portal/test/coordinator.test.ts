import { readFileSync } from 'node:fs'
import { renderToString } from '@vue/test-utils'
import { ReviewGateReason, ReviewOff, ReviewSeverity, ReviewState, CoordinatorAction, CoordinatorAskReason, CoordinatorPersonAction, CoordinatorChoice, CoordinatorLogCode, CoordinatorLogKind, CoordinatorSignal, NotificationKind } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import CoordinatorBoard from '../app/components/workItem/CoordinatorBoard.vue'
import CoordinatorCard from '../app/components/settings/CoordinatorCard.vue'
import CoordinatorAsk from '../app/components/workItem/CoordinatorAsk.vue'
import CoordinatorReview from '../app/components/workItem/CoordinatorReview.vue'
import CodeReviewForm from '../app/components/task/CodeReviewForm.vue'
import { askText, logText, percent, signalText, timelineBars, worstLevel } from '../app/utils/coordinator'
import { sampleActView, sampleReview, sampleReviewView, sampleView } from '../app/mockups/coordinator/sample'
import { render } from './support/render'

// The phase coordinator panel (phases A and B): docs/design/phase-coordinator-proposal.md.

const now = new Date('2026-12-07T10:00:00.000Z')
const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8')) as Record<string, unknown>
const LOCALES = { th: load('th.json'), en: load('en.json') }
const lookup = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined), o)
const NuxtLink = defineComponent({ props: { to: String }, setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) })
const board = (props: Record<string, unknown>) => renderToString(CoordinatorBoard, { props: { now, ...props }, global: { plugins: [createVuetify({ components })], components: { NuxtLink, WorkItemCoordinatorAsk: CoordinatorAsk, WorkItemCoordinatorReview: CoordinatorReview } } })

describe('coordinator helpers', () => {
  it('the timeline spans the first start to now; phases not started have no bar', () => {
    const v = sampleView(now)
    const { bars, from } = timelineBars(v.phases, now)
    expect(bars.map((b) => b.number)).toEqual([1, 2, 3])
    expect(from!.toISOString()).toBe(v.phases[0]!.startedAt)
    expect(bars[0]).toMatchObject({ left: 0, open: false })
    expect(bars[1]!.open).toBe(true)
    expect(bars.every((b) => b.left + b.width <= 100.0001)).toBe(true)
    expect(timelineBars([], now).bars).toEqual([])
  })

  it('texts come from translations with parameters only', () => {
    const v = sampleView(now)
    expect(signalText(v.phases[2]!.signals[1]!, String)).toEqual({ key: 'coordinator.signal.checks_failed', params: expect.objectContaining({ mr: '419' }) })
    expect(signalText({ signal: 'budget_cap', params: { dim: 'minutes', cap: 600, used: 610 } }, String).key).toBe('coordinator.signal.budget_cap.minutes')
    expect(signalText({ signal: 'run_held', params: { runner: 'x', holdUntil: null } }, String).key).toBe('coordinator.signal.run_held_open')
    expect(logText(v.log[0]!, String)).toMatchObject({ key: 'coordinator.log.raisedPhase', params: { phase: 3 }, inner: { key: 'coordinator.signal.run_held' } })
    expect(logText(v.log[5]!, String)).toEqual({ key: 'coordinator.log.digest_sent', params: { n: 4 } })
    expect(worstLevel(v.phases[2]!.signals)).toBe('error')
    expect(worstLevel([])).toBeNull()
    expect(percent(1, 3)).toBe(33)
    expect(percent(0, 0)).toBe(0)
  })

  it('every coordinator text exists in Thai and English', () => {
    const keys = [
      ...CoordinatorSignal.options.flatMap((s) => (s.startsWith('budget') ? [`coordinator.signal.${s}.usd`, `coordinator.signal.${s}.minutes`] : [`coordinator.signal.${s}`])),
      'coordinator.signal.run_held_open', 'coordinator.state.not_watched', 'coordinator.notWatchedHint', 'coordinator.budgetUsdNoCap', 'coordinator.budgetMinutesNoCap',
      ...CoordinatorLogCode.options.filter((c) => !c.startsWith('signal_') && !['acted', 'skipped', 'review_done', 'review_skipped', 'review_gate'].includes(c)).map((c) => `coordinator.log.${c}`),
      ...[...CoordinatorAction.options, ...CoordinatorPersonAction.options].flatMap((a) => [`coordinator.log.acted.${a}`, `coordinator.log.acted.${a}Person`]),
      'coordinator.log.withdrawnStopped', 'coordinator.log.withdrawnRunnerBack', 'coordinator.log.phaseReleased', 'coordinator.log.rerouted', 'events.reason.coordinator_take_over',
      ...['no_runner', 'question_limit', 'no_one'].map((w) => `coordinator.log.skipped.${w}`),
      ...CoordinatorAskReason.options.flatMap((r) => [`coordinator.ask.reason.${r}`, `coordinator.ask.short.${r}`]),
      ...CoordinatorChoice.options.flatMap((c) => [`coordinator.choice.${c}`, `coordinator.effect.${c}`]),
      ...['propose', 'auto', 'watchOnly', 'budget'].map((a) => `coordinator.acting.${a}`),
      ...['phaseOnHold', 'badChoice', 'questionClosed', 'questionMoot', 'plannersOnly', 'replanLimit', 'alreadyHeld', 'notHeld', 'phaseNotOpen', 'noPm', 'stopped', 'phaseTakenOver', 'notTakenOver', 'notMember'].map((k) => `coordinator.errors.${k}`),
      'events.work_item.coordinator_acted', 'events.work_item.coordinator_asked', 'events.work_item.coordinator_answered', 'events.reason.coordinator_retry', 'events.reason.coordinator_move',
      'coordinator.log.raisedPhase', 'coordinator.log.raisedItem', 'coordinator.log.clearedPhase', 'coordinator.log.clearedItem',
      ...['planned', 'waiting', 'running', 'held', 'done', 'cancelled'].map((s) => `coordinator.phaseState.${s}`),
      ...CoordinatorLogKind.options.map((k) => `coordinator.kind.${k}`),
      ...['notOn', 'alreadyPaused', 'notPaused', 'aboveDepartment'].map((k) => `coordinator.errors.${k}`),
      'events.work_item.coordinator_paused', 'events.work_item.coordinator_resumed', 'events.project.coordinator_changed',
      ...NotificationKind.options.map((k) => `notifications.kinds.${k}`),
      // Phase C: the independent review.
      ...['clean', 'blocking'].map((v) => `coordinator.log.review_done.${v}`),
      ...['no_ai', 'budget', 'no_diff', 'failed', 'cancelled'].map((w) => `coordinator.log.review_skipped.${w}`),
      'coordinator.log.acted.review_fix', 'coordinator.log.acted.review_fixPerson',
      ...ReviewState.options.map((s) => `coordinator.review.state.${s}`),
      ...ReviewSeverity.options.flatMap((s) => [`coordinator.review.severity.${s}`, `coordinator.review.count.${s}`]),
      ...ReviewOff.options.map((o) => `coordinator.review.off.${o}`),
      'events.work_item.coordinator_review_started', 'events.work_item.coordinator_review_done', 'events.work_item.coordinator_review_skipped',
      'runnerQueue.reason.runner_wrote_code', 'agentTasks.presets.independent-review', 'agentTasks.card.coordinator',
      ...ReviewGateReason.options.flatMap((g) => [`coordinator.log.review_gate.${g}`, `coordinator.review.gate.reason.${g}`]),
      'events.work_item.coordinator_review_gate', 'coordinator.errors.gateNotHeld', 'coordinator.errors.extraRoundUsed',
    ]
    const src = ['workItem/CoordinatorBoard', 'workItem/CoordinatorPanel', 'workItem/CoordinatorAsk', 'workItem/CoordinatorReview', 'todo/CoordinatorQuestions', 'settings/CoordinatorCard'].map((f) => readFileSync(new URL(`../app/components/${f}.vue`, import.meta.url), 'utf8')).join('\n')
    keys.push(...new Set([...src.matchAll(/t\('(coordinator\.[A-Za-z.]+)'/g)].map((m) => m[1]!)))
    for (const [lang, locale] of Object.entries(LOCALES)) for (const key of keys) expect(typeof lookup(locale, key), `${lang} ${key}`).toBe('string')
  })
})

describe('coordinator board', () => {
  it('shows the timeline, a card per phase with runner, progress and problems, the questions and the log', async () => {
    const html = await board({ view: sampleView(now) })
    expect(html).toContain('data-testid="coordinator-timeline"')
    expect(html.split('data-testid="coordinator-phase"').length - 1).toBe(4)
    expect(html.split('data-testid="coordinator-signal"').length - 1).toBe(2)
    expect(html).toContain('build-linux-01')
    expect(html).toContain('mdi-laptop-off')
    expect(html).toContain('coordinator.progress(done=1,total=3)')
    expect(html).toContain('href="/work-items/00000000-0000-4000-8000-000000000012"')
    expect(html.split('data-testid="coordinator-question"').length - 1).toBe(1)
    expect(html).toContain('coordinator.log.raisedPhase(phase=3,what=coordinator.signal.run_held(')
    expect(html).toContain('data-testid="coordinator-pause"')
  })

  it('paused: who and why, and resume; no buttons for people who do not plan; stopped by the kill switch', async () => {
    const paused = await board({ view: sampleView(now, { state: 'paused', paused: { byName: 'วิภา', at: now.toISOString(), reason: 'รอคุยกับผู้ขอ' } }) })
    expect(paused).toContain('data-testid="coordinator-paused"')
    expect(paused).toContain('รอคุยกับผู้ขอ')
    expect(paused).toContain('data-testid="coordinator-resume"')
    const reader = await board({ view: sampleView(now, { canControl: false }) })
    expect(reader).not.toContain('coordinator-pause')
    const stopped = await board({ view: sampleView(now, { state: 'stopped' }) })
    expect(stopped).toContain('coordinator.stoppedHint')
    expect(stopped).not.toContain('coordinator-pause')
  })

  it('not watched: a hint and no controls; a cap of 0 shows as no cap, not "x / 0"', async () => {
    const closed = await board({ view: sampleView(now, { state: 'not_watched', canControl: true }) })
    expect(closed).toContain('data-testid="coordinator-not-watched"')
    expect(closed).toContain('coordinator.state.not_watched')
    expect(closed).not.toContain('coordinator-pause')
    const open = await board({ view: sampleView(now, { budget: { usd: 4.2, capUsd: 0, minutes: 212, capMinutes: 0 } }) })
    expect(open).toContain('coordinator.budgetUsdNoCap(used=4.20)')
    expect(open).toContain('coordinator.budgetMinutesNoCap(used=212)')
    expect(open).not.toContain('coordinator.budgetUsd(')
    const capped = await board({ view: sampleView(now) })
    expect(capped).toContain('coordinator.budgetUsd(used=4.20,cap=15)')
  })

  it('phase titles, summaries and reasons are text, never HTML', async () => {
    const v = sampleView(now)
    v.phases[0]!.title = '<img src=x onerror=alert(1)>'
    v.questions[0]!.summary = '<script>alert(1)</script>'
    v.log[0]!.reason = '<b>bold</b>'
    const html = await board({ view: v })
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('&lt;img src=x')
    for (const f of ['workItem/CoordinatorBoard', 'workItem/CoordinatorPanel', 'workItem/CoordinatorAsk', 'workItem/CoordinatorReview', 'task/CodeReviewForm', 'todo/CoordinatorQuestions', 'settings/CoordinatorCard', 'project/CoordinatorSettings']) {
      expect(readFileSync(new URL(`../app/components/${f}.vue`, import.meta.url), 'utf8'), f).not.toMatch(/v-html|innerHTML/)
    }
  })
})

describe('coordinator board, phase B (act and ask)', () => {
  const ask = (props: Record<string, unknown>) => renderToString(CoordinatorAsk, { props: { now, ...props }, global: { plugins: [createVuetify({ components })], components: { NuxtLink } } })

  it('log texts for actions, questions and answers; the question text carries its counts', () => {
    const v = sampleActView(now)
    expect(logText(v.log[0]!, String)).toMatchObject({ key: 'coordinator.log.asked', params: { phase: 3, person: 'สมชาย ใจดี' }, inner: { key: 'coordinator.ask.short.checks_failing' } })
    expect(logText(v.log[1]!, String)).toMatchObject({ key: 'coordinator.log.acted.retry', params: { phase: 2, runner: 'lab-mac-02' } })
    expect(logText(v.log[3]!, String)).toMatchObject({ key: 'coordinator.log.acted.movePerson', params: { name: 'วิภา ทองดี' } })
    expect(logText(v.log[4]!, String)).toMatchObject({ key: 'coordinator.log.answered', inner: { key: 'coordinator.choice.move_now' } })
    // Unknown values from core never become a key of their own.
    expect(logText({ ...v.log[1]!, params: { action: '__proto__' } }, String).key).toBe('coordinator.log.acted.nudge')
    expect(askText({ reason: 'repeated_rework', params: { attempts: 4 } })).toEqual({ key: 'coordinator.ask.reason.repeated_rework', params: expect.objectContaining({ rounds: 3 }) })
  })

  it('shows its questions with the recommended choice and why, held phases, counters and phase hold buttons', async () => {
    const html = await board({ view: sampleActView(now) })
    expect(html).toContain('coordinator.asks(n=1)')
    expect(html.split('data-testid="coordinator-ask"').length - 1).toBe(2)
    expect(html.split('data-testid="coordinator-choice"').length - 1).toBe(4)
    expect(html).toContain('coordinator.ask.recommendedAi')
    expect(html).toContain('data-testid="coordinator-ai-reason"')
    expect(html).toContain('ตั้งเวลาส่งข้อความเตือน')
    expect(html).toContain('coordinator.holdAsking')
    expect(html).toContain('coordinator.counters(retries=1,maxRetries=2,moves=1,maxMoves=2)')
    expect(html).toContain('data-testid="coordinator-phase-resume"')
    expect(html).toContain('data-testid="coordinator-phase-hold"')
    expect(html).toContain('data-testid="coordinator-answered"')
    expect(html).toContain('coordinator.acting.propose')
    expect(html).toContain('coordinator.log.acted.retry(')
  })

  it('a reached cap, rules only, and people who do not plan', async () => {
    const capped = await board({ view: sampleActView(now, { acting: 'budget' }) })
    expect(capped).toContain('data-testid="coordinator-budget-stop"')
    expect(capped).toContain('coordinator.acting.budget')
    const rules = await board({ view: sampleActView(now, { rulesOnly: true }) })
    expect(rules).toContain('data-testid="coordinator-rules-only"')
    const reader = await board({ view: sampleActView(now, { canControl: false }) })
    expect(reader).not.toContain('coordinator-phase-hold')
    const q = sampleActView(now).asks[0]!
    const notMine = await ask({ ask: { ...q, canAnswer: false } })
    expect(notMine).not.toContain('data-testid="coordinator-answer"')
    expect(notMine).toContain('coordinator.ask.notYours')
    const mine = await ask({ ask: q, itemTitle: 'OPD-214', projectName: 'OPD Digital' })
    expect(mine).toContain('data-testid="coordinator-answer"')
    expect(mine).toContain('data-testid="coordinator-forward"')
    expect(mine).toContain('OPD-214')
  })

  it('take over and split are planners\' choices; take over can name who gets the phase; a taken-over phase can be given back', async () => {
    const v = sampleActView(now)
    const q = v.asks[0]!
    // A developer asked: the planner choices are disabled and the first choice they may make is picked.
    const dev = await ask({ ask: { ...q, canPlan: false } })
    expect(dev).toContain('data-testid="coordinator-planner-only"')
    expect(dev).toContain('coordinator.effect.retry')
    expect(dev).not.toContain('data-testid="coordinator-assign-to"')
    // A planner with take over picked chooses who gets the phase.
    const pm = await ask({ ask: { ...q, recommended: 'take_over' }, assignees: [{ id: '00000000-0000-4000-8000-000000000001', name: 'วิภา ทองดี' }] })
    expect(pm).not.toContain('coordinator-planner-only')
    expect(pm).toContain('data-testid="coordinator-assign-to"')
    const manual = await board({ view: { ...v, phases: v.phases.map((p, i) => (i === 1 ? { ...p, manual: true, hold: null } : p)) } })
    expect(manual).toContain('data-testid="coordinator-give-back"')
    expect(manual).toContain('coordinator.giveBack')
    // Log texts for a hand-off, a give back, a stop and a question moved for lost access.
    const e = { ...v.log[1]!, kind: 'person' as const, actorName: 'วิภา ทองดี' }
    expect(logText({ ...e, params: { action: 'take_over', phase: 2 } }, String).key).toBe('coordinator.log.acted.take_overPerson')
    expect(logText({ ...e, params: { action: 'give_back', phase: 2 } }, String).key).toBe('coordinator.log.acted.give_backPerson')
    expect(logText({ ...e, kind: 'system', code: 'withdrawn', params: { why: 'stopped' } }, String).key).toBe('coordinator.log.withdrawnStopped')
    expect(logText({ ...e, kind: 'system', code: 'withdrawn', params: { why: 'runner_back' } }, String).key).toBe('coordinator.log.withdrawnRunnerBack')
    expect(logText({ ...e, kind: 'system', code: 'phase_resume', params: { why: 'stopped' } }, String).key).toBe('coordinator.log.phaseReleased')
    expect(logText({ ...e, kind: 'system', code: 'forwarded', params: { why: 'no_access', person: 'PM' } }, String)).toMatchObject({ key: 'coordinator.log.rerouted', params: { person: 'PM' } })
  })

  it('the AI\'s reason and draft are text, never HTML', async () => {
    const q = sampleActView(now).asks[0]!
    const html = await ask({ ask: { ...q, aiReason: '<img src=x onerror=alert(1)>', split: { first: { title: '<script>alert(1)</script>', scope: '' }, second: { title: 'b', scope: '' } } } })
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>alert')
    expect(html).toContain('&lt;img src=x')
  })
})

describe('coordinator board, phase C (independent review)', () => {
  const review = (props: Record<string, unknown>) => renderToString(CoordinatorReview, { props: { now, ...props }, global: { plugins: [createVuetify({ components })] } })

  it('log texts for a review round, its verdict, a skip, the limit and the fix sent back', () => {
    const v = sampleReviewView(now)
    expect(logText(v.log[0]!, String)).toMatchObject({ key: 'coordinator.log.acted.review_fix', params: { phase: 2 } })
    expect(logText(v.log[1]!, String)).toEqual({ key: 'coordinator.log.review_done.blocking', params: { phase: 2, round: 2, max: 3, blocking: 1, shouldFix: 1, notes: 1 } })
    const started = v.log.find((l) => l.code === 'review_started')!
    expect(logText(started, String)).toEqual({ key: 'coordinator.log.review_started', params: { phase: 2, round: 2, max: 3 } })
    const e = { ...started, code: 'review_skipped' as const }
    expect(logText({ ...e, params: { why: 'no_ai', phase: 2 } }, String).key).toBe('coordinator.log.review_skipped.no_ai')
    expect(logText({ ...e, params: { why: 'whatever', phase: 2 } }, String).key).toBe('coordinator.log.review_skipped.cancelled')
    expect(logText({ ...e, code: 'review_limit', params: { max: 3, phase: 2 } }, String)).toEqual({ key: 'coordinator.log.review_limit', params: { phase: 2, max: 3 } })
  })

  it('the phase card shows the round, verdict and counts; the findings open on a click', async () => {
    const html = await board({ view: sampleReviewView(now) })
    expect(html.split('data-testid="coordinator-review"').length - 1).toBe(2)
    expect(html).toContain('coordinator.review.round(n=2,max=3)')
    expect(html).toContain('coordinator.review.state.blocking')
    expect(html).toContain('coordinator.review.state.clean')
    expect(html).toContain('coordinator.review.count.blocking(n=1)')
    expect(html).toContain('data-testid="coordinator-review-sent"')
    expect(html).not.toContain('data-testid="coordinator-finding"')
    expect(html).not.toContain('coordinator-review-never')
  })

  it('a noAi project: the panel says there is no AI review', async () => {
    const v = sampleActView(now, { phases: sampleActView(now).phases.map((p) => ({ ...p, reviewOff: 'no_ai' as const })) })
    const html = await board({ view: v })
    expect(html).toContain('coordinator.review.off.no_ai')
    expect(html).not.toContain('coordinator.review.round')
  })

  it('full view: every finding with severity, file:line, scenario and fix; it never approves; same model flagged', async () => {
    const html = await review({ review: sampleReview(now, { sameModel: true }) })
    expect(html.split('data-testid="coordinator-finding"').length - 1).toBe(3)
    expect(html).toContain('apps/liff/src/api/slots.ts:42')
    expect(html).toContain('coordinator.review.severity.should_fix')
    expect(html).toContain('coordinator.review.scenario')
    expect(html).toContain('data-testid="coordinator-review-never"')
    expect(html).toContain('data-testid="coordinator-review-same-model"')
    expect(html).toContain('coordinator.review.by(runner=build-linux-01,model=claude-opus-5-5)')
    const limit = await review({ review: sampleReview(now, { round: 3 }), off: 'limit' })
    expect(limit).toContain('coordinator.review.off.limit')
  })

  it('D3: a held gate says the code review waits, with a skip for planners; an open one says why', async () => {
    const since = new Date(now.getTime() - 30 * 60_000).toISOString()
    const held = await review({ review: sampleReview(now), gate: { state: 'held', since, reason: null, byName: null, note: null, canSkip: true } })
    expect(held).toContain('data-gate="held"')
    expect(held).toContain('coordinator.review.gate.held')
    expect(held).toContain('data-testid="coordinator-review-skip"')
    const notMine = await review({ review: sampleReview(now), gate: { state: 'held', since, reason: null, byName: null, note: null, canSkip: false } })
    expect(notMine).not.toContain('coordinator-review-skip')
    const skipped = await review({ review: null, gate: { state: 'open', since, reason: 'skipped', byName: 'วิภา', note: '<b>ด่วน</b>', canSkip: false } })
    expect(skipped).toContain('coordinator.review.gate.reason.skipped')
    expect(skipped).toContain('coordinator.review.gate.by(name=วิภา)')
    expect(skipped).toContain('&lt;b&gt;ด่วน')
    const noAi = await review({ review: null, off: 'no_ai', gate: { state: 'open', since, reason: 'no_ai', byName: null, note: null, canSkip: false } })
    expect(noAi).toContain('coordinator.review.gate.reason.no_ai')
    // The panel's card shows it too, and the log says why it opened.
    const v = sampleReviewView(now)
    expect(await board({ view: v })).toContain('data-testid="coordinator-review-gate"')
    expect(logText({ ...v.log[0]!, code: 'review_gate', kind: 'person', actorName: 'วิภา', params: { reason: 'skipped', phase: 2 } }, String)).toEqual({ key: 'coordinator.log.review_gate.skipped', params: { phase: 2, name: 'วิภา' } })
    expect(askText({ reason: 'review_limit', params: { rounds: 3, findings: 2 } }).params).toMatchObject({ rounds: 3, findings: 2 })
  })

  it('findings attached to an open code review (not sent back), and the gate opened unchanged or after the wait', async () => {
    const since = new Date(now.getTime() - 30 * 60_000).toISOString()
    const attached = await review({ review: sampleReview(now, { sentBack: false, attached: true }) })
    expect(attached).toContain('data-testid="coordinator-review-attached"')
    expect(attached).not.toContain('coordinator-review-sent')
    for (const reason of ['unchanged', 'timeout'] as const) {
      expect(await review({ review: null, gate: { state: 'open', since, reason, byName: null, note: null, canSkip: false } })).toContain(`coordinator.review.gate.reason.${reason}`)
      expect(logText({ ...sampleReviewView(now).log[0]!, code: 'review_gate', kind: 'system', params: { reason, phase: 2 } }, String).key).toBe(`coordinator.log.review_gate.${reason}`)
    }
    expect(logText({ ...sampleReviewView(now).log[0]!, code: 'acted', kind: 'auto', params: { action: 'review_attach', phase: 2 } }, String).key).toBe('coordinator.log.acted.review_attach')
  })

  it('findings are the reviewer\'s text, never HTML', async () => {
    const r = sampleReview(now, { summary: '<script>alert(1)</script>' })
    r.findings[0] = { ...r.findings[0]!, title: '<img src=x onerror=alert(1)>', file: '<b>f</b>', scenario: '<a href="javascript:x">y</a>' }
    const html = await review({ review: r })
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('<a href="javascript')
    expect(html).toContain('&lt;img src=x')
  })

  it('the code-review task shows the review of a phase item above the checklist, and nothing for other items', async () => {
    const props = { modelValue: { view: 'code-review', version: 1, checks: [], comments: [] }, workItemId: '00000000-0000-4000-8000-000000000012', code: { repos: [], issues: [], connected: true, imported: null, mergeRequests: [] } }
    const g = { global: { plugins: [createVuetify({ components })], components: { WorkItemCoordinatorReview: CoordinatorReview } } }
    const shown = await renderToString(CodeReviewForm, { props: { ...props, reviews: { phase: true, rounds: [sampleReview(now)], off: null, maxRounds: 3 } }, ...g })
    expect(shown).toContain('data-testid="code-review-independent"')
    expect(shown.indexOf('code-review-independent')).toBeLessThan(shown.indexOf('code-review-checks'))
    expect(shown).toContain('data-testid="coordinator-review-never"')
    const noAi = await renderToString(CodeReviewForm, { props: { ...props, reviews: { phase: true, rounds: [], off: 'no_ai', maxRounds: 3 } }, ...g })
    expect(noAi).toContain('coordinator.review.off.no_ai')
    const skipped = await renderToString(CodeReviewForm, { props: { ...props, reviews: { phase: true, rounds: [sampleReview(now)], off: 'limit', maxRounds: 3, gate: { state: 'open', since: now.toISOString(), reason: 'limit', byName: 'วิภา', note: null, canSkip: false } } }, ...g })
    expect(skipped).toContain('coordinator.review.gate.reason.limit')
    expect(skipped.split('data-testid="coordinator-finding"').length - 1).toBe(3)
    const other = await renderToString(CodeReviewForm, { props: { ...props, reviews: { phase: false, rounds: [], off: null, maxRounds: 3 } }, ...g })
    expect(other).not.toContain('code-review-independent')
  })
})

describe('coordinator settings card', () => {
  it('project: the switch and caps with the department as placeholder; department: the kill switch', async () => {
    const dept = { killSwitch: false, capUsd: 15, capRunnerMinutes: 600 }
    const project = await render(CoordinatorCard, { mode: 'project', value: { enabled: false, capUsd: null, capRunnerMinutes: null }, department: dept, editable: true })
    expect(project).toContain('coordinator.settings.enabled')
    expect(project).toContain('placeholder="15"')
    expect(project).toContain('data-testid="coordinator-save"')
    const readOnly = await render(CoordinatorCard, { mode: 'project', value: { enabled: true, capUsd: 5, capRunnerMinutes: null }, department: dept, editable: false })
    expect(readOnly).not.toContain('data-testid="coordinator-save"')
    const unlimited = await render(CoordinatorCard, { mode: 'project', value: { enabled: true, capUsd: null, capRunnerMinutes: null }, department: { ...dept, capUsd: 0 }, editable: true })
    expect(unlimited).toContain('placeholder="coordinator.settings.noCap"')
    const department = await render(CoordinatorCard, { mode: 'department', value: dept, editable: true })
    expect(department).toContain('coordinator.settings.killSwitch')
  })
})
