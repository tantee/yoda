import { LIVE_AGENT_TASK_STATES, splitDesignDoc, type KnowledgeRepoStatus, type KnowledgeTopic, type ProjectDesignSystem } from '@yoda/shared'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { ONBOARDING_PRESET, lastReads } from '../agent-tasks/onboarding.js'
import { branchCommit } from '../agent-tasks/read-brief.js'
import type { CodeHostDeps } from '../code-hosts/connections.js'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, knowledgeEntries, projectRepos } from '../db/schema.js'

/**
 * `GET /projects/:id/knowledge/repos` (1.118.0): each linked repository, when and at which commit it was last read, and
 * whether its default branch moved since. The branch is asked of the code host now; one that does not answer is `unknown`.
 */
export async function knowledgeRepos(deps: CodeHostDeps, projectId: string): Promise<KnowledgeRepoStatus[]> {
  const { db } = deps
  const [repos, reads, live] = await Promise.all([
    db.select().from(projectRepos).where(eq(projectRepos.projectId, projectId)).orderBy(asc(projectRepos.pathWithNamespace)),
    lastReads(db, projectId),
    db
      .select({ repoIds: agentTasks.repoIds })
      .from(agentTasks)
      .where(and(eq(agentTasks.projectId, projectId), eq(agentTasks.presetKey, ONBOARDING_PRESET), inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES]))),
  ])
  const busy = new Set(live.flatMap((t) => t.repoIds))
  return Promise.all(
    repos.map(async (r): Promise<KnowledgeRepoStatus> => {
      const read = reads.find((x) => x.repoId === r.id)
      const head = read && r.defaultBranch ? await branchCommit(deps, r, r.defaultBranch) : null
      const moved = !!read && read.branch !== (r.defaultBranch ?? '')
      return {
        repoId: r.id,
        path: r.pathWithNamespace,
        webUrl: r.webUrl,
        branch: r.defaultBranch,
        state: !read ? 'never' : moved ? 'moved' : !read.commitSha || !head ? 'unknown' : read.commitSha === head ? 'current' : 'moved',
        readAt: read?.readAt?.toISOString() ?? null,
        readCommit: read?.commitSha ?? null,
        headCommit: head,
        topics: (read?.topics ?? []) as KnowledgeTopic[],
        live: busy.has(r.id),
      }
    }),
  )
}

/**
 * The project's design document (1.118.0, docs/design/design-system-structure.md): the one in force, or the first draft
 * while none is confirmed; null without one. For features that build screens: check `status` and `noAi` before use.
 */
export async function projectDesignSystem(db: Db | Tx, projectId: string): Promise<ProjectDesignSystem | null> {
  const k = knowledgeEntries
  const rows = await db.select().from(k).where(and(eq(k.projectId, projectId), eq(k.topic, 'design'), isNull(k.supersededAt)))
  const own = rows.filter((r) => !r.supersedesId)
  const doc = own.find((r) => r.status === 'confirmed') ?? own[0]
  if (!doc) return null
  return {
    entryId: doc.id,
    version: doc.version,
    status: doc.status as 'draft' | 'confirmed',
    title: doc.title,
    markdown: doc.body,
    design: splitDesignDoc(doc.body).design,
    updatedAt: doc.createdAt.toISOString(),
    noAi: doc.noAi,
    proposalId: rows.find((r) => r.supersedesId)?.id ?? null,
  }
}
