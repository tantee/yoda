import type { WorkflowDetail, WorkflowList, WorkflowMovePlan, WorkflowTemplateDef, WorkflowTemplateSummary } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { settingsAudit, tasks, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { requiredTags } from '../src/workflow/policy.js'
import { projectWorkflows } from '../src/workflow/select.js'
import { resetDb, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, timelineOf, type Who } from './support.js'

let app: FastifyInstance
let jobs: InlineJobQueue
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let otherPm: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name: string, members: [Who, string[]][]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

async function clone(who: Who, source: string, body: Record<string, unknown>) {
  return call(who, 'POST', `/workflows/${source}/clone`, body)
}
const name = (th: string) => ({ th, en: th })
const detail = async (key: string, who: Who = pm): Promise<WorkflowDetail> => (await call(who, 'GET', `/workflows/${key}`)).json()
async function saveDraft(key: string, def: WorkflowTemplateDef, who: Who = pm) {
  return call(who, 'PUT', `/workflows/${key}/draft`, { definition: def })
}
async function edit(key: string, change: (def: WorkflowTemplateDef) => void, who: Who = pm) {
  const d = await detail(key, who)
  const def = structuredClone(d.draft?.definition ?? d.published!)
  change(def)
  const res = await saveDraft(key, def, who)
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as { problems: { code: string; severity: string }[] }
}
const publish = (key: string, who: Who = pm) => call(who, 'POST', `/workflows/${key}/publish`)

/** Takes an item through the starter's intake (the PM accepts), so it stands in the "work" step. */
async function passIntake(id: string): Promise<void> {
  const db = await testDb()
  const [intake] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'accept')))
  if (intake!.state === 'proposed') expect((await call(pm, 'POST', `/tasks/${intake!.id}/confirm`)).statusCode).toBe(200)
  else await call(pm, 'POST', `/tasks/${intake!.id}/assign`, { personId: pm.id })
  await call(pm, 'POST', `/tasks/${intake!.id}/start`)
  expect((await call(pm, 'POST', `/tasks/${intake!.id}/submit`, { text: 'รับเรื่อง', decision: 'approve' })).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, id)
  await jobs.drain()
  const [item] = await db.select().from(workItems).where(eq(workItems.id, id))
  expect(item!.currentStepKey).toBe('work')
}

