import type { FastifyInstance } from 'fastify'
import type { AgendaItem, Deck, DeckResponse, DeckVersionSummary, Discussion, MeetingDeckResponse, TopicAction, TopicFollowUp } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { unzipSync, strFromU8 } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { AiGateway } from '../src/ai/gateway.js'
import { agendaDeckVersions, agendas, discussions, notifications, projects, streams, topicActions, workItems } from '../src/db/schema.js'
import { notifyOverdueActions } from '../src/discussions/actions.js'
import { deckToPptx, imageSize, PPTX_DECK_IMAGE_BYTES, PPTX_IMAGE_MAX_BYTES, withinImageBudget, xmlSafe } from '../src/discussions/deck-pptx.js'
import { mayReplace } from '../src/knowledge/service.js'
import { pptxDisposition } from '../src/routes/agenda-items.js'
import { ACTION_CREATE_PER_HOUR, ACTION_DAILY_RUNS, ACTION_MAX_PER_TOPIC, autoConfirmable } from '@yoda/shared'
import { InlineJobQueue, type JobName } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { textStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb, testDeps } from './helpers.js'
import { expectOfficeFile } from './office-file.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let dev: Who
let outsider: Who
let ba: Who

const DECK = {
  title: 'T-HIS mobile clinic (offline) ควรใช้สถาปัตยกรรมแบบไหน?',
  subtitle: 'ประชุมทีม IT',
  slides: [
    { layout: 'title', title: 'T-HIS mobile clinic (offline)', subtitle: 'โครงการ T-HIS', notes: 'แนะนำวาระ' },
    { layout: 'bullets', title: 'ที่มาและปัญหา', bullets: [{ text: 'หน่วยแพทย์เคลื่อนที่ไม่มีอินเทอร์เน็ต', source: 'S1' }, { text: 'ข้อเท็จจริงที่ไม่มีแหล่ง', source: 'S99' }], notes: 'เล่าปัญหา' },
    { layout: 'options', title: 'ทางเลือก', options: [{ title: 'PWA + IndexedDB', pros: 'ติดตั้งง่าย', cons: 'พื้นที่จำกัด', cost: 'ต่ำ', risk: 'กลาง' }, { title: 'Native app + SQLite', pros: 'เสถียร', cons: 'ต้องพัฒนาสองแพลตฟอร์ม', cost: 'สูง', risk: 'ต่ำ' }] },
    { layout: 'table', title: 'เปรียบเทียบ', table: { columns: ['ทางเลือก', 'ค่าใช้จ่าย', 'ความเสี่ยง'], rows: [['PWA', 'ต่ำ', 'กลาง'], ['Native', 'สูง', 'ต่ำ']] } },
    { layout: 'diagram', title: 'การซิงก์ข้อมูล', diagram: { nodes: [{ id: 'a', label: 'แท็บเล็ต' }, { id: 'b', label: 'Sync API' }, { id: 'c', label: 'T-HIS' }], edges: [{ from: 'a', to: 'b', label: 'เมื่อออนไลน์' }, { from: 'b', to: 'c' }] } },
    { layout: 'recommendation', title: 'ข้อเสนอแนะ', bullets: [{ text: 'เริ่มจาก PWA', source: 'S2' }], aiSuggested: false },
    { layout: 'decision', title: 'ขอมติ', bullets: [{ text: 'เลือกสถาปัตยกรรม', source: null }] },
    { layout: 'bullets', title: 'ขั้นตอนถัดไป', bullets: [{ text: 'ทำต้นแบบ 2 สัปดาห์' }] },
  ],
}
const SLIDE = { layout: 'bullets', title: 'ที่มาและปัญหา (ใหม่)', bullets: [{ text: 'ใช้งานในพื้นที่ห่างไกล', source: 'S1' }], notes: 'ใหม่' }

const ADR = {
  title: 'สถาปัตยกรรม T-HIS mobile clinic (offline)',
  context: 'หน่วยแพทย์เคลื่อนที่ไม่มีอินเทอร์เน็ต [S1]',
  options: [{ title: 'PWA + IndexedDB', pros: 'ติดตั้งง่าย', cons: 'พื้นที่จำกัด' }, { title: 'Native app + SQLite', pros: 'เสถียร', cons: 'พัฒนานาน' }],
  decision: 'ใช้ PWA + IndexedDB',
  rationale: 'ทดลองได้เร็ว ค่าใช้จ่ายต่ำ',
  openPoints: '',
  replaces: null as string | null,
  confidence: 0.9,
  cites: ['S1'],
}
const recordState = { outputs: [] as unknown[], calls: 0, next: () => (recordState.calls++, recordState.outputs.shift() ?? ADR) }
const draftState = { output: DECK as unknown, calls: 0, prompts: [] as string[] }
const fastState = { output: { actions: [] } as unknown, calls: 0, prompts: [] as string[] }

