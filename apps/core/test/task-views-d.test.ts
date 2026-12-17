import type { FastifyInstance } from 'fastify'
import type { MyStats, Task, TaskKudosList, TaskTips, TaskWithContext, WorkflowTemplateDef, WorkItemDetail } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { knowledgeEntries, notifications, tasks, workflowTemplates } from '../src/db/schema.js'
import { badgesOf, monthKey, streakWeeks } from '../src/motivation/stats.js'
import { draftView, draftViewData } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, seedWorkflow193 } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/**
 * Task views phase D: ทำได้ดี from a reviewer, ขอบคุณทีม from the requester, the private progress panel (only ever the
 * caller's own), badges behind the admin switch, learning tips from knowledge the caller can read, and the drafter's
 * view fields (§7.3).
 */

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let rev: Who
let qc: Who
let nurse: Who
let projectId: string

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const active = async (itemId: string, key: string): Promise<Task> => (await detail(itemId)).tasks.filter((t) => t.templateTaskKey === key).at(-1)!
async function submit(itemId: string, key: string, who: Who, body: Record<string, unknown>) {
  const t = await active(itemId, key)
  if (t.assigneeId !== who.id && key !== 'accept-delivery') expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, body)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, itemId)
  return { task: t, done: res.json() as TaskWithContext }
}

const T = (th: string) => ({ th, en: th })
const task = (key: string, type: 'human' | 'review', role: string, extra: Record<string, unknown> = {}) => ({
  key,
  type,
  role,
  title: T(key),
  instructions: T(`ทำ ${key}`),
  dependsOn: [] as string[],
  ...extra,
})

/** quick-task with a person's code step and its review between intake and close. */
async function reviewWorkflow() {
  const db = await testDb()
  const base = (await latestTemplate(db, 'quick-task'))!
  const def = structuredClone(base.definition) as WorkflowTemplateDef
  const [intake, , close] = def.steps
  def.steps = [
    intake!,
    { key: 'dev', name: T('Dev'), tasks: [task('implement', 'human', 'DEV'), task('review-code', 'review', 'DEV', { view: 'code-review', dependsOn: ['implement'] })] },
    close!,
  ] as WorkflowTemplateDef['steps']
  await db.insert(workflowTemplates).values({ key: 'quick-task', version: base.version + 1, definition: def })
}

async function newItem(): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'นัดผ่าน LINE', templateKey: 'quick-task', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as WorkItemDetail).id
}

