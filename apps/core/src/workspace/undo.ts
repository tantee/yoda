import {
  WorkspaceModel,
  type Me,
  type WorkspaceUndoInput,
} from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, or } from 'drizzle-orm'
import { HttpError } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { workspaceMessages, workspaceScreenPins, workspaceScreens, workspaceVersions, workspaces } from '../db/schema.js'
import { projectLanguages } from '../ai/language.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { headOf, lineVersionBefore, lockAlternative, lockWorkspace, putVersion, requireEdit, turnBusy, versionOf, visibleWorkspace, type WorkspaceRow } from './service.js'
import { stopTurnsAndWait } from './team.js'

const conflict = (reason: string) => new HttpError(409, { error: 'invalid_state', reason })
const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

export type WorkspaceUndoOutcome = {
  text: string
  messageId: string
  versionN: number | null
  restoredN: number | null
  stopped: boolean
}

/**
 * `POST /workspaces/:id/turn/undo`: takes back the caller's newest prompt in the workspace chat so it can be edited
 * and sent again. A running turn of the caller is stopped first and cannot commit. The prompt, the AI's reply and
 * any failure line of that exchange are removed; a version only that turn made is rolled back as a new restore
 * version (the AI version stays in the history, never deleted). Refused (409) when someone else's prompt followed,
 * the caller's prompt is not the latest, another turn runs, the AI version was agreed or the head moved, or the turn
 * left side effects (sketched screens/pins) that are not safe to undo. The caller's own messages/pins revert in the
 * same transaction; records `workspace.turn_undone` (and `workspace.turn_stopped` when a running turn was stopped).
 */
const inFlight = new Map<string, Promise<WorkspaceUndoOutcome>>()

export async function undoWorkspaceTurn(deps: WorkDeps, me: Me, id: string, input: WorkspaceUndoInput = {}): Promise<WorkspaceUndoOutcome> {
  // A double click (or two tabs) waits on the one undo already running and gets its result: one exchange is removed.
  const key = `${me.id}:${id}`
  const running = inFlight.get(key)
  if (running) return running
  const p = undoOnce(deps, me, id, input)
  inFlight.set(key, p)
  try {
    return await p
  } finally {
    if (inFlight.get(key) === p) inFlight.delete(key)
  }
}

/** The newest prompt of the workspace chat, when it is the caller's and (with a `messageId`) the one they asked for. */
async function latestOwnPrompt(conn: Db | Tx, me: Me, workspaceId: string, messageId?: string): Promise<typeof workspaceMessages.$inferSelect> {
  const [last] = await conn
    .select()
    .from(workspaceMessages)
    .where(and(eq(workspaceMessages.workspaceId, workspaceId), eq(workspaceMessages.authorKind, 'person'), eq(workspaceMessages.purpose, 'chat')))
    .orderBy(desc(workspaceMessages.createdAt), desc(workspaceMessages.id))
    .limit(1)
  if (!last) throw unprocessable('nothing_to_undo')
  if (messageId && messageId !== last.id) {
    const [target] = await conn
      .select({ id: workspaceMessages.id })
      .from(workspaceMessages)
      .where(and(eq(workspaceMessages.workspaceId, workspaceId), eq(workspaceMessages.id, messageId)))
    if (target) throw conflict('not_latest')
    throw unprocessable('nothing_to_undo')
  }
  if (last.personId !== me.id) throw conflict('not_latest')
  return last
}

