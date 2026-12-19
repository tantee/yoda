import type { FastifyInstance } from 'fastify'
import type { PhasePlanView, Task, Todo, WorkItemDetail } from '@yoda/shared'
import { mentionsPhases, workflowProblems, type WorkflowTemplateDef } from '@yoda/shared'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { mergeRequests, projectRepos, projects, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { runPhasePlan, runPhaseSync } from '../src/work/phases.js'
import { mergeGate } from '../src/releases/gate.js'
import { definitionOf } from '../src/work/engine.js'
import { classicDesignStep, resetDb, seedWorkflow193, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, timelineOf, type Who } from './support.js'

// Development phases (1.53.0): a design split into phases runs its dev step once per phase, each phase its own item.

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let dev2: Who
let qc: Who
let ba: Who
let sa: Who
let nurse: Who
let outsider: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

const DESIGN = 'การออกแบบ: เฟส 1 โครงสร้างข้อมูล, เฟส 2 API, เฟส 3 หน้าจอแคชเชียร์'

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบการเงิน' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [dev2, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
const phasesOf = async (id: string, who: Who = pm): Promise<PhasePlanView> => (await call(who, 'GET', `/work-items/${id}/phases`)).json()
const drain = () => InlineJobQueue.drainAll()

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (!t) {
    const d = await detail(id)
    throw new Error(`${key} missing at ${d.currentStepKey}: ${JSON.stringify(d.tasks.map((x) => [x.templateTaskKey, x.state]))}`)
  }
  if (t.state === 'accepted') return
  if (t.assigneeId !== who.id) {
    const a = await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })
    expect(a.statusCode, `${key}: ${a.body}`).toBe(200)
  }
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

/** A new feature through its design (the design text given), then into the dev step. */
async function designed(design: string, p?: string): Promise<{ id: string; projectId: string }> {
  const projectId = p ?? (await project())
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'ระบบชำระเงิน', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode).toBe(201)
  const id = (res.json() as WorkItemDetail).id
  await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  await drive(id, 'answer-questions', nurse, { text: 'ตอบ' })
  await drive(id, 'clarify-requirements', ba, { text: 'ข้อกำหนดชัดเจน' })
  await drive(id, 'signoff-scope', nurse, approve)
  // The design step's investigation is skipped (no repository or runner) in a job.
  await drain()
  await drive(id, 'draft-design', sa, { text: design })
  await drive(id, 'review-feasibility', dev, approve)
  await drive(id, 'approve-design', sa, approve)
  await drain()
  await acceptStepAdvance(app, pm, id)
  return { id, projectId }
}

const plan = (titles: string[], extra: Record<string, unknown>[] = []) => ({
  phases: titles.map((title, i) => ({ title, scope: `ขอบเขต ${title}`, testCases: `TC-${i + 1}`, dependsOn: i > 0 ? [i - 1] : [], ...(extra[i] ?? {}) })),
})

/** Finishes the dev loop of a phase item (implement, tests, review). */
async function finishPhase(childId: string): Promise<void> {
  await drive(childId, 'implement', dev, { text: 'สร้างแล้ว' })
  await drive(childId, 'draft-tests', qc, { text: 'กรณีทดสอบ' })
  await drive(childId, 'review-code', dev2, approve)
  await drain()
}