function models() {
  const draft = new MockLanguageModelV4({
    modelId: 'claude-opus-5-5',
    doStream: async (opts) => {
      draftState.calls++
      const p = JSON.stringify(opts.prompt)
      draftState.prompts.push(p)
      const out = p.includes('Rewrite this slide') ? SLIDE : p.includes('You write a decision record') ? recordState.next() : draftState.output
      return { stream: textStream(JSON.stringify(out)) }
    },
  })
  const fast = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async (opts) => {
      fastState.calls++
      fastState.prompts.push(JSON.stringify(opts.prompt))
      return { stream: textStream(JSON.stringify(fastState.output)) }
    },
  })
  return mockModels({ draft, fast })
}

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name: string, opts: { noAi?: boolean; autonomy?: 'propose' | 'auto-assign' } = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name, description: 'ระบบสารสนเทศโรงพยาบาลสำหรับหน่วยแพทย์เคลื่อนที่' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [ba, ['BA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  const db = await testDb()
  if (opts.noAi || opts.autonomy) await db.update(projects).set({ noAi: !!opts.noAi, autonomy: opts.autonomy ?? 'propose' }).where(eq(projects.id, id))
  return id
}

/** The project lets its PMs start work without triage (1.117.2). */
const startAtOnce = async (projectId: string) => expect((await call(admin, 'PATCH', `/projects/${projectId}`, { triage: { autoAccept: true } })).statusCode).toBe(200)

async function topic(projectId: string): Promise<Discussion> {
  const res = await call(dev, 'POST', '/discussions', {
    projectId,
    question: 'T-HIS mobile clinic (offline) ควรใช้สถาปัตยกรรมแบบไหน?',
    details: 'หน่วยแพทย์เคลื่อนที่ออกตรวจในพื้นที่ที่ไม่มีอินเทอร์เน็ต ต้องบันทึกข้อมูลผู้ป่วยแบบออฟไลน์แล้วซิงก์ภายหลัง',
    requestBrief: false,
    options: [
      { key: 'a', title: 'PWA + IndexedDB', pros: 'ติดตั้งง่าย', cons: 'พื้นที่จำกัด' },
      { key: 'b', title: 'Native app + SQLite', pros: 'เสถียร', cons: 'พัฒนานาน' },
    ],
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const MEETING = '2099-01-15T09:00:00+07:00'

async function addToMeeting(who: Who, discussionId: string, body: Record<string, unknown>) {
  return call(who, 'POST', `/discussions/${discussionId}/agenda-items`, body)
}

describe('topic → meeting agenda item → deck (1.58)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    draftState.output = DECK
    draftState.calls = 0
    draftState.prompts = []
    fastState.output = { actions: [] }
    fastState.calls = 0
    fastState.prompts = []
    const db = await testDb()
    queue = new InlineJobQueue({ include: ['agenda-deck', 'topic-actions'] })
    app = await makeApp({ ai: new AiGateway({ db, bus: new LiveBus(), models: models(), config: testConfig() }), jobs: queue })
    admin = await login(app, 'boss', { staff: true })
    pm = await login(app, 'pm', { staff: true, name: 'สมชาย PM' })
    dev = await login(app, 'dev', { staff: true, name: 'วิภา DEV' })
    outsider = await login(app, 'outsider', { staff: true })
    ba = await login(app, 'ba', { staff: true, name: 'อรุณ BA' })
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('a PM puts a topic on a new meeting with attendees; the item carries the summary, options with votes, decision and time', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    expect((await call(pm, 'POST', `/discussions/${d.id}/responses`, { kind: 'vote', optionKey: 'a', text: 'ทดลองเร็ว' })).statusCode).toBe(200)
    const res = await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุมสถาปัตยกรรม', meetingAt: MEETING, attendeeIds: [pm.id, dev.id] }, minutesAllowed: 20, makeDeck: false })
    expect(res.statusCode, res.body).toBe(201)
    const item = res.json() as AgendaItem
    // Any staff member books meetings (1.68, D9), but a DEV invited to the PM's meeting does not edit its agenda; a
    // staff member outside the project does not see the topic.
    expect((await addToMeeting(dev, d.id, { agendaId: item.agendaId, makeDeck: false })).statusCode).toBe(403)
    expect(item).toMatchObject({ agendaTitle: 'ประชุมสถาปัตยกรรม', minutesAllowed: 20, outcome: null, deckState: 'none', deckVersion: null })
    expect(item.options.map((o) => [o.title, o.votes])).toEqual([['PWA + IndexedDB', 1], ['Native app + SQLite', 0]])
    expect(item.positions).toContain('ทดลองเร็ว')
    expect(item.decisionNeeded).toContain('เลือกแนวทาง')
    expect(item.summary).toContain('ออฟไลน์')
    const agenda = (await call(dev, 'GET', `/agendas/${item.agendaId}`)).json()
    expect(agenda.attendees.map((a: { id: string }) => a.id).sort()).toEqual([pm.id, dev.id].sort())
    expect(agenda.items[0]).toMatchObject({ discussionId: d.id, agendaItemId: item.id, minutesAllowed: 20 })
    expect(((await call(dev, 'GET', `/discussions/${d.id}`)).json() as Discussion).state).toBe('scheduled')
    expect((await call(outsider, 'GET', `/agenda-items/${item.id}`)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', `/discussions/${d.id}/agenda-items`)).statusCode).toBe(404)

    // Continued at a second meeting: the topic shows both, newest first; twice on one meeting is refused.
    const second = (await call(pm, 'POST', '/agendas', { title: 'ประชุมครั้งที่ 2', meetingAt: '2099-01-22T09:00:00+07:00' })).json()
    expect((await addToMeeting(pm, d.id, { agendaId: second.id, makeDeck: false })).statusCode).toBe(201)
    const dup = await addToMeeting(pm, d.id, { agendaId: second.id, makeDeck: false })
    expect(dup.statusCode).toBe(409)
    expect(dup.json().reason).toBe('already_on_agenda')
    const list = (await call(dev, 'GET', `/discussions/${d.id}/agenda-items`)).json() as AgendaItem[]
    expect(list.map((i) => i.agendaTitle)).toEqual(['ประชุมครั้งที่ 2', 'ประชุมสถาปัตยกรรม'])

    // Minutes and the outcome flow back; "continued" on the first meeting keeps it scheduled (still on the second).
    const patched = await call(ba, 'PATCH', `/agenda-items/${item.id}`, { notes: 'ยังไม่ได้ข้อสรุป ขอข้อมูลค่าใช้จ่ายเพิ่ม', outcome: 'continued' })
    expect(patched.statusCode).toBe(403)
    expect((await call(pm, 'PATCH', `/agenda-items/${item.id}`, { notes: 'ยังไม่ได้ข้อสรุป ขอข้อมูลค่าใช้จ่ายเพิ่ม', outcome: 'continued' })).statusCode).toBe(200)
    expect(((await call(dev, 'GET', `/discussions/${d.id}`)).json() as Discussion).state).toBe('scheduled')
    // Decided in the second meeting: that item's outcome is `decided`; an item of another topic is refused.
    const other = await topic(p)
    expect((await call(pm, 'POST', `/discussions/${other.id}/decide`, { decision: 'x', agendaItemId: list[0]!.id })).statusCode).toBe(422)
    expect((await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'เลือก PWA', optionKey: 'a', agendaItemId: list[0]!.id })).statusCode).toBe(200)
    const after = (await call(dev, 'GET', `/discussions/${d.id}/agenda-items`)).json() as AgendaItem[]
    expect(after.map((i) => i.outcome)).toEqual(['decided', 'continued'])
    expect(after[1]!.notes).toContain('ค่าใช้จ่าย')
  })

  it('the AI deck: structured slides with checked citations, a slide regenerated, edits versioned, a restore', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    const res = await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุมสถาปัตยกรรม', meetingAt: MEETING } })
    expect(res.statusCode, res.body).toBe(201)
    const item = res.json() as AgendaItem
    await queue.drain()
    let deck = (await call(ba, 'GET', `/agenda-items/${item.id}/deck`)).json() as DeckResponse
    expect(deck).toMatchObject({ state: 'ready', version: 1, origin: 'ai', canEdit: false })
    const slides = deck.deck!.slides
    expect(slides).toHaveLength(8)
    expect(slides[1]!.bullets.map((b) => b.source)).toEqual(['S1', null])
    // The recommendation is marked AI-suggested whatever the model said; only cited sources are kept.
    expect(slides.find((s) => s.layout === 'recommendation')!.aiSuggested).toBe(true)
    expect(deck.deck!.sources.map((s) => s.id).sort()).toEqual(['S1', 'S2'])
    expect(slides.find((s) => s.layout === 'diagram')!.diagram!.nodes).toHaveLength(3)
    expect(draftState.prompts[0]).toContain('T-HIS mobile clinic')
    expect(draftState.prompts[0]).not.toContain('<html')

    // A BA (not the raiser) cannot regenerate; the PM regenerates one slide on top of the current version.
    expect((await call(ba, 'POST', `/agenda-items/${item.id}/deck/slides/s2/regenerate`, {})).statusCode).toBe(403)
    expect((await call(pm, 'POST', `/agenda-items/${item.id}/deck/slides/s2/regenerate`, { instruction: 'สั้นลง' })).statusCode).toBe(200)
    await queue.drain()
    deck = (await call(pm, 'GET', `/agenda-items/${item.id}/deck`)).json()
    expect(deck.version).toBe(2)
    expect(deck.deck!.slides[1]!.title).toBe('ที่มาและปัญหา (ใหม่)')
    expect(deck.deck!.slides[0]!.title).toBe('T-HIS mobile clinic (offline)')

    // A person's edit: stale base → 409; a foreign image → 422; then saved as version 3.
    const edited: Pick<Deck, 'title' | 'subtitle' | 'slides'> = { title: deck.deck!.title, subtitle: '', slides: deck.deck!.slides.map((s, i) => (i === 7 ? { ...s, notes: 'ปิดท้ายด้วยกำหนดการ' } : s)) }
    expect((await call(pm, 'PUT', `/agenda-items/${item.id}/deck`, { baseVersion: 1, deck: edited })).json().reason).toBe('version_conflict')
    const foreign = { ...edited, slides: [...edited.slides, { ...edited.slides[1]!, key: 's99', layout: 'image', image: { attachmentId: crypto.randomUUID(), caption: '' } }] }
    expect((await call(pm, 'PUT', `/agenda-items/${item.id}/deck`, { baseVersion: 2, deck: foreign })).statusCode).toBe(422)
    const saved = await call(pm, 'PUT', `/agenda-items/${item.id}/deck`, { baseVersion: 2, deck: edited })
    expect(saved.statusCode, saved.body).toBe(200)
    expect((saved.json() as DeckResponse)).toMatchObject({ version: 3, origin: 'person' })
    const versions = (await call(dev, 'GET', `/agenda-items/${item.id}/deck/versions`)).json() as DeckVersionSummary[]
    expect(versions.map((v) => [v.version, v.origin])).toEqual([[3, 'person'], [2, 'ai'], [1, 'ai']])
    expect((await call(pm, 'POST', `/agenda-items/${item.id}/deck/versions/1/restore`)).json()).toMatchObject({ version: 4, origin: 'restore' })
    const v1 = (await call(dev, 'GET', `/agenda-items/${item.id}/deck/versions/1`)).json() as Deck
    expect(((await call(dev, 'GET', `/agenda-items/${item.id}/deck`)).json() as DeckResponse).deck!.slides[1]!.title).toBe(v1.slides[1]!.title)

    // PPTX: real slides, a table, the diagram's shapes, speaker notes with the sources, Thai text.
    const pptx = await call(dev, 'GET', `/agenda-items/${item.id}/deck.pptx`)
    expect(pptx.statusCode).toBe(200)
    expect(pptx.headers['content-type']).toContain('presentationml')
    const files = unzipSync(new Uint8Array(pptx.rawPayload))
    const slideFiles = Object.keys(files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    expect(slideFiles).toHaveLength(8)
    const all = slideFiles.map((f) => strFromU8(files[f]!)).join('\n')
    expect(all).toContain('T-HIS mobile clinic (offline)')
    expect(all).toContain('<a:tbl>')
    expect(all).toContain('ข้อเสนอจาก AI')
    expect(all).toContain('typeface="Tahoma"')
    const notes = Object.keys(files).filter((f) => /notesSlide\d+\.xml$/.test(f)).map((f) => strFromU8(files[f]!)).join('\n')
    expect(notes).toContain('เล่าปัญหา')
    expect(notes).toContain('[S1]')
  })

  it('a noAi project gets the plain deck at once, never the AI; no slide regeneration; no AI actions', async () => {
    const p = await project('ลับ', { noAi: true })
    const d = await topic(p)
    const item = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING } })).json() as AgendaItem
    expect(item.deckWithheld).toBe('no_ai')
    const deck = (await call(pm, 'GET', `/agenda-items/${item.id}/deck`)).json() as DeckResponse
    expect(deck).toMatchObject({ state: 'ready', version: 1, origin: 'plain', reason: 'no_ai', canGenerate: false })
    const layouts = deck.deck!.slides.map((s) => s.layout)
    expect(layouts[0]).toBe('title')
    expect(layouts).toEqual(expect.arrayContaining(['options', 'table', 'decision']))
    expect(deck.deck!.slides.find((s) => s.layout === 'table')!.table!.rows).toHaveLength(2)
    const r = await call(pm, 'POST', `/agenda-items/${item.id}/deck/slides/s1/regenerate`, {})
    expect(r.json().reason).toBe('ai_withheld')
    expect((await call(pm, 'POST', `/agenda-items/${item.id}/deck/generate`, {})).json()).toMatchObject({ version: 2, origin: 'plain' })
    expect((await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'ตกลง' })).statusCode).toBe(200)
    await queue.drain()
    expect(draftState.calls + fastState.calls).toBe(0)
    expect(((await call(pm, 'GET', `/discussions/${d.id}/actions`)).json() as { actions: TopicAction[] }).actions).toEqual([])
  })

  it('a failed AI deck keeps the plain one so the meeting still has slides', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    draftState.output = { title: 'x', slides: [] }
    const item = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING } })).json() as AgendaItem
    await queue.drain()
    const deck = (await call(admin, 'GET', `/agenda-items/${item.id}/deck`)).json() as DeckResponse
    expect(deck).toMatchObject({ state: 'failed', reason: 'failed', version: 1, origin: 'plain' })
    expect(deck.failClass).toBeTruthy()
  })

  it('the whole-meeting deck stitches the items behind a cover, with a follow-up slide from the meeting before', async () => {
    const p = await project('T-HIS')
    const a = await topic(p)
    const b = await topic(p)
    const first = (await addToMeeting(pm, a.id, { newAgenda: { title: 'ประชุมครั้งที่ 1', meetingAt: '2099-01-08T09:00:00+07:00' }, makeDeck: false })).json() as AgendaItem
    // An open action from the first meeting.
    expect((await call(pm, 'POST', `/discussions/${a.id}/actions`, { kind: 'todo', title: 'ขอใบเสนอราคาแท็บเล็ต', ownerId: dev.id, dueDate: '2099-01-12', agendaItemId: first.id })).statusCode).toBe(201)
    const meeting = (await call(pm, 'POST', '/agendas', { title: 'ประชุมครั้งที่ 2', meetingAt: MEETING })).json()
    await addToMeeting(pm, b.id, { agendaId: meeting.id })
    await addToMeeting(pm, a.id, { agendaId: meeting.id, makeDeck: false })
    await queue.drain()
    const m = (await call(dev, 'GET', `/agendas/${meeting.id}/deck`)).json() as MeetingDeckResponse
    expect(m.deck.slides[0]!.title).toBe('ประชุมครั้งที่ 2')
    expect(m.deck.slides[1]).toMatchObject({ layout: 'table', title: 'ติดตามจากครั้งก่อน' })
    expect(m.deck.slides[1]!.table!.rows[0]![0]).toBe('ขอใบเสนอราคาแท็บเล็ต')
    expect(m.plainItems).toHaveLength(1)
    expect(m.deck.slides.filter((s) => s.subtitle.startsWith('วาระที่'))).toHaveLength(2)
    const actions = (await call(dev, 'GET', `/agendas/${meeting.id}/actions`)).json() as { followUps: TopicAction[] }
    expect(actions.followUps.map((x) => x.title)).toEqual(['ขอใบเสนอราคาแท็บเล็ต'])
    const pptx = await call(dev, 'GET', `/agendas/${meeting.id}/deck.pptx`)
    expect(pptx.statusCode).toBe(200)
    expect(Object.keys(unzipSync(new Uint8Array(pptx.rawPayload))).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))).toHaveLength(m.deck.slides.length)
  })
})

