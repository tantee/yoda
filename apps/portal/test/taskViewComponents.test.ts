import { describe, expect, it } from 'vitest'
import Checks from '../app/components/task/Checks.vue'
import Progress from '../app/components/task/Progress.vue'
import QuestionsForm from '../app/components/task/QuestionsForm.vue'
import RequirementsForm from '../app/components/task/RequirementsForm.vue'
import { render } from './support/render'

describe('task view components', () => {
  it('Progress shows the task count and the one next action', async () => {
    const html = await render(Progress, { done: 1, total: 3, next: 'ส่งงาน' })
    expect(html).toContain('data-testid="task-progress-count"')
    expect(html).toContain('1/3')
    expect(html).toContain('ส่งงาน')
    expect(await render(Progress, { done: 0, total: 0, next: null })).not.toContain('task-next')
  })
  it('Checks ticks template items by hand and marks the form\'s own', async () => {
    const items = [
      { key: 'view.stories', label: 'มีเรื่องผู้ใช้', done: true, auto: true },
      { key: 'tpl.0', label: 'ทบทวนกับทีม', done: false, auto: false, index: 0 },
    ]
    const html = await render(Checks, { items, editable: true })
    expect(html).toContain('1/2')
    expect(html).toContain('taskView.checks.auto')
    expect(html.split('data-testid="task-check-tick"').length - 1).toBe(1)
    expect(await render(Checks, { items, editable: false })).not.toContain('task-check-tick')
  })
  it('QuestionsForm counts answered and team-decided questions', async () => {
    const html = await render(QuestionsForm, {
      modelValue: {
        view: 'questions',
        version: 1,
        answers: [
          { question: 'หอไหน?', answer: 'หอ 1', teamDecides: false },
          { question: 'ใครอนุมัติ?', answer: '', teamDecides: true },
          { question: 'เมื่อไร?', answer: '', teamDecides: false },
        ],
      },
    })
    expect(html).toContain('หอไหน?')
    expect(html.split('qf__item--done').length - 1).toBe(2)
  })
  it('RequirementsForm lists each story with its criteria', async () => {
    const html = await render(RequirementsForm, {
      modelValue: { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: 'พยาบาล', want: 'ดูเตียง', so: 'รับผู้ป่วย', ac: [{ id: 'AC-1.1', text: 'แสดงเตียง' }] }], outOfScope: ['รายงาน'], openQuestions: [] },
    })
    expect(html).toContain('US-1')
    expect(html).toContain('AC-1.1')
    expect(html).toContain('data-testid="req-outOfScope-line"')
  })
})
