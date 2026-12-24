import { KNOWLEDGE_TOPIC_GUIDE, KNOWLEDGE_TOPICS } from '@yoda/shared'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import { hostForRepo, repoRef, type CodeHostDeps } from '../code-hosts/connections.js'
import type { Db } from '../db/client.js'
import { knowledgeEntries, knowledgeOnboardings, projectRepos } from '../db/schema.js'
import { ONBOARDING_PRESET, reviewable } from './onboarding.js'
import { taskEntries } from './knowledge.js'
import type { AgentTaskRow } from './service.js'

/** How long core waits for a code host to say where a branch is. */
export const HEAD_TIMEOUT_MS = 5000

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200)

/**
 * "What to read" of a codebase read (1.118.0): what to look for in each repository, the entries to check and how, what
 * Yoda already has (so it is not written again) and the drafts people dropped.
 */
export async function readBrief(db: Db, task: AgentTaskRow): Promise<string> {
  const k = knowledgeEntries
  const rows = await db
    .select({ path: projectRepos.pathWithNamespace, topics: knowledgeOnboardings.topics, review: knowledgeOnboardings.review })
    .from(knowledgeOnboardings)
    .innerJoin(projectRepos, eq(projectRepos.id, knowledgeOnboardings.repoId))
    .where(eq(knowledgeOnboardings.agentTaskId, task.id))
    .orderBy(asc(projectRepos.pathWithNamespace))
  const topics = KNOWLEDGE_TOPICS.filter((t) => rows.some((r) => r.topics.includes(t)))
  const lines = ['# What to read', '']
  for (const r of rows) {
    const what = [...KNOWLEDGE_TOPICS.filter((t) => r.topics.includes(t)), ...(r.review ? ['check existing knowledge'] : [])]
    lines.push(`- ${r.path}: ${what.join(', ')}`)
  }
  lines.push('')
  for (const t of topics) lines.push(`## Topic: ${t}`, '', KNOWLEDGE_TOPIC_GUIDE[t], '')

  const review = await taskEntries(db, task)
  if (review.length) {
    lines.push(
      `# Existing knowledge to check (${review.length})`,
      '',
      ...(task.knowledgeLeft ? [`${task.knowledgeLeft} more entries wait for the next read: do not look for them, and say in the report that they were not checked.`, ''] : []),
      'list_stale_knowledge gives the full text and sources, 20 at a time (use offset for the next page). Do not trust an entry: check every claim against the code, then do exactly one of these for it:',
      '- Still correct: mark_knowledge_checked with the commit. People see nothing. A better wording is not a reason to change it.',
      '- Something in it is wrong or missing: write_knowledge with supersedes, the full corrected text, sources, and `reason` (what changed in the code, one or two sentences). Keep every part that is still right word for word, so people see only the real difference.',
      '- No longer true and nothing replaces it (the feature or file is gone): write_knowledge with supersedes, noLongerTrue: true and `reason`; the title and body are not used.',
      '- Not about these repositories, or you cannot tell: leave it alone and say so in the report.',
      'The entry in force stays as it is until a person accepts your proposal. One marked [draft] was written by an earlier read and nobody confirmed it: supersedes rewrites it in place.',
      '',
      ...review.map((e) => `- \`${e.id}\` ${oneLine(e.title)}${e.topic === 'design' ? ' [the design document]' : ''}${e.status === 'draft' ? ' [draft]' : ''}${e.due === 'source_changed' ? ' (a cited file changed)' : ''}`),
      '',
    )
  }
  if (topics.length) {
    const listed = new Set(review.map((e) => e.id))
    const others = (
      await db.select({ id: k.id, title: k.title }).from(k).where(reviewable(task.projectId)).orderBy(desc(k.createdAt)).limit(200)
    ).filter((e) => !listed.has(e.id))
    if (others.length) lines.push('# Already in Yoda (do not write these again)', '', ...others.slice(0, 100).map((e) => `- ${oneLine(e.title)}`), '')
    const dropped = await db
      .select({ title: k.title })
      .from(k)
      .where(
        and(
          eq(k.projectId, task.projectId),
          eq(k.status, 'draft'),
          eq(k.sourceKind, 'ai'),
          isNull(k.supersedesId),
          sql`${k.sourceRef} in (select t.id::text from agent_tasks t where t.project_id = ${task.projectId} and t.preset_key = ${ONBOARDING_PRESET})`,
          sql`not exists (select 1 from knowledge_entries n where n.lineage_id = ${k.lineageId} and n.version > ${k.version})`,
          sql`${k.supersededAt} is not null`,
        ),
      )
      .orderBy(desc(k.supersededAt))
      .limit(40)
    if (dropped.length) lines.push('# Dropped by people (do not propose these again)', '', ...dropped.map((e) => `- ${oneLine(e.title)}`), '')
  }
  return lines.join('\n')
}

/** The commit a repository's branch is at, or null when its code host is not connected or does not answer in time. */
export async function branchCommit(deps: CodeHostDeps, repo: { connectionId: string | null; externalId: number; pathWithNamespace: string; installationId: number | null }, branch: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), HEAD_TIMEOUT_MS)
    })
    const read = (async () => {
      const host = await hostForRepo(deps, repo)
      return host?.branchHead ? (await host.branchHead(repoRef(repo), branch)).toLowerCase() : null
    })()
    // A late refusal after the timeout has nobody to tell.
    read.catch(() => undefined)
    return await Promise.race([read, late])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Notes the commit each repository is at as the run gets its brief, just before the runner checks it out: a push between
 * the two shows the code as moved since the read, never as up to date when it is not. Once per run (a resumed run works
 * on in the checkout it has).
 */
export async function recordReadCommits(deps: CodeHostDeps, taskId: string, runId: string): Promise<void> {
  const rows = await deps.db
    .select({ id: knowledgeOnboardings.id, runId: knowledgeOnboardings.commitRunId, repo: projectRepos })
    .from(knowledgeOnboardings)
    .innerJoin(projectRepos, eq(projectRepos.id, knowledgeOnboardings.repoId))
    .where(eq(knowledgeOnboardings.agentTaskId, taskId))
  await Promise.all(
    rows
      .filter((r) => r.runId !== runId)
      .map(async (r) => {
        const commitSha = r.repo.defaultBranch ? await branchCommit(deps, r.repo, r.repo.defaultBranch) : null
        await deps.db
          .update(knowledgeOnboardings)
          .set({ commitSha, commitRunId: runId, branch: r.repo.defaultBranch ?? '' })
          .where(eq(knowledgeOnboardings.id, r.id))
      }),
  )
}
