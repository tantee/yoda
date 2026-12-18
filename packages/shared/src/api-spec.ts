import { API_STYLE_KINDS, API_STYLES, API_TYPE_KINDS, type ApiKind, type ApiStyle, type WsApi, type WsApiField } from './design-model.js'

/**
 * Reading a design's API elements (1.100.0, docs/design/design-api-kinds.md): REST, GraphQL, gRPC, events and
 * WebSocket messages. Badges, the type links between elements, the spec snippet of each element (GraphQL SDL, an
 * OpenAPI, proto or AsyncAPI fragment, made by code from the model), a small highlighter for those snippets, and the
 * styles a project's code uses, read from the paths and words of an exploration report. No imports from workspace.ts.
 */

type Text = { team: string; en: string | null }
/** The text a snippet shows (team language by default). */
export type ApiTextOf = (t: Text | null | undefined) => string
const team: ApiTextOf = (t) => (t ? t.team || t.en || '' : '')

/** The element's badge: a REST endpoint's method, else its kind (QUERY, MUTATION, EVENT…). */
export function apiBadge(a: Pick<WsApi, 'style' | 'apiKind' | 'method'>): string {
  return a.style === 'rest' || !a.apiKind ? a.method : a.apiKind.toUpperCase()
}

/** What the element is called: a REST endpoint's path, else its name. */
export function apiLabel(a: Pick<WsApi, 'style' | 'name' | 'path'>): string {
  return a.style === 'rest' ? a.path : a.name || a.path
}

/** The filter key of an element's kind: its method for REST, else its kind. */
export function apiFilterKind(a: Pick<WsApi, 'style' | 'apiKind' | 'method'>): string {
  return a.style === 'rest' || !a.apiKind ? a.method : a.apiKind
}

/** A type the API defines (linked from other elements), rather than an operation. A gRPC message is one too. */
export function isApiType(a: Pick<WsApi, 'style' | 'apiKind'>): boolean {
  if (!a.apiKind) return false
  return API_TYPE_KINDS.includes(a.apiKind) || (a.style === 'grpc' && a.apiKind === 'message')
}

/** The kinds a style allows (none for REST). */
export const apiKindsOf = (style: ApiStyle): readonly ApiKind[] => API_STYLE_KINDS[style]

/** The type elements of a design by name (the last part of a dotted name too), for links from type expressions. */
export function apiTypeIndex(apis: readonly WsApi[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const a of apis) {
    if (!isApiType(a) || !a.name) continue
    out.set(a.name, a.id)
    const last = a.name.split('.').pop()!
    if (!out.has(last)) out.set(last, a.id)
  }
  return out
}

/** A type expression cut into text and links (`[PatientAllergy!]!` → `[`, PatientAllergy → API-4, `!]!`). */
export function typeParts(expr: string, index: Map<string, string>): { text: string; ref: string | null }[] {
  const out: { text: string; ref: string | null }[] = []
  let last = 0
  for (const m of expr.matchAll(/[A-Za-z_][A-Za-z0-9_.]*/g)) {
    const ref = index.get(m[0]) ?? null
    if (!ref) continue
    if (m.index! > last) out.push({ text: expr.slice(last, m.index), ref: null })
    out.push({ text: m[0], ref })
    last = m.index! + m[0].length
  }
  if (last < expr.length) out.push({ text: expr.slice(last), ref: null })
  return out
}

/** The ids of the type elements an element uses (its arguments, members and return type), itself left out. */
export function apiTypeRefs(a: WsApi, index: Map<string, string>): string[] {
  const exprs = [a.returns, ...a.args.map((x) => x.type), ...a.members.map((x) => x.type)]
  const ids = new Set(exprs.flatMap((e) => typeParts(e, index).flatMap((p) => (p.ref ? [p.ref] : []))))
  ids.delete(a.id)
  return [...ids]
}

// ---------------------------------------------------------------------------------------------------------------
// Snippets

export type ApiSnippet = { lang: 'graphql' | 'yaml' | 'proto'; text: string }

