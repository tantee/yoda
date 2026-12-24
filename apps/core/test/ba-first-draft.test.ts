import type { FastifyInstance } from 'fastify'
import type { Task, WorkItemDetail, WorkspaceFullView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { aiCalls, events, projects, workItems, workspaces, workspaceScreens } from '../src/db/schema.js'
import { InlineJobQueue, POLICY, SINGLETON, type JobName } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { bangkokDay } from '../src/work/briefing.js'
import { applyOps, emptyModel, REQUIREMENT_KINDS, type WsOp, type WsText } from '@yoda/shared'
import { rebaseTurn } from '../src/workspace/service.js'
import { translateTexts } from '../src/workspace/turn.js'
import { runSketches } from '../src/workspace/auto-sketch.js'
import { stopTurns } from '../src/workspace/team.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, withRev, type Who } from './support.js'

/**
 * 1.117.21: the AI's first requirements draft is a full one (stories, rules, needs, flows and screens), written on the
 * deep model; what it leaves out is asked for once more in the same job; its main screens are then sketched in the
 * background.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }
/** One scripted model: `turns` for the step loop, `answers` for the calls without tools (a one-call draft, the follow-up), `sketch` for mock pages. */
function scripted(modelId: string) {
  const state = {
    turns: [] as Turn[],
    answers: [] as string[],
    loops: 0,
    oneCalls: [] as string[],
    sketches: [] as string[],
    maxOut: [] as (number | undefined)[],
    sketch: async (_prompt: string): Promise<string> => PAGE,
    onOneCall: null as (() => void) | null,
  }
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (opts) => {
      const prompt = JSON.stringify(opts.prompt)
      if ((opts.tools ?? []).length) {
        state.loops++
        state.maxOut.push(opts.maxOutputTokens)
        return { stream: turnStream(state.turns.shift() ?? { text: 'done' }) }
      }
      if (prompt.includes('You design one screen of a web application')) {
        state.sketches.push(/# The screen\\n\\n```\\n(S-\d+)/.exec(prompt)?.[1] ?? '?')
        return { stream: turnStream({ text: await state.sketch(prompt) }) }
      }
      state.oneCalls.push(prompt)
      state.maxOut.push(opts.maxOutputTokens)
      state.onOneCall?.()
      return { stream: turnStream({ text: state.answers.shift() ?? '{}' }) }
    },
  })
  return { model, state }
}
const PAGE = JSON.stringify({ html: '<!doctype html><html><body><h1>นัดของฉัน</h1><p data-state="normal">ข้อมูลสมมติ</p></body></html>', states: [{ id: 'normal', label: 'ปกติ' }], note: 'ร่างแรก' })
const call1 = (name: string, input: unknown): Turn => ({ toolCalls: [{ name, input }] })
const applyTurn = (ops: unknown[]) => call1('apply_ops', { ops })
const submit = (extra: object = {}) => call1('submit_result', { reply: 'Drafted the first version.', summary: 'First draft', ...extra })

