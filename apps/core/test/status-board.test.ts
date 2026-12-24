import { randomUUID } from 'node:crypto'
import { libraryStep, type WorkflowTemplateDef } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { buildBoard, type BoardRow } from '../src/status/board.js'

const def = (...steps: [string, string][]) =>
  ({ steps: steps.map(([key, name]) => ({ key, name: { th: name, en: `${name} (en)` }, tasks: [] })) }) as unknown as WorkflowTemplateDef

const row = (o: Partial<BoardRow>): BoardRow => ({
  id: randomUUID(),
  templateId: 'a',
  adaptations: { added: [], skipped: [], autoSkipped: [] },
  title: 'งาน',
  priority: 'normal',
  targetDate: null,
  currentStepKey: 'intake',
  ownerId: randomUUID(),
  ownerName: 'สมศรี',
  overdue: false,
  idleDays: 0,
  waitsAssign: false,
  waitsStep: false,
  waitsPm: false,
  ...o,
})

const A = def(['intake', 'รับเรื่อง'], ['dev', 'พัฒนา'], ['qc', 'ทดสอบ'], ['close', 'ปิดงาน'])
const names = (b: ReturnType<typeof buildBoard>) => b.map((c) => c.stepName.th)

describe('buildBoard', () => {
  it('merges shared steps of several workflows and keeps the order of each', () => {
    const B = def(['intake', ' รับเรื่อง '], ['ba', 'วิเคราะห์'], ['dev', 'พัฒนา'], ['deploy', 'นำขึ้นระบบ'], ['close', 'ปิดงาน'])
    const board = buildBoard([row({}), row({ templateId: 'b', currentStepKey: 'ba' })], new Map([['a', A], ['b', B]]))
    expect(names(board)).toEqual(['รับเรื่อง', 'วิเคราะห์', 'พัฒนา', 'ทดสอบ', 'นำขึ้นระบบ', 'ปิดงาน'])
    expect(board.map((c) => c.items.length)).toEqual([1, 1, 0, 0, 0, 0])
  })

  it('keeps a step with the same key but another name in a column of its own', () => {
    const B = def(['intake', 'รับเรื่อง'], ['dev', 'จัดซื้อ'], ['close', 'ปิดงาน'])
    const one = row({ currentStepKey: 'dev' })
    const two = row({ templateId: 'b', currentStepKey: 'dev' })
    const board = buildBoard([one, two], new Map([['a', A], ['b', B]]))
    const at = (name: string) => board.find((c) => c.stepName.th === name)!.items.map((i) => i.id)
    expect(at('พัฒนา')).toEqual([one.id])
    expect(at('จัดซื้อ')).toEqual([two.id])
  })

  it('appends a workflow that shares no step', () => {
    const board = buildBoard([row({}), row({ templateId: 'b', currentStepKey: 'x' })], new Map([['a', A], ['b', def(['x', 'หนึ่ง'], ['y', 'สอง'])]]))
    expect(names(board).slice(4)).toEqual(['หนึ่ง', 'สอง'])
  })

  it('never drops an item: a library step without its anchor is named, an unknown step or no step goes last', () => {
    const rows = [row({ currentStepKey: 'added-security-review' }), row({ currentStepKey: 'gone' }), row({ currentStepKey: null }), row({ templateId: 'missing' })]
    const board = buildBoard(rows, new Map([['a', A]]))
    expect(board.flatMap((c) => c.items)).toHaveLength(4)
    expect(board.find((c) => c.stepKey === 'added-security-review')!.stepName).toEqual(libraryStep('security-review')!.name)
    expect(board.at(-1)).toMatchObject({ stepKey: null, items: [{}, {}, {}] })
  })

  it('orders a column by priority, then target date', () => {
    const rows = [
      row({ title: 'late', targetDate: '2026-12-30' }),
      row({ title: 'soon', targetDate: '2026-12-01', overdue: true, idleDays: 9 }),
      row({ title: 'high', priority: 'high' }),
    ]
    const items = buildBoard(rows, new Map([['a', A]]))[0]!.items
    expect(items.map((i) => i.title)).toEqual(['high', 'soon', 'late'])
    expect(items[1]).toMatchObject({ overdue: true, stuckDays: 9 })
  })
})