let p1: string
let p2: string

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  jobs = new InlineJobQueue({ onError: (err, n, id) => console.warn(`job ${n} ${id} failed`, err), ignore: ['draft-task'] })
  app = await makeApp({ jobs })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  qc = await login(app, 'qc', { staff: true, name: 'คุณคิวซี' })
  otherPm = await login(app, 'pm2', { staff: true, name: 'คุณพีเอ็มสอง' })
  p1 = await project('ระบบห้องยา', [[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']]])
  p2 = await project('ระบบการเงิน', [[otherPm, ['PM']], [dev, ['DEV']]])
})

afterEach(async () => {
  await app.close()
})

describe('scopes and permissions (D6)', () => {
  it('a PM clones a built-in into their project; others cannot edit it or see it outside the project', async () => {
    const res = await clone(pm, 'quick-change', { scope: 'project', projectId: p1, key: 'x-pharmacy-quick', name: name('แก้ไขเล็กน้อย ห้องยา') })
    expect(res.statusCode, res.body).toBe(201)
    const d = res.json() as WorkflowDetail
    expect(d.entry).toMatchObject({ scope: 'project', projectId: p1, version: null, hasDraft: true, canEdit: true, basedOn: { key: 'quick-change', version: 1 } })

    // A DEV of the project reads it but may not edit; another project's PM does not see it.
    expect((await detail('x-pharmacy-quick', dev)).entry.canEdit).toBe(false)
    expect((await saveDraft('x-pharmacy-quick', d.draft!.definition, dev)).statusCode).toBe(403)
    expect((await call(otherPm, 'GET', '/workflows/x-pharmacy-quick')).statusCode).toBe(404)
    expect((await clone(otherPm, 'quick-change', { scope: 'project', projectId: p1, key: 'x-sneaky', name: name('x') })).statusCode).toBe(404)

    // Department workflows are the admins' (a PM may not create one); built-ins are nobody's.
    expect((await clone(pm, 'quick-change', { scope: 'department', key: 'x-dept-quick', name: name('x') })).statusCode).toBe(403)
    expect((await clone(admin, 'quick-change', { scope: 'department', key: 'x-dept-quick', name: name('แก้ไขเล็กน้อย แผนก') })).statusCode).toBe(201)
    expect((await detail('quick-change', admin)).entry.canEdit).toBe(false)
    expect((await saveDraft('quick-change', (await detail('quick-change', admin)).published!, admin)).statusCode).toBe(403)

    // Keys are unique across every scope.
    expect((await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'x-dept-quick', name: name('x') })).statusCode).toBe(409)
    // Built-in keys are a namespace of their own: a custom key starts with x- (so a release always installs).
    expect((await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'bug-fix', name: name('x') })).statusCode).toBe(400)
    expect((await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'future-builtin', name: name('x') })).statusCode).toBe(400)

    const list = (await call(pm, 'GET', `/workflows?projectId=${p1}`)).json() as WorkflowList
    expect(list.canEditProject).toBe(true)
    expect(list.canEditDepartment).toBe(false)
    expect(list.workflows.map((w) => w.key)).toEqual(expect.arrayContaining(['x-pharmacy-quick', 'x-dept-quick', 'quick-change']))
    expect((await call(otherPm, 'GET', `/workflows?projectId=${p2}`)).json().workflows.map((w: { key: string }) => w.key)).not.toContain('x-pharmacy-quick')
  })

  it('publishes a project workflow, which only that project offers and can create work with', async () => {
    await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'x-pharmacy-bug', name: name('แก้บั๊ก ห้องยา') })
    const pub = await publish('x-pharmacy-bug')
    expect(pub.statusCode, pub.body).toBe(200)
    expect((pub.json() as WorkflowDetail).entry).toMatchObject({ version: 1, hasDraft: false })

    const offered = (await call(pm, 'GET', `/projects/${p1}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(offered.find((w) => w.key === 'x-pharmacy-bug')?.scope).toBe('project')
    const elsewhere = (await call(otherPm, 'GET', `/projects/${p2}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(elsewhere.map((w) => w.key)).not.toContain('x-pharmacy-bug')

    const ok = await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'ปุ่มพิมพ์ไม่ทำงาน', templateKey: 'x-pharmacy-bug' })
    expect(ok.statusCode, ok.body).toBe(201)
    const no = await call(otherPm, 'POST', `/projects/${p2}/work-items`, { title: 'x', templateKey: 'x-pharmacy-bug' })
    expect(no.statusCode).toBe(422)

    const audit = await (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.key, 'workflow:x-pharmacy-bug'))
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['workflow.cloned', 'workflow.published']))
    expect(audit.every((a) => a.source === 'workflows' && a.actorPerson === pm.id)).toBe(true)
  })

  it('a new workflow starts from the starter and publishes', async () => {
    const res = await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'x-pharmacy-stock', name: name('ตรวจนับสต็อก') })
    expect(res.statusCode, res.body).toBe(201)
    const d = res.json() as WorkflowDetail
    expect(d.draft!.definition.steps.map((s) => s.key)).toEqual(['intake', 'work', 'close'])
    expect(d.problems.filter((p) => p.severity === 'error')).toEqual([])
    expect((await publish('x-pharmacy-stock')).statusCode).toBe(200)
    // Discarding a later draft keeps the published workflow; discarding a never-published one removes it.
    await edit('x-pharmacy-stock', (def) => { def.weight = 1 })
    expect((await call(pm, 'DELETE', '/workflows/x-pharmacy-stock/draft')).statusCode).toBe(204)
    expect((await detail('x-pharmacy-stock')).entry).toMatchObject({ version: 1, hasDraft: false })
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'x-scratch', name: name('ทดลอง') })
    expect((await call(pm, 'DELETE', '/workflows/x-scratch/draft')).statusCode).toBe(204)
    expect((await call(pm, 'GET', '/workflows/x-scratch')).statusCode).toBe(404)
  })
})

