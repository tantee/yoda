import { KNOWLEDGE_REVIEW_DAYS, type KnowledgeDueReason } from '@yoda/shared'
import { sql, type SQL } from 'drizzle-orm'
import type { Tx } from '../db/client.js'
import { knowledgeEntries } from '../db/schema.js'

/**
 * Knowledge due for review (agent tasks §5.4, D7): a live confirmed entry whose cited source changed (`due_at`, set
 * by a push), or that nobody has checked for longer than its project's review period (department entries: the
 * default 90 days). Checked = confirmed or edited by a person, or re-checked by a refresh run; never checked counts
 * from when the version was written.
 */
export function dueExpr(): SQL<KnowledgeDueReason | null> {
  const k = knowledgeEntries
  return sql<KnowledgeDueReason | null>`case
    when ${k.status} <> 'confirmed' or ${k.supersededAt} is not null then null
    when ${k.dueAt} is not null then coalesce(${k.dueReason}, 'source_changed')
    when coalesce(${k.checkedAt}, ${k.createdAt}) < now() - make_interval(days => coalesce(
      (select p.knowledge_review_days from projects p where p.id = ${k.projectId}), ${KNOWLEDGE_REVIEW_DAYS})) then 'review_period'
  end`
}

/** SQL condition: the entry is due for review. */
export const isDue = (): SQL => sql`(${dueExpr()}) is not null`

/** SQL condition: an AI-proposed new version waiting for a person (shown side by side, never sent to the AI). */
export const pendingVersion = (): SQL =>
  sql`(${knowledgeEntries.supersedesId} is not null and ${knowledgeEntries.status} = 'draft' and ${knowledgeEntries.supersededAt} is null)`

/** A push changed files of a repository: normalized for matching (`a/b.ts`, no leading `./` or `/`). */
export const normPath = (p: string): string => p.trim().replace(/^\.?\/+/, '')

/**
 * A push to a repository's default branch touched `paths`: live confirmed entries of the repo's project (and
 * department entries) that cite one of those files, or a folder holding one (`path` ending in `/`), are due now.
 * Returns how many entries were marked.
 */
export async function markSourcesChanged(
  tx: Tx,
  repo: { projectId: string; pathWithNamespace: string },
  paths: string[],
): Promise<number> {
  const files = [...new Set(paths.map(normPath).filter(Boolean))].slice(0, 5000)
  if (!files.length) return 0
  const k = knowledgeEntries
  const rows = await tx.execute<{ id: string }>(sql`
    update ${k} set due_at = now(), due_reason = 'source_changed'
    where ${k.supersededAt} is null and ${k.status} = 'confirmed' and ${k.dueAt} is null
      and (${k.projectId} = ${repo.projectId} or ${k.projectId} is null)
      and exists (
        select 1 from jsonb_array_elements(${k.sources}) s,
          unnest(array[${sql.join(files.map((f) => sql`${f}`), sql`, `)}]::text[]) f(path),
          lateral (select regexp_replace(coalesce(s->>'path', ''), '^\.?/+', '') as path) src
        where s ? 'repo' and lower(s->>'repo') = lower(${repo.pathWithNamespace}) and src.path <> ''
          and (src.path = f.path or (right(src.path, 1) = '/' and left(f.path, length(src.path)) = src.path))
      )
    returning ${k.id}`)
  return [...rows].length
}

/** Changed files of a push's commits (GitLab and GitHub both list `added`, `modified` and `removed`). */
export function pushedFiles(commits: { added?: string[] | null; modified?: string[] | null; removed?: string[] | null }[]): string[] {
  const out = new Set<string>()
  for (const c of commits) for (const list of [c.added, c.modified, c.removed]) for (const p of list ?? []) out.add(p)
  return [...out]
}
