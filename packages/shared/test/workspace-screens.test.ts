import { describe, expect, it } from 'vitest'
import {
  applyOps,
  checkModel,
  emptyModel,
  erMermaid,
  MockFrameMessage,
  mockCsp,
  mockFrameDocument,
  MOCK_RUNTIME,
  MOCK_TAGS,
  scriptJson,
  plainModel,
  srsParts,
  srsMarkdown,
  withScreenImages,
  stateMermaid,
  ScreenPinInput,
  type WorkspaceModel,
  type WsOp,
} from '../src/index.js'

/**
 * Requirements workspace phase 2 (1.93.0): entities, lifecycles and screens in the model, the ER and state pictures
 * drawn by code (labels escaped like the flows), the SRS sections, the requester's plain model and the frame document.
 */
function model(): WorkspaceModel {
  const ops: WsOp[] = [
    { op: 'add', kind: 'actor', fields: { title: 'พยาบาล' } },
    { op: 'add', kind: 'story', fields: { title: 'เลื่อนนัด', role: 'ผู้ป่วย', want: 'เลื่อนนัด', so: 'ไม่ต้องโทร', ac: [{ text: 'ไม่เกิน 2 ครั้ง' }] } },
    { op: 'add', kind: 'rule', fields: { title: 'เลื่อนได้ 2 ครั้ง', stories: ['US-1'] } },
    { op: 'add', kind: 'entity', fields: { title: 'ผู้ป่วย', owner: 'A-1', attributes: [{ name: 'hn', type: 'code', required: true, label: 'เลข HN' }] } },
    {
      op: 'add',
      kind: 'entity',
      fields: { title: 'นัด"]} %%{init:{}}%%', attributes: [{ name: 'at', type: 'datetime', required: true, label: 'วัน"เวลา <b>', example: '12 ม.ค.' }], relations: [{ to: 'E-1', card: 'many-one', label: 'ของ"]' }] },
    },
    {
      op: 'add',
      kind: 'stateMachine',
      fields: {
        title: 'สถานะนัด',
        entity: 'E-2',
        states: [{ id: 'booked', label: 'นัดแล้ว' }, { id: 'moved', label: 'เลื่อน"]-->x' }, { id: 'done', label: 'เสร็จ' }],
        initial: 'booked',
        finals: ['done'],
        transitions: [{ from: 'booked', to: 'moved', event: 'เลื่อน: click', rule: 'BR-1' }, { from: 'moved', to: 'done', event: 'มาตรวจ' }],
      },
    },
    { op: 'add', kind: 'screen', fields: { title: 'นัดของฉัน', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }] } },
  ]
  const r = applyOps(emptyModel(), ops, 'person')
  expect(r.problems).toEqual([])
  return r.model
}

describe('entities, lifecycles and screens', () => {
  it('get ids, keep their rows and refuse what does not hold', () => {
    const m = model()
    expect(m.entities.map((e) => e.id)).toEqual(['E-1', 'E-2'])
    expect(m.stateMachines[0]).toMatchObject({ id: 'SM-1', entity: 'E-2', initial: 'booked', finals: ['done'] })
    expect(m.screens[0]).toMatchObject({ id: 'S-1', stories: ['US-1'], states: [{ id: 'list' }] })
    const bad = (ops: WsOp[]) => applyOps(m, ops, 'person').problems
    expect(bad([{ op: 'add', kind: 'entity', fields: { title: 'x', attributes: [{ name: 'a b' }] } }])).not.toEqual([])
    expect(bad([{ op: 'add', kind: 'entity', fields: { title: 'x', attributes: [{ name: 'a' }, { name: 'A' }] } }])).not.toEqual([])
    expect(bad([{ op: 'add', kind: 'entity', fields: { title: 'x', relations: [{ to: 'E-9' }] } }])).not.toEqual([])
    expect(bad([{ op: 'update', id: 'SM-1', fields: { transitions: [{ from: 'booked', to: 'nowhere' }] } }])).not.toEqual([])
    // Removing a story drops it from the screen; removing an entity drops relations to it.
    const r = applyOps(m, [{ op: 'remove', id: 'US-1' }, { op: 'remove', id: 'E-1' }], 'person')
    expect(r.model.screens[0]!.stories).toEqual([])
    expect(r.model.entities.find((e) => e.id === 'E-2')!.relations).toEqual([])
  })

  it('the self-check names a screen without stories and a state nothing reaches', () => {
    const m = applyOps(model(), [
      { op: 'add', kind: 'screen', fields: { title: 'ว่าง' } },
      { op: 'update', id: 'SM-1', fields: { states: [{ id: 'booked', label: 'a' }, { id: 'moved', label: 'b' }, { id: 'done', label: 'c' }, { id: 'lost', label: 'd' }] } },
    ], 'person').model
    const problems = checkModel(m).join('\n')
    expect(problems).toMatch(/^S-2:/m)
    expect(problems).toMatch(/^SM-1:/m)
  })
})

