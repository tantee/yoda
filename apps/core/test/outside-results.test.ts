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

async function person(username: string, isAdmin = false): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin }).returning()
  return meFromPerson(p!)
}

async function addRole(who: Me, role: string): Promise<void> {
  const db = await testDb()
  const [row] = await db
    .select({ roles: projectMembers.roles })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, who.id)))
  await db
    .update(projectMembers)
    .set({ roles: [...new Set([...(row?.roles ?? []), role])] })
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, who.id)))
}

async function unassign(taskId: string): Promise<void> {
  await (await testDb()).update(tasks).set({ assigneeId: null }).where(eq(tasks.id, taskId))
}

const taskOf = async (id: string) => (await (await testDb()).select().from(tasks).where(eq(tasks.id, id)))[0]!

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
    expect(b.markdown).not.toContain('Reply with one')
  })

  it('says the exact JSON format per kind: form data for a form, plain Markdown or text JSON for a text task', async () => {
    const formId = await taskAt('ba', 'clarify-requirements', 'human')
    await markOutside(deps, pm, formId, { mode: 'outside' })
    const formBrief = await outsideBrief(deps, ba, formId, { seed: null })
    expect(formBrief.markdown).toContain('This task expects a **form** result')
    expect(formBrief.markdown).toContain('`"kind": "form"`')
    expect(formBrief.markdown).toContain('`data`')
    expect(formBrief.markdown).toContain('`data.stories`')
    expect(formBrief.markdown).toContain('Fill this JSON in the `yoda-result` block')
    expect(formBrief.markdown).toContain('## For an AI assistant')
    expect(formBrief.markdown).toContain('Format: `kind: "form"`')
    expect(formBrief.markdown).toContain(`"taskId": "${formId}"`)

    const textId = await taskAt('qc', 'deploy-test', 'human', 'DEV')
    await markOutside(deps, pm, textId, { mode: 'outside' })
    const textBrief = await outsideBrief(deps, ba, textId, { seed: null })
    expect(textBrief.markdown).toContain('This task expects a **text** result')
    expect(textBrief.markdown).toContain('No form fields (`data`) are required')
    expect(textBrief.markdown).toContain('Plain Markdown is also accepted')
    expect(textBrief.markdown).toContain('```yoda-result')
    expect(textBrief.markdown).toContain(`"kind": "text"`)
    expect(textBrief.markdown).not.toContain('`data.stories`')
    expect(textBrief.markdown).not.toContain('`"kind": "form"`')
    expect(textBrief.markdown).toContain('## For an AI assistant')
    expect(textBrief.markdown).toContain('No form `data` is required')
  })
})

