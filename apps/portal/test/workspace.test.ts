import { readdirSync, readFileSync } from 'node:fs'
import { renderToString } from '@vue/test-utils'
import { applyOps, emptyModel, srsMarkdown, NFR_CATEGORIES, PRIORITIES, WS_KINDS, FLOW_NODE_TYPES, COMPONENT_TYPES, MESSAGE_KINDS, COLUMN_MARKS, DECISION_STATUSES, RISK_LEVELS, IMPACT_AREAS, IMPACT_CHANGES, API_CHANGES, API_STYLES, type WsOp } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import Chat from '../app/components/workspace/Chat.vue'
import DesignApiCard from '../app/components/workspace/design/ApiCard.vue'
import DesignElement from '../app/components/workspace/design/Element.vue'
import EditDialog from '../app/components/workspace/EditDialog.vue'
import MarkdownView from '../app/components/MarkdownView.vue'
import DesignScreen from '../app/components/workspace/design/Screen.vue'
import History from '../app/components/workspace/History.vue'
import Questions from '../app/components/workspace/Questions.vue'
import Screens from '../app/components/workspace/Screens.vue'
import StoryMap from '../app/components/workspace/StoryMap.vue'
import { d1, d3, designView, dGraphql, diffD3, diffGraphql, longChatMessages, longWorking } from '../app/mockups/workspace/design-sample'
import { diff7, sampleView, v6, v7 } from '../app/mockups/workspace/sample'
import { renderMarkdown } from '../app/utils/markdown'
import { frameLoadGuard, MOCK_FRAME_SANDBOX } from '../app/utils/mockFrame'
import { apiFieldShown, chatClosedKey, EDIT_FIELDS, editOps, formOf, requirementTree, shortStepLabel, storyMap, workspaceErrorKey } from '../app/utils/workspace'

// The requirements workspace (1.89.0): docs/design/requirements-workspace.md phase 1.

const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8')) as Record<string, unknown>
const LOCALES = { th: load('th.json'), en: load('en.json') }
const lookup = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined), o)
const NuxtLink = defineComponent({ props: { to: String }, setup: (p, { slots }) => () => h('a', { href: p.to }, slots.default?.()) })
const render = (c: unknown, props: Record<string, unknown>) => renderToString(c as never, { props, global: { plugins: [createVuetify({ components })], components: { NuxtLink, WorkspaceDesignElement: DesignElement, WorkspaceDesignApiCard: DesignApiCard, MarkdownView, AppDialog: { template: '<div><slot /><slot name="actions" /></div>' } } } })

describe('story map and tree', () => {
  it('lays stories out by activity step across and slice down; unplaced ones apart', () => {
    const m = applyOps(v7, [{ op: 'add', kind: 'story', fields: { title: 'Loose story', want: 'x' } }], 'person').model
    const map = storyMap(m)
    expect(map.columns.map((c) => [c.activity, c.step])).toEqual([
      ['ACT-1', 'ACT-1.1'],
      ['ACT-2', 'ACT-2.1'],
      ['ACT-3', 'ACT-3.1'],
      ['ACT-4', 'ACT-4.1'],
    ])
    expect(map.rows.map((r) => r.slice)).toEqual(['SL-1', 'SL-2'])
    expect(map.rows[0]!.stories[1]!.map((s) => s.id)).toEqual(['US-3', 'US-4', 'US-11'])
    expect(map.unplaced.map((s) => s.id)).toEqual(['US-12'])
  })

  it('keeps a "no slice" row only when a story needs it, and an activity with no steps as one column', () => {
    const m = applyOps(emptyModel(), [
      { op: 'add', kind: 'activity', fields: { title: 'Book' }, as: '$a' },
      { op: 'add', kind: 'slice', fields: { title: 'MVP' } },
      { op: 'add', kind: 'story', fields: { title: 'Book a slot', activity: '$a' } },
    ], 'person').model
    const map = storyMap(m)
    expect(map.columns).toEqual([{ activity: 'ACT-1', step: null, activityTitle: 'Book', stepTitle: null }])
    expect(map.rows.map((r) => r.slice)).toEqual(['SL-1', null])
    expect(map.rows[1]!.stories[0]!.map((s) => s.id)).toEqual(['US-1'])
  })

  it('builds the tree goal → feature → story → criteria and rules', () => {
    const tree = requirementTree(v7)
    expect(tree[0]).toMatchObject({ id: 'G-1', kind: 'goal', children: [{ id: 'F-1' }, { id: 'F-2' }] })
    const us3 = tree[0]!.children[0]!.children.find((s) => s.id === 'US-3')!
    expect(us3.children.map((c) => c.id)).toEqual(['AC-3.1', 'AC-3.2', 'AC-3.3', 'BR-1'])
    // Stories with no feature hang at the top.
    expect(tree.some((n) => n.id === 'US-6')).toBe(true)
  })
})

