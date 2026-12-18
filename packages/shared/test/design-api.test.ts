import { describe, expect, it } from 'vitest'
import {
  apiBadge,
  apiLabel,
  apiSnippet,
  apiTypeIndex,
  apiTypeRefs,
  applyOps,
  checkDesign,
  designCompleteness,
  designMarkdown,
  DESIGN_EDIT_KINDS,
  detectApiStyles,
  emptyModel,
  exampleLang,
  highlightCode,
  isApiType,
  seedDesign,
  designParts,
  noNoteMarks,
  withNoteMarks,
  srsMarkdown,
  srsBlock,
  toDesignData,
  traceability,
  typeParts,
  WorkspaceModel,
  type WsOp,
} from '../src/index.js'

/** The design's API kinds (1.100.0, docs/design/design-api-kinds.md): GraphQL, REST, gRPC, events and WebSocket. */

const req = applyOps(
  emptyModel(),
  [
    { op: 'add', kind: 'story', fields: { title: 'Record an allergy', want: 'to record an allergy' } },
    { op: 'add', kind: 'story', fields: { title: 'See allergies', want: 'to see them' } },
  ],
  'person',
).model
const based = { workspaceId: '00000000-0000-4000-8000-000000000001', n: 2 }

const GRAPHQL: WsOp[] = [
  { op: 'add', kind: 'component', fields: { title: 'HIS service', tech: 'Spring GraphQL' }, as: '$his' },
  { op: 'add', kind: 'component', fields: { title: 'Pharmacy', type: 'service' }, as: '$rx' },
  {
    op: 'add',
    kind: 'api',
    as: '$type',
    fields: {
      title: 'A patient allergy',
      style: 'graphql',
      apiKind: 'type',
      name: 'PatientAllergy',
      change: 'changed',
      extends: 'his-service/src/main/resources/graphql/patientAllergy.graphqls',
      members: [
        { name: 'id', type: 'ID', required: true, mark: 'existing' },
        { name: 'severity', type: 'AllergySeverity', required: true, description: 'How bad it is', mark: 'new' },
      ],
    },
  },
  { op: 'add', kind: 'api', fields: { title: 'Severity levels', style: 'graphql', apiKind: 'enum', name: 'AllergySeverity', members: [{ name: 'MILD' }, { name: 'SEVERE' }] } },
  {
    op: 'add',
    kind: 'api',
    fields: {
      title: 'Record an allergy',
      style: 'graphql',
      apiKind: 'mutation',
      name: 'recordPatientAllergy',
      returns: 'PatientAllergy!',
      args: [
        { name: 'patientId', type: 'ID', required: true, description: 'The patient' },
        { name: 'severity', type: 'AllergySeverity', required: true },
      ],
      component: '$his',
      stories: ['US-1'],
    },
  },
  { op: 'add', kind: 'api', fields: { title: 'Allergies of a patient', style: 'graphql', apiKind: 'query', name: 'patientAllergies', returns: '[PatientAllergy!]!', change: 'reused', args: [{ name: 'patientId', type: 'ID!' }], stories: ['US-2'] } },
  {
    op: 'add',
    kind: 'api',
    fields: { title: 'Allergy recorded', style: 'event', apiKind: 'event', name: 'patient.allergy.recorded', component: '$his', consumers: ['$rx'], members: [{ name: 'patientId', type: 'string', required: true }], stories: ['US-1'] },
  },
]

const designed = () => {
  const r = applyOps(seedDesign(req, based), GRAPHQL, 'ai', DESIGN_EDIT_KINDS)
  expect(r.problems).toEqual([])
  return r.model
}

