import { REVIEW_COMMENT_MAX, ReviewComment, redactLog, reviewFeedback } from '@yoda/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { mergeRequests, people, reviewComments } from '../db/schema.js'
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
 * D10: records a review comment on a work item's merge request (once per host comment id; an edit updates an open
 * one). It is never sent to the AI here: only a member's "send to AI" or a `changes` decision does that. Empty
 * bodies are ignored. Returns true when something was stored.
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
      set: { body: values.body, path: values.path, line: values.line },
      // A comment already sent keeps the text that went to the AI.
      setWhere: sql`${reviewComments.state} = 'open'`,
    })
    .returning({ id: reviewComments.id })
  return rows.length > 0
}

/** The work item's review comments, oldest first, with the sender's name once sent. */
export async function reviewCommentsOf(db: Conn, workItemId: string): Promise<ReviewComment[]> {
  const rows = await db
    .select({ c: reviewComments, mrIid: mergeRequests.mrIid, mrUrl: mergeRequests.url, sentByName: people.displayName })
    .from(reviewComments)
    .innerJoin(mergeRequests, eq(mergeRequests.id, reviewComments.mergeRequestId))
    .leftJoin(people, eq(people.id, reviewComments.sentBy))
    .where(eq(reviewComments.workItemId, workItemId))
    .orderBy(asc(reviewComments.createdAt), asc(reviewComments.id))
    .limit(500)
  return rows.map(({ c, mrIid, mrUrl, sentByName }) =>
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
    }),
  )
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
    .set({ state: 'sent', sentAt: sql`now()`, sentBy: by, sentTaskId: taskId })
    .where(and(inArray(reviewComments.id, ids), eq(reviewComments.state, 'open')))
}