describe('the visual editor', () => {
  it('sends only what changed, so an unchanged text keeps its English', () => {
    const us3 = v7.stories.find((s) => s.id === 'US-3')!
    const before = formOf(us3 as never)
    expect(before).toMatchObject({ title: 'เลื่อนนัดเอง (ไม่เกิน 2 ครั้ง)', ac: [{ id: 'AC-3.1' }, { id: 'AC-3.2' }, { id: 'AC-3.3' }], priority: 'must' })
    const after = { ...before, priority: 'should', so: '  ไม่ต้องโทร  ' }
    expect(editOps('story', 'US-3', before, after)).toEqual([{ op: 'update', id: 'US-3', fields: { priority: 'should', so: 'ไม่ต้องโทร' } }])
    expect(editOps('story', 'US-3', before, { ...before })).toEqual([])
  })

  it('adds a new element with its filled fields and drops empty criteria', () => {
    const ops = editOps('story', null, {}, { title: ' จองนัด ', role: '', want: 'จองเอง', ac: [{ text: 'ภายใน 30 วัน' }, { text: ' ' }], priority: 'must', feature: null })
    expect(ops).toEqual([{ op: 'add', kind: 'story', fields: { title: 'จองนัด', want: 'จองเอง', ac: [{ text: 'ภายใน 30 วัน' }], priority: 'must' } }])
    // What the editor sends, core accepts.
    const r = applyOps(v7, ops as WsOp[], 'person')
    expect(r.problems).toEqual([])
    expect(r.model.stories.at(-1)).toMatchObject({ id: 'US-12', ac: [{ id: 'AC-12.1' }] })
  })

  it('every editor field of every kind is an input core takes', () => {
    for (const kind of WS_KINDS) for (const f of EDIT_FIELDS[kind]) expect(lookup(LOCALES.th, `workspace.field.${f}`), `${kind}.${f}`).toBeTypeOf('string')
  })
})

describe('chat and errors', () => {
  it('says why the chat is closed', () => {
    expect(chatClosedKey({ available: true, reason: null, turnsLeft: 3 })).toBeNull()
    expect(chatClosedKey({ available: true, reason: null, turnsLeft: 0 })).toBe('workspace.chat.closed.limit')
    expect(chatClosedKey({ available: false, reason: 'no_ai', turnsLeft: 0 })).toBe('workspace.chat.closed.noAi')
    expect(chatClosedKey({ available: false, reason: 'sensitive', turnsLeft: 0 })).toBe('workspace.chat.closed.restricted')
    expect(chatClosedKey({ available: false, reason: 'not_editor', turnsLeft: 0 })).toBe('workspace.chat.closed.readOnly')
    expect(chatClosedKey({ available: false, reason: 'ai_unavailable', turnsLeft: 0 })).toBe('workspace.chat.closed.unavailable')
  })

  it("maps core's reasons to messages", () => {
    expect(workspaceErrorKey('turn_running')).toBe('workspace.error.turnRunning')
    expect(workspaceErrorKey(undefined, 429)).toBe('workspace.error.turnLimit')
    expect(workspaceErrorKey('changed_since')).toBe('workspace.error.changedSince')
    expect(workspaceErrorKey('whatever')).toBe('workspace.error.failed')
    expect(workspaceErrorKey('rate_limited', 429)).toBe('workspace.error.tooFast')
    expect(workspaceErrorKey('too_many_versions', 409)).toBe('workspace.error.tooManyVersions')
    expect(workspaceErrorKey('model_too_large', 422)).toBe('workspace.error.tooLarge')
    expect(workspaceErrorKey('not_newest_agreed', 409)).toBe('workspace.error.notNewestAgreed')
  })
})

