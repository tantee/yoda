import { z } from 'zod'
import type { Deck, Slide } from './agenda-decks.js'
import type { DesignReviewResponse } from './design-review.js'
import { apiOperations, componentMermaid, sequenceMermaid } from './design-workspace.js'
import type { WsApi, WsColumn, WsTable } from './design-model.js'
import { redactSecretsInProse } from './run-session.js'
import type { DesignData, RequirementsData } from './task-views.js'
import { flowMermaid, openQuestions, shown, stateMermaid, useCaseMermaid, type WorkspaceModel, type WsText } from './workspace.js'

/**
 * The presentation of a workspace version or of a task that waits for a decision (docs/design/presentation-export.md):
 * a short deck a person takes into a meeting. Everything here is code over saved data: which slides there are, what
 * they say and how the pictures are placed. The AI, when used, only shortens a text (`shorterText` guards it).
 */

// ---------------------------------------------------------------------------------------------------------------
// Parts

/** The parts a person can choose; the title slide is always there. */
export const PRESENTATION_PARTS = ['background', 'proposal', 'flows', 'screens', 'data', 'impact', 'settled', 'open', 'decisions'] as const
export const PresentationPart = z.enum(PRESENTATION_PARTS)
export type PresentationPart = z.infer<typeof PresentationPart>

/** A deck for a meeting stops here; what did not fit is named on the slide or in its notes. */
export const PRESENTATION_MAX_SLIDES = 15
export const PRESENTATION_MAX_DIAGRAMS = 4
export const PRESENTATION_MAX_SCREENS = 6
/** The largest picture core takes, and the longest side a browser may draw. */
export const PRESENTATION_PICTURE_BYTES = 6 * 1024 * 1024
export const PRESENTATION_PICTURE_SIDE = 12_000
/** An export and its file are kept this long, then removed. */
export const PRESENTATION_KEEP_HOURS = 24

/** A picture the person's browser draws from saved data: a mock screen's page, or a diagram's code. */
export const PresentationPicture = z.object({
  key: z.string().regex(/^[fs]\d{1,2}$/),
  kind: z.enum(['diagram', 'screen']),
  title: z.string(),
  caption: z.string(),
  /** Diagrams: Mermaid made by code from the model. */
  code: z.string().nullable(),
  /** Screens: the round whose page is shown. */
  roundId: z.string().uuid().nullable(),
})
export type PresentationPicture = z.infer<typeof PresentationPicture>

const Item = z.object({ lead: z.string().default(''), text: z.string() })
export type PresentationItem = z.infer<typeof Item>
const Table = z.object({ columns: z.array(z.string()), widths: z.array(z.number()), rows: z.array(z.array(z.string())) })
export const PresentationSlide = z.object({
  part: PresentationPart.or(z.literal('title')),
  layout: z.enum(['title', 'bullets', 'table', 'columns', 'diagram', 'decision']),
  title: z.string(),
  subtitle: z.string().default(''),
  items: z.array(Item).default([]),
  table: Table.nullable().default(null),
  columns: z.array(z.object({ title: z.string(), items: z.array(Item) })).default([]),
  diagram: z.custom<Slide['diagram']>().nullable().default(null),
  /** Items there was no room for (they are in the notes). */
  more: z.number().int().default(0),
  notes: z.string().default(''),
})
export type PresentationSlide = z.infer<typeof PresentationSlide>

export const PresentationOutline = z.object({
  title: z.string(),
  subtitle: z.string(),
  lang: z.enum(['th', 'en']),
  parts: z.array(PresentationPart),
  slides: z.array(PresentationSlide),
  pictures: z.array(PresentationPicture),
  /** Diagrams and screens left out because a meeting deck is short, by name. */
  leftOut: z.object({ diagram: z.array(z.string()), screen: z.array(z.string()) }),
})
export type PresentationOutline = z.infer<typeof PresentationOutline>

// ---------------------------------------------------------------------------------------------------------------
// API

export const PresentationAi = z.enum(['available', 'no_ai', 'sensitive', 'restricted', 'ai_unavailable', 'requester'])
export type PresentationAi = z.infer<typeof PresentationAi>

/** `GET …/presentation`: what an export would hold. */
export const PresentationOptions = z.object({
  title: z.string(),
  /** The version the slides are made from; null for a task without a workspace version. */
  versionN: z.number().int().nullable(),
  versionLabel: z.string(),
  parts: z.array(z.object({ part: PresentationPart, count: z.number().int() })),
  ai: PresentationAi,
  /** 1.125.1: the version on screen is the newest, but its agreed document is older than the workspace. */
  outdated: z.boolean().optional(),
})
export type PresentationOptions = z.infer<typeof PresentationOptions>

export const PresentationCreate = z.object({
  parts: z.array(PresentationPart).min(1).max(PRESENTATION_PARTS.length),
  /** The AI may shorten long texts. */
  shorten: z.boolean().default(false),
  /** Workspaces: the version on screen. */
  n: z.number().int().min(1).optional(),
})
export type PresentationCreate = z.infer<typeof PresentationCreate>

export const PRESENTATION_FAILURES = ['timeout', 'no_access', 'failed'] as const
export const PresentationState = z.object({
  id: z.string().uuid(),
  /** `drawing`: the browser draws the pictures; then core makes the file. */
  state: z.enum(['drawing', 'queued', 'working', 'ready', 'failed']),
  step: z.enum(['pictures', 'shorten', 'file']).nullable(),
  reason: z.enum(PRESENTATION_FAILURES).nullable(),
  fileName: z.string(),
  slides: z.number().int().nullable(),
  /** What became of the shortening: `used`, not asked for, or why the saved text was kept. */
  shorten: z.enum(['off', 'used', 'unchanged', 'unavailable']),
  /** Pictures that could not be drawn; their slides name them instead. */
  missing: z.number().int(),
  createdAt: z.string(),
  expiresAt: z.string(),
})
export type PresentationState = z.infer<typeof PresentationState>
export const PresentationCreated = z.object({ export: PresentationState, pictures: z.array(PresentationPicture) })
export type PresentationCreated = z.infer<typeof PresentationCreated>

