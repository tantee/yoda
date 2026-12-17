import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { BUILTIN_REQUEST_TYPES, validateTemplate, WorkflowTemplateDef, type Conversation, type IntakeView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { events, notifications, proposals, tasks, workflowChoices, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { completeInfraGate, requestInfraChange } from '../src/infra/changes.js'
import { runWork } from '../src/work/context.js'
import { progressWorkItem } from '../src/work/engine.js'
import { floorGaps, requiredTags } from '../src/workflow/policy.js'
import { learnableChoices } from '../src/workflow/select.js'
import { slaSweep } from '../src/workflow/sla.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

const dir = fileURLToPath(new URL('../src/workflow/templates/', import.meta.url))
const defs = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => WorkflowTemplateDef.parse(JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'))))
const def = (key: string) => defs.find((d) => d.key === key)!

describe('the built-in library', () => {
  it('has the thirteen workflows, each valid', () => {
    expect(defs.map((d) => d.key).sort()).toEqual([
      'access-request', 'bug-fix', 'data-request', 'defect', 'document', 'incident', 'infra-change', 'new-feature', 'quick-change', 'quick-task', 'release', 'research', 'software-change',
    ])
    for (const d of defs) expect(validateTemplate(d), d.key).toEqual([])
  })

  it('serves every built-in request type exactly once; feature requests go to new-feature', () => {
    const owner = new Map<string, string[]>()
    for (const d of defs) for (const t of d.intake?.types ?? []) owner.set(t.type, [...(owner.get(t.type) ?? []), d.key])
    expect([...owner.keys()].sort()).toEqual([...BUILTIN_REQUEST_TYPES].sort())
    for (const [, keys] of owner) expect(keys).toHaveLength(1)
    expect(owner.get('feature')).toEqual(['new-feature'])
    expect(owner.get('change')).toEqual(['software-change'])
    expect(owner.get('data')).toEqual(['data-request'])
    expect(owner.get('access')).toEqual(['access-request'])
  })

  it('keeps the three existing workflows working: same keys and steps', () => {
    expect(def('software-change').steps.map((s) => s.key)).toEqual(['intake', 'ba', 'sa', 'dev', 'qc', 'close'])
    expect(def('bug-fix').steps.map((s) => s.key)).toEqual(['intake', 'dev', 'qc', 'close'])
    expect(def('defect').steps.map((s) => s.key)).toEqual(['triage', 'fix', 'verify'])
  })

  it('carries the floors its requests need, and the incident is fast-track with an SLA', () => {
    expect(def('access-request').policyTags).toContain('access')
    expect(def('data-request').policyTags).toContain('patient-data')
    expect(def('infra-change').steps.flatMap((s) => s.tasks).some((t) => t.gate === 'infra-change')).toBe(true)
    expect(def('incident').fastTrack).toBe(true)
    expect(def('incident').steps[0]!.tasks[0]!.sla).toEqual({ respondMinutes: 15 })
  })

  it('refuses a workflow that drops a floor approval (customization cannot remove it)', () => {
    const weak = structuredClone(def('access-request'))
    weak.steps[0]!.tasks = weak.steps[0]!.tasks.filter((t) => t.role !== 'OWNER')
    expect(validateTemplate(weak).join(' ')).toContain('policy access needs')
    const untagged = { ...structuredClone(def('access-request')), policyTags: [] }
    expect(validateTemplate(untagged).join(' ')).toContain('request type access needs policy tag access')
  })
})

describe('policy floors', () => {
  it('reads the floors from the request, not the AI', () => {
    expect(requiredTags({ type: 'access', text: '' })).toEqual(['access'])
    expect(requiredTags({ text: 'ขอข้อมูลรายชื่อผู้ป่วยเบาหวานพร้อม HN เป็นไฟล์ excel' })).toEqual(['patient-data'])
    // A bug in a report screen is not a request for patient data.
    expect(requiredTags({ text: 'รายงานผู้ป่วยแสดงผลผิด หน้าจอขาว' })).toEqual([])
    expect(requiredTags({ text: 'please deploy to production tonight' })).toEqual(['production'])
    expect(requiredTags({ text: 'ขอข้อมูลรายชื่อผู้ป่วย', signals: false })).toEqual([])
  })

  it('a clinical project needs the clinical floor on every workflow that changes code', () => {
    expect(floorGaps(def('quick-change'), [], true)).toEqual(['clinical'])
    expect(floorGaps(def('quick-change'), [], false)).toEqual([])
    expect(floorGaps(def('bug-fix'), [], true)).toEqual([])
    expect(floorGaps(def('document'), [], true)).toEqual([])
  })
})

let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
let script: Turn[] = []
let step = 0
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let nurse: Who

function play(...turns: Turn[]) {
  script = turns
  step = 0
}

const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(members: [Who, string[]][], autonomy: 'propose' | 'auto-assign' = 'propose'): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบห้องยา' })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  // Request triage (1.90) off: the workflow choice is tested on the proposal path a project without triage keeps.
  expect((await call(admin, 'PATCH', `/projects/${id}`, { triage: { enabled: false } })).statusCode).toBe(200)
  if (autonomy === 'auto-assign') expect((await call(admin, 'PATCH', `/projects/${id}`, { autonomy })).statusCode).toBe(200)
  return id
}
const team = (): [Who, string[]][] => [[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']]]

async function create(p: string, body: Record<string, unknown>) {
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, body)
  await jobs.drain()
  return res
}

const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()
async function say(who: Who, conversationId: string, text: string) {
  expect((await call(who, 'POST', `/conversations/${conversationId}/messages`, { text, attachmentIds: [] })).statusCode).toBe(201)
  await jobs.drain()
}
const intake = async (who: Who, conversationId: string): Promise<IntakeView | null> => (await call(who, 'GET', `/conversations/${conversationId}/intake`)).json().intake
async function confirm(who: Who, conversationId: string) {
  const view = (await intake(who, conversationId))!
  const res = await call(who, 'POST', `/conversations/${conversationId}/intake/${view.id}/confirm`, { version: view.version })
  await jobs.drain()
  return { status: res.statusCode, body: res.json() as { outcome: { kind: string; workItemId?: string; proposalId?: string; byAi?: boolean } } }
}
async function earlierRequest(p: string) {
  expect((await create(p, { title: 'คำขอเดิม', templateKey: 'bug-fix', requesterId: nurse.id })).statusCode).toBe(201)
}

/** One intake: the type with its answers, then the summary with the AI's workflow choice. */
function request(type: string, projectId: string, answers: Record<string, string>, workflow: Record<string, unknown>, title = 'คำขอใหม่'): Turn[] {
  return [
    { toolCalls: [{ name: 'intake_update', input: { type, projectId, answers } }] },
    { toolCalls: [{ name: 'intake_summary', input: { title, description: 'รายละเอียด', confidence: 'high', ...workflow } }] },
    { text: 'สรุปให้ตรวจแล้วครับ' },
  ]
}
const reasoned = (workflow: string, confidence = 'high') => ({ workflow, workflowConfidence: confidence, workflowReasonTh: 'เหตุผล', workflowReasonEn: 'Reason' })
const ACCESS = { system: 'ระบบห้องยา', who: 'ตัวฉันเอง', level: 'ดูอย่างเดียว', reason: 'ทำงานเวรใหม่', urgency: 'ปกติ' }
const CHANGE = { what: 'เปลี่ยนข้อความปุ่มพิมพ์', where: 'หน้าพิมพ์ใบสั่งยา', why: 'ผู้ใช้สับสน', users: 'หน่วยงานของฉัน', urgency: 'ปกติ' }
const INCIDENT = { problem: 'ระบบห้องยาเข้าไม่ได้', where: 'ระบบห้องยา', affected: 'ทั้งโรงพยาบาล', urgency: 'ด่วนมาก' }

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  play({ text: 'ok' })
  model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async () => ({ stream: turnStream(script[Math.min(step++, script.length - 1)]!) }),
  })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.warn(`job ${name} ${id} failed`, err), ignore: ['draft-task'] })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config: testConfig() })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  qc = await login(app, 'qc', { staff: true, name: 'คุณคิวซี' })
  nurse = await login(app, 'nurse1', { name: 'พยาบาลหนึ่ง' })
})

