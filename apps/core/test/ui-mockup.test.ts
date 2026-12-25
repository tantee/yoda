import { AGENT_PRESETS, AGENT_RUN_BACKSTOP_MINUTES, UI_MOCKUP_RENDER_MINUTES, type Me } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentAttachArtifact } from '../src/agent-tasks/artifact-tools.js'
import { addArtifactComment, deleteArtifactComment, listArtifactComments, reviseMockup, revisionGoal, saveScreenSpec } from '../src/agent-tasks/mockups.js'
import { listPresets } from '../src/agent-tasks/presets.js'
import { agentHeartbeat, agentRelease, agentSubmit, claimAgentTask, getAgentContextPack, graceMinutes, TIMEOUT_GRACE_MINUTES } from '../src/agent-tasks/runs.js'
import { cancelAgentTask, createAgentTask, decideAgentTask, getAgentTask, runOnGateway } from '../src/agent-tasks/service.js'
import { queueWorkflowAgentTask } from '../src/agent-tasks/workflow.js'
import { listAttachments } from '../src/attachments/service.js'
import { agentRuns, agentTasks, attachments, knowledgeEntries, people, projectMembers, projects, runners, tasks, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// UI mockups (1.52): the preset, screenshots as files, comments per image, revision rounds with runner affinity, and
// the screen spec in knowledge.

let deps: AppDeps
let sa: Me
let pm: Me
let qc: Me
let projectId: string
let itemId: string

async function person(username: string): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runner(who: Me, name: string, version = '1.52.0'): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name, kind: 'dev-machine', ownerId: who.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id, version, lastSeenAt: new Date() })
    .returning()
  return { runner: r!, owner: who }
}

const row = async (id: string) => (await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const drain = () => (deps.jobs as InlineJobQueue).drain()
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')
const listed = async (rc: RunnerCtx) =>
  (await listAvailableTasks(deps, rc, { agent: { repos: [], tools: ['browser'] } })).map((t) => (t as { taskId: string }).taskId)

/** A round on a runner: two screenshots, the prototype and the note, then the result. */
async function runRound(id: string, rc: RunnerCtx): Promise<string> {
  const { runId } = await claimAgentTask(deps, rc, id)
  await agentAttachArtifact(deps, rc, { runId, fileName: 'list-desktop.png', title: 'รายการคำขอ (เดสก์ท็อป)', contentBase64: PNG })
  await agentAttachArtifact(deps, rc, { runId, fileName: 'list-phone.png', title: 'รายการคำขอ (มือถือ)', contentBase64: PNG })
  await agentAttachArtifact(deps, rc, { runId, fileName: 'prototype.zip', contentBase64: Buffer.from('PK\u0005\u0006' + '\u0000'.repeat(18)).toString('base64') })
  await agentAttachArtifact(deps, rc, { runId, fileName: 'design-note.md', content: '# บันทึกการออกแบบ\n\nหน้ารายการคำขอ: ช่องค้นหา HN (ตัวอย่าง 0000001)' })
  await agentSubmit(deps, rc, { runId, text: 'ออกแบบ 1 หน้าจอ\n<!--yoda-result {"summary":"หน้ารายการคำขอ","confidence":"high"}-->' })
  return runId
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  sa = await person('sa')
  pm = await person('pm')
  qc = await person('qc')
  const [p] = await db.insert(projects).values({ name: 'Ward', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: sa.id, roles: ['SA'] },
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: qc.id, roles: ['QC'] },
  ])
  const templateId = (await latestTemplate(db, 'new-feature'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Bed request page', ownerId: sa.id, currentStepKey: 'sa' }).returning()
  itemId = w!.id
})

afterEach(async () => {
  await drain()
})

