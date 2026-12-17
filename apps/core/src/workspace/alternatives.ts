import { WORKSPACE_ALTERNATIVES_MAX, WorkspaceModel, type Me, type WorkspaceAlternative } from '@yoda/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { workspaceAlternatives } from '../db/schema.js'
import { projectLanguages } from '../ai/language.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { lockWorkspace, putVersion, requireEdit, versionOf, visibleWorkspace, type AlternativeRow } from './service.js'

/**
 * Alternatives (ทางเลือก, 1.91.0, docs/design/requirements-workspace.md §6.3, D6): "ลองแบบให้พยาบาลเลื่อนแทน" forks a
 * named alternative from any version; the chat and the editor work on it while it is selected; "ใช้ทางเลือกนี้" makes
 * it the main line (a new main version equal to its head) and parks the old main line as an alternative of its own,
 * so nothing is lost. At most 3 open at a time; parked ones can be opened again.
 */

const view = (a: AlternativeRow): WorkspaceAlternative => ({ id: a.id, name: a.name, headN: a.headN, fromN: a.fromN, state: a.state as WorkspaceAlternative['state'], createdAt: a.createdAt.toISOString() })

export async function alternativesOf(db: Db | Tx, workspaceId: string): Promise<WorkspaceAlternative[]> {
  const rows = await db.select().from(workspaceAlternatives).where(eq(workspaceAlternatives.workspaceId, workspaceId)).orderBy(asc(workspaceAlternatives.createdAt))
  return rows.map(view)
}

async function openCount(tx: Tx, workspaceId: string): Promise<number> {
  const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(workspaceAlternatives).where(and(eq(workspaceAlternatives.workspaceId, workspaceId), eq(workspaceAlternatives.state, 'open')))
  return r?.n ?? 0
}

/** `POST /workspaces/:id/alternatives`: a new alternative forked from version `fromN` (no new version until it changes). */
export async function createAlternative(deps: WorkDeps, me: Me, id: string, input: { name: string; fromN: number }): Promise<WorkspaceAlternative> {
  await visibleWorkspace(deps.db, me, id)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireEdit(ctx.tx, me, ws)
    await versionOf(ctx.tx, ws.id, input.fromN)
    if ((await openCount(ctx.tx, ws.id)) >= WORKSPACE_ALTERNATIVES_MAX) throw invalidState('too_many_alternatives')
    const [a] = await ctx.tx.insert(workspaceAlternatives).values({ workspaceId: ws.id, name: input.name.trim().slice(0, 60), headN: input.fromN, fromN: input.fromN, createdBy: me.id }).returning()
    await recordEvent(ctx, { type: 'workspace.alternative_created', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, alternativeId: a!.id, fromN: input.fromN } })
    return view(a!)
  })
}

/**
 * `POST /workspaces/:id/alternatives/:altId` `{ action }`: `adopt` makes the alternative the main line (a new main
 * version equal to its head, source `alternative`; the old main line parked as "เดิม…"); `park` sets it aside;
 * `reopen` opens a parked one again (within the limit).
 */
export async function actOnAlternative(deps: WorkDeps, me: Me, id: string, altId: string, action: 'adopt' | 'park' | 'reopen'): Promise<{ n: number | null }> {
  await visibleWorkspace(deps.db, me, id)
  const lang = (await projectLanguages(deps.db, deps.config, (await visibleWorkspace(deps.db, me, id)).projectId)).team
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const ws = await lockWorkspace(tx, id)
    await requireEdit(tx, me, ws)
    const [alt] = await tx
      .select()
      .from(workspaceAlternatives)
      .where(and(eq(workspaceAlternatives.id, altId), eq(workspaceAlternatives.workspaceId, ws.id)))
      .for('update')
    if (!alt) throw notFound()
    const event = (type: 'workspace.alternative_adopted' | 'workspace.alternative_parked', extra: object = {}) =>
      recordEvent(ctx, { type, projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, alternativeId: alt.id, ...extra } })
    if (action === 'park') {
      if (alt.state !== 'open') throw invalidState('alternative_closed')
      await tx.update(workspaceAlternatives).set({ state: 'parked', updatedAt: sql`now()` }).where(eq(workspaceAlternatives.id, alt.id))
      await event('workspace.alternative_parked')
      return { n: null }
    }
    if (action === 'reopen') {
      if (alt.state !== 'parked') throw invalidState('alternative_not_parked')
      if ((await openCount(tx, ws.id)) >= WORKSPACE_ALTERNATIVES_MAX) throw invalidState('too_many_alternatives')
      await tx.update(workspaceAlternatives).set({ state: 'open', updatedAt: sql`now()` }).where(eq(workspaceAlternatives.id, alt.id))
      return { n: null }
    }
    if (alt.state === 'adopted') throw invalidState('alternative_closed')
    const altHead = await versionOf(tx, ws.id, alt.headN)
    const oldMain = ws.headN
    const summary = lang === 'th' ? `ใช้ทางเลือก "${alt.name}"` : `Using the alternative "${alt.name}"`
    const n = await putVersion(ctx, ws, { model: WorkspaceModel.parse(altHead.model), ops: [], source: 'alternative', authorKind: 'person', authorId: me.id, summary })
    await tx.update(workspaceAlternatives).set({ state: 'adopted', updatedAt: sql`now()` }).where(eq(workspaceAlternatives.id, alt.id))
    // The old main line is kept as a parked alternative (not counted among the open ones).
    const keptName = (lang === 'th' ? `เดิม ก่อนใช้ "${alt.name}"` : `Before "${alt.name}"`).slice(0, 60)
    const [kept] = await tx.insert(workspaceAlternatives).values({ workspaceId: ws.id, name: keptName, headN: oldMain, fromN: oldMain, state: 'parked', createdBy: me.id }).returning({ id: workspaceAlternatives.id })
    await event('workspace.alternative_adopted', { n, keptAs: kept!.id })
    return { n }
  })
}
