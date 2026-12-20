import { RequestLabel, type Me, type RequestLabelCreate, type RequestLabelPatch } from '@yoda/shared'
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { requestLabels } from '../db/schema.js'
import { isPmOrAdmin } from '../work/engine.js'
import { recordEvent, type WorkCtx } from '../work/context.js'

/**
 * Request labels (request triage phase B, §6): the department's (admins) and each project's own (its PM). A request
 * carries labels of both sets; the AI only suggests existing ones (a new one is shown apart and a PM adds it). Labels
 * are archived, never deleted.
 */

type Conn = Db | Tx
type LabelRow = typeof requestLabels.$inferSelect

/** At most this many labels in one set (the department's, or one project's). */
export const MAX_LABELS_PER_SET = 60

const toLabel = (r: LabelRow): RequestLabel => RequestLabel.parse({ id: r.id, projectId: r.projectId, name: r.name, color: r.color, archived: r.archived })

/** The labels a request of `projectId` may carry: the department's and the project's; archived ones only with `archived`. */
export async function labelsFor(db: Conn, projectId: string | null, opts: { archived?: boolean } = {}): Promise<RequestLabel[]> {
  const rows = await db
    .select()
    .from(requestLabels)
    .where(and(projectId ? or(isNull(requestLabels.projectId), eq(requestLabels.projectId, projectId)) : isNull(requestLabels.projectId), opts.archived ? undefined : eq(requestLabels.archived, false)))
    .orderBy(asc(requestLabels.createdAt), asc(requestLabels.id))
  // The department's first, then the project's.
  return rows.sort((a, b) => Number(a.projectId !== null) - Number(b.projectId !== null)).map(toLabel)
}

/** The department's labels (Admin → request labels). */
export async function departmentLabels(db: Conn): Promise<RequestLabel[]> {
  return (await db.select().from(requestLabels).where(isNull(requestLabels.projectId)).orderBy(asc(requestLabels.createdAt), asc(requestLabels.id))).map(toLabel)
}

/** The project's own labels (project settings). */
export async function projectLabels(db: Conn, projectId: string): Promise<RequestLabel[]> {
  return (await db.select().from(requestLabels).where(eq(requestLabels.projectId, projectId)).orderBy(asc(requestLabels.createdAt), asc(requestLabels.id))).map(toLabel)
}

/**
 * `ids` as a request of `projectId` may carry them: active labels of the department or that project, in the order
 * given, duplicates dropped. 422 `unknown_label` when one is not (another project's, archived, made up).
 */
export async function checkLabelIds(db: Conn, projectId: string | null, ids: readonly string[], opts: { keep?: readonly string[] } = {}): Promise<string[]> {
  const unique = [...new Set(ids)]
  if (!unique.length) return []
  const rows = await db.select().from(requestLabels).where(inArray(requestLabels.id, unique))
  for (const id of unique) {
    const r = rows.find((x) => x.id === id)
    // A label the request already carries may stay when it was archived since (it is not added again).
    const usable = r && (r.projectId === null || r.projectId === projectId) && (!r.archived || opts.keep?.includes(id))
    if (!usable) throw new HttpError(422, { error: 'invalid_state', reason: 'unknown_label' })
  }
  return unique
}

/** Only usable ids (the AI's suggestion: unknown ones are dropped, never an error). */
export async function usableLabelIds(db: Conn, projectId: string | null, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)]
  if (!unique.length) return []
  const active = await labelsFor(db, projectId)
  return unique.filter((id) => active.some((l) => l.id === id))
}

async function setCount(tx: Tx, projectId: string | null): Promise<number> {
  return (await tx.select({ id: requestLabels.id }).from(requestLabels).where(projectId ? eq(requestLabels.projectId, projectId) : isNull(requestLabels.projectId))).length
}

/** Who may change a set: admins the department's, the project's PMs (and admins) a project's. */
async function requireSetManager(tx: Tx, me: Me, projectId: string | null): Promise<void> {
  if (projectId === null ? me.isAdmin : await isPmOrAdmin(tx, me, projectId)) return
  throw forbidden()
}

export async function createLabel(ctx: WorkCtx, me: Me, projectId: string | null, input: RequestLabelCreate): Promise<RequestLabel> {
  await requireSetManager(ctx.tx, me, projectId)
  if ((await setCount(ctx.tx, projectId)) >= MAX_LABELS_PER_SET) throw new HttpError(422, { error: 'invalid_state', reason: 'too_many_labels' })
  const [row] = await ctx.tx.insert(requestLabels).values({ projectId, name: input.name, color: input.color, createdBy: me.id }).returning()
  if (projectId) await recordEvent(ctx, { type: 'request.label_changed', projectId, workItemId: null, taskId: null, payload: { labelId: row!.id, created: true } })
  return toLabel(row!)
}

export async function patchLabel(ctx: WorkCtx, me: Me, id: string, patch: RequestLabelPatch): Promise<RequestLabel> {
  const [row] = await ctx.tx.select().from(requestLabels).where(eq(requestLabels.id, id)).for('update')
  if (!row) throw notFound()
  // A project's label is not found by someone who may not manage it (no hint it exists).
  if (row.projectId !== null && !(await isPmOrAdmin(ctx.tx, me, row.projectId))) throw notFound()
  await requireSetManager(ctx.tx, me, row.projectId)
  const set: Partial<typeof requestLabels.$inferInsert> = {}
  if (patch.name !== undefined) set.name = patch.name
  if (patch.color !== undefined) set.color = patch.color
  if (patch.archived !== undefined) set.archived = patch.archived
  if (!Object.keys(set).length) return toLabel(row)
  const [updated] = await ctx.tx.update(requestLabels).set(set).where(eq(requestLabels.id, id)).returning()
  if (row.projectId) await recordEvent(ctx, { type: 'request.label_changed', projectId: row.projectId, workItemId: null, taskId: null, payload: { labelId: id, fields: Object.keys(set) } })
  return toLabel(updated!)
}