describe('the ui-mockup preset', () => {
  it('is offered to DEV, SA and PM (and workflow steps), not to other roles; reads the repos without writing; needs a browser runner', async () => {
    expect(AGENT_PRESETS['ui-mockup']).toMatchObject({ repos: true, exec: false, outputs: ['report', 'artifact'], needs: ['browser'], formats: ['png', 'zip', 'md', 'webm'] })
    expect(AGENT_PRESETS['ui-mockup'].instructions).toMatch(/Synthetic data only/)
    expect(AGENT_PRESETS['ui-mockup'].instructions).toMatch(/Thai first/)
    const keys = async (me: Me) => (await listPresets(deps.db, me, projectId)).map((p) => p.key)
    expect(await keys(sa)).toContain('ui-mockup')
    expect(await keys(pm)).toContain('ui-mockup')
    expect(await keys(qc)).not.toContain('ui-mockup')
    expect(await keys(qc)).toContain('explore')
    await expect(createAgentTask(deps, qc, itemId, { presetKey: 'ui-mockup', goal: 'Design the bed request page' })).rejects.toMatchObject({ statusCode: 403 })
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'Design the bed request page' })
    expect(await row(id)).toMatchObject({ route: 'runner', artifactFormat: 'png', needs: ['browser'], outputs: ['report', 'artifact'], writeRepoId: null, round: 1 })
    // Screenshots are the runner's work: never moved to the built-in AI.
    await expect(runOnGateway(deps, sa, id)).rejects.toMatchObject({ body: { reason: 'not_reroutable' } })
  })

  it('waits for a 1.52 runner with the browser tag; the pack tells the runner it is a mockup', async () => {
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'Design the bed request page' })
    const old = await runner(pm, 'old', '1.47.0')
    const now = await runner(pm, 'new')
    expect(await listed(old)).toEqual([])
    expect((await listAvailableTasks(deps, now, { agent: { repos: [], tools: [] } })).length).toBe(0)
    expect(await listed(now)).toEqual([id])
    await expect(claimAgentTask(deps, old, id)).rejects.toMatchObject({ statusCode: 409 })
    const { runId } = await claimAgentTask(deps, now, id)
    const pack = await getAgentContextPack(deps as never, now, runId)
    expect(pack.agent.mockup).toEqual({ taskId: id, round: 1, revisionOf: null })
    expect(pack.text).toMatch(/Synthetic data only/)
  })
})

