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
  apis: 80,
  apiArgs: 30,
  apiMembers: 60,
  apiStatuses: 12,
  /** Arguments and fields across every API of a design (1.100.0 review L3): keeps the model's API part near 2 MB at most. */
  apiRowsTotal: 1200,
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
/**
 * The API styles a design models (1.100.0): REST endpoints, GraphQL schema, gRPC services, events or messages on a
 * broker, and WebSocket messages. An API element without one (a design from before 1.100.0) is REST.
 */
export const API_STYLES = ['rest', 'graphql', 'grpc', 'event', 'websocket'] as const
/** What an API element is, past a REST endpoint (which is its method): an operation, or a type it defines. */
export const API_KINDS = ['query', 'mutation', 'subscription', 'type', 'input', 'enum', 'rpc', 'message', 'event'] as const
/** The kinds each style allows, the first its default (REST has none: the element is an endpoint). */
export const API_STYLE_KINDS: Record<(typeof API_STYLES)[number], readonly (typeof API_KINDS)[number][]> = {
  rest: [],
  graphql: ['query', 'mutation', 'subscription', 'type', 'input', 'enum'],
  grpc: ['rpc', 'message', 'enum'],
  event: ['event', 'type'],
  websocket: ['message', 'type'],
}
/** The kinds that define a type (linked from the types of other elements) rather than an operation. */
export const API_TYPE_KINDS: readonly string[] = ['type', 'input', 'enum']
/** Against what the project has: a new operation or type, an existing one changed, or one reused as it is. */
export const API_CHANGES = ['new', 'changed', 'reused'] as const
/** Where a REST parameter goes. */
export const API_PARAM_IN = ['path', 'query', 'header', 'body'] as const
export const DECISION_STATUSES = ['proposed', 'accepted'] as const
export const RISK_LEVELS = ['high', 'medium', 'low'] as const
export const IMPACT_AREAS = ['file', 'job', 'data', 'api', 'screen', 'config', 'other'] as const
export const IMPACT_CHANGES = ['new', 'changed', 'removed'] as const

/** A table or column name, an API path: code, never translated (§6.5). */
export const CODE_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,62}$/
export const API_PATH = /^\/[A-Za-z0-9_\-./:{}]{0,199}$/
/** An operation's or a type's name (a GraphQL field or type, `Service.Method`, an event topic, a message type). */
export const API_NAME = /^[A-Za-z_][A-Za-z0-9_.\-:/]{0,119}$/
/** An argument's, a field's or an enum value's name (a header such as `X-Request-Id` too). */
export const API_FIELD_NAME = /^[A-Za-z_$@][A-Za-z0-9_.\-$@[\]]{0,79}$/
/**
 * A type as the API writes it (`[PatientAllergy!]!`, `map<string, int32>`, `string | null`): code, one line, and no
 * `{ } ; = # : / *` or quotes (1.100.0 review L2 and RL1), so a type can never close the block of the copied SDL, proto
 * or YAML, nor comment out what follows it (`/*`, `//`).
 */
