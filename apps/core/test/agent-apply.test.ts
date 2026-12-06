import { applyHold, splitAgentResult, type AgentResult, type Me } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { applyDueResults, applyResult, autoApplyAfterSubmit, closeApply, draftApply, getApplyView } from '../src/agent-tasks/apply.js'
import { agentBrief } from '../src/agent-tasks/runs.js'
import { createAgentTask, decideAgentTask, getAgentTask } from '../src/agent-tasks/service.js'
import { AiGateway } from '../src/ai/gateway.js'
import { agentTasks, discussionResponses, discussions, events, people, projectMembers, projectRepos, projects, proposals, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { meFromPerson } from '../src/runners/records.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { textStream } from './ai-mocks.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps & { now: () => Date }
let clock: Date
let ba: Me
let pm: Me
let dev: Me
let projectId: string
let itemId: string
let doTaskId: string
/** What the mocked model answers for the mapping (set per test; ids are known only after setup). */
let mapping: unknown

const START = new Date('2026-12-06T03:00:00Z')

async function person(username: string): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

const RESULT: AgentResult = { summary: 'Done: the export job now runs nightly.', report: '## Do the task\n\nThe export job was found in ops/cron; it runs nightly at 02:00.', confidence: 'high', evidence: [], patch: null, partial: null, decisions: [], missing: [] }

/** An agent task on the item, submitted with `result` (a runner route: nothing runs inline). */
async function submitted(result: AgentResult = RESULT, by: Me = ba): Promise<string> {
  const id = await createAgentTask(deps, by, itemId, { presetKey: 'explore', goal: 'Where does the nightly export run?' })
  await deps.db.update(agentTasks).set({ state: 'submitted', result }).where(eq(agentTasks.id, id))
  return id
}

const task = async (id: string) => (await deps.db.select().from(tasks).where(eq(tasks.id, id)))[0]!

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  clock = START
  const base = await testDeps()
  const models = mockModels({
    draft: new MockLanguageModelV4({ modelId: 'claude-opus-5-5', doStream: async () => ({ stream: textStream(JSON.stringify(mapping)) }) }),
  })
  deps = { ...base, ai: new AiGateway({ db, bus: base.bus, models, config: base.config }), now: () => clock }
  ba = await person('ba')
  pm = await person('pm')
  dev = await person('dev')
  const [p] = await db.insert(projects).values({ name: 'Ops', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: ba.id, roles: ['BA'] },
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
  ])
  const templateId = (await latestTemplate(db, 'quick-task'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Nightly export', description: 'Where does it run?', ownerId: pm.id, currentStepKey: 'do' }).returning()
  itemId = w!.id
  const [repo] = await db.insert(projectRepos).values({ projectId, externalId: 7, pathWithNamespace: 'ops/cron', webUrl: 'https://gitlab.example/ops/cron', defaultBranch: 'main' }).returning()
  await db.insert(workItemRepos).values({ workItemId: itemId, repoId: repo!.id })
  await db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'do', templateTaskKey: 'plan', attempt: 1, type: 'ai', role: 'BA', executor: 'ai', state: 'accepted', result: { text: 'Plan', attachmentIds: [] } })
  const [t] = await db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'do', templateTaskKey: 'do-task', attempt: 1, type: 'human', role: 'BA', executor: 'human', state: 'open', assigneeId: ba.id }).returning()
  doTaskId = t!.id
  mapping = { confidence: 'high', missing: [], results: [{ taskId: doTaskId, text: 'The export runs nightly at 02:00 from ops/cron.', fileIds: [] }], answers: [], sendBack: null, followUps: [] }
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('the result note', () => {
  it('reads "missing" from the runner\'s note', () => {
    const r = splitAgentResult('Report\n<!--yoda-result {"summary": "s", "confidence": "high", "missing": ["the server name", 3, ""]}-->')
    expect(r.missing).toEqual(['the server name'])
  })
})

describe('the brief knows the current step', () => {
  it('lists the open tasks, marks approvals as people\'s, and asks for "missing"', async () => {
    const id = await submitted()
    const [row] = await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id))
    const { text } = await agentBrief(deps, row!, { light: true })
    expect(text).toContain('## The current step: Do it')
    expect(text).toContain('### Open task: Do the task')
    expect(text).toContain('"missing"')
    expect(text).not.toContain('Open task: Draft how to do it')
  })
})

