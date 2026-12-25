import { z } from 'zod'
import { WorkspaceAskSummary } from './workspace-asks.js'
import { redactSecretsInProse } from './run-session.js'
import type { QuestionsData, RequirementsData } from './task-views.js'
import { buildDesignElement, DESIGN_FIELD_INPUT, DESIGN_KIND_INFO, DESIGN_KINDS, DESIGN_LIMITS, DESIGN_LISTS, DesignBasedOn, DesignInfo, dropDesignRefs, WorkspacePin, type DesignKind, type DesignListKey } from './design-model.js'

/**
 * The requirements workspace (1.89.0, docs/design/requirements-workspace.md, phase 1): a structured requirement model
 * that the BA and the AI change through operations, kept as versions. Every picture (story map, tree, flows, use cases)
 * and the SRS are drawn from the model by code; the AI never writes the markup.
 */

// ---------------------------------------------------------------------------------------------------------------
// Text: the AI writes English (`en`), people read the team language (`team`, D11)

/**
 * A text of the model. `team` is what people read; `en` is the AI's English original (null: a person wrote it in the
 * team language, and the AI reads it as written).
 */
export const WsText = z.object({ team: z.string().max(2000), en: z.string().max(2000).nullable() })
export type WsText = z.infer<typeof WsText>

/** What people read of a text (its English when no translation came back). */
export const shown = (t: WsText | null | undefined): string => (t ? t.team || t.en || '' : '')
/** What the AI reads of a text. */
export const forAi = (t: WsText | null | undefined): string => (t ? t.en ?? t.team : '')

// ---------------------------------------------------------------------------------------------------------------
// Elements

/** Limits per version (§5.1). Stories stop at 50 so the hand-off fits `RequirementsData` (50 stories). */
export const WS_LIMITS = {
  goals: 20,
  actors: 30,
  features: 30,
  stories: 50,
  criteria: 20,
  rules: 60,
  useCases: 40,
  flows: 30,
  flowNodes: 40,
  flowEdges: 60,
  nfrs: 40,
  questions: 50,
  outOfScope: 50,
  terms: 80,
  activities: 12,
  steps: 12,
  slices: 6,
  // 1.93.0 (phase 2): the data, the lifecycles and the screens.
  entities: 40,
  attributes: 30,
  relations: 20,
  stateMachines: 20,
  states: 20,
  transitions: 40,
  screens: 30,
  screenStates: 6,
  // The design workspace (1.92.0, phase 3).
  ...DESIGN_LIMITS,
} as const

export const WS_KINDS = ['goal', 'actor', 'feature', 'story', 'rule', 'useCase', 'flow', 'nfr', 'question', 'outOfScope', 'term', 'activity', 'slice', 'entity', 'stateMachine', 'screen', ...DESIGN_KINDS] as const
export const WsKind = z.enum(WS_KINDS)
export type WsKind = z.infer<typeof WsKind>

/** Each kind's id prefix and the model collection it lives in. */
export const WS_KIND_INFO: Record<WsKind, { prefix: string; list: WsListKey }> = {
  goal: { prefix: 'G', list: 'goals' },
  actor: { prefix: 'A', list: 'actors' },
  feature: { prefix: 'F', list: 'features' },
  story: { prefix: 'US', list: 'stories' },
  rule: { prefix: 'BR', list: 'rules' },
  useCase: { prefix: 'UC', list: 'useCases' },
  flow: { prefix: 'FL', list: 'flows' },
  nfr: { prefix: 'NFR', list: 'nfrs' },
  question: { prefix: 'Q', list: 'questions' },
  outOfScope: { prefix: 'OS', list: 'outOfScope' },
  term: { prefix: 'T', list: 'terms' },
  activity: { prefix: 'ACT', list: 'activities' },
  slice: { prefix: 'SL', list: 'slices' },
  entity: { prefix: 'E', list: 'entities' },
  stateMachine: { prefix: 'SM', list: 'stateMachines' },
  screen: { prefix: 'S', list: 'screens' },
  ...DESIGN_KIND_INFO,
}

const id = z.string().min(1).max(24)
const ids = (max: number) => z.array(id).max(max).default([])

const base = { id, title: WsText, detail: WsText.nullable().default(null) }

export const PRIORITIES = ['must', 'should', 'could', 'wont'] as const
export const NFR_CATEGORIES = ['performance', 'security', 'availability', 'usability', 'accessibility', 'privacy', 'compatibility', 'other'] as const
export const FLOW_NODE_TYPES = ['start', 'step', 'decision', 'end'] as const

/**
 * Where a box sits on a diagram canvas (the hand layout of the Diagrams tab, 1.97.0): whole pixels, null when the
 * box was never placed by hand (the canvas lays it out). The AI never sees it (`modelForAi` leaves it out).
 */
export const WsPos = z.object({ x: z.number().int().min(-20000).max(20000), y: z.number().int().min(-20000).max(20000) })
export type WsPos = z.infer<typeof WsPos>
const pos = WsPos.nullable().default(null)
/** A position as an operation writes it (rounded to whole pixels, kept in bounds). */
const posInput = z
  .object({ x: z.number().finite(), y: z.number().finite() })
  .transform((p) => ({ x: Math.max(-20000, Math.min(20000, Math.round(p.x))), y: Math.max(-20000, Math.min(20000, Math.round(p.y))) }))
  .nullable()
  .optional()

export const WsGoal = z.object(base)
export const WsActor = z.object({ ...base, system: z.boolean().default(false), pos })
export const WsFeature = z.object({ ...base, goal: id.nullable().default(null) })
export const WsCriterion = z.object({ id: z.string().min(1).max(20), text: WsText })
export const WsStory = z.object({
  ...base,
  role: WsText,
  want: WsText,
  so: WsText,
  ac: z.array(WsCriterion).max(WS_LIMITS.criteria).default([]),
  priority: z.enum(PRIORITIES).default('should'),
  feature: id.nullable().default(null),
  activity: id.nullable().default(null),
  step: z.string().max(24).nullable().default(null),
  slice: id.nullable().default(null),
})
export const WsRule = z.object({ ...base, stories: ids(50) })
export const WsUseCase = z.object({ ...base, actors: ids(10), stories: ids(50), flow: id.nullable().default(null), pos })
export const WsFlowNode = z.object({
  id: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,11}$/),
  type: z.enum(FLOW_NODE_TYPES),
  label: WsText,
  lane: id.nullable().default(null),
  pos,
})
export const WsFlowEdge = z.object({ from: z.string().max(12), to: z.string().max(12), label: WsText.nullable().default(null) })
export const WsFlow = z.object({
  ...base,
  nodes: z.array(WsFlowNode).max(WS_LIMITS.flowNodes).default([]),
  edges: z.array(WsFlowEdge).max(WS_LIMITS.flowEdges).default([]),
  stories: ids(50),
})
export const WsNfr = z.object({ ...base, category: z.enum(NFR_CATEGORIES).default('other') })
export const WsQuestion = z.object({
  ...base,
  to: z.enum(['requester', 'team']).default('requester'),
  answer: WsText.nullable().default(null),
  blocks: ids(20),
})
export const WsPlain = z.object(base)
export const WsActivity = z.object({ ...base, steps: z.array(z.object({ id: z.string().max(24), title: WsText })).max(WS_LIMITS.steps).default([]) })

/** A code name (an attribute, a state): not translated (§6.5), safe in Mermaid without quoting. */
export const ATTRIBUTE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/
export const SHORT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,11}$/
export const ATTRIBUTE_TYPES = ['text', 'number', 'money', 'date', 'datetime', 'time', 'boolean', 'code', 'file', 'other'] as const
export const CARDINALITIES = ['one-one', 'one-many', 'many-one', 'many-many'] as const
/** 1.93.0: an entity of the data the users talk about (ER, §5.2). */
export const WsEntity = z.object({
  ...base,
  attributes: z
    .array(
      z.object({
        name: z.string().regex(ATTRIBUTE_NAME),
        type: z.enum(ATTRIBUTE_TYPES).default('text'),
        required: z.boolean().default(false),
        /** What it means, for people. */
        label: WsText.nullable().default(null),
        /** A made-up example value (never real data). */
        example: z.string().max(80).nullable().default(null),
      }),
    )
    .max(WS_LIMITS.attributes)
    .default([]),
  relations: z
    .array(z.object({ to: id, card: z.enum(CARDINALITIES).default('one-many'), label: WsText.nullable().default(null) }))
    .max(WS_LIMITS.relations)
    .default([]),
  /** The actor who owns the data (keeps it right). */
  owner: id.nullable().default(null),
  pos,
})
/** 1.93.0: a lifecycle of an entity (state diagram, §5.2). */
export const WsStateMachine = z.object({
  ...base,
  entity: id.nullable().default(null),
  states: z.array(z.object({ id: z.string().regex(SHORT_NAME), label: WsText, pos })).max(WS_LIMITS.states).default([]),
  initial: z.string().max(12).nullable().default(null),
  finals: z.array(z.string().max(12)).max(WS_LIMITS.states).default([]),
  transitions: z
    .array(z.object({ from: z.string().max(12), to: z.string().max(12), event: WsText.nullable().default(null), rule: id.nullable().default(null) }))
    .max(WS_LIMITS.transitions)
    .default([]),
})
/** 1.93.0: a screen of the mock UI (§8): its purpose, the stories it shows and its states. The pages are kept apart. */
export const WsScreen = z.object({
  ...base,
  stories: ids(50),
  states: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/), label: WsText })).max(WS_LIMITS.screenStates).default([]),
  /**
   * 1.96.0: the round of the mock page a person last saved by hand in this version (the hand editor). Set by core when
   * the page is saved, never by an operation (it is not an input field), so the save is a version: it shows in the
   * history and marks the screen changed. 1.125.1: also the drawn round a document was updated to. Null: neither.
   */
  page: z.number().int().min(1).nullable().default(null),
})

export type WsEntity = z.infer<typeof WsEntity>
export type WsStateMachine = z.infer<typeof WsStateMachine>
export type WsScreen = z.infer<typeof WsScreen>
export type WsGoal = z.infer<typeof WsGoal>
export type WsActor = z.infer<typeof WsActor>
export type WsFeature = z.infer<typeof WsFeature>
export type WsStory = z.infer<typeof WsStory>
export type WsRule = z.infer<typeof WsRule>
export type WsUseCase = z.infer<typeof WsUseCase>
export type WsFlowNode = z.infer<typeof WsFlowNode>
export type WsFlow = z.infer<typeof WsFlow>
export type WsNfr = z.infer<typeof WsNfr>
export type WsQuestion = z.infer<typeof WsQuestion>
export type WsPlain = z.infer<typeof WsPlain>
export type WsActivity = z.infer<typeof WsActivity>

export const WorkspaceModel = z.object({
  version: z.literal(1),
  /** The next number of each id prefix (ids are never reused in a workspace). */
  seq: z.record(z.string(), z.number().int().min(0)).default({}),
  goals: z.array(WsGoal).max(WS_LIMITS.goals).default([]),
  actors: z.array(WsActor).max(WS_LIMITS.actors).default([]),
  features: z.array(WsFeature).max(WS_LIMITS.features).default([]),
  stories: z.array(WsStory).max(WS_LIMITS.stories).default([]),
  rules: z.array(WsRule).max(WS_LIMITS.rules).default([]),
  useCases: z.array(WsUseCase).max(WS_LIMITS.useCases).default([]),
  flows: z.array(WsFlow).max(WS_LIMITS.flows).default([]),
  nfrs: z.array(WsNfr).max(WS_LIMITS.nfrs).default([]),
  questions: z.array(WsQuestion).max(WS_LIMITS.questions).default([]),
  outOfScope: z.array(WsPlain).max(WS_LIMITS.outOfScope).default([]),
  terms: z.array(WsPlain).max(WS_LIMITS.terms).default([]),
  activities: z.array(WsActivity).max(WS_LIMITS.activities).default([]),
  slices: z.array(WsPlain).max(WS_LIMITS.slices).default([]),
  entities: z.array(WsEntity).max(WS_LIMITS.entities).default([]),
  stateMachines: z.array(WsStateMachine).max(WS_LIMITS.stateMachines).default([]),
  screens: z.array(WsScreen).max(WS_LIMITS.screens).default([]),
  // The design workspace (1.92.0): its elements, and the agreed requirement version it was based on.
  ...DESIGN_LISTS,
  basedOn: DesignBasedOn.nullable().default(null),
})
export type WorkspaceModel = z.infer<typeof WorkspaceModel>
export type WsListKey = Exclude<keyof WorkspaceModel, 'version' | 'seq' | 'basedOn'>
export const WS_LISTS = Object.values(WS_KIND_INFO).map((k) => k.list) as WsListKey[]

