import { AgentPrototypeScreen, MOCK_HTML_MAX_BYTES, UiMockupScreens, type Me } from '@yoda/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import { projectLanguages } from '../ai/language.js'
import type { Db } from '../db/client.js'
import { agentTasks, attachments, people, projectMembers, workItems } from '../db/schema.js'
import type { Storage } from '../storage/s3.js'
import { canSeeProject } from '../work/queries.js'
import { sanitizeIsolated } from '../workspace/mock-isolated.js'
import { maskMockData, mockDataProblems, mockDocument, rememberSanitized, storedMock } from '../workspace/mock.js'
import { inlinePrototypePage, protoPath, prototypeEntries } from '../workspace/screens.js'

/**
 * A UI mockup's clickable prototype (1.99.4): the mockup viewer's "เปิดต้นแบบ" opens one screen of the task's
 * `prototype.zip` in the portal's sandboxed mock frame. The page is built the way the design workspace imports a
 * runner's round (§8.2): its stylesheets and pictures inlined, sanitized in the worker thread, values shaped like real
 * identifiers masked, then wrapped with Yoda's CSP and script. Links between the prototype's pages become
 * click-throughs (`data-goto="S-<n>"`, `n` the target's place in the screen list), the frame's only way to move.
 */

type Deps = { db: Db; storage: Storage; config: Parameters<typeof projectLanguages>[1] }

/** Built pages, kept per prototype file, screen and language (a viewer opens the same few screens over and over). */
const CACHE_MAX = 24
const cache = new Map<string, AgentPrototypeScreen>()

/** For tests. */
export function clearPrototypeCache(): void {
  cache.clear()
}

/**
 * `<a href="…">` to a page of the list → `data-goto="S-<n>"` (the href dropped); every other link is left for the
 * sanitizer and the frame's script, which stop it. A listed path with its `?state=` wins over the bare page.
 */
export function prototypeClickThroughs(html: string, page: string, screens: { path: string }[]): string {
  const targets = screens.map((s) => ({ page: protoPath('', s.path.split('?')[0]!), full: s.path }))
  // Bounded (a tag of at most 2000 characters, an href of 300): linear on any page, however it is built.
  return html.replace(/<a\b[^>]{0,2000}>/gi, (tag) => {
    const m = /^(<a\b[^>]*?)\shref\s*=\s*(["'])([^"'>]{0,300})\2([^>]*>)$/i.exec(tag)
    if (!m || /\sdata-goto\s*=/i.test(tag)) return tag
    const [, pre, , ref, post] = m as unknown as [string, string, string, string, string]
    const target = protoPath(page, ref)
    if (!target) return tag
    const query = ref.split('#')[0]!.split('?')[1]
    const n = (query ? targets.findIndex((t) => t.page === target && t.full.endsWith(`?${query}`)) : -1) + 1 || targets.findIndex((t) => t.page === target) + 1
    return n ? `${pre} data-goto="S-${n}"${post}` : tag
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
  const cacheKey = `${zip.id}:${screen ?? ''}:${lang}`
  const hit = cache.get(cacheKey)
  if (hit) {
    cache.delete(cacheKey)
    cache.set(cacheKey, hit)
    return hit
  }

  const entries = await prototypeEntries(deps.storage, zip)
  const json = entries.get('screens.json')
  let listed: UiMockupScreens['screens'] = []
  try {
    const r = json ? UiMockupScreens.safeParse(JSON.parse(Buffer.from(json).toString('utf8'))) : null
    if (r?.success) listed = r.data.screens.filter((s) => { const p = protoPath('', s.path); return !!p && entries.has(p) })
  } catch {
    // Not JSON: no screens.
  }
  const entry = screen ? listed.find((s) => s.key === screen) : listed[0]
  if (!entry) throw notFound()
  const page = protoPath('', entry.path)!
  // The page is untrusted: one larger than a stored mock page is refused before any work on it.
  if ((entries.get(page)?.length ?? 0) > MOCK_HTML_MAX_BYTES) throw new HttpError(422, { error: 'bad_request', reason: 'mock_too_large' })

  let html: string
  try {
    const clean = await sanitizeIsolated(prototypeClickThroughs(inlinePrototypePage(entries, page), page, listed))
    html = storedMock(clean)
    const problems = mockDataProblems(html, { emails: await teamEmails(deps.db, task.projectId, task.workItemId), phones: [] })
    if (problems.length) html = maskMockData(html, problems)
    else rememberSanitized(html, clean)
  } catch (err) {
    const why = err instanceof Error ? err.message : ''
    if (why === 'mock_busy') throw new HttpError(429, { error: 'rate_limited', reason: 'mock_busy' })
    if (['mock_too_large', 'mock_too_complex', 'mock_timeout'].includes(why)) throw new HttpError(422, { error: 'bad_request', reason: why })
    throw err
  }
  let doc: string
  try {
    doc = await mockDocument(html, { lang })
  } catch (err) {
    if (err instanceof Error && err.message === 'mock_busy') throw new HttpError(429, { error: 'rate_limited', reason: 'mock_busy' })
    throw err
  }
  const out = AgentPrototypeScreen.parse({ screens: listed.map((s) => ({ key: s.key, title: s.title })), key: entry.key, doc })
  cache.set(cacheKey, out)
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!)
  return out
}