describe('the screens', () => {
  it('the story map marks new and changed stories and their open questions', async () => {
    const html = await render(StoryMap, { model: v7, changes: new Map(diff7.map((d) => [d.id, d.change])), canEdit: true })
    expect(html).toContain('class="ws-new is-movable ws-story"')
    expect(html).toContain('class="ws-changed is-movable ws-story"')
    expect(html).toContain('workspace.map.hasQuestion(ids=Q-3)')
    expect(html).toContain('data-testid="ws-add-story"')
    expect(await render(StoryMap, { model: v6, changes: null, canEdit: false })).not.toContain('ws-add-story')
  })

  it("open questions link the requester's questions task and offer its new answers", async () => {
    const view = sampleView()
    const html = await render(Questions, { model: v7, questionsTask: { ...view.questionsTask!, newAnswers: 2 }, canEdit: true })
    expect(html).toContain(`href="/todo/${view.questionsTask!.id}"`)
    expect(html).toContain('workspace.questions.import(n=2)')
    expect(html).toContain('workspace.questions.title(n=2)')
    expect(await render(Questions, { model: v7, questionsTask: null, canEdit: false })).not.toContain('ws-import-answers')
  })

  it('the chat links the version a reply made; closed for a "no AI" project', async () => {
    const view = sampleView()
    const html = await render(Chat, { messages: view.messages, ai: view.ai, busy: false, working: [], error: '' })
    expect(html).toContain('workspace.chat.madeVersion(n=7)')
    expect(html).toContain('workspace.chat.turnsLeft(n=46)')
    const off = sampleView({ noAi: true })
    const closed = await render(Chat, { messages: [], ai: off.ai, busy: false, working: [], error: '' })
    expect(closed).toContain('workspace.chat.closed.noAi')
    expect(closed).not.toContain('ws-input')
  })

  it('the history offers going back and agreeing only to editors', async () => {
    const view = sampleView()
    const props = { versions: view.versions, headN: 7, agreedN: 5, viewing: 6, diff: [], canEdit: true }
    expect(await render(History, props)).toContain('workspace.history.restore(n=6)')
    expect(await render(History, { ...props, canEdit: false })).not.toContain('ws-restore')
    expect(await render(History, { ...props, viewing: 5 })).not.toContain('ws-agree-version')
  })

  // Security review of #189, L4: the history shows who agreed a version, and marks it when they also made it.
  it('the history shows who agreed a version and whether they made it themselves', async () => {
    const view = sampleView()
    const versions = view.versions.map((v) =>
      v.n === 5 ? { ...v, agreedAt: '2026-12-01T03:00:00.000Z', agreedByName: 'Somsak', agreedByEditor: true } : { ...v, agreedAt: null, agreedByName: null, agreedByEditor: false },
    )
    const html = await render(History, { versions, headN: 7, agreedN: 5, viewing: 7, diff: [], canEdit: true })
    expect(html.match(/data-testid="ws-version-agreed-by"/g)).toHaveLength(1)
    expect(html).toContain('workspace.history.agreedBy(name=Somsak)')
    expect(html).toContain('workspace.history.agreedByEditor')
    const other = versions.map((v) => (v.n === 5 ? { ...v, agreedByEditor: false } : v))
    expect(await render(History, { versions: other, headN: 7, agreedN: 5, viewing: 7, diff: [], canEdit: true })).not.toContain('ws-version-self-agreed')
  })
})

