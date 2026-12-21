import { IssueInboxImported, RepoIssuePage, type Me } from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { invalidState, notFound, repoNotFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { projectRepos, requests, workItemRepos } from '../db/schema.js'
import type { HostIssue } from '../code-hosts/host.js'
import { importedText } from '../gitlab/import.js'
import { maskThaiIds } from './sensitive.js'
import { notify } from '../notifications/service.js'
import { lockProject } from '../projects/access.js'
import type { WorkCtx } from '../work/context.js'
import { fileRequest, requestAccess, triageOn, triagers } from './service.js'

/**
 * Request triage phase C (1.113.0, D12): issues of a project's linked repository imported into its request inbox at
 * once ("นำเข้าเป็นคำขอ"). Importing one issue as work stays as it was (a person chose it); this files one request per
 * issue, never twice for the same issue, and never for an issue a work item already has.
 */

/** What Yoda already has of these issues: the request each was imported as, the work item that links it. */
export async function importedIssues(db: Db | Tx, repoId: string, numbers: number[]): Promise<Map<number, { requestNumber: number | null; workItemId: string | null }>> {
  const out = new Map<number, { requestNumber: number | null; workItemId: string | null }>()
  if (!numbers.length) return out
  const asked = await db
    .select({ n: sql<string>`${requests.sourceRef}->'issue'->>'number'`, number: requests.number })
    .from(requests)
    .where(and(sql`${requests.sourceRef} ? 'issue'`, sql`${requests.sourceRef}->'issue'->>'repoId' = ${repoId}`, sql`(${requests.sourceRef}->'issue'->>'number')::int = any(${`{${numbers.join(',')}}`}::int[])`))
  for (const a of asked) out.set(Number(a.n), { requestNumber: a.number, workItemId: null })
  const linked = await db
    .select({ n: workItemRepos.issueIid, id: workItemRepos.workItemId })
    .from(workItemRepos)
    .where(and(eq(workItemRepos.repoId, repoId), inArray(workItemRepos.issueIid, numbers)))
  for (const l of linked) if (l.n !== null) out.set(l.n, { requestNumber: out.get(l.n)?.requestNumber ?? null, workItemId: l.id })
  return out
}

/** Only a web link is shown as one (security review PR #223 L7): anything else from the host becomes no link. */
export const webUrl = (url: string): string => (/^https?:\/\//i.test(url) ? url : '')

export async function issuePage(db: Db, repoId: string, page: { items: HostIssue[]; more: boolean }): Promise<RepoIssuePage> {
  const have = await importedIssues(db, repoId, page.items.map((i) => i.number))
  return RepoIssuePage.parse({ items: page.items.map((i) => ({ number: i.number, title: i.title, url: webUrl(i.url), imported: have.get(i.number) ?? null })), more: page.more })
}

/**
 * Files one request per issue (fetched before the transaction; `null`: not found on the host). Every member who may
 * file requests into the project may import; the project must triage requests (409 `triage_off` otherwise). The
 * project's triagers are told once.
 */
export async function importIssuesToInbox(
  ctx: WorkCtx,
  me: Me,
  projectId: string,
  repo: { id: string; path: string; host: 'gitlab' | 'github' },
  issues: { number: number; issue: HostIssue | null }[],
): Promise<IssueInboxImported> {
  const { tx } = ctx
  await lockProject(tx, projectId)
  if (!(await requestAccess(tx, me, projectId)).see) throw notFound()
  // The repo may have been unlinked while its issues were fetched (security review PR #223 L4).
  const [still] = await tx.select({ id: projectRepos.id }).from(projectRepos).where(and(eq(projectRepos.id, repo.id), eq(projectRepos.projectId, projectId)))
  if (!still) throw repoNotFound()
  if (!(await triageOn(tx, projectId))) throw invalidState('triage_off')
  const have = await importedIssues(tx, repo.id, issues.map((i) => i.number))
  const results: IssueInboxImported['results'] = []
  let filed = 0
  for (const { number, issue } of issues) {
    if (!issue) {
      results.push({ number, requestId: null, requestNumber: null, skipped: 'not_found', maskedIds: 0 })
      continue
    }
    const known = have.get(number)
    if (known) {
      results.push({ number, requestId: null, requestNumber: known.requestNumber, skipped: 'imported', maskedIds: 0 })
      continue
    }
    const raw = importedText({ title: issue.title, description: issue.body, web_url: issue.url, iid: issue.number }, repo.path)
    // No one to ask about an issue's text: national IDs in it are masked before it becomes a request (N2).
    const title = maskThaiIds(raw.title)
    const summary = maskThaiIds(raw.description)
    const r = await fileRequest(
      ctx,
      { projectId, title: title.text, summary: summary.text, source: repo.host, sourceRef: { issue: { repoId: repo.id, number, url: webUrl(issue.url).slice(0, 2000) } }, requesterId: me.id, filedBy: me.id },
      { quiet: true },
    )
    have.set(number, { requestNumber: r.number, workItemId: null })
    results.push({ number, requestId: r.id, requestNumber: r.number, skipped: null, maskedIds: title.masked + summary.masked })
    filed++
  }
  if (filed) {
    const link = `/projects/${projectId}?tab=requests`
    for (const personId of await triagers(ctx, projectId)) {
      if (personId === me.id) continue
      await notify(ctx, { personId, kind: 'proposal_pending', title: `นำเข้า issue เป็นคำขอ ${filed} รายการ รอคัดแยก`, body: repo.path, link, dedupeKey: null })
    }
  }
  return IssueInboxImported.parse({ results })
}