describe('the gallery, comments and revision rounds', () => {
  it('screenshots are drafts; reviewers comment per image; "revise" sends the comments to the same runner first, as round 2', async () => {
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
    const home = await runner(pm, 'home')
    const away = await runner(pm, 'away')
    await runRound(id, home)
    const view = await getAgentTask(deps.db, sa, id)
    expect(view.artifacts.map((a) => [a.fileName, a.format, a.draft])).toEqual([
      ['list-desktop.png', 'png', true],
      ['list-phone.png', 'png', true],
      ['prototype.zip', 'zip', true],
      ['design-note.md', 'md', true],
    ])
    const [desktop, phone] = view.artifacts
    // Anyone on the project comments; only the comment's author removes it.
    const c1 = await addArtifactComment(deps, qc, id, { attachmentId: desktop!.id, body: 'ปุ่ม "ขอเตียง" ควรอยู่มุมขวาบน' })
    await addArtifactComment(deps, pm, id, { attachmentId: phone!.id, body: 'มือถือ: ตารางล้นจอ ใช้การ์ดแทน' })
    const extra = await addArtifactComment(deps, pm, id, { attachmentId: phone!.id, body: 'ลบได้' })
    await expect(deleteArtifactComment(deps, qc, extra.id)).rejects.toMatchObject({ statusCode: 403 })
    await deleteArtifactComment(deps, pm, extra.id)
    const other = await createAgentTask(deps, sa, itemId, { presetKey: 'explore', goal: 'Where is the ward list' })
    await expect(addArtifactComment(deps, qc, other, { attachmentId: desktop!.id, body: 'x' })).rejects.toMatchObject({ statusCode: 409 })
    expect((await listArtifactComments(deps.db, sa, id)).map((c) => [c.authorName, c.addressedBy])).toEqual([
      ['qc', null],
      ['pm', null],
    ])
    expect((await getAgentTask(deps.db, sa, id)).commentCount).toBe(2)

    // Only those who may decide it send it back.
    await expect(reviseMockup(deps, qc, id, {})).rejects.toMatchObject({ statusCode: 403 })
    const r2 = await reviseMockup(deps, sa, id, { note: 'ใช้สีตามธีมของระบบ' })
    const round2 = await row(r2)
    expect(round2).toMatchObject({ revisionOf: id, round: 2, presetKey: 'ui-mockup', state: 'queued', taskId: null, workItemId: itemId, homeRunnerId: home.runner.id })
    expect(round2.goal).toContain('ออกแบบหน้าขอเตียง')
    expect(round2.goal).toContain('รอบแก้ไขที่ 2')
    expect(round2.goal).toContain('qc: ปุ่ม "ขอเตียง" ควรอยู่มุมขวาบน')
    expect(round2.goal).toContain('ใช้สีตามธีมของระบบ')
    // The earlier prototype and note are its inputs; the earlier round stays shown (submitted) while round 2 runs,
    // and waits for it: it is not kept, discarded or revised meanwhile.
    const inputs = await deps.db.select({ fileName: attachments.fileName }).from(attachments).where(eq(attachments.agentTaskId, id))
    expect((await getAgentTask(deps.db, sa, r2)).attachments.map((a) => a.fileName).sort()).toEqual(['design-note.md', 'prototype.zip'])
    expect(inputs).toHaveLength(4)
    expect(await row(id)).toMatchObject({ state: 'submitted', reason: null })
    expect(await getAgentTask(deps.db, sa, id)).toMatchObject({ state: 'submitted', revisionInProgress: true })
    expect((await listArtifactComments(deps.db, sa, id)).every((c) => c.addressedBy === r2)).toBe(true)
    await expect(reviseMockup(deps, sa, id, { note: 'again' })).rejects.toMatchObject({ body: { reason: 'revision_in_progress' } })
    await expect(decideAgentTask(deps, sa, id, 'accept')).rejects.toMatchObject({ body: { reason: 'revision_in_progress' } })
    await expect(decideAgentTask(deps, sa, id, 'discard')).rejects.toMatchObject({ body: { reason: 'revision_in_progress' } })

    // Affinity: the home runner gets it; another runner waits while the window lasts.
    expect(await listed(away)).toEqual([])
    await expect(claimAgentTask(deps, away, r2)).rejects.toMatchObject({ body: { reason: 'waiting_for_home_runner' } })
    expect(await listed(home)).toEqual([r2])
    const { runId } = await claimAgentTask(deps, home, r2)
    const pack = await getAgentContextPack(deps as never, home, runId)
    expect(pack.agent.mockup).toEqual({ taskId: r2, round: 2, revisionOf: id })
    await agentAttachArtifact(deps, home, { runId, fileName: 'list-desktop.png', contentBase64: PNG })
    await agentSubmit(deps, home, { runId, text: 'แก้แล้ว\n<!--yoda-result {"summary":"แก้ตามคอมเมนต์","confidence":"high"}-->' })
    // Round 2 handed back: only now is round 1 set aside (its files still drafts until the chain settles).
    expect(await row(id)).toMatchObject({ state: 'discarded', reason: 'revised' })
    expect(await deps.db.select().from(attachments).where(eq(attachments.agentTaskId, id))).toHaveLength(4)

    // Keeping the last round settles the chain: its files are kept, the earlier round's drafts go.
    await decideAgentTask(deps, sa, r2, 'accept')
    expect((await listAttachments(deps.db, projectId, { workItemId: itemId })).map((f) => f.fileName)).toEqual(['list-desktop.png'])
    expect(await deps.db.select().from(attachments).where(eq(attachments.agentTaskId, id))).toEqual([])
  })

  it('without a comment or a note there is nothing to revise; after the window any runner takes the round', async () => {
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
    const home = await runner(pm, 'home')
    const away = await runner(pm, 'away')
    await runRound(id, home)
    await expect(reviseMockup(deps, sa, id, {})).rejects.toMatchObject({ body: { reason: 'nothing_to_revise' } })
    const r2 = await reviseMockup(deps, pm, id, { note: 'เพิ่มหน้ายืนยัน' })
    await deps.db.update(agentTasks).set({ homeUntil: new Date(Date.now() - 1000) }).where(eq(agentTasks.id, r2))
    expect(await listed(away)).toEqual([r2])
  })

  it('a kept mockup is saved once to the project knowledge as the screen spec', async () => {
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
    await runRound(id, await runner(pm, 'home'))
    await expect(saveScreenSpec(deps, sa, id)).rejects.toMatchObject({ body: { reason: 'not_kept' } })
    await decideAgentTask(deps, sa, id, 'accept')
    const entryId = await saveScreenSpec(deps, sa, id)
    const [e] = await deps.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, entryId))
    // As the runner's own knowledge: an AI draft on the work item, for people to confirm.
    expect(e).toMatchObject({ type: 'document', scope: 'work_item', projectId, workItemId: itemId, status: 'draft', sourceKind: 'ai', noAi: false, title: 'สเปกหน้าจอ: หน้ารายการคำขอ' })
    expect(e!.body).toContain('บันทึกการออกแบบ')
    expect(e!.body).toContain('รายการคำขอ (มือถือ)')
    expect(e!.body).toContain('prototype.zip')
    await expect(saveScreenSpec(deps, sa, id)).rejects.toMatchObject({ body: { reason: 'spec_already_saved' } })
  })

  it('a screen spec from a "do not send to AI" file stays out of the AI', async () => {
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
    await runRound(id, await runner(pm, 'home'))
    await decideAgentTask(deps, sa, id, 'accept')
    await deps.db.update(attachments).set({ noAi: true }).where(eq(attachments.agentTaskId, id))
    const [e] = await deps.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, await saveScreenSpec(deps, sa, id)))
    expect(e).toMatchObject({ noAi: true, status: 'draft' })
  })
})