/** Any element of the model. */
export type WsElement = WorkspaceModel[WsListKey][number]

export const emptyModel = (): WorkspaceModel => WorkspaceModel.parse({ version: 1 })

/** The kind of an element id (`US-3` → story), or null. */
export function kindOfId(elementId: string): WsKind | null {
  const prefix = elementId.replace(/-\d+$/, '')
  return (Object.entries(WS_KIND_INFO).find(([, v]) => v.prefix === prefix)?.[0] as WsKind | undefined) ?? null
}

/** Every element with its kind, in model order. */
export function allElements(m: WorkspaceModel): { kind: WsKind; el: WsElement }[] {
  return (Object.entries(WS_KIND_INFO) as [WsKind, { list: WsListKey }][]).flatMap(([kind, { list }]) => (m[list] as WsElement[]).map((el) => ({ kind, el })))
}

export function findElement(m: WorkspaceModel, elementId: string): { kind: WsKind; el: WsElement } | null {
  const kind = kindOfId(elementId)
  if (!kind) return null
  const el = (m[WS_KIND_INFO[kind].list] as WsElement[]).find((e) => e.id === elementId)
  return el ? { kind, el } : null
}

// ---------------------------------------------------------------------------------------------------------------
// Operations (§6.1): the only way the model changes, for the AI and for people alike

/** Fields as the AI or a person writes them: plain strings (wrapped into `WsText` by code). */
const str = (max: number) => z.string().trim().max(max)
const optStr = (max: number) => z.string().trim().max(max).nullable().optional()
const refs = (max: number) => z.array(z.string().max(24)).max(max).optional()

/** The fields an operation may set, per kind (all optional on update; `title` required on add). */
export const WS_FIELD_INPUT = {
  goal: z.object({ title: str(300), detail: optStr(1000) }),
  actor: z.object({ title: str(200), detail: optStr(1000), system: z.boolean().optional(), pos: posInput }),
  feature: z.object({ title: str(300), detail: optStr(1000), goal: z.string().max(24).nullable().optional() }),
  story: z.object({
    title: str(300),
    detail: optStr(1000),
    role: str(500).optional(),
    want: str(1000).optional(),
    so: str(1000).optional(),
    /** The criteria in order; an entry with an `id` keeps it, one without gets the next number. */
    ac: z.array(z.object({ id: z.string().max(20).optional(), text: str(1000) })).max(WS_LIMITS.criteria).optional(),
    priority: z.enum(PRIORITIES).optional(),
    feature: z.string().max(24).nullable().optional(),
    activity: z.string().max(24).nullable().optional(),
    step: z.string().max(24).nullable().optional(),
    slice: z.string().max(24).nullable().optional(),
  }),
  rule: z.object({ title: str(500), detail: optStr(1000), stories: refs(50) }),
  useCase: z.object({ title: str(300), detail: optStr(1000), actors: refs(10), stories: refs(50), flow: z.string().max(24).nullable().optional(), pos: posInput }),
  flow: z.object({
    title: str(300),
    detail: optStr(1000),
    nodes: z
      .array(z.object({ id: z.string().max(12), type: z.enum(FLOW_NODE_TYPES), label: str(200), lane: z.string().max(24).nullable().optional(), pos: posInput }))
      .max(WS_LIMITS.flowNodes)
      .optional(),
    edges: z.array(z.object({ from: z.string().max(12), to: z.string().max(12), label: optStr(100) })).max(WS_LIMITS.flowEdges).optional(),
    stories: refs(50),
  }),
  nfr: z.object({ title: str(500), detail: optStr(1000), category: z.enum(NFR_CATEGORIES).optional() }),
  question: z.object({
    title: str(1000),
    detail: optStr(1000),
    to: z.enum(['requester', 'team']).optional(),
    answer: optStr(2000),
    blocks: refs(20),
  }),
  outOfScope: z.object({ title: str(1000), detail: optStr(1000) }),
  term: z.object({ title: str(200), detail: optStr(1000) }),
  activity: z.object({
    title: str(200),
    detail: optStr(1000),
    /** The activity's steps (story map columns) in order; an entry with an `id` keeps it. */
    steps: z.array(z.object({ id: z.string().max(24).optional(), title: str(200) })).max(WS_LIMITS.steps).optional(),
  }),
  slice: z.object({ title: str(200), detail: optStr(1000) }),
  entity: z.object({
    title: str(200),
    detail: optStr(1000),
    /** The attributes in order (the whole list on update). */
    attributes: z
      .array(
        z.object({
          name: z.string().trim().regex(ATTRIBUTE_NAME),
          type: z.enum(ATTRIBUTE_TYPES).optional(),
          required: z.boolean().optional(),
          label: optStr(200),
          example: optStr(80),
        }),
      )
      .max(WS_LIMITS.attributes)
      .optional(),
    relations: z.array(z.object({ to: z.string().max(24), card: z.enum(CARDINALITIES).optional(), label: optStr(100) })).max(WS_LIMITS.relations).optional(),
    owner: z.string().max(24).nullable().optional(),
    pos: posInput,
  }),
  stateMachine: z.object({
    title: str(200),
    detail: optStr(1000),
    entity: z.string().max(24).nullable().optional(),
    states: z.array(z.object({ id: z.string().max(12), label: str(200), pos: posInput })).max(WS_LIMITS.states).optional(),
    initial: z.string().max(12).nullable().optional(),
    finals: z.array(z.string().max(12)).max(WS_LIMITS.states).optional(),
    transitions: z
      .array(z.object({ from: z.string().max(12), to: z.string().max(12), event: optStr(120), rule: z.string().max(24).nullable().optional() }))
      .max(WS_LIMITS.transitions)
      .optional(),
  }),
  screen: z.object({
    title: str(200),
    detail: optStr(1000),
    stories: refs(50),
    states: z.array(z.object({ id: z.string().max(24), label: str(120) })).max(WS_LIMITS.screenStates).optional(),
  }),
  ...DESIGN_FIELD_INPUT,
} satisfies Record<WsKind, z.ZodTypeAny>

export const WsOp = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add'),
    kind: WsKind,
    fields: z.record(z.string(), z.unknown()),
    /** A name (`$s1`) later operations of the same batch use for the new element before Yoda gives it its id. */
    as: z.string().regex(/^\$[A-Za-z0-9_]{1,20}$/).optional(),
  }),
  z.object({ op: z.literal('update'), id: z.string().max(24), fields: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal('remove'), id: z.string().max(24), reason: z.string().max(500).optional() }),
  z.object({
    op: z.literal('move'),
    id: z.string().max(24),
    to: z.object({
      activity: z.string().max(24).nullable().optional(),
      step: z.string().max(24).nullable().optional(),
      slice: z.string().max(24).nullable().optional(),
      index: z.number().int().min(0).max(200).optional(),
      /**
       * 1.95.0 (the story map's drag and drop): the place in the list by its neighbour, which survives other changes
       * made meanwhile: just before this element (or step), or at the end of the list (null).
       */
      before: z.string().max(24).nullable().optional(),
    }),
  }),
])
export type WsOp = z.infer<typeof WsOp>
export const WS_OPS_MAX = 60

/** Who writes the operations: the AI writes English, a person the team language (D11). */
export type WsAuthor = 'ai' | 'person'

export type ApplyResult = {
  model: WorkspaceModel
  /** The ids each operation touched (added, changed, removed), in order. */
  touched: string[]
  /** Operations refused, with why (the others still apply). */
  problems: string[]
  /** The texts the AI wrote in this batch: translated into the team language before the version is kept. */
  texts: WsText[]
}

const textOf = (s: string, author: WsAuthor): WsText => (author === 'ai' ? { team: s, en: s } : { team: s, en: null })

/**
 * A text set by an operation: unchanged wording keeps its translation. Secrets and personal identifiers are masked
 * first (`redactSecretsInProse`, which keeps wording such as "Password: 12 characters"): the model goes to the AI and into the SRS (security review of #176, L5).
 */
function setText(prev: WsText | null | undefined, raw: string, author: WsAuthor, texts: WsText[]): WsText {
  // Line breaks are stored as \n only (1.100.0 re-review RM1): Markdown also breaks a line at a lone \r.
  const s = redactSecretsInProse(raw.replace(/\r\n?/g, '\n'))
  // A person's unchanged text keeps its English: compared with what they saw (`shown`: the English when the translation
  // is missing), so a whole flow written back from the canvas does not turn an untranslated label into team text.
  if (prev && (author === 'ai' ? prev.en === s : prev.team === s || shown(prev) === s)) return prev
  const t = textOf(s, author)
  if (author === 'ai') texts.push(t)
  return t
}

/**
 * The next step id of an activity (`ACT-n.m`). Never given twice in a workspace (security review of #186, L1): the
 * counter (`seq["ACT-n."]`) only moves forward, and starts above every step and every story's step the activity
 * has had, so a new or moved step never picks up a story left on a step that is gone.
 */
function nextStepId(m: WorkspaceModel, activityId: string): string {
  const key = `${activityId}.`
  const num = (x: string | null | undefined) => (x?.startsWith(key) ? Number(x.slice(key.length)) || 0 : 0)
  const act = m.activities.find((a) => a.id === activityId)
  const n = Math.max(m.seq[key] ?? 0, ...(act?.steps ?? []).map((x) => num(x.id)), ...m.stories.map((x) => num(x.step))) + 1
  m.seq[key] = n
  return `${key}${n}`
}

function nextId(m: WorkspaceModel, kind: WsKind): string {
  const prefix = WS_KIND_INFO[kind].prefix
  const n = (m.seq[prefix] ?? 0) + 1
  m.seq[prefix] = n
  return `${prefix}-${n}`
}

class OpError extends Error {}

