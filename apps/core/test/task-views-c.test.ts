import { readdirSync, readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { viewMisfit, type Task, type TaskBriefingResponse, type TaskWithContext, type WorkflowTemplateDef, type WorkItemDetail } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { attachments, tasks, workflowTemplates } from '../src/db/schema.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/**
 * Task views phase C: รับเรื่อง, การออกแบบ, กรณีทดสอบ, ตรวจโค้ด, ทดสอบ with evidence, นำขึ้นระบบ and ส่งมอบ, driven
 * through a test version of quick-task whose steps use each view; the built-in templates name their views; a
 * template can turn the AI briefing off.
 */

let app: FastifyInstance
let admin: Who
let pm: Who
let ba: Who
let nurse: Who
let projectId: string

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const active = async (itemId: string, key: string): Promise<Task> => (await detail(itemId)).tasks.filter((t) => t.templateTaskKey === key).at(-1)!
const view = async (who: Who, id: string) => (await call(who, 'GET', `/tasks/${id}`)).json() as TaskWithContext
async function assigned(itemId: string, key: string, who: Who): Promise<Task> {
  const t = await active(itemId, key)
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  return t
}
async function submit(itemId: string, key: string, who: Who, result: Record<string, unknown>): Promise<TaskWithContext> {
  const t = await assigned(itemId, key, who)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  return res.json() as TaskWithContext
}

const T = (th: string) => ({ th, en: th })
const task = (key: string, type: 'human' | 'review' | 'approval', role: string, extra: Record<string, unknown> = {}) => ({
  key,
  type,
  role,
  title: T(key),
  instructions: T(`ทำ ${key}`),
  dependsOn: [] as string[],
  ...extra,
})

/** quick-task, with one step per phase C view between its intake and close steps. */
async function viewsWorkflow() {
  const db = await testDb()
  const base = (await latestTemplate(db, 'quick-task'))!
  const def = structuredClone(base.definition) as WorkflowTemplateDef
  const [intake, , close] = def.steps
  def.steps = [
    intake!,
    { key: 'ba', name: T('BA'), tasks: [task('clarify-requirements', 'human', 'BA', { view: 'requirements', produces: 'requirements' })] },
    {
      key: 'sa',
      name: T('SA'),
      tasks: [task('draft-design', 'human', 'SA', { view: 'text', produces: 'design' }), task('approve-design', 'approval', 'SA', { view: 'design', dependsOn: ['draft-design'] })],
    },
    { key: 'dev', name: T('Dev'), tasks: [task('implement', 'human', 'DEV'), task('review-code', 'review', 'DEV', { view: 'code-review', dependsOn: ['implement'] })] },
    {
      key: 'qc',
      name: T('QC'),
      tasks: [task('write-tests', 'human', 'QC', { view: 'test-cases', produces: 'test-cases' }), task('verify', 'human', 'QC', { view: 'verify', dependsOn: ['write-tests'] })],
    },
    { key: 'release', name: T('Release'), tasks: [task('deploy-production', 'human', 'DEV', { view: 'deploy', briefing: false })] },
    close!,
  ] as WorkflowTemplateDef['steps']
  await db.insert(workflowTemplates).values({ key: 'quick-task', version: base.version + 1, definition: def })
}

async function newItem(): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'นัดผ่าน LINE', templateKey: 'quick-task', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as WorkItemDetail).id
}

/** A file of the item (as if uploaded), for evidence. */
async function upload(itemId: string, name: string) {
  const [a] = await (await testDb())
    .insert(attachments)
    .values({ projectId, workItemId: itemId, storageKey: `projects/${projectId}/t/${crypto.randomUUID()}/${name}`, fileName: name, contentType: 'image/png', sizeBytes: 10, uploadedBy: ba.id })
    .returning()
  return a!.id
}

const REQS = {
  view: 'requirements',
  version: 1,
  stories: [
    { id: 'US-1', role: 'ผู้ป่วย', want: 'นัดเองผ่าน LINE', so: 'ไม่ต้องโทร', ac: [{ id: 'AC-1.1', text: 'เสนอวันว่าง 3 วัน' }, { id: 'AC-1.2', text: 'ไม่เกิน 30 วัน' }] },
    { id: 'US-2', role: 'ผู้ป่วย', want: 'ยกเลิกนัดเอง', so: 'ให้คนอื่นได้คิว', ac: [] },
  ],
  outOfScope: ['ชำระเงินออนไลน์'],
  openQuestions: [],
}