describe('draft and apply by a person', () => {
  it('maps the result onto the open task and applies it as the assignee would submit it', async () => {
    const id = await submitted()
    const draft = await draftApply(deps, ba, id)
    expect(draft).toMatchObject({ state: 'draft', source: 'ai', confidence: 'high', stepKey: 'do', actions: [{ kind: 'task_result', taskId: doTaskId }] })
    const view = await getApplyView(deps.db, ba, id)
    expect(view).toMatchObject({ step: { key: 'do' }, canDraft: true, stale: false })
    expect(view.tasks.find((t) => t.id === doTaskId)).toMatchObject({ mine: true, skip: null, currentText: '' })

    // Edited before applying: what the person keeps is what lands.
    await applyResult(deps, ba, id, { actions: [{ kind: 'task_result', taskId: doTaskId, text: 'Edited: nightly at 02:00.', attachmentIds: [] }] })
    expect(await task(doTaskId)).toMatchObject({ state: 'accepted', result: { text: 'Edited: nightly at 02:00.' } })
    const view2 = await getAgentTask(deps.db, ba, id)
    expect(view2).toMatchObject({ state: 'accepted', apply: { state: 'applied', appliedByName: 'ba', auto: false, actions: 1 } })
    const [accepted] = await deps.db.select().from(events).where(and(eq(events.taskId, doTaskId), eq(events.type, 'task.accepted')))
    expect(accepted).toMatchObject({ actorId: ba.id, reason: 'runner_result', payload: { agentTaskId: id } })
    const [applied] = await deps.db.select().from(events).where(eq(events.type, 'agent_task.applied'))
    expect(applied).toMatchObject({ actorId: ba.id, payload: { agentTaskId: id, auto: false, edited: true, actions: [{ kind: 'task_result', taskId: doTaskId }] } })
    await expect(applyResult(deps, ba, id, { actions: [{ kind: 'task_result', taskId: doTaskId, text: 'again', attachmentIds: [] }] })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'already_applied' } })
  })

  it('only the assignee applies a task result; others may draft but not apply it', async () => {
    const id = await submitted()
    await draftApply(deps, pm, id)
    expect((await getApplyView(deps.db, pm, id)).tasks.find((t) => t.id === doTaskId)?.mine).toBe(false)
    await expect(applyResult(deps, pm, id, { actions: [{ kind: 'task_result', taskId: doTaskId, text: 'x', attachmentIds: [] }] })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'not_assignee' } })
    // A member who neither asked nor holds a task of the step may not draft.
    await expect(draftApply(deps, dev, id)).rejects.toMatchObject({ statusCode: 403 })
    expect((await task(doTaskId)).state).toBe('open')
  })

  it('falls back to the report as the one open task\'s result when the AI cannot map it', async () => {
    mapping = 'not json'
    const id = await submitted()
    const draft = await draftApply(deps, ba, id)
    expect(draft).toMatchObject({ source: 'fallback', confidence: 'low', actions: [{ kind: 'task_result', taskId: doTaskId, text: RESULT.report }] })
  })

  it('never applies to an approval, a review or a requester\'s task', async () => {
    // The item's close step: an approval by the requester only.
    await deps.db.update(tasks).set({ state: 'accepted' }).where(eq(tasks.id, doTaskId))
    await deps.db.update(workItems).set({ currentStepKey: 'close', requesterId: dev.id }).where(eq(workItems.id, itemId))
    const [appr] = await deps.db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'close', templateTaskKey: 'accept-delivery', attempt: 1, type: 'approval', role: 'REQUESTER', executor: 'human', state: 'open', assigneeId: ba.id }).returning()
    mapping = { confidence: 'high', missing: [], results: [{ taskId: appr!.id, text: 'Approved', fileIds: [] }], answers: [], sendBack: null, followUps: [] }
    const id = await submitted()
    const draft = await draftApply(deps, ba, id)
    expect(draft.actions).toEqual([])
    expect((await getApplyView(deps.db, ba, id)).tasks[0]).toMatchObject({ id: appr!.id, skip: 'approval' })
    await expect(applyResult(deps, ba, id, { actions: [{ kind: 'task_result', taskId: appr!.id, text: 'Approved', attachmentIds: [] }] })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'approval_not_applicable' } })
    expect((await task(appr!.id)).state).toBe('open')
  })

  it('answers open questions, proposes follow-ups, and keeps send-back and results apart', async () => {
    const [q] = await deps.db.insert(discussions).values({ projectId, workItemId: itemId, question: 'Which server?', raisedBy: pm.id }).returning()
    mapping = {
      confidence: 'high',
      missing: [],
      results: [{ taskId: doTaskId, text: 'Nightly at 02:00.', fileIds: [] }],
      answers: [{ discussionId: q!.id, text: 'ops-cron-01, per ops/cron/README.' }, { discussionId: crypto.randomUUID(), text: 'dropped' }],
      sendBack: null,
      followUps: [{ title: 'Alert when the export fails', description: 'No alert today.' }],
    }
    const id = await submitted()
    const draft = await draftApply(deps, ba, id)
    expect(draft.actions.map((a) => a.kind)).toEqual(['task_result', 'answer', 'follow_up'])
    await applyResult(deps, ba, id, { actions: draft.actions })
    const [resp] = await deps.db.select().from(discussionResponses).where(eq(discussionResponses.discussionId, q!.id))
    expect(resp).toMatchObject({ authorId: ba.id, kind: 'opinion', text: 'ops-cron-01, per ops/cron/README.' })
    const [prop] = await deps.db.select().from(proposals).where(eq(proposals.kind, 'create_work_item'))
    expect(prop).toMatchObject({ projectId, workItemId: itemId, state: 'pending', onBehalfOf: ba.id, payload: { title: 'Alert when the export fails', templateKey: 'quick-task', agentTaskId: id } })
    await expect(applyResult(deps, ba, id, { actions: [{ kind: 'send_back', toStep: 'do', reason: 'x' }, { kind: 'task_result', taskId: doTaskId, text: 'x', attachmentIds: [] }] })).rejects.toThrow()
  })

  it('sends the item back when the result says information is missing', async () => {
    // The close step may send back to "do" (quick-task has none, so use research: close ← study).
    const templateId = (await latestTemplate(deps.db, 'research'))!.id
    await deps.db.update(workItems).set({ templateId, currentStepKey: 'close' }).where(eq(workItems.id, itemId))
    await deps.db.delete(tasks).where(eq(tasks.workItemId, itemId))
    await deps.db.insert(tasks).values({ workItemId: itemId, projectId, stepKey: 'close', templateTaskKey: 'review-findings', attempt: 1, type: 'review', role: 'PM', executor: 'human', state: 'open', assigneeId: pm.id })
    mapping = { confidence: 'low', missing: ['the vendor contract'], results: [], answers: [], sendBack: { toStep: 'study', reason: 'The findings do not cover the vendor contract.' }, followUps: [] }
    const id = await submitted(RESULT, pm)
    const draft = await draftApply(deps, pm, id)
    expect(draft).toMatchObject({ actions: [{ kind: 'send_back', toStep: 'study' }], missing: ['the vendor contract'] })
    expect((await getApplyView(deps.db, pm, id)).canSendBack).toBe(true)
    await applyResult(deps, pm, id, { actions: draft.actions })
    const [w] = await deps.db.select().from(workItems).where(eq(workItems.id, itemId))
    expect(w).toMatchObject({ currentStepKey: 'study', sendBack: { from: 'close', to: 'study', reason: 'The findings do not cover the vendor contract.' } })
  })

  it('a draft for a step the item has left is stale and cannot be applied; discard closes it', async () => {
    const id = await submitted()
    await draftApply(deps, ba, id)
    await deps.db.update(workItems).set({ currentStepKey: 'close' }).where(eq(workItems.id, itemId))
    expect((await getApplyView(deps.db, ba, id)).stale).toBe(true)
    await expect(applyResult(deps, ba, id, { actions: [{ kind: 'task_result', taskId: doTaskId, text: 'x', attachmentIds: [] }] })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'work_item_moved' } })
    await closeApply(deps, ba, id, 'discard')
    expect((await getAgentTask(deps.db, ba, id)).apply).toMatchObject({ state: 'discarded' })
  })

  it('refuses results that are not on a work item, not submitted, or a workflow step\'s own', async () => {
    const id = await createAgentTask(deps, ba, itemId, { presetKey: 'explore', goal: 'Still queued task' })
    await expect(draftApply(deps, ba, id)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_submitted' } })
    const done = await submitted()
    await deps.db.update(agentTasks).set({ origin: 'workflow' }).where(eq(agentTasks.id, done))
    await expect(draftApply(deps, ba, done)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'workflow_task' } })
  })
})

