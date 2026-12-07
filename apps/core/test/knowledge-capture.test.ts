import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { checkWorkflow, type Me, type TaskResult, type WorkflowTemplateDef, workflowProblems } from '@yoda/shared'
import { and, desc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import type { AppDeps } from '../src/app.js'
import type { Db } from '../src/db/client.js'
import {
  agentTasks,
  attachments,
  knowledgeCaptures,
  knowledgeEntries,
  people,
  projectMembers,
  projects,
  proposals,
  tasks,
  workItems,
} from '../src/db/schema.js'
import { LiveBus } from '../src/live/bus.js'
import { createDiscussion, decideDiscussion } from '../src/discussions/service.js'
import { CAPTURE_DAILY_CALLS, captureKnowledge, captureOnMerge, confirmCapture, dropCapture, listCaptures, queueCapture } from '../src/knowledge/capture.js'
import { confirmEntry, proposeVersion } from '../src/knowledge/service.js'
import { decideProposal } from '../src/proposals/service.js'
import { runWork } from '../src/work/context.js'
import { assignTask, createWorkItem, sendBackWorkItem, submitTask } from '../src/work/engine.js'
import { latestTemplate, seedTemplates } from '../src/workflow/seed.js'
import { mockModels, resetDb, testConfig, testDb, testDeps } from './helpers.js'
import { textStream } from './ai-mocks.js'

/** A small workflow: a spec step whose sign-off captures requirements, a review step that may send back. */
const SPEC_FLOW: WorkflowTemplateDef = {
  key: 'capture-test',
  name: { th: 'ทดสอบ', en: 'Capture test' },
  weight: 2,
  policyTags: [],
  steps: [
    { key: 'intake', name: { th: 'รับเรื่อง', en: 'Intake' }, tasks: [{ key: 'accept-intake', type: 'approval', role: 'PM', title: { th: 'รับ', en: 'Accept' }, instructions: { th: '-', en: '-' }, dependsOn: [] }] },
    {
      key: 'spec',
      name: { th: 'ความต้องการ', en: 'Spec' },
      tasks: [
        { key: 'write-spec', type: 'human', role: 'BA', title: { th: 'เขียนความต้องการ', en: 'Write the spec' }, instructions: { th: '-', en: '-' }, dependsOn: [] },
        { key: 'signoff', type: 'approval', role: 'BA', title: { th: 'ยืนยันขอบเขต', en: 'Sign off' }, instructions: { th: '-', en: '-' }, dependsOn: ['write-spec'], capture: 'requirements' },
      ],
    },
    {
      key: 'review',
      name: { th: 'ตรวจ', en: 'Review' },
      sendBackTo: ['spec'],
      tasks: [{ key: 'check', type: 'human', role: 'QC', title: { th: 'ตรวจ', en: 'Check' }, instructions: { th: '-', en: '-' }, dependsOn: [] }],
    },
    { key: 'close', name: { th: 'ปิด', en: 'Close' }, tasks: [{ key: 'close', type: 'approval', role: 'PM', title: { th: 'ปิด', en: 'Close' }, instructions: { th: '-', en: '-' }, dependsOn: [] }] },
  ],
}

let deps: AppDeps
let db: Db
let pm: Me
let ba: Me
let qc: Me
let outsider: Me
let projectId: string
/** The draft model's next answers (JSON objects), and the prompts it saw. */
let answers: unknown[]
let prompts: string[]

async function person(name: string, isAdmin = false): Promise<Me> {
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${name}-${Math.random()}`, username: name, displayName: name, isAdmin, lastSeenStaff: true }).returning()
  return { id: p!.id, username: name, displayName: name, email: null, isStaff: true, isAdmin }
}

const run = <T>(me: Me | null, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, me ? { id: me.id, kind: 'person' } : { id: null, kind: 'system' }, fn)

function draftModel() {
  return new MockLanguageModelV4({
    modelId: 'claude-opus-5-5',
    doStream: async (opts) => {
      prompts.push(JSON.stringify(opts.prompt))
      const next = answers.shift() ?? { drafts: [] }
      return { stream: textStream(JSON.stringify(next)) }
    },
  })
}

async function seedFlow(def: WorkflowTemplateDef = SPEC_FLOW): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'yoda-capture-'))
  writeFileSync(join(dir, `${def.key}.json`), JSON.stringify(def))
  await seedTemplates(db, dir)
}

async function latest(workItemId: string, key: string) {
  const [row] = await db.select().from(tasks).where(and(eq(tasks.workItemId, workItemId), eq(tasks.templateTaskKey, key))).orderBy(desc(tasks.attempt)).limit(1)
  return row!
}

async function complete(wi: string, key: string, me: Me, result: Partial<TaskResult> = {}): Promise<string> {
  const t = await latest(wi, key)
  if (t.assigneeId !== me.id) await run(pm, (ctx) => assignTask(ctx, pm, t.id, me.id))
  await run(me, (ctx) => submitTask(ctx, me, t.id, { text: '', attachmentIds: [], ...result }))
  const [pending] = await db.select({ id: proposals.id }).from(proposals).where(and(eq(proposals.workItemId, wi), eq(proposals.kind, 'step_advance'), eq(proposals.state, 'pending')))
  if (pending) await run(pm, (ctx) => decideProposal(ctx, pm, pending.id, { decision: 'accept' }))
  return t.id
}

async function newItem(over: Record<string, unknown> = {}): Promise<string> {
  return run(pm, (ctx) => createWorkItem(ctx, pm, projectId, { title: 'ระบบนัดหมายผู้ป่วย', description: 'จองคิวออนไลน์', templateKey: 'capture-test', priority: 'normal', ...over }))
}

/** An item whose spec was signed off: one queued requirements capture. */
async function signedOff(over: Record<string, unknown> = {}): Promise<string> {
  const wi = await newItem(over)
  await complete(wi, 'accept-intake', pm, { decision: 'approve' })
  await complete(wi, 'write-spec', ba, { text: 'ผู้ป่วยจองคิวได้ล่วงหน้า 30 วัน ยกเลิกได้ก่อน 24 ชั่วโมง' })
  await complete(wi, 'signoff', ba, { decision: 'approve' })
  return wi
}

const captures = (wi: string) => db.select().from(knowledgeCaptures).where(eq(knowledgeCaptures.workItemId, wi)).orderBy(knowledgeCaptures.createdAt)
const entry = async (id: string) => (await db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, id)))[0]!
const job = (wi: string) => captureKnowledge(deps as never, { id: wi, attempt: 1, isFinalAttempt: true })

/** Confirms a capture and returns the confirmed entry (fails the test when the confirm was blocked). */
async function confirmed(me: Me, captureId: string, edits?: { title?: string; body?: string }): Promise<string> {
  const out = await run(me, (ctx) => confirmCapture(ctx, me, captureId, edits))
  if ('blocked' in out) throw new Error(`blocked: ${out.blocked}`)
  return out.entryId
}

async function confirmedEntry(title: string, body: string, sources: unknown[] = []): Promise<string> {
  const [e] = await db
    .insert(knowledgeEntries)
    .values({ lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId, type: 'document', title, body, status: 'confirmed', sourceKind: 'person', createdBy: pm.id, sources: sources as never })
    .returning()
  return e!.id
}

beforeEach(async () => {
  db = await testDb()
  await resetDb(db)
  answers = []
  prompts = []
  const config = testConfig()
  const base = await testDeps()
  deps = { ...base, ai: new AiGateway({ db, bus: new LiveBus(), models: mockModels({ draft: draftModel() }), config }) }
  await seedFlow()
  pm = await person('pm')
  ba = await person('ba')
  qc = await person('qc')
  outsider = await person('outsider')
  const [p] = await db.insert(projects).values({ name: 'OPD', autonomy: 'propose', createdBy: pm.id }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: ba.id, roles: ['BA'] },
    { projectId, personId: qc.id, roles: ['QC'] },
  ])
})

afterEach(async () => {
  await (deps.jobs as { drain?: () => Promise<void> }).drain?.()
})

describe('capture points', () => {
  it('a signed-off scope queues one requirements capture (once), cited to its task', async () => {
    const wi = await signedOff()
    const rows = await captures(wi)
    expect(rows).toHaveLength(1)
    const signoff = await latest(wi, 'signoff')
    expect(rows[0]).toMatchObject({ kind: 'requirements', state: 'queued', taskId: signoff.id, sourceRef: signoff.id })
    // The same trigger again is a no-op.
    expect(await run(null, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'requirements', sourceRef: signoff.id }))).toBe(false)
  })

  it('never queues in a no-AI project', async () => {
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    const wi = await signedOff()
    expect(await captures(wi)).toHaveLength(0)
  })

  it('send-backs and PM decisions with a reason become decision captures; captureDecisions: false turns them off', async () => {
    const wi = await signedOff()
    await run(qc, async (ctx) => {
      const t = await latest(wi, 'check')
      await assignTask(ctx, pm, t.id, qc.id)
    })
    await run(qc, (ctx) => sendBackWorkItem(ctx, qc, wi, { toStep: 'spec', reason: 'ขาดเงื่อนไขการยกเลิกนัด', redoBetween: false }))
    const decision = (await captures(wi)).find((c) => c.kind === 'decision')!
    expect(decision).toMatchObject({ sourceRef: 'sendback:review>spec:1', actorId: qc.id, material: { text: 'ขาดเงื่อนไขการยกเลิกนัด' } })

    await seedFlow({ ...SPEC_FLOW, key: 'capture-quiet', captureDecisions: false })
    const quiet = await run(pm, (ctx) => createWorkItem(ctx, pm, projectId, { title: 'อีกงาน', description: '', templateKey: 'capture-quiet', priority: 'normal' }))
    await complete(quiet, 'accept-intake', pm, { decision: 'approve' })
    await complete(quiet, 'write-spec', ba, { text: 'x' })
    await complete(quiet, 'signoff', ba, { decision: 'approve' })
    const t = await latest(quiet, 'check')
    await run(pm, (ctx) => assignTask(ctx, pm, t.id, qc.id))
    await run(qc, (ctx) => sendBackWorkItem(ctx, qc, quiet, { toStep: 'spec', reason: 'เหตุผล', redoBetween: false }))
    expect((await captures(quiet)).map((c) => c.kind)).toEqual(['requirements'])
  })

  it('a merged change of a workflow with capture: code queues a code capture with the commit', async () => {
    const wi = await run(pm, (ctx) => createWorkItem(ctx, pm, projectId, { title: 'แก้บั๊ก', description: '', templateKey: 'bug-fix', priority: 'normal' }))
    const [item] = await db.select().from(workItems).where(eq(workItems.id, wi))
    const mrId = crypto.randomUUID()
    await run(null, (ctx) => captureOnMerge(ctx, item!, { id: mrId, path: 'opd/booking', mergeCommitSha: 'abc123', mrIid: 7, url: 'https://git.example/opd/booking/-/merge_requests/7' }))
    expect((await captures(wi))[0]).toMatchObject({ kind: 'code', sourceRef: `mr:${mrId}`, material: { repo: 'opd/booking', commit: 'abc123' } })
    // A workflow with no code capture: nothing.
    const other = await newItem()
    const [row] = await db.select().from(workItems).where(eq(workItems.id, other))
    await run(null, (ctx) => captureOnMerge(ctx, row!, { id: crypto.randomUUID(), path: 'opd/booking', mergeCommitSha: 'abc', mrIid: 8, url: 'u' }))
    expect(await captures(other)).toHaveLength(0)
  })
})

describe('the capture job', () => {
  it('drafts a new project entry citing the work item and task, from the step’s accepted work', async () => {
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [{ captureIds: [c!.id], action: 'create', targetId: null, title: 'ความต้องการ: การจองคิวออนไลน์', body: '- จองล่วงหน้าได้ 30 วัน', confidence: 'high', files: [] }] })
    await job(wi)
    expect(prompts[0]).toContain('ล่วงหน้า 30 วัน')
    const [after] = await captures(wi)
    expect(after).toMatchObject({ state: 'drafted', confidence: 'high', targetId: null })
    const e = await entry(after!.entryId!)
    expect(e).toMatchObject({ scope: 'project', projectId, workItemId: null, type: 'document', status: 'draft', sourceKind: 'ai', title: 'ความต้องการ: การจองคิวออนไลน์' })
    expect(e.sources).toEqual([{ workItemId: wi, taskId: c!.taskId }])
  })

  it('merges into the existing entry on the same topic as a proposed new version, shown with a diff target', async () => {
    const existing = await confirmedEntry('ระบบนัดหมายผู้ป่วย: ความต้องการ', 'จองล่วงหน้าได้ 14 วัน')
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [{ captureIds: [c!.id], action: 'update', targetId: existing, title: 'ระบบนัดหมายผู้ป่วย: ความต้องการ', body: 'จองล่วงหน้าได้ 30 วัน', confidence: 'medium', files: [] }] })
    await job(wi)
    expect(prompts[0]).toContain(existing)
    const [after] = await captures(wi)
    expect(after).toMatchObject({ state: 'drafted', targetId: existing })
    const draft = await entry(after!.entryId!)
    expect(draft).toMatchObject({ supersedesId: existing, status: 'draft' })
    const [view] = await listCaptures(db, ba, wi)
    expect(view).toMatchObject({ kind: 'requirements', state: 'drafted', canDecide: true, target: { id: existing, body: 'จองล่วงหน้าได้ 14 วัน' }, draft: { body: 'จองล่วงหน้าได้ 30 วัน' } })
    expect(view!.taskTitle?.th).toBe('ยืนยันขอบเขต')
  })

  it('an unknown target id makes a new entry, never a write to another entry', async () => {
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [{ captureIds: [c!.id], action: 'update', targetId: crypto.randomUUID(), title: 'ความต้องการ: x', body: 'y', confidence: 'high', files: [] }] })
    await job(wi)
    const e = await entry((await captures(wi))[0]!.entryId!)
    expect(e.supersedesId).toBeNull()
  })

  it('a later capture on the same topic updates the earlier waiting draft (a new draft version), not a duplicate', async () => {
    const wi = await signedOff()
    const [first] = await captures(wi)
    answers.push({ drafts: [{ captureIds: [first!.id], action: 'create', targetId: null, title: 'ความต้องการ: จองคิว', body: 'v1', confidence: 'medium', files: [] }] })
    await job(wi)
    const draft1 = (await captures(wi))[0]!.entryId!
    // A decision about the same feature arrives later.
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'decision', sourceRef: 'manual:1', material: { what: 'PM', text: 'ยกเลิกได้ก่อน 12 ชั่วโมง' } }))
    const second = (await captures(wi)).find((c) => c.kind === 'decision')!
    answers.push({ drafts: [{ captureIds: [second.id], action: 'update', targetId: draft1, title: 'ความต้องการ: จองคิว', body: 'v2', confidence: 'medium', files: [] }] })
    await job(wi)
    const rows = await captures(wi)
    const old = rows.find((c) => c.id === first!.id)!
    const now = rows.find((c) => c.id === second.id)!
    expect(old).toMatchObject({ state: 'skipped', reason: 'replaced' })
    const e = await entry(now.entryId!)
    expect(e).toMatchObject({ body: 'v2', version: 2, status: 'draft' })
    expect((await entry(draft1)).lineageId).toBe(e.lineageId)
  })

  it('batches several small captures of an item into one AI call', async () => {
    const wi = await signedOff()
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'decision', sourceRef: 'manual:a', material: { what: 'PM', text: 'ใช้ SMS แจ้งเตือน' } }))
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'decision', sourceRef: 'manual:b', material: { what: 'PM', text: 'ไม่รองรับการจองแทนผู้อื่น' } }))
    const rows = await captures(wi)
    const decisions = rows.filter((c) => c.kind === 'decision').map((c) => c.id)
    const req = rows.find((c) => c.kind === 'requirements')!
    answers.push({
      drafts: [
        { captureIds: [req.id], action: 'skip', targetId: null, title: '', body: '', confidence: 'high', files: [] },
        { captureIds: decisions, action: 'create', targetId: null, title: 'ข้อตัดสินใจ: การจองคิว', body: '- SMS\n- ไม่จองแทน', confidence: 'medium', files: [] },
      ],
    })
    await job(wi)
    expect(prompts).toHaveLength(1)
    const after = await captures(wi)
    expect(after.find((c) => c.id === req.id)).toMatchObject({ state: 'skipped', reason: 'nothing_new' })
    const ids = new Set(after.filter((c) => c.kind === 'decision').map((c) => c.entryId))
    expect(ids.size).toBe(1)
    expect((await entry([...ids][0]!)).type).toBe('decision')
  })

  it('auto projects confirm only high confidence with full sources; propose projects never', async () => {
    await db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))
    const wi = await signedOff()
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'decision', sourceRef: 'manual:x', material: { what: 'PM', text: 'เหตุผล' } }))
    const rows = await captures(wi)
    const req = rows.find((c) => c.kind === 'requirements')!
    const dec = rows.find((c) => c.kind === 'decision')!
    answers.push({
      drafts: [
        { captureIds: [req.id], action: 'create', targetId: null, title: 'ความต้องการ: a', body: 'a', confidence: 'high', files: [] },
        { captureIds: [dec.id], action: 'create', targetId: null, title: 'ข้อตัดสินใจ: b', body: 'b', confidence: 'medium', files: [] },
      ],
    })
    await job(wi)
    const after = await captures(wi)
    const auto = after.find((c) => c.id === req.id)!
    expect(auto.state).toBe('auto_confirmed')
    expect(await entry(auto.entryId!)).toMatchObject({ status: 'confirmed', checkedAt: null })
    expect(after.find((c) => c.id === dec.id)!.state).toBe('drafted')

    await db.update(projects).set({ autonomy: 'propose' }).where(eq(projects.id, projectId))
    const wi2 = await signedOff({ title: 'งานสอง' })
    const [c2] = await captures(wi2)
    answers.push({ drafts: [{ captureIds: [c2!.id], action: 'create', targetId: null, title: 'ความต้องการ: c', body: 'c', confidence: 'high', files: [] }] })
    await job(wi2)
    expect((await captures(wi2))[0]!.state).toBe('drafted')
  })

  it('skips sensitive items, no model, and refusals (no budget) with a reason', async () => {
    // A data request needs the patient-data floor: never project knowledge.
    const wi = await signedOff()
    await db.update(workItems).set({ requestType: 'data' }).where(eq(workItems.id, wi))
    await job(wi)
    expect((await captures(wi))[0]).toMatchObject({ state: 'skipped', reason: 'sensitive' })
    expect(prompts).toHaveLength(0)

    const wi2 = await signedOff({ title: 'งานสอง' })
    await db.update(projects).set({ aiBudgetUsd: '0' }).where(eq(projects.id, projectId))
    await job(wi2)
    expect((await captures(wi2))[0]).toMatchObject({ state: 'skipped', reason: 'budget' })

    await db.update(projects).set({ aiBudgetUsd: null }).where(eq(projects.id, projectId))
    const wi3 = await signedOff({ title: 'งานสาม' })
    deps = { ...deps, ai: new AiGateway({ db, bus: new LiveBus(), models: mockModels({ draft: null, ids: { draft: null, fast: 'anthropic:claude-haiku-5-5', embed: null } }), config: testConfig() }) }
    await job(wi3)
    expect((await captures(wi3))[0]).toMatchObject({ state: 'skipped', reason: 'ai_unavailable' })
  })

  it('code captures cite the changed files at the merged commit and send entries citing them to a refresh', async () => {
    const wi = await run(pm, (ctx) => createWorkItem(ctx, pm, projectId, { title: 'แก้คิว', description: '', templateKey: 'bug-fix', priority: 'normal' }))
    const cited = await confirmedEntry('โมดูลคิว', 'queue.ts จัดคิว', [{ repo: 'opd/booking', path: 'src/queue.ts' }])
    await db.update(knowledgeEntries).set({ dueAt: new Date(), dueReason: 'source_changed' }).where(eq(knowledgeEntries.id, cited))
    await run(null, (ctx) =>
      queueCapture(ctx, { projectId, workItemId: wi, kind: 'code', sourceRef: 'mr:1', material: { repo: 'opd/booking', commit: 'c0ffee', title: 'Fix queue', files: ['src/queue.ts', 'src/util.ts'] } }),
    )
    const [c] = await captures(wi)
    answers.push({ drafts: [{ captureIds: [c!.id], action: 'create', targetId: null, title: 'โมดูลและแนวทางโค้ด: คิว', body: 'ใช้ lock ต่อคิว', confidence: 'medium', files: [{ repo: 'opd/booking', path: 'src/queue.ts' }, { repo: 'opd/booking', path: 'src/elsewhere.ts' }] }] })
    await job(wi)
    const e = await entry((await captures(wi))[0]!.entryId!)
    expect(e.type).toBe('fact')
    expect(e.sources).toEqual([{ workItemId: wi }, { repo: 'opd/booking', path: 'src/queue.ts', commit: 'c0ffee' }])
    const [refresh] = await db.select().from(agentTasks).where(eq(agentTasks.projectId, projectId))
    expect(refresh).toMatchObject({ presetKey: 'refresh', origin: 'workflow', knowledgeIds: [cited] })
  })
})

describe('deciding captures', () => {
  async function drafted(action: 'create' | 'update' = 'create'): Promise<{ wi: string; captureId: string; existing: string | null }> {
    const existing = action === 'update' ? await confirmedEntry('ระบบนัดหมายผู้ป่วย', 'เดิม') : null
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [{ captureIds: [c!.id], action, targetId: existing, title: 'ระบบนัดหมายผู้ป่วย', body: 'ใหม่', confidence: 'medium', files: [] }] })
    await job(wi)
    return { wi, captureId: c!.id, existing }
  }

  it('the step’s people confirm with one click; others in the project may not', async () => {
    const { wi, captureId } = await drafted()
    await expect(run(qc, (ctx) => confirmCapture(ctx, qc, captureId))).rejects.toMatchObject({ statusCode: 403 })
    await expect(run(outsider, (ctx) => confirmCapture(ctx, outsider, captureId))).rejects.toMatchObject({ statusCode: 404 })
    const id = await confirmed(ba, captureId)
    expect(await entry(id)).toMatchObject({ status: 'confirmed', title: 'ระบบนัดหมายผู้ป่วย' })
    const [view] = await listCaptures(db, pm, wi)
    expect(view).toMatchObject({ state: 'confirmed', decidedByName: 'ba', canDecide: false })
    await expect(run(ba, (ctx) => confirmCapture(ctx, ba, captureId))).rejects.toMatchObject({ statusCode: 409 })
  })

  it('confirming a proposal with edits accepts it into the existing entry', async () => {
    const { captureId, existing } = await drafted('update')
    const id = await confirmed(pm, captureId, { body: 'แก้แล้ว' })
    const e = await entry(id)
    expect(e).toMatchObject({ lineageId: (await entry(existing!)).lineageId, version: 2, body: 'แก้แล้ว', status: 'confirmed' })
  })

  it('dropping a proposal keeps the current entry; dropping a new draft retires it', async () => {
    const a = await drafted('update')
    await run(ba, (ctx) => dropCapture(ctx, ba, a.captureId))
    expect((await db.select().from(knowledgeCaptures).where(eq(knowledgeCaptures.id, a.captureId)))[0]).toMatchObject({ state: 'dropped', decidedBy: ba.id })
    expect(await entry(a.existing!)).toMatchObject({ supersededAt: null, body: 'เดิม' })

    const b = await drafted('create')
    const draftId = (await db.select().from(knowledgeCaptures).where(eq(knowledgeCaptures.id, b.captureId)))[0]!.entryId!
    await run(pm, (ctx) => dropCapture(ctx, pm, b.captureId))
    expect((await entry(draftId)).supersededAt).not.toBeNull()
  })

  it('a draft confirmed on the knowledge page settles its capture', async () => {
    const { captureId } = await drafted()
    const draftId = (await db.select().from(knowledgeCaptures).where(eq(knowledgeCaptures.id, captureId)))[0]!.entryId!
    const id = await run(pm, (ctx) => confirmEntry(ctx, pm, draftId))
    expect((await db.select().from(knowledgeCaptures).where(eq(knowledgeCaptures.id, captureId)))[0]).toMatchObject({ state: 'confirmed', entryId: id, decidedBy: pm.id })
  })

  it('a discussion decided on the item becomes the topic\'s decision record capture (1.58), not a work item capture', async () => {
    const wi = await newItem()
    const id = await run(pm, (ctx) => createDiscussion(ctx, pm, { projectId, workItemId: wi, question: 'ใช้ SMS หรือ LINE?', details: '', priority: 'normal', options: [], requestBrief: false }))
    await run(pm, (ctx) => decideDiscussion(ctx, pm, id, { decision: 'ใช้ LINE' }))
    expect((await captures(wi)).find((c) => c.kind === 'decision')).toBeUndefined()
    const [topic] = await db.select().from(knowledgeCaptures).where(eq(knowledgeCaptures.discussionId, id))
    expect(topic).toMatchObject({ kind: 'decision', workItemId: null, actorId: pm.id })
  })
})

describe('review guard rails', () => {
  const create = (id: string, over: Record<string, unknown> = {}) => ({ captureIds: [id], action: 'create', targetId: null, title: 'ความต้องการ: จองคิว', body: 'จองล่วงหน้า 30 วัน', confidence: 'high', files: [], ...over })
  const auto = () => db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))

  it('auto projects never auto-confirm a new version of a confirmed entry, even at high confidence', async () => {
    await auto()
    const existing = await confirmedEntry('ระบบนัดหมายผู้ป่วย: ความต้องการ', 'จองล่วงหน้าได้ 14 วัน')
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [create(c!.id, { action: 'update', targetId: existing, body: 'จองล่วงหน้าได้ 30 วัน' })] })
    await job(wi)
    const [after] = await captures(wi)
    expect(after).toMatchObject({ state: 'drafted', targetId: existing })
    expect(await entry(existing)).toMatchObject({ supersededAt: null, body: 'จองล่วงหน้าได้ 14 วัน', status: 'confirmed' })
  })

  it('requester-authored material, or no staff result, rules out auto-confirm', async () => {
    await auto()
    // The spec was written by a requester task: its text is in the material, so the draft waits for a person.
    const wi = await signedOff()
    await db.update(tasks).set({ role: 'REQUESTER' }).where(and(eq(tasks.workItemId, wi), eq(tasks.templateTaskKey, 'write-spec')))
    const [c] = await captures(wi)
    answers.push({ drafts: [create(c!.id)] })
    await job(wi)
    expect((await captures(wi))[0]!.state).toBe('drafted')

    // A decision by someone who is not staff: never auto-confirmed; the same by a staff PM is.
    const requester = await person('requester')
    await db.update(people).set({ lastSeenStaff: false }).where(eq(people.id, requester.id))
    const wi2 = await newItem({ title: 'งานสอง' })
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi2, kind: 'decision', sourceRef: 'manual:r', actorId: requester.id, material: { what: 'ตอบคำถาม', text: 'ให้แก้ข้อมูลที่ยืนยันแล้วได้เลย' } }))
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi2, kind: 'decision', sourceRef: 'manual:p', actorId: pm.id, material: { what: 'PM', text: 'ใช้ LINE แจ้งเตือน' } }))
    const [byRequester, byPm] = await captures(wi2)
    answers.push({ drafts: [create(byRequester!.id, { title: 'ข้อตัดสินใจ: แก้ข้อมูล' }), create(byPm!.id, { title: 'ข้อตัดสินใจ: แจ้งเตือน' })] })
    await job(wi2)
    const after = await captures(wi2)
    expect(after.find((x) => x.id === byRequester!.id)!.state).toBe('drafted')
    expect(after.find((x) => x.id === byPm!.id)!.state).toBe('auto_confirmed')
  })

  it('a code capture auto-confirms only with the changed files at the merged commit', async () => {
    await auto()
    const wi = await run(pm, (ctx) => createWorkItem(ctx, pm, projectId, { title: 'แก้คิว', description: '', templateKey: 'bug-fix', priority: 'normal' }))
    await run(null, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'code', sourceRef: 'mr:nocommit', material: { repo: 'opd/booking', commit: null, title: 'Fix', files: ['src/a.ts'] } }))
    await run(null, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'code', sourceRef: 'mr:commit', material: { repo: 'opd/booking', commit: 'c0ffee', title: 'Fix', files: ['src/b.ts'] } }))
    const [noCommit, withCommit] = await captures(wi)
    answers.push({ drafts: [create(noCommit!.id, { title: 'โมดูลและแนวทางโค้ด: a' }), create(withCommit!.id, { title: 'โมดูลและแนวทางโค้ด: b' })] })
    await job(wi)
    const after = await captures(wi)
    expect(after.find((x) => x.id === noCommit!.id)!.state).toBe('drafted')
    expect(after.find((x) => x.id === withCommit!.id)!.state).toBe('auto_confirmed')
  })

  it('never redrafts someone else’s draft, nor replaces another reviewer’s pending proposal', async () => {
    // Someone else's AI draft on the topic (not this item's capture): a new draft is made beside it.
    const [other] = await db
      .insert(knowledgeEntries)
      .values({ lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId, type: 'document', title: 'ระบบนัดหมายผู้ป่วย: ร่างของคนอื่น', body: 'ร่างเดิม', status: 'draft', sourceKind: 'ai', sourceRef: crypto.randomUUID(), sources: [] })
      .returning()
    const existing = await confirmedEntry('ระบบนัดหมายผู้ป่วย: ความต้องการ', 'จองล่วงหน้าได้ 14 วัน')
    const wi = await signedOff()
    // A refresh run's proposal waiting on the confirmed entry (citing this item, so the capture sees it).
    const theirs = await run(null, (ctx) =>
      proposeVersion(ctx, null, { targetId: existing, projectId, title: 'ระบบนัดหมายผู้ป่วย: ความต้องการ', body: 'ข้อเสนอของ refresh', sourceRef: crypto.randomUUID(), sources: [{ workItemId: wi }] }),
    )
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'decision', sourceRef: 'manual:1', actorId: pm.id, material: { what: 'PM', text: 'ยกเลิกได้ก่อน 12 ชั่วโมง' } }))
    const [req, dec] = await captures(wi)
    answers.push({
      drafts: [
        create(req!.id, { action: 'update', targetId: other!.id, body: 'ของใหม่' }),
        create(dec!.id, { action: 'update', targetId: theirs, body: 'ข้อเสนอจากงาน', confidence: 'medium' }),
      ],
    })
    await job(wi)
    expect(await entry(other!.id)).toMatchObject({ supersededAt: null, body: 'ร่างเดิม', version: 1 })
    const after = await captures(wi)
    const newDraft = await entry(after.find((x) => x.id === req!.id)!.entryId!)
    expect(newDraft.lineageId).not.toBe(other!.lineageId)
    expect(newDraft.supersedesId).toBeNull()
    // Their proposal still waits; ours is a second proposal of the same entry.
    expect((await entry(theirs)).supersededAt).toBeNull()
    const ours = after.find((x) => x.id === dec!.id)!
    expect(ours).toMatchObject({ state: 'drafted', targetId: existing })
    expect(await entry(ours.entryId!)).toMatchObject({ supersedesId: existing, status: 'draft', body: 'ข้อเสนอจากงาน' })

    // This item's own later proposal of the entry replaces its earlier one, still never theirs.
    await run(pm, (ctx) => queueCapture(ctx, { projectId, workItemId: wi, kind: 'decision', sourceRef: 'manual:2', actorId: pm.id, material: { what: 'PM', text: 'ยกเลิกได้ก่อน 6 ชั่วโมง' } }))
    const next = (await captures(wi)).find((x) => x.sourceRef === 'manual:2')!
    answers.push({ drafts: [create(next.id, { action: 'update', targetId: existing, body: 'ข้อเสนอใหม่จากงาน', confidence: 'medium' })] })
    await job(wi)
    expect((await entry(ours.entryId!)).supersededAt).not.toBeNull()
    expect((await entry(theirs)).supersededAt).toBeNull()
  })

  it('confirming rechecks the project and the item: no-AI or sensitive now → nothing confirmed, the draft kept from AI', async () => {
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [create(c!.id, { confidence: 'medium' })] })
    await job(wi)
    const draftId = (await captures(wi))[0]!.entryId!
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    expect(await run(ba, (ctx) => confirmCapture(ctx, ba, c!.id))).toEqual({ blocked: 'no_ai' })
    expect((await captures(wi))[0]).toMatchObject({ state: 'skipped', reason: 'no_ai', decidedBy: ba.id })
    expect(await entry(draftId)).toMatchObject({ status: 'draft', noAi: true, supersededAt: null })

    await db.update(projects).set({ noAi: false }).where(eq(projects.id, projectId))
    const wi2 = await signedOff({ title: 'งานสอง' })
    const [c2] = await captures(wi2)
    answers.push({ drafts: [create(c2!.id, { confidence: 'medium' })] })
    await job(wi2)
    // The item became a data request (the patient-data floor) after the draft was written.
    await db.update(workItems).set({ requestType: 'data' }).where(eq(workItems.id, wi2))
    expect(await run(pm, (ctx) => confirmCapture(ctx, pm, c2!.id))).toEqual({ blocked: 'sensitive' })
    expect((await captures(wi2))[0]).toMatchObject({ state: 'skipped', reason: 'sensitive' })
  })

  it('an entry whose file is marked "do not send to AI" is never a candidate', async () => {
    const wi = await signedOff()
    const [file] = await db
      .insert(attachments)
      .values({ projectId, storageKey: `k-${crypto.randomUUID()}`, fileName: 'secret.pdf', contentType: 'application/pdf', sizeBytes: 1, noAi: true, uploadedBy: pm.id })
      .returning()
    const [cited] = await db
      .insert(knowledgeEntries)
      .values({ lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId, type: 'document', title: 'ไฟล์ลับ', body: 'เนื้อหาลับห้ามส่ง AI', status: 'confirmed', sourceKind: 'upload', attachmentId: file!.id, sources: [{ workItemId: wi }] as never })
      .returning()
    const [c] = await captures(wi)
    answers.push({ drafts: [create(c!.id, { confidence: 'medium' })] })
    await job(wi)
    expect(prompts[0]).not.toContain('เนื้อหาลับห้ามส่ง AI')
    expect(prompts[0]).not.toContain(cited!.id)
  })

  it('a project past its daily capture calls skips with daily_limit and calls no AI', async () => {
    const wi = await signedOff()
    const now = Date.now()
    await db.insert(knowledgeCaptures).values(
      Array.from({ length: CAPTURE_DAILY_CALLS }, (_, i) => ({ projectId, workItemId: wi, kind: 'decision', sourceRef: `old:${i}`, state: 'skipped', calledAt: new Date(now - i * 1000) })),
    )
    await job(wi)
    expect(prompts).toHaveLength(0)
    expect((await captures(wi)).find((x) => x.kind === 'requirements')).toMatchObject({ state: 'skipped', reason: 'daily_limit' })
  })

  it('every capture taken to the AI is stamped with the call time', async () => {
    const wi = await signedOff()
    const [c] = await captures(wi)
    answers.push({ drafts: [create(c!.id, { confidence: 'medium' })] })
    await job(wi)
    expect((await captures(wi))[0]!.calledAt).not.toBeNull()
  })
})

describe('workflow checks', () => {
  it('capture: code only on a code-change task, and no capture on ai tasks', () => {
    const bad: WorkflowTemplateDef = {
      ...SPEC_FLOW,
      steps: SPEC_FLOW.steps.map((s) =>
        s.key === 'spec'
          ? { ...s, tasks: [{ ...s.tasks[0]!, capture: 'code' as const }, s.tasks[1]!, { key: 'ai-draft', type: 'ai' as const, role: 'BA' as const, capability: 'draft-text' as const, title: { th: 'x', en: 'x' }, instructions: { th: 'x', en: 'x' }, dependsOn: [], capture: 'design' as const }] }
          : s,
      ),
    }
    const codes = workflowProblems(bad).map((p) => p.code)
    expect(codes).toContain('capture_code_not_code')
    expect(codes).toContain('capture_on_ai')
    expect(checkWorkflow(SPEC_FLOW, { lockedTags: [] }).filter((p) => p.severity === 'error')).toEqual([])
  })

  it('built-in workflows ship sensible capture points', async () => {
    const tasksOf = async (key: string) => (await latestTemplate(db, key))!.definition.steps.flatMap((s) => s.tasks.filter((t) => t.capture).map((t) => `${t.key}:${t.capture}`))
    expect(await tasksOf('new-feature')).toEqual(['signoff-scope:requirements', 'approve-design:design', 'implement:code', 'approve-release:tests'])
    expect(await tasksOf('software-change')).toEqual(['approve-requirements:requirements', 'approve-design:design', 'implement:code', 'approve-release:tests'])
    expect(await tasksOf('bug-fix')).toEqual(['implement:code', 'approve-release:tests'])
  })
})