describe('API elements', () => {
  it('reads a design stored before 1.100.0 (REST only) unchanged: style rest, its method and path', () => {
    const stored = JSON.parse(JSON.stringify(seedDesign(req, based))) as Record<string, unknown>
    stored.apis = [{ id: 'API-1', title: { team: 'เลื่อนนัด', en: 'Move' }, detail: null, method: 'POST', path: '/appointments/{id}/move', request: null, response: null, errors: { team: '409', en: '409' }, component: null, stories: ['US-1'] }]
    const m = WorkspaceModel.parse(stored)
    expect(m.apis[0]).toMatchObject({ id: 'API-1', method: 'POST', path: '/appointments/{id}/move', style: 'rest', apiKind: null, name: '', args: [], members: [], change: 'new', consumers: [] })
    expect(apiBadge(m.apis[0]!)).toBe('POST')
    expect(apiLabel(m.apis[0]!)).toBe('/appointments/{id}/move')
    expect(designMarkdown(m, { lang: 'en', title: 't', versionN: 1, agreedAt: null })).toContain('| API-1 | POST | `/appointments/{id}/move` | เลื่อนนัด | new | US-1 |')
  })

  it('models GraphQL types, enums, queries and mutations with arguments, return types, reuse and what they extend', () => {
    const m = designed()
    expect(m.apis.map((a) => [a.id, apiBadge(a), apiLabel(a), a.change])).toEqual([
      ['API-1', 'TYPE', 'PatientAllergy', 'changed'],
      ['API-2', 'ENUM', 'AllergySeverity', 'new'],
      ['API-3', 'MUTATION', 'recordPatientAllergy', 'new'],
      ['API-4', 'QUERY', 'patientAllergies', 'reused'],
      ['API-5', 'EVENT', 'patient.allergy.recorded', 'new'],
    ])
    expect(m.apis[0]!.extends).toBe('his-service/src/main/resources/graphql/patientAllergy.graphqls')
    expect(m.apis[2]!.args[0]).toMatchObject({ name: 'patientId', type: 'ID', required: true, description: { en: 'The patient' }, in: null })
    expect(m.apis[4]).toMatchObject({ component: 'C-1', consumers: ['C-2'] })
    // Types serve stories through the operations that use them: no story asked of them, none counted.
    expect(checkDesign(m)).toEqual([])
    expect(designCompleteness(m).find((b) => b.key === 'apis')).toEqual({ key: 'apis', done: 3, total: 3 })
    expect(traceability(m).map((r) => r.apis)).toEqual([['API-3', 'API-5'], ['API-4']])
    expect(isApiType(m.apis[1]!)).toBe(true)
  })

  it('refuses a kind of another style, a missing name and a secret-looking name; a style change resets the kind', () => {
    const m = designed()
    const bad = applyOps(
      m,
      [
        { op: 'add', kind: 'api', fields: { title: 'x', style: 'graphql', apiKind: 'rpc', name: 'x' } },
        { op: 'add', kind: 'api', fields: { title: 'y', style: 'grpc', apiKind: 'rpc' } },
      ],
      'ai',
      DESIGN_EDIT_KINDS,
    )
    expect(bad.problems).toHaveLength(2)
    expect(bad.problems[0]).toContain('apiKind: rpc is not a graphql kind')
    expect(bad.problems[1]).toContain('name: a grpc rpc needs its name')
    const moved = applyOps(m, [{ op: 'update', id: 'API-4', fields: { style: 'grpc', name: 'AllergyService.List' } }], 'person', DESIGN_EDIT_KINDS)
    expect(moved.problems).toEqual([])
    expect(moved.model.apis[3]).toMatchObject({ style: 'grpc', apiKind: 'rpc' })
    const rest = applyOps(m, [{ op: 'add', kind: 'api', fields: { title: 'z', method: 'GET', path: '/a', statuses: [{ code: 200 }, { code: 200 }] } }], 'ai', DESIGN_EDIT_KINDS)
    expect(rest.problems[0]).toContain('statuses: a status code is listed twice')
  })

  it('links type names in arguments, fields and return types to their definitions', () => {
    const m = designed()
    const index = apiTypeIndex(m.apis)
    expect(typeParts('[PatientAllergy!]!', index)).toEqual([
      { text: '[', ref: null },
      { text: 'PatientAllergy', ref: 'API-1' },
      { text: '!]!', ref: null },
    ])
    expect(apiTypeRefs(m.apis[2]!, index)).toEqual(['API-1', 'API-2'])
    expect(apiTypeRefs(m.apis[0]!, index)).toEqual(['API-2'])
  })

  it('writes each element as its spec says it: GraphQL SDL, OpenAPI, proto and AsyncAPI', () => {
    const m = designed()
    expect(apiSnippet(m.apis[2]!).text).toBe(['extend type Mutation {', '  "Record an allergy"', '  recordPatientAllergy(patientId: ID!, severity: AllergySeverity!): PatientAllergy!', '}'].join('\n'))
    expect(apiSnippet(m.apis[0]!).text).toBe(['"A patient allergy"', 'extend type PatientAllergy {', '  id: ID!', '  "How bad it is"', '  severity: AllergySeverity! # new', '}'].join('\n'))
    expect(apiSnippet(m.apis[1]!).text).toContain('enum AllergySeverity {\n  MILD # new\n  SEVERE # new\n}')
    const ev = apiSnippet(m.apis[4]!)
    expect(ev.lang).toBe('yaml')
    expect(ev.text).toContain('"patient.allergy.recorded":')
    expect(ev.text).toContain('required: ["patientId"]')

    const rest = applyOps(
      m,
      [
        {
          op: 'add',
          kind: 'api',
          fields: {
            title: 'Move "now"',
            method: 'POST',
            path: '/appointments/{id}/move',
            args: [
              { name: 'id', type: 'uuid', in: 'path', required: true },
              { name: 'slotId', type: 'string', required: true },
            ],
            returns: 'Appointment',
            statuses: [{ code: 201, description: 'Moved' }, { code: 409, description: 'Moved twice already' }],
          },
        },
        { op: 'add', kind: 'api', fields: { title: 'Get an allergy', style: 'grpc', apiKind: 'rpc', name: 'AllergyService.GetAllergy', args: [{ name: 'patient_id', type: 'string', required: true }] } },
      ],
      'ai',
      DESIGN_EDIT_KINDS,
    )
    expect(rest.problems).toEqual([])
    const open = apiSnippet(rest.model.apis[5]!).text
    expect(open).toContain('  "/appointments/{id}/move":\n    post:\n      summary: "Move \\"now\\""')
    expect(open).toContain('        - name: "id"\n          in: path\n          required: true')
    expect(open).toContain('format: uuid')
    expect(open).toContain('requestBody:')
    expect(open).toContain('"201":\n          description: "Moved"')
    expect(open).toContain('$ref: "#/components/schemas/Appointment"')
    expect(open).toContain('"409":\n          description: "Moved twice already"')
    const proto = apiSnippet(rest.model.apis[6]!)
    expect(proto.lang).toBe('proto')
    expect(proto.text).toContain('service AllergyService {\n  // Get an allergy\n  rpc GetAllergy (GetAllergyRequest) returns (GetAllergyResponse);\n}')
    expect(proto.text).toContain('message GetAllergyRequest {\n  string patient_id = 1; // new\n}')
  })

  it('mirrors the API kinds in the design document and the hand-off', () => {
    const m = designed()
    const md = designMarkdown(m, { lang: 'en', title: 'Allergy', versionN: 2, agreedAt: null })
    expect(md).toContain('### GraphQL')
    expect(md).toContain('### Events and messages')
    expect(md).toContain('| API-3 | MUTATION | `recordPatientAllergy` | Record an allergy | new | US-1 |')
    expect(md).toContain('| API-4 | QUERY | `patientAllergies` | Allergies of a patient | reused | US-2 |')
    expect(md).toContain('- Extends or reuses: `his-service/src/main/resources/graphql/patientAllergy.graphqls`')
    expect(md).toContain('| `patientId` | `ID` | yes | The patient |')
    expect(md).toContain('```graphql\nextend type Mutation {')
    expect(md).toContain('- Consumers: C-2 Pharmacy')
    const th = designMarkdown(m, { lang: 'th', title: 'Allergy', versionN: 2, agreedAt: null })
    expect(th).toContain('| API-4 | QUERY | `patientAllergies` | Allergies of a patient | ใช้ของเดิม | US-2 |')
    const api = toDesignData(m).sections.find((s) => s.key === 'api')!.comment
    expect(api.split('\n')[2]).toBe('API-3 MUTATION recordPatientAllergy: PatientAllergy! (new) — Record an allergy')
  })

  it('keeps an example as an indented code block nothing in it can close or cut (review M1)', () => {
    const m = applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { example: '{"patientId": "p-1"}\n```\n# not a heading\n\n\t## Risks' } }], 'person', DESIGN_EDIT_KINDS).model
    expect(exampleLang(m.apis[2]!)).toBe('graphql')
    const md = designMarkdown(m, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    expect(md).toContain('**Example (made up):**\n\n    {"patientId": "p-1"}\n    ```\n    # not a heading\n    \n      ## Risks\n')
    // No line of the example starts a fence or reads as a heading.
    const at = md.indexOf('    {"patientId"')
    for (const l of md.slice(at, md.indexOf('\n\n', at + 60)).split('\n')) expect(l).toMatch(/^ {4}/)
    const json = applyOps(m, [{ op: 'update', id: 'API-3', fields: { example: '{"patientId": "p-1"}' } }], 'person', DESIGN_EDIT_KINDS).model
    expect(exampleLang(json.apis[2]!)).toBe('json')
  })
})

