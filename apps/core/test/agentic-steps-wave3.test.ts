import type { FastifyInstance } from 'fastify'
import type { PhasePlanView, StepRunView, WorkItemDetail } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, asc, eq } from 'drizzle-orm'
import { AiGateway } from '../src/ai/gateway.js'
import { checkReplan, REPLAN_LOST_MS } from '../src/coordinator/replan.js'
import { LOG_FLUSH_MS } from '../src/ai/steps.js'
import { coordinatorQuestions, coordinatorReplans, aiCalls, aiStepRuns, tasks, workItemPhases } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { coordinatorTick } from '../src/coordinator/service.js'
import { turnStream } from './ai-mocks.js'
import { classicDesignStep, mockModels, resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/**
 * Agentic steps, wave 3 (1.65.0): the phase coordinator's re-plan works step by step: it reads the phase that called
 * for it (read_phase: code results, send-backs, the independent review, the merge request) and the project, hands its
 * draft in through submit_result, is checked by the plan's own rules and revises; a planner may stop it; it falls
 * back to its one call when the loop cannot run.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

/** A model that plays queued turns while it is offered tools, and answers `oneCall` (text) without tools. */
function scripted(modelId: string) {
  const state = {
    turns: [] as Turn[],
    fallback: { text: 'done' } as Turn,
    oneCall: '{}',
    prompts: [] as string[],
    tools: [] as string[][],
    calls: 0,
    before: null as ((n: number) => Promise<void>) | null,
  }
  const model = new MockLanguageModelV4({
    modelId,
    doStream: async (opts) => {
      const names = (opts.tools ?? []).map((t) => t.name)
      if (!names.length) return { stream: turnStream({ text: state.oneCall }) }
      state.calls++
      state.prompts.push(JSON.stringify(opts.prompt))
      state.tools.push(names)
      if (state.before) await state.before(state.calls)
      return { stream: turnStream(state.turns.shift() ?? state.fallback) }
    },
  })
  return { model, state }
}
const toolCall = (name: string, input: unknown): Turn => ({ toolCalls: [{ name, input }] })

let app: FastifyInstance
let draft: ReturnType<typeof scripted>
let fast: ReturnType<typeof scripted>
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let ba: Who
let sa: Who
let outsider: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const drain = () => InlineJobQueue.drainAll()
const deps = () => (app as unknown as { deps: Parameters<typeof coordinatorTick>[0] }).deps
const tick = async (id: string) => {
  await coordinatorTick(deps(), id)
  await drain()
}
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await detail(id)).tasks.filter((x) => x.templateTaskKey === key).at(-1)!
  if (t.state === 'accepted') return
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

/** A two-phase item with the coordinator watching it; phase 1 is being built. */
async function phased(): Promise<{ id: string; projectId: string; children: string[] }> {
  const { id: projectId } = (await call(admin, 'POST', '/projects', { name: 'ระบบการเงิน' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'ระบบชำระเงิน', templateKey: 'new-feature', requesterId: nurse.id })
  const id = (res.json() as WorkItemDetail).id
  await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  await drive(id, 'answer-questions', nurse, { text: 'ตอบ' })
  await drive(id, 'clarify-requirements', ba, { text: 'ข้อกำหนดชัดเจน' })
  await drive(id, 'signoff-scope', nurse, approve)
  await drain()
  await drive(id, 'draft-design', sa, { text: 'การออกแบบ' })
  await drive(id, 'review-feasibility', dev, approve)
  await drive(id, 'approve-design', sa, approve)
  await drain()
  await acceptStepAdvance(app, pm, id)
  const put = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: [{ title: 'ข้อมูล', scope: 'ตารางและ API', dependsOn: [] }, { title: 'หน้าจอ', scope: 'หน้าจอชำระเงิน', dependsOn: [0] }] })
  expect(put.statusCode, put.body).toBe(200)
  const v = put.json() as PhasePlanView
  expect((await call(pm, 'PUT', `/projects/${projectId}/coordinator`, { enabled: true, capUsd: null, capRunnerMinutes: null })).statusCode).toBe(200)
  await drain()
  return { id, projectId, children: v.phases.flatMap((p) => (p.child ? [p.child.id] : [])) }
}

