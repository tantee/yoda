import { designAgreements, hasThai, mergeReviews } from '@yoda/shared'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { designReviewQuestions, designReviews, tasks } from '../db/schema.js'

/**
 * What a design review settled, for the work that follows (docs/design/design-review-qa.md §5): written on the design
 * approval's result when it is decided, and read from there as an input of every task made after it.
 */

type Conn = Db | Tx

/** The key of the input that carries the agreements (no template task has it). */
export const DESIGN_REVIEW_INPUT_KEY = 'design-review'
export const DESIGN_REVIEW_INPUT_TITLE = { th: 'ข้อตกลงและข้อสรุปจากการตรวจการออกแบบ', en: 'Agreements and conclusions from the design review' }

/** The review's agreements as they stand, headed in the language the review is in; empty when the task has no review or nothing was settled. */
export async function agreementsOf(db: Conn, taskId: string): Promise<string> {
  const [review] = await db.select({ body: designReviews.body, runner: designReviews.runner }).from(designReviews).where(eq(designReviews.taskId, taskId))
  const found = mergeReviews(review?.body ?? null, review?.runner?.found?.body ?? null)
  if (!found) return ''
  const rows = await db
    .select({ n: designReviewQuestions.n, question: designReviewQuestions.question, ask: designReviewQuestions.ask, state: designReviewQuestions.state, resolution: designReviewQuestions.resolution })
    .from(designReviewQuestions)
    .where(and(eq(designReviewQuestions.taskId, taskId), ne(designReviewQuestions.state, 'dropped')))
    .orderBy(asc(designReviewQuestions.n))
  const questions = rows.map((r) => ({ ...r, state: r.state as 'open' | 'checking' | 'resolved' }))
  return designAgreements({ decisions: found.decisions, questions }, hasThai(found.summary) ? 'th' : 'en')
}

export type Agreements = { taskId: string; text: string; decidedAt: Date }

/** The newest decided design review's agreements of each work item that has them. */
export async function itemAgreements(db: Conn, workItemIds: readonly string[]): Promise<Map<string, Agreements>> {
  const out = new Map<string, Agreements>()
  const ids = [...new Set(workItemIds)]
  if (!ids.length) return out
  const rows = await db
    .select({ id: tasks.id, workItemId: tasks.workItemId, text: sql<string>`${tasks.result}->>'agreements'`, at: tasks.updatedAt })
    .from(tasks)
    .where(and(inArray(tasks.workItemId, ids), inArray(tasks.state, ['accepted', 'rejected']), eq(tasks.type, 'approval'), sql`${tasks.result}->>'agreements' <> ''`))
    .orderBy(asc(tasks.updatedAt), asc(tasks.attempt))
  for (const r of rows) out.set(r.workItemId, { taskId: r.id, text: r.text, decidedAt: r.at })
  return out
}
