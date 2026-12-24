import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { infraSites, infraSshJobs } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// The lease step fails on every run here: the later steps of the sweep must still run (1.121.1).
vi.mock('../src/runners/claims.js', async (orig) => ({ ...(await orig<typeof import('../src/runners/claims.js')>()), expireLeases: vi.fn(async () => Promise.reject(new Error('lease step down'))) }))

let deps: AppDeps
beforeEach(async () => {
  await resetDb(await testDb())
  deps = await testDeps()
})
afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('runner-lease-sweep (1.121.1)', () => {
  it('wipes an expired one-time password even when an earlier step of the sweep fails', async () => {
    const [site] = await deps.db.insert(infraSites).values({ name: 'DC-A', fromAddresses: ['10.20.0.15'] }).returning()
    const [job] = await deps.db
      .insert(infraSshJobs)
      .values({ kind: 'bootstrap', siteId: site!.id, status: 'queued', assetIds: [], payload: { seals: [{ fingerprint: 'yr1:x', blob: 'sealed' }] }, createdAt: new Date(Date.now() - 20 * 60_000) })
      .returning()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await (deps.jobs as InlineJobQueue).runScheduled('runner-lease-sweep')
    } catch {
      // The sweep reports the failed step after the others ran.
    } finally {
      warn.mockRestore()
      error.mockRestore()
    }
    const [after] = await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.id, job!.id))
    expect(after!.status).not.toBe('queued')
    expect(JSON.stringify(after!.payload)).not.toMatch(/"blob"/)
  })
})