describe('actions from decisions (1.58)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    draftState.output = DECK
    fastState.calls = 0
    const db = await testDb()
    queue = new InlineJobQueue({ include: ['topic-actions'] })
    app = await makeApp({ ai: new AiGateway({ db, bus: new LiveBus(), models: models(), config: testConfig() }), jobs: queue })
    admin = await login(app, 'boss', { staff: true })
    pm = await login(app, 'pm', { staff: true, name: 'สมชาย PM' })
    dev = await login(app, 'dev', { staff: true, name: 'วิภา DEV' })
    outsider = await login(app, 'outsider', { staff: true })
    ba = await login(app, 'ba', { staff: true, name: 'อรุณ BA' })
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  const proposals = () => ({
    actions: [
      { kind: 'todo', title: 'ขอใบเสนอราคาแท็บเล็ต 10 เครื่อง', owner: 'P2', due: '2099-02-01', confidence: 0.9 },
      { kind: 'work_item', title: 'พัฒนาต้นแบบ PWA ออฟไลน์', details: 'ทำต้นแบบ 2 สัปดาห์', owner: 'P1', confidence: 0.95 },
      { kind: 'follow_up', title: 'นโยบายเข้ารหัสข้อมูลบนแท็บเล็ต', confidence: 0.6 },
      { kind: 'knowledge', title: 'ใช้ PWA สำหรับ mobile clinic', confidence: 0.9 },
      { kind: 'todo', title: 'เจ้าของที่ไม่มีในรายชื่อ', owner: 'P99', due: '1999-01-01' },
    ],
  })

  it('the AI proposes actions after a decision; a manager confirms, edits and rejects; the topic finishes when they are done', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    fastState.output = proposals()
    expect((await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'เลือก PWA และทำต้นแบบ', optionKey: 'a' })).statusCode).toBe(200)
    await queue.drain()
    let view = (await call(dev, 'GET', `/discussions/${d.id}/actions`)).json() as { followUp: TopicFollowUp; actions: TopicAction[] }
    expect(view.actions.map((a) => [a.kind, a.state, a.source]), JSON.stringify(view.actions)).toEqual([
      ['todo', 'proposed', 'ai'],
      ['work_item', 'proposed', 'ai'],
      ['topic', 'proposed', 'ai'],
      ['knowledge', 'proposed', 'ai'],
      ['todo', 'proposed', 'ai'],
    ])
    // People are given as P1, P2… in name order: the unknown owner and the past date are dropped.
    expect(view.actions[4]).toMatchObject({ ownerId: null, dueDate: null })
    expect(view.actions[0]!.ownerName).toBeTruthy()
    expect(view.followUp).toMatchObject({ stage: 'proposed', proposed: 5, canManage: true })
    // The raiser heard that proposals wait.
    const db = await testDb()
    expect(await db.select().from(notifications).where(and(eq(notifications.personId, dev.id), eq(notifications.kind, 'action')))).toHaveLength(1)
    expect(fastState.prompts.join('')).toContain('PWA + IndexedDB: เลือก PWA และทำต้นแบบ')

    // An outsider sees nothing; a manager acts (dev raised the topic: it manages it).
    expect((await call(outsider, 'GET', `/discussions/${d.id}/actions`)).statusCode).toBe(404)
    const [todo, work, follow, know, stray] = view.actions as [TopicAction, TopicAction, TopicAction, TopicAction, TopicAction]
    expect((await call(dev, 'PATCH', `/actions/${todo.id}`, { ownerId: pm.id, dueDate: '2099-02-05' })).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/actions/${todo.id}/confirm`)).statusCode).toBe(200)
    expect(await db.select().from(notifications).where(and(eq(notifications.personId, pm.id), eq(notifications.kind, 'action')))).toHaveLength(1)
    // A todo without an owner cannot be confirmed.
    expect((await call(dev, 'POST', `/actions/${stray.id}/confirm`)).json().reason).toBe('owner_required')
    expect((await call(dev, 'POST', `/actions/${stray.id}/reject`)).statusCode).toBe(200)
    // A new work item, a follow-up topic and a knowledge draft.
    expect((await call(pm, 'POST', `/actions/${work.id}/confirm`)).statusCode, 'work').toBe(200)
    expect((await call(pm, 'POST', `/actions/${follow.id}/confirm`)).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/actions/${know.id}/confirm`)).statusCode).toBe(200)
    view = (await call(pm, 'GET', `/discussions/${d.id}/actions`)).json()
    const byId = new Map(view.actions.map((a) => [a.id, a]))
    expect(byId.get(work.id)).toMatchObject({ state: 'open' })
    // 1.117.2: the PM's confirmation files a request too; the inbox makes it work.
    expect(byId.get(work.id)!.workItemId).toBeNull()
    expect((await db.select().from(topicActions).where(eq(topicActions.id, work.id)))[0]!.requestId).toBeTruthy()
    expect(byId.get(follow.id)!.followDiscussionId).toBeTruthy()
    expect(byId.get(know.id)).toMatchObject({ state: 'done' })
    expect(byId.get(know.id)!.knowledgeId).toBeTruthy()
    expect(view.followUp).toMatchObject({ stage: 'following', open: 3 })

    // งานของฉัน: the PM's todo.
    const mine = (await call(pm, 'GET', '/me/actions')).json() as TopicAction[]
    expect(mine.map((a) => a.title)).toEqual(['ขอใบเสนอราคาแท็บเล็ต 10 เครื่อง'])
    expect((await call(outsider, 'POST', `/actions/${todo.id}/done`)).statusCode).toBe(404)
    expect((await call(pm, 'POST', `/actions/${todo.id}/done`)).statusCode).toBe(200)
    // The work item done and the follow-up topic decided finish their actions.
    // (The inbox accepts the request first: the action then follows that work item.)
    const [filed] = await db.select().from(topicActions).where(eq(topicActions.id, work.id))
    expect((await call(pm, 'POST', `/requests/${filed!.requestId}/convert`, { mode: 'new', templateKey: 'new-feature' })).statusCode).toBe(200)
    const [linked] = await db.select().from(topicActions).where(eq(topicActions.id, work.id))
    expect(linked!.workItemId).toBeTruthy()
    await db.update(workItems).set({ state: 'done' }).where(eq(workItems.id, linked!.workItemId!))
    expect((await call(pm, 'POST', `/discussions/${byId.get(follow.id)!.followDiscussionId}/decide`, { decision: 'เข้ารหัส AES' })).statusCode).toBe(200)
    await queue.drain()
    view = (await call(pm, 'GET', `/discussions/${d.id}/actions`)).json()
    expect(view.followUp).toMatchObject({ stage: 'finished', open: 0 })
  })

  it('auto-assign: only confident, complete proposals apply on their own, and never a new work item', async () => {
    const p = await project('T-HIS', { autonomy: 'auto-assign' })
    const d = await topic(p)
    fastState.output = proposals()
    await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'เลือก PWA' })
    await queue.drain()
    const view = (await call(pm, 'GET', `/discussions/${d.id}/actions`)).json() as { actions: TopicAction[] }
    const s = Object.fromEntries(view.actions.map((a) => [a.title, [a.state, a.autoNote]]))
    expect(s['ขอใบเสนอราคาแท็บเล็ต 10 เครื่อง']).toEqual(['open', 'auto'])
    expect(s['พัฒนาต้นแบบ PWA ออฟไลน์']).toEqual(['proposed', 'needs_person'])
    expect(s['นโยบายเข้ารหัสข้อมูลบนแท็บเล็ต']).toEqual(['proposed', 'needs_person'])
    // Knowledge and topics always wait for a person, however confident the AI (security review #5).
    expect(s['ใช้ PWA สำหรับ mobile clinic']).toEqual(['proposed', 'needs_person'])
  })

  it('minutes written on an agenda item propose actions; a topic closes with a reason; overdue actions notify owner and chair', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    const item = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING }, makeDeck: false })).json() as AgendaItem
    fastState.output = { actions: [{ kind: 'todo', title: 'ส่งสรุปให้ผู้อำนวยการ', owner: 'P1', due: '2099-01-20', confidence: 0.9 }] }
    expect((await call(pm, 'PATCH', `/agenda-items/${item.id}`, { notes: 'มติ: ทดลอง PWA ให้วิภาส่งสรุป' })).statusCode).toBe(200)
    await queue.drain()
    let view = (await call(pm, 'GET', `/discussions/${d.id}/actions`)).json() as { followUp: TopicFollowUp; actions: TopicAction[] }
    expect(view.actions).toHaveLength(1)
    expect(view.actions[0]).toMatchObject({ agendaItemId: item.id, agendaId: item.agendaId, state: 'proposed' })
    expect(fastState.prompts.join('')).toContain('ทดลอง PWA')

    // Close needs a decided topic.
    expect((await call(pm, 'POST', `/discussions/${d.id}/close`, { reason: 'จบ' })).statusCode).toBe(409)
    await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'ทดลอง PWA' })
    await queue.drain()
    view = (await call(pm, 'GET', `/discussions/${d.id}/actions`)).json()
    await call(pm, 'PATCH', `/actions/${view.actions[0]!.id}`, { ownerId: dev.id })
    expect((await call(pm, 'POST', `/actions/${view.actions[0]!.id}/confirm`)).statusCode).toBe(200)
    // Overdue: due yesterday → the owner and the meeting's chair (the PM who created it) are told once.
    const db = await testDb()
    await db.update(topicActions).set({ dueDate: '2000-01-01' }).where(eq(topicActions.id, view.actions[0]!.id))
    const deps = await testDeps()
    expect(await notifyOverdueActions(deps)).toBe(1)
    expect(await notifyOverdueActions(deps)).toBe(0)
    const overdue = await db.select().from(notifications).where(eq(notifications.dedupeKey, `action-overdue:${view.actions[0]!.id}`))
    expect(overdue.map((n) => n.personId).sort()).toEqual([pm.id, dev.id].sort())
    expect(((await call(pm, 'GET', `/discussions/${d.id}/actions`)).json() as { followUp: TopicFollowUp }).followUp.overdue).toBe(1)
    const closed = await call(pm, 'POST', `/discussions/${d.id}/close`, { reason: 'ย้ายไปติดตามในโครงการใหม่' })
    expect(closed.statusCode).toBe(200)
    expect((closed.json() as { followUp: TopicFollowUp }).followUp).toMatchObject({ stage: 'finished', closedReason: 'ย้ายไปติดตามในโครงการใหม่' })
    void agendas
  })
})