describe('validation (§6.4) and policy floors (D5)', () => {
  it('refuses to publish a workflow that drops a floor, a locked tag, or closes silently', async () => {
    await clone(pm, 'access-request', { scope: 'project', projectId: p1, key: 'x-pharmacy-access', name: name('ขอสิทธิ์ ห้องยา') })
    let r = await edit('x-pharmacy-access', (def) => {
      def.steps[0]!.tasks = def.steps[0]!.tasks.filter((t) => t.role !== 'OWNER')
    })
    expect(r.problems.map((p) => p.code)).toContain('policy_floor')
    const refused = await publish('x-pharmacy-access')
    expect(refused.statusCode).toBe(422)
    expect(refused.json()).toMatchObject({ reason: 'workflow_problems' })

    r = await edit('x-pharmacy-access', (def) => {
      def.policyTags = []
      def.intake = undefined
    })
    expect(r.problems.map((p) => p.code)).toContain('locked_tag_removed')

    // A skip rule can never drop a floor approval either: an optional approval does not count for the floor.
    const d = await detail('x-pharmacy-access')
    const def = structuredClone(d.published ?? (await call(pm, 'GET', '/workflows/access-request/versions/1')).json())
    def.key = 'x-pharmacy-access'
    const owner = def.steps[0]!.tasks.find((t: { role: string }) => t.role === 'OWNER')!
    owner.optional = true
    owner.skipWhen = [{ fact: 'priority', in: ['low'] }]
    const res = await saveDraft('x-pharmacy-access', def)
    expect((res.json() as { problems: { code: string }[] }).problems.map((p) => p.code)).toContain('policy_floor')

    // The last step needs a requester or PM approval.
    r = await edit('x-pharmacy-access', (x) => {
      Object.assign(x, structuredClone(def))
      x.steps[0]!.tasks.find((t) => t.role === 'OWNER')!.optional = undefined
      x.steps[0]!.tasks.find((t) => t.role === 'OWNER')!.skipWhen = undefined
      const last = x.steps[x.steps.length - 1]!
      last.tasks = last.tasks.map((t) => ({ ...t, type: 'human' as const }))
    })
    expect(r.problems.map((p) => p.code)).toContain('no_requester_close')
  })

  it('refuses unknown presets and file templates, warns about roles nobody holds', async () => {
    await clone(pm, 'incident', { scope: 'project', projectId: p1, key: 'x-pharmacy-incident', name: name('เหตุขัดข้อง ห้องยา') })
    const r = await edit('x-pharmacy-incident', (def) => {
      const agent = def.steps.flatMap((s) => s.tasks).find((t) => t.agent)!
      agent.agent!.preset = 'no-such-preset'
      agent.fileTemplate = 'no-such-template'
    })
    const codes = r.problems.map((p) => p.code)
    expect(codes).toEqual(expect.arrayContaining(['unknown_preset', 'unknown_file_template']))
    // A preset a workflow step cannot start (the write preset `tests`, only a person starts it) is refused when
    // publishing, never offered, instead of the step completing on its own with "unknown preset".
    const w = await edit('x-pharmacy-incident', (def) => {
      const agent = def.steps.flatMap((s) => s.tasks).find((t) => t.agent)!
      agent.agent!.preset = 'tests'
      delete agent.fileTemplate
    })
    expect(w.problems.map((p) => p.code)).toContain('preset_not_workflow')
    expect((await publish('x-pharmacy-incident')).statusCode).toBe(422)
    expect((await detail('x-pharmacy-incident')).presets.map((p) => p.key)).not.toContain('tests')
    // Nobody in the project is OPS or OWNER, should the workflow name them: a warning only.
    await clone(pm, 'infra-change', { scope: 'project', projectId: p1, key: 'x-pharmacy-infra', name: name('โครงสร้าง ห้องยา') })
    const warn = (await detail('x-pharmacy-infra')).problems.filter((p) => p.code === 'role_unstaffed')
    expect(warn.length).toBeGreaterThan(0)
    expect(warn.every((p) => p.severity === 'warning')).toBe(true)
  })

  it('admins hide built-ins and add request type floors; PMs may not', async () => {
    expect((await call(pm, 'PUT', '/admin/workflow-policy', { requestTypeFloors: {}, hidden: ['research'] })).statusCode).toBe(403)
    const res = await call(admin, 'PUT', '/admin/workflow-policy', { requestTypeFloors: { document: ['patient-data'], access: ['access'] }, hidden: ['research'] })
    expect(res.statusCode, res.body).toBe(200)
    // Built-in floors are always there and never stored twice; the department's add to them.
    expect(res.json().policy).toEqual({ requestTypeFloors: { document: ['patient-data'] }, hidden: ['research'] })
    expect(res.json().unserved).toContain('document')

    const offered = (await call(pm, 'GET', `/projects/${p1}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(offered.map((w) => w.key)).not.toContain('research')
    const pw = await projectWorkflows(await testDb(), p1)
    expect(requiredTags({ type: 'document', text: '' }, pw.typeFloors)).toEqual(['patient-data'])
    expect(pw.typeFloors.access).toEqual(['access'])

    const audit = await (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.key, 'workflow-policy'))
    expect(audit).toHaveLength(1)
    expect((await call(admin, 'PUT', '/admin/workflow-policy', { hidden: ['no-such'] })).statusCode).toBe(422)
  })
})

describe('floor approvals: where they sit (security review of PR #101)', () => {
  const codes = (r: { problems: { code: string }[] }) => r.problems.map((p) => p.code)
  it('refuses a QC or PM release approval moved into intake, before the code work, or made optional', async () => {
    expect((await clone(pm, 'software-change', { scope: 'project', projectId: p1, key: 'x-early-qc', name: name('อนุมัติก่อน') })).statusCode).toBe(201)
    const orig = (await detail('x-early-qc')).draft!.definition
    const edit = async (change: (def: WorkflowTemplateDef) => void) => {
      const def = structuredClone(orig)
      change(def)
      const res = await saveDraft('x-early-qc', def)
      expect(res.statusCode, res.body).toBe(200)
      return res.json() as { problems: { code: string }[] }
    }
    const move = (def: WorkflowTemplateDef, key: string, to: number) => {
      const from = def.steps.find((s) => s.tasks.some((t) => t.key === key))!
      const t = from.tasks.find((x) => x.key === key)!
      from.tasks = from.tasks.filter((x) => x.key !== key)
      for (const x of from.tasks) x.dependsOn = x.dependsOn.filter((d) => d !== key)
      def.steps[to]!.tasks.push({ ...t, dependsOn: [] })
    }
    // QC approval into intake: approved before any work exists.
    let r = await edit((def) => move(def, 'approve-release', 0))
    expect(codes(r)).toContain('policy_floor')
    expect((await publish('x-early-qc')).statusCode).toBe(422)
    // Into the start of the build step, not after the code change.
    r = await edit((def) => move(def, 'approve-release', def.steps.findIndex((s) => s.key === 'dev')))
    expect(codes(r)).toContain('policy_floor')
    // The PM's close approval made optional.
    r = await edit((def) => {
      const close = def.steps[def.steps.length - 1]!.tasks.find((t) => t.key === 'close')!
      close.optional = true
      close.skipWhen = [{ fact: 'priority', in: ['low'] }]
    })
    expect(codes(r)).toContain('policy_floor')
    // Its role changed: a DEV approval does not stand for QC.
    r = await edit((def) => {
      def.steps.find((s) => s.key === 'qc')!.tasks.find((t) => t.key === 'approve-release')!.role = 'DEV'
    })
    expect(codes(r)).toContain('policy_floor')
    // Unchanged, it publishes.
    r = await edit(() => {})
    expect(codes(r)).not.toContain('policy_floor')
    expect((await publish('x-early-qc')).statusCode).toBe(200)
  })

  it('never lets the AI complete an approval a floor counts, and a version that breaks a floor never serves at run time', async () => {
    const { floorApprovalKeys, POLICY_FLOORS } = await import('@yoda/shared')
    const sc = (await call(pm, 'GET', '/workflows/software-change')).json() as WorkflowDetail
    const def = sc.published!
    // The intake step's PM acceptance is not a floor approval (the AI may stand for it); the release ones are.
    expect([...floorApprovalKeys(def)].sort()).toEqual(['approve-release', 'close'])
    // A production workflow whose only QC and PM approvals sit in intake has no floor, so the AI could never
    // complete one: floorGaps refuses it for a release request at run time, whatever its tags say.
    const bad = structuredClone(def)
    bad.steps[0]!.tasks.push({ key: 'qc-ok', type: 'approval', role: 'QC', title: name('QC'), instructions: name('QC'), dependsOn: [], heldByBlockingDefects: true })
    for (const s of bad.steps.slice(1)) s.tasks = s.tasks.filter((t) => t.type !== 'approval' || (t.role !== 'QC' && t.role !== 'PM'))
    expect(POLICY_FLOORS.production.check(bad)).toBe(false)
    expect(POLICY_FLOORS.clinical.check(bad)).toBe(false)
    const { floorGaps } = await import('../src/workflow/policy.js')
    expect(floorGaps(bad, ['production'], true)).toEqual(['clinical', 'production'])
  })
})

describe('skip rules (§8.1)', () => {
  it('skips an optional step and an optional task when their rule holds, and records why', async () => {
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'x-pharmacy-light', name: name('งานเบา') })
    await edit('x-pharmacy-light', (def) => {
      const work = def.steps[1]!
      work.optional = true
      work.skipWhen = [{ fact: 'priority', in: ['low'] }]
      def.steps[2]!.tasks.unshift({
        key: 'qc-check',
        type: 'review',
        role: 'QC',
        title: name('ตรวจผล'),
        instructions: name('ตรวจผล'),
        dependsOn: [],
        optional: true,
        skipWhen: [{ fact: 'no-repository' }],
      })
      def.steps[2]!.tasks[1]!.dependsOn = ['qc-check']
    })
    expect((await publish('x-pharmacy-light')).statusCode).toBe(200)

    const res = await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งานเล็ก', templateKey: 'x-pharmacy-light', priority: 'low', requesterId: pm.id })
    expect(res.statusCode, res.body).toBe(201)
    const id = res.json().id as string
    await jobs.drain()
    // Intake (PM approval) first.
    const db = await testDb()
    const [intake] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'accept')))
    if (intake!.state === 'proposed') expect((await call(pm, 'POST', `/tasks/${intake!.id}/confirm`)).statusCode).toBe(200)
    else await call(pm, 'POST', `/tasks/${intake!.id}/assign`, { personId: pm.id })
    await call(pm, 'POST', `/tasks/${intake!.id}/start`)
    const sub = await call(pm, 'POST', `/tasks/${intake!.id}/submit`, { text: 'รับเรื่อง', decision: 'approve' })
    expect(sub.statusCode, sub.body).toBe(200)
    await acceptStepAdvance(app, pm, id)
    await jobs.drain()

    const [item] = await db.select().from(workItems).where(eq(workItems.id, id))
    expect(item!.currentStepKey).toBe('close')
    const rows = await db.select().from(tasks).where(eq(tasks.workItemId, id))
    expect(rows.find((t) => t.templateTaskKey === 'do')).toBeUndefined()
    const skipped = rows.find((t) => t.templateTaskKey === 'qc-check')!
    expect(skipped.state).toBe('accepted')
    expect(skipped.result?.text).toContain('ข้ามตามเงื่อนไข')
    expect(rows.find((t) => t.templateTaskKey === 'requester-accepts')?.state).toBe('open')
    const timeline = await timelineOf(app, pm, id)
    expect(timeline.find((e) => e.type === 'work_item.step_skipped')?.payload).toMatchObject({ step: 'work', to: 'close' })
  })
})

describe('versions and open items (D8)', () => {
  it('keeps open items on their version, and moves them on request only when safe', async () => {
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'x-pharmacy-flow', name: name('งานห้องยา') })
    await publish('x-pharmacy-flow')
    const a = (await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งาน ก', templateKey: 'x-pharmacy-flow' })).json().id as string
    await jobs.drain()

    // Version 2 adds a review to the "work" step: the item (still at intake) may move.
    await edit('x-pharmacy-flow', (def) => {
      def.steps[1]!.tasks.push({ key: 'check', type: 'review', role: 'QC', title: name('ตรวจ'), instructions: name('ตรวจ'), dependsOn: ['do'] })
    })
    expect((await publish('x-pharmacy-flow')).statusCode).toBe(200)
    const db = await testDb()
    const [before] = await db.select().from(workItems).where(eq(workItems.id, a))
    let plan = (await call(pm, 'GET', '/workflows/x-pharmacy-flow/move')).json() as WorkflowMovePlan
    expect(plan.toVersion).toBe(2)
    expect(plan.items).toEqual([expect.objectContaining({ workItemId: a, version: 1, unsafe: null })])

    // Version 3 drops the intake step: unsafe for an item standing in it.
    const b = (await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งาน ข', templateKey: 'x-pharmacy-flow' })).json().id as string
    await jobs.drain()
    await edit('x-pharmacy-flow', (def) => {
      def.steps[0]!.key = 'start'
    })
    expect((await publish('x-pharmacy-flow')).statusCode).toBe(200)
    plan = (await call(pm, 'GET', '/workflows/x-pharmacy-flow/move')).json() as WorkflowMovePlan
    expect(plan.items.map((i) => [i.workItemId === a ? 'a' : 'b', i.unsafe])).toEqual(expect.arrayContaining([['a', 'step_missing'], ['b', 'step_missing']]))
    const moved = await call(pm, 'POST', '/workflows/x-pharmacy-flow/move', { workItemIds: [a, b] })
    expect(moved.statusCode).toBe(200)
    expect(moved.json().moved).toEqual([])
    const [still] = await db.select().from(workItems).where(eq(workItems.id, a))
    expect(still!.templateId).toBe(before!.templateId)

    // Back to the intake key in version 4: both may move; a DEV may not move them.
    await edit('x-pharmacy-flow', (def) => {
      def.steps[0]!.key = 'intake'
    })
    await publish('x-pharmacy-flow')
    expect((await call(dev, 'POST', '/workflows/x-pharmacy-flow/move', { workItemIds: [a] })).statusCode).toBe(403)
    const ok = await call(pm, 'POST', '/workflows/x-pharmacy-flow/move', { workItemIds: [a, b] })
    expect(ok.json().moved.sort()).toEqual([a, b].sort())
    const tl = await timelineOf(app, pm, a)
    expect(tl.find((e) => e.type === 'work_item.version_moved')?.payload).toMatchObject({ key: 'x-pharmacy-flow', to: 4 })
  })

  it('refuses a move that would leave work or an approval behind the item (a reorder, a task moved back)', async () => {
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'x-reorder', name: name('สลับขั้น') })
    // Version 1: intake, work, qa (a QC review), close.
    await edit('x-reorder', (def) => {
      def.steps.splice(2, 0, { key: 'qa', name: name('ตรวจ'), tasks: [{ key: 'qa-check', type: 'review', role: 'QC', title: name('ตรวจ'), instructions: name('ตรวจ'), dependsOn: [] }] })
    })
    expect((await publish('x-reorder')).statusCode).toBe(200)
    const id = (await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งานสลับ', templateKey: 'x-reorder' })).json().id as string
    await jobs.drain()
    await passIntake(id)

    // Version 2 puts qa before work: the item (in work) would skip the QC review.
    await edit('x-reorder', (def) => {
      const qa = def.steps.splice(2, 1)[0]!
      def.steps.splice(1, 0, qa)
    })
    expect((await publish('x-reorder')).statusCode).toBe(200)
    let plan = (await call(pm, 'GET', '/workflows/x-reorder/move')).json() as WorkflowMovePlan
    expect(plan.items).toEqual([expect.objectContaining({ workItemId: id, unsafe: 'task_behind', unsafeAt: 'qa-check' })])
    expect((await call(pm, 'POST', '/workflows/x-reorder/move', { workItemIds: [id] })).json().moved).toEqual([])

    // Version 3 restores the order but adds a QC review behind the item, in intake: refused the same way.
    await edit('x-reorder', (def) => {
      const qa = def.steps.splice(1, 1)[0]!
      def.steps.splice(2, 0, qa)
      def.steps[0]!.tasks.push({ key: 'early-accept', type: 'review', role: 'QC', title: name('ตรวจก่อน'), instructions: name('ตรวจก่อน'), dependsOn: ['accept'] })
    })
    expect((await publish('x-reorder')).statusCode).toBe(200)
    plan = (await call(pm, 'GET', '/workflows/x-reorder/move')).json() as WorkflowMovePlan
    expect(plan.items).toEqual([expect.objectContaining({ workItemId: id, unsafe: 'task_behind', unsafeAt: 'early-accept' })])

    // Version 4 back in order: it moves.
    await edit('x-reorder', (def) => {
      def.steps[0]!.tasks = def.steps[0]!.tasks.filter((t) => t.key !== 'early-accept')
    })
    expect((await publish('x-reorder')).statusCode).toBe(200)
    expect((await call(pm, 'POST', '/workflows/x-reorder/move', { workItemIds: [id] })).json().moved).toEqual([id])
  })

  it('refuses a move that leaves a floor approval behind the item, ungiven', async () => {
    const { moveSafety } = await import('../src/workflow/editor.js')
    const sc = ((await call(pm, 'GET', '/workflows/software-change')).json() as WorkflowDetail).published!
    // An item in the close step with every earlier task done except the QC release approval (moved back by a version).
    const rows = sc.steps
      .slice(0, -1)
      .flatMap((s) => s.tasks.map((t) => ({ s, t })))
      .filter(({ t }) => t.key !== 'approve-release')
      .map(({ s, t }) => ({ templateTaskKey: t.key, stepKey: s.key, type: t.type, role: t.role, state: 'accepted', supersededAt: null, templateId: null }))
    type Row = Parameters<typeof moveSafety>[3][number]
    expect(moveSafety(sc, sc, 'close', rows as unknown as Row[])).toEqual({ unsafe: 'floor_behind', at: 'approve-release' })
    const all = [...rows, { templateTaskKey: 'approve-release', stepKey: 'qc', type: 'approval', role: 'QC', state: 'accepted', supersededAt: null, templateId: null }]
    expect(moveSafety(sc, sc, 'close', all as unknown as Row[])).toEqual({ unsafe: null, at: null })
  })

  it("publishes another editor's change, and archiving hides the workflow from new work", async () => {
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'x-pharmacy-two', name: name('สองคน') })
    await publish('x-pharmacy-two')
    await edit('x-pharmacy-two', (def) => { def.weight = 1 })
    // Someone else (an admin) starts and publishes another change from the same version first.
    await call(admin, 'DELETE', '/workflows/x-pharmacy-two/draft')
    await edit('x-pharmacy-two', (def) => { def.weight = 4 }, admin)
    expect((await publish('x-pharmacy-two', admin)).statusCode).toBe(200)

    expect((await call(pm, 'POST', '/workflows/x-pharmacy-two/archive')).statusCode).toBe(200)
    const offered = (await call(pm, 'GET', `/projects/${p1}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(offered.map((w) => w.key)).not.toContain('x-pharmacy-two')
    expect((await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'x', templateKey: 'x-pharmacy-two' })).statusCode).toBe(422)
    expect((await call(pm, 'POST', '/workflows/x-pharmacy-two/restore')).statusCode).toBe(200)
  })
})

