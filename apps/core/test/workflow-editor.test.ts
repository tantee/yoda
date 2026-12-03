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
    const res = await clone(pm, 'quick-change', { scope: 'project', projectId: p1, key: 'pharmacy-quick', name: name('แก้ไขเล็กน้อย ห้องยา') })
    expect(res.statusCode, res.body).toBe(201)
    const d = res.json() as WorkflowDetail
    expect(d.entry).toMatchObject({ scope: 'project', projectId: p1, version: null, hasDraft: true, canEdit: true, basedOn: { key: 'quick-change', version: 1 } })

    // A DEV of the project reads it but may not edit; another project's PM does not see it.
    expect((await detail('pharmacy-quick', dev)).entry.canEdit).toBe(false)
    expect((await saveDraft('pharmacy-quick', d.draft!.definition, dev)).statusCode).toBe(403)
    expect((await call(otherPm, 'GET', '/workflows/pharmacy-quick')).statusCode).toBe(404)
    expect((await clone(otherPm, 'quick-change', { scope: 'project', projectId: p1, key: 'sneaky', name: name('x') })).statusCode).toBe(404)

    // Department workflows are the admins' (a PM may not create one); built-ins are nobody's.
    expect((await clone(pm, 'quick-change', { scope: 'department', key: 'dept-quick', name: name('x') })).statusCode).toBe(403)
    expect((await clone(admin, 'quick-change', { scope: 'department', key: 'dept-quick', name: name('แก้ไขเล็กน้อย แผนก') })).statusCode).toBe(201)
    expect((await detail('quick-change', admin)).entry.canEdit).toBe(false)
    expect((await saveDraft('quick-change', (await detail('quick-change', admin)).published!, admin)).statusCode).toBe(403)

    // Keys are unique across every scope.
    expect((await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'dept-quick', name: name('x') })).statusCode).toBe(409)
    expect((await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'bug-fix', name: name('x') })).statusCode).toBe(409)

    const list = (await call(pm, 'GET', `/workflows?projectId=${p1}`)).json() as WorkflowList
    expect(list.canEditProject).toBe(true)
    expect(list.canEditDepartment).toBe(false)
    expect(list.workflows.map((w) => w.key)).toEqual(expect.arrayContaining(['pharmacy-quick', 'dept-quick', 'quick-change']))
    expect((await call(otherPm, 'GET', `/workflows?projectId=${p2}`)).json().workflows.map((w: { key: string }) => w.key)).not.toContain('pharmacy-quick')
  })

  it('publishes a project workflow, which only that project offers and can create work with', async () => {
    await clone(pm, 'bug-fix', { scope: 'project', projectId: p1, key: 'pharmacy-bug', name: name('แก้บั๊ก ห้องยา') })
    const pub = await publish('pharmacy-bug')
    expect(pub.statusCode, pub.body).toBe(200)
    expect((pub.json() as WorkflowDetail).entry).toMatchObject({ version: 1, hasDraft: false })

    const offered = (await call(pm, 'GET', `/projects/${p1}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(offered.find((w) => w.key === 'pharmacy-bug')?.scope).toBe('project')
    const elsewhere = (await call(otherPm, 'GET', `/projects/${p2}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(elsewhere.map((w) => w.key)).not.toContain('pharmacy-bug')

    const ok = await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'ปุ่มพิมพ์ไม่ทำงาน', templateKey: 'pharmacy-bug' })
    expect(ok.statusCode, ok.body).toBe(201)
    const no = await call(otherPm, 'POST', `/projects/${p2}/work-items`, { title: 'x', templateKey: 'pharmacy-bug' })
    expect(no.statusCode).toBe(422)

    const audit = await (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.key, 'workflow:pharmacy-bug'))
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['workflow.cloned', 'workflow.published']))
    expect(audit.every((a) => a.source === 'workflows' && a.actorPerson === pm.id)).toBe(true)
  })

  it('a new workflow starts from the starter and publishes', async () => {
    const res = await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'pharmacy-stock', name: name('ตรวจนับสต็อก') })
    expect(res.statusCode, res.body).toBe(201)
    const d = res.json() as WorkflowDetail
    expect(d.draft!.definition.steps.map((s) => s.key)).toEqual(['intake', 'work', 'close'])
    expect(d.problems.filter((p) => p.severity === 'error')).toEqual([])
    expect((await publish('pharmacy-stock')).statusCode).toBe(200)
    // Discarding a later draft keeps the published workflow; discarding a never-published one removes it.
    await edit('pharmacy-stock', (def) => { def.weight = 1 })
    expect((await call(pm, 'DELETE', '/workflows/pharmacy-stock/draft')).statusCode).toBe(204)
    expect((await detail('pharmacy-stock')).entry).toMatchObject({ version: 1, hasDraft: false })
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'scratch', name: name('ทดลอง') })
    expect((await call(pm, 'DELETE', '/workflows/scratch/draft')).statusCode).toBe(204)
    expect((await call(pm, 'GET', '/workflows/scratch')).statusCode).toBe(404)
  })
})

