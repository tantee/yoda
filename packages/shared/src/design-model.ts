import { z } from 'zod'
import { redactSecretsInProse } from './run-session.js'

/**
 * The design workspace's elements (1.92.0, docs/design/requirements-workspace.md §5.1 "The design model", phase 3):
 * components, sequences, tables, APIs, decisions, risks and impact. Schemas only, with no import from `workspace.ts`
 * (which spreads them into `WorkspaceModel`): a design workspace's model is the agreed requirement it was based on
 * (read-only there) plus these elements, so versions, diffs, restore and agree work as for the requirement.
 */

/** As `WsText` (kept here so this file needs nothing from workspace.ts). */
const Text = z.object({ team: z.string().max(2000), en: z.string().max(2000).nullable() })
type Text = z.infer<typeof Text>

const id = z.string().min(1).max(24)
const ids = (max: number) => z.array(id).max(max).default([])
const base = { id, title: Text, detail: Text.nullable().default(null) }

/** Limits per version (§5.1): spread into `WS_LIMITS`. */
export const DESIGN_LIMITS = {
  components: 30,
  componentLinks: 12,
  sequences: 20,
  sequenceParticipants: 10,
  sequenceMessages: 40,
  tables: 40,
  tableColumns: 60,
  apis: 60,
  decisions: 30,
  decisionOptions: 6,
  risks: 30,
  impacts: 80,
} as const

export const DESIGN_KINDS = ['component', 'sequence', 'table', 'api', 'decision', 'risk', 'impact'] as const
export type DesignKind = (typeof DESIGN_KINDS)[number]
export type DesignListKey = 'components' | 'sequences' | 'tables' | 'apis' | 'decisions' | 'risks' | 'impacts'

/** Each design kind's id prefix and list: spread into `WS_KIND_INFO`. */
export const DESIGN_KIND_INFO: Record<DesignKind, { prefix: string; list: DesignListKey }> = {
  component: { prefix: 'C', list: 'components' },
  sequence: { prefix: 'SEQ', list: 'sequences' },
  table: { prefix: 'TB', list: 'tables' },
  api: { prefix: 'API', list: 'apis' },
  decision: { prefix: 'ADR', list: 'decisions' },
  risk: { prefix: 'R', list: 'risks' },
  impact: { prefix: 'IM', list: 'impacts' },
}

export const COMPONENT_TYPES = ['app', 'service', 'database', 'queue', 'job', 'external'] as const
export const MESSAGE_KINDS = ['call', 'reply', 'async'] as const
export const COLUMN_KEYS = ['pk', 'fk', 'unique'] as const
export const COLUMN_MARKS = ['new', 'changed', 'existing', 'removed'] as const
export const API_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export const DECISION_STATUSES = ['proposed', 'accepted'] as const
export const RISK_LEVELS = ['high', 'medium', 'low'] as const
export const IMPACT_AREAS = ['file', 'job', 'data', 'api', 'screen', 'config', 'other'] as const
export const IMPACT_CHANGES = ['new', 'changed', 'removed'] as const

/** A table or column name, an API path: code, never translated (§6.5). */
export const CODE_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,62}$/
export const API_PATH = /^\/[A-Za-z0-9_\-./:{}]{0,199}$/

export const WsComponent = z.object({
  ...base,
  type: z.enum(COMPONENT_TYPES).default('service'),
  tech: z.string().max(100).default(''),
  /** What it calls or reads (the component diagram's arrows). */
  uses: z.array(z.object({ to: id, label: Text.nullable().default(null) })).max(DESIGN_LIMITS.componentLinks).default([]),
  stories: ids(50),
})
export const WsSeqMessage = z.object({
  from: id,
  to: id,
  label: Text,
  kind: z.enum(MESSAGE_KINDS).default('call'),
  /** Consecutive messages with the same group are drawn inside one box (a transaction, a retry). */
  group: Text.nullable().default(null),
})
export const WsSequence = z.object({
  ...base,
  /** Components or actors, left to right. */
  participants: ids(DESIGN_LIMITS.sequenceParticipants),
  messages: z.array(WsSeqMessage).max(DESIGN_LIMITS.sequenceMessages).default([]),
  stories: ids(50),
})
export const WsColumn = z.object({
  name: z.string().regex(CODE_NAME),
  type: z.string().max(40).default(''),
  key: z.enum(COLUMN_KEYS).nullable().default(null),
  nullable: z.boolean().default(true),
  /** Against the schema the exploration found: a new column, a changed one, one kept as it is, one dropped. */
  mark: z.enum(COLUMN_MARKS).default('new'),
  note: Text.nullable().default(null),
})
export const WsTable = z.object({
  ...base,
  columns: z.array(WsColumn).max(DESIGN_LIMITS.tableColumns).default([]),
  /** The table is there already (its columns are marked against it). */
  existing: z.boolean().default(false),
  /** The requirement's entity it stores (when the requirement has entities). */
  entity: id.nullable().default(null),
  stories: ids(50),
})
export const WsApi = z.object({
  ...base,
  method: z.enum(API_METHODS).default('GET'),
  path: z.string().max(200).default('/'),
  request: Text.nullable().default(null),
  response: Text.nullable().default(null),
  errors: Text.nullable().default(null),
  component: id.nullable().default(null),
  stories: ids(50),
})
export const WsDecision = z.object({
  ...base,
  context: Text.nullable().default(null),
  /** The options not taken, and why not. */
  options: z.array(z.object({ title: Text, why: Text.nullable().default(null) })).max(DESIGN_LIMITS.decisionOptions).default([]),
  consequences: Text.nullable().default(null),
  status: z.enum(DECISION_STATUSES).default('proposed'),
})
export const WsRisk = z.object({ ...base, level: z.enum(RISK_LEVELS).default('medium'), mitigation: Text.nullable().default(null) })
export const WsImpact = z.object({ ...base, area: z.enum(IMPACT_AREAS).default('file'), change: z.enum(IMPACT_CHANGES).default('changed') })

