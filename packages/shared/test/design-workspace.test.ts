import { describe, expect, it } from 'vitest'
import {
  applyOps,
  checkDesign,
  componentMermaid,
  designChecks,
  designMarkdown,
  designParts,
  DESIGN_EDIT_KINDS,
  diffModels,
  emptyModel,
  impactOps,
  kindsFor,
  pathsInReport,
  rebaseDesign,
  REQUIREMENT_KINDS,
  seedDesign,
  sequenceLabel,
  sequenceMermaid,
  toDesignData,
  traceability,
  unknownIdsIn,
  WorkspaceModel,
  type WsOp,
} from '../src/index.js'

/** The design workspace's model (1.92.0, docs/design/requirements-workspace.md phase 3). */

const req = (() => {
  const r = applyOps(
    emptyModel(),
    [
      { op: 'add', kind: 'actor', fields: { title: 'Patient' } },
      { op: 'add', kind: 'story', fields: { title: 'Reschedule', role: 'patient', want: 'to move my appointment' } },
      { op: 'add', kind: 'story', fields: { title: 'See moved appointments', want: 'to see them' } },
      { op: 'add', kind: 'question', fields: { title: 'Do holidays count?' } },
    ],
    'person',
  )
  expect(r.problems).toEqual([])
  return r.model
})()

const based = { workspaceId: '00000000-0000-4000-8000-000000000001', n: 4 }

const DRAFT: WsOp[] = [
  { op: 'add', kind: 'component', fields: { title: 'Appointments DB', type: 'database' }, as: '$db' },
  { op: 'add', kind: 'component', fields: { title: 'Appointment service', tech: 'Node', uses: [{ to: '$db', label: 'writes' }] }, as: '$svc' },
  { op: 'add', kind: 'table', fields: { title: 'appointment_moves', existing: false, columns: [{ name: 'id', type: 'uuid', key: 'pk', nullable: false }], stories: ['US-1'] } },
  { op: 'add', kind: 'api', fields: { title: 'Move an appointment', method: 'POST', path: '/appointments/{id}/move', component: '$svc', stories: ['US-1'] } },
  { op: 'add', kind: 'sequence', fields: { title: 'Move', participants: ['A-1', '$svc', '$db'], messages: [{ from: 'A-1', to: '$svc', label: 'move' }, { from: '$svc', to: '$db', label: 'update', group: 'tx' }], stories: ['US-1'] } },
  { op: 'add', kind: 'decision', fields: { title: 'Keep one queue', context: 'SMS', options: [{ title: 'Direct SMS', why: 'two paths' }] } },
  { op: 'add', kind: 'risk', fields: { title: 'Double booking', level: 'high' } },
  { op: 'add', kind: 'impact', fields: { title: 'src/appointments/service.ts', area: 'file' } },
]

const designed = () => {
  const r = applyOps(seedDesign(req, based), DRAFT, 'ai', DESIGN_EDIT_KINDS)
  expect(r.problems).toEqual([])
  return r.model
}