export const API_TYPE = /^[A-Za-z0-9_.[\]!<>,?| ()-]{0,120}$/
/** What an API extends or reuses (a schema file, a type, a service): one line of code, never a block. */
export const API_EXTENDS = /^[^\n\r`]{0,300}$/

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
/** An argument (a GraphQL argument, a REST parameter) or a member (a field, an enum value, a payload's field). */
export const WsApiField = z.object({
  name: z.string().max(80),
  type: z.string().max(120).default(''),
  required: z.boolean().default(false),
  description: Text.nullable().default(null),
  /** A REST parameter's place; null elsewhere. */
  in: z.enum(API_PARAM_IN).nullable().default(null),
  /** Against the type the project has (as a table's columns). */
  mark: z.enum(COLUMN_MARKS).default('new'),
})
export const WsApiStatus = z.object({ code: z.number().int().min(100).max(599), description: Text.nullable().default(null) })
/**
 * An API element (1.100.0: more than REST). Every field after `stories` was added in 1.100.0 with a default, so an
 * element stored before reads as the REST endpoint it was (style `rest`, its method and path, its free-text request,
 * response and errors).
 */
export const WsApi = z.object({
  ...base,
  method: z.enum(API_METHODS).default('GET'),
  path: z.string().max(200).default('/'),
  request: Text.nullable().default(null),
  response: Text.nullable().default(null),
  errors: Text.nullable().default(null),
  /** The component that serves it (an event's producer). */
  component: id.nullable().default(null),
  stories: ids(50),
  style: z.enum(API_STYLES).default('rest'),
  /** What it is, for every style but REST (null there). */
  apiKind: z.enum(API_KINDS).nullable().default(null),
  /** Its name as the code writes it (empty for a REST endpoint, which is its method and path). */
  name: z.string().max(120).default(''),
  args: z.array(WsApiField).max(DESIGN_LIMITS.apiArgs).default([]),
  members: z.array(WsApiField).max(DESIGN_LIMITS.apiMembers).default([]),
  /** The return or response type (`PatientAllergy!`, `GetAllergyResponse`). */
  returns: z.string().max(120).default(''),
  statuses: z.array(WsApiStatus).max(DESIGN_LIMITS.apiStatuses).default([]),
  change: z.enum(API_CHANGES).default('new'),
  /** The existing schema, file or type it extends or reuses (`his-service/.../patientAllergy.graphqls`, `type Query`). */
  extends: z.string().max(300).default(''),
  /** The components that consume it (an event's or a message's consumers). */
  consumers: ids(DESIGN_LIMITS.componentLinks),
  /** A made-up example (JSON, SDL): code, never translated. */
  example: z.string().max(3000).default(''),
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
export type WsApiField = z.infer<typeof WsApiField>
export type ApiStyle = (typeof API_STYLES)[number]
export type ApiKind = (typeof API_KINDS)[number]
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

const apiFieldInput = z.object({
  name: z.string().trim().regex(API_FIELD_NAME, 'a name as the code writes it: letters, digits, _ . - $ @ [ ]'),
  type: z.string().trim().regex(API_TYPE, 'a type as the code writes it, on one line (letters, digits, [ ] ! < > , ? | ( ) -)').nullable().optional(),
  required: z.boolean().optional(),
  description: optStr(300),
  in: z.enum(API_PARAM_IN).nullable().optional(),
  mark: z.enum(COLUMN_MARKS).optional(),
})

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
    style: z.enum(API_STYLES).optional(),
    apiKind: z.enum(API_KINDS).nullable().optional(),
    name: z.union([z.literal(''), z.string().trim().regex(API_NAME, 'a name as the code writes it: letters, digits, _ . - : /')]).optional(),
    args: z.array(apiFieldInput).max(DESIGN_LIMITS.apiArgs).optional(),
    members: z.array(apiFieldInput).max(DESIGN_LIMITS.apiMembers).optional(),
    returns: z.string().trim().regex(API_TYPE, 'a type as the code writes it, on one line (letters, digits, [ ] ! < > , ? | ( ) -)').optional(),
    statuses: z
      .array(z.object({ code: z.coerce.number().int().min(100).max(599), description: optStr(300) }))
      .max(DESIGN_LIMITS.apiStatuses)
      .optional(),
    change: z.enum(API_CHANGES).optional(),
    extends: z.string().trim().regex(API_EXTENDS, 'what it extends on one line').optional(),
    consumers: refs(DESIGN_LIMITS.componentLinks),
    example: z.string().max(3000).optional(),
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
  /** Arguments and fields of the design's other APIs (the total is capped: `DESIGN_LIMITS.apiRowsTotal`). */
  otherApiRows: () => number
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
      const style = h.pick<ApiStyle>('style', 'rest')
      const allowed = API_STYLE_KINDS[style]
      // A kind that does not fit the style (the style changed, or none given) falls back to the style's default.
      const asked = h.pick<ApiKind | null>('apiKind', null)
      const apiKind = allowed.length ? (asked && allowed.includes(asked) ? asked : allowed[0]!) : null
      if (f.apiKind && !allowed.includes(f.apiKind as ApiKind)) h.fail(`apiKind: ${String(f.apiKind)} is not a ${style} kind (${allowed.join(', ') || 'none: a REST endpoint is its method and path'})`)
      const code = (key: string, max: number) => {
        const v = String(h.pick(key, '')).trim()
        if (redactSecretsInProse(v) !== v) h.fail(`${key}: looks like a secret`)
        return v.slice(0, max)
      }
      const name = code('name', 120)
      if (style !== 'rest' && !name) h.fail(`name: a ${style} ${apiKind} needs its name as the code writes it`)
      const rows = (key: 'args' | 'members') => {
        const prev = (p[key] as WsApiField[] | undefined) ?? []
        const input = f[key] as { name: string; type?: string | null; required?: boolean; description?: string | null; in?: WsApiField['in']; mark?: WsApiField['mark'] }[] | undefined
        if (!input) return prev
        const out = input.map((r) => {
          // Names and types are code (1.100.0 review L1): one that would be masked is refused, as name and path are.
          if (redactSecretsInProse(r.name) !== r.name) h.fail(`${key}: ${r.name.slice(0, 4)}… looks like a secret`)
          if (r.type && redactSecretsInProse(r.type.trim()) !== r.type.trim()) h.fail(`${key}: the type of ${r.name} looks like a secret`)
          const old = prev.find((x) => x.name === r.name)
          return {
            name: r.name,
            type: r.type !== undefined ? (r.type ?? '').trim().slice(0, 120) : (old?.type ?? ''),
            required: r.required ?? old?.required ?? false,
            description: r.description ? h.text(old?.description, r.description) : r.description === undefined ? (old?.description ?? null) : null,
            in: style === 'rest' ? (r.in !== undefined ? r.in : (old?.in ?? null)) : null,
            mark: r.mark ?? old?.mark ?? 'new',
          }
        })
        if (new Set(out.map((r) => `${r.in ?? ''}:${r.name}`)).size !== out.length) h.fail(`${key}: two entries have the same name`)
        return out
      }
      const prevStatuses = (p.statuses as { code: number; description: Text | null }[] | undefined) ?? []
      const inStatuses = f.statuses as { code: number; description?: string | null }[] | undefined
      const statuses = inStatuses
        ? inStatuses.map((x) => {
            const old = prevStatuses.find((o) => o.code === x.code)
            return { code: x.code, description: x.description ? h.text(old?.description, x.description) : x.description === undefined ? (old?.description ?? null) : null }
          })
        : prevStatuses
      if (new Set(statuses.map((x) => x.code)).size !== statuses.length) h.fail('statuses: a status code is listed twice')
      const args = rows('args')
      const members = rows('members')
      if (h.otherApiRows() + args.length + members.length > DESIGN_LIMITS.apiRowsTotal) h.fail(`args, members: a design holds at most ${DESIGN_LIMITS.apiRowsTotal} arguments and fields across its APIs`)
      return {
        ...common,
        method: h.pick('method', 'GET'),
        path,
        request: h.tx('request'),
        response: h.tx('response'),
        errors: h.tx('errors'),
        component: h.ref('component', 'component'),
        stories: h.refList('stories', ['story']),
        style,
        apiKind,
        name,
        args,
        members,
        returns: code('returns', 120),
        statuses: style === 'rest' ? statuses : [],
        change: h.pick('change', 'new'),
        extends: code('extends', 300),
        consumers: h.refList('consumers', ['component']),
        // An example is made-up data, shown as code: masked like every model text, never translated.
        // Line breaks as \n only (1.100.0 re-review RM1): a lone \r is a line break to Markdown and would end the code block.
        example: redactSecretsInProse(String(h.pick('example', '')).replace(/\r\n?/g, '\n')).slice(0, 3000),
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
    a.consumers = a.consumers.filter((x) => x !== gone)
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