describe('auto-assign: low-risk results land after the undo window', () => {
  beforeEach(async () => {
    await deps.db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))
  })

  it('schedules a confident result for a person\'s task, tells the assignee, and lands it after the window', async () => {
    const id = await submitted()
    await autoApplyAfterSubmit(deps, id)
    const row = (await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
    expect(row.apply).toMatchObject({ state: 'scheduled', draftedById: null })
    expect(row.applyDueAt?.getTime()).toBe(START.getTime() + 10 * 60_000)
    expect(await applyDueResults(deps, new Date(START.getTime() + 5 * 60_000))).toBe(0)
    expect((await task(doTaskId)).state).toBe('open')
    expect(await applyDueResults(deps, new Date(START.getTime() + 11 * 60_000))).toBe(1)
    expect(await task(doTaskId)).toMatchObject({ state: 'accepted', result: { text: 'The export runs nightly at 02:00 from ops/cron.' } })
    expect((await getAgentTask(deps.db, ba, id))).toMatchObject({ state: 'accepted', apply: { state: 'applied', auto: true } })
    const [ev] = await deps.db.select().from(events).where(and(eq(events.taskId, doTaskId), eq(events.type, 'task.accepted')))
    expect(ev).toMatchObject({ actorKind: 'system', reason: 'runner_result', payload: { agentTaskId: id, auto: true } })
  })

  it('cancel (the undo) turns it back into a draft a person applies', async () => {
    const id = await submitted()
    await autoApplyAfterSubmit(deps, id)
    await closeApply(deps, ba, id, 'cancel')
    expect((await getAgentTask(deps.db, ba, id)).apply).toMatchObject({ state: 'draft', hold: 'cancelled' })
    expect(await applyDueResults(deps, new Date(START.getTime() + 60 * 60_000))).toBe(0)
    expect((await task(doTaskId)).state).toBe('open')
  })

  it('holds unsure, incomplete or more-than-results drafts for people', async () => {
    mapping = { ...(mapping as object), missing: ['the server name'] }
    const id = await submitted()
    await autoApplyAfterSubmit(deps, id)
    expect((await getAgentTask(deps.db, ba, id)).apply).toMatchObject({ state: 'draft', hold: 'missing' })
    const low = await submitted({ ...RESULT, confidence: 'medium' })
    mapping = { confidence: 'high', missing: [], results: [{ taskId: doTaskId, text: 'x', fileIds: [] }], answers: [], sendBack: null, followUps: [] }
    await autoApplyAfterSubmit(deps, low)
    expect((await getAgentTask(deps.db, ba, low)).apply).toMatchObject({ state: 'draft', hold: 'low_confidence' })
  })

  it('a scheduled apply whose task was done meanwhile fails and changes nothing', async () => {
    const id = await submitted()
    await autoApplyAfterSubmit(deps, id)
    await deps.db.update(tasks).set({ state: 'accepted', result: { text: 'done by hand', attachmentIds: [] } }).where(eq(tasks.id, doTaskId))
    expect(await applyDueResults(deps, new Date(START.getTime() + 11 * 60_000))).toBe(0)
    expect((await getAgentTask(deps.db, ba, id))).toMatchObject({ state: 'submitted', apply: { state: 'failed', error: 'task_changed' } })
    expect((await task(doTaskId)).result).toMatchObject({ text: 'done by hand' })
  })

  it('discarding the result drops a scheduled apply', async () => {
    const id = await submitted()
    await autoApplyAfterSubmit(deps, id)
    await decideAgentTask(deps, ba, id, 'discard')
    expect((await getAgentTask(deps.db, ba, id)).apply).toMatchObject({ state: 'discarded' })
    expect(await applyDueResults(deps, new Date(START.getTime() + 11 * 60_000))).toBe(0)
  })

  it('propose projects never schedule (the job does nothing)', async () => {
    await deps.db.update(projects).set({ autonomy: 'propose' }).where(eq(projects.id, projectId))
    const id = await submitted()
    await autoApplyAfterSubmit(deps, id)
    expect((await getAgentTask(deps.db, ba, id)).apply).toBeNull()
  })
})

describe('applyHold', () => {
  const base = { autonomy: 'auto-assign', sensitive: false, actions: [{ kind: 'task_result' as const, taskId: crypto.randomUUID(), text: 't', attachmentIds: [] }], runConfidence: 'high' as const, mapConfidence: 'high' as const, missing: [], partial: false, eligible: true }
  it('lets only confident, complete results for eligible tasks through', () => {
    expect(applyHold(base)).toBeNull()
    expect(applyHold({ ...base, autonomy: 'propose' })).toBe('not_auto')
    expect(applyHold({ ...base, sensitive: true })).toBe('sensitive')
    expect(applyHold({ ...base, actions: [...base.actions, { kind: 'send_back', toStep: 'a', reason: 'b' }] })).toBe('send_back')
    expect(applyHold({ ...base, actions: [{ kind: 'follow_up', title: 'x', description: '' }] })).toBe('follow_ups')
    expect(applyHold({ ...base, actions: [] })).toBe('no_result')
    expect(applyHold({ ...base, runConfidence: 'medium' })).toBe('low_confidence')
    expect(applyHold({ ...base, partial: true })).toBe('partial')
    expect(applyHold({ ...base, eligible: false })).toBe('not_eligible')
  })
})