/** Turns an operation's fields into the element (new, or the existing one changed). */
function build(m: WorkspaceModel, kind: WsKind, raw: Record<string, unknown>, prev: WsElement | null, newId: string, author: WsAuthor, texts: WsText[]): WsElement {
  const schema = prev ? (WS_FIELD_INPUT[kind] as z.AnyZodObject).partial() : WS_FIELD_INPUT[kind]
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new OpError(parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'fields'}: ${i.message}`).join('; '))
  const f = parsed.data as Record<string, unknown>
  const p = (prev ?? {}) as Record<string, unknown>
  const tx = (key: string, fallback: string | null = null): WsText | null => {
    if (f[key] === undefined) return (p[key] as WsText | null | undefined) ?? (fallback === null ? null : textOf(fallback, author))
    if (f[key] === null || f[key] === '') return null
    return setText(p[key] as WsText | undefined, f[key] as string, author, texts)
  }
  const pick = <T>(key: string, dflt: T): T => (f[key] !== undefined ? (f[key] as T) : p[key] !== undefined ? (p[key] as T) : dflt)
  const title = tx('title')
  if (!title || !shown(title).trim()) throw new OpError('title is empty')
  const common = { id: newId, title, detail: tx('detail') }
  const refList = (key: string, allowed: WsKind[]): string[] => {
    const list = [...new Set(pick<string[]>(key, []))]
    for (const r of list) {
      const k = kindOfId(r)
      if (!k || !allowed.includes(k) || !findElement(m, r)) throw new OpError(`${key}: ${r} does not exist`)
    }
    return list
  }
  const ref = (key: string, allowed: WsKind): string | null => {
    const v = pick<string | null>(key, null)
    if (v === null || v === '') return null
    if (kindOfId(v) !== allowed || !findElement(m, v)) throw new OpError(`${key}: ${v} does not exist`)
    return v
  }
  switch (kind) {
    case 'goal':
    case 'outOfScope':
    case 'term':
    case 'slice':
      return common
    case 'actor':
      return { ...common, system: pick('system', false), pos: pick<WsPos | null>('pos', null) }
    case 'feature':
      return { ...common, goal: ref('goal', 'goal') }
    case 'nfr':
      return { ...common, category: pick('category', 'other') }
    case 'rule':
      return { ...common, stories: refList('stories', ['story']) }
    case 'question': {
      return { ...common, to: pick('to', 'requester'), answer: tx('answer'), blocks: refList('blocks', [...WS_KINDS]) }
    }
    case 'useCase':
      return { ...common, actors: refList('actors', ['actor']), stories: refList('stories', ['story']), flow: ref('flow', 'flow'), pos: pick<WsPos | null>('pos', null) }
    case 'activity': {
      const prevSteps = (p.steps as WsActivity['steps'] | undefined) ?? []
      const input = f.steps as { id?: string; title: string }[] | undefined
      let steps = prevSteps
      if (input) {
        steps = input.map((s) => {
          const old = s.id ? prevSteps.find((x) => x.id === s.id) : undefined
          return { id: old?.id ?? nextStepId(m, newId), title: setText(old?.title, s.title, author, texts) }
        })
        // A story on a step that is gone keeps its activity, in the activity's own column (security review of #186, L1).
        const kept = new Set(steps.map((x) => x.id))
        for (const st of m.stories) if (st.activity === newId && st.step && !kept.has(st.step)) st.step = null
      }
      return { ...common, steps }
    }
    case 'story': {
      const prevAc = (p.ac as WsStory['ac'] | undefined) ?? []
      const input = f.ac as { id?: string; text: string }[] | undefined
      let ac = prevAc
      if (input) {
        const num = newId.replace(/^US-/, '')
        let n = Math.max(0, ...prevAc.map((c) => Number(c.id.split('.').pop()) || 0))
        ac = input
          .filter((c) => c.text.trim())
          .map((c) => {
            const old = c.id ? prevAc.find((x) => x.id === c.id) : undefined
            return { id: old?.id ?? `AC-${num}.${++n}`, text: setText(old?.text, c.text, author, texts) }
          })
      }
      const activity = ref('activity', 'activity')
      const step = pick<string | null>('step', null)
      if (step && !(m.activities.find((a) => a.id === activity)?.steps ?? []).some((s) => s.id === step)) throw new OpError(`step: ${step} is not a step of ${activity ?? 'no activity'}`)
      return {
        ...common,
        role: tx('role', '') ?? textOf('', author),
        want: tx('want', '') ?? textOf('', author),
        so: tx('so', '') ?? textOf('', author),
        ac,
        priority: pick('priority', 'should'),
        feature: ref('feature', 'feature'),
        activity,
        step: activity ? step : null,
        slice: ref('slice', 'slice'),
      }
    }
    case 'flow': {
      const prevNodes = (p.nodes as WsFlowNode[] | undefined) ?? []
      const inNodes = f.nodes as { id: string; type: WsFlowNode['type']; label: string; lane?: string | null; pos?: WsPos | null }[] | undefined
      const nodes = inNodes
        ? inNodes.map((x) => {
            const old = prevNodes.find((o) => o.id === x.id)
            if (x.lane && (kindOfId(x.lane) !== 'actor' || !findElement(m, x.lane))) throw new OpError(`nodes.${x.id}.lane: ${x.lane} does not exist`)
            if (!/^[A-Za-z][A-Za-z0-9_]{0,11}$/.test(x.id)) throw new OpError(`nodes: the id "${x.id}" is not a short name (letters, digits, _)`)
            // A node written without a position keeps the one it had (the AI never writes positions).
            return { id: x.id, type: x.type, label: setText(old?.label, x.label, author, texts), lane: x.lane ?? null, pos: x.pos !== undefined ? x.pos : (old?.pos ?? null) }
          })
        : prevNodes
      if (new Set(nodes.map((x) => x.id)).size !== nodes.length) throw new OpError('nodes: two nodes have the same id')
      const prevEdges = (p.edges as WsFlow['edges'] | undefined) ?? []
      const inEdges = f.edges as { from: string; to: string; label?: string | null }[] | undefined
      const edges = inEdges
        ? inEdges.map((e) => {
            const old = prevEdges.find((o) => o.from === e.from && o.to === e.to)
            return { from: e.from, to: e.to, label: e.label ? setText(old?.label ?? undefined, e.label, author, texts) : null }
          })
        : prevEdges
      const known = new Set(nodes.map((x) => x.id))
      for (const e of edges) if (!known.has(e.from) || !known.has(e.to)) throw new OpError(`edges: ${e.from} → ${e.to} points to a node that does not exist`)
      return { ...common, nodes, edges, stories: refList('stories', ['story']) }
    }
    case 'entity': {
      const prevAttrs = (p.attributes as WsEntity['attributes'] | undefined) ?? []
      const inAttrs = f.attributes as { name: string; type?: WsEntity['attributes'][number]['type']; required?: boolean; label?: string | null; example?: string | null }[] | undefined
      const attributes = inAttrs
        ? inAttrs.map((a) => {
            const old = prevAttrs.find((o) => o.name === a.name)
            return {
              name: a.name,
              type: a.type ?? old?.type ?? 'text',
              required: a.required ?? old?.required ?? false,
              label: a.label ? setText(old?.label ?? undefined, a.label, author, texts) : a.label === undefined ? (old?.label ?? null) : null,
              example: a.example === undefined ? (old?.example ?? null) : a.example ? redactSecretsInProse(a.example).slice(0, 80) : null,
            }
          })
        : prevAttrs
      if (new Set(attributes.map((a) => a.name.toLowerCase())).size !== attributes.length) throw new OpError('attributes: two attributes have the same name')
      const prevRels = (p.relations as WsEntity['relations'] | undefined) ?? []
      const inRels = f.relations as { to: string; card?: WsEntity['relations'][number]['card']; label?: string | null }[] | undefined
      const relations = inRels
        ? inRels.map((r) => {
            if (kindOfId(r.to) !== 'entity' || (r.to !== newId && !findElement(m, r.to))) throw new OpError(`relations: ${r.to} does not exist`)
            const old = prevRels.find((o) => o.to === r.to)
            return { to: r.to, card: r.card ?? old?.card ?? 'one-many', label: r.label ? setText(old?.label ?? undefined, r.label, author, texts) : null }
          })
        : prevRels.filter((r) => r.to === newId || findElement(m, r.to))
      return { ...common, attributes, relations, owner: ref('owner', 'actor'), pos: pick<WsPos | null>('pos', null) }
    }
    case 'stateMachine': {
      const prevStates = (p.states as WsStateMachine['states'] | undefined) ?? []
      const inStates = f.states as { id: string; label: string; pos?: WsPos | null }[] | undefined
      const states = inStates
        ? inStates.map((x) => {
            if (!SHORT_NAME.test(x.id)) throw new OpError(`states: the id "${x.id}" is not a short name (letters, digits, _)`)
            const old = prevStates.find((o) => o.id === x.id)
            return { id: x.id, label: setText(old?.label, x.label, author, texts), pos: x.pos !== undefined ? x.pos : (old?.pos ?? null) }
          })
        : prevStates
      if (new Set(states.map((x) => x.id)).size !== states.length) throw new OpError('states: two states have the same id')
      const known = new Set(states.map((x) => x.id))
      const initial = pick<string | null>('initial', null)
      if (initial && !known.has(initial)) throw new OpError(`initial: ${initial} is not a state`)
      const finals = [...new Set(pick<string[]>('finals', []))].filter((x) => known.has(x))
      const prevTr = (p.transitions as WsStateMachine['transitions'] | undefined) ?? []
      const inTr = f.transitions as { from: string; to: string; event?: string | null; rule?: string | null }[] | undefined
      const transitions = inTr
        ? inTr.map((x) => {
            const old = prevTr.find((o) => o.from === x.from && o.to === x.to)
            if (x.rule && (kindOfId(x.rule) !== 'rule' || !findElement(m, x.rule))) throw new OpError(`transitions: ${x.rule} does not exist`)
            return { from: x.from, to: x.to, event: x.event ? setText(old?.event ?? undefined, x.event, author, texts) : null, rule: x.rule ?? null }
          })
        : prevTr
      for (const x of transitions) if (!known.has(x.from) || !known.has(x.to)) throw new OpError(`transitions: ${x.from} → ${x.to} points to a state that does not exist`)
      return { ...common, entity: ref('entity', 'entity'), states, initial: initial ?? null, finals, transitions }
    }
    case 'screen': {
      const prevStates = (p.states as WsScreen['states'] | undefined) ?? []
      const inStates = f.states as { id: string; label: string }[] | undefined
      const states = inStates
        ? inStates.map((x) => {
            const sid = x.id.trim().toLowerCase()
            if (!/^[a-z][a-z0-9_-]{0,23}$/.test(sid)) throw new OpError(`states: the id "${x.id}" is not a short name (a-z, digits, - or _)`)
            const old = prevStates.find((o) => o.id === sid)
            return { id: sid, label: setText(old?.label, x.label, author, texts) }
          })
        : prevStates
      if (new Set(states.map((x) => x.id)).size !== states.length) throw new OpError('states: two states have the same id')
      // The hand-saved page's round is core's (never an input field): an update keeps it.
      return { ...common, stories: refList('stories', ['story']), states, page: (p.page as number | null | undefined) ?? null }
    }
    default:
      return designElement(m, kind, f, p, common, author, texts, { tx, pick, refList, ref }) as WsElement
  }
}

/** A design kind's element (1.92.0): built in design-model.ts with this builder's helpers. */
function designElement(
  m: WorkspaceModel,
  kind: DesignKind,
  f: Record<string, unknown>,
  p: Record<string, unknown>,
  common: { id: string; title: WsText; detail: WsText | null },
  author: WsAuthor,
  texts: WsText[],
  h: { tx: (k: string) => WsText | null; pick: <T>(k: string, d: T) => T; refList: (k: string, a: WsKind[]) => string[]; ref: (k: string, a: WsKind) => string | null },
): Record<string, unknown> {
  return buildDesignElement(kind, {
    f,
    p,
    common,
    tx: h.tx,
    pick: h.pick,
    refList: (k, a) => h.refList(k, a as WsKind[]),
    ref: (k, a) => h.ref(k, a as WsKind),
    text: (prev, raw) => setText(prev, raw, author, texts),
    code: (raw) => {
      // A code name is the same in both languages: never sent for translation.
      const i = texts.indexOf(common.title)
      if (i >= 0) texts.splice(i, 1)
      const s = redactSecretsInProse(raw.trim())
      return { team: s, en: s }
    },
    kindOf: (x) => findElement(m, x)?.kind ?? null,
    fail: (why) => {
      throw new OpError(why)
    },
    otherApiRows: () => m.apis.filter((a) => a.id !== common.id).reduce((n, a) => n + a.args.length + a.members.length, 0),
  })
}

/** Clears every reference to `gone` (ids in lists and single references). */
function dropRefs(m: WorkspaceModel, gone: string): void {
  const kind = kindOfId(gone)
  for (const s of m.stories) {
    if (s.feature === gone) s.feature = null
    if (s.activity === gone) Object.assign(s, { activity: null, step: null })
    if (s.slice === gone) s.slice = null
  }
  for (const f of m.features) if (f.goal === gone) f.goal = null
  for (const r of m.rules) r.stories = r.stories.filter((x) => x !== gone)
  for (const u of m.useCases) {
    u.actors = u.actors.filter((x) => x !== gone)
    u.stories = u.stories.filter((x) => x !== gone)
    if (u.flow === gone) u.flow = null
  }
  for (const f of m.flows) {
    f.stories = f.stories.filter((x) => x !== gone)
    if (kind === 'actor') for (const n of f.nodes) if (n.lane === gone) n.lane = null
  }
  for (const q of m.questions) q.blocks = q.blocks.filter((x) => x !== gone)
  for (const e of m.entities) {
    e.relations = e.relations.filter((r) => r.to !== gone)
    if (e.owner === gone) e.owner = null
  }
  for (const sm of m.stateMachines) {
    if (sm.entity === gone) sm.entity = null
    for (const t of sm.transitions) if (t.rule === gone) t.rule = null
  }
  for (const s of m.screens) s.stories = s.stories.filter((x) => x !== gone)
  dropDesignRefs(m as unknown as Record<DesignListKey, unknown[]>, gone)
}

/** A step of an activity (a story map column): `ACT-n.m`. */
export const STEP_ID = /^ACT-\d+\.\d+$/

/**
 * The elements an operation changes or lands on, for the "changed since" check of a person's edit (1.95.0): a step's
 * move changes the activity it leaves and the one it joins; a move also names where it goes (the activity, its step's
 * activity, the release row and the neighbour it goes before), so a drop on a place that changed meanwhile is refused
 * rather than landing somewhere the person did not see (security review of #186, L2).
 */
export function opTargets(op: WsOp): string[] {
  if (op.op === 'add') return []
  if (op.op !== 'move') return [op.id]
  const owner = (x: string) => (STEP_ID.test(x) ? x.replace(/\.\d+$/, '') : x)
  const to = op.to
  return [...new Set([owner(op.id), ...[to.activity, to.step, to.slice, to.before].filter((x): x is string => !!x).map(owner)])]
}

/**
 * Moves a step (a story map column) within its activity or to another one (1.95.0). A step that changes activity
 * gets the next step id there (a step's id names its activity), and its stories follow it. Returns the ids touched.
 */
function moveStep(m: WorkspaceModel, stepId: string, to: Extract<WsOp, { op: 'move' }>['to']): string[] {
  const from = m.activities.find((a) => a.steps.some((s) => s.id === stepId))
  if (!from) throw new OpError(`${stepId} does not exist`)
  if (to.activity === null) throw new OpError('a step belongs to an activity')
  const target = to.activity === undefined ? from : m.activities.find((a) => a.id === to.activity)
  if (!target) throw new OpError(`activity ${to.activity} does not exist`)
  if (to.before === stepId) throw new OpError(`${stepId} cannot go before itself`)
  if (to.before && !target.steps.some((s) => s.id === to.before)) throw new OpError(`before: ${to.before} is not a step of ${target.id}`)
  const across = target !== from
  if (across && target.steps.length >= WS_LIMITS.steps) throw new OpError(`${target.id} already has ${WS_LIMITS.steps} steps, the most it may hold`)
  const at = from.steps.findIndex((s) => s.id === stepId)
  const [step] = from.steps.splice(at, 1)
  const moved = across ? { id: nextStepId(m, target.id), title: step!.title } : step!
  const place = to.before !== undefined ? (to.before === null ? target.steps.length : target.steps.findIndex((s) => s.id === to.before)) : to.index !== undefined ? Math.min(to.index, target.steps.length) : across ? target.steps.length : at
  target.steps.splice(place, 0, moved)
  const touched = across ? [from.id, target.id] : [from.id]
  if (across)
    for (const s of m.stories)
      if (s.activity === from.id && s.step === stepId) {
        s.activity = target.id
        s.step = moved.id
        touched.push(s.id)
      }
  return touched
}

/** An operation without any position (`pos` on its fields, its nodes or its states). */
function withoutPositions(op: WsOp): WsOp {
  if (op.op !== 'add' && op.op !== 'update') return op
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'pos')) : x)) : v
  const fields = Object.fromEntries(Object.entries(op.fields).filter(([k]) => k !== 'pos').map(([k, v]) => [k, k === 'nodes' || k === 'states' ? strip(v) : v]))
  return { ...op, fields }
}

/**
 * Applies operations to a copy of the model. Each operation is checked on its own (schema, references, limits): one
 * that fails is skipped with the reason and the rest still apply. The caller keeps the result as one version. `max`
 * (1.117.21): more than one request's operations, for a first draft or a turn whose batches are applied again together.
 */
export function applyOps(model: WorkspaceModel, ops: readonly WsOp[], author: WsAuthor, allowed?: readonly WsKind[], max = WS_OPS_MAX): ApplyResult {
  const m = structuredClone(model)
  const touched: string[] = []
  const problems: string[] = []
  const texts: WsText[] = []
  /** `$name` → the id Yoda gave the element added `as` it in this batch. */
  const names = new Map<string, string>()
  const swap = <T>(v: T): T =>
    JSON.parse(JSON.stringify(v), (_k, x) => (typeof x === 'string' && x.startsWith('$') && names.has(x) ? names.get(x) : x)) as T
  ops.slice(0, max).forEach((raw, i) => {
    // Positions are the people's layout (1.97.0): an AI operation never writes one (its nodes and states keep theirs).
    const op = author === 'ai' ? withoutPositions(swap(raw)) : swap(raw)
    const label = `operation ${i + 1} (${op.op}${'id' in op ? ` ${op.id}` : ` ${op.kind}`})`
    try {
      if (op.op === 'move' && STEP_ID.test(op.id)) {
        if (allowed && !allowed.includes('activity')) throw new OpError(`${op.id} cannot be changed in this workspace`)
        touched.push(...moveStep(m, op.id, op.to))
        return
      }
      if (op.op === 'add') {
        if (allowed && !allowed.includes(op.kind)) throw new OpError(`a ${op.kind} cannot be added in this workspace`)
        const { list } = WS_KIND_INFO[op.kind]
        const arr = m[list] as WsElement[]
        if (arr.length >= WS_LIMITS[list]) throw new OpError(`the version already has ${WS_LIMITS[list]} ${list}, the most it may hold`)
        const seqBefore = { ...m.seq }
        const newId = nextId(m, op.kind)
        let el: WsElement
        try {
          el = build(m, op.kind, op.fields, null, newId, author, texts)
        } catch (e) {
          m.seq = seqBefore
          throw e
        }
        arr.push(el)
        if (op.as) names.set(op.as, newId)
        touched.push(newId)
        return
      }
      const found = findElement(m, op.id)
      if (!found) throw new OpError(`${op.id} does not exist`)
      if (allowed && !allowed.includes(found.kind)) throw new OpError(`${op.id} cannot be changed in this workspace`)
      const arr = m[WS_KIND_INFO[found.kind].list] as WsElement[]
      const at = arr.findIndex((e) => e.id === op.id)
      if (op.op === 'remove') {
        arr.splice(at, 1)
        dropRefs(m, op.id)
        touched.push(op.id)
        return
      }
      if (op.op === 'update') {
        const seqBefore = { ...m.seq }
        try {
          arr[at] = build(m, found.kind, op.fields, found.el, op.id, author, texts)
        } catch (e) {
          m.seq = seqBefore
          throw e
        }
        touched.push(op.id)
        return
      }
      // move: a story on the map (activity, step, release slice), or any element's place in its list.
      if (found.kind === 'story') {
        const s = found.el as WsStory
        const to = op.to
        const activity = to.activity !== undefined ? to.activity : s.activity
        if (activity && !m.activities.some((a) => a.id === activity)) throw new OpError(`activity ${activity} does not exist`)
        const step = to.step !== undefined ? to.step : activity === s.activity ? s.step : null
        if (step && !(m.activities.find((a) => a.id === activity)?.steps ?? []).some((x) => x.id === step)) throw new OpError(`step ${step} is not a step of ${activity}`)
        const slice = to.slice !== undefined ? to.slice : s.slice
        if (slice && !m.slices.some((x) => x.id === slice)) throw new OpError(`slice ${slice} does not exist`)
        arr[at] = { ...s, activity: activity ?? null, step: activity ? (step ?? null) : null, slice: slice ?? null }
      }
      if (op.to.before !== undefined) {
        if (op.to.before === op.id) throw new OpError(`${op.id} cannot go before itself`)
        if (op.to.before !== null && !arr.some((e) => e.id === op.to.before)) throw new OpError(`before: ${op.to.before} is not in the same list`)
        const [el] = arr.splice(at, 1)
        const to = op.to.before === null ? arr.length : arr.findIndex((e) => e.id === op.to.before)
        arr.splice(to, 0, el!)
      } else if (op.to.index !== undefined) {
        const [el] = arr.splice(at, 1)
        arr.splice(Math.min(op.to.index, arr.length), 0, el!)
      }
      touched.push(op.id)
    } catch (e) {
      if (!(e instanceof OpError)) throw e
      problems.push(`${label}: ${e.message}`)
    }
  })
  if (ops.length > max) problems.push(`only the first ${max} operations were applied`)
  return { model: WorkspaceModel.parse(m), touched: [...new Set(touched)], problems, texts }
}

// ---------------------------------------------------------------------------------------------------------------
// Diff (§6.4)

export type WsChange = 'added' | 'removed' | 'changed'
export type WsDiffEntry = {
  id: string
  kind: WsKind
  change: WsChange
  /** What people read as the element's name (the newer one when changed). */
  title: string
  /** The old title, when the title changed. */
  before: string | null
  /** The fields that changed. */
  fields: string[]
  /**
   * 1.97.0: only where boxes sit on a diagram changed (`fields` is `['pos']`). Kept in the history, but not a change of
   * the content: not counted, not marked new or changed on the pictures, and never a clash with someone's edit.
   */
  layout?: boolean
}

/** The same as `stable`, with every position left out (what the content of an element is). */
const content = (v: unknown): string => JSON.stringify(v, (k, x) => (k === 'pos' ? undefined : x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x))

const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x))

/**
 * The elements moved to another place in their list (1.95.0): of the ids in both orders, those outside the longest run
 * kept in the same order (moving one card marks that card, not every card it passed). When the run is not the only
 * one (two neighbours swapped), both sides count as moved: which one the person picked up cannot be told.
 */
export function movedInOrder(before: readonly string[], after: readonly string[]): string[] {
  const pos = new Map(before.map((x, i) => [x, i]))
  const common = after.filter((x) => pos.has(x))
  const seq = common.map((x) => pos.get(x)!)
  const n = seq.length
  // Longest increasing runs of old positions ending at, and starting from, each element (n is a few dozen at most).
  const ends = seq.map(() => 1)
  const starts = seq.map(() => 1)
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) if (seq[j]! < seq[i]!) ends[i] = Math.max(ends[i]!, ends[j]! + 1)
  for (let i = n - 1; i >= 0; i--) for (let j = i + 1; j < n; j++) if (seq[j]! > seq[i]!) starts[i] = Math.max(starts[i]!, starts[j]! + 1)
  const longest = Math.max(0, ...ends)
  const onSome = seq.map((_, i) => ends[i]! + starts[i]! - 1 === longest)
  // On every longest run: on one, and the only element on one at its place in the run.
  const atPlace = new Map<number, number>()
  for (let i = 0; i < n; i++) if (onSome[i]) atPlace.set(ends[i]!, (atPlace.get(ends[i]!) ?? 0) + 1)
  return common.filter((_, i) => !(onSome[i] && atPlace.get(ends[i]!) === 1))
}

/** What changed from `a` to `b`, element by element, in `b`'s order (removed ones last). */
export function diffModels(a: WorkspaceModel, b: WorkspaceModel): WsDiffEntry[] {
  const before = new Map(allElements(a).map((x) => [x.el.id, x]))
  const after = allElements(b)
  const reordered = new Set(WS_LISTS.flatMap((list) => movedInOrder((a[list] as WsElement[]).map((e) => e.id), (b[list] as WsElement[]).map((e) => e.id))))
  const out: WsDiffEntry[] = []
  for (const { kind, el } of after) {
    const old = before.get(el.id)
    if (!old) {
      out.push({ id: el.id, kind, change: 'added', title: shown(el.title), before: null, fields: [] })
      continue
    }
    const o = old.el as Record<string, unknown>
    const n = el as Record<string, unknown>
    const keys = [...new Set([...Object.keys(o), ...Object.keys(n)])].filter((k) => k !== 'id')
    const fields = keys.filter((k) => k !== 'pos' && content(o[k]) !== content(n[k]))
    if (reordered.has(el.id)) fields.push('position')
    const moved = keys.some((k) => stable(o[k]) !== stable(n[k]))
    if (fields.length) out.push({ id: el.id, kind, change: 'changed', title: shown(el.title), before: fields.includes('title') ? shown(old.el.title) : null, fields })
    else if (moved) out.push({ id: el.id, kind, change: 'changed', title: shown(el.title), before: null, fields: ['pos'], layout: true })
  }
  const now = new Set(after.map((x) => x.el.id))
  for (const { kind, el } of allElements(a)) if (!now.has(el.id)) out.push({ id: el.id, kind, change: 'removed', title: shown(el.title), before: null, fields: [] })
  return out
}

/** The change of each element id (for colouring the pictures); a box only moved is not marked. */
export const changeMap = (diff: readonly WsDiffEntry[]): Map<string, WsChange> => new Map(diff.filter((d) => !d.layout).map((d) => [d.id, d.change]))
/** The ids whose content changed (a clash with an edit made on the older version); layout-only moves left out. */
export const contentChangedIds = (diff: readonly WsDiffEntry[]): Set<string> => new Set(diff.filter((d) => !d.layout).map((d) => d.id))

// ---------------------------------------------------------------------------------------------------------------
// The self-check (§6.2) and completeness (§5.2)

/** What a version still lacks, in words the AI (and a person) can act on. Each problem names its element first. */
export function checkModel(m: WorkspaceModel): string[] {
  const out: string[] = []
  for (const s of m.stories) {
    if (!s.ac.length) out.push(`${s.id}: the story has no acceptance criteria`)
    if (!shown(s.want).trim()) out.push(`${s.id}: the story does not say what the user wants`)
    if (m.activities.length && !s.activity) out.push(`${s.id}: the story is not placed on the story map (no activity)`)
    if (m.slices.length && !s.slice) out.push(`${s.id}: the story has no release slice`)
  }
  for (const r of m.rules) if (!r.stories.length) out.push(`${r.id}: no story follows this rule`)
  for (const u of m.useCases) if (!u.actors.length) out.push(`${u.id}: the use case has no actor`)
  for (const f of m.flows) {
    const starts = f.nodes.filter((n) => n.type === 'start')
    if (!starts.length) out.push(`${f.id}: the flow has no start`)
    if (!f.nodes.some((n) => n.type === 'end')) out.push(`${f.id}: the flow has no end`)
    const next = new Map<string, string[]>()
    for (const e of f.edges) next.set(e.from, [...(next.get(e.from) ?? []), e.to])
    for (const n of f.nodes) if (n.type !== 'end' && !next.get(n.id)?.length) out.push(`${f.id}: "${shown(n.label)}" (${n.id}) leads nowhere`)
    for (const n of f.nodes) if (n.type === 'decision' && (next.get(n.id)?.length ?? 0) < 2) out.push(`${f.id}: the decision "${shown(n.label)}" (${n.id}) needs at least two ways out`)
    const seen = new Set(starts.map((n) => n.id))
    const queue = [...seen]
    while (queue.length) for (const to of next.get(queue.shift()!) ?? []) if (!seen.has(to)) (seen.add(to), queue.push(to))
    if (starts.length) for (const n of f.nodes) if (!seen.has(n.id)) out.push(`${f.id}: "${shown(n.label)}" (${n.id}) cannot be reached from the start`)
  }
  for (const q of m.questions) if (q.answer && !shown(q.answer).trim()) out.push(`${q.id}: the answer is empty`)
  for (const e of m.entities) if (!e.attributes.length) out.push(`${e.id}: the entity has no attributes`)
  for (const sm of m.stateMachines) {
    if (!sm.states.length) out.push(`${sm.id}: the lifecycle has no states`)
    else if (!sm.initial) out.push(`${sm.id}: the lifecycle has no initial state`)
    else {
      const next = new Map<string, string[]>()
      for (const t of sm.transitions) next.set(t.from, [...(next.get(t.from) ?? []), t.to])
      const seen = new Set([sm.initial])
      const queue = [sm.initial]
      while (queue.length) for (const to of next.get(queue.shift()!) ?? []) if (!seen.has(to)) (seen.add(to), queue.push(to))
      for (const s of sm.states) if (!seen.has(s.id)) out.push(`${sm.id}: the state "${shown(s.label)}" (${s.id}) cannot be reached from the initial state`)
    }
  }
  for (const s of m.screens) if (!s.stories.length) out.push(`${s.id}: the screen shows no story`)
  return out
}

export type WsCompleteness = { key: 'criteria' | 'map' | 'drawn' | 'answered'; done: number; total: number }[]

/** The small bars over the model: stories with criteria, on the map, drawn in a flow or use case; questions answered. */
export function completeness(m: WorkspaceModel): WsCompleteness {
  const drawn = new Set([...m.flows.flatMap((f) => f.stories), ...m.useCases.flatMap((u) => u.stories), ...m.rules.flatMap((r) => r.stories), ...m.screens.flatMap((s) => s.stories)])
  const n = m.stories.length
  return [
    { key: 'criteria', done: m.stories.filter((s) => s.ac.length > 0).length, total: n },
    { key: 'map', done: m.stories.filter((s) => s.activity && (s.slice || !m.slices.length)).length, total: n },
    { key: 'drawn', done: m.stories.filter((s) => drawn.has(s.id)).length, total: n },
    { key: 'answered', done: m.questions.filter((q) => q.answer && shown(q.answer).trim()).length, total: m.questions.length },
  ]
}

export const openQuestions = (m: WorkspaceModel): WsQuestion[] => m.questions.filter((q) => !q.answer || !shown(q.answer).trim())

// ---------------------------------------------------------------------------------------------------------------
// Seeding version 1 from the draft and the requester's answers (D13)

/** Version 1: the stories, out of scope and questions of the AI draft (its form fields) and the requester's answers. */
export function seedModel(input: { requirements?: RequirementsData | null; answers?: QuestionsData | null }): WorkspaceModel {
  const m = emptyModel()
  const t = (s: string): WsText => ({ team: redactSecretsInProse(s), en: null })
  const req = input.requirements
  for (const s of (req?.stories ?? []).slice(0, WS_LIMITS.stories)) {
    const sid = nextId(m, 'story')
    const num = sid.replace(/^US-/, '')
    m.stories.push(
      WsStory.parse({
        id: sid,
        title: t((s.want || s.role || sid).slice(0, 300)),
        role: t(s.role),
        want: t(s.want),
        so: t(s.so),
        ac: s.ac.filter((c) => c.text.trim()).slice(0, WS_LIMITS.criteria).map((c, i) => ({ id: `AC-${num}.${i + 1}`, text: t(c.text) })),
      }),
    )
  }
  for (const o of (req?.outOfScope ?? []).filter((x) => x.trim()).slice(0, WS_LIMITS.outOfScope)) m.outOfScope.push({ id: nextId(m, 'outOfScope'), title: t(o), detail: null })
  const answers = input.answers?.answers ?? []
  const asked = [...(req?.openQuestions ?? []).filter((x) => x.trim()), ...answers.map((a) => a.question).filter((q) => !(req?.openQuestions ?? []).includes(q))]
  for (const q of asked.slice(0, WS_LIMITS.questions)) {
    const a = answers.find((x) => x.question === q)
    const answer = a ? answerText(a) : ''
    m.questions.push(WsQuestion.parse({ id: nextId(m, 'question'), title: t(q.slice(0, 1000)), answer: answer ? t(answer) : null }))
  }
  return WorkspaceModel.parse(m)
}

/** What the model keeps of a requester's answer. */
export const answerText = (a: { answer: string; teamDecides: boolean }): string => (a.teamDecides ? 'ผู้ขอให้ทีมตัดสิน (the requester leaves it to the team)' : a.answer.trim())

/**
 * The requester's answers (the questions task) the model does not have yet, as operations: a question of the model
 * with the same wording gets the answer; a question the model never had comes in with its answer.
 */
export function answerOps(m: WorkspaceModel, answers: QuestionsData | null | undefined): WsOp[] {
  const ops: WsOp[] = []
  let room = WS_LIMITS.questions - m.questions.length
  for (const a of answers?.answers ?? []) {
    const text = answerText(a)
    if (!text) continue
    // The model's texts are masked (`redactSecretsInProse`): compare masked with masked.
    const q = m.questions.find((x) => shown(x.title).trim() === redactSecretsInProse(a.question).trim())
    if (q) {
      if (shown(q.answer).trim() !== redactSecretsInProse(text).trim()) ops.push({ op: 'update', id: q.id, fields: { answer: text.slice(0, 2000) } })
    } else if (room-- > 0) {
      ops.push({ op: 'add', kind: 'question', fields: { title: a.question.slice(0, 1000), answer: text.slice(0, 2000) } })
    }
  }
  return ops.slice(0, WS_OPS_MAX)
}

// ---------------------------------------------------------------------------------------------------------------
// The hand-off (§9.2): today's requirements form, from the model

export function toRequirementsData(m: WorkspaceModel): RequirementsData {
  return {
    view: 'requirements',
    version: 1,
    stories: m.stories.slice(0, 50).map((s) => ({
      id: s.id,
      role: shown(s.role).slice(0, 1000),
      want: (shown(s.want) || shown(s.title)).slice(0, 2000),
      so: shown(s.so).slice(0, 2000),
      ac: s.ac.slice(0, 30).map((c) => ({ id: c.id, text: shown(c.text).slice(0, 2000) })),
    })),
    outOfScope: m.outOfScope.slice(0, 50).map((o) => shown(o.title).slice(0, 1000)),
    openQuestions: openQuestions(m).slice(0, 50).map((q) => shown(q.title).slice(0, 2000)),
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Mermaid, generated by code (D3)

/**
 * A label safe inside a quoted Mermaid label: no quote that ends it, no markup, line break, entity code or `%%` (a
 * directive Mermaid reads anywhere).
 *
 * 1.95.1: with `htmlLabels: false` Mermaid 12 draws an entity code (`#quot;`, `#35;`) in a flowchart, ER or state
 * label as its literal text (`&quot;`), and the document's source showed it too. So no entity code is written: a
 * straight quote becomes a curly one (“…”), the `#` of something that reads as an entity code (`#quot;`) and a run of
 * `%` become their full-width forms. `&`, `<` and `>` stay HTML entities, which Mermaid draws as the character (a bare
 * `<b>` would be taken as markup).
 */
export function mermaidLabel(s: string, max = 80): string {
  const one = s.replace(/\s+/g, ' ').trim()
  const cut = one.length > max ? `${one.slice(0, max - 1)}…` : one
  let open = true
  return cut
    .replace(/&/g, '&amp;')
    .replace(/#(?=[\p{L}\p{N}_]+;)/gu, '＃')
    .replace(/%{2,}/g, (m) => '％'.repeat(m.length))
    .replace(/"/g, () => ((open = !open) ? '”' : '“'))
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[`|]/g, ' ')
}

const mid = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_')
/**
 * New / changed nodes (1.94.1): the node keeps the soft-blue fill and dark text; only its outline is marked, green and
 * solid when new, amber and dashed when changed (so the mark is not colour alone).
 */
const DIFF_CLASSES = [
  'classDef added fill:#E8F0FB,stroke:#2F8A4F,stroke-width:3px,color:#1A2433',
  'classDef changed fill:#E8F0FB,stroke:#B07800,stroke-width:3px,stroke-dasharray:5 3,color:#1A2433',
]

/** Lane fills (1.94.1): blue, dark blue and gray tints, dark text on each; the actor's name in the label tells the lane. */
const LANE_COLOURS = [
  '#E8F0FB,stroke:#1F5FBF,color:#1A2433',
  '#EEF1F5,stroke:#5B6B82,color:#1A2433',
  '#D6E4F7,stroke:#184C99,color:#1A2433',
  '#FFFFFF,stroke:#8A95A5,stroke-dasharray:4 3,color:#1A2433',
  '#DDE3EC,stroke:#0B2545,color:#1A2433',
  '#FFFFFF,stroke:#1F5FBF,stroke-dasharray:4 3,color:#1A2433',
]

/**
 * A flow as a Mermaid flowchart, top down. Lanes (who does a step) are told by colour and by the actor's name before
 * the step (Mermaid's subgraphs scatter a flow that crosses lanes); changed nodes coloured when `changes` is given.
 */
export function flowMermaid(m: WorkspaceModel, flowId: string, changes?: Map<string, WsChange>, lang: 'team' | 'en' = 'team'): string {
  const f = m.flows.find((x) => x.id === flowId)
  if (!f) return ''
  const label = (t: WsText) => mermaidLabel(lang === 'en' ? forAi(t) : shown(t))
  const lanes = [...new Set(f.nodes.map((n) => n.lane).filter((l): l is string => !!l && m.actors.some((a) => a.id === l)))]
  const laned = lanes.length > 1
  const node = (n: WsFlowNode) => {
    const actor = laned && n.lane ? m.actors.find((a) => a.id === n.lane) : null
    const l = actor ? mermaidLabel(`${lang === 'en' ? forAi(actor.title) : shown(actor.title)}: ${lang === 'en' ? forAi(n.label) : shown(n.label)}`, 100) : label(n.label)
    const name = `n_${mid(n.id)}`
    const cls = actor ? `:::lane${lanes.indexOf(actor.id)}` : ''
    if (n.type === 'start' || n.type === 'end') return `${name}(["${l}"])${cls}`
    if (n.type === 'decision') return `${name}{"${l}"}${cls}`
    return `${name}["${l}"]${cls}`
  }
  const lines = ['flowchart TD']
  if (laned) lines.push(...lanes.map((_, i) => `  classDef lane${i} fill:${LANE_COLOURS[i % LANE_COLOURS.length]}`))
  for (const n of f.nodes) lines.push(`  ${node(n)}`)
  for (const e of f.edges) lines.push(`  n_${mid(e.from)} -->${e.label && shown(e.label).trim() ? `|"${label(e.label)}"|` : ''} n_${mid(e.to)}`)
  if (changes?.get(f.id) === 'added') lines.push(...DIFF_CLASSES, ...f.nodes.map((n) => `  class n_${mid(n.id)} added`))
  else if (changes?.get(f.id) === 'changed') lines.push(...DIFF_CLASSES)
  return lines.join('\n')
}

/** The use cases as a Mermaid flowchart: actors on the left, the system's use cases inside its box. */
export function useCaseMermaid(m: WorkspaceModel, changes?: Map<string, WsChange>, systemName = 'System', lang: 'team' | 'en' = 'team'): string {
  if (!m.useCases.length) return ''
  const label = (t: WsText) => mermaidLabel(lang === 'en' ? forAi(t) : shown(t))
  const used = new Set(m.useCases.flatMap((u) => u.actors))
  const lines = ['flowchart LR', '  classDef actor fill:#FFFFFF,stroke:#0B2545,color:#0B2545', '  classDef uc fill:#E8F0FB,stroke:#1F5FBF,color:#1A2433', ...DIFF_CLASSES]
  for (const a of m.actors.filter((x) => used.has(x.id))) lines.push(`  a_${mid(a.id)}["${a.system ? '⚙' : '👤'} ${label(a.title)}"]:::actor`)
  lines.push(`  subgraph sys["${mermaidLabel(systemName)}"]`)
  for (const u of m.useCases) lines.push(`    u_${mid(u.id)}(["${label(u.title)}"]):::uc`)
  lines.push('  end')
  for (const u of m.useCases) for (const a of u.actors) lines.push(`  a_${mid(a)} --- u_${mid(u.id)}`)
  for (const [elementId, c] of changes ?? []) {
    const k = kindOfId(elementId)
    if (c === 'removed' || (k !== 'useCase' && k !== 'actor')) continue
    if (k === 'actor' && !used.has(elementId)) continue
    lines.push(`  class ${k === 'actor' ? 'a' : 'u'}_${mid(elementId)} ${c}`)
  }
  return lines.join('\n')
}

/**
 * Text for a place in Mermaid that is not quoted (a state transition's event, after the colon): letters, digits,
 * spaces and plain punctuation only; anything that could end the statement, open a label, link or comment becomes a
 * space (1.93.0).
 */
export function mermaidPlain(s: string, max = 60): string {
  const one = s.replace(/[^\p{L}\p{M}\p{N} .,()+?!'/-]/gu, ' ').replace(/-{2,}/g, '-').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

const ER_CARD: Record<(typeof CARDINALITIES)[number], string> = { 'one-one': '||--||', 'one-many': '||--o{', 'many-one': '}o--||', 'many-many': '}o--o{' }

/**
 * The entities as a Mermaid ER diagram (1.93.0, §5.2): each entity by its id with its name as the label, its
 * attributes (code names, a type, the key mark for a required one, the meaning as the comment) and its relations.
 * New and changed entities coloured when `changes` is given.
 */
export function erMermaid(m: WorkspaceModel, changes?: Map<string, WsChange>, lang: 'team' | 'en' = 'team'): string {
  if (!m.entities.length) return ''
  const text = (t: WsText | null) => (t ? (lang === 'en' ? forAi(t) : shown(t)) : '')
  const ids = new Set(m.entities.map((e) => e.id))
  const lines = ['erDiagram']
  for (const e of m.entities) {
    lines.push(`  ${mid(e.id)}["${mermaidLabel(text(e.title), 60)}"] {`)
    for (const a of e.attributes) {
      // A required attribute is marked with a star before its meaning.
      const note = [a.required ? '*' : '', text(a.label)].filter(Boolean).join(' ')
      lines.push(`    ${a.type} ${a.name}${note ? ` "${mermaidLabel(note, 60)}"` : ''}`)
    }
    lines.push('  }')
  }
  for (const e of m.entities) for (const r of e.relations) if (ids.has(r.to)) lines.push(`  ${mid(e.id)} ${ER_CARD[r.card]} ${mid(r.to)} : "${mermaidLabel(text(r.label), 40)}"`)
  const marked = [...(changes ?? [])].filter(([elementId, c]) => c !== 'removed' && ids.has(elementId))
  if (marked.length) {
    lines.push(...DIFF_CLASSES.map((x) => `  ${x}`))
    for (const [elementId, c] of marked) lines.push(`  class ${mid(elementId)} ${c}`)
  }
  return lines.join('\n')
}

/** A lifecycle as a Mermaid state diagram (1.93.0): states by their short ids with their labels, the events on the arrows. */
export function stateMermaid(m: WorkspaceModel, smId: string, changes?: Map<string, WsChange>, lang: 'team' | 'en' = 'team'): string {
  const sm = m.stateMachines.find((x) => x.id === smId)
  if (!sm || !sm.states.length) return ''
  const text = (t: WsText | null) => (t ? (lang === 'en' ? forAi(t) : shown(t)) : '')
  const name = (stateId: string) => `st_${mid(stateId)}`
  const known = new Set(sm.states.map((x) => x.id))
  const lines = ['stateDiagram-v2']
  for (const st of sm.states) lines.push(`  state "${mermaidLabel(text(st.label), 60)}" as ${name(st.id)}`)
  if (sm.initial && known.has(sm.initial)) lines.push(`  [*] --> ${name(sm.initial)}`)
  for (const t of sm.transitions) {
    if (!known.has(t.from) || !known.has(t.to)) continue
    const ev = mermaidPlain(text(t.event))
    lines.push(`  ${name(t.from)} --> ${name(t.to)}${ev ? ` : ${ev}${t.rule ? ` (${mid(t.rule).replace('_', '-')})` : ''}` : t.rule ? ` : ${mid(t.rule).replace('_', '-')}` : ''}`)
  }
  for (const f of sm.finals) if (known.has(f)) lines.push(`  ${name(f)} --> [*]`)
  const c = changes?.get(sm.id)
  if (c === 'added' || c === 'changed') {
    lines.push(...DIFF_CLASSES.map((x) => `  ${x}`))
    if (c === 'added') lines.push(...sm.states.map((st) => `  class ${name(st.id)} added`))
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------------------------
// The SRS, by template from an agreed version (D12)

export type SrsOptions = {
  lang: 'th' | 'en'
  title: string
  versionN: number
  agreedAt: string | null
  /** The AI's short introduction (purpose and background), when it wrote one. */
  intro?: string | null
  systemName?: string
  /** 1.116.4: the mock page of each screen of this version (core picks the rounds); a screen not listed has none. */
  pages?: SrsScreenPage[]
}

/** The round of a screen's mock page a document shows, and the state it is shown in (the page's first). */
export type SrsScreenPage = { key: string; roundId: string; round: number; state: string | null }

const H = {
  th: {
    title: 'ข้อกำหนดความต้องการซอฟต์แวร์',
    meta: (n: number, at: string | null) => `ข้อกำหนดฉบับ ${n}${at ? ` · ยืนยันเมื่อ ${at.slice(0, 10)}` : ' · ร่าง (ยังไม่ยืนยัน)'}`,
    intro: 'บทนำและเป้าหมาย',
    actors: 'ผู้ใช้และกรณีใช้งาน',
    reqs: 'ความต้องการ',
    unsliced: 'ยังไม่ได้จัดรุ่น',
    asA: 'ในฐานะ',
    want: 'ฉันต้องการ',
    so: 'เพื่อ',
    priority: 'ความสำคัญ',
    rules: 'กฎทางธุรกิจ',
    flows: 'ลำดับงาน (flow)',
    nfr: 'ความต้องการด้านคุณภาพ',
    out: 'สิ่งที่ไม่อยู่ในขอบเขต',
    open: 'เรื่องที่ยังเปิดอยู่',
    answered: 'คำถามที่ตอบแล้ว',
    glossary: 'คำศัพท์',
    none: 'ไม่มี',
    stories: 'stories',
    data: 'ข้อมูล',
    lifecycles: 'วงจรสถานะ',
    screens: 'หน้าจอ',
    attribute: 'ข้อมูล',
    meaning: 'ความหมาย',
    example: 'ตัวอย่าง (สมมุติ)',
    required: 'ต้องมี',
    owner: 'ผู้ดูแลข้อมูล',
    shows: 'แสดง',
    states: 'สถานะของหน้าจอ',
    screen: 'หน้าจอ',
    name: 'ชื่อ',
    mock: 'ภาพหน้าจอจำลอง',
    mockAt: (id: string) => `อยู่กับ ${id}`,
    mockHere: 'อยู่ในหัวข้อนี้',
    mockNone: 'ยังไม่มีภาพ',
    mockState: 'สถานะที่แสดง',
    round: (n: number) => `ภาพรอบที่ ${n}`,
  },
  en: {
    title: 'Software requirements specification',
    meta: (n: number, at: string | null) => `Requirements version ${n}${at ? ` · agreed ${at.slice(0, 10)}` : ' · draft (not agreed)'}`,
    intro: 'Introduction and goals',
    actors: 'Users and use cases',
    reqs: 'Requirements',
    unsliced: 'Not in a release yet',
    asA: 'As',
    want: 'I want',
    so: 'so that',
    priority: 'Priority',
    rules: 'Business rules',
    flows: 'Flows',
    nfr: 'Quality requirements',
    out: 'Out of scope',
    open: 'Open questions',
    answered: 'Answered questions',
    glossary: 'Glossary',
    none: 'None',
    stories: 'stories',
    data: 'Data',
    lifecycles: 'Lifecycles',
    screens: 'Screens',
    attribute: 'Attribute',
    meaning: 'Meaning',
    example: 'Example (made up)',
    required: 'Required',
    owner: 'Owner',
    shows: 'Shows',
    states: 'Screen states',
    screen: 'Screen',
    name: 'Name',
    mock: 'Mock screen',
    mockAt: (id: string) => `with ${id}`,
    mockHere: 'in this section',
    mockNone: 'no picture yet',
    mockState: 'State shown',
    round: (n: number) => `Picture round ${n}`,
  },
}

/**
 * Model text as SRS Markdown that cannot be code, a diagram or a link (security reviews of #176, B1 and L-6): the
 * characters that open code (backticks, tildes) or a link (brackets, angle brackets) or escape them are escaped, and
 * so are the dots and colons of anything shaped like a web address, so Markdown's linkify finds no link. Escapes
 * render as the plain character, so the text reads the same.
 */
function srsEscape(line: string): string {
  return line
    .replace(/[\\`~[\]<>]/g, (c) => `\\${c}`)
    // Prose, never a heading (1.100.0 re-review RL3): a leading # (an ATX heading, a section break in the design review)
    // and a line of only = or - (a setext heading under the line before it) are escaped.
    .replace(/^(\s*)#/, '$1\\#')
    .replace(/^(\s*)([=-])(\2*\s*)$/, '$1\\$2$3')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+|\b(?:[\p{L}\p{N}_-]+\.)+[a-z]{2,}\b\S*|\b[^\s@]+@[^\s@]+\.[a-z]{2,}\b/giu, (url) => url.replace(/[.:@]/g, (c) => `\\${c}`))
}

/** Model text in the SRS on one line (a title, a criterion, an answer): see `srsEscape`. */
export function srsInline(s: string): string {
  return srsEscape(s.replace(/\s+/g, ' ').trim())
}
/**
 * A title without a leading copy of its element's id (1.95.1): the document writes the id before the title, and an AI
 * that also put it in the title (`FL-1 Flow หลัก`) gave `FL-1 FL-1 Flow หลัก`. `FL-1` never strips `FL-10`; a title
 * that is only the id stays.
 */
export function withoutId(id: string, text: string): string {
  const t = text.trimStart()
  if (!id || t.slice(0, id.length).toUpperCase() !== id.toUpperCase()) return text
  const rest = t.slice(id.length)
  if (rest && !/^[\s:.)\]–—-]/.test(rest)) return text
  const out = rest.replace(/^[\s:.)\]–—-]+/, '')
  return out.trim() ? out : text
}