describe('validation (§6.4) and policy floors (D5)', () => {
  it('refuses to publish a workflow that drops a floor, a locked tag, or closes silently', async () => {
    await clone(pm, 'access-request', { scope: 'project', projectId: p1, key: 'pharmacy-access', name: name('ขอสิทธิ์ ห้องยา') })
    let r = await edit('pharmacy-access', (def) => {
      def.steps[0]!.tasks = def.steps[0]!.tasks.filter((t) => t.role !== 'OWNER')
    })
    expect(r.problems.map((p) => p.code)).toContain('policy_floor')
    const refused = await publish('pharmacy-access')
    expect(refused.statusCode).toBe(422)
    expect(refused.json()).toMatchObject({ reason: 'workflow_problems' })

    r = await edit('pharmacy-access', (def) => {
      def.policyTags = []
      def.intake = undefined
    })
    expect(r.problems.map((p) => p.code)).toContain('locked_tag_removed')

    // A skip rule can never drop a floor approval either.
    const d = await detail('pharmacy-access')
    const def = structuredClone(d.published ?? (await call(pm, 'GET', '/workflows/access-request/versions/1')).json())
    def.key = 'pharmacy-access'
    const owner = def.steps[0]!.tasks.find((t: { role: string }) => t.role === 'OWNER')!
    owner.optional = true
    owner.skipWhen = [{ fact: 'priority', in: ['low'] }]
    const res = await saveDraft('pharmacy-access', def)
    expect((res.json() as { problems: { code: string }[] }).problems.map((p) => p.code)).toContain('skip_drops_floor')

    // The last step needs a requester or PM approval.
    r = await edit('pharmacy-access', (x) => {
      Object.assign(x, structuredClone(def))
      x.steps[0]!.tasks.find((t) => t.role === 'OWNER')!.optional = undefined
      x.steps[0]!.tasks.find((t) => t.role === 'OWNER')!.skipWhen = undefined
      const last = x.steps[x.steps.length - 1]!
      last.tasks = last.tasks.map((t) => ({ ...t, type: 'human' as const }))
    })
    expect(r.problems.map((p) => p.code)).toContain('no_requester_close')
  })

  it('refuses unknown presets and file templates, warns about roles nobody holds', async () => {
    await clone(pm, 'incident', { scope: 'project', projectId: p1, key: 'pharmacy-incident', name: name('เหตุขัดข้อง ห้องยา') })
    const r = await edit('pharmacy-incident', (def) => {
      const agent = def.steps.flatMap((s) => s.tasks).find((t) => t.agent)!
      agent.agent!.preset = 'no-such-preset'
      agent.fileTemplate = 'no-such-template'
    })
    const codes = r.problems.map((p) => p.code)
    expect(codes).toEqual(expect.arrayContaining(['unknown_preset', 'unknown_file_template']))
    // Nobody in the project is OPS or OWNER, should the workflow name them: a warning only.
    await clone(pm, 'infra-change', { scope: 'project', projectId: p1, key: 'pharmacy-infra', name: name('โครงสร้าง ห้องยา') })
    const warn = (await detail('pharmacy-infra')).problems.filter((p) => p.code === 'role_unstaffed')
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

describe('skip rules (§8.1)', () => {
  it('skips an optional step and an optional task when their rule holds, and records why', async () => {
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'pharmacy-light', name: name('งานเบา') })
    await edit('pharmacy-light', (def) => {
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
    expect((await publish('pharmacy-light')).statusCode).toBe(200)

    const res = await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งานเล็ก', templateKey: 'pharmacy-light', priority: 'low', requesterId: pm.id })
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
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'pharmacy-flow', name: name('งานห้องยา') })
    await publish('pharmacy-flow')
    const a = (await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งาน ก', templateKey: 'pharmacy-flow' })).json().id as string
    await jobs.drain()

    // Version 2 adds a review to the "work" step: the item (still at intake) may move.
    await edit('pharmacy-flow', (def) => {
      def.steps[1]!.tasks.push({ key: 'check', type: 'review', role: 'QC', title: name('ตรวจ'), instructions: name('ตรวจ'), dependsOn: ['do'] })
    })
    expect((await publish('pharmacy-flow')).statusCode).toBe(200)
    const db = await testDb()
    const [before] = await db.select().from(workItems).where(eq(workItems.id, a))
    let plan = (await call(pm, 'GET', '/workflows/pharmacy-flow/move')).json() as WorkflowMovePlan
    expect(plan.toVersion).toBe(2)
    expect(plan.items).toEqual([expect.objectContaining({ workItemId: a, version: 1, unsafe: null })])

    // Version 3 drops the intake step: unsafe for an item standing in it.
    const b = (await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'งาน ข', templateKey: 'pharmacy-flow' })).json().id as string
    await jobs.drain()
    await edit('pharmacy-flow', (def) => {
      def.steps[0]!.key = 'start'
    })
    expect((await publish('pharmacy-flow')).statusCode).toBe(200)
    plan = (await call(pm, 'GET', '/workflows/pharmacy-flow/move')).json() as WorkflowMovePlan
    expect(plan.items.map((i) => [i.workItemId === a ? 'a' : 'b', i.unsafe])).toEqual(expect.arrayContaining([['a', 'step_missing'], ['b', 'step_missing']]))
    const moved = await call(pm, 'POST', '/workflows/pharmacy-flow/move', { workItemIds: [a, b] })
    expect(moved.statusCode).toBe(200)
    expect(moved.json().moved).toEqual([])
    const [still] = await db.select().from(workItems).where(eq(workItems.id, a))
    expect(still!.templateId).toBe(before!.templateId)

    // Back to the intake key in version 4: both may move; a DEV may not move them.
    await edit('pharmacy-flow', (def) => {
      def.steps[0]!.key = 'intake'
    })
    await publish('pharmacy-flow')
    expect((await call(dev, 'POST', '/workflows/pharmacy-flow/move', { workItemIds: [a] })).statusCode).toBe(403)
    const ok = await call(pm, 'POST', '/workflows/pharmacy-flow/move', { workItemIds: [a, b] })
    expect(ok.json().moved.sort()).toEqual([a, b].sort())
    const tl = await timelineOf(app, pm, a)
    expect(tl.find((e) => e.type === 'work_item.version_moved')?.payload).toMatchObject({ key: 'pharmacy-flow', to: 4 })
  })

  it("publishes another editor's change, and archiving hides the workflow from new work", async () => {
    await call(pm, 'POST', '/workflows', { scope: 'project', projectId: p1, key: 'pharmacy-two', name: name('สองคน') })
    await publish('pharmacy-two')
    await edit('pharmacy-two', (def) => { def.weight = 1 })
    // Someone else (an admin) starts and publishes another change from the same version first.
    await call(admin, 'DELETE', '/workflows/pharmacy-two/draft')
    await edit('pharmacy-two', (def) => { def.weight = 4 }, admin)
    expect((await publish('pharmacy-two', admin)).statusCode).toBe(200)

    expect((await call(pm, 'POST', '/workflows/pharmacy-two/archive')).statusCode).toBe(200)
    const offered = (await call(pm, 'GET', `/projects/${p1}/workflow-templates`)).json() as WorkflowTemplateSummary[]
    expect(offered.map((w) => w.key)).not.toContain('pharmacy-two')
    expect((await call(pm, 'POST', `/projects/${p1}/work-items`, { title: 'x', templateKey: 'pharmacy-two' })).statusCode).toBe(422)
    expect((await call(pm, 'POST', '/workflows/pharmacy-two/restore')).statusCode).toBe(200)
  })
})

describe('import and export (§6.7)', () => {
  it('round-trips a workflow as a draft and refuses files that weaken floors or name unknown presets', async () => {
    const file = (await call(admin, 'GET', '/workflows/access-request/export')).json()
    expect(file).toMatchObject({ format: 'yoda-workflow', formatVersion: 1, scope: 'builtin', basedOn: { key: 'access-request', version: 1 }, policyTags: ['access'] })

    const ok = await call(pm, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'pharmacy-access2', file })
    expect(ok.statusCode, ok.body).toBe(201)
    const d = ok.json() as WorkflowDetail
    expect(d.entry).toMatchObject({ hasDraft: true, version: null, basedOn: { key: 'access-request', version: 1 } })
    expect(d.lockedTags).toEqual(['access'])

    const weak = structuredClone(file)
    weak.definition.steps[0].tasks = weak.definition.steps[0].tasks.filter((t: { role: string }) => t.role !== 'OWNER')
    const refused = await call(pm, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'pharmacy-access3', file: weak })
    expect(refused.statusCode).toBe(422)
    expect(refused.json().problems.map((p: { code: string }) => p.code)).toContain('policy_floor')

    const research = (await call(admin, 'GET', '/workflows/research/export')).json()
    research.definition.steps.flatMap((s: { tasks: { agent?: { preset: string } }[] }) => s.tasks).find((t: { agent?: unknown }) => t.agent).agent.preset = 'made-up'
    const unknown = await call(admin, 'POST', '/workflows/import', { scope: 'department', key: 'dept-research', file: research })
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json().problems.map((p: { code: string }) => p.code)).toContain('unknown_preset')

    expect((await call(pm, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'x-bad', file: { hello: 1 } })).statusCode).toBe(422)
    expect((await call(dev, 'POST', '/workflows/import', { scope: 'project', projectId: p1, key: 'x-dev', file })).statusCode).toBe(403)
  })

  it('tells a clone when its original has a newer version, and adopts it as a draft', async () => {
    await clone(admin, 'quick-change', { scope: 'department', key: 'dept-quick', name: name('แก้ไขเล็กน้อย แผนก') })
    await publish('dept-quick', admin)
    await clone(pm, 'dept-quick', { scope: 'project', projectId: p1, key: 'pharmacy-q', name: name('แก้ไขเล็กน้อย ห้องยา') })
    await publish('pharmacy-q')
    await edit('dept-quick', (def) => { def.description = { th: 'ใหม่', en: 'New' } }, admin)
    await publish('dept-quick', admin)
    expect((await detail('pharmacy-q')).entry.baseUpdate).toBe(2)
    expect((await call(pm, 'POST', '/workflows/pharmacy-q/base', { action: 'adopt' })).statusCode).toBe(200)
    const after = await detail('pharmacy-q')
    expect(after.entry).toMatchObject({ baseUpdate: null, basedOn: { key: 'dept-quick', version: 2 }, hasDraft: true })
    expect(after.draft!.definition.name.th).toBe('แก้ไขเล็กน้อย ห้องยา')
  })
})