export type WsComponent = z.infer<typeof WsComponent>
export type WsSequence = z.infer<typeof WsSequence>
export type WsSeqMessage = z.infer<typeof WsSeqMessage>
export type WsTable = z.infer<typeof WsTable>
export type WsColumn = z.infer<typeof WsColumn>
export type WsApi = z.infer<typeof WsApi>
export type WsDecision = z.infer<typeof WsDecision>
export type WsRisk = z.infer<typeof WsRisk>
export type WsImpact = z.infer<typeof WsImpact>

/** The requirement version a design was based on (the agreed one, §3.2). */
export const DesignBasedOn = z.object({ workspaceId: z.string().uuid().nullable(), n: z.number().int().min(0) })
export type DesignBasedOn = z.infer<typeof DesignBasedOn>

/** The design lists: spread into `WorkspaceModel` (empty in a requirements workspace). */
export const DESIGN_LISTS = {
  components: z.array(WsComponent).max(DESIGN_LIMITS.components).default([]),
  sequences: z.array(WsSequence).max(DESIGN_LIMITS.sequences).default([]),
  tables: z.array(WsTable).max(DESIGN_LIMITS.tables).default([]),
  apis: z.array(WsApi).max(DESIGN_LIMITS.apis).default([]),
  decisions: z.array(WsDecision).max(DESIGN_LIMITS.decisions).default([]),
  risks: z.array(WsRisk).max(DESIGN_LIMITS.risks).default([]),
  impacts: z.array(WsImpact).max(DESIGN_LIMITS.impacts).default([]),
}

// ---------------------------------------------------------------------------------------------------------------
// Operations' fields (spread into `WS_FIELD_INPUT`)

const str = (max: number) => z.string().trim().max(max)
const optStr = (max: number) => z.string().trim().max(max).nullable().optional()
const refs = (max: number) => z.array(z.string().max(24)).max(max).optional()

export const DESIGN_FIELD_INPUT = {
  component: z.object({
    title: str(200),
    detail: optStr(1000),
    type: z.enum(COMPONENT_TYPES).optional(),
    tech: str(100).optional(),
    uses: z.array(z.object({ to: z.string().max(24), label: optStr(100) })).max(DESIGN_LIMITS.componentLinks).optional(),
    stories: refs(50),
  }),
  sequence: z.object({
    title: str(300),
    detail: optStr(1000),
    participants: refs(DESIGN_LIMITS.sequenceParticipants),
    messages: z
      .array(z.object({ from: z.string().max(24), to: z.string().max(24), label: str(200), kind: z.enum(MESSAGE_KINDS).optional(), group: optStr(100) }))
      .max(DESIGN_LIMITS.sequenceMessages)
      .optional(),
    stories: refs(50),
  }),
  table: z.object({
    title: z.string().trim().regex(CODE_NAME, 'a table name: letters, digits, _ and .'),
    detail: optStr(1000),
    columns: z
      .array(
        z.object({
          name: z.string().trim().regex(CODE_NAME, 'a column name: letters, digits, _ and .'),
          type: str(40).optional(),
          key: z.enum(COLUMN_KEYS).nullable().optional(),
          nullable: z.boolean().optional(),
          mark: z.enum(COLUMN_MARKS).optional(),
          note: optStr(300),
        }),
      )
      .max(DESIGN_LIMITS.tableColumns)
      .optional(),
    existing: z.boolean().optional(),
    entity: z.string().max(24).nullable().optional(),
    stories: refs(50),
  }),
  api: z.object({
    title: str(300),
    detail: optStr(1000),
    method: z.enum(API_METHODS).optional(),
    path: z.string().trim().regex(API_PATH, 'a path starting with /').optional(),
    request: optStr(1000),
    response: optStr(1000),
    errors: optStr(1000),
    component: z.string().max(24).nullable().optional(),
    stories: refs(50),
  }),
  decision: z.object({
    title: str(300),
    detail: optStr(1000),
    context: optStr(1000),
    options: z.array(z.object({ title: str(300), why: optStr(500) })).max(DESIGN_LIMITS.decisionOptions).optional(),
    consequences: optStr(1000),
    status: z.enum(DECISION_STATUSES).optional(),
  }),
  risk: z.object({ title: str(500), detail: optStr(1000), level: z.enum(RISK_LEVELS).optional(), mitigation: optStr(1000) }),
  impact: z.object({ title: str(300), detail: optStr(1000), area: z.enum(IMPACT_AREAS).optional(), change: z.enum(IMPACT_CHANGES).optional() }),
} satisfies Record<DesignKind, z.ZodTypeAny>