describe('ER and state pictures', () => {
  it('escape every label (no breaking out of a label, no directives)', () => {
    const er = erMermaid(model())
    expect(er.startsWith('erDiagram')).toBe(true)
    expect(er).not.toContain('%%{')
    expect(er).not.toMatch(/"[^"\n]*"\]\}/)
    expect(er).not.toContain('<b>')
    expect(er).toMatch(/E_2 \|\|--o\{|E_1 \|\|--o\{ E_2|}o--\|\|/)
    const st = stateMermaid(model(), 'SM-1')
    expect(st.startsWith('stateDiagram-v2')).toBe(true)
    expect(st).toContain('[*] --> st_booked')
    expect(st).toContain('st_done --> [*]')
    expect(st).not.toContain('"]-->x')
    // The event's colon cannot start a second label.
    expect(st.split('\n').find((l) => l.includes('st_booked --> st_moved'))!.match(/:/g)).toHaveLength(1)
    expect(stateMermaid(model(), 'SM-9')).toBe('')
  })
})

describe('the SRS', () => {
  it('places one picture by the first linked story, indexes all screens and keeps a standalone screen with its description', () => {
    const m = applyOps(model(), [
      { op: 'add', kind: 'story', fields: { title: 'Second story' } },
      { op: 'update', id: 'S-1', fields: { detail: 'Reschedule an appointment', stories: ['US-2', 'US-1'] } },
      { op: 'add', kind: 'screen', fields: { title: 'Notes [staff] | results', detail: '![bad](yoda-screen:S-1)' } },
      { op: 'add', kind: 'screen', fields: { title: 'Planned' } },
    ], 'person').model
    const pages = [
      { key: 'S-1', roundId: 'hand', round: 4, state: 'List' },
      { key: 'S-2', roundId: 'runner', round: 2, state: null },
    ]
    const opts = { lang: 'en' as const, title: 'Clinic', versionN: 3, agreedAt: null, pages }
    const parts = srsParts(m, opts)
    expect(parts.filter((p) => p.kind === 'screen').map((p) => p.roundId)).toEqual(['hand', 'runner'])
    const md = srsMarkdown(m, opts)
    expect(md.indexOf('![S-1')).toBeGreaterThan(md.indexOf('**US-1'))
    expect(md.indexOf('![S-1')).toBeLessThan(md.indexOf('**US-2'))
    expect(md.indexOf('![S-2')).toBeGreaterThan(md.indexOf('| Screen | Name |'))
    expect(md).toContain('Reschedule an appointment · State shown: List · Picture round 4')
    expect(md).toContain('S-1 นัดของฉัน (with US-1)')
    expect(md).toContain('| S-3 | Planned |  | no picture yet |')
    expect(md).toContain('erDiagram')
    const file = withScreenImages(md, new Map([['S-1', 'data:image/png;base64,AA=='], ['S-2', 'data:image/png;base64,BB==']]))
    expect(file.match(/^!\[/gm)).toHaveLength(2)
    expect(file).toContain('![S-1 นัดของฉัน][S-1]')
    expect(file).toContain('![S-2 Notes \\[staff\\] | results][S-2]')
    expect(file.match(/data:image\/png/g)).toHaveLength(2)
    expect(file).toContain('[S-1]: data:image/png;base64,AA==')
    expect(file).not.toContain('![bad]')
    expect(withScreenImages(md, new Map())).not.toContain('![S-1')
  })

  it('adds data, lifecycles and screens sections when there are some, numbered in order', () => {
    const md = srsMarkdown(model(), { lang: 'en', title: 'x', versionN: 2, agreedAt: null })
    const heads = md.split('\n').filter((l) => /^## \d+\./.test(l))
    const nums = heads.map((h) => Number(/^## (\d+)\./.exec(h)![1]))
    expect(nums).toEqual(nums.map((_, i) => i + 1))
    expect(md).toMatch(/## \d+\. Data/)
    expect(md).toContain('```mermaid\nerDiagram')
    expect(md).toContain('stateDiagram-v2')
    expect(md).toMatch(/S-1/)
    const none = srsMarkdown(applyOps(emptyModel(), [{ op: 'add', kind: 'story', fields: { title: 'x', ac: [{ text: 'y' }] } }], 'person').model, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    expect(none).not.toContain('erDiagram')
  })
})

describe("the requester's plain model", () => {
  it('keeps only the plain lists', () => {
    const p = plainModel(model())
    expect(p.stories).toHaveLength(1)
    expect(p.screens).toHaveLength(1)
    expect(p.rules).toEqual([])
    expect(p.entities).toEqual([])
    expect(p.stateMachines).toEqual([])
  })
})

describe('the mock frame', () => {
  it('accepts only the height and a screen key from the frame', () => {
    expect(MockFrameMessage.safeParse({ yoda: 'height', h: 900 }).success).toBe(true)
    expect(MockFrameMessage.safeParse({ yoda: 'goto', key: 'S-2' }).success).toBe(true)
    expect(MockFrameMessage.safeParse({ yoda: 'goto', key: 'javascript:alert(1)' }).success).toBe(false)
    expect(MockFrameMessage.safeParse({ yoda: 'navigate', url: '/admin' }).success).toBe(false)
    expect(MockFrameMessage.safeParse({ yoda: 'height', h: 1e9 }).success).toBe(false)
  })

  it('a pin is on a round at a point inside it, or on an element', () => {
    expect(ScreenPinInput.safeParse({ roundId: '00000000-0000-4000-8000-000000000001', x: 0.5, y: 0.5, body: 'x' }).success).toBe(true)
    expect(ScreenPinInput.safeParse({ elementId: 'US-1', body: 'x' }).success).toBe(true)
    expect(ScreenPinInput.safeParse({ roundId: '00000000-0000-4000-8000-000000000001', body: 'x' }).success).toBe(false)
    expect(ScreenPinInput.safeParse({ roundId: '00000000-0000-4000-8000-000000000001', x: 1.5, y: 0.5, body: 'x' }).success).toBe(false)
  })

  it('wraps a page with the CSP first and the runtime last', () => {
    const doc = mockFrameDocument({ head: '<style>.a{}</style>', body: '<p>x</p>' }, { csp: mockCsp('sha256-abc'), state: 'A"><x' })
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<style>'))
    expect(doc).toContain(`script-src 'sha256-abc'`)
    expect(doc).toContain('data-yoda-state="ax"')
    expect(doc.endsWith(`<script>${MOCK_RUNTIME}</script></body></html>`)).toBe(true)
  })

  it('carries the page as JSON data only: nothing of it is markup in the frame document (review of PR #181, B1)', () => {
    const body = '</script><meta http-equiv="refresh" content="0;url=https://x.example"><!-- \u2028'
    const doc = mockFrameDocument({ head: '<style>a<b</style>', body }, { csp: mockCsp('sha256-abc') })
    expect(doc).not.toContain('<meta http-equiv="refresh"')
    expect(doc.match(/<\/script>/g)).toHaveLength(2)
    const json = doc.slice(doc.indexOf('id="yoda-page">') + 15, doc.indexOf('</script>'))
    expect(json).not.toMatch(/[<>&\u2028\u2029]/)
    expect(JSON.parse(json)).toEqual({ head: '<style>a<b</style>', body })
    expect(scriptJson('<&>')).toBe('"\\u003c\\u0026\\u003e"')
    // The frame's builder never knows a meta, base, link, frame, script or form action.
    for (const t of ['meta', 'base', 'link', 'iframe', 'script', 'object', 'embed', 'foreignobject', 'use', 'image']) expect(MOCK_TAGS).not.toContain(t)
    expect(MOCK_RUNTIME).toContain('new DOMParser()')
    expect(() => new Function(MOCK_RUNTIME)).not.toThrow()
  })
})

describe('1.94.0: the BA step as one workspace', () => {
  it('only a requirements workspace task may start with the AI draft; the draft is a version source', async () => {
    const { validateTemplate, WsVersionSource, RequesterAskAnswerInput } = await import('../src/index.js')
    const def = (task: Record<string, unknown>) => ({
      key: 'x-test',
      name: { th: 'ทดสอบ', en: 'Test' },
      steps: [{ key: 'ba', name: { th: 'BA', en: 'BA' }, tasks: [{ key: 't', type: 'human', role: 'BA', title: { th: 'ก', en: 'A' }, dependsOn: [], ...task }] }],
    })
    expect(validateTemplate(def({ workspace: 'requirements', aiDraft: true }) as never)).toEqual([])
    expect(validateTemplate(def({ aiDraft: true }) as never).join(' ')).toContain('only a staff task in the requirements workspace')
    // A design has its own AI draft task (1.92.0): its workspace task never starts with this draft.
    expect(validateTemplate(def({ workspace: 'design', aiDraft: true }) as never).join(' ')).toContain('only a staff task in the requirements workspace')
    expect(WsVersionSource.safeParse('draft').success).toBe(true)
    // At least one answer, at most thirty, each at most 2,000 characters.
    expect(RequesterAskAnswerInput.safeParse({ answers: [] }).success).toBe(false)
    expect(RequesterAskAnswerInput.safeParse({ answers: [{ id: 'Q-1', answer: 'x'.repeat(2001) }] }).success).toBe(false)
    expect(RequesterAskAnswerInput.parse({ answers: [{ id: 'Q-1' }] }).answers[0]).toEqual({ id: 'Q-1', answer: '', teamDecides: false })
  })
})
