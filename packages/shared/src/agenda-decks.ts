import { z } from 'zod'
import { BriefingDiagram } from './task-briefing.js'

/**
 * Topic → meeting agenda item → presentation (1.58). A discussion topic (ประเด็นหารือ) can be on several meetings
 * (it is continued, or deferred); each time it is an agenda item that carries its own summary, options and positions,
 * the decision asked of the meeting, the time to allow, and afterwards the minutes and the outcome. Each agenda item
 * can have a short deck: structured slide data our components draw (title, bullets, a table, a small diagram, an
 * image from the topic's files). The AI never writes HTML: it returns data in `DeckModelOutput`, and `cleanDeck`
 * trims it to `Deck`. A topic that may not go to the AI (a `noAi` project, a sensitive or restricted work item) gets
 * the plain deck built from its text by `plainDeck`, with no AI call.
 */

const uuid = z.string().uuid()

/** Agenda item minutes allowed: from 5 minutes to 3 hours. */
export const AGENDA_MINUTES_MIN = 5
export const AGENDA_MINUTES_MAX = 180
export const AGENDA_MINUTES_DEFAULT = 15
/** Whole-deck and one-slide AI runs per agenda item per Bangkok day. */
export const DECK_DAILY_RUNS = 10
/** Slides in a deck: the AI is asked for 5 to 10; people may add up to this many. */
export const DECK_MAX_SLIDES = 14

export const AgendaItemOutcome = z.enum(['decided', 'continued', 'deferred', 'dropped'])
export type AgendaItemOutcome = z.infer<typeof AgendaItemOutcome>

/** An option as the meeting sees it: the topic's option at the time, with its votes, cost and risk. */
export const AgendaItemOption = z.object({
  key: z.string().max(40),
  title: z.string().max(200),
  pros: z.string().max(4000).default(''),
  cons: z.string().max(4000).default(''),
  cost: z.string().max(1000).default(''),
  risk: z.string().max(1000).default(''),
  votes: z.number().int().min(0).default(0),
})
export type AgendaItemOption = z.infer<typeof AgendaItemOption>

export const DeckState = z.enum(['none', 'pending', 'ready', 'failed'])
export type DeckState = z.infer<typeof DeckState>

/** Why a deck is the plain one (no AI): the topic may not go to the AI, or the AI could not be used now. */
/** `stopped` (1.64.0): a person stopped the AI while it prepared the deck step by step. */
export const DECK_PLAIN_REASONS = ['no_ai', 'sensitive', 'restricted', 'budget', 'unavailable', 'limit', 'failed', 'person', 'stopped'] as const
export const DeckPlainReason = z.enum(DECK_PLAIN_REASONS)
export type DeckPlainReason = z.infer<typeof DeckPlainReason>
/** Reasons that mean the topic never reaches the AI (no regenerate button, a grey "ไม่ใช้ AI" tag). */
export const deckWithheld = (r: DeckPlainReason | null | undefined) => r === 'no_ai' || r === 'sensitive' || r === 'restricted'

