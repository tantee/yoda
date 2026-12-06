import { describe, expect, it } from 'vitest'
import {
  composeResultText,
  emptyViewData,
  inferTaskView,
  questionsFromText,
  TaskResult,
  TaskViewData,
  viewChecks,
  viewMisfit,
  viewText,
  workflowProblems,
  type RequirementsData,
  type WorkflowTemplateDef,
} from '../src/index.js'

const human = (key: string, extra: Record<string, unknown> = {}) => ({ key, type: 'human' as const, role: 'BA', ...extra })

describe('inferTaskView (D3)', () => {
  it('takes the built-in key, then the type', () => {
    expect(inferTaskView(human('clarify-requirements'))).toBe('requirements')
    expect(inferTaskView({ key: 'answer-questions', type: 'human', role: 'REQUESTER' })).toBe('questions')
    expect(inferTaskView({ key: 'verify', type: 'human', role: 'QC' })).toBe('verify')
    expect(inferTaskView({ key: 'approve-release', type: 'approval', role: 'QC' })).toBe('approval')
    expect(inferTaskView({ key: 'review-code', type: 'review', role: 'DEV' })).toBe('code-review')
    expect(inferTaskView(human('do-task'))).toBe('text')
  })

  it('makes a person task with test cases a testing task', () => {
    expect(inferTaskView(human('custom-check'), { testCases: true })).toBe('verify')
    expect(inferTaskView(human('custom-check'))).toBe('text')
  })

  it('prefers the template view when it fits, never on AI tasks', () => {
    expect(inferTaskView(human('my-task', { view: 'requirements' }))).toBe('requirements')
    expect(inferTaskView({ key: 'draft-requirements', type: 'ai', role: 'BA', view: 'requirements' })).toBe('text')
    // a view that does not fit is ignored
    expect(inferTaskView(human('my-task', { view: 'approval' }))).toBe('text')
    // answer-questions run by staff is not a requester question view
    expect(inferTaskView(human('answer-questions'))).toBe('text')
  })
})

describe('viewMisfit', () => {
  it('keeps decisions, work and requester views apart', () => {
    expect(viewMisfit({ key: 'x', type: 'ai', role: 'BA' }, 'requirements')).toBe('view_ai')
    expect(viewMisfit(human('x'), 'approval')).toBe('view_decision')
    expect(viewMisfit({ key: 'x', type: 'approval', role: 'PM' }, 'requirements')).toBe('view_not_decision')
    expect(viewMisfit(human('x'), 'questions')).toBe('view_requester')
    expect(viewMisfit({ key: 'x', type: 'approval', role: 'REQUESTER' }, 'acceptance')).toBeNull()
    expect(viewMisfit(human('x'), 'text')).toBeNull()
  })
})

const reqs: RequirementsData = {
  view: 'requirements',
  version: 1,
  stories: [
    {
      id: 'US-1',
      role: 'ผู้ป่วยที่ผูก LINE แล้ว',
      want: 'เลือกวันนัดเอง',
      so: 'ไม่ต้องโทรมา',
      ac: [
        { id: 'AC-1.1', text: 'วันที่เต็มเสนอวันว่างถัดไป 3 วัน' },
        { id: 'AC-1.2', text: 'นัดได้ไม่เกิน 30 วัน' },
      ],
    },
  ],
  outOfScope: ['การชำระเงิน'],
  openQuestions: [],
}

describe('viewText and composeResultText (D1)', () => {
  it('writes requirements as markdown, in Thai by default', () => {
    const text = viewText(reqs)
    expect(text).toContain('### US-1')
    expect(text).toContain('**ในฐานะ** ผู้ป่วยที่ผูก LINE แล้ว **ฉันต้องการ** เลือกวันนัดเอง **เพื่อ** ไม่ต้องโทรมา')
    expect(text).toContain('- AC-1.2 นัดได้ไม่เกิน 30 วัน')
    expect(text).toContain('### ไม่อยู่ในขอบเขต\n\n- การชำระเงิน')
    expect(text).not.toContain('คำถามค้าง')
    expect(viewText(reqs, 'en')).toContain('**As** ผู้ป่วยที่ผูก LINE แล้ว')
  })

  it('appends the person’s own text', () => {
    expect(composeResultText(reqs, '  หมายเหตุเพิ่ม ')).toMatch(/- AC-1\.2 .*\n\nหมายเหตุเพิ่ม$/s)
    expect(composeResultText(null, ' only text ')).toBe('only text')
  })

  it('writes answers, with "left to the team"', () => {
    const text = viewText({ view: 'questions', version: 1, answers: [{ question: 'นัดล่วงหน้ากี่วัน', answer: '30 วัน', teamDecides: false }, { question: 'แพทย์ที่ไม่รับนัด?', answer: '', teamDecides: true }] })
    expect(text).toBe('1. **นัดล่วงหน้ากี่วัน**\n   คำตอบ: 30 วัน\n2. **แพทย์ที่ไม่รับนัด?**\n   คำตอบ: ให้ทีมตัดสิน')
  })

  it('writes the verify table like the 1.48 checklist', () => {
    const text = viewText({ view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'นัด', status: 'pass', note: '' }, { id: 'TC-2', title: '', status: 'fail', note: 'a | b' }] })
    expect(text).toBe('กรณีทดสอบ: ผ่าน 1 จาก 2 ไม่ผ่าน 1 ยังไม่ทดสอบ 0\n\n| กรณี | ผล | หมายเหตุ |\n| --- | --- | --- |\n| TC-1: นัด | ผ่าน |  |\n| TC-2 | ไม่ผ่าน | a \\| b |')
  })

  it('uses an approval reason only when not approving', () => {
    const data = { view: 'approval', version: 1, reason: 'risk' } as const
    expect(composeResultText(data, 'ดูอีกที', 'th', 'changes')).toBe('เหตุผลที่ไม่อนุมัติ: ความเสี่ยงสูงเกินไป\n\nดูอีกที')
    expect(composeResultText(data, 'ok', 'th', 'approve')).toBe('ok')
  })
})