// ---------------------------------------------------------------------------------------------------------------
// Building an element from an operation's fields (called by `applyOps`'s builder with its helpers)

/** What `applyOps`'s builder lends the design kinds (all bound to the operation and the model being changed). */
export type DesignBuildHelpers = {
  /** The parsed fields of the operation. */
  f: Record<string, unknown>
  /** The element as it was (an update), or `{}` (an add). */
  p: Record<string, unknown>
  /** `{ id, title, detail }` already built (the title translated like any text). */
  common: { id: string; title: Text; detail: Text | null }
  /** A text field: unchanged when not given, null when cleared, else set (translated when the AI wrote it). */
  tx: (key: string) => Text | null
  /** A text set from a raw string, keeping `prev` when the wording is the same. */
  text: (prev: Text | null | undefined, raw: string) => Text
  /** A code name (table, path): the same in both languages, never translated. */
  code: (raw: string) => Text
  /** The given value, else the old one, else the default. */
  pick: <T>(key: string, dflt: T) => T
  /** A list of ids that must exist and be of these kinds. */
  refList: (key: string, allowed: string[]) => string[]
  /** One id that must exist and be of this kind (null: none). */
  ref: (key: string, allowed: string) => string | null
  /** The kind of an element that exists in the model, or null. */
  kindOf: (elementId: string) => string | null
  /** Refuses the operation with why. */
  fail: (why: string) => never
}

export function buildDesignElement(kind: DesignKind, h: DesignBuildHelpers): Record<string, unknown> {
  const { f, p, common } = h
  switch (kind) {
    case 'component': {
      const prev = (p.uses as WsComponent['uses'] | undefined) ?? []
      const input = f.uses as { to: string; label?: string | null }[] | undefined
      const uses = input
        ? input.map((u) => {
            if (h.kindOf(u.to) !== 'component') h.fail(`uses: ${u.to} is not a component`)
            if (u.to === common.id) h.fail('uses: a component does not use itself')
            const old = prev.find((x) => x.to === u.to)
            return { to: u.to, label: u.label ? h.text(old?.label, u.label) : null }
          })
        : prev
      // Masked like every model text (security review of #179, L1): a connection string or token pasted as the tech.
      const tech = redactSecretsInProse(String(h.pick('tech', '')).trim()).slice(0, 100)
      return { ...common, type: h.pick('type', 'service'), tech, uses, stories: h.refList('stories', ['story']) }
    }
    case 'sequence': {
      const participants = h.refList('participants', ['component', 'actor'])
      const prev = (p.messages as WsSeqMessage[] | undefined) ?? []
      const input = f.messages as { from: string; to: string; label: string; kind?: WsSeqMessage['kind']; group?: string | null }[] | undefined
      const messages = input
        ? input.map((x, i) => {
            const old = prev[i]
            return {
              from: x.from,
              to: x.to,
              label: h.text(old?.label, x.label),
              kind: x.kind ?? 'call',
              group: x.group ? h.text(old?.group, x.group) : null,
            }
          })
        : prev
      const known = new Set(participants)
      for (const x of messages) if (!known.has(x.from) || !known.has(x.to)) h.fail(`messages: ${x.from} → ${x.to} is not between two participants`)
      return { ...common, participants, messages, stories: h.refList('stories', ['story']) }
    }
    case 'table': {
      const prev = (p.columns as WsColumn[] | undefined) ?? []
      const input = f.columns as { name: string; type?: string; key?: WsColumn['key']; nullable?: boolean; mark?: WsColumn['mark']; note?: string | null }[] | undefined
      const columns = input
        ? input.map((c) => {
            const old = prev.find((x) => x.name === c.name)
            return {
              name: c.name,
              type: c.type !== undefined ? redactSecretsInProse(c.type.trim()).slice(0, 40) : (old?.type ?? ''),
              key: c.key !== undefined ? c.key : (old?.key ?? null),
              nullable: c.nullable ?? old?.nullable ?? true,
              mark: c.mark ?? old?.mark ?? 'new',
              note: c.note ? h.text(old?.note, c.note) : c.note === undefined ? (old?.note ?? null) : null,
            }
          })
        : prev
      if (new Set(columns.map((c) => c.name.toLowerCase())).size !== columns.length) h.fail('columns: two columns have the same name')
      const entity = h.pick<string | null>('entity', null)
      if (entity && h.kindOf(entity) === null) h.fail(`entity: ${entity} does not exist`)
      const title = f.title !== undefined ? h.code(String(f.title)) : common.title
      return { ...common, title, columns, existing: h.pick('existing', false), entity: entity || null, stories: h.refList('stories', ['story']) }
    }
    case 'api': {
      // A path is code and must stay a path: one that would be masked (a webhook token, a key) is refused, not changed.
      const path = h.pick('path', '/')
      if (redactSecretsInProse(path) !== path) h.fail('path: looks like a secret')
      return {
        ...common,
        method: h.pick('method', 'GET'),
        path,
        request: h.tx('request'),
        response: h.tx('response'),
        errors: h.tx('errors'),
        component: h.ref('component', 'component'),
        stories: h.refList('stories', ['story']),
      }
    }
    case 'decision': {
      const prev = (p.options as WsDecision['options'] | undefined) ?? []
      const input = f.options as { title: string; why?: string | null }[] | undefined
      const options = input
        ? input
            .filter((o) => o.title.trim())
            .map((o, i) => ({ title: h.text(prev[i]?.title, o.title), why: o.why ? h.text(prev[i]?.why, o.why) : null }))
        : prev
      return { ...common, context: h.tx('context'), options, consequences: h.tx('consequences'), status: h.pick('status', 'proposed') }
    }
    case 'risk':
      return { ...common, level: h.pick('level', 'medium'), mitigation: h.tx('mitigation') }
    case 'impact': {
      const title = f.title !== undefined ? h.code(String(f.title)) : common.title
      return { ...common, title, area: h.pick('area', 'file'), change: h.pick('change', 'changed') }
    }
  }
}