async function undoOnce(deps: WorkDeps, me: Me, id: string, input: WorkspaceUndoInput): Promise<WorkspaceUndoOutcome> {
  const db: Db = deps.db
  let ws0 = await visibleWorkspace(db, me, id)
  let stopped = false
  if (turnBusy(ws0)) {
    if (ws0.turnPersonId === me.id) {
      // A late click on an older prompt must not stop the turn of a newer one.
      if (input.messageId) await latestOwnPrompt(db, me, ws0.id, input.messageId)
      // A tracked turn is aborted and awaited: once its route ended it can no longer commit a reply/version.
      stopped = (await stopTurnsAndWait(ws0.id, me.id)) > 0
      ws0 = await visibleWorkspace(db, me, id)
    } else if (ws0.turnPersonId === null) {
      throw conflict('turn_running')
    } else {
      throw conflict('not_your_turn')
    }
  }

  const outcome = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const ws = await lockWorkspace(tx, id)
    await requireEdit(tx, me, ws)
    // Re-read the turn slot under the lock: another turn may have started while the stopped one ended.
    let clearSlot = false
    if (turnBusy(ws)) {
      if (ws.turnPersonId === null) throw conflict('turn_running')
      if (ws.turnPersonId !== me.id) throw conflict('not_your_turn')
      // Same person, still busy (a lost slot, or a new prompt started meanwhile): the message checks below decide.
      clearSlot = true
    }

    const last = await latestOwnPrompt(tx, me, ws.id, input.messageId)

    // The AI's reply/failure lines of the exchange are those after the prompt (turns are serialized: no later
    // person's message exists, since this is the latest prompt).
    const exchange = await tx
      .select()
      .from(workspaceMessages)
      .where(
        and(
          eq(workspaceMessages.workspaceId, ws.id),
          eq(workspaceMessages.authorKind, 'ai'),
          eq(workspaceMessages.purpose, 'chat'),
          gte(workspaceMessages.createdAt, last.createdAt),
        ),
      )
      .orderBy(asc(workspaceMessages.createdAt), asc(workspaceMessages.id))
    if (exchange.some((m) => m.personId !== me.id)) throw conflict('not_latest')
    const versionNs = [...new Set(exchange.flatMap((m) => (m.versionN === null ? [] : [m.versionN])))]
    if (versionNs.length > 1) throw conflict('has_side_effects')
    const versionN = versionNs[0] ?? null

    // Screens sketched during this exchange are a side effect kept in the history (not safe to rewind).
    const sketch = await tx
      .select({ id: workspaceScreens.id })
      .from(workspaceScreens)
      .where(
        and(
          eq(workspaceScreens.workspaceId, ws.id),
          or(
            versionN !== null ? eq(workspaceScreens.versionN, versionN) : undefined,
            and(eq(workspaceScreens.source, 'sketch'), eq(workspaceScreens.personId, me.id), gte(workspaceScreens.createdAt, last.createdAt)),
          ),
        ),
      )
      .limit(1)
    if (sketch.length) throw conflict('has_side_effects')

    let lineId: string | null = null
    let restoredN: number | null = null
    if (versionN !== null) {
      const [v] = await tx
        .select()
        .from(workspaceVersions)
        .where(and(eq(workspaceVersions.workspaceId, ws.id), eq(workspaceVersions.n, versionN)))
      if (!v) throw conflict('changed_since')
      if (v.source !== 'chat' || v.authorKind !== 'ai' || v.authorId !== me.id || (v.alternativeId ?? null) !== (last.alternativeId ?? null)) {
        throw conflict('has_side_effects')
      }
      if (v.agreedAt || (ws.agreedN ?? 0) >= v.n) throw conflict('version_agreed')
      lineId = v.alternativeId ?? null
      const line = lineId ? await lockAlternative(tx, ws, lineId) : null
      const headN = headOf(ws, line)
      if (headN !== v.n) throw conflict('changed_since')
      const prev = await lineVersionBefore(tx, ws.id, v.n, line)
      const lang = (await projectLanguages(tx, deps.config, ws.projectId)).team
      const summary = lang === 'th' ? `ย้อนกลับก่อนฉบับ ${v.n} (แก้ข้อความล่าสุด)` : `Undo back to before version ${v.n}`
      restoredN = await putVersion(
        ctx,
        ws,
        { model: WorkspaceModel.parse(prev.model), ops: [], source: 'restore', authorKind: 'person', authorId: me.id, summary, line },
        lang,
      )
    }

    // Pins the turn marked sent go back to open (only those tied to this prompt's exchange).
    await tx
      .update(workspaceScreenPins)
      .set({ status: 'open', messageId: null, updatedAt: new Date() })
      .where(and(eq(workspaceScreenPins.workspaceId, ws.id), eq(workspaceScreenPins.messageId, last.id), eq(workspaceScreenPins.status, 'sent')))

    const ids = [last.id, ...exchange.map((m) => m.id)]
    await tx.delete(workspaceMessages).where(and(eq(workspaceMessages.workspaceId, ws.id), inArray(workspaceMessages.id, ids)))
    // The turn was used: it still counts against today's limits (a row not shown in the chat, as the intro's turn is).
    if (last.askedAi) {
      await tx.insert(workspaceMessages).values({ workspaceId: ws.id, authorKind: 'person', personId: me.id, text: '', askedAi: true, day: last.day, purpose: 'intro' })
    }
    if (clearSlot) {
      await tx.update(workspaces).set({ turnStartedAt: null, turnPersonId: null }).where(eq(workspaces.id, ws.id))
    }
    if (stopped) {
      await recordEvent(ctx, {
        type: 'workspace.turn_stopped',
        projectId: ws.projectId,
        workItemId: ws.workItemId,
        taskId: ws.taskId,
        payload: { workspaceId: ws.id, personId: me.id },
      })
    }
    await recordEvent(ctx, {
      type: 'workspace.turn_undone',
      projectId: ws.projectId,
      workItemId: ws.workItemId,
      taskId: ws.taskId,
      payload: { workspaceId: ws.id, messageId: last.id, versionN, restoredN, alternativeId: lineId },
    })
    return { text: last.text, messageId: last.id, versionN, restoredN, stopped } satisfies WorkspaceUndoOutcome
  })
  return outcome
}