describe('pptx helpers', () => {
  it('reads PNG and JPEG sizes from their headers', () => {
    const png = Buffer.alloc(32)
    png.writeUInt32BE(0x89504e47, 0)
    png.writeUInt32BE(640, 16)
    png.writeUInt32BE(480, 20)
    expect(imageSize(png)).toEqual({ w: 640, h: 480 })
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0, 0, 0, 0, 0])
    expect(imageSize(jpg)).toEqual({ w: 640, h: 480 })
    expect(imageSize(Buffer.from('nope'))).toBeNull()
  })

  it('draws an image slide from the topic file', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    const id = crypto.randomUUID()
    const buf = await deckToPptx(
      { title: 'ภาพ', subtitle: '', sources: [], slides: [{ key: 's1', layout: 'image', title: 'ภาพประกอบ', subtitle: '', bullets: [], options: [], table: null, diagram: null, image: { attachmentId: id, caption: 'หน้าจอ' }, notes: '', aiSuggested: false }] },
      new Map([[id, { data: png, contentType: 'image/png' }]]),
    )
    const files = unzipSync(new Uint8Array(buf))
    expect(Object.keys(files).some((f) => f.startsWith('ppt/media/'))).toBe(true)
  })

  it('follows the Office Open XML rules PowerPoint checks when it opens the file', async () => {
    const base = { subtitle: 'รอง', bullets: [], options: [], table: null, diagram: null, image: null, notes: 'บันทึก', aiSuggested: false }
    const bullets = [{ text: 'ข้อ 1', source: 'K1' }, { text: 'ข้อ 2', source: null }]
    const option = { title: 'ทาง ก', pros: 'เร็ว', cons: 'แพง', cost: '10', risk: 'ต่ำ' }
    const buf = await deckToPptx(
      {
        title: 'วาระ',
        subtitle: '',
        sources: [{ id: 'K1', title: 'ที่มา', kind: 'knowledge', department: false, entryId: null, attachmentId: null, image: false }],
        slides: [
          { ...base, key: 's1', layout: 'title', title: 'วาระ', bullets },
          { ...base, key: 's2', layout: 'bullets', title: 'ข้อ', bullets, aiSuggested: true },
          { ...base, key: 's3', layout: 'options', title: 'ทางเลือก', options: [option, option] },
          { ...base, key: 's4', layout: 'table', title: 'ตาราง', table: { columns: ['ก', 'ข'], rows: [['1', '2']] } },
          { ...base, key: 's5', layout: 'diagram', title: 'ภาพ', diagram: { nodes: [{ id: 'a', label: 'ก' }, { id: 'b', label: 'ข' }], edges: [{ from: 'a', to: 'b', label: 'ไป' }] } },
          { ...base, key: 's6', layout: 'decision', title: 'ตัดสินใจ', bullets },
        ],
      },
      new Map(),
    )
    expectOfficeFile(buf)
  })
})