describe('design model', () => {
  it('seeds from the agreed requirement without its questions, pointing at the version', () => {
    const m = seedDesign(req, based)
    expect(m.basedOn).toEqual(based)
    expect(m.stories.map((s) => s.id)).toEqual(['US-1', 'US-2'])
    expect(m.questions).toEqual([])
    expect(m.components).toEqual([])
  })

  it('operations build every design kind with ids by code; code names are never translated', () => {
    const r = applyOps(seedDesign(req, based), DRAFT, 'ai', DESIGN_EDIT_KINDS)
    const m = r.model
    expect(m.components.map((c) => c.id)).toEqual(['C-1', 'C-2'])
    expect(m.components[1]!.uses).toMatchObject([{ to: 'C-1', label: { en: 'writes' } }])
    expect(m.tables[0]).toMatchObject({ id: 'TB-1', title: { team: 'appointment_moves', en: 'appointment_moves' }, columns: [{ name: 'id', key: 'pk', nullable: false, mark: 'new' }] })
    expect(m.apis[0]).toMatchObject({ id: 'API-1', component: 'C-2' })
    expect(m.sequences[0]!.participants).toEqual(['A-1', 'C-2', 'C-1'])
    expect(m.impacts[0]!.title).toEqual({ team: 'src/appointments/service.ts', en: 'src/appointments/service.ts' })
    // Table and impact names are not sent for translation; the API's title is.
    const sent = r.texts.map((t) => t.en)
    expect(sent).not.toContain('appointment_moves')
    expect(sent).not.toContain('src/appointments/service.ts')
    expect(sent).toContain('Move an appointment')
  })

  it('refuses references that do not hold, and kinds the workspace may not change', () => {
    const m = designed()
    const r = applyOps(
      m,
      [
        { op: 'add', kind: 'component', fields: { title: 'X', uses: [{ to: 'US-1' }] } },
        { op: 'add', kind: 'sequence', fields: { title: 'S', participants: ['C-1'], messages: [{ from: 'C-1', to: 'C-2', label: 'x' }] } },
        { op: 'add', kind: 'table', fields: { title: 'bad name' } },
        { op: 'add', kind: 'table', fields: { title: 't', columns: [{ name: 'a' }, { name: 'A' }] } },
        { op: 'add', kind: 'api', fields: { title: 'x', path: 'no-slash' } },
        { op: 'add', kind: 'api', fields: { title: 'x', stories: ['US-9'] } },
        { op: 'update', id: 'US-1', fields: { title: 'changed' } },
        { op: 'add', kind: 'story', fields: { title: 'new story' } },
      ],
      'ai',
      DESIGN_EDIT_KINDS,
    )
    expect(r.touched).toEqual([])
    expect(r.problems).toEqual([
      expect.stringContaining('uses: US-1 is not a component'),
      expect.stringContaining('C-1 → C-2 is not between two participants'),
      expect.stringContaining('a table name'),
      expect.stringContaining('two columns have the same name'),
      expect.stringContaining('a path starting with /'),
      expect.stringContaining('stories: US-9 does not exist'),
      expect.stringContaining('US-1 cannot be changed in this workspace'),
      expect.stringContaining('a story cannot be added in this workspace'),
    ])
    // The requirements workspace may not add design elements.
    expect(applyOps(req, [{ op: 'add', kind: 'component', fields: { title: 'x' } }], 'person', REQUIREMENT_KINDS).problems).toEqual([expect.stringContaining('a component cannot be added')])
    expect(kindsFor('design')).toContain('question')
    expect(kindsFor('requirements')).not.toContain('api')
  })

  it('masks secrets in the tech and a column type, and refuses an API path that holds one (security review of #179, L1)', () => {
    const m = designed()
    const r = applyOps(
      m,
      [
        { op: 'add', kind: 'component', fields: { title: 'Store', tech: 'Postgres (postgres://app:S3cr3tPass@db.internal:5432/app)' } },
        { op: 'add', kind: 'table', fields: { title: 'hooks', columns: [{ name: 'token', type: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }] } },
      ],
      'person',
      DESIGN_EDIT_KINDS,
    )
    expect(r.problems).toEqual([])
    const comp = r.model.components.find((c) => c.title.team === 'Store')!
    expect(comp.tech).toContain('Postgres')
    expect(comp.tech).not.toContain('S3cr3tPass')
    const col = r.model.tables.find((t) => t.title.team === 'hooks')!.columns[0]!
    expect(col.type).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
    // Ordinary values are kept as written.
    expect(m.components.find((c) => c.tech === 'Node')).toBeTruthy()
    expect(m.tables[0]!.columns[0]!.type).toBe('uuid')
    const p = applyOps(m, [{ op: 'add', kind: 'api', fields: { title: 'hook', path: '/hooks/ghp_abcdefghijklmnopqrstuvwxyz0123456789' } }], 'ai', DESIGN_EDIT_KINDS)
    expect(p.touched).toEqual([])
    expect(p.problems).toEqual([expect.stringContaining('path: looks like a secret')])
    expect(applyOps(m, [{ op: 'add', kind: 'api', fields: { title: 'ok', path: '/api/v1/orders/{id}' } }], 'ai', DESIGN_EDIT_KINDS).problems).toEqual([])
  })

  it('removing an element clears design references to it', () => {
    const m = applyOps(designed(), [{ op: 'remove', id: 'C-1' }], 'person', DESIGN_EDIT_KINDS).model
    expect(m.components[0]!.uses).toEqual([])
    expect(m.sequences[0]!.participants).toEqual(['A-1', 'C-2'])
    expect(m.sequences[0]!.messages).toHaveLength(1)
  })

  it('diffs design elements like any other', () => {
    const a = designed()
    const b = applyOps(a, [{ op: 'update', id: 'API-1', fields: { method: 'PATCH' } }, { op: 'remove', id: 'R-1' }], 'person', DESIGN_EDIT_KINDS).model
    expect(diffModels(a, b).map((d) => [d.id, d.change, d.fields])).toEqual([
      ['API-1', 'changed', ['method']],
      ['R-1', 'removed', []],
    ])
  })

  it('rebases onto a newer agreed requirement, keeping the design and clearing references to what is gone', () => {
    const m = designed()
    const newer = applyOps(req, [{ op: 'remove', id: 'US-1' }, { op: 'add', kind: 'story', fields: { title: 'Cancel' } }], 'person').model
    const r = rebaseDesign(m, newer, { ...based, n: 5 })
    expect(r.basedOn!.n).toBe(5)
    expect(r.stories.map((s) => s.id)).toEqual(['US-2', 'US-3'])
    expect(r.apis[0]!.stories).toEqual([])
    expect(r.tables[0]!.stories).toEqual([])
    expect(r.components).toHaveLength(2)
    // New design ids never reuse a number the requirement gave out.
    expect(r.seq.US).toBe(3)
  })

  it('traces every story to what carries it; the self-check names what is missing', () => {
    const m = designed()
    expect(traceability(m)).toMatchObject([
      { story: 'US-1', apis: ['API-1'], tables: ['TB-1'], sequences: ['SEQ-1'], carried: true },
      { story: 'US-2', apis: [], carried: false },
    ])
    expect(checkDesign(m)).toEqual(['US-2: no API, table, screen or sequence carries this story', 'R-1: a high risk needs a mitigation'])
    // Screens of the requirement (phase 2) carry stories too.
    const withScreens = WorkspaceModel.parse({ ...m, screens: [{ id: 'S-1', title: { team: 'x', en: 'x' }, stories: ['US-2'] }] }) as WorkspaceModel & { screens?: unknown }
    const asRecord = { ...withScreens, screens: [{ id: 'S-1', title: { team: 'x', en: 'x' }, stories: ['US-2'] }] } as WorkspaceModel
    expect(traceability(asRecord)[1]).toMatchObject({ screens: ['S-1'], carried: true })
  })

  it('reads the files an exploration report names, never URLs or parent paths', () => {
    const text = 'See `apps/api/src/x.ts`, (src/jobs/reminder.ts) and https://example.test/a/b.js or ../etc/passwd.txt; README.md is not a path.'
    expect(pathsInReport(text)).toEqual(['apps/api/src/x.ts', 'src/jobs/reminder.ts'])
    expect(impactOps(text, designed()).map((o) => (o as unknown as { fields: { title: string } }).fields.title)).toEqual(['apps/api/src/x.ts', 'src/jobs/reminder.ts'])
  })
})