const story = (i: number, extra: object = {}) => ({
  op: 'add', kind: 'story', as: `$s${i}`,
  fields: { title: `Story ${i}`, role: 'patient', want: `to do thing ${i}`, so: 'I need not call', ac: [{ text: 'The usual case' }, { text: 'The exception' }], ...extra },
})
const BASE = [
  { op: 'add', kind: 'goal', fields: { title: 'Fewer calls' } },
  { op: 'add', kind: 'actor', as: '$a', fields: { title: 'patient' } },
  { op: 'add', kind: 'activity', as: '$m', fields: { title: 'Reschedule', steps: [{ title: 'Pick' }] } },
  { op: 'add', kind: 'slice', as: '$r', fields: { title: 'First release' } },
]
const placed = { activity: '$m', slice: '$r' }
const REST = [
  { op: 'add', kind: 'rule', fields: { title: 'At most twice', stories: ['$s1'] } },
  { op: 'add', kind: 'nfr', fields: { title: 'Only the patient sees it', category: 'security' } },
]
const flowOp = (story: string, lane?: string) => ({
  op: 'add', kind: 'flow',
  fields: {
    title: 'Reschedule', stories: [story],
    nodes: [{ id: 'S', type: 'start', label: 'Open' }, { id: 'P', type: 'step', label: 'Pick a slot' }, { id: 'D', type: 'decision', label: 'Free?' }, { id: 'E', type: 'end', label: 'Moved' }, { id: 'X', type: 'end', label: 'Refused' }].map((n) => ({ ...n, ...(lane ? { lane } : {}) })),
    edges: [{ from: 'S', to: 'P' }, { from: 'P', to: 'D' }, { from: 'D', to: 'E', label: 'yes' }, { from: 'D', to: 'X', label: 'no' }],
  },
})
const screenOp = (title: string, stories: string[]) => ({ op: 'add', kind: 'screen', fields: { title, detail: `Shows ${title}`, stories, states: [{ id: 'empty', label: 'Nothing yet' }] } })
const FULL = [...BASE, story(1, placed), story(2, placed), ...REST, flowOp('$s1', '$a'), screenOp('My appointments', ['$s1']), screenOp('Pick a time', ['$s2'])]

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let nurse: Who
let draft: ReturnType<typeof scripted>
let deep: ReturnType<typeof scripted>
let ignored: JobName[]
/** The fast model (translations): `reply` answers a prompt's paragraphs. */
const fast = { reply: (_paragraphs: string[]): string => 'ok' }

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })
const events_ = async (...types: string[]) => (await (await testDb()).select({ type: events.type, payload: events.payload, actorId: events.actorId }).from(events).where(inArray(events.type, types)).orderBy(asc(events.seq)))

async function boot() {
  const db = await testDb()
  draft = scripted('claude-sonnet-5')
  deep = scripted('claude-opus-5-5')
  const bus = new LiveBus()
  ignored = ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'knowledge-capture']
  queue = new InlineJobQueue({ ignore: ignored, onError: (err, name) => console.error(`JOB ${name}`, err) })
  const config = testConfig()
  fast.reply = () => 'ok'
  const fastModel = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async (opts) => {
      const last = opts.prompt.at(-1)!
      const text = typeof last.content === 'string' ? last.content : last.content.map((c) => ('text' in c ? c.text : '')).join('')
      return { stream: turnStream({ text: fast.reply(text.split(/\n{2,}/)) }) }
    },
  })
  const models = mockModels({ draft: draft.model, deep: deep.model, fast: fastModel, ids: { draft: 'anthropic:claude-sonnet-5', deep: 'anthropic:claude-opus-5-5', fast: 'anthropic:claude-haiku-5-5', embed: null } })
  app = await makeApp({ ai: new AiGateway({ db, bus, models, config }), jobs: queue, bus, config })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  nurse = await login(app, 'nurse1')
}

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']]] as [Who, string[]][]) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}
const latest = async (id: string, key: string): Promise<Task | undefined> => ((await call(pm, 'GET', `/work-items/${id}`)).json() as WorkItemDetail).tasks.filter((t) => t.templateTaskKey === key).at(-1)

/** A new item whose BA step started; every job it queued has run (the draft, then its sketches). */
async function drafted(p?: string): Promise<{ p: string; itemId: string; id: string; ws: () => Promise<WorkspaceFullView> }> {
  const projectId = p ?? (await project())
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = (res.json() as WorkItemDetail).id
  const intake = (await latest(itemId, 'accept-intake'))!
  if (intake.assigneeId !== pm.id) await call(pm, 'POST', `/tasks/${intake.id}/assign`, { personId: pm.id })
  expect((await call(pm, 'POST', `/tasks/${intake.id}/submit`, { text: '', decision: 'approve' })).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  await queue.drain()
  const t = (await latest(itemId, 'clarify-requirements'))!
  if (t.assigneeId !== ba.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: ba.id })).statusCode).toBe(200)
  const [ws] = await (await testDb()).select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.workItemId, itemId))
  return { p: projectId, itemId, id: ws!.id, ws: async () => (await call(ba, 'GET', `/workspaces/${ws!.id}`)).json() as WorkspaceFullView }
}
const rounds = async (id: string) => (await testDb()).select().from(workspaceScreens).where(eq(workspaceScreens.workspaceId, id)).orderBy(asc(workspaceScreens.screenKey), asc(workspaceScreens.round))
async function stepLoopOff() {
  const settings = (await call(admin, 'GET', '/admin/ai-settings')).json() as { stepAgent: Record<string, unknown> }
  expect((await call(admin, 'PATCH', '/admin/ai-settings', { stepAgent: { ...settings.stepAgent, draft: { ...(settings.stepAgent.draft as object), enabled: false } } })).statusCode).toBe(200)
}

