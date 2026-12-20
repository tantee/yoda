import type { FastifyInstance } from 'fastify'
import type { PhasePlanView, Task, WorkItemDetail } from '@yoda/shared'
import { PIPELINE_GRACE_MS, workflowProblems, type WorkflowTemplateDef } from '@yoda/shared'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { defectReports, events, mergeRequests, phasePlans, projectRepos, projects, proposals, releaseTrains, tasks, workflowTemplates, workItemBranches, workItemPhases, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { pastReleaseApprovals, phaseBaseBranch, runPhasePlan, shipsWithParent } from '../src/work/phases.js'
import { progressWorkItem } from '../src/work/engine.js'
import { cleanUpCancelledWork } from '../src/work/cleanup.js'
import { runWork } from '../src/work/context.js'
import { afterMrChange } from '../src/work/repo-order.js'
import { sensitiveDefectIds } from '../src/defects/ai-view.js'
import { ensureSharedSpace } from '../src/projects/shared-space.js'
import { classicDesignStep, resetDb, seedWorkflow193, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, timelineOf, type Who } from './support.js'

// Development phases (1.53.0), the security review of the first version: QC and approvals of a phase that ships on
// its own, the guard rails, send-back and reopen into phased work, release trains, sensitive items, races, audit.

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let dev2: Who
let qc: Who
let ba: Who
let sa: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

const DESIGN = 'การออกแบบ: เฟส 1 โครงสร้างข้อมูล, เฟส 2 API'

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบการเงิน' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [dev2, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
const phasesOf = async (id: string): Promise<PhasePlanView> => (await call(pm, 'GET', `/work-items/${id}/phases`)).json()
const drain = () => InlineJobQueue.drainAll()
const deps = () => (app as unknown as { deps: Parameters<typeof runPhasePlan>[0] }).deps

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }, accept = true): Promise<void> {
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
  if (accept) await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

async function create(projectId: string): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'ระบบชำระเงิน', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode).toBe(201)
  await classicDesignStep((res.json() as WorkItemDetail).id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
  return (res.json() as WorkItemDetail).id
}

async function designed(design: string, p?: string): Promise<{ id: string; projectId: string }> {
  const projectId = p ?? (await project())
  const id = await create(projectId)
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  await drive(id, 'answer-questions', nurse, { text: 'ตอบ' })
  await drive(id, 'clarify-requirements', ba, { text: 'ข้อกำหนดชัดเจน' })
  await drive(id, 'signoff-scope', nurse, approve)
  await drain()
  await drive(id, 'draft-design', sa, { text: design })
  await drive(id, 'review-feasibility', dev, approve)
  await drive(id, 'approve-design', sa, approve)
  await drain()
  await acceptStepAdvance(app, pm, id)
  return { id, projectId }
}

const plan = (titles: string[], extra: Record<string, unknown>[] = [], more: Record<string, unknown> = {}) => ({
  phases: titles.map((title, i) => ({ title, scope: `ขอบเขต ${title}`, testCases: `TC-${i + 1}`, dependsOn: i > 0 ? [i - 1] : [], ...(extra[i] ?? {}) })),
  ...more,
})

async function finishPhase(childId: string): Promise<void> {
  await drive(childId, 'implement', dev, { text: 'สร้างแล้ว' })
  await drive(childId, 'draft-tests', qc, { text: 'กรณีทดสอบ' })
  await drive(childId, 'review-code', dev2, approve)
  await drain()
}

async function progress(id: string): Promise<void> {
  await runWork(deps(), { id: pm.id, kind: 'person' }, (ctx) => progressWorkItem(ctx, id))
  await drain()
}