describe('the screens of the first draft (1.117.21)', () => {
  const props = { model: v7, rounds: [], pins: [], loadDoc: async () => ({}), canEdit: true, canPin: true, sketchesLeft: 14, polish: false, busy: false, error: '', canSketchAll: true }
  const key = v7.screens[0]!.id

  it('while Yoda draws them each one says so, and its own button waits', async () => {
    const html = await render(Screens, { ...props, autoSketch: { running: true, screens: [key], reason: null } })
    expect(html).toContain('workspace.screens.sketching')
    expect(html).toContain('workspace.screens.comingUp')
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="ws-sketch"/)
    expect(html).not.toContain('ws-sketch-all')
  })

  it('screens left without a picture get one button for all, with why; editors on the newest main version only', async () => {
    const autoSketch = { running: false, screens: [key], reason: 'budget_exceeded' }
    const html = await render(Screens, { ...props, autoSketch })
    expect(html).toContain('data-testid="ws-sketch-all"')
    expect(html).toContain('workspace.screens.autoEnded.budget_exceeded')
    expect(html).toContain(`workspace.screens.withoutPicture(n=${v7.screens.length})`)
    expect(await render(Screens, { ...props, autoSketch, canEdit: false })).not.toContain('ws-sketch-all')
    expect(await render(Screens, { ...props, autoSketch, canSketchAll: false })).not.toContain('ws-sketch-all')
    expect(await render(Screens, { ...props, autoSketch, plain: true })).not.toContain('ws-sketch-all')
  })
})

describe('the mock frame (security review of PR #181, B1)', () => {
  it('runs only scripts: no same origin, forms, popups or top navigation', () => {
    expect(MOCK_FRAME_SANDBOX).toBe('allow-scripts')
  })

  it('a second load means the frame left its page; a new page starts over', () => {
    const g = frameLoadGuard()
    expect(g.left()).toBe(false)
    expect(g.left()).toBe(true)
    g.reset()
    expect(g.left()).toBe(false)
  })
})

describe('words', () => {
  it('every workspace key the screens use exists in Thai and English', () => {
    const dir = new URL('../app/components/workspace/', import.meta.url)
    const design = new URL('design/', dir)
    const files = [...readdirSync(dir).filter((f) => f.endsWith('.vue')).map((f) => new URL(f, dir)), ...readdirSync(design).map((f) => new URL(f, design)), new URL('../app/pages/workspaces/[id].vue', import.meta.url), new URL('../app/utils/workspace.ts', import.meta.url), new URL('../app/pages/todo/[id].vue', import.meta.url)]
    const keys = new Set(files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/'(workspace\.[a-zA-Z.]+[a-zA-Z])'/g)].map((m) => m[1]!)))
    const dynamic = [
      ...WS_KINDS.map((k) => `workspace.kind.${k}`),
      ...PRIORITIES.map((k) => `workspace.priority.${k}`),
      ...NFR_CATEGORIES.map((k) => `workspace.category.${k}`),
      ...FLOW_NODE_TYPES.map((k) => `workspace.node.${k}`),
      ...['criteria', 'map', 'drawn', 'answered'].map((k) => `workspace.completeness.${k}`),
      ...['agreed', 'criteria', 'drawn', 'screens', 'questions'].map((k) => `workspace.doc.check.${k}`),
      ...['added', 'changed', 'removed'].map((k) => `workspace.change.${k}`),
      ...['actor', 'nfr', 'outOfScope', 'term'].map((k) => `workspace.kindPlural.${k}`),
      // The design workspace (1.92.0).
      ...COMPONENT_TYPES.map((k) => `workspace.design.componentType.${k}`),
      ...MESSAGE_KINDS.map((k) => `workspace.design.message.${k}`),
      ...COLUMN_MARKS.map((k) => `workspace.design.mark.${k}`),
      ...DECISION_STATUSES.map((k) => `workspace.design.status.${k}`),
      ...RISK_LEVELS.map((k) => `workspace.design.level.${k}`),
      ...IMPACT_AREAS.map((k) => `workspace.design.area.${k}`),
      ...IMPACT_CHANGES.map((k) => `workspace.design.change.${k}`),
      ...['traced', 'apis', 'tables', 'answered'].map((k) => `workspace.design.completeness.${k}`),
      ...['traced', 'apis', 'pins'].map((k) => `workspace.doc.check.design.${k}`),
      ...['uses', 'messages', 'columns', 'options'].map((k) => `workspace.design.add.${k}`),
      // The API kinds (1.100.0).
      ...API_CHANGES.map((k) => `workspace.design.apiChange.${k}`),
      ...API_STYLES.flatMap((k) => [`workspace.design.api.style.${k}`, `workspace.design.api.spec.${k}`]),
      ...['producer', 'component', 'consumers'].map((k) => `workspace.design.api.${k}`),
      ...['description', 'in', 'mark', 'code', 'name', 'type', 'required'].map((k) => `workspace.rowCol.${k}`),
      'workspace.field.apiPurpose',
      ...['title', 'empty', 'placeholder', 'suggest1', 'suggest2', 'suggest3'].map((k) => `workspace.design.chat.${k}`),
      ...Object.values(EDIT_FIELDS).flat().map((k) => `workspace.field.${k}`),
      'workspace.field.tableName',
      ...['pinned', 'pin_resolved', 'sent_back', 'rebased', 'opened', 'handed_off'].map((k) => `events.workspace.${k}`),
      'workspace.questions.to.requester',
      'workspace.questions.to.team',
      'workflowEditor.workspace',
      'workflowEditor.problem.workspace_not_staff_human',
    ]
    const missing = [...keys, ...dynamic].flatMap((k) => (['th', 'en'] as const).filter((l) => typeof lookup(LOCALES[l], k) !== 'string').map((l) => `${l}: ${k}`))
    expect(missing.join('\n')).toBe('')
  })
})