void agendaDeckVersions

/** Runs debounced jobs at once (the record job waits 30 seconds in production). */
class NoDelayQueue extends InlineJobQueue {
  override async send(name: JobName, data: { id: string }): Promise<void | boolean> {
    return super.send(name, data)
  }
}

describe('decision records: topics and meetings become decision knowledge (1.58)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    draftState.output = DECK
    recordState.outputs = []
    recordState.calls = 0
    const db = await testDb()
    queue = new NoDelayQueue({ include: ['topic-knowledge', 'agenda-deck'] })
    app = await makeApp({ ai: new AiGateway({ db, bus: new LiveBus(), models: models(), config: testConfig() }), jobs: queue })
    admin = await login(app, 'boss', { staff: true })
    pm = await login(app, 'pm', { staff: true, name: 'สมชาย PM' })
    dev = await login(app, 'dev', { staff: true, name: 'วิภา DEV' })
    outsider = await login(app, 'outsider', { staff: true })
    ba = await login(app, 'ba', { staff: true, name: 'อรุณ BA' })
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  type TK = { entries: { id: string; title: string; body: string; status: string; decisionState: string | null; replacedById: string | null; version: number }[]; drafts: { captureId: string; kind: string; state: string; draft: { id: string; body: string; supersedesId: string | null } | null; replaces: { id: string } | null }[]; withheld: string | null; canDecide: boolean }
  const records = async (who: Who, id: string) => (await call(who, 'GET', `/discussions/${id}/decision-records`)).json() as TK

  it('a decided topic gets an ADR draft (รอตรวจ) of its record; its owner confirms it; a later decision on the same question replaces it', async () => {
    const p = await project('T-HIS')
    const a = await topic(p)
    expect((await call(pm, 'POST', `/discussions/${a.id}/decide`, { decision: 'ใช้ PWA + IndexedDB', optionKey: 'a' })).statusCode).toBe(200)
    await queue.drain()
    let tk = await records(dev, a.id)
    // The plain record is the topic's at once (active); the AI's ADR is a proposed new version waiting (a draft).
    expect(tk.entries).toHaveLength(1)
    const plain = tk.entries.find((e) => e.status === 'confirmed')!
    expect(plain).toMatchObject({ decisionState: 'active' })
    expect(plain.body).toContain('ตัดสินใจโดย: สมชาย PM')
    expect(tk.drafts[0]).toMatchObject({ kind: 'decision', state: 'drafted', replaces: null })
    const draft = tk.drafts[0]!.draft!
    expect(draft.supersedesId).toBe(plain.id)
    for (const part of ['**คำถาม:**', '## บริบท', '## ทางเลือกที่พิจารณา', '## ข้อตัดสินใจ', '## เหตุผล', '**ผู้ตัดสินใจ:** สมชาย PM', `(/discussions/${a.id})`]) expect(draft.body).toContain(part)
    expect(tk.canDecide).toBe(true)
    // Not a manager of the topic: 403; outsiders do not see it.
    expect((await call(ba, 'POST', `/decision-records/${tk.drafts[0]!.captureId}/confirm`, {})).statusCode).toBe(403)
    expect((await call(outsider, 'GET', `/discussions/${a.id}/decision-records`)).statusCode).toBe(404)
    // The raiser confirms in one click: version 2 of the record, the ADR text.
    expect((await call(dev, 'POST', `/decision-records/${tk.drafts[0]!.captureId}/confirm`, {})).statusCode).toBe(200)
    tk = await records(dev, a.id)
    expect(tk.entries).toHaveLength(1)
    expect(tk.entries[0]).toMatchObject({ version: 2, status: 'confirmed', decisionState: 'active' })
    expect(tk.entries[0]!.body).toContain('## เหตุผล')
    const aRecord = tk.entries[0]!.id

    // The same question decided again in another topic: the AI names the earlier record; confirming replaces it.
    const b = await topic(p)
    const related = (await call(dev, 'GET', `/discussions/${b.id}/related-decisions`)).json() as { id: string; decisionState: string }[]
    expect(related.map((r) => r.id)).toContain(aRecord)
    recordState.outputs.push({ ...ADR, decision: 'เปลี่ยนเป็น Native app', replaces: 'K1' })
    await call(pm, 'POST', `/discussions/${b.id}/decide`, { decision: 'เปลี่ยนเป็น Native app + SQLite', optionKey: 'b' })
    await queue.drain()
    let tb = await records(pm, b.id)
    expect(tb.drafts[0]!.replaces?.id).toBe(aRecord)
    expect(tb.drafts[0]!.draft!.body).toContain(`**แทนที่ข้อตัดสินใจเดิม:** [`)
    expect((await call(pm, 'POST', `/decision-records/${tb.drafts[0]!.captureId}/confirm`, { body: `${tb.drafts[0]!.draft!.body}\n\nแก้ไขโดย PM` })).statusCode).toBe(200)
    tb = await records(pm, b.id)
    const bRecord = tb.entries[0]!
    expect(bRecord.body).toContain('แก้ไขโดย PM')
    tk = await records(dev, a.id)
    expect(tk.entries[0]).toMatchObject({ decisionState: 'superseded', replacedById: bRecord.id })
    // The knowledge page filters decisions by standing; history stays (the superseded record is still readable).
    const sup = (await call(pm, 'GET', `/knowledge?projectId=${p}&decisionState=superseded`)).json() as { id: string }[]
    expect(sup.map((e) => e.id)).toEqual([tk.entries[0]!.id])
    const active = (await call(pm, 'GET', `/knowledge?projectId=${p}&decisionState=active`)).json() as { id: string }[]
    expect(active.map((e) => e.id)).toEqual([bRecord.id])

    // A third topic on the question: its deck has a "ข้อตัดสินใจที่เกี่ยวข้อง" slide citing the past records.
    const c = await topic(p)
    const item = (await addToMeeting(pm, c.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING } })).json() as AgendaItem
    await queue.drain()
    const deck = ((await call(pm, 'GET', `/agenda-items/${item.id}/deck`)).json() as DeckResponse).deck!
    const rel = deck.slides.find((x) => x.key === 'related')!
    expect(rel.title).toBe('ข้อตัดสินใจที่เกี่ยวข้อง')
    expect(rel.bullets.some((x) => x.text.includes('ถูกแทนที่แล้ว'))).toBe(true)
    const relSources = rel.bullets.map((x) => deck.sources.find((s2) => s2.id === x.source)?.entryId)
    expect(relSources).toEqual(expect.arrayContaining([bRecord.id]))
    expect(deck.slides.findIndex((x) => x.key === 'related')).toBeLessThan(deck.slides.findIndex((x) => x.layout === 'decision'))
  })

  it('minutes on an undecided topic make a ประเด็นเปิด summary; deciding it later supersedes the open question', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    const item = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING }, makeDeck: false })).json() as AgendaItem
    recordState.outputs.push({ ...ADR, decision: '', rationale: '', openPoints: 'ต้องการใบเสนอราคาก่อนตัดสินใจ' })
    await call(pm, 'PATCH', `/agenda-items/${item.id}`, { notes: 'ที่ประชุมอภิปรายข้อดีข้อเสียของทั้งสองทางเลือก '.repeat(6), outcome: 'continued' })
    await queue.drain()
    let tk = await records(pm, d.id)
    expect(tk.drafts[0]).toMatchObject({ kind: 'open_question', state: 'drafted' })
    expect(tk.drafts[0]!.draft!.body).toContain('ยังไม่ได้ตัดสินใจ')
    await call(pm, 'POST', `/decision-records/${tk.drafts[0]!.captureId}/confirm`, {})
    tk = await records(pm, d.id)
    const open = tk.entries.find((e) => e.decisionState === 'open')!
    expect(open.title.startsWith('ประเด็นเปิด:')).toBe(true)

    await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'ใช้ PWA', agendaItemId: item.id })
    await queue.drain()
    tk = await records(pm, d.id)
    const waiting = tk.drafts.find((x) => x.state === 'drafted')!
    expect(waiting.kind).toBe('decision')
    await call(pm, 'POST', `/decision-records/${waiting.captureId}/confirm`, {})
    tk = await records(pm, d.id)
    expect(tk.entries.find((e) => e.id === open.id || e.title === open.title)).toMatchObject({ decisionState: 'superseded' })
    expect(tk.entries.filter((e) => e.decisionState === 'active')).toHaveLength(1)
  })

  it('no AI for withheld topics: the plain record stays and asking for a draft is refused', async () => {
    const p = await project('ลับ', { noAi: true })
    const d = await topic(p)
    await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'ตกลง' })
    await queue.drain()
    const tk = await records(pm, d.id)
    expect(tk).toMatchObject({ withheld: 'no_ai', drafts: [] })
    expect(tk.entries).toHaveLength(1)
    expect(tk.entries[0]).toMatchObject({ status: 'confirmed', decisionState: 'active' })
    expect((await call(pm, 'POST', `/discussions/${d.id}/decision-records/draft`)).json().reason).toBe('ai_withheld')
    expect(recordState.calls).toBe(0)
  })

  it('auto-assign projects confirm a confident record by themselves, but never one that replaces another decision', async () => {
    const p = await project('T-HIS', { autonomy: 'auto-assign' })
    const a = await topic(p)
    await call(pm, 'POST', `/discussions/${a.id}/decide`, { decision: 'ใช้ PWA' })
    await queue.drain()
    let tk = await records(pm, a.id)
    expect(tk.drafts[0]!.state).toBe('auto_confirmed')
    expect(tk.entries).toHaveLength(1)
    expect(tk.entries[0]!.body).toContain('## เหตุผล')
    const b = await topic(p)
    recordState.outputs.push({ ...ADR, replaces: 'K1', confidence: 0.99 })
    await call(pm, 'POST', `/discussions/${b.id}/decide`, { decision: 'ใช้ Native' })
    await queue.drain()
    tk = await records(pm, b.id)
    expect(tk.drafts[0]!.state).toBe('drafted')
    // A person can also say which earlier decision a topic replaces.
    expect((await call(pm, 'POST', `/discussions/${b.id}/decision-records/replace`, { entryId: (await records(pm, a.id)).entries[0]!.id })).statusCode).toBe(200)
    expect((await records(pm, a.id)).entries[0]!.decisionState).toBe('superseded')
  })
})

