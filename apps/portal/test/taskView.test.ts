import { DEFECT_WITHHELD_DESCRIPTION, type RequirementsData, type TaskInput, type TaskWithContext } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { checkItems, draftInForm, firstParagraph, formViewOf, initialViewData, mergeDraft, nextAction, plainBriefing, questionsOf } from '../app/utils/taskView'

const input = (text: string, over: Partial<TaskInput> = {}): TaskInput =>
  ({ templateTaskKey: 'draft-requirements', kind: null, title: { th: 'ร่างข้อกำหนด', en: 'Draft requirements' }, executor: 'ai', result: { text, attachmentIds: [] }, attachments: [], ...over }) as TaskInput

type T = Pick<TaskWithContext, 'view' | 'type' | 'inputs' | 'checklist' | 'state' | 'instructions'>
const task = (over: Partial<T> = {}): T => ({ view: 'text', type: 'human', inputs: [], checklist: [], state: 'open', instructions: { th: 'ทำสิ่งนี้', en: 'Do this' }, ...over })

const reqData: RequirementsData = {
  view: 'requirements',
  version: 1,
  stories: [{ id: 'US-1', role: 'พยาบาล', want: 'เห็นเตียงว่าง', so: 'รับผู้ป่วยได้', ac: [{ id: 'AC-1.1', text: 'แสดงเตียง' }] }],
  outOfScope: [],
  openQuestions: ['ใครอนุมัติ', '  '],
}

describe('draftInForm', () => {
  it('folds an AI draft whose valid fields fill the form on screen; its prose shows otherwise (1.62)', () => {
    const withData = input('## ความต้องการ\n- ...', { result: { text: '## ความต้องการ', attachmentIds: [], data: reqData } })
    expect(draftInForm(withData, 'requirements')).toBe(true)
    // Fields that failed the server's checks arrive without data: the prose is all there is.
    expect(draftInForm(input('## ความต้องการ'), 'requirements')).toBe(false)
    // Not the form on screen (or no form, e.g. someone who is not the assignee).
    expect(draftInForm(withData, 'test-cases')).toBe(false)
    expect(draftInForm(withData, null)).toBe(false)
    // A person's own submit is their words, not a draft.
    expect(draftInForm({ ...withData, executor: 'human' }, 'requirements')).toBe(false)
  })
})

describe('questionsOf', () => {
  it('takes the open questions of a requirements form first, else the questions in the text', () => {
    expect(questionsOf([input('## คำถาม\n- ไม่เกี่ยว?', { result: { text: '', attachmentIds: [], data: reqData } })])).toEqual(['ใครอนุมัติ'])
    expect(questionsOf([input('## คำถามถึงผู้ขอ\n- ใช้กับหอไหนบ้าง\n- ต้องการรายงานไหม')])).toEqual(['ใช้กับหอไหนบ้าง', 'ต้องการรายงานไหม'])
    expect(questionsOf([input('ไม่มีคำถาม')])).toEqual([])
  })
})

describe('formViewOf', () => {
  const tests = input('- TC-1: เข้าสู่ระบบ', { kind: 'test-cases', templateTaskKey: 'draft-tests' })
  it('shows the form of a built view, the text box otherwise', () => {
    expect(formViewOf(task({ view: 'requirements' }), false)).toBe('requirements')
    expect(formViewOf(task({ view: 'deploy' }), false)).toBe('deploy')
    expect(formViewOf(task({ view: 'text' }), false)).toBeNull()
  })
  it('needs questions for ถาม-ตอบ and test cases for verify', () => {
    expect(formViewOf(task({ view: 'questions' }), true)).toBeNull()
    expect(formViewOf(task({ view: 'questions', inputs: [input('- ใช้กับหอไหน?')] }), true)).toBe('questions')
    expect(formViewOf(task({ view: 'verify' }), false)).toBeNull()
    expect(formViewOf(task({ view: 'verify', inputs: [tests] }), false)).toBe('verify')
  })
  it('a person\'s task handed test cases checks them even when its view has no form', () => {
    expect(formViewOf(task({ view: 'text', inputs: [tests] }), false)).toBe('verify')
    expect(formViewOf(task({ view: 'deploy', inputs: [tests] }), false)).toBe('deploy')
    expect(formViewOf(task({ view: 'text', type: 'review', inputs: [tests] }), false)).toBeNull()
  })
  it('approval only on a decision task', () => {
    expect(formViewOf(task({ view: 'approval', type: 'approval' }), false)).toBe('approval')
    expect(formViewOf(task({ view: 'approval', type: 'human' }), false)).toBeNull()
  })
})