describe('task views phase D', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true, name: 'สมชาย' })
    rev = await login(app, 'rev', { staff: true, name: 'วิภา' })
    qc = await login(app, 'qc', { staff: true })
    nurse = await login(app, 'nurse1', { name: 'พยาบาลแก้ว' })
    projectId = ((await call(admin, 'POST', '/projects', { name: 'ระบบนัดหมาย' })).json() as { id: string }).id
    for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [rev, ['DEV']], [qc, ['QC']]] as [Who, string[]][]) {
      expect((await call(admin, 'PUT', `/projects/${projectId}/members/${who.id}`, { roles })).statusCode).toBe(200)
    }
    await reviewWorkflow()
  })
  afterEach(async () => {
    await app.close()
  })

  it('a reviewer’s ทำได้ดี reaches the person whose work it approves, seen only by them, the giver and the PM', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    const { task: impl } = await submit(id, 'implement', dev, { text: 'MR !1' })
    // A kudos needs a tag or a note, and only from the fixed tags.
    const review = await active(id, 'review-code')
    await call(pm, 'POST', `/tasks/${review.id}/assign`, { personId: rev.id })
    expect((await call(rev, 'POST', `/tasks/${review.id}/submit`, { text: '', decision: 'approve', kudos: { tags: [], note: ' ' } })).statusCode).toBe(400)
    expect((await call(rev, 'POST', `/tasks/${review.id}/submit`, { text: '', decision: 'approve', kudos: { tags: ['best-ever'] } })).statusCode).toBe(400)
    const { done } = await submit(id, 'review-code', rev, { text: '', decision: 'approve', kudos: { tags: ['clean-code', 'well-tested'], note: 'โค้ดอ่านง่าย' } })
    expect(JSON.stringify(done.result)).not.toContain('โค้ดอ่านง่าย')

    const seen = async (who: Who, taskId: string) => ((await call(who, 'GET', `/tasks/${taskId}/kudos`)).json() as TaskKudosList).kudos
    const [k] = await seen(dev, impl.id)
    expect(k).toMatchObject({ kind: 'kudos', taskId: impl.id, giver: { id: rev.id, displayName: 'วิภา' }, receiver: { id: dev.id }, tags: ['clean-code', 'well-tested'], note: 'โค้ดอ่านง่าย' })
    expect(await seen(rev, review.id)).toHaveLength(1)
    expect(await seen(pm, impl.id)).toHaveLength(1)
    // A member who is neither, and an admin, see nothing (not for reporting).
    expect(await seen(qc, impl.id)).toEqual([])
    expect(await seen(admin, impl.id)).toEqual([])

    const db = await testDb()
    const [n] = await db.select().from(notifications).where(and(eq(notifications.personId, dev.id), eq(notifications.kind, 'kudos')))
    expect(n).toMatchObject({ title: 'ทำได้ดี จาก วิภา', link: `/todo/${impl.id}` })

    // The requester thanks the team: everyone who did a task of the item, not themself.
    const { task: acc } = await submit(id, 'accept-delivery', nurse, { text: 'ขอบคุณครับ', decision: 'approve', kudos: { tags: ['helpful'], note: '' } })
    // The requester reads their own thanks with the receivers' names, never the team's internal task titles.
    const mine = await seen(nurse, acc.id)
    expect(mine.length).toBeGreaterThan(0)
    for (const x of mine) expect(x).toMatchObject({ kind: 'thanks', taskId: acc.id, taskTitle: { th: '', en: '' }, giver: { id: nurse.id } })
    expect(mine.map((x) => x.receiver.id)).toContain(dev.id)
    const thanks = (await seen(dev, impl.id)).filter((x) => x.kind === 'thanks')
    expect(thanks).toHaveLength(1)
    expect(thanks[0]!.giver.id).toBe(nurse.id)
    expect((await seen(rev, review.id)).map((x) => x.kind).sort()).toEqual(['kudos', 'thanks'])
  })

  it('a send-back carries no kudos, and nobody praises their own work', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    const { task: impl } = await submit(id, 'implement', rev, { text: 'MR !1' })
    // The task page says which inputs are the viewer's own, so it offers ทำได้ดี only for others' work.
    const review = await active(id, 'review-code')
    const byViewer = async (who: Who) => ((await call(who, 'GET', `/tasks/${review.id}`)).json() as { inputs: { templateTaskKey: string; byViewer: boolean }[] }).inputs.find((i) => i.templateTaskKey === 'implement')?.byViewer
    expect(await byViewer(rev)).toBe(true)
    expect(await byViewer(pm)).toBe(false)
    await submit(id, 'review-code', rev, { text: 'ดีมาก', decision: 'approve', kudos: { tags: ['quick'] } })
    expect(((await call(rev, 'GET', `/tasks/${impl.id}/kudos`)).json() as TaskKudosList).kudos).toEqual([])

    const id2 = await newItem()
    await submit(id2, 'accept-intake', pm, { text: '', decision: 'approve' })
    const { task: impl2 } = await submit(id2, 'implement', dev, { text: 'MR !2' })
    await submit(id2, 'review-code', rev, { text: 'แก้เทสต์', decision: 'changes', kudos: { tags: ['quick'] } })
    expect(((await call(dev, 'GET', `/tasks/${impl2.id}/kudos`)).json() as TaskKudosList).kudos).toEqual([])
  })

  it('serves stats only as the caller’s own, with badges only while the admin switch is on', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    await submit(id, 'implement', dev, { text: 'MR !1' })
    await submit(id, 'review-code', rev, { text: 'แก้', decision: 'changes' })
    await submit(id, 'implement', dev, { text: 'MR !1 แก้แล้ว' })
    await submit(id, 'review-code', rev, { text: '', decision: 'approve', kudos: { tags: ['clear'] } })

    const mine = (await call(dev, 'GET', '/me/stats')).json() as MyStats
    expect(mine.month).toMatchObject({ month: monthKey(new Date()), done: 2, firstTime: 1, kudos: 1 })
    expect(mine.months).toHaveLength(6)
    expect(mine.recent[0]).toMatchObject({ giver: { id: rev.id }, tags: ['clear'] })
    expect(mine.badges).toBeNull()
    expect(((await call(rev, 'GET', '/me/stats')).json() as MyStats).month).toMatchObject({ done: 1, firstTime: 1, kudos: 0 })
    // There is no route to anyone else's stats.
    for (const url of [`/people/${dev.id}/stats`, `/me/stats?personId=${dev.id}`, `/stats/${dev.id}`]) {
      const res = await call(pm, 'GET', url)
      expect(res.statusCode === 404 || ((res.json() as MyStats).recent ?? []).every((k) => k.receiver.id !== dev.id), url).toBe(true)
    }

    // The badges switch: admins only, off by default.
    expect(((await call(admin, 'GET', '/admin/ai-settings')).json() as { badges: boolean }).badges).toBe(false)
    expect((await call(pm, 'PATCH', '/admin/ai-settings', { badges: true })).statusCode).toBe(403)
    expect((await call(admin, 'PATCH', '/admin/ai-settings', { badges: true })).statusCode).toBe(200)
    const on = (await call(dev, 'GET', '/me/stats')).json() as MyStats
    expect(on.badges!.streakWeeks).toBe(1)
    expect(on.badges!.items.find((b) => b.key === 'first-kudos')!.earnedAt).not.toBeNull()
    expect(on.badges!.items.find((b) => b.key === 'first-pass-10')!.progress).toEqual({ n: 1, of: 10 })
  })

  it('offers tips from confirmed knowledge tagged for the view that the caller can read, staff only', async () => {
    const id = await newItem()
    await submit(id, 'accept-intake', pm, { text: '', decision: 'approve' })
    await submit(id, 'implement', dev, { text: 'MR !1' })
    const review = await active(id, 'review-code')
    const other = ((await call(admin, 'POST', '/projects', { name: 'อื่น' })).json() as { id: string }).id
    const db = await testDb()
    const entry = (title: string, body: string, extra: Partial<typeof knowledgeEntries.$inferInsert> = {}) => ({
      lineageId: crypto.randomUUID(),
      version: 1,
      scope: 'department',
      type: 'document',
      title,
      body,
      status: 'confirmed',
      sourceKind: 'person',
      ...extra,
    })
    await db.insert(knowledgeEntries).values([
      entry('แนวทางรีวิวโค้ดของฝ่าย #tip-code-review', 'ดูเทสต์ก่อน\nแล้วดู log'),
      entry('รีวิวโค้ดในโครงการ', '#tip-code-review ตรวจ HN ใน log', { scope: 'project', projectId }),
      entry('ของโครงการอื่น #tip-code-review', 'x', { scope: 'project', projectId: other }),
      entry('ร่าง #tip-code-review', 'x', { status: 'draft' }),
      entry('ของหน้าอื่น #tip-requirements', 'x'),
    ] as (typeof knowledgeEntries.$inferInsert)[])
    const tips = ((await call(rev, 'GET', `/tasks/${review.id}/tips`)).json() as TaskTips).tips
    expect(tips.map((t) => [t.title, t.department]).sort()).toEqual([
      ['รีวิวโค้ดในโครงการ', false],
      ['แนวทางรีวิวโค้ดของฝ่าย', true],
    ])
    expect(tips.find((t) => t.department)!.teaser).toBe('ดูเทสต์ก่อน')
    expect((await call(nurse, 'GET', `/tasks/${review.id}/tips`)).statusCode).toBe(403)
  })

  it('keeps a drafter’s view fields only when they are the view the task feeds and they validate', async () => {
    const db = await testDb()
    const def = (await latestTemplate(db, 'software-change'))!.definition as WorkflowTemplateDef
    expect(draftView(def, 'ba', 'draft-requirements')).toBe('requirements')
    expect(draftView(def, 'dev', 'draft-tests')).toBe('test-cases')
    expect(draftView(def, 'dev', 'implement')).toBeNull()
    const reqs = { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: 'r', want: 'w', so: '', ac: [{ id: 'AC-1.1', text: 'a' }] }], outOfScope: [], openQuestions: [] }
    expect(draftViewData(def, 'ba', 'draft-requirements', reqs)).toMatchObject({ view: 'requirements' })
    expect(draftViewData(def, 'ba', 'draft-requirements', { ...reqs, view: 'design' })).toBeUndefined()
    expect(draftViewData(def, 'ba', 'draft-requirements', { view: 'requirements', stories: 'x' })).toBeUndefined()
    expect(draftViewData(def, 'dev', 'implement', reqs)).toBeUndefined()
    const cases = { view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 'a' }, { id: 'tc-1', title: 'b' }] }
    const kept = draftViewData(def, 'dev', 'draft-tests', cases)
    expect(kept?.view === 'test-cases' && kept.cases.map((c) => c.title)).toEqual(['a'])
    // A task's stored result never carries a kudos field.
    expect(Object.keys(tasks)).not.toContain('kudos')
  })
})

