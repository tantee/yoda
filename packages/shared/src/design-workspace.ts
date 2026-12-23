import { apiBadge, apiLabel, apiSnippet, isApiType } from './api-spec.js'
import { DESIGN_KIND_INFO, DESIGN_KINDS, dropDesignRefs, type DesignBasedOn, type DesignListKey, type WsApi, type WsApiField, type WsComponent, type WsSequence } from './design-model.js'
import type { DesignData, DesignSectionKey, ViewDiagram } from './task-views.js'
import {
  allElements,
  forAi,
  mermaidLabel,
  openQuestions,
  shown,
  srsBlock,
  srsInline,
  withoutId,
  WorkspaceModel,
  WS_KIND_INFO,
  WS_KINDS,
  partMarkdown,
  type SrsPart,
  type SrsScreenPage,
  type WsChange,
  type WsKind,
  type WsListKey,
  type WsOp,
  type WsText,
  hasNoteMarks,
  noNoteMarks,
} from './workspace.js'

/**
 * The design workspace (1.92.0, docs/design/requirements-workspace.md §3.2, §4.4, §5.1, §5.2, §9, phase 3). A design
 * version's model is the agreed requirement version it was based on (read-only in the design workspace) plus the
 * design: components, sequences, tables, APIs, decisions, risks and impact. Every picture (component and sequence
 * diagrams, the traceability table) and the design document are drawn from it by code.
 */

/** Kinds a design workspace may change: the design, and its own open questions. */
export const DESIGN_EDIT_KINDS: readonly WsKind[] = [...DESIGN_KINDS, 'question']
/** Kinds a requirements workspace may change: everything but the design. */
export const REQUIREMENT_KINDS: readonly WsKind[] = WS_KINDS.filter((k) => !(DESIGN_KINDS as readonly string[]).includes(k))

/** The kinds a workspace of this kind may change (`applyOps`'s `allowed`). */
export function kindsFor(kind: string): readonly WsKind[] {
  return kind === 'design' ? DESIGN_EDIT_KINDS : REQUIREMENT_KINDS
}

/** The requirement's lists a design carries over (its questions stay the BA's). */
const requirementLists = (): WsListKey[] => REQUIREMENT_KINDS.filter((k) => k !== 'question').map((k) => WS_KIND_INFO[k].list)
const designLists = (): DesignListKey[] => DESIGN_KINDS.map((k) => DESIGN_KIND_INFO[k].list)

type Loose = Record<string, unknown>

// ---------------------------------------------------------------------------------------------------------------
// Seeding and rebasing (§3.2)

/** Version 1 of a design: the agreed requirement (its questions left out) with no design yet. */
export function seedDesign(req: WorkspaceModel, basedOn: DesignBasedOn): WorkspaceModel {
  const m = structuredClone(req) as unknown as Loose
  for (const l of designLists()) m[l] = []
  m.questions = []
  m.basedOn = basedOn
  return WorkspaceModel.parse(m)
}

/**
 * The design moved onto a newer agreed requirement version: the requirement's part is replaced, the design is kept,
 * and design references to requirement elements that are gone are cleared.
 */
export function rebaseDesign(design: WorkspaceModel, req: WorkspaceModel, basedOn: DesignBasedOn): WorkspaceModel {
  const m = structuredClone(design) as unknown as Loose
  const before = new Set(requirementLists().flatMap((l) => (design[l] as { id: string }[]).map((e) => e.id)))
  for (const l of requirementLists()) m[l] = structuredClone(req[l])
  const seq = m.seq as Record<string, number>
  for (const [prefix, n] of Object.entries(req.seq)) seq[prefix] = Math.max(seq[prefix] ?? 0, n)
  m.basedOn = basedOn
  const now = new Set(requirementLists().flatMap((l) => (req[l] as { id: string }[]).map((e) => e.id)))
  for (const gone of before) {
    if (now.has(gone)) continue
    dropDesignRefs(m as Record<DesignListKey, unknown[]>, gone)
    for (const q of m.questions as { blocks: string[] }[]) q.blocks = q.blocks.filter((x) => x !== gone)
  }
  return WorkspaceModel.parse(m)
}