/** As `srsInline`, keeping the line breaks (the introduction, a flow's detail). */
export function srsBlock(s: string): string {
  return s
    .split(/\r\n?|\n/)
    .map((l) => srsEscape(l.trim()))
    .join('\n')
    .trim()
}

/**
 * A workspace document carries no machine note (1.100.0 re-review 2, RRM1): every `<!--` and `-->` that model text
 * brings in gets a zero-width space, so no reader can take one as a note's start or end (the portal strips
 * `<!--meta …-->`, and an escaped `\\<!--meta` in prose closed by a `-->` in an example would remove the text between).
 * A diagram keeps its `-->` arrows: only `<!--` is broken there. HTML also ends a comment at `--!>` (1.100.2, re-review 3
 * RRRL2), broken the same way. The portal puts the marks back when a reader copies the text (`withNoteMarks`).
 */
export function noNoteMarks(s: string, part: 'md' | 'mermaid' = 'md'): string {
  const out = s.replace(/<!--/g, '<!-\u200b-')
  return part === 'md' ? out.replace(/--(!?)>/g, '-\u200b-$1>') : out
}

/**
 * The text as the model wrote it (1.100.2, re-review 3 RRRL1): the zero-width space `noNoteMarks` put into `<!--`,
 * `-->` and `--!>` taken out again, so code copied from a document is the code shown (`while (i-->0)`, an XML comment).
 * Only those three marks change: a zero-width space anywhere else (a Thai word break) stays.
 */
