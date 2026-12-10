import type { Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentArtifactTemplate, agentAttachArtifact, agentReadAttachment, agentReadMeeting } from '../src/agent-tasks/artifact-tools.js'
import { agentSubmit, claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import { createAgentTask, createProjectAgentTask, decideAgentTask, getAgentTask, listAgendaAgentTasks } from '../src/agent-tasks/service.js'
import { listAttachments } from '../src/attachments/service.js'
import { agendaItems, agendas, agentTasks, attachments, discussions, people, projectMembers, projects, proposals, runners, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { decideProposal } from '../src/proposals/service.js'
import { listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps
let dev: Me
let pm: Me
let other: Me
let projectId: string
let itemId: string

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const db = await testDb()
  const [p] = await db
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function runner(who: Me): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name: `${who.username}-runner`, kind: 'dev-machine', ownerId: who.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

const row = async (id: string) => (await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const drain = () => (deps.jobs as InlineJobQueue).drain()

async function inputFile(name: string, body: string, opts: { noAi?: boolean; project?: string } = {}): Promise<string> {
  const pid = opts.project ?? projectId
  const key = `projects/${pid}/test/${Math.random().toString(36).slice(2)}/${name}`
  await deps.storage.put(key, Buffer.from(body), 'text/plain')
  const [a] = await deps.db
    .insert(attachments)
    .values({ projectId: pid, storageKey: key, fileName: name, contentType: 'text/plain', sizeBytes: Buffer.byteLength(body), extractedText: body, noAi: opts.noAi ?? false, uploadedBy: dev.id })
    .returning()
  return a!.id
}

async function readObject(key: string): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of await deps.storage.get(key)) chunks.push(Buffer.from(c as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  dev = await person('dev')
  pm = await person('pm')
  other = await person('other')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Monthly status', ownerId: dev.id, currentStepKey: 'dev' }).returning()
  itemId = w!.id
})

afterEach(async () => {
  await drain()
})

describe('files a runner hands back (§7)', () => {
  it('a deck is listed only to runners that send tools, and an office format only to runners with office', async () => {
    const html = await createAgentTask(deps, dev, itemId, { presetKey: 'deck', goal: 'Deck for the monthly status', artifactFormat: 'html' })
    const pptx = await createAgentTask(deps, dev, itemId, { presetKey: 'deck', goal: 'Deck for the steering meeting', artifactFormat: 'pptx' })
    expect(await row(html)).toMatchObject({ route: 'runner', artifactFormat: 'html', needs: [], outputs: ['report', 'artifact'] })
    expect(await row(pptx)).toMatchObject({ route: 'runner', artifactFormat: 'pptx', needs: ['office'] })
    await expect(createAgentTask(deps, dev, itemId, { presetKey: 'deck', goal: 'A deck as a sheet', artifactFormat: 'xlsx' })).rejects.toMatchObject({
      statusCode: 422,
      body: { reason: 'format_not_offered' },
    })
    const rc = await runner(dev)
    const ids = async (tools?: string[]) =>
      (await listAvailableTasks(deps, rc, { agent: { repos: [], ...(tools ? { tools } : {}) } })).map((t) => (t as { taskId: string }).taskId).sort()
    expect(await ids()).toEqual([])
    expect(await ids([])).toEqual([html])
    expect(await ids(['office'])).toEqual([html, pptx].sort())
  })

  it('attach_artifact stores drafts (fonts in HTML, a PDF preview); keep makes them files of the project, limits hold', async () => {
    const id = await createAgentTask(deps, dev, itemId, { presetKey: 'deck', goal: 'Deck for the monthly status', artifactFormat: 'html' })
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    const pack = await getAgentContextPack(deps as never, rc, runId)
    expect(pack.text).toContain('out/')
    const tpl = await agentArtifactTemplate(deps, rc, { runId })
    expect(tpl).toMatchObject({ format: 'html' })
    expect(tpl.files.length).toBeGreaterThan(0)

    const html = '<html><head><style>/*yoda:fonts*/</style></head><body><h1>สถานะโครงการ</h1></body></html>'
    const { attachmentId } = await agentAttachArtifact(deps, rc, { runId, fileName: 'deck.html', title: 'สไลด์สถานะ', content: html })
    const { attachmentId: pdfId } = await agentAttachArtifact(deps, rc, { runId, fileName: 'deck.pdf', contentBase64: Buffer.from('%PDF-1.4 x').toString('base64'), previewOf: 'deck.html' })
    await expect(agentAttachArtifact(deps, rc, { runId, fileName: 'deck.exe', content: 'x' })).rejects.toMatchObject({ body: { reason: 'artifact_invalid' } })
    await expect(agentAttachArtifact(deps, rc, { runId, fileName: 'a.md', content: 'x', contentBase64: 'eA==' })).rejects.toMatchObject({ body: { reason: 'artifact_invalid' } })

    const [a] = await deps.db.select().from(attachments).where(eq(attachments.id, attachmentId))
    expect(a).toMatchObject({ agentTaskId: id, draft: true, format: 'html', title: 'สไลด์สถานะ', previewAttachmentId: pdfId, projectId, workItemId: itemId, uploadedBy: dev.id })
    expect(a!.extractedText).toContain('สถานะโครงการ')
    expect(await readObject(a!.storageKey)).toContain('@font-face')
    expect(await listAttachments(deps.db, projectId, { workItemId: itemId })).toEqual([])

    await agentSubmit(deps, rc, { runId, text: 'Done\n<!--yoda-result {"summary":"Deck","confidence":"high"}-->' })
    const view = await getAgentTask(deps.db, dev, id)
    expect(view.artifacts.map((f) => [f.fileName, f.draft, f.previewId])).toEqual([
      ['deck.html', true, pdfId],
      ['deck.pdf', true, null],
    ])
    await expect(agentAttachArtifact(deps, rc, { runId, fileName: 'late.md', content: 'x' })).rejects.toMatchObject({ statusCode: 409 })
    await decideAgentTask(deps, dev, id, 'accept')
    expect((await listAttachments(deps.db, projectId, { workItemId: itemId })).map((f) => f.fileName).sort()).toEqual(['deck.html', 'deck.pdf'])
  })

  it('at most 10 files a task; discard removes the drafts and their objects', async () => {
    const id = await createAgentTask(deps, dev, itemId, { presetKey: 'deck', goal: 'Deck for the monthly status', artifactFormat: 'html' })
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    for (let i = 0; i < 10; i++) await agentAttachArtifact(deps, rc, { runId, fileName: `s${i}.md`, content: `# ${i}` })
    await expect(agentAttachArtifact(deps, rc, { runId, fileName: 's10.md', content: 'x' })).rejects.toMatchObject({ body: { reason: 'artifact_limit' } })
    const keys = (await deps.db.select().from(attachments).where(eq(attachments.agentTaskId, id))).map((a) => a.storageKey)
    await agentSubmit(deps, rc, { runId, text: 'Done' })
    await decideAgentTask(deps, dev, id, 'discard')
    expect(await deps.db.select().from(attachments).where(eq(attachments.agentTaskId, id))).toEqual([])
    await expect(readObject(keys[0]!)).rejects.toThrow()
  })

  it('a task without the artifact output cannot attach files', async () => {
    const id = await createAgentTask(deps, dev, itemId, { presetKey: 'investigate', goal: 'Why do the numbers differ?' })
    await deps.db.update(agentTasks).set({ route: 'runner', repoIds: [] }).where(eq(agentTasks.id, id))
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    await expect(agentAttachArtifact(deps, rc, { runId, fileName: 'a.md', content: 'x' })).rejects.toMatchObject({ body: { reason: 'no_artifact_output' } })
  })
})

describe('input files', () => {
  it('a translate task needs input files of its project, usable by AI; the runner reads them as text or bytes', async () => {
    const doc = await inputFile('policy.txt', 'นโยบายการสำรองข้อมูล')
    const secret = await inputFile('secret.txt', 'x', { noAi: true })
    const [p2] = await deps.db.insert(projects).values({ name: 'Other' }).returning()
    const elsewhere = await inputFile('else.txt', 'x', { project: p2!.id })
    await expect(createAgentTask(deps, dev, itemId, { presetKey: 'translate', goal: 'Translate it to English' })).rejects.toMatchObject({
      statusCode: 422,
      body: { reason: 'input_required' },
    })
    for (const bad of [secret, elsewhere]) {
      await expect(createAgentTask(deps, dev, itemId, { presetKey: 'translate', goal: 'Translate it to English', attachmentIds: [bad] })).rejects.toThrow()
    }
    const id = await createAgentTask(deps, dev, itemId, { presetKey: 'translate', goal: 'Translate it to English', attachmentIds: [doc], artifactFormat: 'docx' })
    expect(await row(id)).toMatchObject({ attachmentIds: [doc], needs: ['office'], route: 'runner' })
    expect((await getAgentTask(deps.db, dev, id)).attachments).toEqual([{ id: doc, fileName: 'policy.txt' }])
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    expect((await getAgentContextPack(deps as never, rc, runId)).text).toContain('policy.txt')
    expect(await agentReadAttachment(deps, rc, { runId, attachmentId: doc })).toMatchObject({ fileName: 'policy.txt', text: 'นโยบายการสำรองข้อมูล' })
    const bin = await agentReadAttachment(deps, rc, { runId, attachmentId: doc, binary: true })
    expect(Buffer.from(bin.contentBase64!, 'base64').toString('utf8')).toBe('นโยบายการสำรองข้อมูล')
    await expect(agentReadAttachment(deps, rc, { runId, attachmentId: secret })).rejects.toMatchObject({ body: { reason: 'not_an_input' } })
  })
})

describe('meetings: agenda and minutes (D14)', () => {
  let agendaId: string
  let d1: string
  let d2: string
  beforeEach(async () => {
    const [a] = await deps.db.insert(agendas).values({ title: 'IT steering, December', meetingAt: new Date('2026-12-10T09:00:00+07:00'), endsAt: new Date('2026-12-10T10:00:00+07:00'), createdBy: pm.id }).returning()
    agendaId = a!.id
    const [x, y] = await deps.db
      .insert(discussions)
      .values([
        { projectId, question: 'Move the backup to the new storage?', raisedBy: pm.id, state: 'scheduled', agendaId, agendaPosition: 0 },
        { projectId, question: 'Freeze changes over New Year?', raisedBy: pm.id, state: 'scheduled', agendaId, agendaPosition: 1 },
      ])
      .returning()
    d1 = x!.id
    d2 = y!.id
    // 1.58: a topic is on a meeting through its agenda item.
    await deps.db.insert(agendaItems).values([
      { agendaId, discussionId: d1, position: 0 },
      { agendaId, discussionId: d2, position: 1 },
    ])
  })

  it('an md agenda runs on the gateway with the meeting in its brief and hands back the Markdown file', async () => {
    await expect(createProjectAgentTask(deps, dev, projectId, { presetKey: 'agenda', goal: 'Agenda for the steering meeting' })).rejects.toMatchObject({
      statusCode: 422,
      body: { reason: 'agenda_required' },
    })
    const id = await createProjectAgentTask(deps, dev, projectId, { presetKey: 'agenda', goal: 'Agenda for the steering meeting', agendaId })
    expect(await row(id)).toMatchObject({ route: 'gateway', artifactFormat: 'md', agendaId })
    await drain()
    const t = await getAgentTask(deps.db, dev, id)
    expect(t.state).toBe('submitted')
    expect(t.artifacts).toHaveLength(1)
    expect(t.artifacts[0]).toMatchObject({ format: 'md', draft: true })
    expect((await listAgendaAgentTasks(deps.db, dev, agendaId)).map((x) => x.id)).toEqual([id])
    await expect(listAgendaAgentTasks(deps.db, { ...other, isStaff: false }, agendaId)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('minutes: read_meeting gives the agenda; kept decisions become record_decision proposals a PM accepts', async () => {
    const id = await createProjectAgentTask(deps, dev, projectId, { presetKey: 'minutes', goal: 'Minutes of the steering meeting', agendaId, artifactFormat: 'docx' })
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    const meeting = await agentReadMeeting(deps, rc, { runId })
    expect(meeting.text).toContain('IT steering, December')
    expect(meeting.text).toContain('Move the backup to the new storage?')
    await agentAttachArtifact(deps, rc, { runId, fileName: 'minutes.docx', contentBase64: Buffer.from('PK').toString('base64') })
    await agentSubmit(deps, rc, {
      runId,
      text: 'Minutes\n<!--yoda-result {"summary":"Minutes","confidence":"medium","decisions":[{"discussionId":"' + d1 + '","text":"Move the backup in January."},{"discussionId":"00000000-0000-4000-8000-000000000099","text":"Not on the agenda"}]}-->',
    })
    expect((await row(id)).result).toMatchObject({ decisions: [{ discussionId: d1 }, {}] })
    await decideAgentTask(deps, dev, id, 'accept')
    const props = await deps.db.select().from(proposals).where(eq(proposals.kind, 'record_decision'))
    expect(props).toHaveLength(1)
    expect(props[0]!.payload).toMatchObject({ discussionId: d1, decision: 'Move the backup in January.' })
    expect((await deps.db.select().from(discussions).where(eq(discussions.id, d1)))[0]!.state).toBe('scheduled')
    await runWork(deps, { id: pm.id, kind: 'person' }, (ctx) => decideProposal(ctx, pm, props[0]!.id, { decision: 'accept' }))
    const [decided] = await deps.db.select().from(discussions).where(eq(discussions.id, d1))
    expect(decided).toMatchObject({ state: 'decided', decision: 'Move the backup in January.' })
    const [untouched] = await deps.db.select().from(discussions).where(and(eq(discussions.id, d2)))
    expect(untouched!.state).toBe('scheduled')
  })
})