/** Phase 1's AI code round was accepted with `text` as its result (what calls for a re-plan). */
async function codeResult(childId: string, text: string): Promise<void> {
  const db = await testDb()
  const [impl] = await db.select().from(tasks).where(and(eq(tasks.workItemId, childId), eq(tasks.templateTaskKey, 'implement')))
  await db.update(tasks).set({ state: 'accepted', executor: 'ai', result: { text } as never, updatedAt: new Date() }).where(eq(tasks.id, impl!.id))
}
const replanQs = async (id: string) => (await testDb()).select().from(coordinatorQuestions).where(and(eq(coordinatorQuestions.workItemId, id), eq(coordinatorQuestions.reason, 'replan')))
const replans = async (id: string) => (await testDb()).select().from(coordinatorReplans).where(eq(coordinatorReplans.workItemId, id))
const runsOf = async (id: string) => (await testDb()).select().from(aiStepRuns).where(eq(aiStepRuns.workItemId, id)).orderBy(asc(aiStepRuns.startedAt))

const KEEP = (n: number) => ({ kind: 'keep', phase: n })
const ADD = { change: true, reasonTh: 'มีงานรายงานที่ยังไม่มีเฟสรับ', steps: [KEEP(1), KEEP(2), { kind: 'add', title: 'รายงานยอดชำระ', scope: 'หน้ารายงาน', why: 'งานใหม่จากผลเฟส 1' }] }

