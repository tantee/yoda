import { createHash } from 'node:crypto'
import { AgentPrototypeScreen, type Me } from '@yoda/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import { projectLanguages } from '../ai/language.js'
import type { Db } from '../db/client.js'
import { agentTasks, attachments, people, projectMembers, workItems } from '../db/schema.js'
import type { Storage } from '../storage/s3.js'
import { canSeeProject } from '../work/queries.js'
import { sanitizeIsolated } from '../workspace/mock-isolated.js'
import { maskMockData, mockDataProblems, mockDocument, rememberSanitized, storedMock } from '../workspace/mock.js'
import { buildPrototypeIsolated, PrototypeRefused } from '../workspace/prototype-isolated.js'
import { prototypeBytes } from '../workspace/screens.js'

export { prototypeClickThroughs } from '../workspace/prototype-zip.js'

/**
 * A UI mockup's clickable prototype (1.99.4): the mockup viewer's "เปิดต้นแบบ" opens one screen of the task's
 * `prototype.zip` in the portal's sandboxed mock frame. The page is built the way the design workspace imports a
 * runner's round (§8.2): its stylesheets and pictures inlined, sanitized in the worker thread, values shaped like real
 * identifiers masked, then wrapped with Yoda's CSP and script. Links between the prototype's pages become
 * click-throughs (`data-goto="S-<n>"`, `n` the target's place in the screen list), the frame's only way to move.
 *
 * Security review of PR #199 (B1, M1, L1, L3): the zip is read, and every page of the list made self-contained, once
 * per zip in the prototype worker (prototype-isolated.ts: real sizes counted, one at a time, a time and heap limit);
 * the outcome is kept per zip, refusals and the screen list included, so an unknown `?screen=` or a refused page is
 * answered without reading the zip again. A page is sanitized in the background lane (imports' share of the
 * sanitizer), and the finished page is kept per screen, language and the team's emails (masked), for ten minutes.
 */

type Deps = { db: Db; storage: Storage; config: Parameters<typeof projectLanguages>[1] }

/** At most this many screens of a zip are shown (`UiMockupScreens`). */
const SCREENS_MAX = 12
type ZipOutcome =
  | { ok: true; screens: { key: string; title: string }[]; pages: Record<string, { html: string } | { refused: string }> }
  | { ok: false; reason: string }
type Kept<T> = { until: number; value: Promise<T> }
/** Per zip (attachment id): what the worker made of it. A zip never changes, so only a time limit is short-lived. */
const ZIPS_MAX = 8
const zips = new Map<string, Kept<ZipOutcome>>()
/** Per zip, screen, language and team emails: the finished page, or why it was refused. */
const DOCS_MAX = 24
const DOC_TTL_MS = 10 * 60_000
const docs = new Map<string, Kept<{ doc: string } | { refused: string }>>()
/** A time limit may be the host's load, not the zip: kept a minute only. */
const RETRY_MS = 60_000

/** For tests. */
export function clearPrototypeCache(): void {
  zips.clear()
  docs.clear()
}

/** The kept value, or `make()` kept (single flight: views at the same moment share one build). Busy is never kept. */
function keep<T>(map: Map<string, Kept<T>>, key: string, max: number, ttl: (v: T) => number, make: () => Promise<T>): Promise<T> {
  const hit = map.get(key)
  if (hit && hit.until > Date.now()) {
    map.delete(key)
    map.set(key, hit)
    return hit.value
  }
  const value = make()
  const entry: Kept<T> = { until: Infinity, value }
  map.set(key, entry)
  while (map.size > max) map.delete(map.keys().next().value!)
  value.then(
    (v) => {
      entry.until = Date.now() + ttl(v)
    },
    () => {
      if (map.get(key) === entry) map.delete(key)
    },
  )
  return value
}

const busy = () => new HttpError(429, { error: 'rate_limited', reason: 'mock_busy' })
/** A refusal as the portal reads it: too large or too complex (the screenshots stay), else unreadable. */
function refused(reason: string): HttpError {
  if (reason === 'page_missing') return notFound()
  const shown = ['zip_too_large', 'zip_too_many', 'mock_too_large'].includes(reason) ? 'mock_too_large' : ['mock_too_complex', 'mock_timeout'].includes(reason) ? reason : 'prototype_unreadable'
  return new HttpError(422, { error: 'bad_request', reason: shown })
}

