import { describe, expect, it } from 'vitest'
import { HISTORY_RECENT_MESSAGES, overlap, selectHistory, trigrams, type HistoryRow } from '../src/secretary/history.js'

const now = new Date('2026-12-06T04:00:00Z')
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000)
let n = 0
const row = (authorKind: 'person' | 'ai', text: string, ageHours = 1, actions: unknown[] = []): HistoryRow => ({ id: `m${n++}`, authorKind, text, createdAt: hoursAgo(ageHours), actions })
let f = 0
const filler = (k: number, ageHours = 1) =>
  Array.from({ length: k }, () => {
    const i = f++
    return row(i % 2 ? 'ai' : 'person', i % 2 ? `คำตอบเรื่องห้องประชุมชั้น ${i}` : `ขอจองห้องประชุมชั้น ${i} วันศุกร์`, ageHours)
  })

const COVERAGE_Q =
  'โปรเจค T-HIS ปรับปรุงหน้าลงทะเบียนผู้ป่วย สิทธิ์การรักษา ประกัน และหน้าการเงิน: สิทธิ์หลักเลือก price list, การรวมบิลหลายผู้จ่าย, เพดานการจ่ายตามหมวด, ส่วนลด patientInsurance'

describe('history selection (1.47.1)', () => {
  it('trigram overlap works for Thai without word breaks and ignores punctuation and HTML comments', () => {
    expect(overlap(trigrams('สิทธิ์การรักษาของผู้ป่วย'), trigrams('สิทธิ์การรักษา'))).toBeGreaterThan(0.5)
    expect(overlap(trigrams('จองห้องประชุม'), trigrams('สิทธิ์การรักษา'))).toBe(0)
    expect(trigrams('a<!--meta {"x":1}-->b').size).toBe(0)
    expect(overlap(new Set(), trigrams('abc'))).toBe(0)
  })

  it('always keeps the open turn and the last few messages; drops unrelated older ones', () => {
    const older = filler(10)
    const recent = filler(HISTORY_RECENT_MESSAGES)
    const q = row('person', 'แล้วห้องประชุมชั้น 3 ว่างไหม')
    const rows = [...older, ...recent, q]
    const { rows: kept, stats } = selectHistory(rows, { turnStart: rows.length - 1, triggerId: q.id, question: q.text, now })
    for (const r of [...recent, q]) expect(kept).toContain(r)
    expect(stats).toMatchObject({ candidates: rows.length, newTopic: false })
    // The older messages are about the same rooms: related, and fresh, so they stay.
    expect(kept.length).toBe(rows.length)
  })

  it('older messages: related and fresh stay, related but stale go, clearly related stay at any age; a kept question keeps its answer', () => {
    const staleRelated = row('person', 'ประกันของผู้ป่วยใน', 72)
    const staleAnswer = row('ai', 'ตอบไว้ก่อนหน้า', 72)
    const clearly = row('person', COVERAGE_Q.slice(0, 120), 200)
    const clearlyAnswer = row('ai', 'ได้ครับ จะวางแผนให้', 200)
    const freshUnrelated = row('person', 'ขอเบอร์โทรฝ่ายซ่อมบำรุง', 2)
    const freshRelated = row('person', 'ประกันของผู้ป่วยใน ใช้ได้ไหม', 3)
    const recent = filler(HISTORY_RECENT_MESSAGES, 1)
    const q = row('person', COVERAGE_Q)
    const rows = [clearly, clearlyAnswer, staleRelated, staleAnswer, freshUnrelated, freshRelated, ...recent, q]
    const { rows: kept, stats } = selectHistory(rows, { turnStart: rows.length - 1, triggerId: q.id, question: q.text, now })
    expect(kept).toContain(clearly)
    expect(kept).toContain(clearlyAnswer)
    expect(kept).toContain(freshRelated)
    expect(kept).not.toContain(staleRelated)
    expect(kept).not.toContain(staleAnswer)
    expect(stats.stale).toBe(2)
    expect(kept).not.toContain(freshUnrelated)
    expect(stats.unrelated).toBeGreaterThanOrEqual(1)
    expect(stats.dropped).toBe(rows.length - kept.length)
  })

  it('drops retries of the same question (the earlier copies) but keeps the trigger', () => {
    const first = row('person', COVERAGE_Q)
    const again = row('person', `${COVERAGE_Q} `)
    const q = row('person', COVERAGE_Q)
    const rows = [...filler(4), first, again, q]
    const { rows: kept, stats } = selectHistory(rows, { turnStart: rows.length - 1, triggerId: q.id, question: q.text, now })
    expect(kept).not.toContain(first)
    expect(kept).not.toContain(again)
    expect(kept).toContain(q)
    expect(stats.retries).toBe(2)
  })

  it('drops older AI messages whose cards asked for a pick (stale prompts)', () => {
    const card = row('ai', 'เลือกโปรเจค T-HIS หน้าการเงิน สิทธิ์การรักษา', 2, [{ type: 'choice', purpose: 'project', choices: ['T-HIS'] }])
    const rows = [card, ...filler(HISTORY_RECENT_MESSAGES), row('person', COVERAGE_Q)]
    const q = rows.at(-1)!
    const { rows: kept, stats } = selectHistory(rows, { turnStart: rows.length - 1, triggerId: q.id, question: q.text, now })
    expect(kept).not.toContain(card)
    expect(stats.cards).toBe(1)
  })

  it('a long question unlike everything before it is a new topic: only the open turn goes', () => {
    const rows = [...filler(6), row('person', COVERAGE_Q)]
    const q = rows.at(-1)!
    const { rows: kept, stats } = selectHistory(rows, { turnStart: rows.length - 1, triggerId: q.id, question: q.text, now })
    expect(kept).toEqual([q])
    expect(stats).toMatchObject({ newTopic: true, sent: 1, dropped: 6, unrelated: 6 })
    // A short follow-up is never taken for a new topic; nor is a team thread.
    const short = [...filler(6), row('person', 'ข้อ 2 ล่ะ')]
    expect(selectHistory(short, { turnStart: 6, triggerId: short[6]!.id, question: 'ข้อ 2 ล่ะ', now }).stats.newTopic).toBe(false)
    expect(selectHistory(rows, { turnStart: rows.length - 1, triggerId: q.id, question: q.text, now, team: true }).stats.newTopic).toBe(false)
  })
})