export const AgendaItem = z.object({
  id: uuid,
  agendaId: uuid,
  agendaTitle: z.string(),
  meetingAt: z.string(),
  discussionId: uuid,
  question: z.string(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  position: z.number().int(),
  summary: z.string(),
  options: z.array(AgendaItemOption),
  positions: z.string(),
  decisionNeeded: z.string(),
  minutesAllowed: z.number().int(),
  notes: z.string(),
  outcome: AgendaItemOutcome.nullable(),
  deckState: DeckState,
  deckVersion: z.number().int().nullable(),
  /** The item may not go to the AI: its deck is always the plain one. */
  deckWithheld: DeckPlainReason.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type AgendaItem = z.infer<typeof AgendaItem>

export const AgendaNew = z.object({
  title: z.string().trim().min(1).max(200),
  meetingAt: z.string().datetime({ offset: true }),
  attendeeIds: z.array(uuid).max(100).default([]),
  /** The chair (1.58); the creator when left out. */
  chairId: uuid.optional(),
})
export type AgendaNew = z.infer<typeof AgendaNew>

/** `POST /discussions/:id/agenda-items`: onto an existing meeting (`agendaId`) or a new one (`newAgenda`). */
export const AgendaItemCreate = z
  .object({
    agendaId: uuid.optional(),
    newAgenda: AgendaNew.optional(),
    summary: z.string().max(4000).optional(),
    positions: z.string().max(4000).optional(),
    decisionNeeded: z.string().max(1000).optional(),
    minutesAllowed: z.number().int().min(AGENDA_MINUTES_MIN).max(AGENDA_MINUTES_MAX).default(AGENDA_MINUTES_DEFAULT),
    /** Prepare the deck at once (the AI one when the topic may use it, else the plain one). */
    makeDeck: z.boolean().default(true),
  })
  .refine((v) => !!v.agendaId !== !!v.newAgenda, { message: 'give agendaId or newAgenda', path: ['agendaId'] })
export type AgendaItemCreate = z.infer<typeof AgendaItemCreate>

export const AgendaItemPatch = z
  .object({
    summary: z.string().max(4000),
    options: z.array(AgendaItemOption).max(8),
    positions: z.string().max(4000),
    decisionNeeded: z.string().max(1000),
    minutesAllowed: z.number().int().min(AGENDA_MINUTES_MIN).max(AGENDA_MINUTES_MAX),
    /** The minutes of this item (what the meeting said), written during or after the meeting. */
    notes: z.string().max(20000),
    outcome: AgendaItemOutcome.nullable(),
  })
  .partial()
export type AgendaItemPatch = z.infer<typeof AgendaItemPatch>

// ── Slides ────────────────────────────────────────────────────────────────────────────────────────────────────────

export const SLIDE_LAYOUTS = ['title', 'bullets', 'options', 'table', 'diagram', 'image', 'recommendation', 'decision'] as const
export const SlideLayout = z.enum(SLIDE_LAYOUTS)
export type SlideLayout = z.infer<typeof SlideLayout>

export const DECK_SOURCE_KINDS = ['topic', 'brief', 'comment', 'knowledge', 'project', 'attachment', 'meeting'] as const
export const DeckSourceKind = z.enum(DECK_SOURCE_KINDS)
export type DeckSourceKind = z.infer<typeof DeckSourceKind>

/** Something Yoda holds that a deck was made from, by the id slides cite (`S1`…). */
export const DeckSource = z.object({
  id: z.string().max(8),
  kind: DeckSourceKind,
  title: z.string().max(200),
  attachmentId: uuid.nullable().default(null),
  entryId: uuid.nullable().default(null),
  /** A department knowledge entry (opens in the shared space). */
  department: z.boolean().default(false),
  /** An attachment that is an image (png, jpeg, gif, webp): a slide may show it. */
  image: z.boolean().default(false),
})
export type DeckSource = z.infer<typeof DeckSource>

export const SlideBullet = z.object({ text: z.string().max(300), source: z.string().max(8).nullable().default(null) })
export type SlideBullet = z.infer<typeof SlideBullet>

export const SlideOption = z.object({
  title: z.string().max(120),
  pros: z.string().max(400).default(''),
  cons: z.string().max(400).default(''),
  cost: z.string().max(200).default(''),
  risk: z.string().max(200).default(''),
})
export type SlideOption = z.infer<typeof SlideOption>

export const SlideTable = z.object({
  columns: z.array(z.string().max(60)).min(1).max(6),
  rows: z.array(z.array(z.string().max(160)).max(6)).max(8),
})
export type SlideTable = z.infer<typeof SlideTable>

export const Slide = z.object({
  key: z.string().regex(/^[a-z0-9-]{1,24}$/),
  layout: SlideLayout,
  title: z.string().max(120),
  subtitle: z.string().max(200).default(''),
  bullets: z.array(SlideBullet).max(8).default([]),
  options: z.array(SlideOption).max(5).default([]),
  table: SlideTable.nullable().default(null),
  diagram: BriefingDiagram.nullable().default(null),
  image: z.object({ attachmentId: uuid, caption: z.string().max(200).default('') }).nullable().default(null),
  /** Speaker notes: shown to the presenter, never on the slide. */
  notes: z.string().max(2000).default(''),
  /** The AI suggests this (a recommendation): drawn with the "ข้อเสนอจาก AI" tag. */
  aiSuggested: z.boolean().default(false),
})
export type Slide = z.infer<typeof Slide>

export const Deck = z.object({
  title: z.string().max(200),
  subtitle: z.string().max(300).default(''),
  slides: z.array(Slide).min(1).max(DECK_MAX_SLIDES),
  sources: z.array(DeckSource).max(200).default([]),
})
export type Deck = z.infer<typeof Deck>

/** What the model is asked for: lenient on purpose; `cleanDeck` trims it to `Deck`. */
export const SlideModelOutput = z.object({
  layout: z.string(),
  title: z.string(),
  subtitle: z.string().nullable().optional(),
  bullets: z.array(z.object({ text: z.string(), source: z.string().nullable().optional() })).nullable().optional(),
  options: z
    .array(z.object({ title: z.string(), pros: z.string().nullable().optional(), cons: z.string().nullable().optional(), cost: z.string().nullable().optional(), risk: z.string().nullable().optional() }))
    .nullable()
    .optional(),
  table: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.string())) }).nullable().optional(),
  diagram: z
    .object({
      nodes: z.array(z.object({ id: z.string(), label: z.string() })),
      edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().nullable().optional() })),
    })
    .nullable()
    .optional(),
  /** The source id (S3) of an image attachment to show. */
  image: z.string().nullable().optional(),
  caption: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  aiSuggested: z.boolean().nullable().optional(),
})
export type SlideModelOutput = z.infer<typeof SlideModelOutput>

