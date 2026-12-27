import { describe, expect, it } from 'vitest'
import { askedOptions, decisionDetail, decisionNeedsText, decisionText, DiscussionCreate, DiscussionDecide, DiscussionResponseCreate } from '../src/index.js'

const id = '11111111-1111-4111-8111-111111111111'

describe('discussion schemas', () => {
  it('rejects a vote without an option', () => {
    expect(DiscussionResponseCreate.safeParse({ kind: 'vote' }).success).toBe(false)
    expect(DiscussionResponseCreate.safeParse({ kind: 'vote', optionKey: 'a' }).success).toBe(true)
  })
  it('rejects an opinion with blank text', () => {
    expect(DiscussionResponseCreate.safeParse({ kind: 'opinion', text: '   ' }).success).toBe(false)
    expect(DiscussionResponseCreate.safeParse({ kind: 'opinion', text: 'เห็นด้วย' }).success).toBe(true)
  })
  it('rejects taskId without workItemId', () => {
    expect(DiscussionCreate.safeParse({ question: 'q', taskId: id }).success).toBe(false)
    expect(DiscussionCreate.safeParse({ question: 'q', taskId: id, workItemId: id }).success).toBe(true)
  })
  it('trims a Thai question and applies defaults', () => {
    const r = DiscussionCreate.parse({ question: '  ควรใช้ระบบไหน  ' })
    expect(r.question).toBe('ควรใช้ระบบไหน')
    expect(r.priority).toBe('normal')
    expect(r.requestBrief).toBe(true)
  })
})

describe('the text of a decision (1.128.4)', () => {
  const ok: { title: string; needsDetail?: boolean } = { title: 'ถูกต้องทั้ง 3 ข้อ' }
  const fix = { title: 'มีข้อที่ต้องแก้ (ระบุในคำตอบ)', needsDetail: true }

  it('may be left out only with an option', () => {
    expect(DiscussionDecide.safeParse({}).success).toBe(false)
    expect(DiscussionDecide.safeParse({ decision: '  ' }).success).toBe(false)
    expect(DiscussionDecide.parse({ optionKey: 'a' })).toEqual({ optionKey: 'a', decision: '' })
    expect(DiscussionDecide.safeParse({ decision: 'ตกลง' }).success).toBe(true)
  })
  it('is needed without an option and for an option marked as needing a detail, never guessed from the title', () => {
    expect(decisionNeedsText(null)).toBe(true)
    expect(decisionNeedsText(ok)).toBe(false)
    expect(decisionNeedsText(fix)).toBe(true)
    expect(decisionNeedsText({ ...fix, needsDetail: undefined })).toBe(false)
  })
  it.each([
    [ok, '', 'ถูกต้องทั้ง 3 ข้อ', ''],
    [fix, 'ข้อ 2 คิดก่อนส่วนลด', 'มีข้อที่ต้องแก้ (ระบุในคำตอบ): ข้อ 2 คิดก่อนส่วนลด', 'ข้อ 2 คิดก่อนส่วนลด'],
    [fix, '- ข้อ 1\n- ข้อ 2', 'มีข้อที่ต้องแก้ (ระบุในคำตอบ)\n\n- ข้อ 1\n- ข้อ 2', '- ข้อ 1\n- ข้อ 2'],
    [ok, 'ถูกต้องทั้ง 3 ข้อ', 'ถูกต้องทั้ง 3 ข้อ', ''],
    [ok, 'ถูกต้องทั้ง 3 ข้อ: ใช้เลย', 'ถูกต้องทั้ง 3 ข้อ: ใช้เลย', 'ใช้เลย'],
    [null, 'ตกลงตามนี้', 'ตกลงตามนี้', 'ตกลงตามนี้'],
    // A longer word that begins with the title does not name the option.
    [{ title: 'No' }, 'Not before May', 'No: Not before May', 'Not before May'],
  ])('%j with %j is recorded as %j', (option, detail, recorded, shown) => {
    expect(decisionText(option, detail)).toBe(recorded)
    expect(decisionDetail(option, recorded)).toBe(shown)
  })
  it('a decision recorded before 1.128.4 (the text alone) is shown whole', () => {
    expect(decisionDetail(ok, 'ใช้ตามที่ทำไว้')).toBe('ใช้ตามที่ทำไว้')
  })
  it('an agent asks with titles, or titles marked as needing a detail', () => {
    expect(askedOptions([' ใช่ ', '', { title: 'อื่น ๆ', needsDetail: true }, { title: 'ไม่' }])).toEqual([
      { key: 'a', title: 'ใช่', pros: '', cons: '' },
      { key: 'b', title: 'อื่น ๆ', pros: '', cons: '', needsDetail: true },
      { key: 'c', title: 'ไม่', pros: '', cons: '' },
    ])
  })
})
