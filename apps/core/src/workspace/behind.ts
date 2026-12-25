import { createHash } from 'node:crypto'
import { diffModels, kindsFor, REQUIREMENT_KINDS, shown, WorkspaceModel, type Me, type SrsScreenPage, type WorkspaceBehind, type WsDiffEntry } from '@yoda/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { forbidden, HttpError, invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { workspaceVersions } from '../db/schema.js'
import { projectLanguages } from '../ai/language.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { lockItem } from '../work/engine.js'
import { rebaseLocked, requirementsWorkspaceOf } from './design.js'
import { designScreens, documentPages } from './screens.js'
import { agreeLocked, canAgreeWorkspace, lockWorkspace, modelRev, putVersion, requireAgree, versionOf, visibleWorkspace, type WorkspaceRow } from './service.js'

/**
 * Is a document older than the workspace (1.125.1)? A document shows what was agreed: the version's elements and the
 * mock pages that were ready then. A page drawn again by the AI or a runner makes no version, so the newest version
 * stayed "agreed", there was nothing to agree, and the documents kept the old pages without a word. Here the document's
 * content and pages are compared with the workspace's now; `updateDocument` agrees what is newer, when a person asks.
 */

type Conn = Db | Tx

/** Changes named to the person; `total` counts them all. */
const CHANGES_SHOWN = 100

const modelOf = async (db: Conn, ws: WorkspaceRow, n: number) => WorkspaceModel.parse((await versionOf(db, ws.id, n)).model)

/** Changes of the content: not a box only moved, nor the round of a page alone (the pages are compared themselves). */
const contentOnly = (list: WsDiffEntry[], kinds: readonly string[]) =>
  list.filter((c) => kinds.includes(c.kind) && !c.layout && !(c.change === 'changed' && c.fields.every((f) => f === 'page')))

function named(changes: WsDiffEntry[], before: SrsScreenPage[], now: SrsScreenPage[], model: WorkspaceModel, part: 'requirements' | 'design'): WorkspaceBehind['changes'] {
  const was = new Map(before.map((p) => [p.key, p.roundId]))
  const redrawn = new Set(now.filter((p) => was.get(p.key) !== p.roundId).map((p) => p.key))
  const out: WorkspaceBehind['changes'] = changes.map((c) => ({ id: c.id, kind: c.kind, change: c.change, title: c.title, picture: redrawn.delete(c.id), content: true, part }))
  for (const s of model.screens) if (redrawn.has(s.id)) out.push({ id: s.id, kind: 'screen', change: 'changed', title: shown(s.title), picture: true, content: false, part })
  return out
}

/** What is newer than the document of version `n`; null when it is up to date (or of an alternative). */
export async function behindOf(db: Conn, me: Me, ws: WorkspaceRow, n: number): Promise<WorkspaceBehind | null> {
  const v = await versionOf(db, ws.id, n)
  if (v.alternativeId) return null
  const doc = WorkspaceModel.parse(v.model)
  const head = n === ws.headN ? doc : await modelOf(db, ws, ws.headN)
  let canUpdate = await canAgreeWorkspace(db, me, ws)
  let changes: WorkspaceBehind['changes']
  let basis: unknown[]
  if (ws.kind === 'design') {
    changes = named(contentOnly(diffModels(doc, head), kindsFor('design')), [], [], { ...head, screens: [] }, 'design')
    basis = []
    const rws = await requirementsWorkspaceOf(db, ws.workItemId)
    // A design stands on an agreed requirement; one never agreed is still the BA's draft.
    if (rws?.agreedN) {
      const req = await modelOf(db, rws, rws.headN)
      const now = await documentPages(db, rws, rws.headN, req, { now: true })
      const requirement = contentOnly(diffModels(doc, req), REQUIREMENT_KINDS.filter((k) => k !== 'question'))
      changes.push(...named(requirement, await designScreens(db, ws, n, doc), now, req, 'requirements'))
      basis = [rws.headN, modelRev(req), now.map((p) => p.roundId)]
      canUpdate &&= await canAgreeWorkspace(db, me, rws)
    }
  } else {
    const now = await documentPages(db, ws, ws.headN, head, { now: true })
    changes = named(contentOnly(diffModels(doc, head), REQUIREMENT_KINDS), await documentPages(db, ws, n, doc), now, head, 'requirements')
    basis = [now.map((p) => p.roundId)]
  }
  if (!changes.length) return null
  const state = createHash('sha256').update(JSON.stringify([n, ws.headN, modelRev(head), basis])).digest('base64url').slice(0, 32)
  return { n, state, canUpdate, total: changes.length, changes: changes.slice(0, CHANGES_SHOWN) }
}

