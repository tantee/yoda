import { matchesPattern, type DefectReportCreate } from '@yoda/shared'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { attachments, defectReports, projectMembers } from '../db/schema.js'
import { productionEnvironmentPatterns } from '../gitlab/environments.js'
import { productionAppUrls } from '../projects/app-urls.js'

type Conn = Db | Tx

/**
 * The production URL patterns that apply to a report: those of its project and of every project the reporter is a
 * member of (application URLs marked production, A7, and production-tier environments, A8), as when core refuses
 * video from a production page.
 */
export async function productionRulesFor(db: Conn, projectId: string, personId: string): Promise<string[]> {
  const rows = await db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, personId))
  const ids = [...new Set([projectId, ...rows.map((r) => r.id)])]
  return [...new Set([...(await productionAppUrls(db, ids)), ...(await productionEnvironmentPatterns(db, ids))])]
}

/**
 * The URLs a report was captured from: its page, the page of each capture (1.38: a report may hold captures of
 * several pages) and the backend origins it saw (where the extension listed them).
 */
export function reportUrls(r: { page: { url: string }; backendBuilds?: { origin: string }[]; attachments?: { capture?: { page?: { url: string } } }[] }): string[] {
  const urls = [r.page.url]
  for (const a of r.attachments ?? []) if (a.capture?.page?.url && !urls.includes(a.capture.page.url)) urls.push(a.capture.page.url)
  for (const b of r.backendBuilds ?? []) {
    try {
      urls.push(new URL(b.origin).origin + '/')
    } catch {
      // not a URL: nothing to match
    }
  }
  return urls
}

/** Does any of the URLs match a production rule? */
export const onProduction = (rules: readonly string[], urls: readonly string[]): boolean => urls.some((u) => rules.some((p) => matchesPattern(p, u)))

/**
 * Is the report from a production site? The tester's flag, or core's own rules matching its page, a capture's page
 * or a backend origin it captured: the extension's claim alone is never trusted to mark a report as not production.
 */
export async function reportIsProduction(db: Conn, projectId: string, personId: string, input: Pick<DefectReportCreate, 'page' | 'backendBuilds' | 'privacy'> & Partial<Pick<DefectReportCreate, 'attachments'>>): Promise<boolean> {
  if (input.privacy.productionSite) return true
  return onProduction(await productionRulesFor(db, projectId, personId), reportUrls(input))
}

/**
 * One-time data step of 1.30.0 (owner decision on Yoda Tester files, migration `0047`): stored Tester files become
 * sendable to AI unless their report is sensitive, flagged production, or matches core's production rules now (such a
 * report is marked production). Runs once, when the migration left its `pending_data_steps` row.
 */
export async function releaseStoredTesterFiles(db: Db): Promise<{ released: number; production: number }> {
  return db.transaction(async (tx) => {
    const [pending] = await tx.execute<{ key: string }>(sql`delete from pending_data_steps where key = 'tester_files_ai' returning key`)
    if (!pending) return { released: 0, production: 0 }
    const reports = await tx
      .select({ id: defectReports.workItemId, projectId: attachments.projectId, by: defectReports.reportedBy, url: defectReports.pageUrl, backend: defectReports.backendBuilds })
      .from(defectReports)
      .innerJoin(attachments, and(eq(attachments.workItemId, defectReports.workItemId), isNotNull(attachments.role)))
      .where(and(eq(defectReports.productionSite, false), eq(defectReports.sensitive, false), eq(attachments.noAi, true)))
      .groupBy(defectReports.workItemId, attachments.projectId)
    const release: string[] = []
    const production: string[] = []
    const rulesCache = new Map<string, string[]>()
    for (const r of reports) {
      if (!r.projectId) continue
      const key = `${r.projectId}:${r.by}`
      if (!rulesCache.has(key)) rulesCache.set(key, await productionRulesFor(tx, r.projectId, r.by))
      if (onProduction(rulesCache.get(key)!, reportUrls({ page: { url: r.url }, backendBuilds: r.backend }))) production.push(r.id)
      else release.push(r.id)
    }
    if (production.length) await tx.update(defectReports).set({ productionSite: true }).where(inArray(defectReports.workItemId, production))
    if (release.length) {
      await tx
        .update(attachments)
        .set({ noAi: false })
        .where(and(inArray(attachments.workItemId, release), isNotNull(attachments.role), eq(attachments.noAi, true)))
    }
    return { released: release.length, production: production.length }
  })
}