describe('task views phase C', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    nurse = await login(app, 'nurse1')
    projectId = ((await call(admin, 'POST', '/projects', { name: 'ระบบนัดหมาย' })).json() as { id: string }).id
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${pm.id}`, { roles: ['PM'] })).statusCode).toBe(200)
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${ba.id}`, { roles: ['BA', 'SA', 'DEV', 'QC'] })).statusCode).toBe(200)
    await viewsWorkflow()
  })
  afterEach(async () => {
    await app.close()
  })

  it('runs a work item through every phase C view: text written from each form, fields kept for staff', async () => {
    const id = await newItem()

    // รับเรื่อง: the chips and the gaps to ask go with the decision.
    expect((await active(id, 'accept-intake')).view).toBe('intake')
    const intake = await submit(id, 'accept-intake', pm, {
      text: '',
      decision: 'approve',
      data: {
        view: 'intake',
        version: 1,
        fields: [{ key: 'system', label: 'ระบบ', value: 'นัดหมาย OPD' }, { key: 'users', label: 'ผู้ใช้', value: '' }],
        gaps: [{ text: 'มีกี่คลินิก', ask: true }, { text: 'ไม่ถาม', ask: false }],
      },
    })
    expect(intake.result!.text).toBe('### สรุปคำขอ\n\n- **ระบบ**: นัดหมาย OPD\n- **ผู้ใช้**: (ยังไม่มี)\n\n### ขอข้อมูลเพิ่มจากผู้ขอ\n\n- มีกี่คลินิก')

    await submit(id, 'clarify-requirements', ba, { text: '', data: REQS })
    await submit(id, 'draft-design', ba, { text: '## ภาพรวม\nนัดผ่าน LINE\n\n## ข้อมูล\nตาราง appointments' })

    // การออกแบบ: a verdict per part; the diagram keeps only arrows between its own boxes.
    const design = await assigned(id, 'approve-design', ba)
    expect(design.view).toBe('design')
    const designed = await submit(id, 'approve-design', ba, {
      text: 'โอเค',
      decision: 'approve',
      data: {
        view: 'design',
        version: 1,
        sections: [{ key: 'overview', verdict: 'ok', comment: '' }, { key: 'data', verdict: 'comments', comment: 'ต้องมี index' }],
        diagram: { nodes: [{ id: 'B1', label: 'LINE' }, { id: 'B2', label: 'Yoda' }, { id: 'B1', label: 'dup' }], edges: [{ from: 'B1', to: 'B2', label: 'นัด' }, { from: 'B1', to: 'B9', label: null }] },
      },
    })
    expect(designed.result!.text).toBe('### ผลการตรวจแบบ\n\n- **ภาพรวม**: ทำได้\n- **ข้อมูล**: มีความเห็น · ต้องมี index\n\n### แผนภาพ\n\n- LINE → Yoda (นัด)\n\nโอเค')
    const stored = (await view(pm, designed.id)).result!.data
    expect(stored?.view === 'design' && stored.diagram).toEqual({ nodes: [{ id: 'B1', label: 'LINE' }, { id: 'B2', label: 'Yoda' }], edges: [{ from: 'B1', to: 'B2', label: 'นัด' }] })

    // ตรวจโค้ด: "send to the AI" is the change request; its comments reach the implementer as feedback.
    await submit(id, 'implement', ba, { text: 'MR !1' })
    const review = await assigned(id, 'review-code', ba)
    expect(review.view).toBe('code-review')
    const comments = { view: 'code-review', version: 1, checks: ['tests', 'tests'], comments: [{ file: 'src/cancel.ts', line: 88, text: 'อย่าล็อก HN' }, { file: '', line: null, text: '  ' }] }
    const sent = await call(ba, 'POST', `/tasks/${review.id}/submit`, { text: 'ช่วยแก้ตามความเห็น 1 ข้อด้านล่าง', decision: 'changes', data: comments })
    expect(sent.statusCode, sent.body).toBe(200)
    const again = await active(id, 'implement')
    expect(again.attempt).toBe(2)
    expect(again.feedback).toContain('- `src/cancel.ts:88` อย่าล็อก HN')
    expect(again.feedback).toContain('- [x] มีเทสต์')
    await submit(id, 'implement', ba, { text: 'แก้แล้ว' })
    await submit(id, 'review-code', ba, { text: '', decision: 'approve', data: { ...comments, checks: ['design', 'tests', 'noPatientData', 'pipeline'], comments: [] } })

    // กรณีทดสอบ → ทดสอบ: the cases are the checklist; evidence only from this result's files and the item's defects.
    const cases = { view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 'จองนัด', steps: 'เปิด LINE', expected: 'ได้นัด', priority: 'high', ac: ['AC-1.1'], uat: true }] }
    const written = await submit(id, 'write-tests', ba, { text: '', data: cases })
    expect(written.result!.text).toContain('| TC-1 | จองนัด [UAT] | เปิด LINE | ได้นัด | สูง | AC-1.1 |')
    const verify = await assigned(id, 'verify', ba)
    const input = (await view(ba, verify.id)).inputs.find((i) => i.templateTaskKey === 'write-tests')!
    expect(input.kind).toBe('test-cases')
    expect(input.result.data).toEqual(cases)
    const shot = await upload(id, 'tc1.png')
    const other = await upload(id, 'other.png')
    const marked = await submit(id, 'verify', ba, {
      text: '',
      attachmentIds: [shot],
      data: { view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'จองนัด', status: 'pass', note: 'ok', evidence: [shot, other], defects: [crypto.randomUUID()] }] },
    })
    expect(marked.result!.cases).toEqual([{ id: 'TC-1', title: 'จองนัด', status: 'pass', note: 'ok', evidence: [shot] }])
    expect(marked.result!.text).toContain('| TC-1: จองนัด | ผ่าน | ok (หลักฐาน 1 ไฟล์) |')

    // นำขึ้นระบบ: only http(s) links; the steps keep their times; this task's template turns the AI briefing off.
    const deploy = await assigned(id, 'deploy-production', ba)
    expect(deploy.view).toBe('deploy')
    const brief = (await call(ba, 'GET', `/tasks/${deploy.id}/briefing`)).json() as TaskBriefingResponse
    expect(brief).toMatchObject({ state: 'plain', reason: 'off', briefing: null })
    const bad = await call(ba, 'POST', `/tasks/${deploy.id}/submit`, { text: '', data: { view: 'deploy', version: 1, links: [{ title: 'x', url: 'javascript:alert(1)' }] } })
    expect(bad.statusCode).toBe(400)
    // The times are the server's (security review of PR #128): a tick saved in a draft keeps the draft's time, a new
    // tick and a new rollback get the time of the submit, whatever the browser sent.
    const forged = '2020-01-01T00:00:00.000Z'
    const t0 = Date.now()
    const drafted = await call(ba, 'PUT', `/tasks/${deploy.id}/draft`, { data: { view: 'deploy', version: 1, steps: [{ text: 'สำรองข้อมูล', doneAt: forged }, { text: 'แจ้งผู้ใช้', doneAt: null }] } })
    expect(drafted.statusCode, drafted.body).toBe(200)
    const draftAt = drafted.json().draft.data.steps[0].doneAt as string
    expect(Date.parse(draftAt)).toBeGreaterThanOrEqual(t0 - 1000)
    const deployed = await submit(id, 'deploy-production', ba, {
      text: '',
      data: {
        view: 'deploy',
        version: 1,
        steps: [{ text: 'สำรองข้อมูล', doneAt: forged }, { text: 'แจ้งผู้ใช้', doneAt: forged }, { text: 'ปิดระบบเก่า', doneAt: null }],
        links: [{ title: 'Pipeline', url: 'https://ci.example/1' }],
        rollback: { reason: 'ช้า', at: forged },
      },
    })
    const kept = deployed.result!.data
    if (kept?.view !== 'deploy') throw new Error('no deploy data')
    expect(kept.steps.map((x) => x.doneAt)).toEqual([draftAt, expect.any(String), null])
    expect(Date.parse(kept.steps[1]!.doneAt!)).toBeGreaterThanOrEqual(t0 - 1000)
    expect(Date.parse(kept.rollback!.at)).toBeGreaterThanOrEqual(t0 - 1000)
    expect(deployed.result!.text).not.toContain('2020-01-01')
    expect(deployed.result!.text).toContain('- [ ] ปิดระบบเก่า\n\n### ลิงก์\n\n- Pipeline: <https://ci.example/1>')

    // ส่งมอบ: the requester gets what was agreed as text (never the requirements' fields) and ticks it.
    const accept = await active(id, 'accept-delivery')
    const asNurse = await view(nurse, accept.id)
    expect(asNurse.view).toBe('acceptance')
    expect(asNurse.delivery).toEqual({ items: ['นัดเองผ่าน LINE', 'ยกเลิกนัดเอง'], outOfScope: ['ชำระเงินออนไลน์'] })
    expect(asNurse.inputs.every((i) => i.result.data === undefined)).toBe(true)
    const accepted = await call(nurse, 'POST', `/tasks/${accept.id}/submit`, {
      text: 'ขอบคุณครับ',
      decision: 'approve',
      data: { view: 'acceptance', version: 1, items: [{ text: 'นัดเองผ่าน LINE', ok: true }, { text: 'ยกเลิกนัดเอง', ok: false }], tried: true },
    })
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect((accepted.json() as TaskWithContext).result!.text).toBe('### ได้อะไรบ้าง\n\n- [x] นัดเองผ่าน LINE\n- [ ] ยกเลิกนัดเอง (ยังไม่ได้)\n\nลองใช้งานแล้ว\n\nขอบคุณครับ')
    expect((accepted.json() as TaskWithContext).result!.data).toBeUndefined()
  })

  it('refuses a decision view on a person’s task, and has no delivery list without requirements', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    const t = await assigned(id, 'clarify-requirements', ba)
    const wrong = await call(ba, 'POST', `/tasks/${t.id}/submit`, { text: '', data: { view: 'design', version: 1, sections: [] } })
    expect(wrong.statusCode).toBe(422)
    expect(wrong.json()).toMatchObject({ error: 'view_mismatch' })

    // The view data is size-limited as a whole (64 KB).
    const big = { view: 'test-cases', version: 1, cases: Array.from({ length: 40 }, (_, n) => ({ id: `TC-${n}`, title: 'x'.repeat(500), steps: 'y'.repeat(2000), expected: '' })) }
    expect((await call(ba, 'POST', `/tasks/${t.id}/submit`, { text: '', data: big })).statusCode).toBe(400)

    // A draft of a new view is kept for its person (and validated like a submit).
    expect((await call(ba, 'PUT', `/tasks/${t.id}/draft`, { data: { view: 'deploy', version: 1, links: [{ title: '', url: 'file:///etc/passwd' }] } })).statusCode).toBe(400)
    expect((await call(ba, 'PUT', `/tasks/${t.id}/draft`, { data: REQS })).statusCode).toBe(200)
  })

  it('cleans a draft like a submit: evidence only from the person’s own loose files, no other item’s defects, unique case ids', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    await submit(id, 'clarify-requirements', ba, { text: '', data: REQS })
    await submit(id, 'draft-design', ba, { text: 'แบบ' })
    await submit(id, 'approve-design', ba, { text: '', decision: 'approve' })
    await submit(id, 'implement', ba, { text: 'MR !1' })
    await submit(id, 'review-code', ba, { text: '', decision: 'approve' })
    const tc = await assigned(id, 'write-tests', ba)
    const dup = { view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 'a' }, { id: 'tc-1 ', title: 'b' }, { id: 'TC-2', title: 'c' }] }
    const saved = (await call(ba, 'PUT', `/tasks/${tc.id}/draft`, { data: dup })).json()
    expect(saved.draft.data.cases.map((c: { title: string }) => c.title)).toEqual(['a', 'c'])
    const written = await submit(id, 'write-tests', ba, { text: '', data: dup })
    expect(written.result!.data?.view === 'test-cases' && written.result!.data.cases.map((c) => c.id)).toEqual(['TC-1', 'TC-2'])

    const verify = await assigned(id, 'verify', ba)
    const mine = await upload(id, 'mine.png')
    const [theirs] = await (await testDb())
      .insert(attachments)
      .values({ projectId, workItemId: id, storageKey: `projects/${projectId}/t/${crypto.randomUUID()}/x.png`, fileName: 'x.png', contentType: 'image/png', sizeBytes: 1, uploadedBy: pm.id })
      .returning()
    const res = await call(ba, 'PUT', `/tasks/${verify.id}/draft`, {
      data: { view: 'verify', version: 1, cases: [{ id: 'TC-1', status: 'fail', evidence: [mine, theirs!.id, crypto.randomUUID()], defects: [crypto.randomUUID()] }, { id: 'TC-1', status: 'pass' }] },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().draft.data.cases).toEqual([{ id: 'TC-1', title: '', status: 'fail', note: '', evidence: [mine] }])
  })

  it('reads the AI briefing switch from the task’s own saved template, as a submit does', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    const t = await assigned(id, 'clarify-requirements', ba)
    // A later version turns the briefing off for this task, and the task was moved onto it (its own template).
    const db = await testDb()
    const cur = (await latestTemplate(db, 'quick-task'))!
    const def = structuredClone(cur.definition) as WorkflowTemplateDef
    def.steps.find((x) => x.key === 'ba')!.tasks[0]!.briefing = false
    const [next] = await db.insert(workflowTemplates).values({ key: 'quick-task', version: cur.version + 1, definition: def }).returning()
    await db.update(tasks).set({ templateId: next!.id }).where(eq(tasks.id, t.id))
    const brief = (await call(ba, 'GET', `/tasks/${t.id}/briefing`)).json() as TaskBriefingResponse
    expect(brief).toMatchObject({ state: 'plain', reason: 'off', briefing: null })
  })

  it('every person’s task of the built-in templates names a view that fits it', () => {
    const dir = new URL('../src/workflow/templates/', import.meta.url)
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      const def = JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as WorkflowTemplateDef
      for (const t of def.steps.flatMap((s) => s.tasks)) {
        if (t.type === 'ai') {
          expect(t.view, `${f} ${t.key}`).toBeUndefined()
          continue
        }
        expect(t.view, `${f} ${t.key}`).toBeDefined()
        expect(viewMisfit(t, t.view!), `${f} ${t.key}`).toBeNull()
      }
    }
  })
})