afterEach(async () => {
  await app.close()
})

describe('creating work with a workflow', () => {
  it('refuses a workflow without the floor the request needs, and one the project does not offer', async () => {
    const p = await project(team())
    const patientData = { title: 'ขอข้อมูลรายชื่อผู้ป่วยเบาหวานพร้อม HN', description: 'ส่งเป็น excel' }
    const res = await create(p, { ...patientData, templateKey: 'document' })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ error: 'invalid_state', reason: 'policy_floor', missing: ['patient-data'] })
    expect((await create(p, { ...patientData, templateKey: 'data-request' })).statusCode).toBe(201)

    expect((await call(pm, 'PATCH', `/projects/${p}`, { workflowSettings: { disabled: ['research'], defaults: {} } })).statusCode).toBe(200)
    expect((await create(p, { title: 'ศึกษา', templateKey: 'research' })).json()).toMatchObject({ reason: 'workflow_not_offered' })
    const offered = (await call(dev, 'GET', `/projects/${p}/workflow-templates`)).json() as { key: string }[]
    expect(offered.map((t) => t.key)).not.toContain('research')
  })

  it('a clinical project (set by an admin only) refuses the quick change', async () => {
    const p = await project(team())
    expect((await call(pm, 'PATCH', `/projects/${p}`, { clinical: true })).statusCode).toBe(403)
    expect((await call(admin, 'PATCH', `/projects/${p}`, { clinical: true })).statusCode).toBe(200)
    expect((await create(p, { title: 'แก้ข้อความ', templateKey: 'quick-change' })).json()).toMatchObject({ reason: 'policy_floor', missing: ['clinical'] })
    expect((await create(p, { title: 'แก้ข้อความ', templateKey: 'bug-fix' })).statusCode).toBe(201)
  })

  it('the create dialog suggestion: the AI pick within the floors, recorded and settled on create', async () => {
    const p = await project(team())
    play({ text: JSON.stringify({ workflow: 'quick-change', confidence: 'high', reasonTh: 'แก้ข้อความเล็กน้อย', reasonEn: 'A small text change', alternatives: ['software-change'] }) })
    const s = (await call(pm, 'POST', `/projects/${p}/workflow-suggestion`, { title: 'แก้คำผิดบนปุ่มพิมพ์' })).json()
    expect(s).toMatchObject({ key: 'quick-change', confidence: 'high', source: 'ai', alternatives: ['software-change'], reason: { th: 'แก้ข้อความเล็กน้อย' } })
    // The person picked another one: recorded as a correction.
    const res = await create(p, { title: 'แก้คำผิดบนปุ่มพิมพ์', templateKey: 'software-change', suggestionId: s.suggestionId })
    expect(res.statusCode).toBe(201)
    const [choice] = await (await testDb()).select().from(workflowChoices).where(eq(workflowChoices.id, s.suggestionId))
    expect(choice).toMatchObject({ source: 'create', suggestedKey: 'quick-change', chosenKey: 'software-change', chosenBy: 'person', chosenById: pm.id, corrected: true, workItemId: res.json().id })
  })

  it('an AI pick that misses a floor is replaced by the closest workflow that keeps it, at low confidence', async () => {
    const p = await project(team())
    play({ text: JSON.stringify({ workflow: 'document', confidence: 'high', reasonTh: 'ทำเอกสาร', reasonEn: 'A document', alternatives: [] }) })
    const s = (await call(pm, 'POST', `/projects/${p}/workflow-suggestion`, { title: 'ขอข้อมูลรายชื่อผู้ป่วยพร้อม HN', description: 'ส่งเป็น excel' })).json()
    expect(s).toMatchObject({ key: 'data-request', confidence: 'low', requiredTags: ['patient-data'], alternatives: ['document'] })
  })

  it('a "do not send to AI" project gets its default, never the AI', async () => {
    const p = await project(team())
    expect((await call(admin, 'PATCH', `/projects/${p}`, { noAi: true, workflowSettings: { disabled: [], defaults: {} } })).statusCode).toBe(200)
    const calls = model.doStreamCalls.length
    const s = (await call(pm, 'POST', `/projects/${p}/workflow-suggestion`, { title: 'อะไรก็ได้' })).json()
    expect(s).toMatchObject({ key: 'software-change', source: 'default', confidence: 'low' })
    expect(model.doStreamCalls.length).toBe(calls)
  })
})