/** Clears every design reference to `gone` (an element removed from the model). */
export function dropDesignRefs(m: Record<DesignListKey, unknown[]>, gone: string): void {
  for (const c of m.components as WsComponent[]) {
    c.uses = c.uses.filter((u) => u.to !== gone)
    c.stories = c.stories.filter((x) => x !== gone)
  }
  for (const s of m.sequences as WsSequence[]) {
    if (s.participants.includes(gone)) {
      s.participants = s.participants.filter((x) => x !== gone)
      s.messages = s.messages.filter((x) => x.from !== gone && x.to !== gone)
    }
    s.stories = s.stories.filter((x) => x !== gone)
  }
  for (const t of m.tables as WsTable[]) {
    if (t.entity === gone) t.entity = null
    t.stories = t.stories.filter((x) => x !== gone)
  }
  for (const a of m.apis as WsApi[]) {
    if (a.component === gone) a.component = null
    a.stories = a.stories.filter((x) => x !== gone)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// API shapes of the design workspace (pins, send-back, the requirement it is based on)

/**
 * A pin: a DEV reviewer's comment on one element of the design (`review`), or the element a design sent back to the
 * BA with why (`sendback`, shown on the requirements workspace).
 */
export const WorkspacePin = z.object({
  id: z.string().uuid(),
  kind: z.enum(['review', 'sendback']),
  elementId: z.string(),
  text: z.string(),
  authorName: z.string().nullable(),
  versionN: z.number().int().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
})
export type WorkspacePin = z.infer<typeof WorkspacePin>

/** What only a design workspace's page needs. */
export const DesignInfo = z.object({
  /** The requirements workspace of the same work item, when there is one (its link). */
  requirementsId: z.string().uuid().nullable(),
  /** That workspace's newest agreed version, when newer than the one this design is based on (offer to rebase). */
  newerAgreedN: z.number().int().nullable(),
  /** The viewer may pin comments (an editor, or the reviewer of the step's open review or approval). */
  canPin: z.boolean(),
  /** The step the design may send a requirement gap back to (the step's `sendBackTo`), when the viewer may. */
  sendBackTo: z.object({ key: z.string(), name: z.string() }).nullable(),
})
export type DesignInfo = z.infer<typeof DesignInfo>

export const PinInput = z.object({ elementId: z.string().trim().min(1).max(24), text: z.string().trim().min(1).max(1000) })
export const SendBackInput = z.object({ elementId: z.string().trim().min(1).max(24), reason: z.string().trim().min(3).max(1000) })