describe('1.123.1: the brief asks only for what is kept', () => {
  it('a code review: comments and findings, never the ticks, in the guide and the template', async () => {
    const id = await taskAt('dev', 'review-code', 'review', 'DEV')
    await markOutside(deps, pm, id, { mode: 'outside' })
    const { markdown } = await outsideBrief(deps, ba, id, { seed: { view: 'code-review', version: 1, checks: [], comments: [] } })
    expect(markdown).toContain('`data.comments`')
    expect(markdown).toContain('do not send them')
    expect(markdown).not.toContain('data.checks')
    const template = JSON.parse(/```yoda-result\n([\s\S]*?)\n```/.exec(markdown)![1]!) as Record<string, unknown>
    expect(template.data).toEqual({ view: 'code-review', version: 1, comments: [] })
    // The template as given back is a good result: no warning, nothing cleared.
    const r = await pasteResult(deps, ba, id, { bundle: JSON.stringify({ ...template, text: 'Read it all' }) })
    expect(r).toMatchObject({ applied: true, needsReason: false, warnings: [] })
    expect(r.notes.map((n) => n.key)).toEqual(['decide_in_yoda'])
  })

  it('a plain approval (as a security review or a data impact check a person does): text only, with no form', async () => {
    const id = await taskAt('qc', 'approve-release', 'approval', 'QC')
    await markOutside(deps, pm, id, { mode: 'outside' })
    const { markdown } = await outsideBrief(deps, ba, id, { seed: { view: 'approval', version: 1, reason: null } })
    expect(markdown).not.toContain('"data"')
    expect(await pasteResult(deps, ba, id, { bundle: fence(id, { data: { view: 'approval', version: 1, reason: 'risk' }, text: 'x' }) })).toMatchObject({ applied: true, needsReason: false, warnings: [], data: { reason: null } })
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

describe('pasted JSON results (1.117.10)', () => {
  it('raw JSON bundles, fenced json form data and { data } wrappers go into the draft; bad JSON/view/task block clearly', async () => {
    const id = await taskAt('ba', 'clarify-requirements', 'human')
    await markOutside(deps, pm, id, { mode: 'outside' })

    const rawBundle = JSON.stringify({
      schema: 'yoda-result/1',
      taskId: id,
      kind: 'form',
      data: { view: 'requirements', version: 1, stories: [story(2)] },
      text: 'From raw JSON',
      files: ['notes.md'],
    })
    const kept = await pasteResult(deps, ba, id, { bundle: rawBundle })
    expect(kept).toMatchObject({ ok: true, applied: true, text: 'From raw JSON', files: ['notes.md'] })
    expect(kept.notes.map((n) => n.key)).toContain('attach_named')
    expect((await draftOf(id, ba))?.data).toMatchObject({ view: 'requirements', stories: [{ id: 'US-1' }] })

    // ```json fence, bare form fields: no view/version needed.
    const bare = `\`\`\`json\n${JSON.stringify({ stories: [story(2)], outOfScope: [], openQuestions: [] })}\n\`\`\``
    expect(await pasteResult(deps, ba, id, { bundle: bare })).toMatchObject({ ok: true, applied: true })

    // ```json fence, ResultBundle shape wrapped in { data } without schema marker.
    const wrapped = `\`\`\`json\n${JSON.stringify({ data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'Wrapped notes' })}\n\`\`\``
    expect(await pasteResult(deps, ba, id, { bundle: wrapped })).toMatchObject({ ok: true, applied: true, text: 'Wrapped notes' })
    expect((await draftOf(id, ba))?.text).toBe('Wrapped notes')

    const before = await draftOf(id, ba)
    const bad = await pasteResult(deps, ba, id, { bundle: '```json\n{ broken }\n```' })
    expect(bad).toMatchObject({ ok: false, applied: false })
    expect(bad.blocking[0]).toMatchObject({ key: 'bad_json' })
    expect(bad.blocking[0]!.en).toContain('not valid JSON')
    const wrongView = await pasteResult(deps, ba, id, { bundle: JSON.stringify({ view: 'test-cases', version: 1, cases: [] }) })
    expect(wrongView.blocking[0]).toMatchObject({ key: 'wrong_view' })
    const wrongTask = await pasteResult(deps, ba, id, {
      bundle: JSON.stringify({ schema: 'yoda-result/1', taskId: '99999999-2222-4333-8444-555555555555', data: { view: 'requirements', version: 1, stories: [story(2)] } }),
    })
    expect(wrongTask.blocking[0]).toMatchObject({ key: 'wrong_task' })
    const noData = await pasteResult(deps, ba, id, { bundle: JSON.stringify({ text: 'notes only' }) })
    expect(noData.blocking[0]).toMatchObject({ key: 'no_data' })
    expect(await draftOf(id, ba)).toEqual(before)
  })

  it('a text task keeps plain Markdown and bare JSON as the result text', async () => {
    const id = await taskAt('qc', 'deploy-test', 'human', 'DEV')
    await markOutside(deps, pm, id, { mode: 'outside' })
    const md = '## Deployed\n\nTest server at 10:00.'
    expect(await pasteResult(deps, ba, id, { bundle: md })).toMatchObject({ ok: true, applied: true, text: md })
    const json = JSON.stringify({ summary: 'Deployed', checks: ['ok'] })
    expect(await pasteResult(deps, ba, id, { bundle: json })).toMatchObject({ ok: true, applied: true, text: json })
    expect((await draftOf(id, ba))?.data).toBeNull()
    expect(await pasteResult(deps, ba, id, { bundle: `\`\`\`json\n${json}\n\`\`\`` })).toMatchObject({ ok: true, applied: true, text: json })
  })

  it('a decision from bare form JSON clears what the reviewer attests and still decides in Yoda', async () => {
    const id = await taskAt('sa', 'approve-design', 'approval', 'SA')
    await markOutside(deps, pm, id, { mode: 'outside' })
    const bare = JSON.stringify({ view: 'design', version: 1, sections: [{ key: 'overview', verdict: 'ok', comment: 'fine' }] })
    const r = await pasteResult(deps, ba, id, { bundle: bare })
    expect(r).toMatchObject({ ok: true, applied: true, warnings: [] })
    expect((await draftOf(id, ba))?.data).toMatchObject({ view: 'design', sections: [{ key: 'overview', verdict: null, comment: 'fine' }] })
    expect(r.notes.map((n) => n.key)).toEqual(expect.arrayContaining(['attestations_cleared', 'decide_in_yoda']))
    expect((await taskOf(id)).state).toBe('open')
  })
})

describe('taking a task marked outside Yoda (1.117.5)', () => {
  it('a planner marks a non-code task outside unassigned, takes it, and pastes the result into the draft', async () => {
    await addRole(pm, 'DEV')
    const id = await taskAt('qc', 'deploy-test', 'human', 'DEV')
    await unassign(id)
    // A planner marking outside with no assignee still leaves the task waiting for a taker.
    const marked = await markOutside(deps, pm, id, { mode: 'outside', reason: 'workshop' })
    expect(marked.mark).toMatchObject({ mode: 'outside', by: pm.id, assigneeId: null, reason: 'workshop' })
    expect(marked.mark!.assigneeName).toBeNull()
    expect(await outsideView(deps, pm, id)).toMatchObject({ canTake: true, canPaste: false, canBrief: true })
    expect(await taskOf(id)).toMatchObject({ assigneeId: null, executor: 'human' })

    // รับงานนี้: the planner takes it, keeping who marked it and why.
    const taken = await markOutside(deps, pm, id, { mode: 'outside', take: true })
    expect(taken.mark).toMatchObject({ mode: 'outside', by: pm.id, assigneeId: pm.id, reason: 'workshop' })
    expect(taken.mark!.assigneeName).toBe('pm')
    expect(await taskOf(id)).toMatchObject({ assigneeId: pm.id, executor: 'human' })
    expect(await outsideView(deps, pm, id)).toMatchObject({ canTake: false, canPaste: true, canBrief: true })
    const ev = await eventsOf(id)
    expect(ev.filter((e) => e.type === 'task.outside_marked')).toHaveLength(1)
    expect(ev.filter((e) => e.type === 'task.assigned')).toEqual([expect.objectContaining({ payload: expect.objectContaining({ assigneeId: pm.id, outside: true }) })])

    // The assignee pastes a valid text bundle: checked and put in their draft; they still submit in Yoda.
    const kept = await pasteResult(deps, pm, id, { bundle: '## Deployed\n\nTest server at 10:00.' })
    expect(kept).toMatchObject({ ok: true, applied: true, text: '## Deployed\n\nTest server at 10:00.' })
    expect(await draftOf(id, pm)).toMatchObject({ text: '## Deployed\n\nTest server at 10:00.' })
    expect((await eventsOf(id)).some((e) => e.type === 'task.outside_result')).toBe(true)
    expect(await taskOf(id)).toMatchObject({ state: 'open', assigneeId: pm.id })
  })

  it('an admin who holds the task role takes it too (the owner bug: the รับงานนี้ card did nothing)', async () => {
    const db = await testDb()
    const admin = await person('admin', true)
    await db.insert(projectMembers).values({ projectId, personId: admin.id, roles: ['BA'] })
    const id = await taskAt('ba', 'clarify-requirements', 'human', 'BA')
    await unassign(id)
    const marked = await markOutside(deps, admin, id, { mode: 'outside' })
    expect(marked.mark).toMatchObject({ by: admin.id, assigneeId: null })
    expect(await outsideView(deps, admin, id)).toMatchObject({ canTake: true, canPaste: false })
    const taken = await markOutside(deps, admin, id, { mode: 'outside', take: true })
    expect(taken.mark).toMatchObject({ by: admin.id, assigneeId: admin.id })
    expect(await taskOf(id)).toMatchObject({ assigneeId: admin.id })
    expect(await outsideView(deps, admin, id)).toMatchObject({ canTake: false, canPaste: true })
  })

  it('a member whose role is the task’s still takes an unassigned marked task; another member cannot', async () => {
    const id = await taskAt('ba', 'clarify-requirements', 'human', 'BA')
    await unassign(id)
    // Take needs an existing mark (the mode's).
    await expect(markOutside(deps, ba, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'not_outside' } })
    await markOutside(deps, pm, id, { mode: 'outside', reason: 'BA works offline' })
    expect(await outsideView(deps, ba, id)).toMatchObject({ canTake: true, canPaste: false })
    const taken = await markOutside(deps, ba, id, { mode: 'outside', take: true })
    expect(taken.mark).toMatchObject({ assigneeId: ba.id, by: pm.id, reason: 'BA works offline' })
    expect(await outsideView(deps, ba, id)).toMatchObject({ canTake: false, canPaste: true })
    await expect(markOutside(deps, other, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'already_assigned' } })
  })

  it('take needs the task’s role and the project: a planner without it, another role and a stranger are refused', async () => {
    const db = await testDb()
    const id = await taskAt('ba', 'clarify-requirements', 'human', 'BA')
    await unassign(id)
    await markOutside(deps, pm, id, { mode: 'outside' })
    // The PM is a planner but holds no BA role: no take (and the card shows no take button).
    expect(await outsideView(deps, pm, id)).toMatchObject({ canTake: false, canPaste: false })
    await expect(markOutside(deps, pm, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 403 })
    const stranger = await person('stranger')
    await expect(markOutside(deps, stranger, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 404 })
    const dev = await person('dev')
    await db.insert(projectMembers).values({ projectId, personId: dev.id, roles: ['DEV'] })
    await expect(markOutside(deps, dev, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 403 })
    // Taking never names someone else (only planners reassign).
    await expect(markOutside(deps, ba, id, { mode: 'outside', take: true, assigneeId: other.id })).rejects.toMatchObject({ statusCode: 403 })
    expect(await taskOf(id)).toMatchObject({ assigneeId: null })
  })

  it('a decision and an OWNER task cannot be taken; a blocked project is refused', async () => {
    const db = await testDb()
    // A review cannot be taken by a member of its role (no self-review).
    const review = await taskAt('dev', 'review-code', 'review', 'DEV')
    await unassign(review)
    await markOutside(deps, pm, review, { mode: 'outside' })
    const dev = await person('dev')
    await db.insert(projectMembers).values({ projectId, personId: dev.id, roles: ['DEV'] })
    expect(await outsideView(deps, dev, review)).toMatchObject({ canTake: false, canPaste: false })
    await expect(markOutside(deps, dev, review, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 403 })

    // An OWNER task is never self-picked up either.
    const owner = await person('owner')
    await db.insert(projectMembers).values({ projectId, personId: owner.id, roles: ['OWNER'] })
    const approve = await taskAt('sa', 'approve-design', 'approval', 'OWNER')
    await unassign(approve)
    await markOutside(deps, pm, approve, { mode: 'outside' })
    expect(await outsideView(deps, owner, approve)).toMatchObject({ canTake: false })
    await expect(markOutside(deps, owner, approve, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 403 })

    // A code task in a "do not send to AI" project: take is refused as blocked.
    await addRole(pm, 'DEV')
    const code = await taskAt('dev', 'implement', 'ai', 'DEV')
    await unassign(code)
    await markOutside(deps, pm, code, { mode: 'code_agent' })
    expect(await outsideView(deps, pm, code)).toMatchObject({ canTake: true })
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    expect(await outsideView(deps, pm, code)).toMatchObject({ canTake: false, blocked: 'no_ai' })
    await expect(markOutside(deps, pm, code, { mode: 'code_agent', take: true })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'no_ai' } })
  })

  it('taking never steals a task already assigned to someone else', async () => {
    const db = await testDb()
    const id = await taskAt('ba', 'clarify-requirements', 'human', 'BA')
    // The task is the BA's; a planner's mark with no assignee keeps it (the mark is not a take).
    await markOutside(deps, pm, id, { mode: 'outside' })
    expect(await taskOf(id)).toMatchObject({ assigneeId: ba.id })
    expect(await outsideView(deps, other, id)).toMatchObject({ canTake: false, canPaste: false })
    await expect(markOutside(deps, other, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'already_assigned' } })
    await addRole(pm, 'BA')
    await expect(markOutside(deps, pm, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'already_assigned' } })
    expect(await taskOf(id)).toMatchObject({ assigneeId: ba.id })
    await db.update(tasks).set({ assigneeId: other.id }).where(eq(tasks.id, id))
    await expect(markOutside(deps, ba, id, { mode: 'outside', take: true })).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'already_assigned' } })
    expect(await taskOf(id)).toMatchObject({ assigneeId: other.id })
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