describe('agentic steps wave 3: the coordinator re-plan', { timeout: 180_000 }, () => {
  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    await seedWorkflow193(db)
    draft = scripted('claude-opus-5-5')
    fast = scripted('claude-haiku-5-5')
    const bus = new LiveBus()
    app = await makeApp({
      ai: new AiGateway({ db, bus, models: mockModels({ draft: draft.model, fast: fast.model }), config: testConfig() }),
      bus,
      jobs: new InlineJobQueue({
        onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
        ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'code-mr-health', 'step-suggest', 'task-briefing'],
      }),
    })
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    qc = await login(app, 'qc', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    sa = await login(app, 'sa', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse1')
  }, 60_000)
  afterEach(async () => {
    await drain()
    await app.close()
  })

  it('reads the phase, is sent back once by the plan rules, and proposes a re-plan to the PM; its log is on the item', async () => {
    const { id, children } = await phased()
    await codeResult(children[0]!, 'ทำตารางเสร็จ พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    const edited = { ...ADD, steps: [{ kind: 'edit', phase: 1, title: 'ข้อมูลและรายงาน', why: 'รวมรายงาน' }, KEEP(2)] }
    draft.state.turns = [toolCall('read_phase', { phase: 1 }), toolCall('read_item', { workItemId: children[0] }), toolCall('submit_result', edited), toolCall('submit_result', ADD)]
    await tick(id)

    // Quality before cost: the loop runs on the draft model (the one call stays on the coordinator's fast one).
    expect(fast.state.calls).toBe(0)
    // Its own tool and the project's; never a runner or a question.
    expect(draft.state.tools[0]).toEqual(expect.arrayContaining(['read_phase', 'related_items', 'search_knowledge', 'submit_result', 'update_plan']))
    expect(draft.state.tools[0]).not.toContain('ask_runner')
    expect(draft.state.tools[0]).not.toContain('ask_question')
    expect(draft.state.prompts[1]).toContain('พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    // read_item returns the item's accepted task results (PR #141 review M2: it asked for a state that does not exist).
    expect(draft.state.prompts[2]).toMatch(/"toolName":"read_item","output":\{"type":"json","value":\{[^]*?"results":\[\{"task":"implement","step":"[^"]+","text":"ทำตารางเสร็จ/)
    expect(draft.state.prompts[3]).toContain('Phase 1 has started')

    const [q] = await replanQs(id)
    expect(q).toMatchObject({ state: 'open', askedTo: pm.id, recommended: 'apply_replan', aiReason: ADD.reasonTh })
    expect((await replans(id)).map((r) => r.outcome)).toEqual(['proposed'])
    const [run] = await runsOf(id)
    expect(run).toMatchObject({ kind: 'replan', state: 'done' })
    expect(run!.steps.filter((s) => s.label.startsWith('ตรวจแผนที่ปรับ')).map((s) => s.status)).toEqual(['failed', 'done'])
    expect(((await call(sa, 'GET', `/work-items/${id}/step-run?kind=replan`)).json() as StepRunView).id).toBe(run!.id)
    expect((await call(sa, 'GET', `/work-items/${id}/step-run`)).json()).toBeNull()
    expect((await call(outsider, 'GET', `/work-items/${id}/step-run?kind=replan`)).statusCode).toBe(404)
    // Its calls count in the coordinator's spend (feature coordinator, on the item).
    const calls = await (await testDb()).select().from(aiCalls).where(eq(aiCalls.workItemId, id))
    expect(calls.filter((c) => c.feature === 'coordinator' && c.job === 'draft').length).toBeGreaterThanOrEqual(1)
  })

  it('a planner stops it: no question, the trigger is settled as stopped; others may not stop it', async () => {
    const { id, children } = await phased()
    await codeResult(children[0]!, 'ทำตารางเสร็จ พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    const codes: number[] = []
    draft.state.turns = [toolCall('read_phase', { phase: 1 }), toolCall('submit_result', ADD)]
    draft.state.before = async (n) => {
      if (n !== 2) return
      const [run] = await runsOf(id)
      for (const who of [outsider, dev, sa]) codes.push((await call(who, 'POST', `/step-runs/${run!.id}/stop`)).statusCode)
    }
    await tick(id)
    expect(codes).toEqual([404, 403, 200])
    expect(await replanQs(id)).toEqual([])
    expect(await replans(id)).toMatchObject([{ outcome: 'skipped', why: 'stopped' }])
    expect((await runsOf(id))[0]!.state).toBe('cancelled')
  })

  it('switched off for the project: the one call proposes it, and the log says why', async () => {
    const { id, projectId, children } = await phased()
    expect((await call(pm, 'PATCH', `/projects/${projectId}`, { stepAgent: { replan: { enabled: false } } })).statusCode).toBe(200)
    await codeResult(children[0]!, 'ทำตารางเสร็จ พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    fast.state.oneCall = JSON.stringify(ADD)
    await tick(id)
    expect(draft.state.calls).toBe(0)
    expect(await replanQs(id)).toHaveLength(1)
    expect(await runsOf(id)).toMatchObject([{ kind: 'replan', state: 'fell_back', fallback: 'switched_off' }])
  })

  it('review M1: a claim lost with its tick (still pending long after) is taken again; a fresh one is not', async () => {
    const { id, children } = await phased()
    await codeResult(children[0]!, 'ทำตารางเสร็จ พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    const db = await testDb()
    const [impl] = await db.select().from(tasks).where(and(eq(tasks.workItemId, children[0]!), eq(tasks.templateTaskKey, 'implement')))
    const [claim] = await db.insert(coordinatorReplans).values({ workItemId: id, triggerKey: `task:${impl!.id}`, trigger: 'new_scope', outcome: 'pending' }).returning()
    draft.state.turns = [toolCall('submit_result', ADD)]
    // A tick still working on it (a recent claim): left alone.
    await tick(id)
    expect(draft.state.calls).toBe(0)
    expect(await replanQs(id)).toEqual([])
    // Its tick died: past REPLAN_LOST_MS the trigger is looked at again, on the same claim.
    await db.update(coordinatorReplans).set({ updatedAt: new Date(Date.now() - REPLAN_LOST_MS - 60_000) }).where(eq(coordinatorReplans.id, claim!.id))
    await tick(id)
    expect(await replanQs(id)).toHaveLength(1)
    expect(await replans(id)).toMatchObject([{ id: claim!.id, outcome: 'proposed' }])
  })

  it('review L3: a Stop made in another process ends the loop at its next log write, not when the run ends', async () => {
    const { id, children } = await phased()
    await codeResult(children[0]!, 'ทำตารางเสร็จ พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    // Six turns to the hand-in; without the stop it would play them all.
    draft.state.turns = [...[1, 2, 1, 2, 1].map((phase) => toolCall('read_phase', { phase })), toolCall('submit_result', ADD)]
    draft.state.before = async (n) => {
      if (n !== 2) return
      // The stop route of another process: the run is cancelled, but this process's loop is not aborted by it.
      const [run] = await runsOf(id)
      await (await testDb()).update(aiStepRuns).set({ state: 'cancelled', endedAt: new Date() }).where(eq(aiStepRuns.id, run!.id))
      await new Promise((r) => setTimeout(r, LOG_FLUSH_MS + 200))
    }
    await tick(id)
    // The write that finds it stopped runs beside the loop, so at most one more call may have started.
    expect(draft.state.calls).toBeLessThanOrEqual(3)
    expect(await replans(id)).toMatchObject([{ outcome: 'skipped', why: 'stopped' }])
  })

  it("review L4: with too little left under the coordinator's spend cap, the loop does not start (the one call does)", async () => {
    const { id, projectId, children } = await phased()
    expect((await call(pm, 'PUT', `/projects/${projectId}/coordinator`, { enabled: true, capUsd: 0.01, capRunnerMinutes: null })).statusCode).toBe(200)
    await codeResult(children[0]!, 'ทำตารางเสร็จ พบว่าต้องมีหน้ารายงานยอดชำระด้วย')
    fast.state.oneCall = JSON.stringify(ADD)
    await tick(id)
    expect(draft.state.calls).toBe(0)
    expect(await replanQs(id)).toHaveLength(1)
    expect(await runsOf(id)).toMatchObject([{ kind: 'replan', state: 'fell_back', fallback: 'budget_low' }])
  })

  it('the settings carry its limits (25 steps, 8 minutes, 500,000 tokens, 2 check rounds)', async () => {
    const settings = (await call(admin, 'GET', '/admin/ai-settings')).json() as { stepAgent: Record<string, unknown> }
    expect(settings.stepAgent.replan).toEqual({ enabled: true, maxSteps: 25, maxSeconds: 480, maxTokens: 500_000, checkRounds: 2 })
  })

  it('the check: no change passes; a change must apply under the plan rules, change something, and say why', async () => {
    const db = await testDb()
    const { id } = await phased()
    const live = (await db.select().from(workItemPhases).where(eq(workItemPhases.workItemId, id))).filter((p) => p.state !== 'cancelled').sort((a, b) => a.position - b.position)
    expect(checkReplan({ change: false, steps: [] }, live).problems).toEqual([])
    expect(checkReplan(ADD, live).problems).toEqual([])
    expect(checkReplan({ ...ADD, steps: [KEEP(1), KEEP(2)] }, live).problems[0]).toContain('change nothing')
    const missing = checkReplan({ ...ADD, steps: [KEEP(1), ADD.steps[2]] }, live)
    expect(missing.value).toBeNull()
    expect(missing.problems[0]).toContain('Phase 2 is missing')
    const quiet = checkReplan({ ...ADD, reasonTh: '', steps: [KEEP(1), KEEP(2), { kind: 'add', title: 'x' }] }, live).problems
    expect(quiet.some((p) => p.includes('reasonTh'))).toBe(true)
    expect(quiet.some((p) => p.includes('step 3 has none'))).toBe(true)
  })
})