describe('the full first draft (1.117.21)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await boot()
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('is written on the deep model with stories, rules, needs, flows and screens; no follow-up when nothing is missing', async () => {
    deep.state.turns = [applyTurn(FULL), submit()]
    const { ws: read } = await drafted()
    const ws = await read()
    expect(ws.model.stories).toHaveLength(2)
    expect(ws.model.stories.every((s) => s.ac.length === 2)).toBe(true)
    expect(ws.model.rules).toHaveLength(1)
    expect(ws.model.nfrs).toHaveLength(1)
    expect(ws.model.flows[0]).toMatchObject({ stories: ['US-1'], nodes: expect.arrayContaining([expect.objectContaining({ type: 'decision', lane: 'A-1' })]) })
    expect(ws.model.screens.map((s) => s.id)).toEqual(['S-1', 'S-2'])
    expect(ws.versions.map((v) => v.source)).toEqual(['seed', 'draft'])
    // The strongest model wrote it, with more room per step than a chat turn; the draft model was not used.
    expect(deep.state.loops).toBe(2)
    expect(deep.state.maxOut[0]).toBeGreaterThanOrEqual(12_000)
    expect(deep.state.oneCalls).toHaveLength(0)
    expect(draft.state.loops + draft.state.oneCalls.length).toBe(0)
    expect(new Set((await (await testDb()).select({ job: aiCalls.job }).from(aiCalls).where(eq(aiCalls.job, 'deep'))).map((c) => c.job))).toEqual(new Set(['deep']))
  }, 60_000)

  it('a chat turn stays on the draft model, with its own limits and no completeness check', async () => {
    deep.state.turns = [applyTurn(FULL), submit()]
    const { id } = await drafted()
    const before = deep.state.loops
    draft.state.turns = [applyTurn([{ op: 'add', kind: 'term', fields: { title: 'HN' } }]), submit()]
    expect((await call(ba, 'POST', `/workspaces/${id}/messages`, { text: 'เพิ่มคำว่า HN' })).statusCode).toBe(200)
    expect(draft.state.loops).toBe(2)
    expect(draft.state.oneCalls).toHaveLength(0)
    expect(draft.state.maxOut[0]).toBe(6000)
    expect(deep.state.loops).toBe(before)
    // Nor does it start any mockup.
    expect(await events_('workspace.sketches_started')).toHaveLength(1)
  }, 60_000)

  it('the loop is told what is missing when it hands in, and can add it itself', async () => {
    deep.state.turns = [applyTurn([...BASE, story(1, placed), ...REST]), submit(), applyTurn([flowOp('US-1', 'A-1'), screenOp('My appointments', ['US-1'])]), submit()]
    const { ws } = await drafted()
    expect((await ws()).model).toMatchObject({ flows: [{ id: 'FL-1' }], screens: [{ id: 'S-1' }] })
    expect(deep.state.loops).toBe(4)
    expect(deep.state.oneCalls).toHaveLength(0)
  }, 60_000)

  it('a draft handed in without flows and screens gets one follow-up that names both, in the same version', async () => {
    // It keeps handing in the same thin draft: the loop's rounds run out.
    deep.state.turns = [applyTurn([...BASE, story(1, placed), ...REST]), submit(), submit(), submit()]
    deep.state.answers = [JSON.stringify({ reply: 'Added.', summary: '', ops: [flowOp('US-1', 'A-1'), screenOp('My appointments', ['US-1']), { op: 'remove', id: 'US-1', reason: 'x' }] })]
    const { ws: read } = await drafted()
    const ws = await read()
    expect(deep.state.oneCalls).toHaveLength(1)
    expect(deep.state.oneCalls[0]).toContain('There is no flow')
    expect(deep.state.oneCalls[0]).toContain('There is no screen')
    expect(ws.model.flows).toHaveLength(1)
    expect(ws.model.screens).toHaveLength(1)
    // It only adds: the story it tried to remove stays.
    expect(ws.model.stories).toHaveLength(1)
    expect(ws.versions.map((v) => v.source)).toEqual(['seed', 'draft'])
    expect(ws.messages.at(-1)!.text).not.toContain('ยังไม่มี')
  }, 60_000)

  it('the one-call draft: the whole draft fits (over 60 operations), and it gets the follow-up too', async () => {
    await stepLoopOff()
    const terms = Array.from({ length: 58 }, (_, i) => ({ op: 'add', kind: 'term', fields: { title: `Term ${i + 1}` } }))
    deep.state.answers = [
      JSON.stringify({ reply: 'Drafted.', summary: 'First draft', ops: [...BASE, story(1, placed), ...REST, ...terms, screenOp('My appointments', ['$s1'])] }),
      JSON.stringify({ reply: 'Added.', ops: [flowOp('US-1', 'A-1')] }),
    ]
    const { ws: read } = await drafted()
    const ws = await read()
    expect(deep.state.loops).toBe(0)
    expect(deep.state.oneCalls).toHaveLength(2)
    expect(deep.state.maxOut[0]).toBeGreaterThanOrEqual(16_000)
    expect(deep.state.oneCalls[1]).toContain('There is no flow')
    expect(deep.state.oneCalls[1]).not.toContain('There is no screen')
    expect(ws.model.terms).toHaveLength(58)
    // The screens come after the 60th operation, and are there.
    expect(ws.model.screens).toHaveLength(1)
    expect(ws.model.flows).toHaveLength(1)
  }, 60_000)

  it('work without a user interface is not pushed for screens, and the reply says why', async () => {
    deep.state.turns = [applyTurn([...BASE, story(1, placed), ...REST, flowOp('$s1', '$a')]), submit({ noScreens: 'Two systems exchange files at night.' })]
    const { ws: read } = await drafted()
    const ws = await read()
    expect(ws.model.screens).toEqual([])
    expect(ws.messages.at(-1)!.text).toContain('Two systems exchange files at night.')
    expect(deep.state.oneCalls).toHaveLength(0)
    expect(await events_('workspace.sketches_started')).toHaveLength(0)
    expect(ws.autoSketch).toBeNull()
  }, 60_000)

  it('stories whose role is an outside system need no screens either', async () => {
    deep.state.turns = [applyTurn([...BASE, { op: 'add', kind: 'actor', fields: { title: 'Billing system', system: true } }, story(1, { ...placed, role: 'the billing system' }), ...REST, flowOp('$s1', '$a')]), submit()]
    const { ws } = await drafted()
    expect((await ws()).model.screens).toEqual([])
    expect(deep.state.oneCalls).toHaveLength(0)
  }, 60_000)

  it('a follow-up that fails keeps the draft and says what is missing; it is not tried twice', async () => {
    deep.state.turns = [applyTurn([...BASE, story(1, placed), ...REST, screenOp('My appointments', ['$s1'])]), submit(), submit(), submit()]
    deep.state.answers = [JSON.stringify({ reply: 'Nothing to add.', ops: [] })]
    const { ws: read } = await drafted()
    const ws = await read()
    expect(ws.model.stories).toHaveLength(1)
    expect(deep.state.oneCalls).toHaveLength(1)
    expect(ws.messages.at(-1)!.text).toContain('ร่างนี้ยังไม่มี flow')
    // The screens it does have are still drawn.
    expect(deep.state.sketches).toEqual(['S-1'])
  }, 60_000)

  it('a full draft of more than 60 operations still goes on top of an edit made meanwhile', () => {
    const start = emptyModel()
    const ops = Array.from({ length: 80 }, (_, i): WsOp => ({ op: 'add', kind: i < 50 ? 'term' : 'nfr', fields: { title: `E${i}` } }))
    const now = applyOps(start, [{ op: 'add', kind: 'goal', fields: { title: 'Theirs' } }], 'person').model
    const model = rebaseTurn(start, now, ops, [], REQUIREMENT_KINDS)
    expect(model).toMatchObject({ goals: [{ id: 'G-1' }] })
    expect(model!.terms.length + model!.nfrs.length).toBe(80)
  })

  it('every text of a long draft is translated, not only the first 120', async () => {
    const texts: WsText[] = Array.from({ length: 150 }, (_, i) => ({ team: `The patient sees free slot number ${i}`, en: `The patient sees free slot number ${i}` }))
    fast.reply = (paragraphs) => paragraphs.map((x) => `ผู้ป่วยเห็นช่องเวลาว่างหมายเลข ${/number (\d+)/.exec(x)?.[1]}`).join('\n\n')
    await translateTexts(app.deps, await project(), texts, null, null)
    expect(texts.map((t) => t.team)).toEqual(texts.map((_, i) => `ผู้ป่วยเห็นช่องเวลาว่างหมายเลข ${i}`))
  }, 60_000)

  it('no follow-up when the budget cannot cover it: the draft is kept and says so', async () => {
    const p = await project()
    const db = await testDb()
    deep.state.turns = [applyTurn([...BASE, story(1, placed)]), submit(), submit(), submit()]
    // Enough for the scripted loop's small calls, not for a follow-up.
    const covers = app.deps.ai.coversLoop.bind(app.deps.ai)
    app.deps.ai.coversLoop = async (b, job, tokens) => (tokens === 75_000 ? { covered: false, estimateUsd: 1, leftUsd: 0 } : covers(b, job, tokens))
    const { id, ws: read } = await drafted(p)
    const ws = await read()
    expect(deep.state.oneCalls).toHaveLength(0)
    expect(ws.model.stories).toHaveLength(1)
    expect(ws.messages.at(-1)!.text).toContain('งบ AI')
    expect((await db.select().from(workspaces).where(eq(workspaces.id, id)))[0]!.turnStartedAt).toBeNull()
  }, 60_000)

  it('stopped during the follow-up: nothing is kept and nothing is sketched', async () => {
    deep.state.turns = [applyTurn([...BASE, story(1, placed)]), submit(), submit(), submit()]
    const ids: string[] = []
    deep.state.onOneCall = () => ids.forEach((x) => stopTurns(x))
    const covers = app.deps.ai.coversLoop.bind(app.deps.ai)
    app.deps.ai.coversLoop = async (b, job, tokens) => {
      ids.push(...(await (await testDb()).select({ id: workspaces.id }).from(workspaces)).map((w) => w.id))
      return covers(b, job, tokens)
    }
    const { ws: read } = await drafted()
    const ws = await read()
    expect(ws).toMatchObject({ headN: 1, drafting: false, autoSketch: null })
    expect(deep.state.oneCalls).toHaveLength(1)
    expect(deep.state.sketches).toHaveLength(0)
  }, 60_000)
})

