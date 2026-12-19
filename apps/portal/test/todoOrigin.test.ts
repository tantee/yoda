import { describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { defineComponent, h } from 'vue'
import { renderToString } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import type { TaskWithContext, TodoWorkItem } from '@yoda/shared'
import { useI18n } from './support/imports'
import ProjectMark from '../app/components/ProjectMark.vue'
import PriorityMark from '../app/components/PriorityMark.vue'
import StatusChip from '../app/components/StatusChip.vue'
import StepTrack from '../app/components/StepTrack.vue'
import { reviewSteps } from '../app/utils/stepReview'

// 1.102.0: To-do rows lead with where a task comes from; the task page's stepper opens earlier steps.
for (const [k, v] of Object.entries(vue)) if (/^(ref|computed|watch|onMounted|onBeforeUnmount)$/.test(k)) vi.stubGlobal(k, v)
vi.stubGlobal('useI18n', useI18n)
vi.stubGlobal('useDateFormat', () => ({ date: (v: unknown) => String(v), dateTime: (v: unknown) => String(v) }))

const NuxtLink = defineComponent({ props: { to: String }, setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) })
const TodoWaiting = defineComponent({ setup: () => () => h('span', 'waiting') })
const mount = async (C: vue.Component, props: Record<string, unknown>) =>
  renderToString(C, { props, global: { plugins: [createVuetify({ components })], components: { NuxtLink, ProjectMark, PriorityMark, StatusChip, StepTrack, TodoWaiting } } })

const steps = [
  { key: 'intake', name: { th: 'รับเรื่อง', en: 'Intake' }, status: 'done' as const },
  { key: 'dev', name: { th: 'พัฒนา', en: 'Develop' }, status: 'current' as const },
  { key: 'qc', name: { th: 'ทดสอบ', en: 'Test' }, status: 'pending' as const },
]
const task = (over: Partial<TaskWithContext>): TaskWithContext =>
  ({
    id: 't1', workItemId: 'w1', projectId: 'p1', projectName: 'T-HIS', workItemTitle: 'ระบบยา: ข้อมูลการแพ้ยา', workItemPriority: 'normal',
    stepKey: 'dev', title: { th: 'ตรวจโค้ด', en: 'Review code' }, state: 'open', executor: 'human', proposedAssigneeId: null, viewerIsRequester: false, ...over,
  }) as TaskWithContext
const item: TodoWorkItem = { id: 'w1', title: 'x', projectId: 'p1', projectName: 'T-HIS', priority: 'normal', targetDate: null, steps, streamName: 'คลังยา', phase: { parentId: 'w0', parentTitle: 'ระบบยาใหม่', position: 2, total: 3 } }

describe('To-do rows (1.102.0)', async () => {
  const TaskRows = (await import('../app/components/todo/TaskRows.vue')).default
  it('lead with the project mark, stream and phase, then the work item (linked), then the step and task', async () => {
    const html = await mount(TaskRows, { rows: [task({})], mode: 'mine', items: { w1: item } })
    expect(html).toContain('href="/projects/p1"')
    expect(html).toContain('>TH</span>')
    expect(html).toContain('คลังยา')
    expect(html).toContain('todo.phaseOf(n=2,total=3,title=ระบบยาใหม่)')
    expect(html).toContain('href="/work-items/w0"')
    expect(html).toMatch(/href="\/work-items\/w1"[^>]*>ระบบยา: ข้อมูลการแพ้ยา</)
    expect(html).toMatch(/href="\/todo\/t1"[\s\S]*พัฒนา ·[\s\S]*ตรวจโค้ด/)
    expect(html.indexOf('project-mark')).toBeLessThan(html.indexOf('todo-work-link'))
  })
  it('without the item\'s context (requester view) nothing links to the project or work item', async () => {
    const html = await mount(TaskRows, { rows: [task({})], mode: 'mine', items: {} })
    expect(html).not.toContain('href="/projects/p1"')
    expect(html).not.toContain('href="/work-items/w1"')
    expect(html).toContain('href="/todo/t1"')
  })
  it('grouped by project: one header per project, rows without their own project mark', async () => {
    const rows = [task({}), task({ id: 't2', workItemId: 'w2', workItemTitle: 'ใบนัด' }), task({ id: 't3', projectId: 'p2', projectName: 'Data Warehouse', workItemId: 'w3' })]
    const html = await mount(TaskRows, { rows, mode: 'mine', items: { w1: item }, groupBy: 'project' })
    expect(html).toContain('data-testid="todo-group-p1"')
    expect(html).toContain('data-testid="todo-group-p2"')
    expect(html).toContain('todo.groupCount(n=2)')
    expect(html.split('data-testid="project-mark"').length - 1).toBe(2)
  })
  it('grouped by work item: the header names the work, rows show only their step', async () => {
    const html = await mount(TaskRows, { rows: [task({})], mode: 'mine', items: { w1: item }, groupBy: 'work' })
    expect(html).toContain('data-testid="todo-group-w1"')
    expect(html).not.toContain('todo-work-link')
    expect(html).toContain('href="/todo/t1"')
  })
  it('stacked rows on narrow screens keep the same origin line', async () => {
    const html = await mount(TaskRows, { rows: [task({})], mode: 'mine', items: { w1: item }, stacked: true })
    expect(html).toContain('todo-origin')
    expect(html).toContain('todo.phaseShort(n=2,total=3)')
    expect(html).toContain('todo-work-link')
  })
})

describe('task page stepper (1.102.0)', async () => {
  const StepNav = (await import('../app/components/task/StepNav.vue')).default
  const list = reviewSteps(steps, [
    { id: 'a', stepKey: 'intake', templateTaskKey: 'accept', attempt: 1, createdAt: '1' },
    { id: 'b', stepKey: 'dev', templateTaskKey: 'review', attempt: 1, createdAt: '2' },
  ] as never)
  it('marks this task\'s step, lets done steps open and keeps steps still to come shut', async () => {
    const html = await mount(StepNav, { steps: list, own: 'dev', selected: null })
    expect(html).toMatch(/data-testid="step-nav-dev"[^>]*data-status="current"/)
    expect(html).toMatch(/aria-current="step"[^>]*data-testid="step-nav-dev"/)
    expect(html).toContain('task.steps.thisTask')
    expect(html).toMatch(/disabled[^>]*data-testid="step-nav-qc"/)
    expect(html).not.toMatch(/disabled[^>]*data-testid="step-nav-intake"/)
    expect(html).not.toContain('step-nav-back')
  })
  it('while an earlier step is open it says so and offers the way back', async () => {
    const html = await mount(StepNav, { steps: list, own: 'dev', selected: 'intake' })
    expect(html).toContain('task.steps.viewing')
    expect(html).toContain('data-testid="step-nav-back"')
  })
})