describe('the design workspace (1.92.0)', () => {
  it("the editor turns a table's columns and a sequence's messages into operations core takes, dropping empty rows", () => {
    const tb = d3.tables[0]!
    const before = formOf(tb as unknown as Record<string, unknown>)
    expect((before.columns as { note: string }[])[0]!.note).toBe('')
    expect(editOps('table', tb.id, before, structuredClone(before))).toEqual([])
    const after = structuredClone(before)
    ;(after.columns as Record<string, unknown>[]).push({ name: 'moved_by', type: 'uuid', key: 'fk', nullable: true, mark: 'new', note: '' }, { name: '', type: '', key: null, nullable: true, mark: 'new', note: '' })
    const ops = editOps('table', tb.id, before, after)
    expect(ops).toHaveLength(1)
    const cols = (ops[0] as { fields: { columns: { name: string; note: string | null }[] } }).fields.columns
    expect(cols.map((c) => c.name)).toEqual(['id', 'patient_id', 'starts_at', 'reschedule_count', 'status', 'moved_by'])
    expect(cols.at(-1)!.note).toBeNull()
    const next = applyOps(d3, ops, 'person')
    expect(next.problems ?? []).toEqual([])
    expect(next.model.tables[0]!.columns.at(-1)!.name).toBe('moved_by')

    const add = editOps('sequence', null, {}, { title: 'Cancel', participants: ['A-1', 'C-2'], messages: [{ from: 'A-1', to: 'C-2', label: 'cancel', kind: 'call', group: '' }, { from: 'A-1', to: 'C-2', label: '  ', kind: 'call', group: '' }], stories: ['US-4'] })
    expect(add[0]).toMatchObject({ op: 'add', kind: 'sequence', fields: { messages: [{ label: 'cancel', group: null }] } })
    expect(applyOps(d3, add, 'person').model.sequences.at(-1)!.messages).toHaveLength(1)
  })

  it('maps the design reasons to messages', () => {
    expect(workspaceErrorKey('nothing_newer', 409)).toBe('workspace.error.nothingNewer')
    expect(workspaceErrorKey('not_a_requirement', 422)).toBe('workspace.error.notARequirement')
    expect(workspaceErrorKey('no_workspace', 409)).toBe('workspace.error.noWorkspace')
  })

  const props = (v = designView(), tab = 'overview') => ({ view: v, viewing: v.headN, model: v.model, diff: diffD3, chat: { busy: false, working: [], error: '' }, saving: false, editError: '', doc: { open: false, loading: false, value: null, busy: false, error: '' }, note: { busy: false, error: '' }, initialTab: tab })

  it('the overview shows the components, which stories nothing carries, and the open DEV pins', async () => {
    const html = await render(DesignScreen, props())
    expect(html).toContain('data-testid="wd-components"')
    expect(html).toContain('data-testid="wd-pin-row-API-2"')
    expect(html).toContain('workspace.design.pin.list(n=2)')
    expect(html).toContain('data-testid="wd-add-component"')
    // US-7 is carried by nothing: its row is marked. US-6 is carried by its mock screen (S-3, 1.93.0).
    expect(html).toMatch(/class="wd-gap"[^>]*><td[^>]*><span[^>]*>US-7</)
    expect(html).not.toMatch(/class="wd-gap"[^>]*><td[^>]*><span[^>]*>US-6</)
    expect(html).toContain('workspace.design.basedOn(n=5)')
  })

  it('a reviewer pins but does not edit; a newer agreed requirement offers the rebase', async () => {
    const html = await render(DesignScreen, props(designView({ reviewer: true })))
    expect(html).toContain('data-testid="wd-pin-C-1"')
    expect(html).not.toContain('wd-add-component')
    expect(html).not.toContain('data-testid="ws-agree"')
    expect(await render(DesignScreen, props(designView({ newer: true })))).toContain('data-testid="wd-rebase"')
  })

  it('1.117.8: a design workspace opened while the AI drafts its seed is still an editable workspace', async () => {
    const v = designView()
    v.headN = 1
    v.model = d1
    v.versions = [v.versions[0]!]
    v.canEdit = true
    v.canAgree = true
    v.drafting = true
    const html = await render(DesignScreen, props(v))
    expect(html).toContain('workspace.design.empty.components')
    expect(html).toContain('data-testid="wd-add-component"')
    // The seeded requirement is there to read; the design is empty and editable.
    expect(html).toContain('US-1')
    const api = await render(DesignScreen, props(v, 'api'))
    expect(api).toContain('data-testid="wd-add-api"')
    expect(api).toContain('workspace.design.empty.apis')
  })

  it('the requirement is read-only and offers the send-back only when the step may send back', async () => {
    const html = await render(DesignScreen, props(designView(), 'requirement'))
    expect(html).toContain('data-testid="wd-send-back-US-6"')
    expect(await render(DesignScreen, props(designView({ reviewer: true }), 'requirement'))).not.toContain('wd-send-back-')
  })

  it('tables mark their columns against the existing schema; model text stays text', async () => {
    const v = designView()
    v.model = applyOps(v.model, [{ op: 'update', id: 'TB-1', fields: { detail: '<img src=x onerror=alert(1)>' } }, { op: 'add', kind: 'risk', fields: { title: '<script>alert(1)</script>' } }], 'person').model
    const html = await render(DesignScreen, props(v, 'data'))
    expect(html).toContain('wd-col--new')
    expect(html).toContain('wd-col--changed')
    expect(html).toContain('reschedule_count')
    const risks = await render(DesignScreen, props(v, 'decisions'))
    expect(risks).not.toContain('<script>alert(1)')
    expect(risks).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })
})