describe('design diagrams (Mermaid by code)', () => {
  it('draws components by type with their links, and marks changes', () => {
    const m = designed()
    const code = componentMermaid(m, new Map([['C-2', 'added']]))
    expect(code).toContain('c_C_1[("C-1 Appointments DB")]:::comp')
    expect(code).toContain('c_C_2["C-2 Appointment service · Node"]:::comp')
    expect(code).toContain('c_C_2 -->|"writes"| c_C_1')
    expect(code).toContain('class c_C_2 added')
  })

  it('draws a sequence with groups; labels cannot end a statement, open a directive or name a URL', () => {
    const m = applyOps(designed(), [{ op: 'update', id: 'SEQ-1', fields: { messages: [{ from: 'A-1', to: 'C-2', label: 'go; https://evil.test/%%{init} "x" <b>' }, { from: 'C-2', to: 'C-1', label: 'update', kind: 'async', group: 'tx' }] } }], 'person', DESIGN_EDIT_KINDS).model
    const code = sequenceMermaid(m, 'SEQ-1', new Map([['SEQ-1', 'changed']]))
    expect(code.split('\n')).toEqual([
      'sequenceDiagram',
      '  participant p_A_1 as 👤 Patient',
      '  participant p_C_2 as Appointment service',
      '  participant p_C_1 as Appointments DB',
      '  rect rgb(252, 240, 215)',
      '    p_A_1->>p_C_2: go#59; https#58;//evil.test/#37;#37;#123;init#125; #34;x#34; #60;b#62;',
      '    critical tx',
      '      p_C_2-)p_C_1: update',
      '    end',
      '  end',
    ])
    expect(sequenceLabel('a\nb: c')).toBe('a b#58; c')
  })
})

