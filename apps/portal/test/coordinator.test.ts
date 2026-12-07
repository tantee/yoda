import { readFileSync } from 'node:fs'
import { renderToString } from '@vue/test-utils'
import { CoordinatorLogCode, CoordinatorSignal, NotificationKind } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import CoordinatorBoard from '../app/components/workItem/CoordinatorBoard.vue'
import CoordinatorCard from '../app/components/settings/CoordinatorCard.vue'
import { logText, percent, signalText, timelineBars, worstLevel } from '../app/utils/coordinator'
import { sampleView } from '../app/mockups/coordinator/sample'
import { render } from './support/render'

// The phase coordinator panel (phase A): docs/design/phase-coordinator-proposal.md.

const now = new Date('2026-12-07T10:00:00.000Z')
const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8')) as Record<string, unknown>
const LOCALES = { th: load('th.json'), en: load('en.json') }
const lookup = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined), o)
const NuxtLink = defineComponent({ props: { to: String }, setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) })
const board = (props: Record<string, unknown>) => renderToString(CoordinatorBoard, { props: { now, ...props }, global: { plugins: [createVuetify({ components })], components: { NuxtLink } } })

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
      ...CoordinatorLogCode.options.filter((c) => !c.startsWith('signal_')).map((c) => `coordinator.log.${c}`),
      'coordinator.log.raisedPhase', 'coordinator.log.raisedItem', 'coordinator.log.clearedPhase', 'coordinator.log.clearedItem',
      ...['planned', 'waiting', 'running', 'held', 'done', 'cancelled'].map((s) => `coordinator.phaseState.${s}`),
      ...['watch', 'person', 'system'].map((k) => `coordinator.kind.${k}`),
      ...['notOn', 'alreadyPaused', 'notPaused', 'aboveDepartment'].map((k) => `coordinator.errors.${k}`),
      'events.work_item.coordinator_paused', 'events.work_item.coordinator_resumed', 'events.project.coordinator_changed',
      ...NotificationKind.options.map((k) => `notifications.kinds.${k}`),
    ]
    const src = ['workItem/CoordinatorBoard', 'workItem/CoordinatorPanel', 'settings/CoordinatorCard'].map((f) => readFileSync(new URL(`../app/components/${f}.vue`, import.meta.url), 'utf8')).join('\n')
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
    for (const f of ['workItem/CoordinatorBoard', 'workItem/CoordinatorPanel', 'settings/CoordinatorCard', 'project/CoordinatorSettings']) {
      expect(readFileSync(new URL(`../app/components/${f}.vue`, import.meta.url), 'utf8'), f).not.toMatch(/v-html|innerHTML/)
    }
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