/** How wide a mock screen's page is laid out, CSS pixels: narrower when two share a slide, so its text stays readable. */
export const screenWidth = (screens: number) => (screens > 3 ? 820 : 1100)

/** What the browser knows about a picture it drew: where it may be cut, and how large its text is. */
export const PresentationPictureMeta = z.object({
  /** Rows (picture pixels) where a cut goes through no box or text. */
  cuts: z.array(z.number().int().min(1).max(PRESENTATION_PICTURE_SIDE)).max(400).default([]),
  /** Those of `cuts` that go through more than one line of a flow, such as a decision's branches. */
  rough: z.array(z.number().int().min(1).max(PRESENTATION_PICTURE_SIDE)).max(400).default([]),
  /** Height of the main text, picture pixels. */
  font: z.number().min(1).max(200).default(14),
  /** Rows at the top repeated on every part (a sequence's participants). */
  head: z.number().int().min(0).max(2000).default(0),
})
export type PresentationPictureMeta = z.infer<typeof PresentationPictureMeta>

// ---------------------------------------------------------------------------------------------------------------
// Words

const W = {
  th: {
    part: {
      background: 'ที่มาและเป้าหมาย',
      proposal: 'สิ่งที่เสนอ',
      flows: 'ขั้นตอนและแผนภาพ',
      screens: 'หน้าจอตัวอย่าง',
      data: 'ข้อมูลและ API',
      impact: 'ทางเลือก ผลกระทบ และความเสี่ยง',
      settled: 'เรื่องที่ได้ข้อสรุปแล้ว',
      open: 'คำถามที่ยังเปิดอยู่',
      decisions: 'สิ่งที่ขอให้ที่ประชุมตัดสินใจ',
    },
    goal: 'เป้าหมาย', users: 'ผู้ใช้', out: 'ไม่รวมในรอบนี้', components: 'ส่วนประกอบของระบบ', others: 'อื่น ๆ',
    data: 'ข้อมูลที่เปลี่ยน', entities: 'ข้อมูลที่ใช้', api: 'API ที่เปลี่ยน',
    dataCols: ['ตาราง', 'การเปลี่ยน', 'คอลัมน์'], entityCols: ['ข้อมูล', 'ความหมาย', 'รายการหลัก'], apiCols: ['API', 'การเปลี่ยน', 'ใช้ทำอะไร'],
    options: 'ทางเลือก', optionCols: ['ข้อเสนอ', 'เหตุผล', 'ทางเลือกอื่น', 'สถานะ'],
    impactRisk: 'ผลกระทบและความเสี่ยง', impacts: 'ผลกระทบ', risks: 'ความเสี่ยง', mitigation: 'วิธีลด',
    level: { high: 'สูง', medium: 'กลาง', low: 'ต่ำ' }, change: { new: 'ใหม่', changed: 'แก้ไข', removed: 'ยกเลิก', existing: 'เดิม', reused: 'ใช้ของเดิม' },
    area: { file: 'ไฟล์', job: 'งานเบื้องหลัง', data: 'ข้อมูล', api: 'API', screen: 'หน้าจอ', config: 'การตั้งค่า', other: 'อื่น ๆ' },
    status: { proposed: 'รอตัดสินใจ', accepted: 'ตกลงแล้ว' },
    useCases: 'ผู้ใช้กับสิ่งที่ทำได้', componentMap: 'ส่วนประกอบและการเชื่อมต่อ',
    agreeRequirements: (n: number) => `ยืนยันข้อกำหนดฉบับ ${n}`, agreeDesign: (n: number) => `ยืนยันการออกแบบฉบับ ${n}`,
    approve: 'อนุมัติ หรือขอให้แก้', review: 'รับผลงาน หรือขอให้แก้',
    decide: 'เลือกแนวทาง', answer: 'ตอบคำถาม', waits: (ids: string) => `ยังรอคำตอบ: ${ids}`,
    noAnswer: 'ผู้ที่ต้องตอบ: ', to: { requester: 'ผู้ขอ', team: 'ทีม' },
    more: (n: number) => `และอีก ${n} รายการ ดูในบันทึกย่อของสไลด์`, moreNamed: (s: string) => `ยังมีใน Yoda: ${s}`,
    missing: 'วาดภาพไม่สำเร็จ ดูภาพนี้ใน Yoda', continued: (i: number, n: number) => `(${i}/${n})`, topOnly: 'แสดงส่วนบน', piece: (i: number, n: number) => `ส่วนที่ ${i}/${n}`, goesOn: (at: string) => `ต่อที่ ${at}`, from: (at: string) => `ต่อจาก ${at}`, story: 'รองรับ',
    full: 'รายละเอียดครบ',
  },
  en: {
    part: {
      background: 'Background and goal',
      proposal: 'What is proposed',
      flows: 'Flows and diagrams',
      screens: 'Mock screens',
      data: 'Data and API',
      impact: 'Options, impact and risks',
      settled: 'Already settled',
      open: 'Open questions',
      decisions: 'Decisions needed from this meeting',
    },
    goal: 'Goal', users: 'Users', out: 'Not included', components: 'Parts of the system', others: 'Other',
    data: 'Data changes', entities: 'Data used', api: 'API changes',
    dataCols: ['Table', 'Change', 'Columns'], entityCols: ['Data', 'Meaning', 'Main fields'], apiCols: ['API', 'Change', 'Purpose'],
    options: 'Options', optionCols: ['Proposal', 'Reason', 'Other options', 'Status'],
    impactRisk: 'Impact and risks', impacts: 'Impact', risks: 'Risks', mitigation: 'Mitigation',
    level: { high: 'High', medium: 'Medium', low: 'Low' }, change: { new: 'New', changed: 'Changed', removed: 'Removed', existing: 'Existing', reused: 'Reused' },
    area: { file: 'File', job: 'Background job', data: 'Data', api: 'API', screen: 'Screen', config: 'Settings', other: 'Other' },
    status: { proposed: 'To decide', accepted: 'Agreed' },
    useCases: 'Who uses it, and for what', componentMap: 'Parts and connections',
    agreeRequirements: (n: number) => `Agree version ${n} of the requirements`, agreeDesign: (n: number) => `Agree version ${n} of the design`,
    approve: 'Approve, or ask for changes', review: 'Accept the work, or ask for changes',
    decide: 'Choose the way forward', answer: 'Answer', waits: (ids: string) => `Waiting for the answer: ${ids}`,
    noAnswer: 'Who answers: ', to: { requester: 'requester', team: 'team' },
    more: (n: number) => `and ${n} more, in this slide's notes`, moreNamed: (s: string) => `More in Yoda: ${s}`,
    missing: 'The picture could not be drawn. See it in Yoda.', continued: (i: number, n: number) => `(${i}/${n})`, topOnly: 'top part', piece: (i: number, n: number) => `Part ${i}/${n}`, goesOn: (at: string) => `Continues at ${at}`, from: (at: string) => `Continued from ${at}`, story: 'Serves',
    full: 'Full text',
  },
} as const
export const PRESENTATION_WORDS = W
export type PresentationLang = keyof typeof W