describe('the design document', () => {
  it('is built from the model; model text is plain text, code names are code spans', () => {
    const m = applyOps(designed(), [{ op: 'update', id: 'API-1', fields: { title: 'Move | see [x](https://evil.test) `code`' } }], 'person', DESIGN_EDIT_KINDS).model
    const md = designMarkdown(m, { lang: 'en', title: 'Online follow-up', versionN: 3, agreedAt: '2026-12-17T00:00:00Z' })
    expect(md).toContain('# System design document: Online follow-up')
    expect(md).toContain('_Design version 3 · agreed 2026-12-17 · based on requirements version 4_')
    expect(md).toContain('### REST')
    expect(md).toContain('| API-1 | POST | `/appointments/{id}/move` | Move \\| see \\[x\\](https\\://evil\\.test) \\`code\\` | new | US-1 |')
    expect(md).toContain('### `appointment_moves` (TB-1, new table)')
    expect(md).toContain('| US-2 See moved appointments | — | — | — | — | ✗ |')
    // Outside code blocks (a spec snippet quotes the title as YAML, where nothing is a link).
    expect(md.replace(/^(`{3,})[^\n]*\n[\s\S]*?^\1$/gm, '')).not.toContain('](https://evil.test)')
    // Only code-made diagrams.
    const parts = designParts(m, { lang: 'th', title: 'x', versionN: 1, agreedAt: null })
    expect(parts.filter((p) => p.kind === 'mermaid')).toHaveLength(2)
    // A spec snippet is code in the Markdown (```yaml), never a diagram.
    expect(parts.filter((p) => p.kind === 'md').every((p) => !p.text.includes('```mermaid'))).toBe(true)
  })

  it('checks before the hand-off, and the design form for the review view', () => {
    const m = designed()
    expect(designChecks(m, false, 2)).toEqual([
      { key: 'agreed', ok: false, count: 0, total: 1 },
      { key: 'traced', ok: false, count: 1, total: 2 },
      { key: 'apis', ok: true, count: 1, total: 1 },
      { key: 'pins', ok: false, count: 2, total: 2 },
      { key: 'questions', ok: true, count: 0, total: 0 },
    ])
    const data = toDesignData(m)
    expect(data.sections.map((s) => s.key)).toEqual(['overview', 'screens', 'data', 'api', 'risks'])
    expect(data.sections[3]!.comment).toBe('API-1 POST /appointments/{id}/move (new) — Move an appointment')
    expect(data.diagram).toEqual({ nodes: [{ id: 'C-1', label: 'Appointments DB' }, { id: 'C-2', label: 'Appointment service' }], edges: [{ from: 'C-2', to: 'C-1', label: 'writes' }] })
    expect(unknownIdsIn('API-1 and API-7', m)).toEqual(['API-7'])
  })
})