describe('the chat fits its panel (1.100.0)', () => {
  it('cuts a long path in a step to its end, the full label on hover', () => {
    expect(shortStepLabel('อ่านไฟล์ opd/opd-service/src/main/resources/graphql/appointmentRescheduleHistoryWithReasons.graphqls')).toBe('อ่านไฟล์ …/appointmentReschedule…WithReasons.graphqls')
    expect(shortStepLabel('อ่านไฟล์ his/his-service/src/main/resources/graphql/patientAllergy.graphqls')).toBe('อ่านไฟล์ …/resources/graphql/patientAllergy.graphqls')
    expect(shortStepLabel('อ่านไฟล์ src/app.ts')).toBe('อ่านไฟล์ src/app.ts')
    expect(shortStepLabel('ค้นโค้ด opd/opd-service: masterItemByFilter')).toBe('ค้นโค้ด opd/opd-service: masterItemByFilter')
  })

  it("draws the AI's reply as Markdown without links (code and tables scroll inside), a person's as text, steps shortened", async () => {
    const msgs = [...longChatMessages, { ...longChatMessages[0]!, id: 'l3', text: 'ดู [ที่นี่](https://attacker.example/x) <b>x</b> ![p](https://attacker.example/p.png)', steps: [] }]
    const html = await render(Chat, { messages: msgs, ai: sampleView().ai, busy: true, working: longWorking, error: '', design: true })
    expect(html).toContain('ws-msg__body--md')
    expect(html).toContain('<pre><code class="language-graphql">')
    expect(html).toContain('<table>')
    expect(html).not.toMatch(/<a\b[^>]*attacker/)
    expect(html).not.toContain('<b>x</b>')
    // No remote image is fetched on view.
    expect(html).not.toMatch(/<img\b/)
    // The person's message stays plain text.
    expect(html).toContain('ws-msg__body--plain')
    // The live steps: shortened, the full label in the title.
    expect(html).toContain('title="อ่านไฟล์ opd/opd-service/src/main/resources/graphql/appointmentRescheduleHistoryWithReasons.graphqls"')
    expect(html).toContain('อ่านไฟล์ …/appointmentReschedule…WithReasons.graphqls')
  })
})

