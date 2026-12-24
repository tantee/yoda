import { knowledgeProposalKind, type DecideSkip, type KnowledgeDecide, type KnowledgeDecideResult, type Me } from '@yoda/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { HttpError } from '../auth/plugin.js'
import { errorSummary } from '../ai/gateway.js'
import { knowledgeEntries } from '../db/schema.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { confirmEntry, discardDraft } from './service.js'

const k = knowledgeEntries

/** Thrown inside the entry's own transaction: nothing of it is written. */
class Skip extends Error {
  constructor(readonly reason: DecideSkip) {
    super(reason)
  }
}

/**
 * Confirms or discards many drafts of one project (1.118.0): each in its own transaction, through the same functions,
 * checks and events as one at a time, so one that can not be decided is reported and the rest go on. An id is a text
 * the person saw (every rewrite has a new id): a draft rewritten since, or a proposal whose entry changed since it was
 * written, is skipped. Sending the same ids again changes nothing.
 */
export async function decideProposals(deps: WorkDeps, me: Me, projectId: string, input: KnowledgeDecide): Promise<KnowledgeDecideResult> {
  const out: KnowledgeDecideResult = { done: [], skipped: [] }
  for (const id of new Set(input.ids)) {
    let title = ''
    try {
      await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
        await decideOne(ctx, me, projectId, id, input, (t) => (title = t))
      })
      out.done.push(id)
    } catch (err) {
      out.skipped.push({ id, title, reason: skipOf(err, id) })
    }
  }
  return out
}

function skipOf(err: unknown, id: string): DecideSkip {
  if (err instanceof Skip) return err.reason
  if (err instanceof HttpError) {
    if (err.statusCode === 403 || err.statusCode === 404 || err.body.reason === 'memory_own_draft') return 'not_allowed'
    if (err.statusCode === 409 && !err.body.reason) return 'changed'
    return 'refused'
  }
  console.error(`knowledge-decide: entry ${id} failed: ${errorSummary(err)}`)
  return 'refused'
}

async function decideOne(ctx: WorkCtx, me: Me, projectId: string, id: string, input: KnowledgeDecide, named: (title: string) => void): Promise<void> {
  const [row] = await ctx.tx.select().from(k).where(and(eq(k.id, id), eq(k.projectId, projectId))).for('update')
  if (!row) throw new Skip('not_found')
  named(row.title)
  const live = async (lineageId: string) => (await ctx.tx.select().from(k).where(and(eq(k.lineageId, lineageId), isNull(k.supersededAt))).for('update'))[0]
  const kind = knowledgeProposalKind({ ...row, status: row.status as 'draft' | 'confirmed', supersededAt: row.supersededAt?.toISOString() ?? null })
  if (!kind) throw new Skip((await live(row.lineageId))?.status === 'draft' ? 'changed' : 'already')
  if (input.action === 'discard') {
    await discardDraft(ctx, me, id)
    return
  }
  if (!input.kinds.includes(kind)) throw new Skip('not_chosen')
  if (kind !== 'new') {
    const [target] = await ctx.tx.select({ lineageId: k.lineageId }).from(k).where(eq(k.id, row.supersedesId!))
    if (!target || (await live(target.lineageId))?.id !== row.supersedesId) throw new Skip('conflict')
  }
  await confirmEntry(ctx, me, id)
}