describe('viewChecks', () => {
  it('checks requirements', () => {
    const checks = viewChecks(reqs)
    expect(checks.map((c) => [c.key, c.done])).toEqual([['stories', true], ['parts', true], ['ac', true], ['questions', true]])
    const thin = viewChecks({ ...reqs, stories: [{ ...reqs.stories[0]!, ac: [reqs.stories[0]!.ac[0]!] }], openQuestions: ['?'] })
    expect(thin.filter((c) => !c.done).map((c) => c.key)).toEqual(['ac', 'questions'])
    expect(viewChecks(emptyViewData('requirements')).find((c) => c.key === 'stories')!.done).toBe(false)
  })

  it('checks answers and test cases', () => {
    expect(viewChecks({ view: 'questions', version: 1, answers: [{ question: 'q', answer: '', teamDecides: false }] })[0]!.done).toBe(false)
    const v = viewChecks({ view: 'verify', version: 1, cases: [{ id: 'TC-1', title: '', status: 'fail', note: '' }] })
    expect(v.map((c) => c.done)).toEqual([true, false])
    expect(viewChecks(null)).toEqual([])
  })
})

describe('TaskViewData and TaskResult', () => {
  it('parses a result with data and refuses oversized data', () => {
    expect(TaskResult.parse({ text: '', data: reqs }).data).toEqual(reqs)
    expect(TaskResult.safeParse({ text: '', data: { view: 'gantt', version: 1 } }).success).toBe(false)
    expect(TaskResult.safeParse({ text: '', data: { view: 'design', version: 2 } }).success).toBe(false)
    const huge = { ...reqs, outOfScope: Array.from({ length: 50 }, () => 'x'.repeat(1000)), openQuestions: Array.from({ length: 50 }, () => 'y'.repeat(2000)) }
    expect(TaskViewData.safeParse(huge).success).toBe(false)
  })
})

describe('questionsFromText', () => {
  it('reads the list under a questions heading', () => {
    const text = '## ข้อกำหนด\n- US-1 นัดเอง\n\n## คำถามถึงผู้ขอ\n1. นัดล่วงหน้าได้กี่วัน\n2. **แพทย์ที่ไม่รับนัดออนไลน์** ควรแสดงชื่อ\n\n## อื่น ๆ\n- ไม่ใช่คำถาม'
    expect(questionsFromText(text)).toEqual(['นัดล่วงหน้าได้กี่วัน', 'แพทย์ที่ไม่รับนัดออนไลน์ ควรแสดงชื่อ'])
  })

  it('falls back to list items that ask', () => {
    expect(questionsFromText('- เตือนก่อนกี่วัน\n- ระบบเดิมใช้ LINE OA\n- Can patients cancel?')).toEqual(['เตือนก่อนกี่วัน', 'Can patients cancel?'])
    expect(questionsFromText('no lists here?')).toEqual([])
  })
})

describe('template validation of views', () => {
  it('reports a view that does not fit its task', () => {
    const def = {
      key: 'x-flow',
      name: { th: 'ก', en: 'A' },
      policyTags: [],
      steps: [
        {
          key: 'do',
          name: { th: 'ทำ', en: 'Do' },
          tasks: [
            { key: 'work', type: 'human', role: 'BA', title: { th: 'ก', en: 'A' }, instructions: { th: 'ก', en: 'A' }, dependsOn: [], view: 'approval' },
            { key: 'ok', type: 'approval', role: 'PM', title: { th: 'ก', en: 'A' }, instructions: { th: 'ก', en: 'A' }, dependsOn: ['work'], view: 'approval', checklist: [{ th: 'ข้อ', en: 'Item' }] },
          ],
        },
      ],
    } as unknown as WorkflowTemplateDef
    const codes = workflowProblems(def).map((p) => p.code)
    expect(codes).toContain('view_decision')
    expect(codes.filter((c) => c.startsWith('view_'))).toHaveLength(1)
  })
})

describe('viewText ids (L3)', () => {
  it('keeps a story or criterion id on its own line, whatever it holds', () => {
    const data: RequirementsData = {
      view: 'requirements',
      version: 1,
      stories: [{ id: 'US-1\n## injected', role: 'r', want: 'w', so: 's', ac: [{ id: 'AC-1\r\n# x', text: 'ok' }] }],
      outOfScope: [],
      openQuestions: [],
    }
    const text = viewText(data, 'en')
    expect(text).toContain('### US-1 ## injected')
    expect(text).toContain('- AC-1 # x ok')
    expect(text.split('\n').some((l) => l.startsWith('## injected') || l.startsWith('# x'))).toBe(false)
  })
})