/** The version a workspace's document is made from: the newest agreed one, else the draft. */
export const documentN = (ws: Pick<WorkspaceRow, 'agreedN' | 'headN'>) => ws.agreedN ?? ws.headN

/** The introduction stays when nothing it could speak of changed (it is written again otherwise, one of the day's turns). */
async function keepIntro(tx: Tx, ws: WorkspaceRow, from: number, to: number): Promise<void> {
  const [a, b] = [await versionOf(tx, ws.id, from), await versionOf(tx, ws.id, to)]
  if (!a.intro || b.intro || contentOnly(diffModels(WorkspaceModel.parse(a.model), WorkspaceModel.parse(b.model)), [...REQUIREMENT_KINDS, ...kindsFor('design')]).length) return
  await tx.update(workspaceVersions).set({ intro: a.intro }).where(and(eq(workspaceVersions.id, b.id), isNull(workspaceVersions.intro)))
}

/** Agrees the requirements as they are now. An agreed version never changes: newer pages alone make a version of their own. */
async function agreeRequirements(ctx: WorkCtx, deps: WorkDeps, me: Me, ws: WorkspaceRow): Promise<void> {
  const { tx } = ctx
  const head = await versionOf(tx, ws.id, ws.headN)
  let n = ws.headN
  if (head.agreedAt) {
    const model = WorkspaceModel.parse(head.model)
    const was = new Map((await documentPages(tx, ws, n, model)).map((p) => [p.key, p.roundId]))
    const newer = new Map((await documentPages(tx, ws, n, model, { now: true })).filter((p) => was.get(p.key) !== p.roundId).map((p) => [p.key, p.round]))
    if (newer.size) {
      const ids = [...newer.keys()].join(', ')
      const lang = (await projectLanguages(tx, deps.config, ws.projectId)).team
      n =
        (await putVersion(
          ctx,
          ws,
          {
            model: { ...model, screens: model.screens.map((s) => ({ ...s, page: newer.get(s.id) ?? s.page })) },
            ops: [],
            source: 'edit',
            authorKind: 'person',
            authorId: me.id,
            summary: lang === 'th' ? `ใช้หน้าจอจำลองล่าสุดของ ${ids}` : `Latest mockups of ${ids}`,
          },
          lang,
        )) ?? n
      if (n !== ws.headN) await keepIntro(tx, ws, ws.headN, n)
    }
  }
  if (n !== ws.agreedN || !head.agreedAt) await agreeLocked(ctx, me, ws, n)
}

/**
 * `POST /workspaces/:id/document/update`: the one button of an out-of-date document. Agrees the workspace as the person
 * was shown it (`state`; 409 `changed_since` when it moved on), so the document made next has it all. A design first
 * moves onto the requirements as they are now, which are agreed too; it is itself agreed again only when it was before.
 */
export async function updateDocument(deps: WorkDeps, me: Me, id: string, input: { state: string }): Promise<void> {
  const ws0 = await visibleWorkspace(deps.db, me, id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    // The order the open, draft and send-back paths lock in: the item, the design, the requirements.
    await lockItem(tx, ws0.workItemId)
    const ws = await lockWorkspace(tx, id)
    await requireAgree(tx, me, ws)
    const found = ws.kind === 'design' ? await requirementsWorkspaceOf(tx, ws.workItemId) : null
    const rws = found && (await lockWorkspace(tx, found.id))
    const behind = await behindOf(tx, me, ws, documentN(ws))
    // Pressed twice, or a teammate was first: nothing left to do.
    if (!behind) return
    if (!behind.canUpdate) throw forbidden()
    if (behind.state !== input.state) throw invalidState('changed_since')
    if (ws.kind !== 'design') return agreeRequirements(ctx, deps, me, ws)
    if (rws?.agreedN) await agreeRequirements(ctx, deps, me, rws)
    const from = documentN(ws)
    const n = (await rebaseLocked(ctx, deps.config, ws, { kind: 'person', id: me.id })) ?? ws.headN
    if (!ws.agreedN) return
    if (n !== from) await keepIntro(tx, ws, from, n)
    await agreeLocked(ctx, me, ws, n)
  })
}

/** Before a hand-off: an out-of-date document goes only when the person saw what it lacks (`seen`, its `state`). */
export async function requireSeenBehind(db: Conn, me: Me, ws: WorkspaceRow, n: number, seen: string | undefined): Promise<void> {
  const behind = await behindOf(db, me, ws, n)
  if (behind && behind.state !== seen) throw new HttpError(409, { error: 'invalid_state', reason: 'document_outdated', behind })
}