describe('a revision round that does not hand back (M3)', () => {
  it('cancelled: the earlier round stays shown, its comments are open again, and it can be revised again or kept', async () => {
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
    const home = await runner(pm, 'home')
    await runRound(id, home)
    const [desktop] = (await getAgentTask(deps.db, sa, id)).artifacts
    await addArtifactComment(deps, qc, id, { attachmentId: desktop!.id, body: 'ปุ่มเล็กไป' })
    const r2 = await reviseMockup(deps, sa, id, {})
    await cancelAgentTask(deps, sa, r2)
    expect(await row(r2)).toMatchObject({ state: 'cancelled' })
    expect(await getAgentTask(deps.db, sa, id)).toMatchObject({ state: 'submitted', revisionInProgress: false })
    expect((await listArtifactComments(deps.db, sa, id)).map((c) => c.addressedBy)).toEqual([null])
    // Revised again (the same comment goes), then that round fails on the runner: still the earlier round.
    const r3 = await reviseMockup(deps, sa, id, {})
    expect(await row(r3)).toMatchObject({ round: 2, revisionOf: id })
    const { runId } = await claimAgentTask(deps, home, r3)
    for (let i = 0; i < 3; i++) {
      await agentRelease(deps, home, { runId: i ? (await claimAgentTask(deps, home, r3)).runId : runId, reason: 'renderer crashed', failed: true })
    }
    expect(await row(r3)).toMatchObject({ state: 'failed' })
    expect(await row(id)).toMatchObject({ state: 'submitted' })
    expect((await listArtifactComments(deps.db, sa, id)).map((c) => c.addressedBy)).toEqual([null])
    // Kept: its own files are kept; nothing of the failed rounds is left behind.
    await decideAgentTask(deps, sa, id, 'accept')
    expect((await listAttachments(deps.db, projectId, { workItemId: itemId })).map((f) => f.fileName).sort()).toEqual(['design-note.md', 'list-desktop.png', 'list-phone.png', 'prototype.zip'])
    expect(await deps.db.select().from(attachments).where(eq(attachments.draft, true))).toEqual([])
  })

  it("a workflow step's round: a cancelled revision leaves the step waiting on the earlier round, which then completes it", async () => {
    const home = await runner(pm, 'home')
    const [t] = await deps.db
      .insert(tasks)
      .values({ workItemId: itemId, projectId, stepKey: 'sa', attempt: 1, templateTaskKey: 'draft-design', type: 'ai', role: 'SA', executor: 'ai', state: 'open' })
      .returning()
    await runWork(deps, { id: null, kind: 'system' } as never, async (ctx) =>
      queueWorkflowAgentTask(ctx, {
        taskId: t!.id,
        workItemId: itemId,
        projectId,
        feedback: null,
        task: { key: 'draft-design', type: 'ai', role: 'SA', title: { th: 'ร่าง', en: 'Draft' }, instructions: { th: 'ร่าง', en: 'Draft' }, dependsOn: [], capability: 'agent', agent: { preset: 'ui-mockup', goal: { th: 'ออกแบบหน้าจอ', en: 'Design the screens' }, web: true } },
      }),
    )
    const [a] = await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, t!.id))
    await runRound(a!.id, home)
    const before = (await deps.db.select().from(tasks).where(eq(tasks.id, t!.id)))[0]!
    const r2 = await reviseMockup(deps, pm, a!.id, { note: 'ใช้การ์ดบนมือถือ' })
    expect(await row(r2)).toMatchObject({ origin: 'workflow', taskId: t!.id })
    await cancelAgentTask(deps, pm, r2)
    const after = (await deps.db.select().from(tasks).where(eq(tasks.id, t!.id)))[0]!
    expect(after).toEqual(before)
    expect(await row(a!.id)).toMatchObject({ state: 'submitted' })
  })
})

