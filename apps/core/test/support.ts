import type { FastifyInstance } from 'fastify'
import type { SeqEventEntry, WorkItemEventsPage } from '@yoda/shared'
import { buildApp, type AppDeps } from '../src/app.js'
import { signToken } from './jwt.js'
import { and, eq } from 'drizzle-orm'
import { WorkspaceModel } from '@yoda/shared'
import { workspaceVersions } from '../src/db/schema.js'
import { modelRev } from '../src/workspace/service.js'
import { testDb, testDeps } from './helpers.js'

export async function makeApp(overrides: Partial<AppDeps> = {}): Promise<FastifyInstance> {
  const deps = await testDeps(overrides)
  return buildApp({ ...deps, config: { ...deps.config, bootstrapAdmins: ['boss'] } })
}

export type Who = { token: string; id: string }

/** Signs in (creating the person via /me). `staff` puts the user in the staff group. */
export async function login(
  app: FastifyInstance,
  username: string,
  opts: { staff?: boolean; name?: string } = {},
): Promise<Who> {
  const token = await signToken({
    sub: `sub-${username}`,
    preferred_username: username,
    name: opts.name ?? username,
    groups: opts.staff ? ['/it-dev'] : [],
  })
  const res = await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
  return { token, id: res.json().id }
}

export const auth = (w: Who) => ({ authorization: `Bearer ${w.token}` })

/**
 * `propose` projects gate each step advance behind a PM-confirmed proposal. Accepts the work item's pending
 * `step_advance` proposal as `pm` (a PM or admin), if any; returns whether one was accepted.
 */
export async function acceptStepAdvance(app: FastifyInstance, pm: Who, workItemId: string): Promise<boolean> {
  const res = await app.inject({ url: '/proposals?state=pending', headers: auth(pm) })
  if (res.statusCode !== 200) throw new Error(`GET /proposals → ${res.statusCode}`)
  const p = (res.json() as { id: string; workItemId: string | null; kind: string }[]).find(
    (x) => x.workItemId === workItemId && x.kind === 'step_advance',
  )
  if (!p) return false
  const dec = await app.inject({
    method: 'POST',
    url: `/proposals/${p.id}/decide`,
    headers: auth(pm),
    payload: { decision: 'accept' },
  })
  if (dec.statusCode !== 200) throw new Error(`accept step_advance → ${dec.statusCode} ${dec.body}`)
  return true
}

/** A work item's whole timeline, oldest first, read page by page from `GET /work-items/:id/events`. */
export async function timelineOf(app: FastifyInstance, who: Who, workItemId: string, kind: 'all' | 'key' = 'all'): Promise<SeqEventEntry[]> {
  const all: SeqEventEntry[] = []
  let before: number | null | undefined
  do {
    const query = `?limit=100&kind=${kind}${before ? `&before=${before}` : ''}`
    const res = await app.inject({ method: 'GET', url: `/work-items/${workItemId}/events${query}`, headers: auth(who) })
    if (res.statusCode !== 200) throw new Error(`timeline ${res.statusCode}`)
    const page = res.json() as WorkItemEventsPage
    all.push(...page.events)
    before = page.nextBefore
  } while (before)
  return all.reverse()
}

/**
 * A workspace edit names its base's revision (`rev`, required since 1.98.0): a test that posts `/ops` or a hand save
 * with a `base` and no `rev` key reads it as the page would have (the base version as it is now). A body with a
 * `rev` key, even undefined, is sent as written (so a test can leave it out on purpose).
 */
export async function withRev(url: string, payload: unknown): Promise<unknown> {
  const m = /^\/workspaces\/([0-9a-f-]{36})\/(ops|screens\/hand)$/.exec(url.split('?')[0]!)
  if (!m || !payload || typeof payload !== 'object' || 'rev' in payload) return payload
  const base = (payload as { base?: unknown }).base
  if (typeof base !== 'number') return payload
  const db = await testDb()
  const [v] = await db.select({ model: workspaceVersions.model }).from(workspaceVersions).where(and(eq(workspaceVersions.workspaceId, m[1]!), eq(workspaceVersions.n, base)))
  return { ...payload, rev: v ? modelRev(WorkspaceModel.parse(v.model)) : 'none' }
}

/**
 * Posts over a real connection and closes it once `began` resolves, as a closed tab does (1.117.22). Resolves when core
 * has seen the connection go, so what runs after it runs without its page.
 */
export async function postAndLeave(app: FastifyInstance, who: Who, url: string, payload: unknown, began: Promise<unknown>): Promise<void> {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address() as { port: number }
  const gone = new Promise<void>((resolve) => app.server.once('connection', (s) => s.once('close', () => resolve())))
  const page = new AbortController()
  const res = fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { ...auth(who), 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(payload), signal: page.signal }).then(
    (r) => new Error(`answered ${r.status} before the page was left`),
    () => null,
  )
  const early = await Promise.race([began.then(() => null), res])
  if (early) throw early
  page.abort()
  await gone
}
