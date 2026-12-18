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
 * A UI mockup's clickable prototype (1.100.1): the mockup viewer's "เปิดต้นแบบ" opens one screen of the task's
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
type Kept<T> = { until: number; value: Promise<T>; settled: boolean }
/** Per zip (attachment id): what the worker made of it. A zip never changes, so only a time limit is short-lived. */
const ZIPS_MAX = 8
const zips = new Map<string, Kept<ZipOutcome>>()
/** Per zip, screen, language and team emails: the finished page, or why it was refused. */
const DOCS_MAX = 24
const DOC_TTL_MS = 10 * 60_000
const docs = new Map<string, Kept<{ doc: string } | { refused: string }>>()
/**
 * A time limit in the prototype's own worker is most likely the zip's doing (re-review of PR #199, L2): kept ten
 * minutes, so one zip built to time out costs the worker 15 s in ten minutes, not every minute.
 */
const TIMEOUT_KEEP_MS = 10 * 60_000
/**
 * Refusals and time limits (a zip's or a page's), kept apart from the LRUs above so a person cycling more zips or
 * pages than those hold cannot push them out and build them again (re-review 2 of PR #199, N1, R1). One small record
 * per zip or page; the oldest go past `REFUSALS_MAX`.
 */
const REFUSALS_MAX = 1024
type Refusal<T> = { until: number; value: T }
const zipRefusals = new Map<string, Refusal<ZipOutcome>>()
const docRefusals = new Map<string, Refusal<{ doc: string } | { refused: string }>>()
/**
 * Builds not yet kept that one person may have running at once (zip reads and page sanitizes alike), and page
 * sanitizes in all (re-review of PR #199, M1, L1, L2): past either, the view is refused as busy before anything is
 * read or queued. Views of a page someone else is building share that build and count for nobody.
 */
export const USER_BUILDS_MAX = 2
export const PAGE_BUILDS_MAX = 2
/** Page builds one person may run at once (re-review 2, N1): one, so nobody holds every page place alone. */
export const USER_PAGE_BUILDS_MAX = 1
const userBuilds = new Map<string, number>()
const userPages = new Map<string, number>()
let pageBuilds = 0

/** For tests. */
export function clearPrototypeCache(): void {
  zips.clear()
  docs.clear()
  zipRefusals.clear()
  docRefusals.clear()
}

/** Builds running now (for tests). */
export function prototypeBuildLoad(): { users: number; pages: number; zipsKept: number; docsKept: number; refusalsKept: number } {
  return { users: [...userBuilds.values()].reduce((a, b) => a + b, 0), pages: pageBuilds, zipsKept: zips.size, docsKept: docs.size, refusalsKept: zipRefusals.size + docRefusals.size }
}

/** A place for one build of `user`'s (released once), or `mock_busy`. */
function admit(user: string, page: boolean): () => void {
  const held = userBuilds.get(user) ?? 0
  const pages = userPages.get(user) ?? 0
  if (held >= USER_BUILDS_MAX || (page && (pageBuilds >= PAGE_BUILDS_MAX || pages >= USER_PAGE_BUILDS_MAX))) throw new Error('mock_busy')
  const down = (map: Map<string, number>) => {
    const left = (map.get(user) ?? 1) - 1
    if (left) map.set(user, left)
    else map.delete(user)
  }
  userBuilds.set(user, held + 1)
  if (page) {
    pageBuilds++
    userPages.set(user, pages + 1)
  }
  let done = false
  return () => {
    if (done) return
    done = true
    down(userBuilds)
    if (page) {
      pageBuilds--
      down(userPages)
    }
  }
}

/** The oldest finished entries go first; a build still running is never dropped (re-review M1: its views share it). */
function trim<T>(map: Map<string, Kept<T>>, max: number): void {
  for (const [k, e] of map) {
    if (map.size <= max) return
    if (e.settled) map.delete(k)
  }
}

/**
 * The kept value, or `make()` kept (single flight: views at the same moment share one build). `admit` is asked
 * first and may refuse (`mock_busy`, thrown before anything starts). Busy is never kept.
 */
function keep<T>(
  map: Map<string, Kept<T>>,
  refusals: { map: Map<string, Refusal<T>>; is: (v: T) => boolean },
  key: string,
  max: number,
  ttl: (v: T) => number,
  admitted: () => () => void,
  make: () => Promise<T>,
): Promise<T> {
  const no = refusals.map.get(key)
  if (no && no.until > Date.now()) return Promise.resolve(no.value)
  if (no) refusals.map.delete(key)
  const hit = map.get(key)
  if (hit && hit.until > Date.now()) {
    map.delete(key)
    map.set(key, hit)
    return hit.value
  }
  const release = admitted()
  const value = make().finally(release)
  const entry: Kept<T> = { until: Infinity, value, settled: false }
  map.delete(key)
  map.set(key, entry)
  trim(map, max)
  value.then(
    (v) => {
      entry.settled = true
      entry.until = Date.now() + ttl(v)
      if (refusals.is(v)) {
        // Kept apart, where the LRU cannot push it out (re-review 2, N1, R1).
        refusals.map.set(key, { until: entry.until, value: v })
        while (refusals.map.size > REFUSALS_MAX) refusals.map.delete(refusals.map.keys().next().value!)
        if (map.get(key) === entry) map.delete(key)
      }
      trim(map, max)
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

async function zipOutcome(deps: Deps, user: string, zip: { id: string; storageKey: string; sizeBytes: number }): Promise<ZipOutcome> {
  return keep(zips, { map: zipRefusals, is: (v) => !v.ok }, zip.id, ZIPS_MAX, (v) => (!v.ok && v.reason === 'mock_timeout' ? TIMEOUT_KEEP_MS : Infinity), () => admit(user, false), async () => {
    try {
      // Read from storage only once the worker's turn has come (re-review M1): a refused or waiting view holds no bytes.
      const built = await buildPrototypeIsolated((signal) => prototypeBytes(deps.storage, zip, signal), { keys: null, max: SCREENS_MAX, view: true })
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
    outcome = await zipOutcome(deps, me.id, zip)
  } catch (err) {
    // A stalled storage read is not the zip's fault: asked again later, like busy (re-review 2, N2).
    if (err instanceof Error && (err.message === 'mock_busy' || err.message === 'storage_timeout')) throw busy()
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
    page = await keep(docs, { map: docRefusals, is: (v) => 'refused' in v }, `${zip.id}:${key}:${lang}:${emailKey}`, DOCS_MAX, (v) => ('refused' in v && v.refused === 'mock_timeout' ? TIMEOUT_KEEP_MS : DOC_TTL_MS), () => admit(me.id, true), async () => {
      try {
        // The background lane (L1): a prototype never holds the workers the design workspace's views come first to.
        const clean = await sanitizeIsolated(built.html, { wait: true })
        let html = storedMock(clean)
        const problems = mockDataProblems(html, { emails, phones: [] })
        if (problems.length) html = maskMockData(html, problems)
        else rememberSanitized(html, clean)
        // Masked, the page is sanitized again for the frame: in the background lane too (re-review L4).
        return { doc: await mockDocument(html, { lang, wait: true }) }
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
