import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { Task, WorkItemDetail } from '@yoda/shared'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Tx } from '../src/db/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, withRev, type Who } from './support.js'

/**
 * Migration 0114 (teammates on any task, security review of #212 L3): the 1.98 workspace teammates move onto the team
 * of the task their workspace is bound to. Run on a database put back to the 1.105 shape inside one transaction that
 * is rolled back at the end (DDL is transactional in Postgres), so the shared test database is left as it was.
 */

const split = (file: string) =>
  readFileSync(new URL(`../drizzle/${file}`, import.meta.url), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean)

/** The 1.105 tables 0114 replaces: `workspace_members` and `workspaces.owner_id`, as 0109 made them. */
const SHAPE_1105 = split('0109_workspace_teammates.sql').filter((s) => /workspace_members|"owner_id"/.test(s) && !s.startsWith('UPDATE'))

class Rollback extends Error {}

let app: FastifyInstance
let queue: InlineJobQueue
let pm: Who
let ba: Who
let dev: Who
let qa: Who
let nurse: Who

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })
const latest = async (id: string, key: string): Promise<Task> =>
  ((await call(pm, 'GET', `/work-items/${id}`)).json() as WorkItemDetail).tasks.filter((t) => t.templateTaskKey === key).at(-1)!

describe('migration 0114', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    queue = new InlineJobQueue({ ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'notify-deliver'] as never })
    app = await makeApp({ jobs: queue, bus: new LiveBus(), config: testConfig() })
    const admin = await login(app, 'boss', { staff: true })
    pm = await login(app, 'pm', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    qa = await login(app, 'qa', { staff: true })
    nurse = await login(app, 'nurse1')
    const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
    for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']], [qa, ['QC']]] as [Who, string[]][]) {
      expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
    }
    projectId = id
  }, 60_000)
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })
  let projectId = ''

  it('moves each workspace teammate onto its task\'s slot: removed and kept rows too, the owner kept; unbound ones go', async () => {
    const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
    const itemId = (res.json() as WorkItemDetail).id
    const drive = async (key: string, who: Who, result: Record<string, unknown>) => {
      const t = await latest(itemId, key)
      if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
      const r = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
      expect(r.statusCode, `${key}: ${r.body}`).toBe(200)
      await acceptStepAdvance(app, pm, itemId)
    }
    await drive('accept-intake', pm, { text: '', decision: 'approve' })
    await drive('draft-requirements', ba, { text: 'ข้อกำหนด' })
    const d = await latest(itemId, 'draft-requirements')
    await (await testDb()).execute(sql`update tasks set result = ${JSON.stringify({ text: 'ข้อกำหนด', attachmentIds: [], data: { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทร', ac: [] }], outOfScope: [], openQuestions: [] } })}::jsonb where id = ${d.id}`)
    await drive('answer-questions', nurse, { text: 'ไม่นับ', data: { view: 'questions', version: 1, answers: [] } })
    const clarify = await latest(itemId, 'clarify-requirements')
    if (clarify.assigneeId !== ba.id) expect((await call(pm, 'POST', `/tasks/${clarify.id}/assign`, { personId: ba.id })).statusCode).toBe(200)
    const opened = await call(ba, 'POST', `/tasks/${clarify.id}/workspace`)
    expect(opened.statusCode, opened.body).toBe(200)
    const wsId = (opened.json() as { id: string }).id

    const db = await testDb()
    const err = await db
      .transaction(async (tx: Tx) => {
        const q = async <T>(s: ReturnType<typeof sql>) => (await tx.execute(s)) as unknown as T[]
        // Back to 1.105: no task teams; the workspace teammates and the workspace's owner.
        await tx.execute(sql.raw('DROP TABLE "task_teammates", "task_teams" CASCADE'))
        for (const s of SHAPE_1105) await tx.execute(sql.raw(s))
        await tx.execute(sql`update workspaces set owner_id = ${ba.id} where id = ${wsId}`)
        // A second workspace of the item bound to no task (its task was deleted): its teammate has no slot.
        const [lost] = await q<{ id: string }>(sql`
          insert into workspaces select (jsonb_populate_record(null::workspaces, to_jsonb(w) || jsonb_build_object('id', gen_random_uuid(), 'kind', 'design', 'task_id', null))).*
          from workspaces w where w.id = ${wsId} returning id`)
        const kept = new Date(Date.now() + 3 * 86_400_000)
        await tx.execute(sql`insert into workspace_members (workspace_id, person_id, added_by, note) values (${wsId}, ${dev.id}, ${ba.id}, 'หน้าจอนัด')`)
        await tx.execute(sql`insert into workspace_members (workspace_id, person_id, kept_until) values (${wsId}, ${pm.id}, ${kept.toISOString()})`)
        await tx.execute(sql`insert into workspace_members (workspace_id, person_id, added_by, removed_at, removed_by, removed_reason) values (${wsId}, ${qa.id}, ${ba.id}, now(), ${ba.id}, 'removed')`)
        await tx.execute(sql`insert into workspace_members (workspace_id, person_id, added_by) values (${lost!.id}, ${qa.id}, ${ba.id})`)

        for (const s of split('0114_task_teammates.sql')) await tx.execute(sql.raw(s))

        const teams = await q<{ id: string; work_item_id: string; template_task_key: string; step_key: string; owner_id: string | null; project_id: string }>(sql`select * from task_teams`)
        expect(teams).toEqual([expect.objectContaining({ work_item_id: itemId, template_task_key: 'clarify-requirements', step_key: clarify.stepKey, owner_id: ba.id, project_id: projectId })])
        const rows = await q<{ person_id: string; note: string | null; added_by: string | null; kept_until: Date | null; removed_at: Date | null; removed_reason: string | null; team_id: string }>(sql`select * from task_teammates order by person_id`)
        const by = new Map(rows.map((r) => [r.person_id, r]))
        expect(rows.every((r) => r.team_id === teams[0]!.id)).toBe(true)
        expect(by.get(dev.id)).toMatchObject({ note: 'หน้าจอนัด', added_by: ba.id, removed_at: null, kept_until: null })
        expect(new Date(by.get(pm.id)!.kept_until!).getTime()).toBe(kept.getTime())
        // qa: the removed row comes as history; the row of the unbound workspace does not come at all.
        expect(rows.filter((r) => r.person_id === qa.id)).toEqual([expect.objectContaining({ removed_reason: 'removed' })])
        expect(rows).toHaveLength(3)
        // The 1.105 table and column are gone.
        expect(await q(sql`select 1 from information_schema.tables where table_name = 'workspace_members'`)).toEqual([])
        expect(await q(sql`select 1 from information_schema.columns where table_name = 'workspaces' and column_name = 'owner_id'`)).toEqual([])
        throw new Rollback()
      })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Rollback)
    // Rolled back: the current tables are as they were.
    expect(((await db.execute(sql`select 1 from information_schema.tables where table_name = 'task_teams'`)) as unknown[]).length).toBe(1)
  })
})
