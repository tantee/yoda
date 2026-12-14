import type { Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { defectReports, events, people, projectMembers, projects, taskDrafts, taskHandoffs, tasks, workItems } from '../src/db/schema.js'
import { outsideBrief, pasteResult } from '../src/handoffs/outside.js'
import { markOutside, outsideView } from '../src/handoffs/service.js'
import { meFromPerson } from '../src/runners/records.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/** 1.86: any task outside Yoda (docs/design/code-agent-handoff.md §14): the brief and วางผลงาน, per task kind. */

let deps: AppDeps
let pm: Me
let ba: Me
let other: Me
let projectId: string

async function person(username: string): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

/** A new-feature item standing at `step`, with its task `key` open and assigned to the BA. */
async function taskAt(step: string, key: string, type: 'human' | 'approval' | 'review' | 'ai', role = 'BA', project = projectId): Promise<string> {
  const db = await testDb()
  const templateId = (await latestTemplate(db, 'new-feature'))!.id
  const [w] = await db.insert(workItems).values({ projectId: project, templateId, title: 'Ward bed list', description: 'Nurses need the ward bed list.', ownerId: pm.id, requesterId: pm.id, currentStepKey: step }).returning()
  const [t] = await db
    .insert(tasks)
    .values({ workItemId: w!.id, projectId: project, stepKey: step, attempt: 1, type, role, executor: 'human', assigneeId: ba.id, state: 'open', templateTaskKey: key })
    .returning()
  return t!.id
}

const fence = (taskId: string, o: Record<string, unknown>) => `My answer:\n\n\`\`\`yoda-result\n${JSON.stringify({ schema: 'yoda-result/1', taskId, ...o })}\n\`\`\``
const story = (ac: number) => ({ id: 'US-1', role: 'ward nurse', want: 'to see the bed list', so: 'I can plan rounds', ac: Array.from({ length: ac }, (_, i) => ({ id: `AC-1.${i + 1}`, text: `criterion ${i + 1}` })) })
const draftOf = async (taskId: string, who: Me) => (await (await testDb()).select().from(taskDrafts).where(and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, who.id))))[0]
const eventsOf = async (taskId: string) => (await testDb()).select().from(events).where(eq(events.taskId, taskId))

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  pm = await person('pm')
  ba = await person('ba')
  other = await person('other')
  const [p] = await db.insert(projects).values({ name: 'Ward' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: ba.id, roles: ['BA'] },
    { projectId, personId: other.id, roles: ['BA'] },
  ])
})