describe('import and export (§6.7)', () => {
  it('round-trips a workflow as a draft and refuses files that weaken floors or name unknown presets', async () => {
    const file = (await call(admin, 'GET', '/workflows/access-request/export')).json()
    expect(file).toMatchObject({ format: 'yoda-workflow', formatVersion: 1, scope: 'builtin', basedOn: { key: 'access-request', version: 1 }, policyTags: ['access'] })

    const ok = await call(pm, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'x-pharmacy-access2', file })
    expect(ok.statusCode, ok.body).toBe(201)
    const d = ok.json() as WorkflowDetail
    expect(d.entry).toMatchObject({ hasDraft: true, version: null, basedOn: { key: 'access-request', version: 1 } })
    expect(d.lockedTags).toEqual(['access'])

    const weak = structuredClone(file)
    weak.definition.steps[0].tasks = weak.definition.steps[0].tasks.filter((t: { role: string }) => t.role !== 'OWNER')
    const refused = await call(pm, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'x-pharmacy-access3', file: weak })
    expect(refused.statusCode).toBe(422)
    expect(refused.json().problems.map((p: { code: string }) => p.code)).toContain('policy_floor')

    const research = (await call(admin, 'GET', '/workflows/research/export')).json()
    research.definition.steps.flatMap((s: { tasks: { agent?: { preset: string } }[] }) => s.tasks).find((t: { agent?: unknown }) => t.agent).agent.preset = 'made-up'
    const unknown = await call(admin, 'POST', '/workflows/import', { scope: 'department', key: 'x-dept-research', file: research })
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json().problems.map((p: { code: string }) => p.code)).toContain('unknown_preset')

    expect((await call(pm, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'x-bad', file: { hello: 1 } })).statusCode).toBe(422)
    expect((await call(dev, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'x-dev', file })).statusCode).toBe(403)
  })

  it('tells a clone when its original has a newer version, and adopts it as a draft', async () => {
    await clone(admin, 'quick-change', { scope: 'department', key: 'x-dept-quick', name: name('แก้ไขเล็กน้อย แผนก') })
    await publish('x-dept-quick', admin)
    await clone(pm, 'x-dept-quick', { scope: 'project', projectId: p1, key: 'x-pharmacy-q', name: name('แก้ไขเล็กน้อย ห้องยา') })
    await publish('x-pharmacy-q')
    await edit('x-dept-quick', (def) => { def.description = { th: 'ใหม่', en: 'New' } }, admin)
    await publish('x-dept-quick', admin)
    expect((await detail('x-pharmacy-q')).entry.baseUpdate).toBe(2)
    expect((await call(pm, 'POST', '/workflows/x-pharmacy-q/base', { action: 'adopt' })).statusCode).toBe(200)
    const after = await detail('x-pharmacy-q')
    expect(after.entry).toMatchObject({ baseUpdate: null, basedOn: { key: 'x-dept-quick', version: 2 }, hasDraft: true })
    expect(after.draft!.definition.name.th).toBe('แก้ไขเล็กน้อย ห้องยา')
  })
})
