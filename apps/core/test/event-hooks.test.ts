import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { events, projects } from '../src/db/schema.js'
import { onRecordedEvent, recordEvent, strictEventHooks, type WorkCtx } from '../src/work/context.js'
import { resetDb, testDb } from './helpers.js'

// Re-review of #193, N5 (1.98.1): a hook runs (in its savepoint) only after the event types it names, and its failure
// is thrown in tests, logged in production.
const seen: string[] = []
let fail = false
onRecordedEvent(['workspace.opened', 'workspace.enabled'], async (ctx, e) => {
  seen.push(e.type)
  await ctx.tx.insert(projects).values({ name: 'made by the hook' })
  if (fail) throw new Error('hook broke')
})

const ctxOf = (tx: WorkCtx['tx']): WorkCtx => ({ tx, actorId: null, actorKind: 'system', emitted: [], jobs: [], dailyTaskCap: 5, channels: [] })

describe('event hooks', () => {
  let projectId: string
  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    const [p] = await db.insert(projects).values({ name: 'P' }).returning()
    projectId = p!.id
    seen.length = 0
    fail = false
  })
  afterEach(() => {
    strictEventHooks.on = true
    vi.restoreAllMocks()
  })

  it('runs only after its own event types', async () => {
    const db = await testDb()
    await db.transaction(async (tx) => {
      const ctx = ctxOf(tx)
      await recordEvent(ctx, { type: 'task.assigned', projectId, workItemId: null, taskId: null })
      await recordEvent(ctx, { type: 'workspace.opened', projectId, workItemId: null, taskId: null })
    })
    expect(seen).toEqual(['workspace.opened'])
    expect(await db.select().from(projects).where(eq(projects.name, 'made by the hook'))).toHaveLength(1)
  })

  it('tests see a failing hook', async () => {
    expect(strictEventHooks.on).toBe(true)
    fail = true
    const db = await testDb()
    await expect(db.transaction(async (tx) => recordEvent(ctxOf(tx), { type: 'workspace.enabled', projectId, workItemId: null, taskId: null }))).rejects.toThrow('hook broke')
  })

  it('production logs a failing hook and undoes only its work, never the event', async () => {
    strictEventHooks.on = false
    fail = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const db = await testDb()
    await db.transaction(async (tx) => recordEvent(ctxOf(tx), { type: 'workspace.enabled', projectId, workItemId: null, taskId: null }))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('hook broke'))
    expect(await db.select().from(events).where(eq(events.type, 'workspace.enabled'))).toHaveLength(1)
    expect(await db.select().from(projects).where(eq(projects.name, 'made by the hook'))).toHaveLength(0)
  })
})