describe('development phases', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp({
      // The AI's phase plan is driven by hand (runPhasePlan with a scripted model).
      jobs: new InlineJobQueue({
        onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
        ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan'],
      }),
    })
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    dev2 = await login(app, 'dev2', { staff: true })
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

  it('tells a design split into phases from one that is not', () => {
    expect(mentionsPhases(DESIGN)).toBe(true)
    expect(mentionsPhases('Phase 1: data model. Phase 2: API.')).toBe(true)
    expect(mentionsPhases('ระยะที่ 1 และ ระยะที่ 2')).toBe(true)
    expect(mentionsPhases('เพิ่มปุ่มพิมพ์ใบเสร็จ')).toBe(false)
    expect(mentionsPhases('phase 1 only')).toBe(false)
  })

  it('the workflow check: one repeated step, with a code change, not first or optional', () => {
    const def = JSON.parse(readFileSync(new URL('../src/workflow/templates/new-feature.json', import.meta.url), 'utf8')) as WorkflowTemplateDef
    expect(workflowProblems(def).filter((p) => p.code.startsWith('repeat'))).toEqual([])
    const steps = def.steps.map((s) => ({ ...s, repeatPerPhase: ['intake', 'ba', 'dev'].includes(s.key) || undefined, optional: s.key === 'dev' || undefined }))
    const codes = workflowProblems({ ...def, steps }).map((p) => p.code)
    expect(codes).toEqual(expect.arrayContaining(['repeat_first_step', 'repeat_needs_code', 'repeat_twice', 'repeat_optional']))
  })

  it('a design without phases runs the dev step as before', async () => {
    const { id } = await designed('เพิ่มปุ่มพิมพ์ใบเสร็จ')
    const d = await detail(id)
    expect(d.currentStepKey).toBe('dev')
    expect(d.repeatStepKey).toBe('dev')
    expect(await latest(id, 'implement')).toMatchObject({ state: 'open' })
    const v = await phasesOf(id)
    expect(v).toMatchObject({ stepKey: 'dev', plan: null, phases: [], canPlan: true, stepStarted: true })
  })

  it('a design in phases waits for the AI plan; the PM confirms it and each phase runs as its own item, in order', async () => {
    const { id } = await designed(DESIGN)
    let d = await detail(id)
    expect(d.currentStepKey).toBe('dev')
    expect(await latest(id, 'implement')).toBeUndefined()
    expect((await phasesOf(id)).plan).toMatchObject({ state: 'planning' })

    // The AI proposes three phases (a propose project: a person confirms).
    const deps = (app as unknown as { deps: Parameters<typeof runPhasePlan>[0] }).deps
    const ai = {
      available: () => true,
      generateObject: (async () => ({
        object: {
          split: true,
          phases: [
            { title: 'โครงสร้างข้อมูล', scope: 'ตาราง', acceptance: 'migrate ได้', testCases: 'TC-1', dependsOn: [], shipsSeparately: false, featureFlag: null },
            { title: 'API', scope: 'endpoint', acceptance: '', testCases: 'TC-2', shipsSeparately: false, featureFlag: null },
            { title: 'หน้าจอแคชเชียร์', scope: 'หน้าจอ', acceptance: '', testCases: 'TC-3', dependsOn: [], shipsSeparately: true, featureFlag: 'cashier.new' },
          ],
          reasonTh: 'การออกแบบแบ่งเป็นสามเฟส',
          reasonEn: 'The design names three phases',
        },
        model: 'm',
      })) as never,
    }
    await runPhasePlan({ ...deps, ai: ai as never }, { id })
    let v = await phasesOf(id)
    expect(v.plan).toMatchObject({ state: 'proposed', source: 'ai', reason: { en: 'The design names three phases' } })
    expect(v.phases.map((p) => [p.title, p.state, p.wait])).toEqual([
      ['โครงสร้างข้อมูล', 'waiting', 'plan_unconfirmed'],
      ['API', 'waiting', 'plan_unconfirmed'],
      ['หน้าจอแคชเชียร์', 'waiting', 'plan_unconfirmed'],
    ])
    // dependsOn [] on a later phase: the AI said it may run in parallel; no list means after the phase before.
    expect(v.phases[2]!.dependsOn).toEqual([])
    expect(v.phases[1]!.dependsOn).toEqual([v.phases[0]!.id])
    expect(await latest(id, 'implement')).toBeUndefined()

    // Nobody outside the planners changes it.
    expect((await call(dev, 'PUT', `/work-items/${id}/phases`, plan(['a', 'b']))).statusCode).toBe(403)
    expect((await call(outsider, 'GET', `/work-items/${id}/phases`)).statusCode).toBe(404)

    // The SA confirms the AI's plan as it is (ids kept, phase 3 in parallel and on its own behind its flag).
    const body = {
      phases: v.phases.map((p, i) => ({
        id: p.id,
        title: p.title,
        scope: p.scope,
        acceptance: p.acceptance,
        testCases: p.testCases,
        dependsOn: p.dependsOn.map((x) => v.phases.findIndex((y) => y.id === x)),
        shipsSeparately: p.shipsSeparately,
        featureFlag: p.featureFlag,
        ...(i === 1 ? { branchMode: 'stacked' } : {}),
      })),
    }
    const ok = await call(sa, 'PUT', `/work-items/${id}/phases`, body)
    expect(ok.statusCode, ok.body).toBe(200)
    v = ok.json()
    expect(v.plan).toMatchObject({ state: 'confirmed', confirmedByName: 'sa' })
    expect(v.phases.map((p) => p.state)).toEqual(['running', 'waiting', 'running'])
    expect(v.phases[1]!.wait).toBe('depends_on')
    const [p1, , p3] = v.phases
    const child1 = await detail(p1!.child!.id)
    expect(child1).toMatchObject({ parentId: id, currentStepKey: 'dev', repeatStepKey: null, phase: { parentId: id, position: 1, total: 3, title: 'โครงสร้างข้อมูล' } })
    expect(child1.title).toContain('เฟส 1/3')
    expect(child1.description).toContain('TC-1')
    expect(child1.tasks.map((t) => [t.templateTaskKey, t.state])).toEqual([
      ['implement', 'open'],
      ['draft-tests', 'open'],
    ])
    const child3 = await detail(p3!.child!.id)
    expect(child3.featureFlag).toBe('cashier.new')
    expect(child3.phase).toMatchObject({ shipsSeparately: true })
    // 1.102.0: the To-do names the work a phase's task comes from (its parent, and which phase of how many).
    const todos = await Promise.all([pm, dev, dev2, sa].map(async (w) => (await call(w, 'GET', '/me/todo')).json() as Todo))
    const ctx = todos.map((x) => x.workItems[p1!.child!.id]).find(Boolean)
    expect(ctx).toMatchObject({ streamName: null, phase: { parentId: id, parentTitle: d.title, position: 1, total: 3 } })
    // The parent itself has no dev tasks while its phases run.
    expect(await latest(id, 'implement')).toBeUndefined()

    // Phase 1 done: phase 2 (stacked) starts; the parent still waits for 2 and 3.
    await finishPhase(p1!.child!.id)
    expect((await detail(p1!.child!.id)).state).toBe('done')
    v = await phasesOf(id)
    expect(v.phases.map((p) => p.state)).toEqual(['done', 'running', 'running'])
    expect(v.phases[0]!.child!.tasks.map((t) => t.state)).toEqual(['accepted', 'accepted', 'accepted'])
    expect((await detail(id)).currentStepKey).toBe('dev')

    await finishPhase(v.phases[1]!.child!.id)
    await finishPhase(v.phases[2]!.child!.id)
    // Every phase done: the item's dev step is done and it moves on (a propose project: the PM accepts the advance).
    await acceptStepAdvance(app, pm, id)
    d = await detail(id)
    expect(d.currentStepKey).toBe('qc')
    expect(['open', 'proposed']).toContain((await latest(id, 'verify'))!.state)

    const evs = (await timelineOf(app, pm, id)).map((e) => e.type)
    expect(evs).toEqual(expect.arrayContaining(['work_item.phase_plan_proposed', 'work_item.phase_plan_confirmed', 'work_item.phase_started', 'work_item.phase_done']))
    expect(evs.filter((e) => e === 'work_item.phase_started')).toHaveLength(3)
  })

  it('after-merge: the next phase waits until the phase before has merged', async () => {
    const { id, projectId } = await designed(DESIGN)
    expect((await call(pm, 'POST', `/work-items/${id}/phases/single`, {})).statusCode).toBe(200)
    // Ran as one: the dev tasks open on the item itself.
    expect(await latest(id, 'implement')).toMatchObject({ state: 'open' })
    expect((await phasesOf(id)).plan).toMatchObject({ state: 'single' })
    // A plan can still be confirmed while nobody has started the step: it takes over.
    const res = await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))
    expect(res.statusCode, res.body).toBe(200)
    expect((await detail(id)).tasks.filter((t) => t.templateTaskKey === 'implement').map((t) => t.state)).toEqual(['rejected'])
    let v = res.json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id

    // Phase 1 has an open merge request: when its review is done, phase 2 still waits for the merge.
    const db = await testDb()
    const [repo] = await db.insert(projectRepos).values({ projectId, externalId: 9, pathWithNamespace: 'fin/pay', webUrl: 'https://git.example.invalid/fin/pay', defaultBranch: 'main' }).returning()
    const [mr] = await db
      .insert(mergeRequests)
      .values({ repoId: repo!.id, mrIid: 1, workItemId: c1, title: 'phase 1', url: 'https://git.example.invalid/fin/pay/-/merge_requests/1', state: 'opened', sourceBranch: 'yoda/abc-phase-1' })
      .returning()
    await finishPhase(c1)
    v = await phasesOf(id)
    expect(v.phases.map((p) => [p.state, p.wait])).toEqual([
      ['done', null],
      ['waiting', 'merge'],
    ])
    expect(v.phases[0]!.mrs).toMatchObject([{ mrIid: 1, state: 'opened', repoPath: 'fin/pay' }])
    // Merged: the phase-sync (queued by the MR effect) starts phase 2.
    await db.update(mergeRequests).set({ state: 'merged' }).where(eq(mergeRequests.id, mr!.id))
    await runPhaseSync((app as unknown as { deps: Parameters<typeof runPhaseSync>[0] }).deps, { id })
    v = await phasesOf(id)
    expect(v.phases.map((p) => p.state)).toEqual(['done', 'running'])
  })

  it('changes to a confirmed plan need a reason and are audited; started phases stay; cancel, split and reorder', async () => {
    const { id } = await designed(DESIGN)
    let v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API', 'หน้าจอ']))).json() as PhasePlanView
    expect(v.phases.map((p) => p.state)).toEqual(['running', 'waiting', 'waiting'])
    const [a, b, c] = v.phases
    const keep = (p: typeof a, deps: number[]) => ({ id: p!.id, title: p!.title, scope: p!.scope, acceptance: p!.acceptance, testCases: p!.testCases, dependsOn: deps })

    // No reason: refused. Removing or changing the started phase: refused.
    const noReason = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: [keep(a, []), keep(c, [0]), keep(b, [0])] })
    expect(noReason.statusCode).toBe(422)
    expect(noReason.json()).toMatchObject({ reason: 'reason_required' })
    const dropped = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: [keep(b, []), keep(c, [0])], reason: 'x' })
    expect(dropped.statusCode).toBe(409)
    const edited = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: [{ ...keep(a, []), title: 'อื่น' }, keep(b, [0])], reason: 'x' })
    expect(edited.statusCode).toBe(409)

    // Reorder (the screen before the API) and split the API in two.
    const res = await call(sa, 'PUT', `/work-items/${id}/phases`, {
      phases: [keep(a, []), keep(c, [0]), { ...keep(b, [0]), title: 'API อ่าน' }, { title: 'API เขียน', splitFrom: b!.id, dependsOn: [2] }],
      reason: 'แยก API ตามที่ทีมคุย',
    })
    expect(res.statusCode, res.body).toBe(200)
    v = res.json()
    expect(v.phases.map((p) => p.title)).toEqual(['ข้อมูล', 'หน้าจอ', 'API อ่าน', 'API เขียน'])
    const changed = (await timelineOf(app, pm, id)).find((e) => e.type === 'work_item.phases_changed')!
    expect(changed).toMatchObject({ actorId: sa.id, reason: 'แยก API ตามที่ทีมคุย' })
    const ops = (changed.payload as { ops: { op: string; title: string }[] }).ops
    // The screen now depends on the data phase (edit), the API was renamed (edit); both moved; the split is recorded.
    expect(ops.map((o) => o.op).sort()).toEqual(['edit', 'edit', 'move', 'move', 'split'])

    // Cancel a planned phase with a reason; a running one too (its item is cancelled).
    expect((await call(pm, 'POST', `/work-items/${id}/phases/${v.phases[3]!.id}/cancel`, {})).statusCode).toBe(400)
    expect((await call(pm, 'POST', `/work-items/${id}/phases/${v.phases[3]!.id}/cancel`, { reason: 'ไม่จำเป็นแล้ว' })).statusCode).toBe(200)
    const running = v.phases[0]!
    expect((await call(pm, 'POST', `/work-items/${id}/phases/${running.id}/cancel`, { reason: 'รวมกับเฟสอื่น' })).statusCode).toBe(200)
    expect((await detail(running.child!.id)).state).toBe('cancelled')
    v = await phasesOf(id)
    expect(v.phases.map((p) => [p.title, p.state])).toEqual([
      ['ข้อมูล', 'cancelled'],
      ['หน้าจอ', 'running'],
      ['API อ่าน', 'running'],
      ['API เขียน', 'cancelled'],
    ])
    // 1.102.0 (security review L3): the To-do counts a phase among the live ones only, never "เฟส 3/2", one row each.
    const screen = v.phases[1]!.child!.id
    const api = v.phases[2]!.child!.id
    const todos = await Promise.all([pm, dev, dev2, sa].map(async (w) => (await call(w, 'GET', '/me/todo')).json() as Todo))
    const ctxOf = (cid: string) => todos.map((x) => x.workItems[cid]).find(Boolean)
    expect(ctxOf(screen)?.phase).toMatchObject({ parentId: id, position: 1, total: 2 })
    expect(ctxOf(api)?.phase).toMatchObject({ parentId: id, position: 2, total: 2 })
    for (const x of todos) expect(new Set(x.tasks.map((t) => t.id)).size).toBe(x.tasks.length)
    // Run as one is refused once a phase started.
    expect((await call(pm, 'POST', `/work-items/${id}/phases/single`, { reason: 'x' })).statusCode).toBe(409)
  })

  it('a phase sends its item back to design: the phases are held, then redone when the item is back', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const childId = v.phases[0]!.child!.id
    const impl = (await latest(childId, 'implement'))!
    expect((await call(pm, 'POST', `/tasks/${impl.id}/assign`, { personId: dev.id })).statusCode).toBe(200)
    expect((await detail(childId)).sendBackOptions.map((o) => o.key)).toEqual(['ba', 'sa'])

    // The developer working the phase sends it back to design.
    const res = await call(dev, 'POST', `/work-items/${childId}/send-back`, { toStep: 'sa', reason: 'ตารางขาดคอลัมน์ภาษี' })
    expect(res.statusCode, res.body).toBe(200)
    const parent = await detail(id)
    expect(parent.currentStepKey).toBe('sa')
    expect(parent.sendBack).toMatchObject({ from: 'dev', to: 'sa', byId: dev.id })
    expect((await latest(childId, 'implement'))!.state).toBe('rejected')
    expect((await phasesOf(id)).phases[0]!.state).toBe('held')

    // Design redone; back at dev the held phase is redone from the start of its step.
    await drive(id, 'draft-design', sa, { text: `${DESIGN} (แก้ภาษี)` })
    await drive(id, 'review-feasibility', dev, approve)
    await drive(id, 'approve-design', sa, approve)
    await drain()
    expect((await detail(id)).currentStepKey).toBe('dev')
    expect((await phasesOf(id)).phases[0]!.state).toBe('running')
    expect(await latest(childId, 'implement')).toMatchObject({ state: 'open', attempt: 2 })
    const evs = (await timelineOf(app, pm, id)).map((e) => e.type)
    expect(evs).toEqual(expect.arrayContaining(['work_item.phase_held', 'work_item.phase_resumed', 'work_item.returned']))
  })

  it('a phase run gets the design, its scope and the earlier phases; the gate reads the item\'s design approvals', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    await finishPhase(v.phases[0]!.child!.id)
    const second = (await phasesOf(id)).phases[1]!.child!.id
    const { buildContextPack } = await import('../src/knowledge/context-pack.js')
    const db = await testDb()
    const t = (await latest(second, 'implement'))!
    const { pack } = await buildContextPack({ db }, t.id)
    const titles = pack.inputs.map((i) => i.title)
    expect(titles).toEqual(expect.arrayContaining(['The work item: approved requirements and design', 'This phase: 2 of 2, API', 'Earlier phases']))
    expect(pack.inputs.find((i) => i.title.startsWith('The work item'))!.text).toContain('เฟส 2 API')
    expect(pack.inputs.find((i) => i.title === 'Earlier phases')!.text).toContain('Phase 1: ข้อมูล (done)')

    // The release gate of a phase: its code review is its own, the design approvals are the item's.
    const [child] = await db.select().from(workItems).where(eq(workItems.id, v.phases[0]!.child!.id))
    const def = await db.transaction((tx) => definitionOf(tx, child!))
    const facts = await mergeGate(db, child!, def, [])
    expect(facts.gap).toBeNull()
    expect(facts.approvers).toEqual(expect.arrayContaining([sa.id, dev.id, dev2.id]))
  })

  it('auto-assign projects apply the AI plan at once', async () => {
    const p = await project()
    const db = await testDb()
    const { id } = await designed(DESIGN, p)
    expect((await phasesOf(id)).plan).toMatchObject({ state: 'planning' })
    // The rule is read when the plan arrives.
    await db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, p))
    const deps = (app as unknown as { deps: Parameters<typeof runPhasePlan>[0] }).deps
    const ai = {
      available: () => true,
      generateObject: (async () => ({ object: { split: true, phases: [{ title: 'หนึ่ง' }, { title: 'สอง' }], reasonTh: 'สองเฟส', reasonEn: 'two' }, model: 'm' })) as never,
    }
    await runPhasePlan({ ...deps, ai: ai as never }, { id })
    const v = await phasesOf(id)
    expect(v.plan).toMatchObject({ state: 'confirmed', source: 'ai' })
    expect(v.phases.map((x) => x.state)).toEqual(['running', 'waiting'])
  })

  it('without an AI model the step runs as one; "do not send to AI" projects never ask', async () => {
    const db = await testDb()
    const deps = (app as unknown as { deps: Parameters<typeof runPhasePlan>[0] }).deps
    const second = await designed(DESIGN)
    await runPhasePlan({ ...deps, ai: { available: () => false, generateObject: (async () => { throw new Error('unused') }) as never } as never }, { id: second.id })
    expect((await phasesOf(second.id)).plan).toMatchObject({ state: 'single' })
    expect(await latest(second.id, 'implement')).toMatchObject({ state: 'open' })

    // No AI for this project (set after the fact): asking again is refused.
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, (await detail(second.id)).projectId))
    expect((await call(pm, 'POST', `/work-items/${second.id}/phases/propose`, {})).statusCode).toBe(409)
  })

  it('cancelling the item cancels its phases', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    expect((await call(pm, 'POST', `/work-items/${id}/cancel`, {})).statusCode).toBe(200)
    expect((await detail(v.phases[0]!.child!.id)).state).toBe('cancelled')
    expect((await phasesOf(id)).phases.map((p) => p.state)).toEqual(['cancelled', 'cancelled'])
  })
})