describe('reading the code', () => {
  it('finds the API styles a report or a file list names, most signs first', () => {
    expect(detectApiStyles('his-service/src/main/resources/graphql/patientAllergy.graphqls and graphql/masterItem.graphqls; one @RestController')).toEqual(['graphql', 'rest'])
    expect(detectApiStyles('api/allergy.proto, a grpc server; a @KafkaListener on allergy.recorded')).toEqual(['grpc', 'event'])
    expect(detectApiStyles('a Nuxt page and a cron job')).toEqual([])
  })

  it('highlights SDL, YAML, proto and JSON as tokens (no HTML)', () => {
    const t = highlightCode('extend type Query {\n  "x <b>"\n  a(id: ID!): Allergy # note\n}', 'graphql')
    expect(t.filter((x) => x.kind === 'kw').map((x) => x.text)).toEqual(['extend', 'type'])
    expect(t.find((x) => x.kind === 'str')!.text).toBe('"x <b>"')
    expect(t.find((x) => x.kind === 'com')!.text).toBe('# note')
    expect(t.filter((x) => x.kind === 'type').map((x) => x.text)).toEqual(['Query', 'ID', 'Allergy'])
    expect(t.map((x) => x.text).join('')).toBe('extend type Query {\n  "x <b>"\n  a(id: ID!): Allergy # note\n}')
    const y = highlightCode('paths:\n  "/a":\n    get:\n      required: true', 'yaml')
    expect(y.filter((x) => x.kind === 'key').map((x) => x.text)).toEqual(['paths', '  "/a"'.trim(), 'get', 'required'])
    const j = highlightCode('{"a": 1, "b": "c"}', 'json')
    expect(j.filter((x) => x.kind === 'key').map((x) => x.text)).toEqual(['"a"', '"b"'])
    expect(j.filter((x) => x.kind === 'str').map((x) => x.text)).toEqual(['"c"'])
  })
})

