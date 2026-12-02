import type { Me } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentAttachArtifact } from '../src/agent-tasks/artifact-tools.js'
import { agentSubmit, claimAgentTask } from '../src/agent-tasks/runs.js'
import { createAgentTask, decideAgentTask, getAgentTask } from '../src/agent-tasks/service.js'
import { shareAgentTask, sharedFileOf, withdrawShare } from '../src/agent-tasks/shares.js'
import { events, notifications, people, projectMembers, projects, runners, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getMyRequestDetail } from '../src/work/queries.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp } from './support.js'

let deps: AppDeps
let dev: Me
let pm: Me
let other: Me
let requester: Me
let projectId: string
let itemId: string

async function person(username: string, staff = true): Promise<Me> {
  const db = await testDb()
  const [p] = await db
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: staff })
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

/** A deck task by `dev` on the request, with an HTML file and a PDF, submitted; kept unless `keep` is false. */
async function deckTask(keep = true): Promise<{ id: string; html: string; pdf: string }> {
  const id = await createAgentTask(deps, dev, itemId, { presetKey: 'deck', goal: 'Deck for the requester', artifactFormat: 'html' })
  const rc = await runner(dev)
  const { runId } = await claimAgentTask(deps, rc, id)
  const { attachmentId: html } = await agentAttachArtifact(deps, rc, { runId, fileName: 'deck.html', title: 'สรุปสถานะ', content: '<html><body><h1>สถานะ</h1></body></html>' })
  const { attachmentId: pdf } = await agentAttachArtifact(deps, rc, { runId, fileName: 'deck.pdf', contentBase64: Buffer.from('%PDF-1.4').toString('base64') })
  await agentSubmit(deps, rc, { runId, text: 'Internal notes: see LabReportService.\n<!--yoda-result {"summary":"Deck","confidence":"high"}-->' })
  if (keep) await decideAgentTask(deps, dev, id, 'accept')
  return { id, html, pdf }
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  dev = await person('dev')
  pm = await person('pm')
  other = await person('other')
  requester = await person('nurse', false)
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: other.id, roles: ['QC'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db
    .insert(workItems)
    .values({ projectId, templateId, title: 'Lab report shows duplicates', ownerId: dev.id, requesterId: requester.id, currentStepKey: 'dev' })
    .returning()
  itemId = w!.id
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('sharing a kept result with the requester (D9)', () => {
  it('shares a kept file and a summary; the requester sees only those, downloads the file and is notified', async () => {
    const { id, html } = await deckTask()
    expect((await getAgentTask(deps.db, dev, id)).toRequest).toBe(true)
    expect((await getMyRequestDetail(deps.db, requester, itemId)).shared).toEqual([])

    await shareAgentTask(deps, dev, id, { attachmentIds: [html], summary: 'ทีมพบสาเหตุแล้ว จะแก้ไขในรอบถัดไป' })
    const view = await getAgentTask(deps.db, dev, id)
    expect(view.shares.map((s) => s.kind).sort()).toEqual(['artifact', 'summary'])
    expect(view.shares[0]!.sharedByName).toBe('dev')

    const detail = await getMyRequestDetail(deps.db, requester, itemId)
    expect(detail.shared).toHaveLength(2)
    const file = detail.shared.find((s) => s.kind === 'artifact')!
    expect(file).toMatchObject({ title: 'สรุปสถานะ', file: { fileName: 'deck.html', contentType: 'text/html' } })
    expect(detail.shared.find((s) => s.kind === 'summary')!.text).toBe('ทีมพบสาเหตุแล้ว จะแก้ไขในรอบถัดไป')
    expect(JSON.stringify(detail)).not.toContain('LabReportService')
    expect(detail.timeline.map((e) => e.kind)).toContain('shared')
    expect((await sharedFileOf(deps.db, requester, itemId, file.id)).id).toBe(html)
    await expect(sharedFileOf(deps.db, other, itemId, file.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(sharedFileOf(deps.db, dev, itemId, file.id)).rejects.toMatchObject({ statusCode: 404 })

    const notes = await deps.db.select().from(notifications).where(eq(notifications.personId, requester.id))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ kind: 'request_update', link: `/requests/${itemId}` })

    // Sharing the same file again adds nothing.
    await shareAgentTask(deps, dev, id, { attachmentIds: [html] })
    expect((await getMyRequestDetail(deps.db, requester, itemId)).shared).toHaveLength(2)
  })

  it('only kept results and kept files of the task, only on a request, only by the starter, a PM or an admin', async () => {
    const draft = await deckTask(false)
    await expect(shareAgentTask(deps, dev, draft.id, { summary: 'x' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_kept' } })
    const kept = await deckTask()
    await expect(shareAgentTask(deps, other, kept.id, { summary: 'x' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(shareAgentTask(deps, requester, kept.id, { summary: 'x' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(shareAgentTask(deps, dev, kept.id, { attachmentIds: [draft.html] })).rejects.toMatchObject({ body: { reason: 'not_a_kept_file' } })
    await expect(shareAgentTask(deps, dev, kept.id, {})).rejects.toThrow()
    await shareAgentTask(deps, pm, kept.id, { summary: 'สรุปสำหรับผู้ขอ' })

    await deps.db.update(workItems).set({ requesterId: null }).where(eq(workItems.id, itemId))
    expect((await getAgentTask(deps.db, dev, kept.id)).toRequest).toBe(false)
    await expect(shareAgentTask(deps, dev, kept.id, { summary: 'x' })).rejects.toMatchObject({ body: { reason: 'not_a_request' } })
  })

  it('a withdrawn share disappears for the requester, timeline included, and is recorded', async () => {
    const { id, html } = await deckTask()
    await shareAgentTask(deps, dev, id, { attachmentIds: [html] })
    const [share] = (await getAgentTask(deps.db, dev, id)).shares
    await expect(withdrawShare(deps, other, share!.id)).rejects.toMatchObject({ statusCode: 403 })
    await withdrawShare(deps, pm, share!.id)
    const detail = await getMyRequestDetail(deps.db, requester, itemId)
    expect(detail.shared).toEqual([])
    expect(detail.timeline.map((e) => e.kind)).not.toContain('shared')
    await expect(sharedFileOf(deps.db, requester, itemId, share!.id)).rejects.toMatchObject({ statusCode: 404 })
    const [ev] = await deps.db.select().from(events).where(eq(events.type, 'agent_task.share_withdrawn'))
    expect(ev?.payload).toMatchObject({ agentTaskId: id, shareId: share!.id, kind: 'artifact' })
  })

  it('routes: staff share and withdraw; the requester reads and downloads; anyone else gets 404', async () => {
    const { id, html } = await deckTask()
    const app = await makeApp({ storage: deps.storage })
    try {
      const staff = await login(app, 'dev', { staff: true })
      const nurse = await login(app, 'nurse')
      const qc = await login(app, 'other', { staff: true })
      expect((await app.inject({ method: 'POST', url: `/agent-tasks/${id}/share`, headers: auth(nurse), payload: { summary: 'x' } })).statusCode).toBe(403)
      const shared = await app.inject({ method: 'POST', url: `/agent-tasks/${id}/share`, headers: auth(staff), payload: { attachmentIds: [html] } })
      expect(shared.statusCode).toBe(200)
      const shareId = shared.json().shares[0].id as string
      const detail = await app.inject({ url: `/me/requests/${itemId}`, headers: auth(nurse) })
      expect(detail.json().shared).toHaveLength(1)
      const file = await app.inject({ url: `/me/requests/${itemId}/shared/${shareId}/download`, headers: auth(nurse) })
      expect(file.statusCode).toBe(200)
      expect(file.headers['content-disposition']).toContain('deck.html')
      expect(file.body).toContain('สถานะ')
      expect((await app.inject({ url: `/me/requests/${itemId}/shared/${shareId}/download`, headers: auth(qc) })).statusCode).toBe(404)
      expect((await app.inject({ method: 'DELETE', url: `/request-shares/${shareId}`, headers: auth(nurse) })).statusCode).toBe(403)
      expect((await app.inject({ method: 'DELETE', url: `/request-shares/${shareId}`, headers: auth(staff) })).statusCode).toBe(204)
      expect((await app.inject({ url: `/me/requests/${itemId}/shared/${shareId}/download`, headers: auth(nurse) })).statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })
})
