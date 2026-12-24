import { describe, expect, it } from 'vitest'
import {
  applyOps,
  bestDrawing,
  clipWords,
  emptyModel,
  longTexts,
  plainLines,
  planPicture,
  PRESENTATION_MAX_SLIDES,
  presentationCounts,
  presentationDeck,
  presentationOutline,
  READABLE_PT,
  shorterText,
  WorkspaceModel,
  type DrawnPicture,
  type PicturesSlide,
  type PresentationSlide,
  type PresentationSource,
  type WsOp,
} from '../src/index.js'

/** The presentation of a workspace version or a task (docs/design/presentation-export.md). */

const op = (kind: string, fields: Record<string, unknown>): WsOp => ({ op: 'add', kind, fields }) as WsOp
const build = (ops: WsOp[]): WorkspaceModel => {
  let m = emptyModel()
  for (let i = 0; i < ops.length; i += 50) {
    const r = applyOps(m, ops.slice(i, i + 50), 'person')
    expect(r.problems).toEqual([])
    m = r.model
  }
  return m
}
const source = (over: Partial<PresentationSource> = {}): PresentationSource => ({
  lang: 'th', title: 'นัดตรวจติดตามออนไลน์', projectName: 'OPD Digital', facts: ['ข้อกำหนด ฉบับ 3', 'สถานะ: ร่าง'], background: ['ผู้ป่วยโทรเลื่อนนัดวันละ 60 สาย'], model: null, kind: 'requirements', versionN: 3, toAgree: true, pages: [], review: null, texts: [], ask: null, ...over,
})
const small = build([
  op('goal', { title: 'ลดสายโทรศัพท์' }),
  op('actor', { title: 'ผู้ป่วย' }),
  op('story', { title: 'เลื่อนนัดเอง', want: 'เลื่อนนัดได้เองจากมือถือ', so: 'ไม่ต้องโทร', priority: 'must' }),
  op('outOfScope', { title: 'การจ่ายเงิน' }),
  op('question', { title: 'เลื่อนได้กี่ครั้ง', to: 'requester', blocks: ['US-1'] }),
  op('question', { title: 'นับวันหยุดไหม', to: 'team', answer: 'ไม่นับ' }),
  op('screen', { title: 'นัดของฉัน', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }] }),
  op('flow', { title: 'เลื่อนนัด', nodes: [{ id: 'a', type: 'start', label: 'เริ่ม' }, { id: 'b', type: 'end', label: 'จบ' }], edges: [{ from: 'a', to: 'b' }] }),
])
const big = build([
  ...Array.from({ length: 8 }, (_, i) => op('feature', { title: `ความสามารถ ${i + 1}` })),
  ...Array.from({ length: 50 }, (_, i) => op('story', { title: `เรื่องที่ ${i + 1}`, want: `ทำงานอย่างที่ ${i + 1} ได้`, feature: `F-${(i % 8) + 1}` })),
  ...Array.from({ length: 12 }, (_, i) => op('screen', { title: `หน้าจอ ${i + 1}`, stories: [`US-${i + 1}`] })),
  ...Array.from({ length: 9 }, (_, i) => op('flow', { title: `ขั้นตอน ${i + 1}`, nodes: [{ id: 'a', type: 'start', label: 'เริ่ม' }, { id: 'b', type: 'end', label: 'จบ' }], edges: [{ from: 'a', to: 'b' }] })),
  ...Array.from({ length: 30 }, (_, i) => op('question', { title: `คำถาม ${i + 1}`, blocks: i < 10 ? ['US-1'] : [] })),
  ...Array.from({ length: 5 }, (_, i) => op('component', { title: `ส่วน ${i + 1}` })),
  ...Array.from({ length: 20 }, (_, i) => op('table', { title: `table_${i + 1}`, columns: [{ name: 'id', type: 'uuid', key: 'pk' }] })),
  ...Array.from({ length: 30 }, (_, i) => op('api', { title: `อ่านข้อมูล ${i + 1}`, method: 'GET', path: `/things/${i + 1}` })),
  ...Array.from({ length: 9 }, (_, i) => op('decision', { title: `แนวทาง ${i + 1}`, detail: 'เหตุผล', options: [{ title: 'อีกทาง', why: 'แพงกว่า' }], status: i < 3 ? 'proposed' : 'accepted' })),
  ...Array.from({ length: 9 }, (_, i) => op('risk', { title: `ความเสี่ยง ${i + 1}`, level: 'high', mitigation: 'ทดสอบก่อน' })),
  ...Array.from({ length: 9 }, (_, i) => op('impact', { title: `ไฟล์ ${i + 1}`, area: 'file', change: 'changed' })),
])
const pagesOf = (m: WorkspaceModel) => m.screens.map((s, i) => ({ key: s.id, roundId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` }))
const pic = (w: number, h: number, over: Partial<DrawnPicture> = {}): DrawnPicture => ({ w, h, font: 32, head: 0, rough: [], cuts: Array.from({ length: Math.floor(h / 100) }, (_, i) => (i + 1) * 100), ...over })
const part = (d: { slides: { part: string }[] }) => d.slides.map((s) => s.part)

describe('outline', () => {
  it('says what is saved, part by part, and leaves out a part with no content', () => {
    const o = presentationOutline(source({ model: small, pages: pagesOf(small) }))
    expect(o.slides.map((s) => s.part)).toEqual(['title', 'background', 'proposal', 'settled', 'open', 'decisions'])
    expect(o.slides[0]!.items.map((i) => i.text)).toEqual(['ข้อกำหนด ฉบับ 3', 'สถานะ: ร่าง'])
    expect(o.pictures.map((p) => [p.key, p.kind, p.title])).toEqual([['f1', 'diagram', 'เลื่อนนัด'], ['s1', 'screen', 'นัดของฉัน']])
    expect(o.pictures[1]!.caption).toBe('รองรับ: เลื่อนนัดเอง')
    const of = (p: string) => o.slides.filter((s) => s.part === p).flatMap((s) => s.items.map((i) => `${i.lead}|${i.text}`))
    expect(of('proposal')).toEqual(['เลื่อนนัดเอง|เลื่อนนัดได้เองจากมือถือ', 'ไม่รวมในรอบนี้|การจ่ายเงิน'])
    expect(of('settled')).toEqual(['นับวันหยุดไหม|ไม่นับ'])
    expect(of('decisions')).toEqual(['ยืนยันข้อกำหนดฉบับ 3|', 'ตอบคำถาม: เลื่อนได้กี่ครั้ง|ยังรอคำตอบ: เลื่อนนัดเอง'])
  })

  it('holds only the title for work that is almost empty', () => {
    const o = presentationOutline(source({ model: emptyModel(), background: [''], toAgree: false }))
    expect(presentationDeck(o, new Map()).slides).toHaveLength(1)
    expect(presentationCounts(o)).toEqual([])
  })

  it('keeps to the parts chosen', () => {
    const o = presentationOutline(source({ model: small, pages: pagesOf(small) }), ['open'])
    expect(o.slides.map((s) => s.part)).toEqual(['title', 'open'])
    expect(o.pictures).toEqual([])
  })

  it('uses the review of a design: settled answers, open questions, and blockers as decisions', () => {
    const q = (n: number, over: object) => ({ id: '00000000-0000-4000-8000-000000000001', n, question: `ข้อ ${n}`, ask: `ถาม ${n}`, why: 'เพราะ', area: 'data', severity: 'minor', options: [], source: '', state: 'open', resolution: null, settledByPerson: false, roundsLeft: 1, byRunner: false, turns: [], ...over }) as never
    const o = presentationOutline(source({ model: emptyModel(), background: [], ask: { title: 'อนุมัติการออกแบบ', type: 'approval' }, toAgree: false, review: { review: { summary: '', clear: [], risks: [], decisions: ['ใช้คิวเดิม'], missing: [], confidence: 'high' }, questions: [q(1, { state: 'resolved', resolution: 'เก็บ 90 วัน' }), q(2, { severity: 'blocker', options: ['ก', 'ข'] })] } }))
    const of = (p: string) => o.slides.filter((s) => s.part === p).flatMap((s) => s.items.map((i) => `${i.lead}|${i.text}`))
    expect(of('settled')).toEqual(['ข้อ 1|เก็บ 90 วัน', '|ใช้คิวเดิม'])
    expect(of('open')).toEqual(['ถาม 2|เพราะ'])
    expect(of('decisions')).toEqual(['อนุมัติการออกแบบ|อนุมัติ หรือขอให้แก้', 'ตอบคำถาม: ถาม 2|ทางเลือก: ก / ข'])
  })

  it('names the story a question holds up, and offers only the real options of a proposal', () => {
    const m = applyOps(small, [op('decision', { title: 'แจ้งเตือนทางใด', options: [{ title: 'SMS', why: 'ถึงทุกคน' }, { title: 'LINE', why: 'ไม่มีค่าใช้จ่าย' }], status: 'proposed' })], 'person').model
    const items = presentationOutline(source({ model: m, toAgree: false })).slides.find((s) => s.part === 'decisions')!.items.map((i) => `${i.lead}|${i.text}`)
    expect(items).toEqual(['เลือกแนวทาง: แจ้งเตือนทางใด|ทางเลือก: SMS / LINE', 'ตอบคำถาม: เลื่อนได้กี่ครั้ง|ยังรอคำตอบ: เลื่อนนัดเอง'])
  })

  it('leaves out a table column nobody filled, and a list the component diagram already shows', () => {
    const m = build([op('entity', { title: 'นัด', attributes: [{ name: 'at' }] }), op('component', { title: 'เว็บ', type: 'app' })])
    const o = presentationOutline(source({ model: m }))
    const t = o.slides.find((s) => s.part === 'data')!.table!
    expect(t.columns).toEqual(['ข้อมูล', 'รายการหลัก'])
    expect(t.widths.reduce((a, b) => a + b, 0)).toBeCloseTo(1)
    expect(t.rows).toEqual([['นัด', 'at']])
    const titles = (x: typeof o) => x.slides.map((s) => s.title)
    expect(titles(o)).not.toContain('ส่วนประกอบของระบบ')
    expect(titles(presentationOutline(source({ model: m }), ['proposal']))).toContain('ส่วนประกอบของระบบ')
  })

  it('reads a task without a workspace from its results', () => {
    const o = presentationOutline(source({ background: [], toAgree: false, versionN: null, texts: [{ title: 'ผลสำรวจ', text: '# สรุป\n\n- ใช้ **คิวเดิม**\n```\nDB_PASSWORD=hunter2secret\n```\n| ก | ข |\n|---|---|\n| 1 | 2 |' }] }))
    expect(o.slides.at(-1)!.items.map((i) => i.text)).toEqual(['สรุป', 'ใช้ คิวเดิม', 'ก · ข', '1 · 2'])
  })

  it('masks secrets wherever they were written', () => {
    const o = presentationOutline(source({ background: ['ต่อด้วย postgres://app:s3cretPass99@db.example/his'] }))
    expect(JSON.stringify(o)).not.toContain('s3cretPass99')
  })
})

describe('deck', () => {
  const o = presentationOutline(source({ model: big, kind: 'design', pages: pagesOf(big) }))
  const drawn = new Map(o.pictures.map((p) => [p.key, p.kind === 'screen' ? pic(1280, 900, { font: 14 }) : pic(900, 5000)]))
  const deck = presentationDeck(o, drawn)

  it('stays short for a very large workspace, decisions last', () => {
    expect(deck.slides.length).toBeGreaterThanOrEqual(8)
    expect(deck.slides.length).toBeLessThanOrEqual(PRESENTATION_MAX_SLIDES)
    expect(part(deck).at(-1)).toBe('decisions')
    for (const p of ['flows', 'screens', 'data', 'impact', 'settled', 'open']) expect(part(deck), p).toContain(p)
  })

  it('names what it left out, and keeps full lists in the notes', () => {
    const screens = deck.slides.filter((s) => s.part === 'screens') as PicturesSlide[]
    expect(screens.at(-1)!.footnote).toContain('หน้าจอ 12')
    const shownScreens = screens.flatMap((s) => s.pictures.map((p) => p.key))
    expect(new Set(shownScreens).size).toBe(shownScreens.length)
    const open = deck.slides.find((s) => s.part === 'open') as PresentationSlide
    expect(open.items.length + open.more).toBe(30)
    expect(open.notes).toContain('คำถาม 30')
  })

  it('names a picture that could not be drawn', () => {
    const d = presentationDeck(presentationOutline(source({ model: small, pages: pagesOf(small) })), new Map())
    const flows = d.slides.find((s) => s.part === 'flows') as PresentationSlide
    expect([flows.layout, flows.items[0]!.lead]).toEqual(['bullets', 'เลื่อนนัด'])
    expect(part(d)).toContain('screens')
  })
})

describe('pictures', () => {
  it('keeps a wide picture whole and does not blow a tiny one up', () => {
    const p = planPicture(pic(200, 100), 2)
    expect(p.slides).toEqual([[{ y: 0, h: 100 }]])
    expect(p.pt).toBeCloseTo(18)
  })
  it('puts a tall one side by side, without a gap or an overlap, and never cuts where it may not', () => {
    const src = pic(800, 5000, { head: 120, cuts: [700, 1500, 2400, 3300, 4100] })
    const p = planPicture(src, 2)
    const parts = p.slides.flat()
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0]!.y).toBe(120)
    parts.slice(1).forEach((c, i) => {
      expect(c.y).toBe(parts[i]!.y + parts[i]!.h)
      expect(src.cuts).toContain(c.y)
    })
    expect(parts.at(-1)!.y + parts.at(-1)!.h).toBe(5000)
    expect(planPicture({ ...src, cuts: [] }, 2).slides).toEqual([[{ y: 0, h: 5000 }]])
  })
  it('keeps a picture whole whenever its text is readable, even if parts would make it larger', () => {
    const p = planPicture(pic(800, 1200), 2)
    expect(p.pt).toBeGreaterThanOrEqual(READABLE_PT)
    expect(p.slides).toEqual([[{ y: 0, h: 1200 }]])
  })
  it('takes no more parts than readable text needs', () => {
    const p = planPicture(pic(800, 2000), 2)
    expect(p.slides.map((s) => s.length)).toEqual([2])
    expect(p.pt).toBeGreaterThanOrEqual(READABLE_PT)
  })
  it('does not cut through a decision while another cut leaves the text readable', () => {
    const src = pic(800, 2000, { cuts: [950, 1000, 1050], rough: [1000] })
    expect(planPicture(src, 2).slides.flat()[1]!.y).toBe(1050)
    // Nowhere else to cut: rather that than text nobody can read.
    expect(planPicture({ ...src, cuts: [1000] }, 2).slides.flat()[1]!.y).toBe(1000)
  })
  it('takes the drawing that is readable in the fewest parts, then the one with the largest text', () => {
    const [down, across, wider] = [pic(800, 2000), pic(2400, 500), pic(2800, 500)]
    expect(bestDrawing([down, across, wider])).toBe(across)
    expect(bestDrawing([pic(9000, 400), down])).toBe(down)
  })
  it('numbers the parts of a cut picture over its slides', () => {
    const o = presentationOutline(source({ model: small, pages: [] }))
    const flows = presentationDeck(o, new Map(o.pictures.map((p) => [p.key, pic(800, 5000)]))).slides.filter((s) => s.part === 'flows') as PicturesSlide[]
    expect(flows.map((s) => s.pictures.map((p) => [p.first, p.crops.length, p.parts]))).toEqual([[[0, 3, 6]], [[3, 3, 6]]])
  })
})

describe('texts', () => {
  it('cuts at a word, Thai too', () => {
    expect(clipWords('ผู้ป่วยเลื่อนนัดได้เอง', 12)).toBe('ผู้ป่วย…')
    expect(clipWords('short', 12)).toBe('short')
  })
  it('reads Markdown as lines', () => {
    expect(plainLines('## หัวข้อ\n1. [ลิงก์](https://x.example) ก\n> ข\n![รูป](a.png)')).toEqual(['หัวข้อ', 'ลิงก์ ก', 'ข'])
  })
  it('takes a shorter text only when no fact is added, dropped or turned around', () => {
    const o = 'ผู้ป่วยเลื่อนนัดได้ไม่เกิน 2 ครั้งต่อเดือน ผ่านระบบ LINE ของโรงพยาบาล ก่อนวันนัดอย่างน้อย 3 วัน'
    expect(shorterText(o, 'เลื่อนนัดผ่าน LINE ได้ไม่เกิน 2 ครั้งต่อเดือน ก่อนนัด 3 วัน')).toBeTruthy()
    expect(shorterText(o, 'เลื่อนนัดผ่าน LINE ได้ 2 ครั้งต่อเดือน ก่อนนัด 3 วัน')).toBeNull()
    expect(shorterText(o, 'เลื่อนนัดผ่าน LINE ได้ไม่เกิน 2 ครั้งต่อเดือน')).toBeNull()
    expect(shorterText(o, 'เลื่อนนัดผ่าน WhatsApp ได้ไม่เกิน 2 ครั้ง ก่อนนัด 3 วัน')).toBeNull()
    expect(shorterText(o, `${o} เพิ่ม`)).toBeNull()
  })
  it('offers only long texts for shortening', () => {
    const o = presentationOutline(source({ background: ['สั้น', 'ยาว '.repeat(50)] }))
    const l = longTexts(o)
    expect(l).toHaveLength(1)
    l[0]!.set('ใหม่')
    expect(JSON.stringify(o.slides)).toContain('"text":"ใหม่"')
  })
})