export function withNoteMarks(s: string): string {
  return s.replace(/<!-\u200b-/g, '<!--').replace(/-\u200b-(!?)>/g, '--$1>')
}

/** Whether a text holds a mark `noNoteMarks` breaks (the document then says so under the example). */
export const hasNoteMarks = (s: string): boolean => /<!--|--!?>/.test(s)

/**
 * The SRS cut at its pictures: Markdown, Mermaid made by code from the model (the only diagrams drawn), and the mock
 * page of a screen (1.116.4: the round to show; `alt` is its id and name as Markdown).
 */
export type SrsPart = { kind: 'md'; text: string } | { kind: 'mermaid'; code: string } | { kind: 'screen'; key: string; roundId: string; alt: string }

/**
 * A mock screen's place in a document's Markdown (1.116.4): an image whose address is `yoda-screen:S-1`, alone on its
 * line. The page itself never goes into the text (it is kept, read by runners and the AI, and has a length limit): the
 * portal draws the picture there, and the download puts the picture in. Model text cannot make one (`srsEscape`
 * escapes the brackets), and one that names a screen the document does not list stays text.
 */
export const SCREEN_MARK = /^!\[((?:\\.|[^\]\\])*)\]\(yoda-screen:(S-\d{1,4})\)$/
const screenMark = (key: string, alt: string) => `![${alt}](yoda-screen:${key})`