describe('the render time (M1)', () => {
  it('a UI mockup run is not timed out while the runner may still be rendering (its grace adds the render time)', async () => {
    expect(graceMinutes({ presetKey: 'ui-mockup' })).toBe(TIMEOUT_GRACE_MINUTES + UI_MOCKUP_RENDER_MINUTES)
    expect(graceMinutes({ presetKey: 'explore' })).toBe(TIMEOUT_GRACE_MINUTES)
    const start = new Date()
    let clock = start
    const d = { ...deps, now: () => clock }
    const id = await createAgentTask(deps, sa, itemId, { presetKey: 'ui-mockup', goal: 'ออกแบบหน้าขอเตียง' })
    const rc = await runner(pm, 'home')
    await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: null }).where(eq(projects.id, projectId))
    const { runId } = await claimAgentTask(d, rc, id)
    const limit = AGENT_RUN_BACKSTOP_MINUTES + TIMEOUT_GRACE_MINUTES + UI_MOCKUP_RENDER_MINUTES
    const at = async (minutes: number) => {
      clock = new Date(start.getTime() + minutes * 60_000)
      await deps.db.update(agentRuns).set({ leaseExpiresAt: new Date(clock.getTime() + 60_000), holdUntil: new Date(clock.getTime() + 60_000) }).where(eq(agentRuns.id, runId))
    }
    // Rendering after the agent's time and the usual grace: the run goes on.
    await at(limit - 1)
    await agentHeartbeat(d, rc, runId)
    expect(await row(id)).toMatchObject({ state: 'running' })
    await at(limit + 1)
    await expect(agentHeartbeat(d, rc, runId)).rejects.toMatchObject({ statusCode: 409 })
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'timeout' })
  })
})

describe('the design step', () => {
  it('new-feature and software-change offer the UI mockup on "draft the design"', async () => {
    for (const key of ['new-feature', 'software-change']) {
      const t = (await latestTemplate(deps.db, key))!.definition
      const draft = t.steps.find((s) => s.key === 'sa')!.tasks.find((x) => x.key === 'draft-design')!
      expect(draft.uiMockup).toBe(true)
    }
  })

  it('a workflow step configured as a ui-mockup agent step queues it, even with no repository linked', async () => {
    await runner(pm, 'home')
    const [t] = await deps.db
      .insert(tasks)
      .values({ workItemId: itemId, projectId, stepKey: 'sa', attempt: 1, templateTaskKey: 'draft-design', type: 'ai', role: 'SA', executor: 'ai', state: 'open' })
      .returning()
    await runWork(deps, { id: null, kind: 'system' } as never, async (ctx) =>
      queueWorkflowAgentTask(ctx, {
        taskId: t!.id,
        workItemId: itemId,
        projectId,
        feedback: null,
        task: { key: 'draft-design', type: 'ai', role: 'SA', title: { th: 'ร่าง', en: 'Draft' }, instructions: { th: 'ร่าง', en: 'Draft' }, dependsOn: [], capability: 'agent', agent: { preset: 'ui-mockup', goal: { th: 'ออกแบบหน้าจอ', en: 'Design the screens' }, web: true } },
      }),
    )
    const [a] = await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, t!.id))
    expect(a).toMatchObject({ presetKey: 'ui-mockup', origin: 'workflow', route: 'runner', repoIds: [], needs: ['browser'] })
  })
})

describe('revisionGoal', () => {
  it('quotes the comments per file under the first goal', () => {
    const g = revisionGoal('ออกแบบหน้าขอเตียง', 3, [{ file: 'รายการ (มือถือ)', body: 'ตัวอักษร\nเล็กไป', author: 'qc' }], undefined)
    expect(g).toBe('ออกแบบหน้าขอเตียง\n\n## รอบแก้ไขที่ 3 (แก้ตามคอมเมนต์ / revise from the comments)\n\nChange the mockup as the reviewers ask below; keep everything they did not comment on. Hand back every screen again (the runner captures them all).\n\n### รายการ (มือถือ)\n- qc: ตัวอักษร เล็กไป')
  })
})
