// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flushPromises, mount } from '@vue/test-utils'
import type { RunnerMinutesUse } from '@yoda/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ProjectRunnerMinutes from '../app/components/project/RunnerMinutes.vue'
import RunnerMinutesNote from '../app/components/RunnerMinutesNote.vue'
import RunnerMinutesCard from '../app/components/settings/RunnerMinutesCard.vue'
import { minutesLines, minutesSetting, parseRunnerMinutes } from '../app/utils/runnerMinutes'
import { auditLine } from '../app/utils/settings'
import { apiCalls, setApiResponder } from './support/imports'

/** 1.122.3: runner minutes a month — the department's default, a project's own number or no limit, and who can raise it. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const use = (over: Partial<RunnerMinutesUse> = {}): RunnerMinutesUse => ({ projectId: 'p1', used: 10, limit: 3000, source: 'default', level: 'ok', department: null, canChange: false, ...over })
const at = (component: unknown, props: Record<string, unknown>) =>
  mount(component as never, { props: props as never, attachTo: document.body, global: { plugins: [createVuetify({ components, directives })], components: { RunnerMinutesNote } as never, stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
const patches = () => apiCalls.filter((c) => (c.opts as { method?: string } | undefined)?.method === 'PATCH').map((c) => [c.url, (c.opts as { body: unknown }).body])

afterEach(() => {
  document.body.innerHTML = ''
  apiCalls.length = 0
  setApiResponder(null)
  vi.restoreAllMocks()
})

describe('what a person types', () => {
  it('whole minutes from 0 to 45,000, nothing else', () => {
    for (const [raw, n] of [['0', 0], ['3000', 3000], [' 45000 ', 45000], [600, 600]] as const) expect(parseRunnerMinutes(raw)).toBe(n)
    for (const raw of ['', '-1', '1.5', '1e3', '45001', 'abc', '3,000', null, undefined]) expect(parseRunnerMinutes(raw), String(raw)).toBeNull()
  })
})

describe('the note beside work that stops for them', () => {
  it('one line per limit that is nearly or fully used, each with its own setting', () => {
    expect(minutesLines(use())).toEqual([])
    expect(minutesLines(use({ used: 2400, level: 'near', department: { used: 5000, limit: 5000, level: 'used_up' } }))).toEqual([
      { of: 'project', level: 'near', used: 2400, limit: 3000 },
      { of: 'department', level: 'used_up', used: 5000, limit: 5000 },
    ])
    expect(minutesSetting('project', 'p1')).toBe('/projects/p1?tab=ai')
    expect(minutesSetting('department', 'p1')).toBe('/admin/settings/ai')
  })

  it('an admin gets the links, everyone else who can raise it', () => {
    const minutes = use({ used: 3000, level: 'used_up', department: { used: 4100, limit: 5000, level: 'near' } })
    const admin = at(RunnerMinutesNote, { projectId: 'p1', minutes: { ...minutes, canChange: true } })
    expect(admin.findAll('[data-testid="runner-minutes-change"]').map((a) => a.attributes('href'))).toEqual(['/projects/p1?tab=ai', '/admin/settings/ai'])
    expect(admin.find('[data-testid="runner-minutes-who"]').exists()).toBe(false)
    expect(admin.text()).toContain('ai.runnerMinutes.note.project.used_up(used=3,000,limit=3,000)')
    const onSettings = at(RunnerMinutesNote, { projectId: 'p1', minutes: { ...minutes, canChange: true }, onSettings: true })
    expect(onSettings.findAll('a').map((a) => a.attributes('href'))).toEqual(['/admin/settings/ai'])
    const pm = at(RunnerMinutesNote, { projectId: 'p1', minutes })
    expect(pm.findAll('a')).toHaveLength(0)
    expect(pm.get('[data-testid="runner-minutes-who"]').text()).toBe('ai.runnerMinutes.note.who')
  })

  it('nothing while there is room; work that stopped reads the numbers now and says when there is room again', async () => {
    expect(at(RunnerMinutesNote, { projectId: 'p1', minutes: use() }).find('[data-testid="runner-minutes-note"]').exists()).toBe(false)
    setApiResponder(() => use({ used: 700, limit: 3000 }))
    const w = at(RunnerMinutesNote, { projectId: 'p1', stopped: true })
    await flushPromises()
    expect(apiCalls.map((c) => c.url)).toEqual(['/projects/p1/runner-minutes'])
    expect(w.get('[data-testid="runner-minutes-room"]').text()).toBe('ai.runnerMinutes.note.room(used=700,limit=3,000)')
  })
})

describe("a project's limit", () => {
  const project = (over = {}) => ({ id: 'p1', runnerMinutesSource: 'default', runnerMinutesBudget: 3000, runnerMinutesDefault: 3000, ...over })
  const open = async (over = {}, canManage = true, u = use()) => {
    setApiResponder((_url, opts) => (opts ? undefined : u))
    const w = at(ProjectRunnerMinutes, { project: project(over), canManage })
    await flushPromises()
    return w
  }
  const pick = (w: Awaited<ReturnType<typeof open>>, v: string) => w.get(`[data-testid="minutes-source-${v}"] input`).setValue(true)

  it('says which of the three applies', async () => {
    expect((await open()).get('[data-testid="minutes-applies"]').text()).toBe('ai.runnerMinutes.applies.default(n=3,000)')
    expect((await open({ runnerMinutesSource: 'own', runnerMinutesBudget: 3000 })).get('[data-testid="minutes-applies"]').text()).toBe('ai.runnerMinutes.applies.own(n=3,000)')
    expect((await open({ runnerMinutesSource: 'none', runnerMinutesBudget: null })).get('[data-testid="minutes-applies"]').text()).toBe('ai.runnerMinutes.applies.none')
  })

  it('an admin gives it its own number, no limit, and the default again', async () => {
    const w = await open()
    expect(w.get('[data-testid="save-minutes"]').attributes('disabled')).toBeDefined()
    await pick(w, 'own')
    for (const bad of ['', '-5', '45001']) {
      await w.get('[data-testid="minutes-input"] input').setValue(bad)
      await w.get('[data-testid="save-minutes"]').trigger('click')
      expect(w.text(), bad).toContain('ai.runnerMinutes.invalid(max=45,000)')
    }
    expect(patches()).toEqual([])
    await w.get('[data-testid="minutes-input"] input').setValue('6000')
    await w.get('[data-testid="save-minutes"]').trigger('click')
    await flushPromises()
    await pick(w, 'none')
    await w.get('[data-testid="save-minutes"]').trigger('click')
    await flushPromises()
    const own = await open({ runnerMinutesSource: 'own', runnerMinutesBudget: 6000 })
    await pick(own, 'default')
    await own.get('[data-testid="save-minutes"]').trigger('click')
    await flushPromises()
    expect(patches()).toEqual([
      ['/projects/p1', { runnerMinutesBudget: 6000 }],
      ['/projects/p1', { runnerMinutesBudget: null }],
      ['/projects/p1', { runnerMinutesBudget: 'default' }],
    ])
    expect(own.emitted('changed')).toHaveLength(1)
  })

  it('others read it, with who can raise it; the total that comes first is said', async () => {
    const w = await open({}, false)
    expect(w.find('[data-testid="save-minutes"]').exists()).toBe(false)
    expect(w.get('[data-testid="minutes-who"]').text()).toBe('ai.runnerMinutes.note.who')
    const total = await open({}, true, use({ canChange: true, department: { used: 0, limit: 2000, level: 'ok' } }))
    expect(total.get('[data-testid="minutes-total-first"]').text()).toBe('ai.runnerMinutes.totalFirst(total=2,000)')
  })
})

describe('the department card', () => {
  const settings = (over = {}) => ({ projectRunnerMinutes: 3000, runnerMinutesBudget: null, runnerMinutes: 40, ...over })

  it('saves the default and the total each on its own, after checking them', async () => {
    setApiResponder(() => settings({ projectRunnerMinutes: 4000 }))
    const w = at(RunnerMinutesCard, { settings: settings() })
    const each = w.get('[data-testid="project-minutes-input"] input')
    await each.setValue('')
    await w.get('[data-testid="save-project-minutes"]').trigger('click')
    expect(w.text()).toContain('ai.runnerMinutes.invalid(max=45,000)')
    expect(patches()).toEqual([])
    await each.setValue('4000')
    await w.get('[data-testid="save-project-minutes"]').trigger('click')
    await flushPromises()
    await w.get('[data-testid="dept-minutes-input"] input').setValue('9000')
    await w.get('[data-testid="save-dept-minutes"]').trigger('click')
    await flushPromises()
    expect(patches()).toEqual([
      ['/admin/ai-settings', { projectRunnerMinutes: 4000 }],
      ['/admin/ai-settings', { runnerMinutesBudget: 9000 }],
    ])
    expect(w.emitted('saved')).toHaveLength(2)
  })

  it('warns while the default is above the total, also before it is saved', async () => {
    const w = at(RunnerMinutesCard, { settings: settings({ runnerMinutesBudget: 3000 }) })
    expect(w.find('[data-testid="minutes-above-total"]').exists()).toBe(false)
    await w.get('[data-testid="project-minutes-input"] input').setValue('3001')
    expect(w.get('[data-testid="minutes-above-total"]').text()).toBe('ai.runnerMinutes.aboveTotal(each=3,001,total=3,000)')
  })
})

describe('the settings log', () => {
  const line = (action: string, newValue: unknown) => auditLine({ id: 1, at: '2026-12-25T00:00:00Z', action, key: 'department', oldValue: null, newValue, oldFp: null, newFp: null, result: 'ok' } as never)
  it('shows the old and the new limit', () => {
    expect(line('department.runner_minutes', { from: null, to: 9000 })).toMatchObject({ actionKey: 'settings.audit.action.department_runner_minutes', from: '∞', to: '9000' })
    expect(line('department.project_runner_minutes', { from: 3000, to: 4000 })).toMatchObject({ from: '3000', to: '4000' })
    expect(line('project.runner_minutes', { from: { limit: 4000, source: 'default' }, to: { limit: null, source: 'none' } })).toMatchObject({ from: '4000 (default)', to: '∞' })
  })

  it('every action and every line has words in Thai and English', () => {
    for (const l of ['en', 'th']) {
      const m = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), `../i18n/locales/${l}.json`), 'utf8'))
      for (const a of ['department_runner_minutes', 'department_project_runner_minutes', 'project_runner_minutes']) expect(m.settings.audit.action[a], `${l} ${a}`).toBeTruthy()
      for (const of of ['project', 'department']) for (const k of ['near', 'used_up']) expect(m.ai.runnerMinutes.note[of][k]).toMatch(/\{used\}.*\{limit\}/)
    }
  })
})