describe('the AI chooses the workflow at intake (D3)', () => {
  it('a confident choice no lighter than the default applies on its own; an owner floor is never done by the AI', async () => {
    const p = await project(team(), 'auto-assign')
    await earlierRequest(p)
    const c = await personal(nurse)
    play(...request('access', p, ACCESS, reasoned('access-request')))
    await say(nurse, c.id, 'ขอสิทธิ์ใช้ระบบห้องยา')
    expect((await intake(nurse, c.id))!.summary).toMatchObject({ templateKey: 'access-request', workflow: { confidence: 'high', replaced: null } })
    const { body } = await confirm(nurse, c.id)
    expect(body.outcome).toMatchObject({ kind: 'work_item', byAi: true })
    const db = await testDb()
    const rows = await db.select().from(tasks).where(eq(tasks.workItemId, body.outcome.workItemId!))
    expect(rows.find((t) => t.templateTaskKey === 'accept-intake')).toMatchObject({ state: 'accepted', executor: 'ai' })
    // The system owner's approval (the access floor) waits for a person.
    expect(rows.find((t) => t.templateTaskKey === 'approve-access')).toMatchObject({ role: 'OWNER', executor: 'human' })
    expect(rows.find((t) => t.templateTaskKey === 'approve-access')!.state).not.toBe('accepted')
    const [choice] = await db.select().from(workflowChoices).where(eq(workflowChoices.workItemId, body.outcome.workItemId!))
    expect(choice).toMatchObject({ source: 'intake', suggestedKey: 'access-request', chosenBy: 'auto', requiredTags: ['access'] })
  })

  it('a lighter workflow than the default, or a medium one, goes to the PM as a workflow_choice proposal', async () => {
    const p = await project(team(), 'auto-assign')
    await earlierRequest(p)
    const c = await personal(nurse)
    play(...request('change', p, CHANGE, reasoned('quick-change')))
    await say(nurse, c.id, 'ขอเปลี่ยนข้อความปุ่ม')
    const { body } = await confirm(nurse, c.id)
    expect(body.outcome.kind).toBe('proposal')
    const [prop] = await (await testDb()).select().from(proposals).where(eq(proposals.id, body.outcome.proposalId!))
    expect(prop).toMatchObject({ kind: 'create_work_item', reason: 'ขั้นตอนที่ AI เลือกเบากว่าขั้นตอนเริ่มต้นของโครงการ', payload: { templateKey: 'quick-change', guard: 'workflow_choice', requestType: 'change' } })
    // The PM accepts it: the choice is settled as the PM's.
    expect((await call(pm, 'POST', `/proposals/${prop!.id}/decide`, { decision: 'accept' })).statusCode).toBe(200)
    const [choice] = await (await testDb()).select().from(workflowChoices).where(eq(workflowChoices.id, String((prop!.payload as { choiceId: string }).choiceId)))
    expect(choice).toMatchObject({ chosenKey: 'quick-change', chosenBy: 'person', chosenById: pm.id, heldReason: 'lighter_than_default' })
  })

  it('a workflow without the needed floor is replaced in the summary', async () => {
    const p = await project(team())
    await earlierRequest(p)
    const c = await personal(nurse)
    play(...request('access', p, ACCESS, reasoned('document')))
    await say(nurse, c.id, 'ขอสิทธิ์')
    expect((await intake(nurse, c.id))!.summary).toMatchObject({ templateKey: 'access-request', workflow: { replaced: 'policy_floor', confidence: 'low', suggestedKey: 'document' } })
  })

  it('D12: an incident starts at once even in a propose project; the PMs are told; its first step needs no proposal', async () => {
    const p = await project(team())
    await earlierRequest(p)
    const c = await personal(nurse)
    play(...request('incident', p, INCIDENT, reasoned('incident'), 'ระบบห้องยาล่ม'))
    await say(nurse, c.id, 'ระบบห้องยาเข้าไม่ได้')
    const { body } = await confirm(nurse, c.id)
    expect(body.outcome.kind).toBe('work_item')
    const db = await testDb()
    const id = body.outcome.workItemId!
    expect((await db.select().from(notifications).where(eq(notifications.dedupeKey, `fast-track:${id}`))).map((n) => n.personId)).toEqual([pm.id])
    const [ack] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'acknowledge')))
    expect((await call(pm, 'POST', `/tasks/${ack!.id}/assign`, { personId: dev.id })).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/tasks/${ack!.id}/start`)).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/tasks/${ack!.id}/submit`, { text: 'รับทราบ กำลังตรวจ' })).statusCode).toBe(200)
    await jobs.drain()
    const [w] = await db.select().from(workItems).where(eq(workItems.id, id))
    expect(w!.currentStepKey).toBe('restore')
    expect(w!.requestType).toBe('incident')
    expect(await db.select().from(proposals).where(and(eq(proposals.workItemId, id), eq(proposals.kind, 'step_advance')))).toHaveLength(0)
    // A PM reviews every incident once it has started; the fast track is on the record.
    expect((await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'pm-review'))))[0]).toMatchObject({ role: 'PM', type: 'approval' })
    expect((await db.select().from(events).where(eq(events.workItemId, id))).find((e) => e.type === 'work_item.fast_tracked')).toMatchObject({ payload: { requestType: 'incident', confirmedBy: nurse.id } })
  })

  it('the incident workflow alone (another request type) does not start at once', async () => {
    const p = await project(team())
    await earlierRequest(p)
    const c = await personal(nurse)
    play(...request('bug', p, { problem: 'ปุ่มพิมพ์ไม่ทำงาน', where: 'หน้าพิมพ์', steps: 'กดพิมพ์', urgency: 'ด่วน' }, reasoned('incident'), 'ปุ่มพิมพ์เสีย'))
    await say(nurse, c.id, 'ปุ่มพิมพ์ไม่ทำงาน')
    const { body } = await confirm(nurse, c.id)
    expect(body.outcome.kind).toBe('proposal')
  })
})