describe('initialViewData and mergeDraft', () => {
  it('requirements start from an earlier form, else one empty story', () => {
    const fresh = initialViewData(task({ view: 'requirements' }), false) as RequirementsData
    expect(fresh.stories.map(s => s.id)).toEqual(['US-1'])
    expect(fresh.stories[0]!.ac.map(a => a.id)).toEqual(['AC-1.1', 'AC-1.2'])
    const copied = initialViewData(task({ view: 'requirements', inputs: [input('', { result: { text: '', attachmentIds: [], data: reqData } })] }), false)
    expect(copied).toEqual(reqData)
    expect(copied).not.toBe(reqData)
  })
  it('a draft wins; questions and cases follow the inputs', () => {
    const t = task({ view: 'questions', inputs: [input('- ข้อหนึ่ง?\n- ข้อสอง?')] })
    const fresh = initialViewData(t, true)
    const draft = { view: 'questions' as const, version: 1 as const, answers: [{ question: 'ข้อสอง?', answer: 'ได้', teamDecides: false }, { question: 'เก่า?', answer: 'x', teamDecides: false }] }
    expect(mergeDraft(fresh, draft)).toEqual({
      view: 'questions',
      version: 1,
      answers: [{ question: 'ข้อหนึ่ง?', answer: '', teamDecides: false }, { question: 'ข้อสอง?', answer: 'ได้', teamDecides: false }],
    })
    expect(mergeDraft(fresh, null)).toBe(fresh)
    expect(mergeDraft(fresh, reqData)).toBe(fresh)
    expect(mergeDraft(null, reqData)).toBeNull()
  })
})

describe('checkItems and nextAction', () => {
  const t = task({ view: 'requirements', checklist: [{ th: 'ทบทวนกับทีม', en: 'Reviewed with the team' }] })
  it('lists the view\'s own checks, then the template\'s items ticked by hand', () => {
    const items = checkItems(t, reqData, [0], 'en')
    expect(items.filter(i => i.auto).length).toBeGreaterThan(0)
    expect(items.at(-1)).toMatchObject({ key: 'tpl.0', label: 'Reviewed with the team', done: true, auto: false, index: 0 })
    expect(checkItems(t, null, [], 'th')).toEqual([{ key: 'tpl.0', label: 'ทบทวนกับทีม', done: false, auto: false, index: 0 }])
  })
  it('names the first unmet item, then send or decide; nothing once done', () => {
    const items = checkItems(t, null, [], 'en')
    expect(nextAction({ state: 'open', type: 'human' }, items, { assignee: true, requester: false })).toEqual({ key: 'taskView.next.staff.finish', params: { item: 'Reviewed with the team' } })
    expect(nextAction({ state: 'in_progress', type: 'human' }, [], { assignee: true, requester: true })).toEqual({ key: 'taskView.next.requester.send' })
    expect(nextAction({ state: 'open', type: 'approval' }, [], { assignee: true, requester: false })).toEqual({ key: 'taskView.next.staff.decide' })
    expect(nextAction({ state: 'open', type: 'human' }, [], { assignee: false, requester: false })).toEqual({ key: 'taskView.next.notYours' })
    expect(nextAction({ state: 'done', type: 'human' }, [], { assignee: true, requester: false })).toBeNull()
  })
})

describe('plainBriefing', () => {
  it('builds what, why, done-when, how and the sources without AI', () => {
    const b = plainBriefing(
      task({ inputs: [input('x', { kind: 'requirements' })] }),
      { description: 'ลดเวลารอเตียง\n\nรายละเอียดอื่น', items: checkItems(task({ checklist: [{ th: 'ก', en: 'A' }] }), null, [], 'th'), how: ['อ่าน'], locale: 'th' },
    )
    expect(b).toEqual({ what: 'ทำสิ่งนี้', why: 'ลดเวลารอเตียง', doneWhen: ['ก'], how: ['อ่าน'], sources: [{ key: 'draft-requirements', title: 'ร่างข้อกำหนด', kind: 'requirements' }] })
    expect(firstParagraph('a'.repeat(500), 10)).toHaveLength(10)
    expect(firstParagraph(null)).toBe('')
  })
  it("a sensitive defect's withheld-text marker is not its purpose: a neutral line instead (1.62)", () => {
    const marker = `${DEFECT_WITHHELD_DESCRIPTION.th}\n${DEFECT_WITHHELD_DESCRIPTION.en}`
    const b = plainBriefing(task(), { description: marker, items: [], how: [], locale: 'th', withheldWhy: 'NEUTRAL' })
    expect(b.why).toBe('NEUTRAL')
  })
})