/** File paths an exploration report names (for the impact list when no AI drafts the design). */
export function pathsInReport(text: string, max = 30): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(/(?:^|[\s`'"([])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s`'"),:;\]])/gm)) {
    const p = m[1]!
    if (p.length > 200 || p.includes('..')) continue
    out.add(p)
    if (out.size >= max) break
  }
  return [...out]
}

/** The impact entries for the files an exploration report names, as operations (people's, so not translated). */
export function impactOps(report: string, m: WorkspaceModel): WsOp[] {
  const have = new Set(m.impacts.map((i) => shown(i.title)))
  return pathsInReport(report)
    .filter((p) => !have.has(p))
    .map((p): WsOp => ({ op: 'add', kind: 'impact', fields: { title: p, area: 'file', change: 'changed' } }))
}

// ---------------------------------------------------------------------------------------------------------------
// Traceability (§5.2) and the self-check

type Carrier = { id: string; title: WsText; stories?: string[]; detail?: WsText | null; states?: { id: string; label: WsText }[] }

/** The requirement's screens (phase 2 adds them; none before). */
export function screensOf(m: WorkspaceModel): Carrier[] {
  const list = (m as unknown as { screens?: unknown }).screens
  return Array.isArray(list) ? (list as Carrier[]).filter((s) => s && typeof s.id === 'string') : []
}

export type TraceRow = {
  story: string
  title: string
  apis: string[]
  tables: string[]
  screens: string[]
  sequences: string[]
  components: string[]
  /** An API, a table, a screen or a sequence carries it. */
  carried: boolean
}

/** Every story and what carries it in the design: nothing asked for that nothing builds (§3.2). */
export function traceability(m: WorkspaceModel): TraceRow[] {
  const by = (list: Carrier[], storyId: string) => list.filter((x) => (x.stories ?? []).includes(storyId)).map((x) => x.id)
  return m.stories.map((s) => {
    const row = {
      story: s.id,
      title: shown(s.title) || shown(s.want),
      apis: by(apiOperations(m), s.id),
      tables: by(m.tables, s.id),
      screens: by(screensOf(m), s.id),
      sequences: by(m.sequences, s.id),
      components: by(m.components, s.id),
    }
    return { ...row, carried: row.apis.length + row.tables.length + row.screens.length + row.sequences.length > 0 }
  })
}

/**
 * The API elements that are operations (1.100.0): endpoints, queries, mutations, events. A type, an input or an enum
 * serves stories through the operations that use it, so it is not asked to name any.
 */
export const apiOperations = (m: WorkspaceModel): WsApi[] => m.apis.filter((a) => !isApiType(a))

/** Design elements no story asks for: nothing built that nobody asked for (§5.2). */
export function untracedDesign(m: WorkspaceModel): string[] {
  return [...apiOperations(m), ...m.tables, ...m.sequences].filter((x) => !x.stories.length).map((x) => x.id)
}

/** What a design version still lacks, each problem naming its element first (the AI's self-check, §6.2). */
export function checkDesign(m: WorkspaceModel): string[] {
  const out: string[] = []
  for (const r of traceability(m)) if (!r.carried) out.push(`${r.story}: no API, table, screen or sequence carries this story`)
  for (const a of apiOperations(m)) if (!a.stories.length) out.push(`${a.id}: the API serves no story`)
  for (const a of m.apis) {
    if (a.style !== 'rest' && !a.name.trim()) out.push(`${a.id}: the ${a.style} ${a.apiKind ?? 'element'} has no name`)
    if (a.style === 'graphql' && (a.apiKind === 'query' || a.apiKind === 'mutation' || a.apiKind === 'subscription') && !a.returns.trim()) out.push(`${a.id}: the ${a.apiKind} says no return type`)
    if (isApiType(a) && !a.members.length && a.change !== 'reused') out.push(`${a.id}: the ${a.apiKind} has no fields or values`)
    if (a.style === 'event' && a.apiKind === 'event' && !a.component) out.push(`${a.id}: the event names no producer (component)`)
  }
  for (const t of m.tables) {
    if (!t.columns.length) out.push(`${t.id}: the table has no columns`)
    if (!t.stories.length) out.push(`${t.id}: the table serves no story`)
  }
  for (const s of m.sequences) {
    if (s.participants.length < 2) out.push(`${s.id}: a sequence needs at least two participants`)
    if (!s.messages.length) out.push(`${s.id}: the sequence has no messages`)
  }
  for (const d of m.decisions) if (!d.context || !shown(d.context).trim()) out.push(`${d.id}: the decision does not say its context`)
  for (const r of m.risks) if (r.level === 'high' && (!r.mitigation || !shown(r.mitigation).trim())) out.push(`${r.id}: a high risk needs a mitigation`)
  return out
}

/** The design's small bars: stories carried, APIs with stories, tables with columns, questions answered. */
export function designCompleteness(m: WorkspaceModel): { key: 'traced' | 'apis' | 'tables' | 'answered'; done: number; total: number }[] {
  const tr = traceability(m)
  return [
    { key: 'traced', done: tr.filter((r) => r.carried).length, total: tr.length },
    { key: 'apis', done: apiOperations(m).filter((a) => a.stories.length).length, total: apiOperations(m).length },
    { key: 'tables', done: m.tables.filter((t) => t.columns.length).length, total: m.tables.length },
    { key: 'answered', done: m.questions.filter((q) => q.answer && shown(q.answer).trim()).length, total: m.questions.length },
  ]
}

// ---------------------------------------------------------------------------------------------------------------
// Mermaid, generated by code (D3)

const mid = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_')
// The same marks as the requirements diagrams (workspace.ts, 1.94.1): soft-blue fill, dark text, a marked outline.
const DIFF_CLASSES = [
  '  classDef added fill:#E8F0FB,stroke:#2F8A4F,stroke-width:3px,color:#1A2433',
  '  classDef changed fill:#E8F0FB,stroke:#B07800,stroke-width:3px,stroke-dasharray:5 3,color:#1A2433',
]

/**
 * A label for a sequence diagram, where labels are not quoted and the text of a message ends at `;` or `#`: one line,
 * cut to `max`, and every character that could end the text, start an entity, a directive, shape data or a URL scheme
 * written as a Mermaid entity code (`#59;`), which Mermaid turns back into the character only after parsing.
 */
export function sequenceLabel(s: string, max = 80): string {
  const one = s.replace(/\s+/g, ' ').trim()
  const cut = one.length > max ? `${one.slice(0, max - 1)}…` : one
  return cut.replace(/[`|]/g, ' ').replace(/[&#"<>;:%{}]/g, (c) => `#${c.charCodeAt(0)};`)
}

/** The components as a Mermaid flowchart (C4 container level): shapes by type, arrows for what each uses. */
export function componentMermaid(m: WorkspaceModel, changes?: Map<string, WsChange>, lang: 'team' | 'en' = 'team'): string {
  if (!m.components.length) return ''
  const txt = (t: WsText) => (lang === 'en' ? forAi(t) : shown(t))
  const lines = ['flowchart LR', '  classDef comp fill:#E8F0FB,stroke:#1F5FBF,color:#1A2433', '  classDef ext fill:#FFFFFF,stroke:#5B6B82,stroke-dasharray:4 3,color:#1A2433', ...DIFF_CLASSES]
  const shape = (c: WsComponent, l: string) => {
    const q = `"${l}"`
    switch (c.type) {
      case 'database':
        return `[(${q})]`
      case 'queue':
        return `[/${q}/]`
      case 'job':
        return `([${q}])`
      case 'external':
        return `{{${q}}}`
      default:
        return `[${q}]`
    }
  }
  for (const c of m.components) {
    const l = mermaidLabel(`${c.id} ${txt(c.title)}${c.tech.trim() ? ` · ${c.tech.trim()}` : ''}`, 90)
    lines.push(`  c_${mid(c.id)}${shape(c, l)}:::${c.type === 'external' ? 'ext' : 'comp'}`)
  }
  const known = new Set(m.components.map((c) => c.id))
  for (const c of m.components)
    for (const u of c.uses) if (known.has(u.to)) lines.push(`  c_${mid(c.id)} -->${u.label && txt(u.label).trim() ? `|"${mermaidLabel(txt(u.label), 40)}"|` : ''} c_${mid(u.to)}`)
  for (const [elementId, ch] of changes ?? []) if (ch !== 'removed' && known.has(elementId)) lines.push(`  class c_${mid(elementId)} ${ch}`)
  return lines.join('\n')
}

const ARROWS: Record<WsSequence['messages'][number]['kind'], string> = { call: '->>', reply: '-->>', async: '-)' }
const SEQ_TINT = { added: 'rgb(229, 243, 234)', changed: 'rgb(252, 240, 215)' } as const

/**
 * A sequence as a Mermaid sequence diagram: participants left to right (an actor marked 👤), messages in order, and
 * consecutive messages of one group inside a `critical` box. A new or changed sequence is tinted when `changes` is given.
 */
export function sequenceMermaid(m: WorkspaceModel, seqId: string, changes?: Map<string, WsChange>, lang: 'team' | 'en' = 'team'): string {
  const s = m.sequences.find((x) => x.id === seqId)
  if (!s || !s.participants.length) return ''
  const txt = (t: WsText) => (lang === 'en' ? forAi(t) : shown(t))
  const nameOf = (pid: string) => {
    const c = m.components.find((x) => x.id === pid)
    if (c) return txt(c.title)
    const a = m.actors.find((x) => x.id === pid)
    return a ? `👤 ${txt(a.title)}` : pid
  }
  const lines = ['sequenceDiagram']
  for (const p of s.participants) lines.push(`  participant p_${mid(p)} as ${sequenceLabel(nameOf(p), 50)}`)
  const ch = changes?.get(s.id)
  const tint = ch === 'added' || ch === 'changed' ? SEQ_TINT[ch] : null
  const pad = tint ? '    ' : '  '
  if (tint) lines.push(`  rect ${tint}`)
  let group: string | null = null
  for (const x of s.messages) {
    const g = x.group ? txt(x.group).trim() || null : null
    if (g !== group) {
      if (group !== null) lines.push(`${pad}end`)
      if (g !== null) lines.push(`${pad}critical ${sequenceLabel(g, 60)}`)
      group = g
    }
    lines.push(`${pad}${group !== null ? '  ' : ''}p_${mid(x.from)}${ARROWS[x.kind]}p_${mid(x.to)}: ${sequenceLabel(txt(x.label)) || ' '}`)
  }
  if (group !== null) lines.push(`${pad}end`)
  if (tint) lines.push('  end')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------------------------
// The design document, by template from an agreed version (§9.1, D12)

export type DesignDocOptions = {
  lang: 'th' | 'en'
  title: string
  versionN: number
  agreedAt: string | null
  /** The AI's short introduction (context), when it wrote one. */
  intro?: string | null
  /** 1.117.1: the agreed mock screens of the requirement SRS this design is based on (core picks the rounds). */
  pages?: SrsScreenPage[]
}

const D = {
  th: {
    title: 'เอกสารออกแบบระบบ',
    meta: (n: number, at: string | null, req: number | null) =>
      `การออกแบบฉบับ ${n}${at ? ` · ยืนยันเมื่อ ${at.slice(0, 10)}` : ' · ร่าง (ยังไม่ยืนยัน)'}${req ? ` · ออกแบบจากข้อกำหนดฉบับ ${req}` : ''}`,
    context: '1. บริบท',
    components: '2. องค์ประกอบของระบบ',
    sequences: '3. ลำดับการทำงาน',
    data: '4. ข้อมูล',
    api: '5. API',
    screens: '6. หน้าจอ',
    decisions: '7. การตัดสินใจ',
    risks: '8. ความเสี่ยงและผลกระทบ',
    trace: '9. การย้อนรอยถึงข้อกำหนด',
    none: 'ไม่มี',
    existing: 'มีอยู่แล้ว',
    newTable: 'ตารางใหม่',
    cols: ['คอลัมน์', 'ชนิด', 'คีย์', 'ว่างได้', 'สถานะ', 'หมายเหตุ'],
    apiCols: ['API', 'ชนิด', 'ชื่อหรือ Path', 'ทำอะไร', 'เทียบของเดิม', 'Story'],
    fieldCols: ['ชื่อ', 'ชนิด', 'ต้องมี', 'คำอธิบาย'],
    args: 'อาร์กิวเมนต์และพารามิเตอร์',
    members: 'ฟิลด์',
    values: 'ค่า',
    returns: 'คืนค่า',
    statuses: 'รหัสสถานะ',
    extendsLabel: 'ต่อยอดหรือใช้จาก',
    producer: 'ผู้ส่ง',
    consumers: 'ผู้รับ',
    example: 'ตัวอย่าง (สมมุติ)',
  exampleMarks: 'เครื่องหมายคอมเมนต์ HTML ในตัวอย่างนี้มีช่องว่างที่มองไม่เห็นแทรกอยู่ในไฟล์นี้ (กันไม่ให้ถูกอ่านเป็นโน้ต) คัดลอกจากหน้าเว็บหรือดูข้อความจริงใน design-model JSON',
    apiChange: { new: 'ใหม่', changed: 'แก้ของเดิม', reused: 'ใช้ของเดิม' },
    style: { rest: 'REST', graphql: 'GraphQL', grpc: 'gRPC', event: 'Event / Message', websocket: 'WebSocket' },
    request: 'คำขอ',
    response: 'ผลตอบกลับ',
    errors: 'ข้อผิดพลาด',
    context2: 'บริบท',
    notTaken: 'ทางเลือกที่ไม่เลือก',
    consequences: 'ผลที่ตามมา',
    status: { proposed: 'เสนอ', accepted: 'ตกลงแล้ว' },
    level: { high: 'สูง', medium: 'กลาง', low: 'ต่ำ' },
    mitigation: 'ทางลด',
    impact: 'ผลกระทบ',
    impactCols: ['ส่วน', 'ประเภท', 'การเปลี่ยน', 'รายละเอียด'],
    traceCols: ['Story', 'API', 'ตาราง', 'หน้าจอ', 'ลำดับงาน', 'ครบ'],
    mark: { new: 'ใหม่', changed: 'แก้', existing: 'เดิม', removed: 'ลบ' },
    change: { new: 'ใหม่', changed: 'แก้', removed: 'ลบ' },
    yes: 'ได้',
    no: 'ไม่ได้',
    stories: 'Story',
    open: 'คำถามที่ยังเปิดอยู่',
    states: 'สถานะที่แสดง',
    round: (n: number) => `ภาพรอบที่ ${n}`,
  },
  en: {
    title: 'System design document',
    meta: (n: number, at: string | null, req: number | null) =>
      `Design version ${n}${at ? ` · agreed ${at.slice(0, 10)}` : ' · draft (not agreed)'}${req ? ` · based on requirements version ${req}` : ''}`,
    context: '1. Context',
    components: '2. Components',
    sequences: '3. Flows and sequences',
    data: '4. Data',
    api: '5. API',
    screens: '6. Screens',
    decisions: '7. Decisions',
    risks: '8. Risks and impact',
    trace: '9. Traceability to the requirements',
    none: 'None',
    existing: 'existing',
    newTable: 'new table',
    cols: ['Column', 'Type', 'Key', 'Nullable', 'Mark', 'Note'],
    apiCols: ['API', 'Kind', 'Name or path', 'What it does', 'Against the existing', 'Stories'],
    fieldCols: ['Name', 'Type', 'Required', 'Description'],
    args: 'Arguments and parameters',
    members: 'Fields',
    values: 'Values',
    returns: 'Returns',
    statuses: 'Status codes',
    extendsLabel: 'Extends or reuses',
    producer: 'Producer',
    consumers: 'Consumers',
    example: 'Example (made up)',
  exampleMarks: 'The HTML comment marks in this example carry an invisible space in this file (so no reader takes them as a note); copy it from the page, or read the exact text in the design-model JSON.',
    apiChange: { new: 'new', changed: 'changed', reused: 'reused' },
    style: { rest: 'REST', graphql: 'GraphQL', grpc: 'gRPC', event: 'Events and messages', websocket: 'WebSocket' },
    request: 'Request',
    response: 'Response',
    errors: 'Errors',
    context2: 'Context',
    notTaken: 'Options not taken',
    consequences: 'Consequences',
    status: { proposed: 'proposed', accepted: 'accepted' },
    level: { high: 'high', medium: 'medium', low: 'low' },
    mitigation: 'Mitigation',
    impact: 'Impact',
    impactCols: ['Part', 'Area', 'Change', 'Detail'],
    traceCols: ['Story', 'API', 'Table', 'Screen', 'Sequence', 'Carried'],
    mark: { new: 'new', changed: 'changed', existing: 'existing', removed: 'removed' },
    change: { new: 'new', changed: 'changed', removed: 'removed' },
    yes: 'yes',
    no: 'no',
    stories: 'Stories',
    open: 'Open questions',
    states: 'State shown',
    round: (n: number) => `Picture round ${n}`,
  },
}

/** Model text in a Markdown table cell: as `srsInline`, with the cell separator escaped. */
const cell = (s: string) => srsInline(s).replace(/\|/g, '\\|') || ' '
/** A code name (table, column, path) as a code span: nothing inside it is Markdown, and it cannot close early. */
const codeSpan = (s: string) => {
  const one = s.replace(/[`|\r\n]+/g, ' ').trim()
  return one ? `\`${one}\`` : ' '
}

/** A fence that no run of backticks in `code` closes early. */
const fenceFor = (code: string) => '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((x) => x[0].length + 1)))

/** One API element in the document (1.100.0): its fields as tables, what it extends, and its spec as code. */
function apiDetail(a: WsApi, h: (typeof D)['th'] | (typeof D)['en'], m: WorkspaceModel): string[] {
  const out = [`#### ${a.id} ${codeSpan(`${apiBadge(a)} ${apiLabel(a)}`)}`, '']
  const sh = (t: WsText | null | undefined) => (t ? srsInline(shown(t)) : '')
  if (shown(a.title).trim()) out.push(sh(a.title), '')
  if (a.detail && shown(a.detail).trim()) out.push(srsBlock(shown(a.detail)), '')
  const name = (id: string) => {
    const c = m.components.find((x) => x.id === id)
    return c ? `${id} ${srsInline(shown(c.title))}` : id
  }
  const facts = [
    a.extends.trim() && `${h.extendsLabel}: ${codeSpan(a.extends)}`,
    a.returns.trim() && `${h.returns}: ${codeSpan(a.returns)}`,
    a.component && `${a.style === 'event' || a.style === 'websocket' ? h.producer : 'Component'}: ${name(a.component)}`,
    a.consumers.length && `${h.consumers}: ${a.consumers.map(name).join(', ')}`,
    a.request && `${h.request}: ${sh(a.request)}`,
    a.response && `${h.response}: ${sh(a.response)}`,
    a.errors && `${h.errors}: ${sh(a.errors)}`,
  ].filter(Boolean)
  if (facts.length) out.push(...facts.map((x) => `- ${x}`), '')
  const table = (label: string, rows: WsApiField[]) => {
    if (!rows.length) return
    out.push(`**${label}**`, '', `| ${h.fieldCols.join(' | ')} |`, `|${h.fieldCols.map(() => ' --- ').join('|')}|`)
    for (const r of rows) out.push(`| ${codeSpan(r.in ? `${r.name} (${r.in})` : r.name)} | ${codeSpan(r.type)} | ${r.required ? h.yes : h.no} | ${r.description ? cell(shown(r.description)) : ' '}${r.mark !== 'existing' && a.change === 'changed' ? ` (${h.mark[r.mark]})` : ''} |`)
    out.push('')
  }
  table(h.args, a.args)
  table(a.apiKind === 'enum' ? h.values : h.members, a.members)
  if (a.statuses.length) out.push(`**${h.statuses}:** ${a.statuses.map((s) => `${s.code}${s.description ? ` ${srsInline(shown(s.description))}` : ''}`).join(' · ')}`, '')
  const snip = apiSnippet(a)
  const f = fenceFor(snip.text)
  out.push(`${f}${snip.lang}`, snip.text, f, '')
  if (a.example.trim()) {
    // Free text, so an indented code block (1.100.0 review M1): every line starts with four spaces, so none of it can
    // close a fence, open one, or read as a heading to a reader that cuts the document at its headings. Lines are cut
    // where Markdown cuts them, a lone \r too (re-review RM1).
    out.push(`**${h.example}:**`, '', ...a.example.trim().split(/\r\n?|\n/).map((l) => `    ${l.replace(/\t/g, '  ')}`.trimEnd() || '    '), '')
    // The comment marks in it carry a zero-width space in this file (1.100.2, re-review 3 RRRL1): said where it shows.
    if (hasNoteMarks(a.example)) out.push(`*${h.exampleMarks}*`, '')
  }
  return out
}

/** The design document cut at its diagrams (the preview draws only these, made by code from the model). */
export function designParts(m: WorkspaceModel, o: DesignDocOptions): SrsPart[] {
  const h = D[o.lang]
  const sh = (t: WsText | null | undefined, id?: string) => (t ? srsInline(id ? withoutId(id, shown(t)) : shown(t)) : '')
  const out: (string | { mermaid: string } | Extract<SrsPart, { kind: 'screen' }>)[] = [`# ${h.title}: ${srsInline(o.title)}`, '', `_${h.meta(o.versionN, o.agreedAt, m.basedOn?.n || null)}_`, '']
  const list = (ids: string[]) => (ids.length ? ids.join(', ') : '—')

  out.push(`## ${h.context}`, '')
  if (o.intro?.trim()) out.push(srsBlock(o.intro), '')
  for (const g of m.goals) out.push(`- **${g.id}** ${sh(g.title, g.id)}`)
  if (m.goals.length) out.push('')

  out.push(`## ${h.components}`, '')
  if (!m.components.length) out.push(h.none, '')
  else {
    out.push({ mermaid: componentMermaid(m) }, '')
    for (const c of m.components) out.push(`- **${c.id} ${sh(c.title, c.id)}** (${c.type}${c.tech.trim() ? `, ${srsInline(c.tech)}` : ''})${c.detail ? ` — ${sh(c.detail)}` : ''}`)
    out.push('')
  }

  out.push(`## ${h.sequences}`, '')
  if (!m.sequences.length) out.push(h.none, '')
  for (const s of m.sequences) {
    out.push(`### ${s.id} ${sh(s.title, s.id)}`, '')
    if (s.detail) out.push(srsBlock(shown(s.detail)), '')
    const code = sequenceMermaid(m, s.id)
    if (code && s.messages.length) out.push({ mermaid: code }, '')
    if (s.stories.length) out.push(`${h.stories}: ${s.stories.join(', ')}`, '')
  }

  out.push(`## ${h.data}`, '')
  if (!m.tables.length) out.push(h.none, '')
  for (const t of m.tables) {
    out.push(`### ${codeSpan(shown(t.title))} (${t.id}, ${t.existing ? h.existing : h.newTable})`, '')
    if (t.detail) out.push(srsBlock(shown(t.detail)), '')
    if (t.columns.length) {
      out.push(`| ${h.cols.join(' | ')} |`, `|${h.cols.map(() => ' --- ').join('|')}|`)
      for (const c of t.columns) out.push(`| ${codeSpan(c.name)} | ${codeSpan(c.type)} | ${c.key ?? ' '} | ${c.nullable ? h.yes : h.no} | ${h.mark[c.mark]} | ${c.note ? cell(shown(c.note)) : ' '} |`)
      out.push('')
    }
    if (t.stories.length) out.push(`${h.stories}: ${t.stories.join(', ')}`, '')
  }

  out.push(`## ${h.api}`, '')
  if (!m.apis.length) out.push(h.none, '')
  for (const style of [...new Set(m.apis.map((a) => a.style))]) {
    const group = m.apis.filter((a) => a.style === style)
    out.push(`### ${h.style[style]}`, '')
    out.push(`| ${h.apiCols.join(' | ')} |`, `|${h.apiCols.map(() => ' --- ').join('|')}|`)
    for (const a of group) out.push(`| ${a.id} | ${apiBadge(a)} | ${codeSpan(apiLabel(a))} | ${cell(shown(a.title))} | ${h.apiChange[a.change]} | ${list(a.stories)} |`)
    out.push('')
    for (const a of group) out.push(...apiDetail(a, h, m))
  }

  out.push(`## ${h.screens}`, '')
  const screens = screensOf(m)
  const pageOf = new Map((o.pages ?? []).map((p) => [p.key, p]))
  if (!screens.length) out.push(h.none, '')
  for (const s of screens) {
    const p = pageOf.get(s.id)
    const name = `${s.id} ${sh(s.title, s.id)}`.trim()
    if (!p) {
      out.push(`- **${s.id}** ${sh(s.title, s.id)}${s.stories?.length ? ` (${s.stories.join(', ')})` : ''}`)
      continue
    }
    out.push(`### ${name}`, '', { kind: 'screen', key: s.id, roundId: p.roundId, alt: name }, '')
    const detail = s.detail ? shown(s.detail).replace(/\s+/g, ' ').trim() : ''
    const summary = detail ? srsInline(detail.length > 160 ? `${detail.slice(0, 159)}…` : detail) : s.stories?.length ? `${h.stories}: ${s.stories.join(', ')}` : ''
    const states = s.states?.length ? `${h.states}: ${s.states.map((x) => sh(x.label)).join(' · ')}` : ''
    const caption = [summary, states, p.state ? `${h.states}: ${srsInline(p.state)}` : '', h.round(p.round)].filter(Boolean)
    if (caption.length) out.push(caption.join(' · '), '')
  }
  if (screens.length) out.push('')

  out.push(`## ${h.decisions}`, '')
  if (!m.decisions.length) out.push(h.none, '')
  for (const d of m.decisions) {
    out.push(`### ${d.id} ${sh(d.title, d.id)} (${h.status[d.status]})`, '')
    if (d.context) out.push(`**${h.context2}:** ${sh(d.context)}`, '')
    if (d.detail) out.push(srsBlock(shown(d.detail)), '')
    if (d.options.length) {
      out.push(`**${h.notTaken}:**`, '')
      for (const x of d.options) out.push(`- ${sh(x.title)}${x.why ? ` — ${sh(x.why)}` : ''}`)
      out.push('')
    }
    if (d.consequences) out.push(`**${h.consequences}:** ${sh(d.consequences)}`, '')
  }

  out.push(`## ${h.risks}`, '')
  if (!m.risks.length && !m.impacts.length) out.push(h.none, '')
  for (const r of m.risks) out.push(`- **${r.id}** (${h.level[r.level]}) ${sh(r.title, r.id)}${r.mitigation ? ` — ${h.mitigation}: ${sh(r.mitigation)}` : ''}`)
  if (m.risks.length) out.push('')
  if (m.impacts.length) {
    out.push(`### ${h.impact}`, '', `| ${h.impactCols.join(' | ')} |`, `|${h.impactCols.map(() => ' --- ').join('|')}|`)
    for (const x of m.impacts) out.push(`| ${codeSpan(shown(x.title))} | ${x.area} | ${h.change[x.change]} | ${x.detail ? cell(shown(x.detail)) : ' '} |`)
    out.push('')
  }
  const open = openQuestions(m)
  if (open.length) {
    out.push(`### ${h.open}`, '')
    for (const q of open) out.push(`- **${q.id}** ${sh(q.title, q.id)}`)
    out.push('')
  }

  out.push(`## ${h.trace}`, '')
  const tr = traceability(m)
  if (!tr.length) out.push(h.none, '')
  else {
    out.push(`| ${h.traceCols.join(' | ')} |`, `|${h.traceCols.map(() => ' --- ').join('|')}|`)
    for (const r of tr) out.push(`| ${r.story} ${cell(r.title)} | ${list(r.apis)} | ${list(r.tables)} | ${list(r.screens)} | ${list(r.sequences)} | ${r.carried ? '✓' : '✗'} |`)
    out.push('')
  }

  const parts: SrsPart[] = []
  let md: string[] = []
  const flush = () => {
    if (md.length) parts.push({ kind: 'md', text: noNoteMarks(md.join('\n')) })
    md = []
  }
  for (const x of out) {
    if (typeof x === 'string') md.push(x)
    else {
      flush()
      parts.push('mermaid' in x ? { kind: 'mermaid', code: noNoteMarks(x.mermaid, 'mermaid') } : { ...x, alt: noNoteMarks(x.alt) })
    }
  }
  flush()
  return parts
}

/** The design document as Markdown, in the team language, with Mermaid diagrams. */
export function designMarkdown(m: WorkspaceModel, o: DesignDocOptions): string {
  return (
    designParts(m, o)
      .map(partMarkdown)
      .join('\n')
      .trimEnd() + '\n'
  )
}

export type DesignCheck = { key: 'agreed' | 'traced' | 'apis' | 'pins' | 'questions'; ok: boolean; count: number; total: number }

/** The checks before handing the design in (§4.5): agreed, every story carried, every API serves a story, no open pin or question. */
export function designChecks(m: WorkspaceModel, agreed: boolean, openPins: number): DesignCheck[] {
  const c = designCompleteness(m)
  const get = (k: (typeof c)[number]['key']) => c.find((x) => x.key === k)!
  const open = openQuestions(m).length
  return [
    { key: 'agreed', ok: agreed, count: agreed ? 1 : 0, total: 1 },
    { key: 'traced', ok: get('traced').done === get('traced').total, count: get('traced').done, total: get('traced').total },
    { key: 'apis', ok: get('apis').done === get('apis').total, count: get('apis').done, total: get('apis').total },
    { key: 'pins', ok: openPins === 0, count: openPins, total: openPins },
    { key: 'questions', ok: open === 0, count: open, total: m.questions.length },
  ]
}

// ---------------------------------------------------------------------------------------------------------------
// The hand-off: today's design form (`DesignData`), from the model (§9.2)

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** The design view's sections (overview, screens, data, API, risks) summed up from the model, and the components as its sketch. */
export function toDesignData(m: WorkspaceModel): DesignData {
  const line = (id: string, t: WsText) => `${id} ${shown(t)}`
  const section = (key: DesignSectionKey, rows: string[]) => ({ key, verdict: null, comment: clip(rows.join('\n'), 2000) })
  const nodes = m.components.slice(0, 10).map((c) => ({ id: c.id, label: clip(shown(c.title), 60) }))
  const known = new Set(nodes.map((n) => n.id))
  const edges = m.components
    .flatMap((c) => c.uses.map((u) => ({ from: c.id, to: u.to, label: u.label ? clip(shown(u.label), 40) : null })))
    .filter((e) => known.has(e.from) && known.has(e.to))
    .slice(0, 12)
  return {
    view: 'design',
    version: 1,
    sections: [
      section('overview', [...m.components.map((c) => line(c.id, c.title)), ...m.sequences.map((s) => line(s.id, s.title))]),
      section('screens', screensOf(m).map((s) => line(s.id, s.title))),
      section('data', m.tables.map((t) => `${t.id} ${shown(t.title)}${t.columns.length ? ` (${t.columns.map((c) => c.name).join(', ')})` : ''}`)),
      section(
        'api',
        m.apis.map((a) => `${a.id} ${apiBadge(a)} ${apiLabel(a)}${a.returns.trim() ? `: ${a.returns.trim()}` : ''} (${a.change}) — ${shown(a.title)}`),
      ),
      section('risks', [...m.risks.map((r) => line(r.id, r.title)), ...m.decisions.map((d) => line(d.id, d.title))]),
    ],
    diagram: nodes.length ? ({ nodes, edges } satisfies ViewDiagram) : null,
  }
}

/** Every element id of the design part (the design workspace's own elements). */
export function designIds(m: WorkspaceModel): string[] {
  return allElements(m)
    .filter((x) => (DESIGN_KINDS as readonly string[]).includes(x.kind))
    .map((x) => x.el.id)
}
