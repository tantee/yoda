import { REVIEW_COMMENT_MAX, ReviewComment, redactLog, reviewFeedback, type ReviewCommentQuery } from '@yoda/shared'
import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { mergeRequests, people, projectMembers, reviewComments } from '../db/schema.js'
import { stripCommentMarkers } from '../gitlab/issue-section.js'

type Conn = Db | Tx
type CommentRow = typeof reviewComments.$inferSelect

/** One review comment from the code host, as a webhook reports it. */
export type IncomingReviewComment = {
  mergeRequestId: string
  workItemId: string
  externalId: string
  author: string
  body: string
  path: string | null
  line: number | null
  url: string | null
}

/**
 * D10: records a review comment on a work item's merge request (once per host comment id). It is never sent to the
 * AI here: only a member's "send to AI" or a `changes` decision does that. Empty bodies are ignored. An edit on the
 * code host that changes the text bumps `version` and sets `editedAt`; an edited comment that was already sent opens
 * again ("แก้ไขแล้ว — ต้องดูใหม่"), since the AI got the old text. Returns true when something was stored.
 */
export async function recordReviewComment(tx: Tx, c: IncomingReviewComment): Promise<boolean> {
  const body = [...stripCommentMarkers(c.body).trim()].slice(0, REVIEW_COMMENT_MAX).join('')
  if (!body) return false
  const values = {
    workItemId: c.workItemId,
    mergeRequestId: c.mergeRequestId,
    externalId: c.externalId.slice(0, 100),
    author: c.author.slice(0, 200) || '?',
    body,
    path: c.path ? c.path.slice(0, 500) : null,
    line: c.line && c.line > 0 ? c.line : null,
    url: c.url ? c.url.slice(0, 1000) : null,
  }
  const rows = await tx
    .insert(reviewComments)
    .values(values)
    .onConflictDoUpdate({
      target: [reviewComments.mergeRequestId, reviewComments.externalId],
      set: {
        body: values.body,
        path: values.path,
        line: values.line,
        version: sql`${reviewComments.version} + 1`,
        editedAt: sql`now()`,
        state: 'open',
      },
      // Only a real change of the text (a host re-sending the same note changes nothing); resolved ones stay so.
      setWhere: sql`${reviewComments.body} is distinct from excluded.body and ${reviewComments.state} in ('open', 'sent')`,
    })
    .returning({ id: reviewComments.id })
  return rows.length > 0
}

/** The comment's author matches a member of `projectId` (code host login = portal username, ignoring case). */
const fromMember = (projectId: string) => sql<boolean>`exists (
  select 1 from ${projectMembers} pm join ${people} p on p.id = pm.person_id
  where pm.project_id = ${projectId} and lower(p.username) = lower(${reviewComments.author})
)`

export type ReviewCommentPage = { comments: ReviewComment[]; total: number; openCount: number; doneCount: number; nonMemberOpen: number }

/**
 * One page of the work item's review comments (review of #112: a busy merge request must not bury the useful ones):
 * open or done, members' comments first, then newest first; `members: 'only'` hides the others.
 */
export async function reviewCommentsOf(db: Conn, item: { id: string; projectId: string }, q: ReviewCommentQuery): Promise<ReviewCommentPage> {
  const member = fromMember(item.projectId)
  const where: SQL[] = [eq(reviewComments.workItemId, item.id)]
  where.push(q.state === 'open' ? eq(reviewComments.state, 'open') : sql`${reviewComments.state} <> 'open'`)
  if (q.members === 'only') where.push(member)
  const rows = await db
    .select({ c: reviewComments, mrIid: mergeRequests.mrIid, mrUrl: mergeRequests.url, sentByName: people.displayName, fromMember: member })
    .from(reviewComments)
    .innerJoin(mergeRequests, eq(mergeRequests.id, reviewComments.mergeRequestId))
    .leftJoin(people, eq(people.id, reviewComments.sentBy))
    .where(and(...where))
    .orderBy(desc(member), desc(sql`coalesce(${reviewComments.editedAt}, ${reviewComments.createdAt})`), desc(reviewComments.id))
    .limit(q.limit)
    .offset(q.offset)
  const [counts] = await db
    .select({
      total: sql<number>`count(*) filter (where ${and(...where)})::int`,
      open: sql<number>`count(*) filter (where ${reviewComments.state} = 'open')::int`,
      done: sql<number>`count(*) filter (where ${reviewComments.state} <> 'open')::int`,
      nonMemberOpen: sql<number>`count(*) filter (where ${reviewComments.state} = 'open' and not ${member})::int`,
    })
    .from(reviewComments)
    .where(eq(reviewComments.workItemId, item.id))
  return {
    comments: rows.map(({ c, mrIid, mrUrl, sentByName, fromMember }) =>
      ReviewComment.parse({
        id: c.id,
        mergeRequestId: c.mergeRequestId,
        mrIid,
        mrUrl,
        author: c.author,
        body: c.body,
        path: c.path,
        line: c.line,
        url: c.url,
        state: c.state,
        createdAt: c.createdAt.toISOString(),
        sentAt: c.sentAt?.toISOString() ?? null,
        sentByName: sentByName ?? null,
        version: c.version,
        editedAt: c.editedAt?.toISOString() ?? null,
        fromMember: !!fromMember,
      }),
    ),
    total: counts?.total ?? 0,
    openCount: counts?.open ?? 0,
    doneCount: counts?.done ?? 0,
    nonMemberOpen: counts?.nonMemberOpen ?? 0,
  }
}

/** Open comments of the item (all, or the `ids` given), locked for sending. */
export async function openReviewComments(tx: Tx, workItemId: string, ids?: string[]): Promise<CommentRow[]> {
  return tx
    .select()
    .from(reviewComments)
    .where(and(eq(reviewComments.workItemId, workItemId), eq(reviewComments.state, 'open'), ids ? inArray(reviewComments.id, ids) : undefined))
    .orderBy(asc(reviewComments.createdAt), asc(reviewComments.id))
    .for('update')
}

/** The comments as the AI gets them: redacted (tokens, keys, IDs), each with its file and line. */
export function commentsFeedback(rows: Pick<CommentRow, 'author' | 'body' | 'path' | 'line'>[], note?: string | null): string {
  return reviewFeedback(
    rows.map((r) => ({ ...r, body: redactLog(r.body) })),
    note ? redactLog(note) : null,
  )
}

/** Marks comments sent to the code task attempt `taskId` by `by` (null: the system). */
export async function markSent(tx: Tx, ids: string[], taskId: string | null, by: string | null): Promise<void> {
  if (!ids.length) return
  await tx
    .update(reviewComments)
    .set({ state: 'sent', sentAt: sql`now()`, sentBy: by, sentTaskId: taskId, editedAt: null })
    .where(and(inArray(reviewComments.id, ids), eq(reviewComments.state, 'open')))
}