describe('development phases: review fixes', { timeout: 90_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp({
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
    nurse = await login(app, 'nurse1')
  }, 60_000)
  afterEach(async () => {
    await drain()
    await app.close()
  })

  it('#1 a phase that ships on its own runs its own QC and release approvals; never stacked on a shared phase', async () => {
    const { id } = await designed(DESIGN)
    const db = await testDb()
    // A separate phase may not build on a phase that ships with the item.
    const stacked = await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'หน้าจอ'], [{}, { shipsSeparately: true, featureFlag: 'cashier.new' }]))
    expect(stacked.statusCode).toBe(422)
    expect(stacked.json()).toMatchObject({ reason: 'ships_alone_on_shared' })

    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'หน้าจอ'], [{}, { shipsSeparately: true, featureFlag: 'cashier.new', dependsOn: [] }]))).json() as PhasePlanView
    const alone = v.phases[1]!.child!.id
    await finishPhase(alone)
    // Its phase is done for the item, but its own item goes on to QC (the approve-release floor is its own).
    expect((await phasesOf(id)).phases[1]!.state).toBe('done')
    const d = await detail(alone)
    expect(d).toMatchObject({ state: 'active', currentStepKey: 'qc' })
    expect(d.tasks.filter((t) => t.stepKey === 'qc').map((t) => t.templateTaskKey)).toEqual(expect.arrayContaining(['verify']))
    const [row] = await db.select().from(workItems).where(eq(workItems.id, alone))
    expect(await pastReleaseApprovals(db, row!)).toBe(false)
    // A phase that ships with the item is done with its dev step; it waits for the item's approvals.
    await finishPhase(v.phases[0]!.child!.id)
    expect((await detail(v.phases[0]!.child!.id)).state).toBe('done')
    const evs = (await timelineOf(app, pm, id)).filter((e) => e.type === 'work_item.phase_done').map((e) => (e.payload as { shipsSeparately: boolean }).shipsSeparately)
    expect(evs.sort()).toEqual([false, true])
  })

  it('#1 auto-assign never confirms a phase that ships on its own: the plan stays proposed, with an event', async () => {
    const p = await project()
    const db = await testDb()
    const { id } = await designed(DESIGN, p)
    await db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, p))
    const ai = {
      available: () => true,
      generateObject: (async () => ({
        object: {
          split: true,
          phases: [
            { title: 'หนึ่ง', dependsOn: [] },
            { title: 'สอง', dependsOn: [0], shipsSeparately: true, featureFlag: 'x.two' },
            { title: 'สาม', dependsOn: [], shipsSeparately: true, featureFlag: 'x.three' },
          ],
          reasonTh: 'สามเฟส',
          reasonEn: 'three',
        },
        model: 'm',
      })) as never,
    }
    await runPhasePlan({ ...deps(), ai: ai as never }, { id })
    const v = await phasesOf(id)
    expect(v.plan).toMatchObject({ state: 'proposed' })
    // The AI's separate phase on a shared one is not separate.
    expect(v.phases.map((x) => x.shipsSeparately)).toEqual([false, false, true])
    const ev = (await timelineOf(app, pm, id)).find((e) => e.type === 'work_item.phase_plan_proposed')!
    expect(ev).toMatchObject({ reason: 'auto_ships_separately', payload: expect.objectContaining({ autoFallback: 'ships_separately' }) })
  })

  it('#8 auto-assign falls back to proposed (with an event) when the step already started', async () => {
    const p = await project()
    const db = await testDb()
    const { id } = await designed(DESIGN, p)
    await db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, p))
    // Someone started the dev step on the item itself meanwhile.
    await call(pm, 'POST', `/work-items/${id}/phases/single`, {})
    const impl = (await latest(id, 'implement'))!
    expect((await call(pm, 'POST', `/tasks/${impl.id}/assign`, { personId: dev.id })).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/tasks/${impl.id}/start`, {})).statusCode).toBeLessThan(300)
    await db.update(phasePlans).set({ state: 'planning' }).where(eq(phasePlans.workItemId, id))
    const ai = {
      available: () => true,
      generateObject: (async () => ({ object: { split: true, phases: [{ title: 'หนึ่ง' }, { title: 'สอง' }], reasonTh: 'สองเฟส', reasonEn: 'two' }, model: 'm' })) as never,
    }
    await runPhasePlan({ ...deps(), ai: ai as never }, { id })
    expect((await phasesOf(id)).plan).toMatchObject({ state: 'proposed' })
    const ev = (await timelineOf(app, pm, id)).filter((e) => e.type === 'work_item.phase_plan_proposed').at(-1)!
    expect(ev).toMatchObject({ reason: 'auto_dev_started' })
  })

  it('#2 auto mode: change requests in a phase trip the dev → qc guard rail', async () => {
    const p = await project()
    const db = await testDb()
    const { id } = await designed(DESIGN, p)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    await db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, p))
    const c1 = v.phases[0]!.child!.id
    await finishPhase(c1)
    // The reviewer had asked for changes on phase 1 (the round's change request, kept on the phase item).
    const [review] = await db.select().from(tasks).where(and(eq(tasks.workItemId, c1), eq(tasks.templateTaskKey, 'review-code')))
    await db.update(tasks).set({ state: 'rejected', result: { text: 'แก้', attachmentIds: [], decision: 'changes' } }).where(eq(tasks.id, review!.id))
    await finishPhase((await phasesOf(id)).phases[1]!.child!.id)
    await progress(id)
    // Not passed to QC on its own: a guarded proposal for the PM.
    expect((await detail(id)).currentStepKey).toBe('dev')
    const [prop] = await db.select().from(proposals).where(and(eq(proposals.workItemId, id), eq(proposals.kind, 'step_advance'), eq(proposals.state, 'pending')))
    expect(prop!.payload).toMatchObject({ guard: 'rework', toStep: 'qc' })
  })

  it('#3 QC sends back to dev: the phases are redone with the feedback before QC again', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const [c1, c2] = [v.phases[0]!.child!.id, '']
    await finishPhase(c1)
    const second = (await phasesOf(id)).phases[1]!.child!.id
    await finishPhase(second)
    await acceptStepAdvance(app, pm, id)
    expect((await detail(id)).currentStepKey).toBe('qc')
    void c2

    const verify = (await latest(id, 'verify'))!
    expect((await call(pm, 'POST', `/tasks/${verify.id}/assign`, { personId: qc.id })).statusCode).toBe(200)
    const res = await call(qc, 'POST', `/work-items/${id}/send-back`, { toStep: 'dev', reason: 'ยอดรวมภาษีผิด' })
    expect(res.statusCode, res.body).toBe(200)
    await drain()
    // The item is at dev, with no dev tasks of its own; each phase is redone.
    const d = await detail(id)
    expect(d.currentStepKey).toBe('dev')
    expect(d.tasks.filter((t) => t.stepKey === 'dev' && ['open', 'in_progress'].includes(t.state))).toEqual([])
    expect((await phasesOf(id)).phases.map((x) => x.state)).toEqual(['running', 'running'])
    for (const c of [c1, second]) {
      expect(await detail(c)).toMatchObject({ state: 'active', currentStepKey: 'dev' })
      expect(await latest(c, 'implement')).toMatchObject({ state: 'open', attempt: 2 })
    }
    const evs = (await timelineOf(app, pm, id)).map((e) => e.type)
    expect(evs).toEqual(expect.arrayContaining(['work_item.phase_held', 'work_item.phase_resumed']))
    // Passing to QC again needs the rework.
    await progress(id)
    expect((await detail(id)).currentStepKey).toBe('dev')
    await finishPhase(c1)
    await finishPhase(second)
    await acceptStepAdvance(app, pm, id)
    expect((await detail(id)).currentStepKey).toBe('qc')
  })

  it('#3 reopening the item to design holds its phases; #9 a phase item reopens only within its phase', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const bad = await call(pm, 'POST', `/work-items/${c1}/reopen`, { stepKey: 'sa' })
    expect(bad.statusCode).toBe(422)
    expect(bad.json()).toMatchObject({ reason: 'phase_item' })
    const res = await call(pm, 'POST', `/work-items/${id}/reopen`, { stepKey: 'sa' })
    expect(res.statusCode, res.body).toBe(200)
    expect((await phasesOf(id)).phases[0]!.state).toBe('held')
    expect((await latest(c1, 'implement'))!.state).toBe('rejected')
  })

  it('#6 a held phase is not finished by its item; resumed, it runs again', async () => {
    const { id } = await designed(DESIGN)
    const db = await testDb()
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    await drive(c1, 'implement', dev, { text: 'สร้างแล้ว' })
    await drive(c1, 'draft-tests', qc, { text: 'กรณีทดสอบ' })
    // Held between the check and the finish (another transaction held it): the last review does not finish it.
    await db.update(workItemPhases).set({ state: 'held' }).where(eq(workItemPhases.id, v.phases[0]!.id))
    await drive(c1, 'review-code', dev2, approve)
    await drain()
    expect((await phasesOf(id)).phases[0]!.state).toBe('held')
    expect((await detail(c1)).state).toBe('active')
    // Resumed with the item at dev: redone from the start of the step.
    await progress(id)
    expect((await phasesOf(id)).phases[0]!.state).toBe('running')
    expect(await latest(c1, 'implement')).toMatchObject({ state: 'open', attempt: 2 })
  })

  it('1.79.2 (security review L3): a done phase whose head was read as "no pipeline" only once holds the next phase until the second read', async () => {
    const { id, projectId } = await designed(DESIGN)
    const db = await testDb()
    await db.insert(releaseTrains).values({ projectId, name: 'รอบสัปดาห์', cadence: 'weekly', day: 1 })
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const [repo] = await db.insert(projectRepos).values({ projectId, externalId: 9, pathWithNamespace: 'fin/pay', webUrl: 'https://git.example.invalid/fin/pay', defaultBranch: 'main' }).returning()
    const read = new Date()
    const [mr] = await db.insert(mergeRequests).values({ repoId: repo!.id, mrIid: 1, workItemId: c1, title: 'phase 1', url: 'https://git.example.invalid/fin/pay/-/merge_requests/1', state: 'opened', sourceBranch: 'yoda/abc-phase-1', headSha: 'h1', pipeline: 'none', pipelineSha: 'h1', pipelineShaAt: read, pipelineCheckedAt: read, createdAt: new Date(read.getTime() - 3600_000) }).returning()
    await finishPhase(c1)
    expect((await phasesOf(id)).phases.map((x) => x.state)).toEqual(['done', 'waiting'])
    // Read again a grace period later, still no pipeline: no CI for the branch, the next phase starts.
    await db.update(mergeRequests).set({ pipelineCheckedAt: new Date(read.getTime() + PIPELINE_GRACE_MS) }).where(eq(mergeRequests.id, mr!.id))
    await runWork(app.deps, { id: null, kind: 'system' }, (ctx) => afterMrChange(ctx, mr!.id))
    await drain()
    expect((await phasesOf(id)).phases.map((x) => x.state)).toEqual(['done', 'running'])
  })

  it('#4 a release-train project stacks the next phase instead of waiting for a merge', async () => {
    const { id, projectId } = await designed(DESIGN)
    const db = await testDb()
    await db.insert(releaseTrains).values({ projectId, name: 'รอบสัปดาห์', cadence: 'weekly', day: 1 })
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const [repo] = await db.insert(projectRepos).values({ projectId, externalId: 9, pathWithNamespace: 'fin/pay', webUrl: 'https://git.example.invalid/fin/pay', defaultBranch: 'main' }).returning()
    await db.insert(mergeRequests).values({ repoId: repo!.id, mrIid: 1, workItemId: c1, title: 'phase 1', url: 'https://git.example.invalid/fin/pay/-/merge_requests/1', state: 'opened', sourceBranch: 'yoda/abc-phase-1', headSha: 'h1', pipeline: 'success', pipelineSha: 'h1', pipelineShaAt: new Date(), pipelineCheckedAt: new Date() })
    await finishPhase(c1)
    const after = await phasesOf(id)
    expect(after.phases.map((x) => x.state)).toEqual(['done', 'running'])
    const second = after.phases[1]!.child!.id
    expect(await phaseBaseBranch(db, { id: second, parentId: id }, repo!.id)).toBe('yoda/abc-phase-1')
  })

  it('#5 phase items are as sensitive as their item; defect items get no phases', async () => {
    const { id, projectId } = await designed(DESIGN)
    const db = await testDb()
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    expect(await sensitiveDefectIds(db, [c1])).not.toContain(c1)
    await db.insert(defectReports).values({ workItemId: id, kind: 'defect', severity: 'major', steps: [], pageUrl: 'https://app.example.org/', backendBuilds: [], client: {} as never, capturedAt: new Date(), reportedBy: nurse.id, sensitive: true })
    const hidden = await sensitiveDefectIds(db, [c1, id])
    expect([...hidden]).toEqual(expect.arrayContaining([c1, id]))

    // A defect item: no phase plan.
    const other = await create(projectId)
    await db.insert(defectReports).values({ workItemId: other, kind: 'defect', severity: 'major', steps: [], pageUrl: 'https://app.example.org/', backendBuilds: [], client: {} as never, capturedAt: new Date(), reportedBy: nurse.id, sensitive: false })
    const res = await call(pm, 'PUT', `/work-items/${other}/phases`, plan(['a', 'b']))
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ reason: 'defect_item' })
    // Nor a defect workflow with a repeated step.
    const def = JSON.parse(readFileSync(new URL('../src/workflow/templates/new-feature.json', import.meta.url), 'utf8')) as WorkflowTemplateDef
    expect(workflowProblems({ ...def, key: 'defect' }).map((p) => p.code)).toContain('repeat_defect')
  })

  it('#7 a phase item is cancelled only as a phase; a confirmed plan is replaced only with a reason, audited', async () => {
    const p = await project()
    // Confirmed before the item reaches dev: nothing started.
    const early = await create(p)
    expect((await call(pm, 'PUT', `/work-items/${early}/phases`, plan(['ข้อมูล', 'API']))).statusCode).toBe(200)
    expect((await phasesOf(early)).plan).toMatchObject({ state: 'confirmed' })
    const noReason = await call(pm, 'POST', `/work-items/${early}/phases/propose`, {})
    expect(noReason.statusCode).toBe(422)
    expect(noReason.json()).toMatchObject({ reason: 'reason_required' })
    expect((await call(pm, 'POST', `/work-items/${early}/phases/propose`, { reason: 'ขอบเขตเปลี่ยน' })).statusCode).toBe(200)
    expect((await phasesOf(early)).plan).toMatchObject({ state: 'planning' })
    const changed = (await timelineOf(app, pm, early)).find((e) => e.type === 'work_item.phases_changed')!
    expect(changed).toMatchObject({ reason: 'ขอบเขตเปลี่ยน', payload: expect.objectContaining({ replan: true }) })

    const { id } = await designed(DESIGN, p)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const cancel = await call(pm, 'POST', `/work-items/${c1}/cancel`, {})
    expect(cancel.statusCode).toBe(409)
    expect((await detail(c1)).state).toBe('active')
  })

  it('#9 a phase item keeps its link: no workflow switch, no move; a phase item past dev still finishes its phase', async () => {
    const { id, projectId } = await designed(DESIGN)
    const db = await testDb()
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const sw = await call(pm, 'POST', `/work-items/${c1}/switch-workflow`, { templateKey: 'software-change', reason: 'x' })
    expect(sw.statusCode).toBe(422)
    expect(sw.json()).toMatchObject({ reason: 'phase_item' })
    const swp = await call(pm, 'POST', `/work-items/${id}/switch-workflow`, { templateKey: 'software-change', reason: 'x' })
    expect(swp.statusCode).toBe(422)
    expect(swp.json()).toMatchObject({ reason: 'phases_started' })
    const target = await project()
    // Items move out of the shared space: the item and its phases, as if filed there.
    const shared = await ensureSharedSpace(db)
    await db.update(workItems).set({ projectId: shared }).where(inArray(workItems.id, [id, c1]))
    for (const ids of [[id], [c1]]) {
      const mv = await call(admin, 'POST', `/projects/${shared}/move-items`, { workItemIds: ids, projectId: target })
      expect(mv.statusCode, mv.body).toBe(422)
      expect(mv.json()).toMatchObject({ reason: 'phase_item' })
    }
    await db.update(workItems).set({ projectId }).where(inArray(workItems.id, [id, c1]))

    // #10 a flag on a phase that ships with the item is dropped, so it is no change to a started phase.
    const keep = v.phases.map((x, i) => ({ id: x.id, title: x.title, scope: x.scope, acceptance: x.acceptance, testCases: x.testCases, dependsOn: i ? [i - 1] : [], featureFlag: 'ignored.flag' }))
    const flag = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: keep, reason: 'ยืนยัน' })
    expect(flag.statusCode, flag.body).toBe(200)

    // Skipped past its step (a workflow edit, a skip): the phase finishes all the same.
    await db.update(workItems).set({ currentStepKey: 'qc' }).where(eq(workItems.id, c1))
    await progress(c1)
    expect((await phasesOf(id)).phases[0]!.state).toBe('done')
    expect((await detail(c1)).state).toBe('done')
  })

  it('re-review #1: a held phase whose item was done, cancelled, never ships and its merge request is closed', async () => {
    const { id, projectId } = await designed(DESIGN)
    const db = await testDb()
    // Two phases in parallel: the item stays at dev while phase 1 is done.
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API'], [{}, { dependsOn: [] }]))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const [repo] = await db.insert(projectRepos).values({ projectId, externalId: 9, pathWithNamespace: 'fin/pay', webUrl: 'https://git.example.invalid/fin/pay', defaultBranch: 'main' }).returning()
    const [mr] = await db.insert(mergeRequests).values({ repoId: repo!.id, mrIid: 7, workItemId: c1, title: 'phase 1', url: 'https://git.example.invalid/fin/pay/-/merge_requests/7', state: 'opened', sourceBranch: 'yoda/abc-phase-1' }).returning()
    // Yoda opened it (a runner's run asked core): only those are closed when the work is cancelled (1.107.0).
    await db.insert(events).values({ projectId, workItemId: c1, type: 'code.mr_requested', actorKind: 'ai', payload: { mergeRequestId: mr!.id, mrIid: 7 } })
    await finishPhase(c1)
    expect((await detail(c1)).state).toBe('done')
    // The item goes back to design: phase 1 (done) is held; the planner then cancels it.
    expect((await call(pm, 'POST', `/work-items/${id}/reopen`, { stepKey: 'sa' })).statusCode).toBe(200)
    expect((await phasesOf(id)).phases[0]!.state).toBe('held')
    const res = await call(pm, 'POST', `/work-items/${id}/phases/${v.phases[0]!.id}/cancel`, { reason: 'ตัดออกจากขอบเขต' })
    expect(res.statusCode, res.body).toBe(200)
    expect((await detail(c1)).state).toBe('cancelled')
    expect((await shipsWithParent(db, [c1])).get(c1)).toMatchObject({ parentApproved: false })
    // Its open merge request is closed on the host (1.107.0: work-cleanup; this app has no code host, so it is run here).
    await drain()
    // A branch a runner made for the phase (recorded as Yoda's, still at the commit it pushed) goes too.
    const own = `yoda/${c1.slice(0, 8)}-phase-1-api`
    await db.insert(workItemBranches).values({ workItemId: c1, repoId: repo!.id, branch: own, lastPushedSha: 'c'.repeat(40) })
    const closedOn: number[] = []
    const deleted: string[] = []
    const gitlab = {
      closeMergeRequest: async (_p: number, iid: number) => void closedOn.push(iid),
      branchDetail: async (_p: number, name: string) => ({ name, protected: false, commit: { id: 'c'.repeat(40) } }),
      deleteBranch: async (_p: number, name: string) => void deleted.push(name),
      openMergeRequestsOn: async () => [],
    }
    expect(await cleanUpCancelledWork({ ...deps(), gitlab: gitlab as never }, id)).toBe(0)
    expect(closedOn).toEqual([7])
    expect(deleted).toEqual([own])
    expect((await db.select().from(mergeRequests).where(eq(mergeRequests.id, mr!.id)))[0]!.state).toBe('closed')
    const timeline = await timelineOf(app, pm, id)
    expect(timeline.find((e) => e.type === 'work_item.mr_closed')).toMatchObject({ reason: 'phase_cancelled', payload: { mrIid: 7, childId: c1 } })
    // Not a branch Yoda recorded creating: kept, and said so once.
    expect(timeline.filter((e) => e.type === 'work_item.branch_kept').map((e) => e.payload)).toEqual([expect.objectContaining({ branch: 'yoda/abc-phase-1', why: 'not_created_by_yoda' })])
    // Nothing left to close.
    expect(await cleanUpCancelledWork({ ...deps(), gitlab: gitlab as never }, id)).toBe(0)
    expect(closedOn).toEqual([7])
    expect(deleted).toEqual([own])
  })

  it('re-review #2: a separate phase sent back from its own QC never touches the work item', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'หน้าจอ'], [{}, { shipsSeparately: true, featureFlag: 'cashier.new', dependsOn: [] }]))).json() as PhasePlanView
    const alone = v.phases[1]!.child!.id
    await finishPhase(v.phases[0]!.child!.id)
    await finishPhase(alone)
    await acceptStepAdvance(app, pm, id)
    expect((await detail(id)).currentStepKey).toBe('qc')
    expect((await detail(alone)).currentStepKey).toBe('qc')
    const res = await call(pm, 'POST', `/work-items/${alone}/send-back`, { toStep: 'dev', reason: 'ปุ่มชำระเงินกดไม่ได้' })
    expect(res.statusCode, res.body).toBe(200)
    // The phase's own item went back; the work item is still at QC, its phases untouched.
    expect((await detail(alone)).currentStepKey).toBe('dev')
    expect((await detail(id)).currentStepKey).toBe('qc')
    expect((await phasesOf(id)).phases.map((p) => p.state)).toEqual(['done', 'done'])
  })

  it('re-review #4: a held phase has no live attempts and its item opens none', async () => {
    const { id } = await designed(DESIGN)
    const db = await testDb()
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    expect((await call(pm, 'POST', `/work-items/${id}/reopen`, { stepKey: 'sa' })).statusCode).toBe(200)
    expect((await phasesOf(id)).phases[0]!.state).toBe('held')
    const live = () => db.select().from(tasks).where(and(eq(tasks.workItemId, c1), isNull(tasks.supersededAt)))
    expect(await live()).toEqual([])
    await progress(c1)
    expect(await live()).toEqual([])
    expect((await detail(c1)).state).toBe('active')
  })

  it('re-review #3: cancelling a running phase still cancels its item (child locked, row read again)', async () => {
    const { id } = await designed(DESIGN)
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    expect((await call(pm, 'POST', `/work-items/${id}/phases/${v.phases[0]!.id}/cancel`, { reason: 'รวมกับเฟส 2' })).statusCode).toBe(200)
    expect((await detail(c1)).state).toBe('cancelled')
    // A done phase cannot be cancelled.
    await finishPhase((await phasesOf(id)).phases[1]!.child!.id)
    const done = await call(pm, 'POST', `/work-items/${id}/phases/${v.phases[1]!.id}/cancel`, { reason: 'x' })
    expect([409, 422]).toContain(done.statusCode)
  })

  it('re-review #6: items in phases stay on their workflow version when the new one repeats no step', async () => {
    const { id } = await designed(DESIGN)
    const db = await testDb()
    const v = (await call(pm, 'PUT', `/work-items/${id}/phases`, plan(['ข้อมูล', 'API']))).json() as PhasePlanView
    const c1 = v.phases[0]!.child!.id
    const [cur] = await db.select().from(workflowTemplates).where(eq(workflowTemplates.key, 'new-feature')).orderBy(desc(workflowTemplates.version)).limit(1)
    const def = cur!.definition as WorkflowTemplateDef
    // The item was designed on its own copy of the template (classicDesignStep): back on the built-in version for the move.
    await db.update(workItems).set({ templateId: cur!.id }).where(inArray(workItems.id, [id, c1]))
    await db.insert(workflowTemplates).values({ key: 'new-feature', version: cur!.version + 1, definition: { ...def, steps: def.steps.map((s) => ({ ...s, repeatPerPhase: undefined })) } })
    const movePlan = (await call(admin, 'GET', '/workflows/new-feature/move')).json() as { items: { workItemId: string; unsafe: string | null; unsafeAt: string | null }[] }
    for (const x of [id, c1]) expect(movePlan.items.find((i) => i.workItemId === x)).toMatchObject({ unsafe: 'phases', unsafeAt: 'dev' })
    const moved = await call(admin, 'POST', '/workflows/new-feature/move', { workItemIds: [id, c1] })
    expect(moved.statusCode, moved.body).toBe(200)
    const rows = await db.select({ t: workItems.templateId }).from(workItems).where(inArray(workItems.id, [id, c1]))
    expect(rows.every((r) => r.t === cur!.id)).toBe(true)
  })
})