export const DeckModelOutput = z.object({
  title: z.string(),
  subtitle: z.string().nullable().optional(),
  slides: z.array(SlideModelOutput),
})
export type DeckModelOutput = z.infer<typeof DeckModelOutput>

const clip = (s: string | null | undefined, max: number): string => {
  const t = (s ?? '').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
const line = (s: string | null | undefined, max: number) => clip((s ?? '').replace(/\s+/g, ' '), max)

const LAYOUT_ALIASES: Record<string, SlideLayout> = {
  cover: 'title',
  intro: 'title',
  list: 'bullets',
  text: 'bullets',
  background: 'bullets',
  comparison: 'table',
  compare: 'table',
  flow: 'diagram',
  picture: 'image',
  photo: 'image',
  recommend: 'recommendation',
  ask: 'decision',
  decide: 'decision',
}
const toLayout = (s: string): SlideLayout => {
  const k = s.trim().toLowerCase()
  return (SLIDE_LAYOUTS as readonly string[]).includes(k) ? (k as SlideLayout) : (LAYOUT_ALIASES[k] ?? 'bullets')
}

function cleanDiagram(d: SlideModelOutput['diagram']): BriefingDiagram | null {
  if (!d) return null
  const seen = new Set<string>()
  const nodes = d.nodes
    .map((n) => ({ id: line(n.id, 24), label: line(n.label, 60) }))
    .filter((n) => n.id && n.label && !seen.has(n.id) && seen.add(n.id))
    .slice(0, 8)
  if (nodes.length < 2) return null
  const ids = new Set(nodes.map((n) => n.id))
  const edges = d.edges
    .filter((e) => ids.has(e.from.trim()) && ids.has(e.to.trim()) && e.from.trim() !== e.to.trim())
    .map((e) => ({ from: e.from.trim(), to: e.to.trim(), label: line(e.label, 40) || null }))
    .slice(0, 10)
  return { nodes, edges }
}

/**
 * One slide from the model, trimmed: texts shortened, a bullet's source kept only when it is one of the deck's
 * sources (else the bullet stays, uncited), an image only when its source is an image attachment of the topic, a
 * table cut to 6 columns and 8 rows, a diagram only when small and well formed. `ai` marks a recommendation slide
 * as AI-suggested whatever the model said. Null when nothing usable is left (no title).
 */
export function cleanSlide(raw: SlideModelOutput, key: string, sources: readonly DeckSource[], opts: { ai: boolean }): Slide | null {
  const title = line(raw.title, 120)
  if (!title) return null
  const byId = new Map(sources.map((s) => [s.id.toUpperCase(), s]))
  const layout = toLayout(raw.layout)
  const bullets = (raw.bullets ?? [])
    .map((b) => {
      const src = byId.get((b.source ?? '').trim().toUpperCase())
      return { text: clip(b.text, 300), source: src ? src.id : null }
    })
    .filter((b) => b.text)
    .slice(0, 8)
  const options = (raw.options ?? [])
    .map((o) => ({ title: line(o.title, 120), pros: clip(o.pros, 400), cons: clip(o.cons, 400), cost: clip(o.cost, 200), risk: clip(o.risk, 200) }))
    .filter((o) => o.title)
    .slice(0, 5)
  let table: Slide['table'] = null
  if (raw.table && raw.table.columns.length) {
    const columns = raw.table.columns.slice(0, 6).map((c) => line(c, 60))
    const rows = raw.table.rows.slice(0, 8).map((r) => columns.map((_, i) => clip(r[i], 160)))
    table = { columns, rows }
  }
  const imgSrc = raw.image ? byId.get(raw.image.trim().toUpperCase()) : undefined
  const image = imgSrc?.image && imgSrc.attachmentId ? { attachmentId: imgSrc.attachmentId, caption: line(raw.caption, 200) } : null
  const aiSuggested = opts.ai && (layout === 'recommendation' || !!raw.aiSuggested)
  return Slide.parse({
    key,
    layout: layout === 'image' && !image ? 'bullets' : layout,
    title,
    subtitle: line(raw.subtitle, 200),
    bullets,
    options,
    table,
    diagram: cleanDiagram(raw.diagram),
    image,
    notes: clip(raw.notes, 2000),
    aiSuggested,
  })
}

/**
 * The model's deck trimmed to `Deck`: slides cleaned (`cleanSlide`), keyed s1, s2, … in order, at most
 * DECK_MAX_SLIDES. Null when fewer than 3 usable slides are left. `sources` are kept as given.
 */
export function cleanDeck(raw: DeckModelOutput, sources: readonly DeckSource[], opts: { ai: boolean } = { ai: true }): Deck | null {
  const slides = raw.slides
    .slice(0, DECK_MAX_SLIDES)
    .map((s, i) => cleanSlide(s, `s${i + 1}`, sources, opts))
    .filter((s): s is Slide => !!s)
  if (slides.length < 3) return null
  return Deck.parse({ title: line(raw.title, 200) || slides[0]!.title, subtitle: line(raw.subtitle, 300), slides: slides.map((s, i) => ({ ...s, key: `s${i + 1}` })), sources })
}

/** A key not yet used in `slides` (for a slide people add). */
export function nextSlideKey(slides: readonly Pick<Slide, 'key'>[]): string {
  const used = new Set(slides.map((s) => s.key))
  for (let n = slides.length + 1; ; n++) if (!used.has(`s${n}`)) return `s${n}`
}

// ── The plain deck ─────────────────────────────────────────────────────────────────────────────────────────────────

export type PlainDeckInput = {
  question: string
  details: string
  summary: string
  options: readonly AgendaItemOption[]
  positions: string
  decisionNeeded: string
  minutesAllowed: number
  /** The topic's recommendation and whether the AI wrote it (then it is marked AI-suggested). */
  recommendation: { text: string; optionTitle: string | null; byAi: boolean } | null
  projectName: string | null
  meetingTitle: string
  meetingAt: string
  /** Image files of the topic a slide may show (not "do not send to AI" ones only matter for the AI; people see all). */
  images: readonly { attachmentId: string; fileName: string }[]
  lang: 'th' | 'en'
  /** Past decisions on the same question (1.58): a "ข้อตัดสินใจที่เกี่ยวข้อง" slide before the decision. */
  related?: readonly RelatedDecisionRef[]
}

const PLAIN_TEXT = {
  th: {
    background: 'ที่มาและปัญหา',
    current: 'สถานะปัจจุบัน',
    options: 'ทางเลือก',
    compare: 'เปรียบเทียบทางเลือก',
    rec: 'ข้อเสนอแนะ',
    recAi: 'ข้อเสนอแนะ (ข้อเสนอจาก AI)',
    decision: 'สิ่งที่ขอให้ที่ประชุมตัดสินใจ',
    next: 'ขั้นตอนถัดไป',
    image: 'ภาพประกอบ',
    cols: ['ทางเลือก', 'ข้อดี', 'ข้อเสีย', 'ค่าใช้จ่าย', 'ความเสี่ยง', 'เสียง'],
    minutes: (n: number) => `เวลาที่ใช้ประมาณ ${n} นาที`,
    noOptions: 'ยังไม่มีทางเลือกที่เสนอ: ที่ประชุมช่วยกันเสนอทางเลือก',
    votes: (n: number) => `${n} เสียง`,
    steps: ['บันทึกมติของที่ประชุมในประเด็นหารือ', 'มอบหมายผู้รับผิดชอบและกำหนดเวลา', 'แจ้งผลแก่ผู้เกี่ยวข้อง'],
    decide: (q: string) => `ขอให้ที่ประชุมพิจารณาและเลือกแนวทางสำหรับ: ${q}`,
    noDetails: 'ยังไม่มีรายละเอียดเพิ่มเติม',
  },
  en: {
    background: 'Background and problem',
    current: 'Where we are',
    options: 'Options',
    compare: 'Comparing the options',
    rec: 'Recommendation',
    recAi: 'Recommendation (AI-suggested)',
    decision: 'What we ask the meeting to decide',
    next: 'Next steps',
    image: 'Illustration',
    cols: ['Option', 'Pros', 'Cons', 'Cost', 'Risk', 'Votes'],
    minutes: (n: number) => `About ${n} minutes`,
    noOptions: 'No option proposed yet: the meeting proposes them',
    votes: (n: number) => `${n} vote${n === 1 ? '' : 's'}`,
    steps: ['Record the meeting\'s decision on the topic', 'Name an owner and a date', 'Tell the people concerned'],
    decide: (q: string) => `Please choose the way forward for: ${q}`,
    noDetails: 'No further details yet',
  },
}

/** Splits text into short bullets: by line, then by sentence when a line is long. */
export function textBullets(text: string, max = 6): SlideBullet[] {
  const out: string[] = []
  for (const raw of text.split(/\n+/)) {
    const l = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()
    if (!l) continue
    if (l.length <= 300) out.push(l)
    else for (const s of l.split(/(?<=[.!?。])\s+|\s{2,}/)) if (s.trim()) out.push(s.trim())
  }
  return out.slice(0, max).map((t) => ({ text: clip(t, 300), source: null }))
}

/**
 * The deck built from the topic's own text, with no AI: what a `noAi` project or a sensitive item gets, and the
 * fallback when the AI cannot be used. Same structure as the AI deck: title, background, current state, options,
 * comparison table, recommendation (only when the topic has one; marked AI-suggested when the AI wrote it), the
 * decision asked, next steps.
 */
export function plainDeck(input: PlainDeckInput): Deck {
  const T = PLAIN_TEXT[input.lang]
  const slides: Slide[] = []
  const add = (s: Omit<Partial<Slide>, 'key'> & Pick<Slide, 'layout' | 'title'>) =>
    slides.push(Slide.parse({ ...s, key: `s${slides.length + 1}`, title: line(s.title, 120), subtitle: line(s.subtitle, 200) }))
  const when = input.meetingAt
  add({ layout: 'title', title: input.question, subtitle: [input.projectName, input.meetingTitle].filter(Boolean).join(' · '), notes: `${T.minutes(input.minutesAllowed)} · ${when}` })
  const background = textBullets(input.details || input.summary)
  add({ layout: 'bullets', title: T.background, bullets: background.length ? background : [{ text: T.noDetails, source: null }] })
  const current = textBullets(input.positions || (input.details ? input.summary : ''))
  if (current.length) add({ layout: 'bullets', title: T.current, bullets: current })
  const opts = input.options.slice(0, 5)
  if (opts.length) {
    add({
      layout: 'options',
      title: T.options,
      options: opts.map((o) => ({ title: line(o.title, 120), pros: clip(o.pros, 400), cons: clip(o.cons, 400), cost: clip(o.cost, 200), risk: clip(o.risk, 200) })),
    })
    const cols = T.cols
    add({
      layout: 'table',
      title: T.compare,
      table: {
        columns: cols,
        rows: opts.map((o) => [line(o.title, 160), clip(o.pros, 160), clip(o.cons, 160), clip(o.cost, 160) || '-', clip(o.risk, 160) || '-', T.votes(o.votes)]),
      },
    })
  } else {
    add({ layout: 'bullets', title: T.options, bullets: [{ text: T.noOptions, source: null }] })
  }
  const img = input.images[0]
  if (img) add({ layout: 'image', title: T.image, image: { attachmentId: img.attachmentId, caption: line(img.fileName, 200) } })
  if (input.recommendation?.text.trim()) {
    const rec = input.recommendation
    add({
      layout: 'recommendation',
      title: rec.byAi ? T.recAi : T.rec,
      subtitle: rec.optionTitle ?? '',
      bullets: textBullets(rec.text, 5),
      aiSuggested: rec.byAi,
    })
  }
  add({ layout: 'decision', title: T.decision, bullets: textBullets(input.decisionNeeded || T.decide(input.question), 4), subtitle: T.minutes(input.minutesAllowed) })
  add({ layout: 'bullets', title: T.next, bullets: T.steps.map((text) => ({ text, source: null })) })
  const deck = Deck.parse({ title: line(input.question, 200), subtitle: line(input.meetingTitle, 300), slides, sources: [] })
  return input.related?.length ? withRelatedDecisions(deck, input.related) : deck
}

/** The deck of a whole meeting: a cover slide, then each item's deck behind a divider slide. */
export function stitchMeetingDeck(
  meeting: { title: string; when: string; lang: 'th' | 'en' },
  items: readonly { question: string; minutesAllowed: number; deck: Deck }[],
): Deck {
  const th = meeting.lang === 'th'
  const slides: Slide[] = []
  const sources: DeckSource[] = []
  slides.push(
    Slide.parse({
      key: 'm0',
      layout: 'title',
      title: line(meeting.title, 120),
      subtitle: line(meeting.when, 200),
      bullets: items.slice(0, 8).map((it, i) => ({ text: clip(`${i + 1}. ${it.question} (${it.minutesAllowed} ${th ? 'นาที' : 'min'})`, 300), source: null })),
    }),
  )
  items.forEach((it, i) => {
    slides.push(Slide.parse({ key: `m${i + 1}`, layout: 'title', title: line(it.question, 120), subtitle: th ? `วาระที่ ${i + 1}` : `Item ${i + 1}` }))
    // Sources are renumbered per item (I1S1…) so citations stay unique across the stitched deck.
    const prefix = `${i + 1}`
    const remap = new Map(it.deck.sources.map((s) => [s.id, `${prefix}${s.id}`.slice(0, 8)]))
    for (const s of it.deck.sources) sources.push({ ...s, id: remap.get(s.id)! })
    for (const s of it.deck.slides) {
      // The item's own title slide is replaced by the divider above.
      if (s.layout === 'title' && s.key === it.deck.slides[0]?.key) continue
      slides.push({ ...s, key: `m${i + 1}-${s.key}`.slice(0, 24), bullets: s.bullets.map((b) => ({ ...b, source: b.source ? (remap.get(b.source) ?? null) : null })) })
    }
  })
  return { title: line(meeting.title, 200), subtitle: line(meeting.when, 300), slides, sources: sources.slice(0, 200) }
}

// ── API ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export const DeckOrigin = z.enum(['ai', 'plain', 'person', 'restore'])
export type DeckOrigin = z.infer<typeof DeckOrigin>

export const DeckResponse = z.object({
  state: DeckState,
  /** Why the deck shown is the plain one, or why the last AI run did not happen. */
  reason: DeckPlainReason.nullable(),
  /** A failed run's class from the AI error log (admins see it). */
  failClass: z.string().nullable(),
  failureId: uuid.nullable(),
  /** The AI is working on one slide (its key), or on the whole deck (null). */
  pendingSlide: z.string().nullable(),
  version: z.number().int().nullable(),
  origin: DeckOrigin.nullable(),
  deck: Deck.nullable(),
  updatedAt: z.string().nullable(),
  updatedByName: z.string().nullable(),
  canEdit: z.boolean(),
  /** An AI run may be asked for now (the topic may use AI, AI is set up, runs are left today). */
  canGenerate: z.boolean(),
  runsLeft: z.number().int(),
})
export type DeckResponse = z.infer<typeof DeckResponse>

export const DeckVersionSummary = z.object({
  version: z.number().int(),
  origin: DeckOrigin,
  reason: DeckPlainReason.nullable(),
  slides: z.number().int(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
})
export type DeckVersionSummary = z.infer<typeof DeckVersionSummary>

export const DeckGenerate = z.object({ instruction: z.string().trim().max(500).default('') })
export type DeckGenerate = z.infer<typeof DeckGenerate>

/** `PUT /agenda-items/:id/deck`: a person's edit, on top of `baseVersion` (409 `version_conflict` when stale). */
export const DeckSave = z.object({
  baseVersion: z.number().int().nullable(),
  deck: Deck.omit({ sources: true }),
})
export type DeckSave = z.infer<typeof DeckSave>

export const MeetingDeckResponse = z.object({
  agendaId: uuid,
  deck: Deck,
  /** Items shown with the plain deck because they have none yet. */
  plainItems: z.array(uuid),
})
export type MeetingDeckResponse = z.infer<typeof MeetingDeckResponse>

/**
 * Grid places of a slide diagram's nodes, left to right by the longest path from a start node (the same layout the
 * portal's diagram uses), for drawers that are not the portal (the PPTX export).
 */
export function diagramGrid(d: BriefingDiagram): { nodes: (BriefingDiagram['nodes'][number] & { col: number; row: number })[]; cols: number; rows: number } {
  const level = new Map(d.nodes.map((n) => [n.id, 0]))
  for (let pass = 0; pass < d.nodes.length; pass++) {
    let moved = false
    for (const e of d.edges) {
      const want = (level.get(e.from) ?? 0) + 1
      if (want < d.nodes.length && want > (level.get(e.to) ?? 0)) {
        level.set(e.to, want)
        moved = true
      }
    }
    if (!moved) break
  }
  const rowsUsed = new Map<number, number>()
  const nodes = d.nodes.map((n) => {
    const col = level.get(n.id) ?? 0
    const row = rowsUsed.get(col) ?? 0
    rowsUsed.set(col, row + 1)
    return { ...n, col, row }
  })
  return { nodes, cols: Math.max(...nodes.map((n) => n.col)) + 1, rows: Math.max(...rowsUsed.values()) }
}

/** Labels slides draw, Thai first. */
export const DECK_LABELS = {
  th: { aiSuggested: 'ข้อเสนอจาก AI', pros: 'ข้อดี', cons: 'ข้อเสีย', cost: 'ค่าใช้จ่าย', risk: 'ความเสี่ยง', sources: 'แหล่งข้อมูล', notes: 'บันทึกผู้นำเสนอ', decision: 'ขอมติที่ประชุม' },
  en: { aiSuggested: 'AI-suggested', pros: 'Pros', cons: 'Cons', cost: 'Cost', risk: 'Risk', sources: 'Sources', notes: 'Speaker notes', decision: 'Decision asked' },
} as const
export const deckLang = (deck: Pick<Deck, 'title' | 'slides'>): 'th' | 'en' => (/[฀-๿]/.test(deck.title + deck.slides.map((s) => s.title).join(' ')) ? 'th' : 'en')

// ── Related past decisions (1.58) ─────────────────────────────────────────────────────────────────────────────────

/** A past decision record on the same question, as a deck or a topic page shows it. */
export type RelatedDecisionRef = { entryId: string; title: string; decision: string; state: 'active' | 'superseded'; department: boolean }

export const RELATED_SLIDE_KEY = 'related'
const RELATED_TITLE = { th: 'ข้อตัดสินใจที่เกี่ยวข้อง', en: 'Related decisions' }
const RELATED_SUPERSEDED = { th: 'ถูกแทนที่แล้ว', en: 'superseded' }

/**
 * The deck with a "ข้อตัดสินใจที่เกี่ยวข้อง" slide (key `related`) before the decision slide, each past decision citing
 * its knowledge entry; without one when there is none. Idempotent: an earlier `related` slide is replaced.
 */
export function withRelatedDecisions(deck: Deck, related: readonly RelatedDecisionRef[]): Deck {
  const lang = deckLang(deck)
  const slides = deck.slides.filter((s) => s.key !== RELATED_SLIDE_KEY)
  if (!related.length) return { ...deck, slides }
  const sources = [...deck.sources]
  const bullets = related.slice(0, 5).map((r) => {
    let src = sources.find((s) => s.kind === 'knowledge' && s.entryId === r.entryId)
    if (!src) {
      let n = sources.length + 1
      while (sources.some((s) => s.id === `S${n}`)) n++
      src = DeckSource.parse({ id: `S${n}`, kind: 'knowledge', title: r.title.slice(0, 200), entryId: r.entryId, department: r.department })
      sources.push(src)
    }
    const tag = r.state === 'superseded' ? ` (${RELATED_SUPERSEDED[lang]})` : ''
    const text = `${r.title.replace(/^ข้อตัดสินใจ:\s*/, '')}${tag}${r.decision ? ` — ${r.decision}` : ''}`
    return { text: text.length > 300 ? `${text.slice(0, 299)}…` : text, source: src.id }
  })
  const slide = Slide.parse({ key: RELATED_SLIDE_KEY, layout: 'bullets', title: RELATED_TITLE[lang], bullets })
  const at = slides.findIndex((s) => s.layout === 'decision' || s.layout === 'recommendation')
  slides.splice(at < 0 ? slides.length : at, 0, slide)
  return { ...deck, slides: slides.slice(0, DECK_MAX_SLIDES), sources: sources.slice(0, 200) }
}