describe('security review of 1.58 (PR #131)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    draftState.output = DECK
    recordState.outputs = []
    fastState.output = { actions: [] }
    fastState.calls = 0
    const db = await testDb()
    queue = new NoDelayQueue({ include: ['topic-actions', 'topic-knowledge'] })
    app = await makeApp({ ai: new AiGateway({ db, bus: new LiveBus(), models: models(), config: testConfig() }), jobs: queue })
    admin = await login(app, 'boss', { staff: true })
    pm = await login(app, 'pm', { staff: true, name: 'สมชาย PM' })
    dev = await login(app, 'dev', { staff: true, name: 'วิภา DEV' })
    outsider = await login(app, 'outsider', { staff: true })
    ba = await login(app, 'ba', { staff: true, name: 'อรุณ BA' })
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  const todo = (ownerId: string | null, extra: Record<string, unknown> = {}) => ({ kind: 'todo', title: 'ส่งสรุป', ownerId, dueDate: '2099-02-01', confirm: false, ...extra })

  /** A project only `who` (and admins) belong to, with `who` as PM: makes `who` an agenda editor elsewhere. */
  async function ownProject(name: string, who: Who): Promise<string> {
    const { id } = (await call(admin, 'POST', '/projects', { name, description: 'โครงการแยกสำหรับทดสอบสิทธิ์' })).json() as { id: string }
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles: ['PM'] })).statusCode).toBe(200)
    return id
  }

  it('#1 chairing a meeting grants nothing alone: only a chair who leads the topic work item stream manages it', async () => {
    const p = await project('T-HIS')
    await ownProject('อื่น', ba) // ba: a PM elsewhere, so an agenda editor; only a BA in T-HIS
    const d = await topic(p)
    const item = (await addToMeeting(ba, d.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING }, makeDeck: false })).json() as AgendaItem
    const ag = (await call(ba, 'GET', `/agendas/${item.agendaId}`)).json() as { chairId: string; chairName: string }
    expect(ag).toMatchObject({ chairId: ba.id, chairName: 'อรุณ BA' })
    const view = async () => ((await call(ba, 'GET', `/discussions/${d.id}/actions`)).json() as { followUp: TopicFollowUp }).followUp
    expect((await view()).canManage).toBe(false)
    expect((await call(ba, 'POST', `/discussions/${d.id}/actions`, todo(dev.id))).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/discussions/${d.id}/close`, { reason: 'ปิด' })).statusCode).toBe(403)

    // Chair and lead of the topic work item stream: manages it.
    await startAtOnce(p)
    const db = await testDb()
    const created = (await call(pm, 'POST', `/discussions/${d.id}/actions`, { kind: 'work_item', title: 'ต้นแบบ', confirm: true, ownerId: dev.id })).json() as { actions: TopicAction[] }
    const wi = created.actions[0]!.workItemId!
    const [s] = await db.insert(streams).values({ projectId: p, key: 'mobile', nameTh: 'โมบาย', leadId: ba.id }).returning()
    await db.update(workItems).set({ streamId: s!.id }).where(eq(workItems.id, wi))
    await db.update(discussions).set({ workItemId: wi }).where(eq(discussions.id, d.id))
    expect((await view()).canManage).toBe(true)
    // ...but not once someone else chairs that meeting.
    expect((await call(ba, 'PUT', `/agendas/${item.agendaId}/chair`, { chairId: pm.id })).statusCode).toBe(200)
    expect((await view()).canManage).toBe(false)
    // A chair must be staff; only an agenda editor who created or chairs the meeting changes it.
    const requester = await login(app, 'req')
    expect((await call(pm, 'PUT', `/agendas/${item.agendaId}/chair`, { chairId: requester.id })).statusCode).toBe(422)
    expect((await call(dev, 'PUT', `/agendas/${item.agendaId}/chair`, { chairId: dev.id })).statusCode).toBe(403)

    // A department topic: chairing never manages it (admins and the raiser only).
    const dep = await call(dev, 'POST', '/discussions', { question: 'นโยบายการใช้แท็บเล็ตของแผนก', details: 'ทุกโครงการใช้ร่วมกัน', requestBrief: false })
    expect(dep.statusCode, dep.body).toBe(201)
    const depId = (dep.json() as Discussion).id
    expect((await addToMeeting(ba, depId, { newAgenda: { title: 'ประชุมแผนก', meetingAt: MEETING }, makeDeck: false })).statusCode).toBe(201)
    expect((await call(ba, 'POST', `/discussions/${depId}/actions`, todo(dev.id))).statusCode).toBe(403)
  })

  it('#2 a decision replaces only one of its own scope; a department decision only by an admin', async () => {
    expect(mayReplace(null, 'p1', 'p1')).toBe(true)
    expect(mayReplace(null, 'p1', 'p2')).toBe(false)
    expect(mayReplace(null, 'p1', null)).toBe(false)
    expect(mayReplace({ id: 'x', isAdmin: false, isStaff: true } as never, 'p1', null)).toBe(false)
    expect(mayReplace({ id: 'x', isAdmin: true, isStaff: true } as never, 'p1', null)).toBe(true)

    const dep = (await call(admin, 'POST', '/discussions', { question: 'แท็บเล็ตของแผนกใช้ระบบปฏิบัติการอะไร', details: 'ใช้ร่วมกันทุกโครงการ', requestBrief: false })).json() as Discussion
    expect((await call(admin, 'POST', `/discussions/${dep.id}/decide`, { decision: 'ใช้ Android' })).statusCode).toBe(200)
    await queue.drain()
    const depRecord = ((await call(admin, 'GET', `/discussions/${dep.id}/decision-records`)).json() as { entries: { id: string; projectId: string | null }[] }).entries[0]!
    const p = await project('T-HIS')
    const b = await topic(p)
    // The AI names the department decision: dropped, a project topic never replaces it by itself.
    recordState.outputs.push({ ...ADR, replaces: 'K1' })
    await call(pm, 'POST', `/discussions/${b.id}/decide`, { decision: 'ใช้ iPad' })
    await queue.drain()
    const tb = (await call(pm, 'GET', `/discussions/${b.id}/decision-records`)).json() as { drafts: { captureId: string; replaces: { id: string } | null }[] }
    expect(tb.drafts[0]!.replaces).toBeNull()
    expect((await call(pm, 'POST', `/decision-records/${tb.drafts[0]!.captureId}/confirm`, {})).statusCode).toBe(200)
    const live = async () => ((await call(admin, 'GET', `/discussions/${dep.id}/decision-records`)).json() as { entries: { decisionState: string }[] }).entries[0]!.decisionState
    expect(await live()).toBe('active')
    // By hand: a PM of the project may not; an admin may.
    expect((await call(pm, 'POST', `/discussions/${b.id}/decision-records/replace`, { entryId: depRecord.id })).statusCode).toBe(403)
    expect(await live()).toBe('active')
    expect((await call(admin, 'POST', `/discussions/${b.id}/decision-records/replace`, { entryId: depRecord.id })).statusCode).toBe(200)
    expect(await live()).toBe('superseded')
    // Another project's decision: 404, never touched.
    const q = await ownProject('อื่น', pm)
    const c = (await call(pm, 'POST', '/discussions', { projectId: q, question: 'โครงการอื่นใช้ระบบอะไร', details: 'รายละเอียด', requestBrief: false })).json() as Discussion
    await call(pm, 'POST', `/discussions/${c.id}/decide`, { decision: 'ใช้ระบบเดิม' })
    await queue.drain()
    const cRecord = ((await call(pm, 'GET', `/discussions/${c.id}/decision-records`)).json() as { entries: { id: string }[] }).entries[0]!
    expect((await call(admin, 'POST', `/discussions/${b.id}/decision-records/replace`, { entryId: cRecord.id })).statusCode).toBe(404)
  })

  it('#3 an action owner is staff who sees the topic; notifications skip anyone who no longer does', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    const requester = await login(app, 'req', { name: 'ผู้ขอบริการภายนอก' })
    expect((await call(pm, 'POST', `/discussions/${d.id}/actions`, todo(outsider.id))).json().reason).toBe('owner_cannot_see')
    expect((await call(pm, 'POST', `/discussions/${d.id}/actions`, todo(requester.id))).statusCode).toBe(422)
    const ok = (await call(pm, 'POST', `/discussions/${d.id}/actions`, todo(ba.id))).json() as { actions: TopicAction[] }
    const a = ok.actions[0]!
    expect((await call(pm, 'PATCH', `/actions/${a.id}`, { ownerId: outsider.id })).statusCode).toBe(422)
    // The AI is shown only people who may own actions.
    fastState.output = { actions: [] }
    const item = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ประชุม', meetingAt: MEETING, attendeeIds: [outsider.id, requester.id] }, makeDeck: false })).json() as AgendaItem
    await call(pm, 'PATCH', `/agenda-items/${item.id}`, { notes: 'มติ: ทดลอง PWA' })
    await queue.drain()
    expect(fastState.prompts.join('')).not.toContain('outsider')
    expect(fastState.prompts.join('')).toContain('อรุณ BA')
    expect(fastState.prompts.join('')).not.toContain('ผู้ขอบริการภายนอก')
    // Confirmed to ba, ba then leaves the project: the overdue notice goes to the raiser only.
    expect((await call(pm, 'POST', `/actions/${a.id}/confirm`)).statusCode).toBe(200)
    expect((await call(admin, 'DELETE', `/projects/${p}/members/${ba.id}`)).statusCode).toBeLessThan(300)
    const db = await testDb()
    await db.update(topicActions).set({ dueDate: '2000-01-01' }).where(eq(topicActions.id, a.id))
    expect(await notifyOverdueActions(await testDeps())).toBe(1)
    const overdue = await db.select().from(notifications).where(eq(notifications.dedupeKey, `action-overdue:${a.id}`))
    expect(overdue.map((n) => n.personId)).toEqual([dev.id])
  })

  it('#4 due dates not in the past, at most 30 actions a topic and 20 new ones an hour', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    expect((await call(pm, 'POST', `/discussions/${d.id}/actions`, todo(dev.id, { dueDate: '2000-01-01' }))).json().reason).toBe('due_past')
    const a = ((await call(pm, 'POST', `/discussions/${d.id}/actions`, todo(dev.id))).json() as { actions: TopicAction[] }).actions[0]!
    expect((await call(pm, 'PATCH', `/actions/${a.id}`, { dueDate: '2000-01-01' })).json().reason).toBe('due_past')
    const db = await testDb()
    const rows = (n: number, discussionId: string, createdBy: string, createdAt = new Date()) =>
      Array.from({ length: n }, (_, i) => ({ discussionId, kind: 'todo' as const, title: `งาน ${i}`, createdBy, createdAt, source: 'person' as const }))
    // The per-topic cap.
    await db.insert(topicActions).values(rows(ACTION_MAX_PER_TOPIC - 1, d.id, admin.id, new Date(Date.now() - 2 * 3600_000)))
    const full = await call(pm, 'POST', `/discussions/${d.id}/actions`, todo(dev.id))
    expect(full.statusCode).toBe(409)
    expect(full.json().reason).toBe('actions_limit')
    // The hourly rate, on another topic.
    const e = await topic(p)
    await db.insert(topicActions).values(rows(ACTION_CREATE_PER_HOUR, e.id, pm.id).map((r) => ({ ...r, state: 'rejected' as const })))
    const fast = await call(pm, 'POST', `/discussions/${e.id}/actions`, todo(dev.id))
    expect(fast.statusCode).toBe(429)
    expect(fast.json().reason).toBe('actions_rate')
  })

  it('#5 only confident, complete todos and tasks confirm by themselves', () => {
    const base = { title: 'x', details: '', ownerId: 'o', dueDate: '2099-01-01', projectId: null, workItemId: null, templateKey: null, confidence: 0.99 }
    expect(autoConfirmable({ ...base, kind: 'todo' } as never)).toBe(true)
    expect(autoConfirmable({ ...base, kind: 'task' } as never)).toBe(true)
    for (const kind of ['knowledge', 'topic', 'work_item']) expect(autoConfirmable({ ...base, kind } as never)).toBe(false)
    expect(autoConfirmable({ ...base, kind: 'todo', confidence: 0.1 } as never)).toBe(false)
  })

  it('#6 an action naming a project the viewer cannot see shows no project or work item name', async () => {
    const p = await project('T-HIS')
    const q = await ownProject('ลับ', pm)
    await startAtOnce(q)
    const d = await topic(p)
    const db = await testDb()
    const created = (await call(pm, 'POST', `/discussions/${d.id}/actions`, { kind: 'work_item', title: 'งานในโครงการลับ', projectId: q, ownerId: pm.id, confirm: true })).json() as { actions: TopicAction[] }
    const a = created.actions[0]!
    expect(a.projectName).toBe('ลับ')
    expect(a.workItemTitle).toBeTruthy()
    const seen = ((await call(dev, 'GET', `/discussions/${d.id}/actions`)).json() as { actions: TopicAction[] }).actions.find((x) => x.id === a.id)!
    expect(seen.projectName).toBeNull()
    expect(seen.workItemTitle).toBeNull()
    void db
  })

  it('#7 follow-ups come only from earlier meetings of the same chair or with a topic in common', async () => {
    const p = await project('T-HIS')
    const q = await ownProject('อื่น', ba)
    void q
    const d = await topic(p)
    const e = await topic(p)
    // An unrelated earlier meeting (another chair, another topic) with an open action.
    const other = (await addToMeeting(ba, e.id, { newAgenda: { title: 'ประชุมอื่น', meetingAt: '2099-01-01T09:00:00+07:00' }, makeDeck: false })).json() as AgendaItem
    const db = await testDb()
    const mk = async (topicId: string, agendaId: string, title: string) =>
      db.insert(topicActions).values({ discussionId: topicId, agendaId, kind: 'todo', title, state: 'open', ownerId: dev.id, createdBy: pm.id, source: 'person' })
    await mk(e.id, other.agendaId, 'จากประชุมอื่น')
    // An earlier meeting of the same topic.
    const before = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ครั้งก่อน', meetingAt: '2099-01-08T09:00:00+07:00' }, makeDeck: false })).json() as AgendaItem
    await mk(d.id, before.agendaId, 'จากครั้งก่อน')
    await db.update(agendas).set({ chairId: ba.id }).where(eq(agendas.id, before.agendaId))
    const now = (await addToMeeting(pm, d.id, { newAgenda: { title: 'ครั้งนี้', meetingAt: MEETING }, makeDeck: false })).json() as AgendaItem
    const view = (await call(pm, 'GET', `/agendas/${now.agendaId}/actions`)).json() as { followUps: TopicAction[] }
    expect(view.followUps.map((a) => a.title)).toEqual(['จากครั้งก่อน'])
  })

  it('#8 pptx: control characters stripped, bad image sizes and oversized images left out, an ASCII file name', async () => {
    const png = (w: number, h: number) => {
      const b = Buffer.alloc(32)
      b.writeUInt32BE(0x89504e47, 0)
      b.writeUInt32BE(w, 16)
      b.writeUInt32BE(h, 20)
      return b
    }
    expect(imageSize(png(0, 0))).toBeNull()
    expect(imageSize(png(100000, 10))).toBeNull()
    expect(xmlSafe('a\u0001b\u000Bc￾\uD800d\te\n')).toBe('abcd\te\n')
    const id = crypto.randomUUID()
    const slide = (key: string, attachmentId: string) => ({ key, layout: 'image' as const, title: `ภาพ\u0007${key}`, subtitle: '', bullets: [], options: [], table: null, diagram: null, image: { attachmentId, caption: 'cap\u0000' }, notes: '\u001F', aiSuggested: false })
    const buf = await deckToPptx({ title: 'ชื่อ\u0002', subtitle: '', sources: [], slides: [slide('s1', id)] }, new Map([[id, { data: png(0, 0), contentType: 'image/png' }]]))
    const files = unzipSync(new Uint8Array(buf))
    expect(Object.keys(files).some((f) => f.startsWith('ppt/media/') && f !== 'ppt/media/')).toBe(false)
    const xml = Object.entries(files).filter(([f]) => f.endsWith('.xml')).map(([, v]) => strFromU8(v)).join('')
    expect(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml)).toBe(false)
    // Budget: one too big picture, then the deck total.
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    const big = { data: Buffer.alloc(PPTX_IMAGE_MAX_BYTES + 1), contentType: 'image/png' }
    const ok = { data: Buffer.alloc(PPTX_IMAGE_MAX_BYTES), contentType: 'image/png' }
    const kept = withinImageBudget({ title: 't', subtitle: '', sources: [], slides: ids.map((x, i) => slide(`s${i}`, x)) } as Deck, new Map([[ids[0]!, big], [ids[1]!, ok], [ids[2]!, ok], [ids[3]!, ok]]))
    expect([...kept.keys()]).toEqual([ids[1], ids[2]])
    expect(2 * PPTX_IMAGE_MAX_BYTES).toBeLessThanOrEqual(PPTX_DECK_IMAGE_BYTES)
    expect(pptxDisposition('สไลด์ T-HIS "x"')).toBe(`attachment; filename="T-HIS-x.pptx"; filename*=UTF-8''${encodeURIComponent('สไลด์-T-HIS-x.pptx')}`)
    expect(pptxDisposition('สไลด์')).toMatch(/^attachment; filename="deck\.pptx"; filename\*=UTF-8''/)
  })

  it('#9 AI proposal runs are capped per day and the raiser hears once a day', async () => {
    const p = await project('T-HIS')
    const d = await topic(p)
    fastState.output = { actions: [{ kind: 'todo', title: 'ขอใบเสนอราคา', owner: 'P1', due: '2099-02-01', confidence: 0.5 }] }
    await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'เลือก PWA' })
    await queue.drain()
    for (let i = 1; i < ACTION_DAILY_RUNS; i++) {
      const r = await call(pm, 'POST', `/discussions/${d.id}/actions/propose`)
      expect(r.statusCode, r.body).toBe(200)
      await queue.drain()
    }
    const over = await call(pm, 'POST', `/discussions/${d.id}/actions/propose`)
    expect(over.statusCode).toBe(429)
    expect(over.json().reason).toBe('proposal_limit')
    expect(fastState.calls).toBe(ACTION_DAILY_RUNS)
    const db = await testDb()
    expect(await db.select().from(notifications).where(and(eq(notifications.personId, dev.id), eq(notifications.kind, 'action')))).toHaveLength(1)
  })
})