/** A part as Markdown (the whole document is its parts joined by line breaks). */
export function partMarkdown(p: SrsPart): string {
  if (p.kind === 'md') return p.text
  return p.kind === 'screen' ? screenMark(p.key, p.alt) : ['```mermaid', p.code, '```'].join('\n')
}

/**
 * The document's Markdown with its mock screens as pictures (the download): `images` by screen id, as `data:` addresses
 * written once at the end, so the text stays readable. A screen without a picture keeps its name as text.
 */
export function withScreenImages(markdown: string, images: ReadonlyMap<string, string>): string {
  const used = new Set<string>()
  const lines = markdown.split('\n').map((line) => {
    const m = SCREEN_MARK.exec(line)
    if (!m) return line
    if (!images.get(m[2]!)) return m[1]!
    used.add(m[2]!)
    return `![${m[1]}][${m[2]}]`
  })
  if (!used.size) return lines.join('\n')
  return `${lines.join('\n').trimEnd()}\n\n${[...used].map((k) => `[${k}]: ${images.get(k)}`).join('\n')}\n`
}

/** The SRS as parts (the preview draws only these diagrams; nothing in the Markdown is taken as one). */
export function srsParts(m: WorkspaceModel, o: SrsOptions): SrsPart[] {
  const sh = (t: WsText | null | undefined, id?: string) => (t ? srsInline(id ? withoutId(id, shown(t)) : shown(t)) : '')
  const h = H[o.lang]
  // Sections are numbered as they come: data, lifecycles and screens (1.93.0) only when the model has them.
  let section = 0
  const sec = (title: string) => `## ${++section}. ${title}`
  const out: (string | { mermaid: string } | Extract<SrsPart, { kind: 'screen' }>)[] = [`# ${h.title}: ${srsInline(o.title)}`, '', `_${h.meta(o.versionN, o.agreedAt)}_`, '', sec(h.intro), '']
  if (o.intro?.trim()) out.push(srsBlock(o.intro), '')
  for (const g of m.goals) out.push(`- **${g.id}** ${sh(g.title, g.id)}${g.detail ? ` — ${sh(g.detail)}` : ''}`)
  if (m.goals.length) out.push('')
  out.push(sec(h.actors), '')
  for (const a of m.actors) out.push(`- **${sh(a.title)}**${a.detail ? `: ${sh(a.detail)}` : ''}`)
  if (m.actors.length) out.push('')
  const uc = useCaseMermaid(m, undefined, o.systemName ?? o.title)
  if (uc) out.push({ mermaid: uc }, '')
  for (const u of m.useCases) out.push(`- **${u.id}** ${sh(u.title, u.id)}${u.stories.length ? ` (${u.stories.join(', ')})` : ''}`)
  if (m.useCases.length) out.push('')
  out.push(sec(h.reqs), '')
  const groups: { title: string; stories: WsStory[] }[] = [
    ...m.slices.map((sl) => ({ title: sh(sl.title), stories: m.stories.filter((s) => s.slice === sl.id) })),
    { title: m.slices.length ? h.unsliced : '', stories: m.stories.filter((s) => !s.slice || !m.slices.some((x) => x.id === s.slice)) },
  ].filter((g) => g.stories.length)
  // 1.116.4: a screen's picture goes with the first story it shows (in the document's order); the other stories name it.
  const pageOf = new Map((o.pages ?? []).map((p) => [p.key, p]))
  const order = groups.flatMap((g) => g.stories.map((s) => s.id))
  const home = new Map(m.screens.map((sc) => [sc.id, pageOf.has(sc.id) ? (order.find((id) => sc.stories.includes(id)) ?? null) : null]))
  const picture = (sc: WsScreen) => {
    const p = pageOf.get(sc.id)!
    const name = `${sc.id} ${sh(sc.title, sc.id)}`.trim()
    const detail = sc.detail ? shown(sc.detail).replace(/\s+/g, ' ').trim() : ''
    const summary = detail ? srsInline(detail.length > 160 ? `${detail.slice(0, 159)}…` : detail) : sc.stories.length ? `${h.shows}: ${sc.stories.join(', ')}` : h.mock
    const caption = [summary, p.state && `${h.mockState}: ${srsInline(p.state)}`, h.round(p.round)].filter(Boolean)
    out.push(home.get(sc.id) ? `**${h.screen} ${name}**` : `### ${name}`, '', { kind: 'screen', key: sc.id, roundId: p.roundId, alt: name }, '', caption.join(' · '), '')
  }
  for (const g of groups) {
    if (g.title) out.push(`### ${g.title}`, '')
    for (const s of g.stories) {
      const sentence = [sh(s.role) && `${h.asA} ${sh(s.role)}`, sh(s.want) && `${h.want} ${sh(s.want)}`, sh(s.so) && `${h.so} ${sh(s.so)}`].filter(Boolean).join(' ')
      out.push(`**${s.id} ${sh(s.title, s.id)}** · ${h.priority}: ${s.priority.toUpperCase()}`, '')
      if (sentence) out.push(sentence, '')
      for (const c of s.ac) out.push(`- ${c.id} ${sh(c.text, c.id)}`)
      out.push('')
      const mine = m.screens.filter((sc) => pageOf.has(sc.id) && sc.stories.includes(s.id))
      for (const sc of mine) if (home.get(sc.id) === s.id) picture(sc)
      const elsewhere = mine.filter((sc) => home.get(sc.id) !== s.id)
      if (elsewhere.length) out.push(`${h.screens}: ${elsewhere.map((sc) => `${sc.id} ${sh(sc.title, sc.id)} (${h.mockAt(home.get(sc.id)!)})`).join(', ')}`, '')
    }
  }
  out.push(sec(h.rules), '')
  if (!m.rules.length) out.push(h.none, '')
  for (const r of m.rules) out.push(`- **${r.id}** ${sh(r.title, r.id)}${r.stories.length ? ` (${r.stories.join(', ')})` : ''}`)
  if (m.rules.length) out.push('')
  out.push(sec(h.flows), '')
  if (!m.flows.length) out.push(h.none, '')
  for (const f of m.flows) {
    out.push(`### ${f.id} ${sh(f.title, f.id)}`, '')
    if (f.detail) out.push(srsBlock(shown(f.detail)), '')
    out.push({ mermaid: flowMermaid(m, f.id) }, '')
  }
  if (m.entities.length) {
    out.push(sec(h.data), '')
    out.push({ mermaid: erMermaid(m) }, '')
    for (const e of m.entities) {
      out.push(`### ${e.id} ${sh(e.title, e.id)}`, '')
      if (e.detail) out.push(srsBlock(shown(e.detail)), '')
      const owner = e.owner ? m.actors.find((a) => a.id === e.owner) : null
      if (owner) out.push(`${h.owner}: ${sh(owner.title)}`, '')
      if (e.attributes.length) {
        out.push(`| ${h.attribute} | ${h.meaning} | ${h.required} | ${h.example} |`, '| --- | --- | --- | --- |')
        // Table cells: the escape covers code and links; a pipe would end the cell.
        const cell = (x: string) => srsInline(x).replace(/\|/g, '\\|')
        for (const a of e.attributes) out.push(`| ${a.name} (${a.type}) | ${cell(shown(a.label))} | ${a.required ? '✓' : ''} | ${cell(a.example ?? '')} |`)
        out.push('')
      }
    }
  }
  if (m.stateMachines.some((x) => x.states.length)) {
    out.push(sec(h.lifecycles), '')
    for (const sm of m.stateMachines.filter((x) => x.states.length)) {
      out.push(`### ${sm.id} ${sh(sm.title, sm.id)}`, '')
      if (sm.detail) out.push(srsBlock(shown(sm.detail)), '')
      out.push({ mermaid: stateMermaid(m, sm.id) }, '')
    }
  }
  if (m.screens.length) {
    out.push(sec(h.screens), '')
    if (o.pages) {
      const cell = (text: string) => text.replace(/\|/g, '\\|')
      out.push(`| ${h.screen} | ${h.name} | ${h.shows} | ${h.mock} | ${h.states} |`, '| --- | --- | --- | --- | --- |')
      for (const sc of m.screens) {
        const at = home.get(sc.id)
        const where = !pageOf.has(sc.id) ? h.mockNone : at ? h.mockAt(at) : h.mockHere
        out.push(`| ${sc.id} | ${cell(sh(sc.title, sc.id))} | ${sc.stories.join(', ')} | ${where} | ${sc.states.map((x) => cell(sh(x.label))).join(' · ')} |`)
      }
      out.push('')
    }
    for (const sc of m.screens) {
      const here = pageOf.has(sc.id) && !home.get(sc.id)
      if (here) picture(sc)
      // The table and caption already carry the short description. Keep longer, multi-line and text-only details.
      if (o.pages && (!sc.detail || (pageOf.has(sc.id) && shown(sc.detail).length <= 160 && !shown(sc.detail).includes('\n')))) continue
      if (!here) out.push(`### ${sc.id} ${sh(sc.title, sc.id)}`, '')
      if (sc.detail) out.push(srsBlock(shown(sc.detail)), '')
      if (o.pages) continue
      if (sc.stories.length) out.push(`${h.shows}: ${sc.stories.join(', ')}`, '')
      if (sc.states.length) out.push(`${h.states}: ${sc.states.map((x) => sh(x.label)).join(' · ')}`, '')
    }
  }
  out.push(sec(h.nfr), '')
  if (!m.nfrs.length) out.push(h.none, '')
  for (const n of m.nfrs) out.push(`- **${n.id}** (${n.category}) ${sh(n.title, n.id)}${n.detail ? ` — ${sh(n.detail)}` : ''}`)
  if (m.nfrs.length) out.push('')
  out.push(sec(h.out), '')
  if (!m.outOfScope.length) out.push(h.none, '')
  for (const x of m.outOfScope) out.push(`- ${sh(x.title)}`)
  if (m.outOfScope.length) out.push('')
  out.push(sec(h.open), '')
  const open = openQuestions(m)
  if (!open.length) out.push(h.none, '')
  for (const q of open) out.push(`- **${q.id}** ${sh(q.title, q.id)}`)
  if (open.length) out.push('')
  const answered = m.questions.filter((q) => !open.includes(q))
  if (answered.length) {
    out.push(`### ${h.answered}`, '')
    for (const q of answered) out.push(`- **${q.id}** ${sh(q.title, q.id)} → ${sh(q.answer)}`)
    out.push('')
  }
  if (m.terms.length) {
    out.push(sec(h.glossary), '')
    for (const t of m.terms) out.push(`- **${sh(t.title)}**: ${sh(t.detail)}`)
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

/** The SRS as Markdown, in the team language, with Mermaid diagrams. Every requirement comes from the model. */
export function srsMarkdown(m: WorkspaceModel, o: SrsOptions): string {
  return (
    srsParts(m, o)
      .map(partMarkdown)
      .join('\n')
      .trimEnd() + '\n'
  )
}

/** The checks before generating (§4.5). */
export type SrsCheck = { key: 'agreed' | 'criteria' | 'drawn' | 'screens' | 'questions'; ok: boolean; count: number; total: number }

/** `pages` (1.116.4): the mock pages the document shows; with them, the screens that have one are counted. */
export function srsChecks(m: WorkspaceModel, agreed: boolean, pages?: SrsScreenPage[]): SrsCheck[] {
  const drawnScreens = m.screens.filter((s) => pages?.some((p) => p.key === s.id)).length
  const c = completeness(m)
  const get = (k: WsCompleteness[number]['key']) => c.find((x) => x.key === k)!
  const open = openQuestions(m).length
  return [
    { key: 'agreed', ok: agreed, count: agreed ? 1 : 0, total: 1 },
    { key: 'criteria', ok: get('criteria').done === get('criteria').total, count: get('criteria').done, total: get('criteria').total },
    { key: 'drawn', ok: get('drawn').done === get('drawn').total, count: get('drawn').done, total: get('drawn').total },
    ...(pages && m.screens.length ? [{ key: 'screens' as const, ok: drawnScreens === m.screens.length, count: drawnScreens, total: m.screens.length }] : []),
    { key: 'questions', ok: open === 0, count: open, total: m.questions.length },
  ]
}

/** Ids the AI's prose mentions that the model does not have (it may not add a requirement in prose, §9.1). */
export function unknownIdsIn(text: string, m: WorkspaceModel): string[] {
  const known = new Set(allElements(m).flatMap(({ el }) => [el.id, ...('ac' in el ? (el as WsStory).ac.map((c) => c.id) : [])]))
  const found = [...text.matchAll(/\b(?:G|A|F|US|BR|UC|FL|NFR|Q|OS|T|ACT|SL|AC|E|SM|S|C|SEQ|TB|API|ADR|R|IM)-\d+(?:\.\d+)?\b/g)].map((x) => x[0])
  return [...new Set(found.filter((x) => !known.has(x)))]
}

// ---------------------------------------------------------------------------------------------------------------
// API shapes

export const WORKSPACE_KINDS = ['requirements', 'design'] as const
export const WorkspaceKind = z.enum(WORKSPACE_KINDS)
export type WorkspaceKind = z.infer<typeof WorkspaceKind>

/** AI turns a workspace may take a day, and a person across all workspaces (D14). */
export const WORKSPACE_DAILY_TURNS = 60
export const WORKSPACE_PERSON_DAILY_TURNS = 120
/** Edits by the same person within this long fold into one version (§3.1). */
export const WORKSPACE_FOLD_MS = 60_000

/** Versions a workspace keeps (each change is one; at the cap a change is refused: hand in or split the item). */
export const WORKSPACE_VERSIONS_MAX = 500
/** The largest model a version may hold (its JSON, bytes). */
export const WORKSPACE_MODEL_MAX_BYTES = 512 * 1024

/**
 * Where a version came from: `answers` is the requester's answers brought in (§13 phase 1); `alternative` an alternative
 * made the main line (1.94.0); `draft` the AI's first draft in a workspace (1.94.0, a design's too since 1.117.8). 1.93.0:
 * `rebase` moves a design onto a newer agreed requirement version.
 */
export const WsVersionSource = z.enum(['seed', 'chat', 'edit', 'restore', 'answers', 'rebase', 'alternative', 'draft'])
export type WsVersionSource = z.infer<typeof WsVersionSource>

export const WorkspaceVersionSummary = z.object({
  n: z.number().int(),
  summary: z.string(),
  source: WsVersionSource,
  authorKind: z.enum(['person', 'ai', 'system']),
  authorName: z.string().nullable(),
  /** 1.98.0: who made it (a person's edit, or the person an AI turn worked for): the history's person filter. */
  authorId: z.string().uuid().nullable().default(null),
  agreedAt: z.string().nullable(),
  /**
   * Security review of #189, L4: who agreed the version, and whether they also made a version since the agreed one
   * before it (edited it by hand, or asked the AI for it). Anyone who may edit may agree (the owner's decision, also
   * the assignee of a review the design was turned on from); the history says so instead of refusing it.
   */
  agreedByName: z.string().nullable().default(null),
  agreedByEditor: z.boolean().default(false),
  /** Elements added, changed, removed against the version before. */
  added: z.number().int(),
  changed: z.number().int(),
  removed: z.number().int(),
  createdAt: z.string(),
  /** 1.93.0: the alternative the version belongs to (null: the main line). */
  alternativeId: z.string().uuid().nullable().default(null),
})
export type WorkspaceVersionSummary = z.infer<typeof WorkspaceVersionSummary>

export const WorkspaceMessage = z.object({
  id: z.string().uuid(),
  authorKind: z.enum(['person', 'ai']),
  authorName: z.string().nullable(),
  /** 1.98.0: the person who wrote it (null: the AI). */
  authorId: z.string().uuid().nullable().default(null),
  text: z.string(),
  /** The version the AI's turn made (null: nothing changed). */
  versionN: z.number().int().nullable(),
  /** The AI's steps, as on ถาม AI. */
  steps: z.array(z.object({ kind: z.string(), label: z.string(), status: z.string() })).default([]),
  createdAt: z.string(),
  /** 1.93.0: the alternative the message was worked on (null: the main line). */
  alternativeId: z.string().uuid().nullable().default(null),
})
export type WorkspaceMessage = z.infer<typeof WorkspaceMessage>

/**
 * 1.116.2: why the viewer may not change the workspace: the project archived, the work item finished (done) or
 * cancelled (read only for everyone), or the viewer is not one of its editors.
 */
export const WorkspaceReadOnly = z.enum(['project_archived', 'item_done', 'item_cancelled', 'not_editor'])
export type WorkspaceReadOnly = z.infer<typeof WorkspaceReadOnly>

/**
 * 1.125.1: a document made from version `n` is older than the workspace. `changes` names what is newer: an element, or
 * only its mock page (`picture`), in the workspace itself or, for a design, in the requirements it is based on. `state`
 * is what the person was shown: updating, and handing in the older document anyway, send it back.
 */
export const WorkspaceBehind = z.object({
  n: z.number().int(),
  state: z.string(),
  canUpdate: z.boolean(),
  total: z.number().int(),
  changes: z.array(z.object({ id: z.string(), kind: z.string(), change: z.enum(['added', 'changed', 'removed']), title: z.string(), picture: z.boolean(), content: z.boolean(), part: z.enum(['requirements', 'design']) })),
})
export type WorkspaceBehind = z.infer<typeof WorkspaceBehind>
export const WorkspaceDocumentUpdate = z.object({ state: z.string().min(1).max(100) })

export const WorkspaceView = z.object({
  id: z.string().uuid(),
  kind: WorkspaceKind,
  workItemId: z.string().uuid(),
  workItemTitle: z.string(),
  projectId: z.string().uuid(),
  projectName: z.string(),
  taskId: z.string().uuid().nullable(),
  /** The task is open and assigned to the viewer: they may hand the document in. */
  canHandOff: z.boolean(),
  headN: z.number().int(),
  /**
   * 1.97.0: the head's content revision (security re-review of PR #187, N1). It changes when an edit folds into the
   * head without a new number; an edit sends it back as `rev` with its `base`.
   */
  headRev: z.string(),
  agreedN: z.number().int().nullable(),
  model: WorkspaceModel,
  versions: z.array(WorkspaceVersionSummary),
  messages: z.array(WorkspaceMessage),
  canEdit: z.boolean(),
  /** 1.116.2: why `canEdit` is false (null: the viewer may edit); the page's read-only note. */
  readOnly: WorkspaceReadOnly.nullable().default(null),
  /** The chat is offered: AI allowed on the project and the item, and the viewer may edit. */
  ai: z.object({ available: z.boolean(), reason: z.string().nullable(), turnsLeft: z.number().int(), busy: z.boolean() }),
  teamLang: z.enum(['th', 'en']),
  /** The requester's questions task of the item (the newest), and how many of its answers the model lacks. */
  questionsTask: z.object({ id: z.string().uuid(), state: z.string(), newAnswers: z.number().int() }).nullable().default(null),
  /** 1.92.0: open pins (a DEV reviewer's on a design; a design's send-back on a requirement), newest first. */
  pins: z.array(WorkspacePin).default([]),
  /** 1.92.0: a design workspace's extras (null on a requirements workspace). */
  design: DesignInfo.nullable().default(null),
  /**
   * 1.94.0: asking the requester from the workspace (a workflow whose BA step has no questions task): the item's
   * requester (null: none, or the viewer may not ask), the newest ask, and whether the AI's first draft is running.
   */
  asking: z
    .object({
      requesterName: z.string().nullable(),
      canAsk: z.boolean(),
      ask: WorkspaceAskSummary.nullable(),
    })
    .nullable()
    .default(null),
  drafting: z.boolean().default(false),
  /** 1.125.1: the agreed version's document is older than the workspace (null: it is not, or nothing is agreed). */
  behind: WorkspaceBehind.nullable().optional(),
})
export type WorkspaceView = z.infer<typeof WorkspaceView>

export const WorkspaceOpsInput = z.object({
  base: z.number().int().min(1),
  /**
   * 1.97.0: the base's revision as the page read it (`headRev`); a fold since then is checked like a newer version.
   * Required since 1.98.0, when several people edit a workspace (#187 review, R1): without it, 400 `rev_required`.
   */
  rev: z.string().min(1).max(64),
  ops: z.array(WsOp).min(1).max(WS_OPS_MAX),
  alternativeId: z.string().uuid().nullable().optional(),
})
export type WorkspaceOpsInput = z.infer<typeof WorkspaceOpsInput>
export const WorkspaceVersionInput = z.object({ n: z.number().int().min(1), alternativeId: z.string().uuid().nullable().optional() })
/** `POST /workspaces/:id/turn/undo`: the latest prompt of the caller (optional id, so a double click removes it once). */
export const WorkspaceUndoInput = z.object({ messageId: z.string().uuid().optional() })
export type WorkspaceUndoInput = z.infer<typeof WorkspaceUndoInput>
/** 1.98.0: `mentions`, the people the message mentions with @ (the owner or a teammate): each is notified (D11). */
export const WorkspaceMessageInput = z.object({ text: z.string().trim().min(1).max(4000), alternativeId: z.string().uuid().nullable().optional(), mentions: z.array(z.string().uuid()).max(8).default([]) })
export type WorkspaceMessageInput = z.infer<typeof WorkspaceMessageInput>
/** `intro`: the AI may write the introduction when the version has none yet (one of the day's turns). */
export const WorkspaceDocumentInput = z.object({ n: z.number().int().min(1), intro: z.boolean().default(false) })

export const WorkspaceDocument = z.object({
  n: z.number().int(),
  /** The SRS as Markdown with its Mermaid fences (the download). */
  markdown: z.string(),
  /** The same SRS cut at its diagrams and mock screens (the preview draws only these, named by core). */
  parts: z.array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('md'), text: z.string() }),
      z.object({ kind: z.literal('mermaid'), code: z.string() }),
      z.object({ kind: z.literal('screen'), key: z.string(), roundId: z.string().uuid(), alt: z.string() }),
    ]),
  ),
  checks: z.array(z.object({ key: z.string(), ok: z.boolean(), count: z.number().int(), total: z.number().int() })),
  /** The AI wrote the introduction (false: template only). */
  aiIntro: z.boolean(),
  behind: WorkspaceBehind.nullable().optional(),
})
export type WorkspaceDocument = z.infer<typeof WorkspaceDocument>

/** What the hand-off records on the task's result (`TaskResult.workspace`). */
export const WorkspaceRef = z.object({
  workspaceId: z.string().uuid(),
  versionN: z.number().int().min(1),
  /** 1.116.4: the mock page of each screen the document shows, fixed when it was handed in (those rounds are kept). */
  screens: z.array(z.object({ key: z.string(), roundId: z.string().uuid() })).optional(),
})
export type WorkspaceRef = z.infer<typeof WorkspaceRef>