/** One line, with secrets and personal identifiers masked as everywhere else a text leaves its page. */
const one = (s: string | null | undefined) => redactSecretsInProse((s ?? '').replace(/\s+/g, ' ').trim())
const tx = (t: WsText | null | undefined) => one(shown(t))

const segments = new Map<string, Intl.Segmenter>()
/** Cut at a word's end (Thai has no spaces between words), with an ellipsis. */
export function clipWords(s: string, max: number): string {
  if (s.length <= max) return s
  let seg = segments.get('word')
  if (!seg) segments.set('word', (seg = new Intl.Segmenter('th', { granularity: 'word' })))
  let end = 0
  for (const w of seg.segment(s.slice(0, max + 40))) {
    if (w.index + w.segment.length > max - 1) break
    end = w.index + w.segment.length
  }
  return `${s.slice(0, end || max - 1).trimEnd()}…`
}

/** Markdown read as plain lines: headings, quotes, emphasis, links and tables become text; code blocks are left out. */
export function plainLines(markdown: string): string[] {
  return markdown
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split('\n')
    .filter((l) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(l))
    .map((l) => one(l.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*•+]\s+|\d+[.)]\s+)+/, '').replace(/^\s*\||\|\s*$/g, '').replace(/\s*\|\s*/g, ' · ').replace(/(\*\*|__|`)/g, '')))
    .filter(Boolean)
}

// ---------------------------------------------------------------------------------------------------------------
// The outline

export type PresentationSource = {
  lang: PresentationLang
  title: string
  projectName: string
  /** The title slide's lines: version, status, date. */
  facts: string[]
  /** The work item's own words and the version's saved introduction. */
  background: string[]
  model: WorkspaceModel | null
  kind: 'requirements' | 'design'
  versionN: number | null
  /** A version nobody has agreed yet, looked at in its workspace. */
  toAgree: boolean
  pages: readonly { key: string; roundId: string }[]
  review: Pick<DesignReviewResponse, 'review' | 'questions'> | null
  /** Results read on the page that carry no workspace version, by title. */
  texts: readonly { title: string; text: string; data?: RequirementsData | DesignData | null }[]
  /** The review or approval that waits. */
  ask: { title: string; type: 'review' | 'approval' } | null
}

const ITEMS = 9
const list = (items: PresentationItem[], full: string): Pick<PresentationSlide, 'items' | 'more' | 'notes'> => ({
  items: items.slice(0, ITEMS).map((i) => ({ lead: clipWords(i.lead, 110), text: clipWords(i.text, i.lead ? 170 : 230) })),
  more: Math.max(0, items.length - ITEMS),
  notes: notesOf(items.map((i) => [i.lead, i.text].filter(Boolean).join(': ')), full),
})
const NOTES_MAX = 6000
const notesOf = (lines: string[], head: string) => (lines.length ? clipWords(`${head}\n${lines.map((l) => `- ${l}`).join('\n')}`, NOTES_MAX) : '')

const PRIORITY = { must: 0, should: 1, could: 2, wont: 3 } as const
const RISK = { high: 0, medium: 1, low: 2 } as const

const columnNames = (t: WsTable) => {
  const moved = t.columns.filter((c) => c.mark !== 'existing')
  const cols: WsColumn[] = t.existing || moved.length < t.columns.length ? moved : t.columns
  return cols.map((c) => (c.mark === 'removed' ? `−${c.name}` : c.name)).join(', ')
}
const apiName = (a: WsApi) => (a.style === 'rest' ? `${a.method} ${a.path}` : [a.apiKind, a.name].filter(Boolean).join(' ')) || tx(a.title)

/** A table without the columns no row fills; the others share their width. */
function filledColumns(t: { columns: string[]; widths: number[]; rows: string[][] }): typeof t {
  const keep = t.columns.map((_, i) => i).filter((i) => i === 0 || t.rows.some((r) => r[i]))
  const all = keep.reduce((n, i) => n + t.widths[i]!, 0)
  return { columns: keep.map((i) => t.columns[i]!), widths: keep.map((i) => t.widths[i]! / all), rows: t.rows.map((r) => keep.map((i) => r[i]!)) }
}

/** The slides and the pictures an export of `parts` needs. A part without content has no slide. */
export function presentationOutline(src: PresentationSource, parts: readonly PresentationPart[] = PRESENTATION_PARTS): PresentationOutline {
  const w = W[src.lang]
  const m = src.model
  const on = new Set(parts)
  const slides: PresentationSlide[] = []
  const add = (part: PresentationPart, s: Partial<PresentationSlide> & Pick<PresentationSlide, 'layout'>) => {
    if (on.has(part)) slides.push(PresentationSlide.parse({ title: w.part[part], ...s, part }))
  }
  const bullets = (part: PresentationPart, items: PresentationItem[], s: Partial<PresentationSlide> = {}) => {
    const kept = items.filter((i) => i.text || i.lead)
    if (kept.length) add(part, { layout: 'bullets', ...list(kept, w.full), ...s })
  }

  slides.push(PresentationSlide.parse({ part: 'title', layout: 'title', title: clipWords(one(src.title), 140), subtitle: one(src.projectName), items: src.facts.map((text) => ({ text: one(text) })) }))

  // 2. Background and goal
  const goals = (m?.goals ?? []).map((g) => ({ lead: tx(g.title), text: tx(g.detail) }))
  const users = (m?.actors ?? []).filter((a) => !a.system).map((a) => tx(a.title))
  bullets('background', [
    ...src.background.flatMap(plainLines).slice(0, 5).map((text) => ({ lead: '', text })),
    ...goals.map((g, i) => (i ? g : { lead: `${w.goal}: ${g.lead}`, text: g.text })),
    ...(users.length ? [{ lead: w.users, text: users.join(', ') }] : []),
  ])

  // 3. What is proposed
  if (m) {
    const stories = [...m.stories].sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority]).filter((s) => s.priority !== 'wont')
    const out = [...m.outOfScope.map((o) => tx(o.title)), ...m.stories.filter((s) => s.priority === 'wont').map((s) => tx(s.title))]
    const outItem = out.length ? [{ lead: w.out, text: out.join(' · ') }] : []
    const one1 = (s: (typeof stories)[number]) => ({ lead: tx(s.title), text: tx(s.want) === tx(s.title) ? tx(s.so) : tx(s.want) })
    // Many stories are told by feature, so the slide stays short; their list is in the notes.
    const grouped = m.features.map((f) => ({ f, mine: stories.filter((s) => s.feature === f.id) })).filter((g) => g.mine.length)
    const rest = stories.filter((s) => !grouped.some((g) => g.mine.includes(s)))
    const byFeature = stories.length > ITEMS - outItem.length && grouped.length > 1
    const items = byFeature
      ? [...grouped.map((g) => ({ lead: tx(g.f.title), text: g.mine.map((s) => tx(s.title)).join(' · ') })), ...(rest.length ? [{ lead: w.others, text: rest.map((s) => tx(s.title)).join(' · ') }] : [])]
      : stories.length ? stories.map(one1) : m.features.map((f) => ({ lead: tx(f.title), text: tx(f.detail) }))
    // "Not included" always has its line, however many stories there are.
    const room = ITEMS - outItem.length
    const l = list([...items.slice(0, room), ...outItem], w.full)
    if (items.length || outItem.length) add('proposal', { layout: 'bullets', items: l.items, more: Math.max(0, items.length - room), notes: notesOf([...(items.length ? stories.map((s) => `${s.id} ${tx(s.title)}: ${tx(s.want)}`) : []), ...outItem.map((o) => `${o.lead}: ${o.text}`)], w.full) })
    // The component diagram already says this, unless it is not on a slide or a component has more to say.
    if (!on.has('flows') || m.components.some((c) => tx(c.detail))) bullets('proposal', m.components.map((c) => ({ lead: tx(c.title), text: [tx(c.detail), one(c.tech)].filter(Boolean).join(' · ') })), { title: w.components })
  }
  for (const t of src.texts) {
    if (t.data?.view === 'requirements') {
      bullets('proposal', [...t.data.stories.map((s) => ({ lead: one(s.want) || s.id, text: one(s.so) })), ...(t.data.outOfScope.length ? [{ lead: w.out, text: t.data.outOfScope.map(one).join(' · ') }] : [])], { subtitle: one(t.title) })
      if (t.data.stories.length) continue
    }
    bullets('proposal', plainLines(t.text).map((text) => ({ lead: '', text })), { subtitle: one(t.title) })
  }

  // 4. Flows and diagrams, 5. mock screens: pictures
  const diagrams: Omit<PresentationPicture, 'key' | 'roundId'>[] = []
  const diagram = (title: string, caption: string, code: string) => code && diagrams.push({ kind: 'diagram', title, caption, code })
  if (m && on.has('flows')) {
    if (m.components.length) diagram(w.componentMap, '', componentMermaid(m))
    const flows = m.flows.filter((f) => f.nodes.length).map((f) => () => diagram(tx(f.title), tx(f.detail), flowMermaid(m, f.id)))
    const sequences = m.sequences.map((s) => () => diagram(tx(s.title), tx(s.detail), sequenceMermaid(m, s.id)))
    // A design is told by its sequences first; the requirement's flow it stands on comes after the first two.
    const order = src.kind === 'design' ? [...sequences.slice(0, 2), ...flows, ...sequences.slice(2)] : flows
    for (const f of order) f()
    for (const s of m.stateMachines) diagram(tx(s.title), tx(s.detail), stateMermaid(m, s.id))
    if (src.kind === 'requirements' && m.useCases.length) diagram(w.useCases, '', useCaseMermaid(m, undefined, one(src.projectName) || 'System'))
  }
  for (const t of src.texts) {
    const d = t.data?.view === 'design' ? t.data.diagram : null
    if (d && d.nodes.length > 1) add('flows', { layout: 'diagram', subtitle: one(t.title), diagram: d as Slide['diagram'] })
  }
  const page = new Map(src.pages.map((p) => [p.key, p.roundId]))
  const screens = m && on.has('screens') ? m.screens.filter((s) => page.has(s.id)) : []
  const storyOf = new Map((m?.stories ?? []).map((s) => [s.id, tx(s.title)]))
  const pictures: PresentationPicture[] = [
    ...diagrams.slice(0, PRESENTATION_MAX_DIAGRAMS).map((d, i) => ({ ...d, key: `f${i + 1}`, title: clipWords(d.title, 110), caption: clipWords(d.caption, 200), roundId: null })),
    ...screens.slice(0, PRESENTATION_MAX_SCREENS).map((s, i) => {
      const names = s.stories.map((id) => storyOf.get(id)).filter((x): x is string => !!x)
      return { key: `s${i + 1}`, kind: 'screen' as const, title: clipWords(tx(s.title), 110), caption: names.length ? `${w.story}: ${clipWords(names.join(' · '), 150)}` : '', code: null, roundId: page.get(s.id)! }
    }),
  ]

  // 6. Data and API
  if (m) {
    const tables = m.tables.filter((t) => !t.existing || t.columns.some((c) => c.mark !== 'existing'))
    const table = (title: string, cols: readonly string[], widths: number[], rows: string[][]) =>
      rows.length && add('data', { layout: 'table', title, table: filledColumns({ columns: [...cols], widths, rows: rows.slice(0, ITEMS).map((r) => r.map((c, i) => clipWords(c, i === 2 ? 150 : 90))) }), more: Math.max(0, rows.length - ITEMS), notes: notesOf(rows.map((r) => r.filter(Boolean).join(' | ')), w.full) })
    if (tables.length) table(w.data, w.dataCols, [0.26, 0.15, 0.59], tables.map((t) => [tx(t.title), w.change[t.existing ? 'changed' : 'new'], columnNames(t)]))
    else table(w.entities, w.entityCols, [0.24, 0.38, 0.38], m.entities.map((e) => [tx(e.title), tx(e.detail), e.attributes.map((a) => tx(a.label) || a.name).join(', ')]))
    table(w.api, w.apiCols, [0.42, 0.15, 0.43], apiOperations(m).filter((a) => a.change !== 'reused').map((a) => [apiName(a), w.change[a.change], tx(a.title)]))
  }

  // 7. Options, impact and risks
  if (m) {
    const adrs = [...m.decisions].sort((a, b) => Number(a.status === 'accepted') - Number(b.status === 'accepted'))
    if (adrs.length) {
      const rows = adrs.map((d) => [tx(d.title), tx(d.detail) || tx(d.context), d.options.map((o) => [tx(o.title), tx(o.why)].filter(Boolean).join(': ')).join(' / ') || '-', w.status[d.status]])
      add('impact', { layout: 'table', title: w.options, table: { columns: [...w.optionCols], widths: [0.26, 0.27, 0.32, 0.15], rows: rows.slice(0, 6).map((r) => r.map((c) => clipWords(c, 150))) }, more: Math.max(0, rows.length - 6), notes: notesOf(rows.map((r) => r.join(' | ')), w.full) })
    }
  }
  const risks = [
    ...[...(m?.risks ?? [])].sort((a, b) => RISK[a.level] - RISK[b.level]).map((r) => ({ lead: `[${w.level[r.level]}] ${tx(r.title)}`, text: r.mitigation ? `${w.mitigation}: ${tx(r.mitigation)}` : tx(r.detail) })),
    ...(src.review?.review?.risks ?? []).map((r) => ({ lead: `[${w.level[r.severity === 'blocker' ? 'high' : r.severity === 'important' ? 'medium' : 'low']}] ${one(r.title)}`, text: one(r.detail) })),
  ]
  const impacts = (m?.impacts ?? []).map((i) => ({ lead: `${w.area[i.area]} · ${w.change[i.change]}`, text: tx(i.title) }))
  if (risks.length || impacts.length) {
    const COL = 6
    const col = (title: string, items: PresentationItem[]) => ({ title, items: items.slice(0, COL).map((i) => ({ lead: clipWords(i.lead, 90), text: clipWords(i.text, 130) })) })
    add('impact', {
      layout: 'columns',
      title: w.impactRisk,
      columns: [...(impacts.length ? [col(w.impacts, impacts)] : []), ...(risks.length ? [col(w.risks, risks)] : [])],
      more: Math.max(0, impacts.length - COL) + Math.max(0, risks.length - COL),
      notes: notesOf([...impacts, ...risks].map((i) => `${i.lead}: ${i.text}`), w.full),
    })
  }

  // 8. What is settled, 9. what is open
  const open = m ? openQuestions(m) : []
  const asked = src.review?.questions ?? []
  bullets('settled', [
    ...(m?.decisions ?? []).filter((d) => d.status === 'accepted').map((d) => ({ lead: tx(d.title), text: tx(d.detail) || tx(d.consequences) })),
    ...asked.filter((q) => q.state === 'resolved' && q.resolution).map((q) => ({ lead: one(q.question), text: one(q.resolution) })),
    ...(src.review?.review?.decisions ?? []).map((d) => ({ lead: '', text: one(d) })),
    ...(m?.questions ?? []).filter((q) => !open.includes(q)).map((q) => ({ lead: tx(q.title), text: tx(q.answer) })),
  ])
  const openTexts = src.texts.flatMap((t) => (t.data?.view === 'requirements' ? t.data.openQuestions : []))
  bullets('open', [
    ...asked.filter((q) => q.state !== 'resolved').map((q) => ({ lead: one(q.ask), text: one(q.why) })),
    ...[...open].sort((a, b) => b.blocks.length - a.blocks.length).map((q) => ({ lead: tx(q.title), text: [`${w.noAnswer}${w.to[q.to]}`, tx(q.detail)].filter(Boolean).join(' · ') })),
    ...openTexts.map((q) => ({ lead: one(q), text: '' })),
  ])

  // 10. The decisions needed: only what the saved data says is waiting
  const decisions: PresentationItem[] = [
    ...(src.ask ? [{ lead: one(src.ask.title), text: w[src.ask.type === 'review' ? 'review' : 'approve'] }] : []),
    ...(src.toAgree && src.versionN ? [{ lead: src.kind === 'design' ? w.agreeDesign(src.versionN) : w.agreeRequirements(src.versionN), text: '' }] : []),
    ...(m?.decisions ?? []).filter((d) => d.status === 'proposed').map((d) => ({ lead: `${w.decide}: ${tx(d.title)}`, text: d.options.length ? `${w.options}: ${d.options.map((o) => tx(o.title)).join(' / ')}` : tx(d.detail) })),
    ...asked.filter((q) => q.state !== 'resolved' && q.severity === 'blocker').map((q) => ({ lead: `${w.answer}: ${one(q.ask)}`, text: q.options.length ? `${w.options}: ${q.options.map(one).join(' / ')}` : '' })),
    ...open.filter((q) => q.blocks.length).map((q) => ({ lead: `${w.answer}: ${tx(q.title)}`, text: w.waits(q.blocks.map((id) => storyOf.get(id) || id).join(' · ')) })),
  ]
  if (decisions.length) {
    const DECISIONS = 6
    const l = list(decisions, w.full)
    add('decisions', { layout: 'decision', ...l, items: l.items.slice(0, DECISIONS), more: Math.max(0, decisions.length - DECISIONS) })
  }

  return {
    title: one(src.title),
    subtitle: one(src.projectName),
    lang: src.lang,
    parts: PRESENTATION_PARTS.filter((p) => on.has(p)),
    slides,
    pictures,
    leftOut: { diagram: diagrams.slice(PRESENTATION_MAX_DIAGRAMS).map((d) => d.title), screen: screens.slice(PRESENTATION_MAX_SCREENS).map((s) => tx(s.title)) },
  }
}

/** How much each part holds, for the dialog: pictures for flows and screens, else the items on its slides. */
export function presentationCounts(o: PresentationOutline): PresentationOptions['parts'] {
  return PRESENTATION_PARTS.map((part) => {
    const mine = o.slides.filter((s) => s.part === part)
    const pics = o.pictures.filter((p) => (part === 'flows' ? p.kind === 'diagram' : part === 'screens' && p.kind === 'screen')).length
    const left = part === 'flows' ? o.leftOut.diagram.length : part === 'screens' ? o.leftOut.screen.length : 0
    const items = mine.reduce((n, s) => n + s.more + s.items.length + (s.table?.rows.length ?? 0) + s.columns.reduce((k, c) => k + c.items.length, 0) + (s.diagram ? 1 : 0), 0)
    return { part, count: pics + left + items }
  }).filter((p) => p.count > 0)
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures on slides

/** The room a slide has for pictures, inches: the builder draws to the same numbers. */
export const PICTURE_BOX = { w: 12.13, h: 4.85, gap: 0.3 }
/** The strip above and below each part of a cut picture: which part it is, and the letter it continues at. */
export const PICTURE_MARK_H = 0.32
/** Text smaller than this is hard to read in a meeting: a picture is cut only when it would be. */
export const READABLE_PT = 9
const LARGEST_PT = 18

/** A part of a picture, in its pixels. */
export type PictureCrop = { y: number; h: number }
export type PicturePlan = { slides: PictureCrop[][]; /** Inches per pixel, the same for every part. */ scale: number; pt: number; /** The rest below was left out. */ cut: boolean }
export type DrawnPicture = PresentationPictureMeta & { w: number; h: number }

/** `n` parts cut only at the rows given, the tallest as short as it can be; null when the cuts do not give `n`. */
function split(p: DrawnPicture, rows: readonly number[], n: number): PictureCrop[] | null {
  const ends = [...rows, p.h]
  const fill = (tallest: number): PictureCrop[] | null => {
    const out: PictureCrop[] = []
    let from = p.head
    while (from < p.h) {
      const to = ends.findLast((c) => c > from && c - from <= tallest)
      if (!to || out.length === n) return null
      out.push({ y: from, h: to - from })
      from = to
    }
    return out
  }
  let low = 1
  let high = p.h - p.head
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (fill(mid)) high = mid
    else low = mid + 1
  }
  const parts = fill(high)
  return parts?.length === n ? parts : null
}

/**
 * Where a picture goes. Whole on one slide whenever its text is readable there. Otherwise in parts side by side, as few
 * slides and parts as make it readable (at most `maxSlides`), or the most readable way when none does. A cut that goes
 * through several lines (a decision's branches) is taken only when the others leave the text too small.
 */
export function planPicture(p: DrawnPicture, maxSlides: number, box: { w: number; h: number; gap: number } = PICTURE_BOX): PicturePlan {
  const whole = Math.min(box.w / p.w, box.h / p.h, LARGEST_PT / 72 / p.font)
  const one: PicturePlan = { slides: [[{ y: 0, h: p.h }]], scale: whole, pt: whole * p.font * 72, cut: false }
  if (one.pt >= READABLE_PT) return one
  const inParts = (rows: readonly number[]): PicturePlan => {
    let best = one
    for (let slides = 1; slides <= maxSlides; slides++) {
      for (let across = 1; across <= 4; across++) {
        const parts = slides * across > 1 && split(p, rows, slides * across)
        if (!parts) continue
        const tallest = Math.max(...parts.map((x) => x.h)) + p.head
        const scale = Math.min((box.w - (across - 1) * box.gap) / (across * p.w), (box.h - 2 * PICTURE_MARK_H) / tallest, LARGEST_PT / 72 / p.font)
        const x = { slides: Array.from({ length: slides }, (_, i) => parts.slice(i * across, (i + 1) * across)), scale, pt: scale * p.font * 72, cut: false }
        if (x.pt >= READABLE_PT) return x
        // One more part must be worth the cut.
        if (x.pt > best.pt * 1.12) best = x
      }
    }
    return best
  }
  const cuts = [...new Set(p.cuts)].filter((c) => c > p.head + 40 && c < p.h - 40).sort((a, b) => a - b)
  const rough = new Set(p.rough)
  const clean = inParts(cuts.filter((c) => !rough.has(c)))
  if (clean.pt >= READABLE_PT || !rough.size) return clean
  const any = inParts(cuts)
  return any.pt > clean.pt * 1.25 ? any : clean
}

/** Which of several drawings of one diagram suits a slide best: readable in the fewest parts, then the largest text. */
export function bestDrawing<T extends DrawnPicture>(ways: readonly [T, ...T[]]): T {
  const rank = (d: T) => {
    const p = planPicture(d, 2)
    return { readable: p.pt >= READABLE_PT, parts: p.slides.flat().length, pt: p.pt }
  }
  return ways.reduce((a, b) => {
    const [x, y] = [rank(a), rank(b)]
    if (x.readable !== y.readable) return y.readable ? b : a
    if (x.readable && x.parts !== y.parts) return y.parts < x.parts ? b : a
    return y.pt > x.pt ? b : a
  })
}

/** A screen beside another one: its top part, when the page is much taller than its half of the slide. */
function planHalf(p: DrawnPicture): PicturePlan {
  const box = { w: (PICTURE_BOX.w - PICTURE_BOX.gap) / 2, h: PICTURE_BOX.h - 0.5 }
  const fits = Math.min(box.w / p.w, box.h / p.h)
  const full = box.w / p.w
  if (fits > full * 0.75) return { slides: [[{ y: 0, h: p.h }]], scale: fits, pt: fits * p.font * 72, cut: false }
  const room = box.h / full
  const h = [...p.cuts].filter((c) => c <= room && c > room * 0.6).sort((a, b) => b - a)[0] ?? Math.floor(room)
  return { slides: [[{ y: 0, h }]], scale: full, pt: full * p.font * 72, cut: true }
}

export type PlacedPicture = { key: string; title: string; caption: string; crops: PictureCrop[]; /** The number of the first part here, from 0, and of all parts of the picture. */ first: number; parts: number; scale: number; head: number }
export type PicturesSlide = { part: 'flows' | 'screens'; layout: 'pictures'; title: string; subtitle: string; pictures: PlacedPicture[]; footnote: string; notes: string }
export type PresentationDeck = Pick<Deck, 'title' | 'subtitle'> & { lang: PresentationLang; slides: (PresentationSlide | PicturesSlide)[] }

/**
 * The finished order of slides, now that the pictures' sizes are known: flows and screens share what is left of
 * `PRESENTATION_MAX_SLIDES`, one slide in turn. A picture that could not be drawn is named instead.
 */
export function presentationDeck(o: PresentationOutline, drawn: ReadonlyMap<string, DrawnPicture>): PresentationDeck {
  const w = W[o.lang]
  const kinds = { diagram: o.pictures.filter((p) => p.kind === 'diagram' && drawn.has(p.key)), screen: o.pictures.filter((p) => p.kind === 'screen' && drawn.has(p.key)) }
  const missing = { diagram: o.pictures.filter((p) => p.kind === 'diagram' && !drawn.has(p.key)), screen: o.pictures.filter((p) => p.kind === 'screen' && !drawn.has(p.key)) }

  const want = {
    diagram: kinds.diagram.reduce((n, p) => n + planPicture(drawn.get(p.key)!, 2).slides.length, 0),
    screen: kinds.screen.length > 3 ? Math.ceil(kinds.screen.length / 2) : kinds.screen.length,
  }
  const give = { diagram: 0, screen: 0 }
  let room = Math.max(4, PRESENTATION_MAX_SLIDES - o.slides.length)
  while (room > 0 && (give.diagram < want.diagram || give.screen < want.screen)) {
    for (const k of ['diagram', 'screen'] as const) {
      if (room > 0 && give[k] < want[k]) {
        give[k]++
        room--
      }
    }
  }

  const footnote = (k: 'diagram' | 'screen', rest: readonly string[]) => {
    const names = [...rest, ...o.leftOut[k]]
    return names.length ? clipWords(w.moreNamed(names.join(' · ')), 220) : ''
  }
  const flows: PicturesSlide[] = []
  const restFlows: string[] = []
  kinds.diagram.forEach((p, i) => {
    // Every diagram that follows still gets a slide of its own when there is one.
    const left = give.diagram - flows.length
    if (left <= 0) return void restFlows.push(p.title)
    const after = kinds.diagram.length - i - 1
    const d = drawn.get(p.key)!
    const plan = planPicture(d, Math.max(1, Math.min(2, left - Math.min(after, left - 1))))
    const parts = plan.slides.flat().length
    plan.slides.forEach((crops, k) =>
      flows.push({ part: 'flows', layout: 'pictures', title: plan.slides.length > 1 ? `${p.title} ${w.continued(k + 1, plan.slides.length)}` : p.title, subtitle: w.part.flows, pictures: [{ key: p.key, title: '', caption: '', crops, first: k * plan.slides[0]!.length, parts, scale: plan.scale, head: d.head }], footnote: '', notes: p.caption }),
    )
  })
  const screens: PicturesSlide[] = []
  const restScreens: string[] = []
  const pairs = kinds.screen.length > give.screen
  for (let i = 0; i < kinds.screen.length; i += pairs ? 2 : 1) {
    const group = kinds.screen.slice(i, i + (pairs ? 2 : 1))
    if (screens.length >= give.screen) {
      restScreens.push(...group.map((p) => p.title))
      continue
    }
    const alone = group.length === 1
    screens.push({
      part: 'screens',
      layout: 'pictures',
      title: alone ? group[0]!.title : w.part.screens,
      subtitle: alone ? [w.part.screens, group[0]!.caption].filter(Boolean).join(' · ') : '',
      pictures: group.map((p) => {
        const d = drawn.get(p.key)!
        const plan = alone ? planPicture(d, 1) : planHalf(d)
        return { key: p.key, title: alone ? '' : plan.cut ? `${p.title} (${w.topOnly})` : p.title, caption: alone ? '' : p.caption, crops: plan.slides[0]!, first: 0, parts: plan.slides[0]!.length, scale: plan.scale, head: d.head }
      }),
      footnote: '',
      notes: group.map((p) => [p.title, p.caption].filter(Boolean).join('\n')).join('\n\n'),
    })
  }
  if (flows.length) flows.at(-1)!.footnote = footnote('diagram', [...restFlows, ...missing.diagram.map((p) => p.title)])
  if (screens.length) screens.at(-1)!.footnote = footnote('screen', [...restScreens, ...missing.screen.map((p) => p.title)])
  const named = (part: 'flows' | 'screens', pics: PresentationPicture[], left: readonly string[]): PresentationSlide[] =>
    pics.length ? [PresentationSlide.parse({ part, layout: 'bullets', title: w.part[part], subtitle: w.missing, items: [...pics.map((p) => ({ lead: p.title, text: p.caption })), ...left.map((text) => ({ text }))].slice(0, ITEMS) })] : []

  const slides: PresentationDeck['slides'] = []
  const at = (p: PresentationPart | 'title') => o.slides.filter((s) => s.part === p)
  slides.push(...at('title'))
  for (const p of PRESENTATION_PARTS) {
    if (p === 'flows') slides.push(...(flows.length ? flows : named('flows', missing.diagram, o.leftOut.diagram)))
    if (p === 'screens') slides.push(...(screens.length ? screens : named('screens', missing.screen, o.leftOut.screen)))
    slides.push(...at(p))
  }
  return { title: o.title, subtitle: o.subtitle, lang: o.lang, slides: withinDeck(slides) }
}

/** Never past the limit: a task with many results gives up its later slides first; what they said moves to the notes. */
function withinDeck(slides: PresentationDeck['slides']): PresentationDeck['slides'] {
  const out = [...slides]
  for (const part of ['proposal', 'flows', 'screens', 'data', 'impact'] as const) {
    while (out.length > PRESENTATION_MAX_SLIDES && out.filter((s) => s.part === part).length > 1) {
      const i = out.findLastIndex((s) => s.part === part)
      const [gone] = out.splice(i, 1)
      const j = out.findLastIndex((s) => s.part === part)
      const kept = out[j]!
      const notes = clipWords([kept.notes, [gone!.title, gone!.subtitle].filter(Boolean).join(' · '), gone!.notes].filter(Boolean).join('\n\n'), NOTES_MAX * 2)
      out[j] = kept.layout === 'pictures' ? { ...kept, notes } : { ...kept, notes, more: kept.more + (gone!.layout === 'pictures' ? 0 : gone!.more + gone!.items.length) }
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Shortening by the AI

/** Texts longer than this may be shortened. */
export const PRESENTATION_SHORTEN_OVER = 120
export const PRESENTATION_SHORTEN_MAX = 40

/** The outline's long texts, each with how to put a shorter one in its place. */
export function longTexts(o: PresentationOutline): { text: string; set: (s: string) => void }[] {
  const out: { text: string; set: (s: string) => void }[] = []
  for (const s of o.slides) {
    if (s.layout === 'title') continue
    for (const i of [...s.items, ...s.columns.flatMap((c) => c.items)]) out.push({ text: i.text, set: (t) => (i.text = t) })
  }
  return out.filter((x) => x.text.length > PRESENTATION_SHORTEN_OVER).slice(0, PRESENTATION_SHORTEN_MAX)
}

const facts = (s: string) => s.match(/\d+(?:[.,:/]\d+)*|[A-Za-z][A-Za-z0-9_-]+/g) ?? []
const NEGATIONS = /ไม่|ห้าม|ยกเว้น|เว้นแต่|\b(?:not|no|never|without|except|unless|only)\b|n't\b/gi
/**
 * The AI's shorter text when it can be trusted, else null: really shorter, one line, no number or Latin word that the
 * saved text does not have, every number still there, and no "not" gained or lost. The saved text stays in the notes.
 */
export function shorterText(original: string, proposed: string): string | null {
  const s = one(proposed)
  if (!s || s.length >= original.length || s.length < 8) return null
  const had = new Set(facts(original).map((x) => x.toLowerCase()))
  const has = new Set(facts(s).map((x) => x.toLowerCase()))
  if ([...has].some((x) => !had.has(x)) || [...had].some((x) => /^\d/.test(x) && !has.has(x))) return null
  if ((original.match(NEGATIONS) ?? []).length !== (s.match(NEGATIONS) ?? []).length) return null
  return s
}