describe('badges and streaks (pure)', () => {
  const at = (s: string) => new Date(s)
  it('counts weeks in a row from this week, or the last when nothing is done yet this week', () => {
    const now = at('2026-12-09T03:00:00Z') // Wednesday, Bangkok
    expect(streakWeeks([at('2026-12-08T03:00:00Z'), at('2026-12-01T03:00:00Z'), at('2026-11-24T03:00:00Z')], now)).toBe(3)
    expect(streakWeeks([at('2026-12-01T03:00:00Z'), at('2026-11-24T03:00:00Z')], now)).toBe(2)
    expect(streakWeeks([at('2026-11-24T03:00:00Z')], now)).toBe(0)
    // Sunday 23:30 Bangkok still counts for the week that ends then.
    expect(streakWeeks([at('2026-12-06T16:30:00Z')], now)).toBe(1)
  })
  it('earns craft badges from what was done, not how much', () => {
    const t = (iso: string, firstTime: boolean, data: unknown = null) => ({ acceptedAt: at(iso), firstTime, data: data as never })
    const req = { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: '', want: '', so: '', ac: [{ id: 'AC-1.1', text: 'x' }] }], outOfScope: [], openQuestions: [] }
    const verify = { view: 'verify', version: 1, cases: [{ id: 'TC-1', title: '', status: 'fail', note: '', evidence: [crypto.randomUUID()] }] }
    const b = badgesOf([t('2026-11-01T00:00:00Z', true), t('2026-11-02T00:00:00Z', false, req), t('2026-11-03T00:00:00Z', true, verify)], [])
    expect(b.map((x) => [x.key, x.earnedAt])).toEqual([
      ['first-criteria', '2026-11-02T00:00:00.000Z'],
      ['first-pass-10', null],
      ['first-kudos', null],
      ['evidence', '2026-11-03T00:00:00.000Z'],
    ])
    expect(b[1]!.progress).toEqual({ n: 2, of: 10 })
  })
})