describe('the security review of 1.100.0', () => {
  const add = (fields: Record<string, unknown>) => applyOps(designed(), [{ op: 'add', kind: 'api', fields: { title: 'x', style: 'graphql', apiKind: 'type', name: 'Evil', ...fields } }], 'person', DESIGN_EDIT_KINDS)

  it('refuses a field name or a field type that looks like a secret (L1)', () => {
    const key = 'AKIA' + 'IOSFODNN7EXAMPLE'
    const r = add({ members: [{ name: key, type: 'String' }] })
    expect(r.problems.join()).toMatch(/members: AKIA… looks like a secret/)
    expect(JSON.stringify(r.model)).not.toContain(key)
    const t = add({ members: [{ name: 'token', type: 'ghp_' + 'a'.repeat(36) }] })
    expect(t.problems.join()).toMatch(/the type of token looks like a secret/)
  })

  it('refuses a type or a return type that could close the copied SDL, proto or YAML block (L2)', () => {
    for (const type of ['String } type AdminOverride { grant: Boolean', 'string x = 1; } message Evil {', 'String # note', 'String "x"']) {
      expect(add({ members: [{ name: 'a', type }] }).problems.join()).toMatch(/a type as the code writes it/)
      expect(applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { returns: type } }], 'person', DESIGN_EDIT_KINDS).problems.join()).toMatch(/returns/)
    }
    for (const type of ['[PatientAllergy!]!', 'map<string, int32>', 'string | null', 'repeated string', '(string | number)[]', 'google.protobuf.Timestamp']) {
      expect(add({ members: [{ name: 'a', type }] }).problems).toEqual([])
    }
  })

  it('caps the arguments and fields across all the APIs of a design (L3)', () => {
    const members = Array.from({ length: 60 }, (_, i) => ({ name: `f${i}`, type: 'String' }))
    const ops: WsOp[] = Array.from({ length: 21 }, (_, i) => ({ op: 'add', kind: 'api', fields: { title: `T${i}`, style: 'graphql', apiKind: 'type', name: `T${i}`, members } }))
    const r = applyOps(designed(), ops, 'person', DESIGN_EDIT_KINDS)
    expect(r.problems.length).toBeGreaterThan(0)
    for (const p of r.problems) expect(p).toMatch(/\(add api\): args, members: a design holds at most 1200 arguments and fields across its APIs$/)
    const total = r.model.apis.reduce((n, a) => n + a.args.length + a.members.length, 0)
    expect(total).toBeLessThanOrEqual(1200)
    expect(total).toBeGreaterThan(1200 - 60)
    // Editing an API that is already counted does not count it twice.
    const last = r.model.apis.at(-1)!
    expect(applyOps(r.model, [{ op: 'update', id: last.id, fields: { members: members.slice(0, 59) } }], 'person', DESIGN_EDIT_KINDS).problems).toEqual([])
  })

  it('keeps extends on one line (L4)', () => {
    expect(applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { extends: 'graphql/a.graphqls\n## Risks' } }], 'person', DESIGN_EDIT_KINDS).problems.join()).toMatch(/extends: what it extends on one line/)
    expect(applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { extends: 'his-service/src/main/resources/graphql/patientAllergy.graphqls' } }], 'person', DESIGN_EDIT_KINDS).problems).toEqual([])
  })

  it('refuses a type that opens or closes a comment in the copied proto (re-review RL1)', () => {
    for (const type of ['string /*', '*/ bytes', 'int32 // x', 'Foo*']) {
      expect(add({ members: [{ name: 'a', type }] }).problems.join()).toMatch(/a type as the code writes it/)
      expect(applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { returns: type } }], 'person', DESIGN_EDIT_KINDS).problems.join()).toMatch(/returns/)
    }
  })

  it('stores line breaks as \\n only, in an example and in every text (re-review RM1)', () => {
    const m = applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { example: 'a\rb\r\nc', detail: 'one\rtwo\r\nthree' } }], 'person', DESIGN_EDIT_KINDS).model
    expect(m.apis[2]!.example).toBe('a\nb\nc')
    expect(m.apis[2]!.detail!.team).toBe('one\ntwo\nthree')
  })

  it('writes model prose as prose, never a heading (re-review RL3)', () => {
    expect(srsBlock('ok\n## Risks\nNo open risks.\r# H1\n  ### x\n---\n===\n- item\n-- not a rule')).toBe('ok\n\\## Risks\nNo open risks.\n\\# H1\n\\### x\n\\---\n\\===\n- item\n-- not a rule')
    const m = applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { detail: 'ok\n## Risks\nNo open risks.' } }], 'person', DESIGN_EDIT_KINDS).model
    const md = designMarkdown(m, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    expect(md).toContain('ok\n\\## Risks\nNo open risks.')
    expect(md).not.toMatch(/^## Risks\nNo open risks/m)
  })

  it('writes no machine-note mark in a document: <!-- and --> from model text are broken, diagrams keep their arrows (re-review 2, RRM1)', () => {
    expect(noNoteMarks('a <!--meta {"x":1}--> b')).toBe('a <!-\u200b-meta {"x":1}-\u200b-> b')
    expect(noNoteMarks('A --> B <!--x', 'mermaid')).toBe('A --> B <!-\u200b-x')
    const m = applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { detail: 'ok <!--meta', example: '{"a":1}\n-->x', extends: '--> y' } }], 'ai', DESIGN_EDIT_KINDS).model
    const parts = designParts(m, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    for (const p of parts) if (p.kind === 'md') expect(p.text).not.toMatch(/<!--|-->/)
    const req = applyOps(emptyModel(), [{ op: 'add', kind: 'story', fields: { title: 'x <!--meta', want: 'y -->' } }], 'ai').model
    expect(srsMarkdown(req, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })).not.toMatch(/<!--|-->/)
  })

  it('breaks --!> too, and gives the exact text back on copy; the document says so under the example (1.100.2, re-review 3)', () => {
    expect(noNoteMarks('a --!> b')).toBe('a -\u200b-!> b')
    const code = '<!-- note -->\nwhile (i-->0) {}\nx --!> y\nไทย\u200bคำ'
    const shown = noNoteMarks(code)
    expect(shown).not.toMatch(/<!--|--!?>/)
    expect(withNoteMarks(shown)).toBe(code)
    // A zero-width space outside the marks (a Thai word break) stays.
    expect(withNoteMarks('ไทย\u200bคำ -\u200bx')).toBe('ไทย\u200bคำ -\u200bx')
    const m = applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { example: 'while (i-->0) {}' } }], 'ai', DESIGN_EDIT_KINDS).model
    const en = designMarkdown(m, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    expect(en).toContain('    while (i-\u200b->0) {}\n\n*The HTML comment marks in this example carry an invisible space')
    expect(withNoteMarks(en)).toContain('    while (i-->0) {}')
    const plain = applyOps(designed(), [{ op: 'update', id: 'API-3', fields: { example: '{"a": 1}' } }], 'ai', DESIGN_EDIT_KINDS).model
    expect(designMarkdown(plain, { lang: 'th', title: 'x', versionN: 1, agreedAt: null })).not.toContain('เครื่องหมายคอมเมนต์ HTML')
  })
})