describe('the mockups of the first draft (1.117.21)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await boot()
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  /** A draft of `n` screens; the last one alone shows the must-have story. */
  const withScreens = (n: number) => {
    const s = [...BASE, story(1, placed), story(2, { ...placed, priority: 'must' }), ...REST, flowOp('$s1', '$a'), ...Array.from({ length: n }, (_, i) => screenOp(`Screen ${i + 1}`, [i === n - 1 ? '$s2' : '$s1']))]
    deep.state.turns = [applyTurn(s), submit()]
  }
  const startEvent = async () => (await events_('workspace.sketches_started')).at(-1)!.payload as { n: number; screens: string[]; personId: string | null }

  it('are sketched after the version is kept: up to six, the must-have story first, as Yoda, on the main line', async () => {
    withScreens(8)
    const { id, ws: read } = await drafted()
    const ws = await read()
    expect(ws.model.screens).toHaveLength(8)
    expect((await startEvent())).toMatchObject({ workspaceId: id, n: 2, personId: null, screens: ['S-8', 'S-1', 'S-2', 'S-3', 'S-4', 'S-5'] })
    const rows = await rounds(id)
    expect(rows.map((r) => r.screenKey)).toEqual(['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-8'])
    for (const r of rows) expect(r).toMatchObject({ round: 1, source: 'sketch', status: 'ready', versionN: 2, alternativeId: null, personId: null, day: bangkokDay(), calls: 1 })
    // They count against the day's sketches; the two left out keep their button; the draft's own turn ended before.
    expect(ws.sketchesLeft).toBe(14)
    expect(ws.autoSketch).toBeNull()
    expect(ws.screens.map((r) => [r.screenKey, r.authorName])).toHaveLength(6)
    expect((await events_('workspace.sketches_ended')).map((e) => e.payload)).toEqual([{ workspaceId: id, n: 2, made: 6, missing: [], reason: null }])
    expect(POLICY['workspace-sketches']).toBe('stately')
    expect(SINGLETON).toContain('workspace-sketches')

    // The job again (a retry, a duplicate): nothing new.
    await runSketches(app.deps, id)
    expect(await rounds(id)).toHaveLength(6)
    expect(deep.state.sketches).toHaveLength(6)

    // The rest in one go, asked for by an editor and theirs.
    expect((await call(dev, 'POST', `/workspaces/${id}/screens/sketch-missing`)).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-missing`)).statusCode).toBe(200)
    await queue.drain()
    expect((await rounds(id)).filter((r) => r.personId === ba.id).map((r) => r.screenKey)).toEqual(['S-6', 'S-7'])
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-missing`)).json()).toMatchObject({ reason: 'nothing_to_sketch' })
  }, 90_000)

  it('a job cut off half way goes on with the screens not tried yet', async () => {
    ignored.push('workspace-sketches')
    withScreens(3)
    const { id, ws } = await drafted()
    expect((await ws()).autoSketch).toEqual({ running: true, screens: ['S-3', 'S-1', 'S-2'], reason: null })
    // One was being made when the job died; one is a person's own click meanwhile.
    await (await testDb()).insert(workspaceScreens).values({ workspaceId: id, screenKey: 'S-1', round: 1, source: 'sketch', status: 'pending', day: bangkokDay() })
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch`, { screen: 'S-2', request: '' })).statusCode).toBe(200)
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-missing`)).json()).toMatchObject({ reason: 'sketches_running' })
    await runSketches(app.deps, id)
    expect((await rounds(id)).map((r) => [r.screenKey, r.round, r.status, r.personId])).toEqual([
      ['S-1', 1, 'pending', null],
      ['S-2', 1, 'ready', ba.id],
      ['S-3', 1, 'ready', null],
    ])
    expect((await ws()).autoSketch).toEqual({ running: false, screens: ['S-1'], reason: 'failed' })
  }, 60_000)

  it('one failed page does not stop the others, and is not paid for twice', async () => {
    withScreens(3)
    deep.state.sketch = async (prompt) => (prompt.includes('# The screen\\n\\n```\\nS-1 ') ? '{"html":""}' : PAGE)
    const { id, ws } = await drafted()
    expect((await rounds(id)).map((r) => [r.screenKey, r.status])).toEqual([['S-1', 'failed'], ['S-2', 'ready'], ['S-3', 'ready']])
    expect((await ws()).autoSketch).toEqual({ running: false, screens: ['S-1'], reason: 'failed' })
    expect((await events_('workspace.sketches_ended'))[0]!.payload).toMatchObject({ made: 2, missing: ['S-1'], reason: 'failed' })
  }, 60_000)

  it("keeps to the day's sketches", async () => {
    ignored.push('workspace-sketches')
    withScreens(3)
    const { id, ws } = await drafted()
    await (await testDb()).insert(workspaceScreens).values({ workspaceId: id, screenKey: 'S-9', round: 1, source: 'sketch', status: 'failed', day: bangkokDay(), calls: 19 })
    await runSketches(app.deps, id)
    expect((await rounds(id)).filter((r) => r.status === 'ready')).toHaveLength(1)
    expect((await ws()).autoSketch).toMatchObject({ running: false, reason: 'sketch_limit' })
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-missing`)).statusCode).toBe(429)
  }, 60_000)

  it('makes no call once the project is closed to it: archived, no AI, no budget left, a finished item', async () => {
    ignored.push('workspace-sketches')
    withScreens(2)
    const { p, itemId, id, ws } = await drafted()
    const db = await testDb()
    const [first] = await db.select().from(events).where(eq(events.type, 'workspace.sketches_started'))
    const refused = async (reason: string) => {
      await db.delete(events).where(and(eq(events.workItemId, itemId), eq(events.type, 'workspace.sketches_ended')))
      await runSketches(app.deps, id)
      expect((await events_('workspace.sketches_ended'))[0]!.payload).toMatchObject({ made: 0, reason })
      expect(deep.state.sketches).toHaveLength(0)
      expect(await rounds(id)).toHaveLength(0)
    }
    expect(first).toBeDefined()
    await db.update(projects).set({ status: 'archived' }).where(eq(projects.id, p))
    await refused('closed')
    await db.update(projects).set({ status: 'active', noAi: true }).where(eq(projects.id, p))
    await refused('no_ai')
    await db.update(projects).set({ noAi: false, aiBudgetUsd: '0.001' }).where(eq(projects.id, p))
    await refused('budget_exceeded')
    await db.update(projects).set({ aiBudgetUsd: null }).where(eq(projects.id, p))
    await db.update(workItems).set({ state: 'cancelled' }).where(eq(workItems.id, itemId))
    await refused('closed')
    await db.update(workItems).set({ state: 'active' }).where(eq(workItems.id, itemId))
    expect((await ws()).autoSketch).toMatchObject({ running: false, screens: ['S-2', 'S-1'] })
  }, 60_000)

  it('an editor stops it before it starts, or while it draws: what is drawn stays, the page in progress is not kept', async () => {
    ignored.push('workspace-sketches')
    withScreens(4)
    const { id, ws } = await drafted()
    expect((await call(dev, 'POST', `/workspaces/${id}/screens/sketch-stop`)).statusCode).toBe(403)
    const stopped = await call(ba, 'POST', `/workspaces/${id}/screens/sketch-stop`)
    expect(stopped.json()).toMatchObject({ autoSketch: { running: false, reason: 'stopped' } })
    await runSketches(app.deps, id)
    expect(deep.state.sketches).toHaveLength(0)
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-stop`)).json()).toMatchObject({ reason: 'no_sketches' })

    // Asked for again, then stopped while the third page is being drawn.
    expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-missing`)).statusCode).toBe(200)
    deep.state.sketch = async () => {
      if (deep.state.sketches.length === 3) expect((await call(ba, 'POST', `/workspaces/${id}/screens/sketch-stop`)).statusCode).toBe(200)
      return PAGE
    }
    await runSketches(app.deps, id)
    const rows = await rounds(id)
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(0)
    expect(rows.filter((r) => r.status === 'ready').length).toBeLessThanOrEqual(2)
    expect(deep.state.sketches.length).toBeLessThan(5)
    expect((await ws()).autoSketch).toMatchObject({ running: false, reason: 'stopped' })
    expect(await events_('workspace.sketches_ended')).toHaveLength(2)
  }, 60_000)

  it('a BA who starts working meanwhile is not held up, and a screen they removed is not drawn', async () => {
    ignored.push('workspace-sketches')
    withScreens(3)
    const { id, ws } = await drafted()
    expect((await call(ba, 'POST', `/workspaces/${id}/ops`, { base: 2, ops: [{ op: 'remove', id: 'S-1' }] })).statusCode).toBe(200)
    draft.state.turns = [submit()]
    expect((await call(ba, 'POST', `/workspaces/${id}/messages`, { text: 'สวัสดี' })).statusCode).toBe(200)
    await runSketches(app.deps, id)
    expect((await rounds(id)).map((r) => [r.screenKey, r.versionN])).toEqual([['S-2', 2], ['S-3', 2]])
    // Their prompt can still be taken back: the mockups are not part of that exchange.
    expect((await call(ba, 'POST', `/workspaces/${id}/turn/undo`, {})).statusCode).toBe(200)
    expect((await ws()).model.screens.map((s) => s.id)).toEqual(['S-2', 'S-3'])
  }, 60_000)
})