async function zipOutcome(deps: Deps, zip: { id: string; storageKey: string; sizeBytes: number }): Promise<ZipOutcome> {
  return keep(zips, zip.id, ZIPS_MAX, (v) => (!v.ok && v.reason === 'mock_timeout' ? RETRY_MS : Infinity), async () => {
    const bytes = await prototypeBytes(deps.storage, zip)
    if (!bytes) return { ok: false, reason: 'zip_too_large' }
    try {
      const built = await buildPrototypeIsolated(bytes, { keys: null, max: SCREENS_MAX, view: true })
      return { ok: true, screens: built.screens.map((s) => ({ key: s.key, title: s.title || s.key })), pages: built.pages }
    } catch (err) {
      if (err instanceof PrototypeRefused) return { ok: false, reason: err.message }
      if (err instanceof Error && err.message === 'mock_timeout') return { ok: false, reason: 'mock_timeout' }
      throw err
    }
  })
}

async function teamEmails(db: Db, projectId: string, workItemId: string | null): Promise<string[]> {
  const rows = await db.select({ email: people.email }).from(projectMembers).innerJoin(people, eq(people.id, projectMembers.personId)).where(eq(projectMembers.projectId, projectId))
  const [item] = workItemId ? await db.select({ email: people.email }).from(workItems).innerJoin(people, eq(people.id, workItems.requesterId)).where(eq(workItems.id, workItemId)) : []
  return [...rows.map((r) => r.email ?? ''), item?.email ?? ''].filter(Boolean)
}

/** `GET /agent-tasks/:id/prototype?screen=`: staff who see the project; 404 when the task has no prototype or screen. */
export async function prototypeScreen(deps: Deps, me: Me, id: string, screen: string | null): Promise<AgentPrototypeScreen> {
  if (!me.isStaff) throw forbidden()
  const [task] = await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id))
  if (!task || !(await canSeeProject(deps.db, me, task.projectId))) throw notFound()
  const [zip] = await deps.db
    .select({ id: attachments.id, storageKey: attachments.storageKey, sizeBytes: attachments.sizeBytes })
    .from(attachments)
    .where(and(eq(attachments.agentTaskId, task.id), eq(attachments.fileName, 'prototype.zip'), isNull(attachments.purgedAt)))
  if (!zip) throw notFound()
  const lang = (await projectLanguages(deps.db, deps.config, task.projectId)).team
  let outcome: ZipOutcome
  try {
    outcome = await zipOutcome(deps, zip)
  } catch (err) {
    if (err instanceof Error && err.message === 'mock_busy') throw busy()
    throw err
  }
  if (!outcome.ok) throw refused(outcome.reason)
  // An unknown screen is answered from the kept list: the zip is not read again.
  const key = screen ?? outcome.screens[0]?.key
  const built = key ? outcome.pages[key] : undefined
  if (!key || !built) throw notFound()
  if ('refused' in built) throw refused(built.refused)

  // The team's emails are in the key (L3): a member added later is masked at once, not when the page is evicted.
  const emails = await teamEmails(deps.db, task.projectId, task.workItemId)
  const emailKey = createHash('sha256').update([...emails].sort().join('\n')).digest('hex').slice(0, 16)
  let page: { doc: string } | { refused: string }
  try {
    page = await keep(docs, `${zip.id}:${key}:${lang}:${emailKey}`, DOCS_MAX, (v) => ('refused' in v && v.refused === 'mock_timeout' ? RETRY_MS : DOC_TTL_MS), async () => {
      try {
        // The background lane (L1): a prototype never holds the workers the design workspace's views come first to.
        const clean = await sanitizeIsolated(built.html, { wait: true })
        let html = storedMock(clean)
        const problems = mockDataProblems(html, { emails, phones: [] })
        if (problems.length) html = maskMockData(html, problems)
        else rememberSanitized(html, clean)
        return { doc: await mockDocument(html, { lang }) }
      } catch (err) {
        const why = err instanceof Error ? err.message : ''
        if (['mock_too_large', 'mock_too_complex', 'mock_timeout'].includes(why)) return { refused: why }
        throw err
      }
    })
  } catch (err) {
    if (err instanceof Error && err.message === 'mock_busy') throw busy()
    throw err
  }
  if ('refused' in page) throw refused(page.refused)
  return AgentPrototypeScreen.parse({ screens: outcome.screens, key, doc: page.doc })
}