/** One line of prose for a comment or a quoted description: no line breaks, no backticks, quotes escaped. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/`/g, "'").trim()
const quoted = (s: string) => JSON.stringify(oneLine(s))
const ind = (n: number) => '  '.repeat(n)

function gqlType(f: Pick<WsApiField, 'type' | 'required'>): string {
  const t = f.type.trim() || 'String'
  return f.required && !t.endsWith('!') ? `${t}!` : t
}
const markNote = (f: WsApiField) => (f.mark === 'existing' ? '' : ` # ${f.mark}`)

function graphqlSnippet(a: WsApi, txt: ApiTextOf): string {
  const lines: string[] = []
  const desc = (t: Text | null | undefined, depth: number) => {
    const s = txt(t)
    if (s.trim()) lines.push(`${ind(depth)}${quoted(s)}`)
  }
  const name = a.name || 'unnamed'
  switch (a.apiKind) {
    case 'query':
    case 'mutation':
    case 'subscription': {
      const root = a.apiKind[0]!.toUpperCase() + a.apiKind.slice(1)
      lines.push(`extend type ${root} {`)
      desc(a.title, 1)
      const args = a.args.map((x) => `${x.name}: ${gqlType(x)}`)
      const sig = args.join(', ')
      const head = `${ind(1)}${name}`
      const ret = `: ${a.returns.trim() || 'Boolean'}`
      if (args.length > 2 || sig.length > 60) {
        lines.push(`${head}(`)
        for (const x of a.args) {
          desc(x.description, 2)
          lines.push(`${ind(2)}${x.name}: ${gqlType(x)}`)
        }
        lines.push(`${ind(1)})${ret}`)
      } else lines.push(`${head}${args.length ? `(${sig})` : ''}${ret}`)
      lines.push('}')
      break
    }
    case 'enum': {
      desc(a.title, 0)
      lines.push(`${a.change === 'changed' ? 'extend ' : ''}enum ${name} {`)
      for (const x of a.members) {
        desc(x.description, 1)
        lines.push(`${ind(1)}${x.name}${markNote(x)}`)
      }
      lines.push('}')
      break
    }
    default: {
      desc(a.title, 0)
      const word = a.apiKind === 'input' ? 'input' : 'type'
      lines.push(`${a.change === 'changed' ? 'extend ' : ''}${word} ${name} {`)
      for (const x of a.members) {
        desc(x.description, 1)
        lines.push(`${ind(1)}${x.name}: ${gqlType(x)}${markNote(x)}`)
      }
      lines.push('}')
    }
  }
  return lines.join('\n')
}

const SCALARS: Record<string, { type: string; format?: string }> = {
  string: { type: 'string' },
  str: { type: 'string' },
  text: { type: 'string' },
  id: { type: 'string' },
  uuid: { type: 'string', format: 'uuid' },
  date: { type: 'string', format: 'date' },
  datetime: { type: 'string', format: 'date-time' },
  timestamp: { type: 'string', format: 'date-time' },
  int: { type: 'integer' },
  integer: { type: 'integer' },
  int32: { type: 'integer', format: 'int32' },
  int64: { type: 'integer', format: 'int64' },
  long: { type: 'integer', format: 'int64' },
  float: { type: 'number' },
  double: { type: 'number' },
  number: { type: 'number' },
  decimal: { type: 'number' },
  bool: { type: 'boolean' },
  boolean: { type: 'boolean' },
  object: { type: 'object' },
}

/** A JSON schema for a type expression, as YAML lines at `depth` (arrays as `[X]` or `X[]`; other names as `$ref`). */
function schemaLines(expr: string, depth: number): string[] {
  const t = expr.trim().replace(/!+$/g, '')
  const arr = /^\[(.+)\]$/.exec(t) ?? /^(.+)\[\]$/.exec(t)
  if (arr) return [`${ind(depth)}type: array`, `${ind(depth)}items:`, ...schemaLines(arr[1]!, depth + 1)]
  if (!t) return [`${ind(depth)}type: string`]
  const s = SCALARS[t.toLowerCase()]
  if (s) return [`${ind(depth)}type: ${s.type}`, ...(s.format ? [`${ind(depth)}format: ${s.format}`] : [])]
  return [`${ind(depth)}$ref: ${quoted(`#/components/schemas/${t.replace(/[^A-Za-z0-9_.-]/g, '')}`)}`]
}

/** An object schema of fields, as YAML lines at `depth`. */
function objectLines(fields: WsApiField[], depth: number, txt: ApiTextOf): string[] {
  const out = [`${ind(depth)}type: object`]
  const req = fields.filter((f) => f.required).map((f) => f.name)
  if (req.length) out.push(`${ind(depth)}required: [${req.map((r) => quoted(r)).join(', ')}]`)
  if (!fields.length) return out
  out.push(`${ind(depth)}properties:`)
  for (const f of fields) {
    out.push(`${ind(depth + 1)}${quoted(f.name)}:`)
    out.push(...schemaLines(f.type, depth + 2))
    const d = txt(f.description)
    if (d.trim()) out.push(`${ind(depth + 2)}description: ${quoted(d)}`)
  }
  return out
}

function openApiSnippet(a: WsApi, txt: ApiTextOf): string {
  const lines = ['paths:', `${ind(1)}${quoted(a.path)}:`, `${ind(2)}${a.method.toLowerCase()}:`]
  if (a.name) lines.push(`${ind(3)}operationId: ${quoted(a.name)}`)
  if (txt(a.title).trim()) lines.push(`${ind(3)}summary: ${quoted(txt(a.title))}`)
  const params = a.args.filter((x) => x.in && x.in !== 'body')
  const body = a.args.filter((x) => !x.in || x.in === 'body')
  if (params.length) {
    lines.push(`${ind(3)}parameters:`)
    for (const p of params) {
      lines.push(`${ind(4)}- name: ${quoted(p.name)}`, `${ind(5)}in: ${p.in}`, `${ind(5)}required: ${p.in === 'path' || p.required}`)
      const d = txt(p.description)
      if (d.trim()) lines.push(`${ind(5)}description: ${quoted(d)}`)
      lines.push(`${ind(5)}schema:`, ...schemaLines(p.type, 6))
    }
  }
  if (body.length) {
    lines.push(`${ind(3)}requestBody:`, `${ind(4)}required: true`, `${ind(4)}content:`, `${ind(5)}application/json:`, `${ind(6)}schema:`, ...objectLines(body, 7, txt))
  }
  lines.push(`${ind(3)}responses:`)
  const ok = a.statuses.find((s) => s.code < 300)
  const okCode = ok?.code ?? (a.method === 'POST' ? 201 : a.method === 'DELETE' ? 204 : 200)
  lines.push(`${ind(4)}${quoted(String(okCode))}:`, `${ind(5)}description: ${quoted(txt(ok?.description) || txt(a.response) || 'OK')}`)
  if (okCode !== 204 && (a.returns.trim() || a.members.length)) {
    lines.push(`${ind(5)}content:`, `${ind(6)}application/json:`, `${ind(7)}schema:`)
    lines.push(...(a.members.length ? objectLines(a.members, 8, txt) : schemaLines(a.returns, 8)))
  }
  for (const s of a.statuses) if (s !== ok) lines.push(`${ind(4)}${quoted(String(s.code))}:`, `${ind(5)}description: ${quoted(txt(s.description) || String(s.code))}`)
  return lines.join('\n')
}

const PROTO_SCALARS = new Set(['double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'bool', 'string', 'bytes'])
function protoField(f: WsApiField, n: number): string {
  let t = f.type.trim().replace(/!+$/g, '') || 'string'
  const arr = /^\[(.+)\]$/.exec(t) ?? /^(.+)\[\]$/.exec(t)
  if (arr) t = `repeated ${arr[1]}`
  else if (!f.required && PROTO_SCALARS.has(t)) t = `optional ${t}`
  return `${t} ${f.name} = ${n};`
}
const pascal = (s: string) => s.replace(/(^|[_\-\s.]+)([a-zA-Z])/g, (_, __, c: string) => c.toUpperCase())

function protoSnippet(a: WsApi, txt: ApiTextOf): string {
  const lines: string[] = []
  const comment = (t: Text | null | undefined, depth: number) => {
    const s = txt(t)
    if (s.trim()) lines.push(`${ind(depth)}// ${oneLine(s)}`)
  }
  const message = (name: string, fields: WsApiField[]) => {
    lines.push(`message ${name} {`)
    fields.forEach((f, i) => {
      comment(f.description, 1)
      lines.push(`${ind(1)}${protoField(f, i + 1)}${f.mark === 'existing' ? '' : ` // ${f.mark}`}`)
    })
    lines.push('}')
  }
  if (a.apiKind === 'rpc') {
    const dot = a.name.lastIndexOf('.')
    const service = dot > 0 ? a.name.slice(0, dot) : 'Service'
    const method = dot > 0 ? a.name.slice(dot + 1) : a.name || 'Call'
    const req = a.args.length ? `${pascal(method)}Request` : 'google.protobuf.Empty'
    const res = a.returns.trim() || `${pascal(method)}Response`
    lines.push(`service ${service} {`)
    comment(a.title, 1)
    lines.push(`${ind(1)}rpc ${method} (${req}) returns (${res});`, '}')
    if (a.args.length) {
      lines.push('')
      message(req, a.args)
    }
    if (a.members.length && !a.returns.trim()) {
      lines.push('')
      message(res, a.members)
    }
  } else if (a.apiKind === 'enum') {
    comment(a.title, 0)
    lines.push(`enum ${a.name} {`)
    a.members.forEach((m, i) => lines.push(`${ind(1)}${m.name} = ${i};`))
    lines.push('}')
  } else {
    comment(a.title, 0)
    message(a.name || 'Message', a.members)
  }
  return lines.join('\n')
}

function asyncSnippet(a: WsApi, txt: ApiTextOf): string {
  const channel = a.style === 'websocket' ? a.path || a.name : a.name || a.path
  const lines = ['channels:', `${ind(1)}${quoted(channel)}:`]
  if (txt(a.title).trim()) lines.push(`${ind(2)}description: ${quoted(txt(a.title))}`)
  lines.push(`${ind(2)}messages:`, `${ind(3)}${quoted(a.style === 'websocket' ? a.name || 'message' : pascal(a.name.split(/[./:]/).pop() || 'Event'))}:`)
  if (a.returns.trim() && !a.members.length) lines.push(`${ind(4)}payload:`, ...schemaLines(a.returns, 5))
  else lines.push(`${ind(4)}payload:`, ...objectLines(a.members, 5, txt))
  return lines.join('\n')
}

/** The element as its spec says it (GraphQL SDL, OpenAPI, proto, AsyncAPI), made by code from the model. */
export function apiSnippet(a: WsApi, txt: ApiTextOf = team): ApiSnippet {
  switch (a.style) {
    case 'graphql':
      return { lang: 'graphql', text: graphqlSnippet(a, txt) }
    case 'grpc':
      return { lang: 'proto', text: protoSnippet(a, txt) }
    case 'event':
    case 'websocket':
      if (a.apiKind === 'type') return { lang: 'yaml', text: ['components:', `${ind(1)}schemas:`, `${ind(2)}${quoted(a.name)}:`, ...objectLines(a.members, 3, txt)].join('\n') }
      return { lang: 'yaml', text: asyncSnippet(a, txt) }
    default:
      return { lang: 'yaml', text: openApiSnippet(a, txt) }
  }
}

/** The language of a made-up example: JSON when it parses as JSON, else the element's spec language. */
export function exampleLang(a: WsApi): ApiSnippet['lang'] | 'json' {
  const s = a.example.trim()
  if (/^[[{]/.test(s)) {
    try {
      JSON.parse(s)
      return 'json'
    } catch {
      // not JSON: shown in the spec's language
    }
  }
  return apiSnippet(a).lang
}

// ---------------------------------------------------------------------------------------------------------------
// A small highlighter (the portal draws tokens as text: nothing here becomes HTML)

export type CodeToken = { kind: 'kw' | 'type' | 'str' | 'com' | 'num' | 'key' | 'punct' | 'plain'; text: string }

const KEYWORDS: Record<string, Set<string>> = {
  graphql: new Set(['type', 'input', 'enum', 'extend', 'query', 'mutation', 'subscription', 'schema', 'interface', 'union', 'scalar', 'implements', 'directive', 'fragment', 'on', 'true', 'false', 'null']),
  proto: new Set(['syntax', 'package', 'import', 'service', 'rpc', 'returns', 'message', 'enum', 'repeated', 'optional', 'map', 'oneof', 'stream', 'reserved', 'option', 'true', 'false']),
  yaml: new Set(['true', 'false', 'null']),
  json: new Set(['true', 'false', 'null']),
}

/** Code as tokens for highlighting: comments, strings, numbers, keywords, type names (capitalised) and YAML keys. */
export function highlightCode(code: string, lang: string): CodeToken[] {
  const kw = KEYWORDS[lang] ?? new Set<string>()
  const comment = lang === 'proto' ? '//[^\\n]*' : lang === 'json' ? '(?!)' : '#[^\\n]*'
  const key = lang === 'yaml' ? '(?<=^[ \\t-]*)(?:"(?:[^"\\\\\\n]|\\\\.)*"|[$A-Za-z0-9_./{}\\-]+)(?=:(?:\\s|$))' : '(?!)'
  const re = new RegExp(`(${comment})|(${key})|("(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*')|(\\b-?\\d+(?:\\.\\d+)?\\b)|([A-Za-z_][A-Za-z0-9_]*)|([{}()\\[\\]:;,=!|<>]+)`, 'gm')
  const out: CodeToken[] = []
  let last = 0
  const push = (kind: CodeToken['kind'], text: string) => {
    const prev = out.at(-1)
    if (prev && prev.kind === kind) prev.text += text
    else out.push({ kind, text })
  }
  for (const m of code.matchAll(re)) {
    if (m.index! > last) push('plain', code.slice(last, m.index))
    const [all, com, k, str, num, word] = m
    if (com) push('com', all)
    else if (k) push('key', all)
    else if (str) push(lang === 'json' && /^\s*:/.test(code.slice(m.index! + all.length)) ? 'key' : 'str', all)
    else if (num) push('num', all)
    else if (word) push(kw.has(word) ? 'kw' : lang !== 'yaml' && lang !== 'json' && /^[A-Z]/.test(word) ? 'type' : 'plain', all)
    else push('punct', all)
    last = m.index! + all.length
  }
  if (last < code.length) push('plain', code.slice(last))
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Which styles a project uses

const STYLE_SIGNS: Record<ApiStyle, RegExp[]> = {
  graphql: [/\.graphqls?\b/i, /\bgraphql\b/i, /@(?:Query|Mutation|Schema)Mapping\b/, /\bapollo\b/i],
  rest: [/\b(?:openapi|swagger)\b/i, /@(?:Rest)?Controller\b/, /@(?:Get|Post|Put|Patch|Delete|Request)Mapping\b/, /\bREST\b/, /\b(?:express|fastify)\b/i],
  grpc: [/\.proto\b/i, /\bgrpc\b/i, /\bprotobuf\b/i],
  event: [/\bkafka\b/i, /\brabbitmq\b/i, /\bamqp\b/i, /@(?:Kafka|Rabbit|Jms)Listener\b/, /\b(?:nats|pub\/?sub|eventbridge|sqs|sns)\b/i],
  websocket: [/\bwebsockets?\b/i, /\bsocket\.io\b/i, /@MessageMapping\b/, /\bstomp\b/i],
}

/**
 * The API styles a text names (an exploration report, file paths), most signs first: what the project's code uses,
 * so the design follows it rather than assuming REST. Empty when nothing names one.
 */
export function detectApiStyles(text: string): ApiStyle[] {
  const scored = API_STYLES.map((s) => ({ s, n: STYLE_SIGNS[s].reduce((sum, re) => sum + (text.match(new RegExp(re.source, `${re.flags.replace('g', '')}g`))?.length ?? 0), 0) }))
  return scored
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .map((x) => x.s)
}
