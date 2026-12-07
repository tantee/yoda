import { readFileSync } from 'node:fs'
import type { MyStats, TaskKudos, TaskTip } from '@yoda/shared'
import { renderToString } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import KudosForm from '../app/components/task/KudosForm.vue'
import KudosList from '../app/components/task/KudosList.vue'
import TipsCard from '../app/components/task/TipsCard.vue'
import MonthCard from '../app/components/me/MonthCard.vue'
import ProgressPanel from '../app/components/me/ProgressPanel.vue'
import { kudosPayload, mayPraise } from '../app/utils/motivation'
import { render } from './support/render'

const kudos = (over: Partial<TaskKudos> = {}): TaskKudos => ({
  id: crypto.randomUUID(),
  kind: 'kudos',
  taskId: crypto.randomUUID(),
  taskTitle: { th: 'เขียนโค้ด', en: 'Write code' },
  workItemTitle: 'นัดผ่าน LINE',
  giver: { id: crypto.randomUUID(), displayName: 'วิภา' },
  receiver: { id: crypto.randomUUID(), displayName: 'สมชาย' },
  tags: ['clean-code'],
  note: 'อ่านง่าย',
  createdAt: '2026-12-07T03:00:00.000Z',
  ...over,
})
const month = (m: string, done: number, firstTime: number, k = 0) => ({ month: m, done, firstTime, kudos: k })
const stats = (badges: MyStats['badges']): MyStats => ({
  month: month('2026-12', 4, 3, 1),
  months: [month('2026-07', 0, 0), month('2026-08', 2, 2), month('2026-09', 5, 4), month('2026-10', 3, 1), month('2026-11', 6, 6), month('2026-12', 4, 3, 1)],
  recent: [kudos()],
  badges,
})

describe('ทำได้ดี and ขอบคุณทีม', () => {
  it('sends a kudos only when switched on with a tag or a note', () => {
    expect(kudosPayload({ on: false, tags: ['clear'], note: 'x' })).toBeNull()
    expect(kudosPayload({ on: true, tags: [], note: '  ' })).toBeNull()
    expect(kudosPayload({ on: true, tags: ['clear', 'clear'], note: ' ดีมาก ' })).toEqual({ tags: ['clear'], note: 'ดีมาก' })
  })
  it('the form offers the fixed tags and a note only once switched on', async () => {
    const off = await render(KudosForm, { modelValue: { on: false, tags: [], note: '' }, kind: 'kudos' })
    expect(off).toContain('motivation.kudos.toggle.kudos')
    expect(off).not.toContain('data-testid="kudos-tag"')
    const on = await render(KudosForm, { modelValue: { on: true, tags: ['clear'], note: '' }, kind: 'thanks' })
    expect(on.split('data-testid="kudos-tag"').length - 1).toBe(4)
    expect(on).not.toContain('motivation.tag.clean-code')
    expect(on).toContain('motivation.kudos.hint.thanks')
    const colleague = await render(KudosForm, { modelValue: { on: true, tags: [], note: '' }, kind: 'kudos' })
    expect(colleague.split('data-testid="kudos-tag"').length - 1).toBe(8)
    expect(on).toContain('data-testid="kudos-note"')
  })
  it('lists kudos as plain text, a note never as HTML', async () => {
    const html = await render(KudosList, { taskId: crypto.randomUUID(), kudos: [kudos({ note: '<img src=x onerror=alert(1)>' }), kudos({ kind: 'thanks', tags: [] })] })
    expect(html.split('data-testid="kudos-item"').length - 1).toBe(2)
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x')
    expect(html).toContain('motivation.tag.clean-code')
    expect(html).toContain('mdi-hand-heart-outline')
    expect(await render(KudosList, { taskId: crypto.randomUUID(), kudos: [] })).not.toContain('kudos-list')
  })
})

describe('learning tips', () => {
  const tip = (over: Partial<TaskTip>): TaskTip => ({ entryId: crypto.randomUUID(), title: 'แนวทาง', teaser: 'ดูเทสต์ก่อน', department: true, projectId: null, ...over })
  it('links a department tip to the shared space and a project tip to its project, and says learn more after a send-back', async () => {
    const p = crypto.randomUUID()
    const a = tip({})
    const b = tip({ department: false, projectId: p, title: 'ของโครงการ' })
    const html = await render(TipsCard, { taskId: crypto.randomUUID(), projectId: p, tips: [a, b], sentBack: true })
    expect(html).toContain(`/shared?tab=knowledge&amp;entry=${a.entryId}`)
    expect(html).toContain(`/projects/${p}/knowledge/${b.entryId}`)
    expect(html).toContain('motivation.tips.afterSendBack')
    expect(await render(TipsCard, { taskId: crypto.randomUUID(), projectId: p, tips: [] })).not.toContain('tips-card')
  })
})

describe('my progress', () => {
  it('shows the month, six months and the latest kudos, and badges only when they are on', async () => {
    const off = await render(ProgressPanel, { stats: stats(null) })
    expect(off).toContain('data-testid="stat-done"')
    expect(off.split('<li').length - 1).toBeGreaterThanOrEqual(6)
    expect(off).toContain('motivation.private')
    expect(off).not.toContain('stat-badges')
    const on = await render(ProgressPanel, {
      stats: stats({
        streakWeeks: 3,
        items: [
          { key: 'first-criteria', earnedAt: '2026-11-02T00:00:00.000Z', progress: null },
          { key: 'first-pass-10', earnedAt: null, progress: { n: 7, of: 10 } },
          { key: 'first-kudos', earnedAt: '2026-12-01T00:00:00.000Z', progress: null },
          { key: 'evidence', earnedAt: null, progress: null },
        ],
      }),
    })
    expect(on).toContain('motivation.badges.streak(n=3)')
    expect(on.split('data-testid="badge"').length - 1).toBe(4)
    expect(on).toContain('(7/10)')
  })
  it('the to-do card links to the progress page', async () => {
    const NuxtLink = defineComponent({ props: { to: String }, setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) })
    const html = await renderToString(MonthCard, { props: { stats: stats(null) }, global: { plugins: [createVuetify({ components })], components: { NuxtLink } } })
    expect(html).toContain('href="/progress"')
    expect(html).toContain('motivation.card.title')
  })
  it('no new component renders raw HTML', () => {
    for (const f of ['task/KudosForm', 'task/KudosList', 'task/TipsCard', 'me/MonthCard', 'me/ProgressPanel']) {
      expect(readFileSync(new URL(`../app/components/${f}.vue`, import.meta.url), 'utf8'), f).not.toMatch(/v-html|innerHTML/)
    }
    expect(readFileSync(new URL('../app/pages/progress.vue', import.meta.url), 'utf8')).not.toMatch(/v-html|innerHTML/)
  })
})

describe('mayPraise', () => {
  it('offers ทำได้ดี only for work someone else did by hand; a requester always thanks the team', () => {
    expect(mayPraise(true, [{ executor: 'human', byViewer: false }])).toBe(true)
    // A QC closing a defect they retested themselves: nobody would receive it.
    expect(mayPraise(true, [{ executor: 'human', byViewer: true }])).toBe(false)
    expect(mayPraise(true, [{ executor: 'ai', byViewer: false }])).toBe(false)
    expect(mayPraise(true, [])).toBe(false)
    expect(mayPraise(false, [])).toBe(true)
  })
})