describe('API kinds in the design (1.100.0)', () => {
  const props = (v = designView({ graphql: true }), tab = 'api') => ({ view: v, viewing: v.headN, model: v.model, diff: diffGraphql, chat: { busy: false, working: [], error: '' }, saving: false, editError: '', doc: { open: false, loading: false, value: null, busy: false, error: '' }, note: { busy: false, error: '' }, initialTab: tab })

  it('shows each operation and type as a card: badge, name, purpose, change, arguments and fields, linked types', async () => {
    const html = await render(DesignScreen, props())
    expect(html).toContain('data-testid="wd-api-group-graphql"')
    expect(html).toContain('data-testid="wd-api-group-rest"')
    expect(html).toContain('data-testid="wd-api-group-event"')
    expect(html).toMatch(/wd-api-card-API-7"[\s\S]*?>MUTATION<[\s\S]*?rescheduleAppointment/)
    expect(html).toContain('workspace.design.apiChange.reused')
    expect(html).toContain('data-testid="wd-api-type-API-4"')
    expect(html).toContain('data-testid="wd-api-filter-mutation"')
    expect(html).toContain('data-testid="wd-api-filter-reused"')
    expect(html).toContain('data-testid="wd-api-copy-all"')
    // The old REST endpoints are cards too, their free text kept.
    expect(html).toMatch(/wd-api-card-API-1"[\s\S]*?>GET<[\s\S]*?\/appointments\/upcoming/)
    expect(html).toContain('รายการนัด 90 วันข้างหน้า')
  })

  it('opens the spec highlighted as text: nothing from the model becomes HTML', async () => {
    const v = designView({ graphql: true })
    v.model = applyOps(v.model, [{ op: 'update', id: 'API-7', fields: { title: '<img src=x onerror=alert(1)>', example: '{"a": "<script>x</script>"}' } }], 'person').model
    const html = await render(DesignApiCard, { api: v.model.apis.find((a) => a.id === 'API-7')!, types: new Map([['Appointment', 'API-4']]), nameOf: (id: string) => id, mark: null, pins: 0, canPin: false, codeOpen: true })
    expect(html).toContain('tk tk--kw')
    expect(html).toContain('extend')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it("the editor shows a style's fields and turns arguments, fields and status codes into operations core takes", async () => {
    const api = dGraphql.apis.find((a) => a.id === 'API-7')!
    const before = formOf(api as unknown as Record<string, unknown>)
    expect(EDIT_FIELDS.api.filter((k) => apiFieldShown(k, before))).toEqual(['style', 'apiKind', 'name', 'title', 'change', 'extends', 'returns', 'args', 'members', 'component', 'stories', 'example', 'detail'])
    expect(EDIT_FIELDS.api.filter((k) => apiFieldShown(k, { style: 'rest', request: 'x' }))).toEqual(['style', 'method', 'path', 'name', 'title', 'change', 'extends', 'returns', 'args', 'members', 'statuses', 'component', 'stories', 'example', 'request', 'detail'])
    expect(EDIT_FIELDS.api.filter((k) => apiFieldShown(k, { style: 'event', apiKind: 'event' }))).toEqual(['style', 'apiKind', 'name', 'title', 'change', 'extends', 'returns', 'members', 'component', 'consumers', 'stories', 'example', 'detail'])
    const after = structuredClone(before)
    ;(after.args as Record<string, unknown>[]).push({ name: 'notify', type: '', required: false, in: null, description: '' }, { name: '', type: 'X', required: false, in: null, description: '' })
    const ops = editOps('api', 'API-7', before, after)
    expect(ops[0]).toMatchObject({ op: 'update', id: 'API-7', fields: { args: [{ name: 'input' }, { name: 'notify', type: null, description: null }] } })
    const next = applyOps(dGraphql, ops, 'person')
    expect(next.problems ?? []).toEqual([])
    expect(next.model.apis.find((a) => a.id === 'API-7')!.args[1]).toMatchObject({ name: 'notify', type: '' })

    const rest = editOps('api', null, {}, { style: 'rest', method: 'POST', path: '/a', title: 'A', change: 'new', args: [], members: [], statuses: [{ code: '201', description: 'ok' }, { code: '', description: '' }], consumers: [], stories: [] })
    expect(rest[0]).toMatchObject({ op: 'add', fields: { statuses: [{ code: 201, description: 'ok' }] } })
    expect(applyOps(dGraphql, rest, 'person').model.apis.at(-1)!.statuses).toMatchObject([{ code: 201 }])
  })

  it('the editor draws a GraphQL mutation with its kind and code fields', async () => {
    const html = await render(EditDialog, { modelValue: true, model: dGraphql, target: { kind: 'api', id: 'API-7' }, canEdit: true, busy: false, error: '' })
    expect(html).toContain('data-testid="ws-edit-apiKind"')
    expect(html).toContain('data-testid="ws-edit-name"')
    expect(html).not.toContain('data-testid="ws-edit-method"')
    expect(html).toContain('ws-edit-args-0')
  })
})

describe('links in the SRS (security re-review L-6)', () => {
  it('model text makes no link, even rendered with links on, and reads the same', () => {
    const m = applyOps(
      v7,
      [
        { op: 'update', id: 'US-1', fields: { title: 'See [the design](https://attacker.example/d?c=secret) and <https://attacker.example/x>' } },
        { op: 'add', kind: 'rule', fields: { title: 'Mock-up at https://attacker.example/m?d=1, www.attacker.com/p, attacker.com/q or mail me@attacker.com' } },
      ],
      'ai',
    ).model
    const md = srsMarkdown(m, { lang: 'en', title: 'Visit evil.example.com', versionN: 7, agreedAt: null, intro: 'Read more at http://attacker.example/i' })
    for (const html of [renderMarkdown(md), renderMarkdown(md, { links: false })]) {
      expect(html).not.toMatch(/<a\b/)
      expect(html).toContain('https://attacker.example/m?d=1')
      expect(html).toContain('[the design](https://attacker.example/d?c=secret)')
    }
    // A link in text people write elsewhere still works by default; off when asked.
    expect(renderMarkdown('see https://example.org')).toContain('<a href="https://example.org"')
    expect(renderMarkdown('see https://example.org and [x](https://example.org)', { links: false })).not.toMatch(/<a\b/)
  })
})