describe('the brief (§14.5)', () => {
  it('a requirements task marked outside: the context, the expected result, the template from the page seed and the AI instruction', async () => {
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    await expect(outsideBrief(deps, ba, id, { seed: null })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_outside' } })
    const view = await markOutside(deps, pm, id, { mode: 'outside', reason: 'BA works in a workshop' })
    expect(view.expected).toMatchObject({ kind: 'form', outputs: [{ kind: 'form', view: 'requirements' }] })
    expect((await outsideView(deps, ba, id))).toMatchObject({ canBrief: true, canPaste: true, canIssue: false })
    expect((await outsideView(deps, pm, id))).toMatchObject({ canBrief: true, canPaste: false })

    const seed = { view: 'requirements' as const, version: 1 as const, stories: [story(0)], outOfScope: [], openQuestions: [] }
    const b = await outsideBrief(deps, ba, id, { seed })
    expect(b).toMatchObject({ personOnly: false, sensitive: false })
    expect(b.fileName).toMatch(/-clarify-requirements-brief\.md$/)
    expect(b.markdown).toContain('Ward bed list')
    expect(b.markdown).toContain('## ผลที่ต้องส่ง / Expected result')
    expect(b.markdown).toContain('```yoda-result')
    expect(b.markdown).toContain(`"taskId": "${id}"`)
    expect(b.markdown).toContain('"want": "to see the bed list"')
    expect(b.markdown).toContain('`data.stories`')
    expect(b.markdown).toContain('## For an AI assistant')
    // Someone else in the project: no brief.
    await expect(outsideBrief(deps, other, id, { seed: null })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a "do not send to AI" project: a brief for a person only, with the banner and no AI instruction (D18)', async () => {
    const db = await testDb()
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    await markOutside(deps, pm, id, { mode: 'outside' })
    const b = await outsideBrief(deps, ba, id, { seed: null })
    expect(b.personOnly).toBe(true)
    expect(b.markdown).toContain('ห้ามส่งข้อความนี้ให้ AI')
    expect(b.markdown).toContain('Nurses need the ward bed list.')
    expect(b.markdown).not.toContain('For an AI assistant')
  })
})

describe('วางผลงาน (§14.3, D17)', () => {
  it('requirements: a result that fits goes into the draft, on the timeline; a thin one needs a reason', async () => {
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    await markOutside(deps, pm, id, { mode: 'outside' })

    const thin = await pasteResult(deps, ba, id, { bundle: fence(id, { data: { view: 'requirements', version: 1, stories: [story(1)] } }) })
    expect(thin).toMatchObject({ ok: true, applied: false, needsReason: true })
    expect(thin.warnings.map((w) => w.key)).toEqual(['check:ac'])
    expect(await draftOf(id, ba)).toBeUndefined()

    const kept = await pasteResult(deps, ba, id, { bundle: fence(id, { data: { view: 'requirements', version: 1, stories: [story(1)] }, text: 'From the workshop' }), reason: 'The second criterion comes Monday' })
    expect(kept).toMatchObject({ ok: true, applied: true })
    expect(await draftOf(id, ba)).toMatchObject({ text: 'From the workshop', data: { view: 'requirements', stories: [{ id: 'US-1' }] } })
    const ev = (await eventsOf(id)).find((e) => e.type === 'task.outside_result')!
    expect(ev).toMatchObject({ reason: 'The second criterion comes Monday', payload: { channel: 'paste', kind: 'form', warnings: ['check:ac'] } })
    const [h] = await (await testDb()).select().from(taskHandoffs).where(eq(taskHandoffs.taskId, id))
    expect(h).toMatchObject({ channel: 'brief', state: 'handed_back', kind: 'form', personId: ba.id, tokenHash: null, codeHash: null })
    // The task is not submitted: the person checks the form and submits in Yoda.
    expect((await (await testDb()).select().from(tasks).where(eq(tasks.id, id)))[0]!.state).toBe('open')
    expect((await outsideView(deps, ba, id)).handoff).toMatchObject({ state: 'handed_back', kind: 'form' })
  })

  it('a result that does not fit the form keeps nothing and says where', async () => {
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    await markOutside(deps, pm, id, { mode: 'outside' })
    const r = await pasteResult(deps, ba, id, { bundle: fence(id, { data: { view: 'requirements', version: 1, stories: [{ id: 'US-1', ac: 'none' }] } }) })
    expect(r).toMatchObject({ ok: false, applied: false })
    expect(r.blocking[0]).toMatchObject({ key: 'form', path: 'data.stories[0].ac' })
    expect(await draftOf(id, ba)).toBeUndefined()
    expect((await eventsOf(id)).some((e) => e.type === 'task.outside_result')).toBe(false)
  })

  it('a text task takes plain Markdown; a deploy runbook is read by its form', async () => {
    const text = await taskAt('qc', 'deploy-test', 'human', 'DEV')
    await markOutside(deps, pm, text, { mode: 'outside' })
    expect(await pasteResult(deps, ba, text, { bundle: '## Deployed\n\nTest server at 10:00.' })).toMatchObject({ ok: true, applied: true, text: '## Deployed\n\nTest server at 10:00.' })
    expect(await draftOf(text, ba)).toMatchObject({ text: '## Deployed\n\nTest server at 10:00.', data: null })

    const deploy = await taskAt('release', 'deploy-production', 'human', 'DEV')
    await markOutside(deps, pm, deploy, { mode: 'outside' })
    const runbook = { view: 'deploy', version: 1, steps: [{ text: 'Run the migration', doneAt: '2026-12-14T10:00:00+07:00' }] }
    expect(await pasteResult(deps, ba, deploy, { bundle: fence(deploy, { data: runbook }) })).toMatchObject({ ok: true, applied: true, warnings: [] })
    expect((await draftOf(deploy, ba))!.data).toMatchObject({ view: 'deploy', steps: [{ text: 'Run the migration' }] })
  })

  it('a decision is prepared outside but made in Yoda (D16); code goes through the CLI', async () => {
    const approve = await taskAt('sa', 'approve-design', 'approval', 'SA')
    await markOutside(deps, pm, approve, { mode: 'outside' })
    const r = await pasteResult(deps, ba, approve, { bundle: fence(approve, { decision: 'approve', text: 'The design holds for all wards' }) })
    expect(r).toMatchObject({ ok: true, applied: true })
    expect(r.notes.map((n) => n.key)).toEqual(['decide_in_yoda'])
    expect((await (await testDb()).select().from(tasks).where(eq(tasks.id, approve)))[0]!.state).toBe('open')

    const code = await taskAt('dev', 'implement', 'ai', 'DEV')
    await markOutside(deps, pm, code, { mode: 'outside' })
    expect((await outsideView(deps, ba, code)).canPaste).toBe(false)
    expect((await pasteResult(deps, ba, code, { bundle: fence(code, { text: 'done' }) })).blocking.map((b) => b.key)).toEqual(['code_uses_cli'])
  })

  it('only the assignee of a marked, current task pastes; a result made for another task is refused', async () => {
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    await expect(pasteResult(deps, ba, id, { bundle: 'x' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_outside' } })
    await markOutside(deps, pm, id, { mode: 'outside' })
    await expect(pasteResult(deps, other, id, { bundle: 'x' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(pasteResult(deps, pm, id, { bundle: 'x' })).rejects.toMatchObject({ statusCode: 403 })
    const wrong = await pasteResult(deps, ba, id, { bundle: fence('99999999-2222-4333-8444-555555555555', { data: { view: 'requirements', version: 1 } }) })
    expect(wrong.blocking.map((b) => b.key)).toEqual(['wrong_task'])
    await (await testDb()).update(tasks).set({ state: 'submitted' }).where(eq(tasks.id, id))
    await expect(pasteResult(deps, ba, id, { bundle: 'x' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_active' } })
  })
})

describe('security review (1.86.0)', () => {
  it('M2: the brief of a sensitive item carries neither its title nor its description', async () => {
    const db = await testDb()
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    const [t] = await db.select().from(tasks).where(eq(tasks.id, id))
    await db.update(workItems).set({ title: 'Patient Somchai fell in ward 7', description: 'HN 1234567 details' }).where(eq(workItems.id, t!.workItemId))
    await db.insert(defectReports).values({
      workItemId: t!.workItemId,
      kind: 'defect',
      severity: 'major',
      steps: [],
      pageUrl: 'https://app.example.org/',
      backendBuilds: [],
      client: {} as never,
      capturedAt: new Date(),
      reportedBy: pm.id,
      sensitive: true,
    })
    await markOutside(deps, pm, id, { mode: 'outside' })
    const b = await outsideBrief(deps, ba, id, { seed: null })
    expect(b.sensitive).toBe(true)
    expect(b.markdown).not.toContain('Somchai')
    expect(b.markdown).not.toContain('HN 1234567')

    // The person-only brief of a no-AI project too.
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    const person = await outsideBrief(deps, ba, id, { seed: null })
    expect(person.personOnly).toBe(true)
    expect(person.markdown).not.toContain('Somchai')
    expect(person.markdown).not.toContain('HN 1234567')
  })
})