describe('switching workflow (D9)', () => {
  it('a PM switches at once: matching work carries over, approvals never do, the item resumes at the first open step', async () => {
    const p = await project([[pm, ['PM']], [dev, ['DEV']], [qc, ['QC']]])
    const id = (await create(p, { title: 'แก้รายงานยอดยา', templateKey: 'bug-fix' })).json().id as string
    const db = await testDb()
    // As if the intake had been accepted and the fix written.
    await db.update(tasks).set({ state: 'accepted', result: { text: 'ok', decision: 'approve', attachmentIds: [] } }).where(eq(tasks.workItemId, id))
    await db.insert(tasks).values({ workItemId: id, projectId: p, stepKey: 'dev', templateTaskKey: 'implement', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted', result: { text: 'patch', attachmentIds: [] } })
    const res = await call(pm, 'POST', `/work-items/${id}/switch-workflow`, { templateKey: 'software-change', reason: 'ต้องออกแบบก่อน' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ outcome: 'switched', carried: ['implement'] })
    const [w] = await db.select().from(workItems).where(eq(workItems.id, id))
    expect(w!.currentStepKey).toBe('intake')
    const rows = await db.select().from(tasks).where(eq(tasks.workItemId, id))
    expect(rows.find((t) => t.templateTaskKey === 'implement')).toMatchObject({ stepKey: 'dev', supersededAt: null, state: 'accepted' })
    expect(rows.find((t) => t.templateTaskKey === 'accept-bug')!.supersededAt).not.toBeNull()
    expect(rows.find((t) => t.templateTaskKey === 'accept-intake')).toMatchObject({ state: expect.stringMatching(/open|proposed/) })
    const ev = (await db.select().from(events).where(eq(events.workItemId, id))).find((e) => e.type === 'work_item.workflow_switched')
    expect(ev).toMatchObject({ reason: 'ต้องออกแบบก่อน', payload: { from: 'bug-fix', to: 'software-change', step: 'intake', carried: ['implement'] } })
    expect(await db.select().from(workflowChoices).where(and(eq(workflowChoices.workItemId, id), eq(workflowChoices.source, 'switch')))).toHaveLength(1)
    // The work left behind still reads under the old workflow; the item page shows the new one only.
    const detail = await call(pm, 'GET', `/work-items/${id}`)
    expect(detail.statusCode).toBe(200)
    expect(detail.json().tasks.map((x: { templateTaskKey: string }) => x.templateTaskKey)).not.toContain('accept-bug')
    const old = rows.find((t) => t.templateTaskKey === 'accept-bug')!
    expect(old.templateId).not.toBeNull()
    expect((await call(pm, 'GET', `/tasks/${old.id}`)).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/work-items/${id}/switch-workflow`, { templateKey: 'software-change', reason: 'x' })).json()).toMatchObject({ reason: 'same_workflow' })
  })

  it('refuses a workflow that drops a floor; a member or the requester only asks (a proposal the PM accepts)', async () => {
    const p = await project(team())
    const id = (await create(p, { title: 'ขอข้อมูลรายชื่อผู้ป่วยพร้อม HN', description: 'excel', templateKey: 'data-request', requesterId: nurse.id })).json().id as string
    expect((await call(pm, 'POST', `/work-items/${id}/switch-workflow`, { templateKey: 'research', reason: 'x' })).json()).toMatchObject({ reason: 'policy_floor', missing: ['patient-data'] })
    expect((await call(dev, 'POST', `/work-items/${id}/switch-workflow`, { templateKey: 'software-change', reason: 'x' })).json()).toMatchObject({ reason: 'policy_floor' })

    const other = (await create(p, { title: 'ปุ่มพิมพ์ใช้ไม่ได้', templateKey: 'bug-fix', requesterId: nurse.id })).json().id as string
    expect((await call(nurse, 'GET', `/me/requests/${other}/workflows`)).json().map((w: { key: string }) => w.key)).toContain('software-change')
    expect((await call(dev, 'GET', `/me/requests/${other}/workflows`)).statusCode).toBe(404)
    const asked = await call(dev, 'POST', `/work-items/${other}/switch-workflow`, { templateKey: 'software-change', reason: 'ต้องแก้ระบบด้วย' })
    expect(asked.json()).toMatchObject({ outcome: 'proposed' })
    const byRequester = await call(nurse, 'POST', `/me/requests/${other}/switch-workflow`, { templateKey: 'software-change', reason: 'อยากให้แก้ระบบ' })
    expect(byRequester.json()).toMatchObject({ outcome: 'proposed' })
    const proposalId = byRequester.json().proposalId as string
    expect((await call(pm, 'POST', `/proposals/${proposalId}/decide`, { decision: 'accept' })).statusCode).toBe(200)
    expect((await call(pm, 'GET', `/work-items/${other}`)).json()).toMatchObject({ templateKey: 'software-change' })
  })
})

describe('service levels', () => {
  it('a task past its SLA is recorded once and its PMs are told', async () => {
    const p = await project(team())
    const id = (await create(p, { title: 'ระบบล่ม', templateKey: 'incident' })).json().id as string
    const db = await testDb()
    const [ack] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'acknowledge')))
    const deps = { db, bus: new LiveBus(), jobs, config: testConfig() }
    expect(await slaSweep(deps, new Date(ack!.createdAt.getTime() + 10 * 60_000))).toBe(0)
    expect(await slaSweep(deps, new Date(ack!.createdAt.getTime() + 16 * 60_000))).toBe(1)
    expect(await slaSweep(deps, new Date(ack!.createdAt.getTime() + 17 * 60_000))).toBe(0)
    const ev = (await db.select().from(events).where(eq(events.taskId, ack!.id))).filter((e) => e.type === 'task.sla_breached')
    expect(ev).toHaveLength(1)
    expect((await db.select().from(notifications).where(eq(notifications.dedupeKey, `sla-respond:${ack!.id}`))).map((n) => n.personId)).toContain(pm.id)
  })
})

describe('the infra change gate', () => {
  it('a done infrastructure change linked to the item accepts its gate; a rollback never does', async () => {
    const ops = await login(app, 'ops', { staff: true, name: 'คุณออปส์' })
    const p = await project([[pm, ['PM']], [ops, ['OPS']]])
    const id = (await create(p, { title: 'เพิ่มหน่วยความจำเครื่องฐานข้อมูล', templateKey: 'infra-change' })).json().id as string
    const db = await testDb()
    const deps = { db, bus: new LiveBus(), jobs, config: testConfig() }
    await db.update(tasks).set({ state: 'accepted', result: { text: 'ok', decision: 'approve', attachmentIds: [] } }).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'accept-intake')))
    await runWork(deps, { id: null, kind: 'system' }, (ctx) => progressWorkItem(ctx, id))
    expect(await acceptStepAdvance(app, pm, id)).toBe(true)
    await jobs.drain()
    const gate = async () => (await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'infra-change'))))[0]!
    const g = await gate()
    expect(g.role).toBe('OPS')
    const people = { by: ops.id, approver: { personId: pm.id, auto: false } }
    const change = (over: Record<string, unknown>) => ({
      id: 'c-1', workItemId: id, gateTaskId: g.id, origin: 'person', environment: 'test', requestedBy: people.by, approvals: [people.approver], rollbackOf: null, ...over,
    })
    const run = (c: ReturnType<typeof change>) => runWork(deps, { id: null, kind: 'system' }, (ctx) => completeInfraGate(ctx, c as Parameters<typeof completeInfraGate>[1]))
    // Not for this gate, a rollback, auto mode, a dev change, an auto approval or the asker's own approval: never.
    expect(await run(change({ gateTaskId: null }))).toBe(false)
    expect(await run(change({ rollbackOf: 'c-0' }))).toBe(false)
    expect(await run(change({ origin: 'auto' }))).toBe(false)
    expect(await run(change({ environment: 'dev' }))).toBe(false)
    expect(await run(change({ approvals: [{ personId: null, auto: true }] }))).toBe(false)
    expect(await run(change({ approvals: [{ personId: ops.id, auto: false }] }))).toBe(false)
    expect((await gate()).state).not.toBe('accepted')
    expect(await run(change({}))).toBe(true)
    expect((await gate()).state).toBe('accepted')
  })

  it('a change for a work item is requested against its open gate only', async () => {
    const p = await project(team())
    const id = (await create(p, { title: 'แก้รายงาน', templateKey: 'bug-fix' })).json().id as string
    const db = await testDb()
    const deps = { db, bus: new LiveBus(), jobs, config: testConfig(), storage: undefined } as unknown as Parameters<typeof requestInfraChange>[0]
    const me = { id: pm.id, isStaff: true, isAdmin: false, username: 'pm', displayName: 'คุณพีเอ็ม' } as unknown as Parameters<typeof requestInfraChange>[1]
    await expect(
      requestInfraChange(deps, me, p, { workItemId: id, environment: 'test', level: 'panel', assetIds: ['00000000-0000-4000-8000-000000000000'], goal: 'เพิ่มหน่วยความจำ' } as Parameters<typeof requestInfraChange>[3]),
    ).rejects.toMatchObject({ body: { reason: 'no_infra_gate' } })
  })
})

describe('project workflow settings', () => {
  it('a PM picks the workflows and the defaults; nonsense is refused', async () => {
    const p = await project(team())
    const patch = (workflowSettings: unknown) => call(pm, 'PATCH', `/projects/${p}`, { workflowSettings })
    expect((await patch({ disabled: ['nope'], defaults: {} })).json()).toMatchObject({ reason: 'unknown_workflow' })
    expect((await patch({ disabled: [], defaults: { bug: 'research' } })).statusCode).toBe(200)
    expect((await patch({ disabled: ['research'], defaults: { bug: 'research' } })).json()).toMatchObject({ reason: 'default_not_offered' })
    const all = ((await call(pm, 'GET', `/projects/${p}/workflow-templates`)).json() as { key: string }[]).map((x) => x.key)
    expect((await patch({ disabled: all, defaults: {} })).json()).toMatchObject({ reason: 'no_workflow_left' })
    expect((await call(dev, 'PATCH', `/projects/${p}`, { workflowSettings: { disabled: [], defaults: {} } })).statusCode).toBe(403)
    expect((await call(pm, 'GET', `/projects/${p}`)).json()).toMatchObject({ clinical: false, workflowSettings: { disabled: [], defaults: { bug: 'research' } } })
  })
})

describe('security review of the workflow library', () => {
  async function accessItem(p: string): Promise<string> {
    await earlierRequest(p)
    const c = await personal(nurse)
    play(...request('access', p, ACCESS, reasoned('access-request')))
    await say(nurse, c.id, 'ขอสิทธิ์ใช้ระบบห้องยา')
    const { body } = await confirm(nurse, c.id)
    expect(body.outcome.kind).toBe('work_item')
    return body.outcome.workItemId!
  }

  it('a switch keeps the floors of the request type and of the current workflow, however mild the words', async () => {
    const p = await project(team(), 'auto-assign')
    const id = await accessItem(p)
    const db = await testDb()
    expect((await db.select().from(workItems).where(eq(workItems.id, id)))[0]!.requestType).toBe('access')
    expect((await call(pm, 'POST', `/work-items/${id}/switch-workflow`, { templateKey: 'quick-change', reason: 'งานเล็ก' })).json()).toMatchObject({ reason: 'policy_floor', missing: ['access'] })
    const bug = (await create(p, { title: 'ปุ่มพิมพ์', templateKey: 'bug-fix' })).json().id as string
    expect((await call(pm, 'POST', `/work-items/${bug}/switch-workflow`, { templateKey: 'research', reason: 'x' })).json()).toMatchObject({ reason: 'policy_floor', missing: ['clinical', 'production'] })
  })

  it('only an admin grants OWNER (audited); an OWNER approval needs the role and someone who did not drive the item', async () => {
    const owner = await login(app, 'owner', { staff: true, name: 'คุณเจ้าของระบบ' })
    const p = await project(team(), 'auto-assign')
    expect((await call(pm, 'PUT', `/projects/${p}/members/${owner.id}`, { roles: ['OWNER'] })).json()).toMatchObject({ reason: 'owner_admin_only' })
    expect((await call(pm, 'PUT', `/projects/${p}/members/${pm.id}`, { roles: ['PM', 'OWNER'] })).json()).toMatchObject({ reason: 'owner_admin_only' })
    expect((await call(admin, 'PUT', `/projects/${p}/members/${owner.id}`, { roles: ['OWNER'] })).statusCode).toBe(200)
    expect((await call(admin, 'PUT', `/projects/${p}/members/${pm.id}`, { roles: ['PM', 'OWNER'] })).statusCode).toBe(200)
    const id = await accessItem(p)
    const db = await testDb()
    const [approve] = await db.select().from(tasks).where(and(eq(tasks.workItemId, id), eq(tasks.templateTaskKey, 'approve-access')))
    // Proposed or given to the independent owner, never to the PM who owns the item.
    expect([approve!.assigneeId, approve!.proposedAssigneeId]).toContain(owner.id)
    expect((await call(pm, 'POST', `/tasks/${approve!.id}/assign`, { personId: dev.id })).json()).toMatchObject({ reason: 'owner_role_required' })
    expect((await call(pm, 'POST', `/tasks/${approve!.id}/assign`, { personId: pm.id })).json()).toMatchObject({ reason: 'owner_not_independent' })
    // Even holding the task, the item's owner may not approve it.
    await db.update(tasks).set({ assigneeId: pm.id, proposedAssigneeId: null, state: 'open' }).where(eq(tasks.id, approve!.id))
    expect((await call(pm, 'POST', `/tasks/${approve!.id}/submit`, { text: 'ok', decision: 'approve' })).json()).toMatchObject({ reason: 'owner_not_independent' })
    expect((await call(pm, 'POST', `/tasks/${approve!.id}/assign`, { personId: owner.id })).statusCode).toBe(200)
    expect((await call(owner, 'POST', `/tasks/${approve!.id}/submit`, { text: 'อนุมัติ', decision: 'approve' })).statusCode).toBe(200)
  })

  it('learning never reads choices of a "do not send to AI" project or of a sensitive request', async () => {
    const p = await project(team())
    const quiet = await project(team())
    expect((await call(admin, 'PATCH', `/projects/${quiet}`, { noAi: true })).statusCode).toBe(200)
    play({ text: JSON.stringify({ workflow: 'quick-change', confidence: 'high', reasonTh: 'เล็ก', reasonEn: 'Small', alternatives: [] }) })
    await call(pm, 'POST', `/projects/${p}/workflow-suggestion`, { title: 'แก้คำผิดบนปุ่ม' })
    await call(pm, 'POST', `/projects/${p}/workflow-suggestion`, { title: 'ขอข้อมูลรายชื่อผู้ป่วยพร้อม HN', description: 'excel' })
    await call(pm, 'POST', `/projects/${quiet}/workflow-suggestion`, { title: 'แก้คำผิดบนปุ่ม' })
    const db = await testDb()
    const rows = await db.select().from(workflowChoices)
    expect(rows).toHaveLength(3)
    expect((await learnableChoices(db, p)).map((r) => r.requiredTags)).toEqual([[]])
    expect(await learnableChoices(db, quiet)).toHaveLength(0)
  })
})
