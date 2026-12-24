import { WORKSPACE_AUTO_SKETCHES, WORKSPACE_DAILY_SKETCHES, WorkspaceModel, type AutoSketchReason, type Me, type WorkspaceAutoSketch } from '@yoda/shared'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { AiFailed, AiRefused, errorSummary } from '../ai/gateway.js'
import { HttpError, invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { events, workspaces, workspaceScreens } from '../db/schema.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { pictured, sketchesToday, sketchScreen, type ScreensDeps } from './screens.js'
import { aiBlocked, lockWorkspace, requireEdit, versionOf, visibleWorkspace, workspaceClosed, type WorkspaceRow } from './service.js'
import { stopTurns, trackTurn } from './team.js'

/**
 * Several screens sketched in a row in the background (1.117.21): the main screens of the AI's first draft, so the BA
 * opens the workspace to mockups and not only a list, or the screens still without a picture when an editor asks for
 * them in one go. Each is an ordinary sketch (`sketchScreen`: the same model, checks and daily limit), tied to the
 * version the run started from, on the main line.
 *
 * A run is two events: `workspace.sketches_started` (with the version it draws and which screens) and
 * `workspace.sketches_ended` (what is left, and why). The page, the job and "stop" all read the latest of them, so
 * stopping works before the job starts too. It never holds the workspace's turn slot: the BA can work meanwhile.
 */

type Conn = Db | Tx

/** Sketches made side by side in one run. */
const AT_ONCE = 2
/** A run with no end after this long lost its job: the page stops waiting and the screens can be asked for again. */
export const SKETCHES_STALE_MS = 20 * 60_000
/**
 * What the budget must still cover before each sketch, in tokens as `coversLoop` counts them (nine tenths input): about
 * one full page (`SKETCH_MAX_OUTPUT_TOKENS`) for each sketch that may be running.
 */
const BUDGET_TOKENS = 60_000 * AT_ONCE

const REQUEST = 'Sketch this screen for the first time, complete enough to talk about with the requester: realistic made-up content, the main action clear, and every state listed for the screen.'

const runKey = (workspaceId: string) => `sketches:${workspaceId}`

type RunEvent = { id: string; type: string; createdAt: Date; payload: Record<string, unknown> }

async function lastRun(db: Conn, ws: Pick<WorkspaceRow, 'id' | 'workItemId'>): Promise<RunEvent | null> {
  const [row] = await db
    .select({ id: events.id, type: events.type, createdAt: events.createdAt, payload: events.payload })
    .from(events)
    .where(and(eq(events.workItemId, ws.workItemId), inArray(events.type, ['workspace.sketches_started', 'workspace.sketches_ended']), sql`${events.payload}->>'workspaceId' = ${ws.id}`))
    .orderBy(desc(events.seq))
    .limit(1)
  return row ? { ...row, payload: (row.payload ?? {}) as Record<string, unknown> } : null
}

const isRunning = (e: RunEvent | null): e is RunEvent => e?.type === 'workspace.sketches_started' && Date.now() - e.createdAt.getTime() < SKETCHES_STALE_MS
const keysIn = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** Of `keys`, the screens without a page to show on the main line. */
async function withoutPage(db: Conn, workspaceId: string, keys: string[]): Promise<string[]> {
  if (!keys.length) return []
  const rows = await db
    .selectDistinct({ key: workspaceScreens.screenKey })
    .from(workspaceScreens)
    .where(and(eq(workspaceScreens.workspaceId, workspaceId), eq(workspaceScreens.status, 'ready'), sql`${workspaceScreens.alternativeId} is null`, inArray(workspaceScreens.screenKey, keys)))
  const have = new Set(rows.map((r) => r.key))
  return keys.filter((k) => !have.has(k))
}

/**
 * The screens to sketch first, at most `max`: each next one is the screen showing the most of what no chosen screen
 * shows yet, must-have stories weighing most; then the model's own order.
 */
export function mainScreens(m: WorkspaceModel, max = WORKSPACE_AUTO_SKETCHES, among: readonly string[] = m.screens.map((s) => s.id)): string[] {
  const weight = new Map(m.stories.map((s) => [s.id, { must: 8, should: 4, could: 2, wont: 0 }[s.priority]]))
  const left = m.screens.filter((s) => among.includes(s.id))
  const shown = new Set<string>()
  const out: string[] = []
  while (left.length && out.length < max) {
    const gain = left.map((s) => s.stories.reduce((n, id) => n + (shown.has(id) ? 0 : (weight.get(id) ?? 0)), 0))
    const [next] = left.splice(gain.indexOf(Math.max(...gain)), 1)
    for (const id of next!.stories) shown.add(id)
    out.push(next!.id)
  }
  return out
}

/** Starts a run in the caller's transaction (the workspace locked): its event, and the job once the change is kept. */
async function begin(ctx: WorkCtx, ws: WorkspaceRow, n: number, screens: string[], personId: string | null): Promise<void> {
  await recordEvent(ctx, { type: 'workspace.sketches_started', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, n, screens, personId } })
  ctx.jobs.push({ name: 'workspace-sketches', id: ws.id })
}

/** After the AI's first draft became version `n`: its main screens are sketched in the background. */
export async function queueDraftSketches(ctx: WorkCtx, ws: WorkspaceRow, n: number, model: WorkspaceModel): Promise<void> {
  const screens = mainScreens(model)
  if (screens.length) await begin(ctx, ws, n, screens, null)
}

/** `POST /workspaces/:id/screens/sketch-missing`: the main line's screens without a picture, sketched in one go. */
export async function sketchMissing(deps: ScreensDeps, me: Me, id: string): Promise<void> {
  const seen = await visibleWorkspace(deps.db, me, id)
  await requireEdit(deps.db, me, seen)
  if (seen.kind !== 'requirements') throw new HttpError(422, { error: 'bad_request', reason: 'unknown_screen' })
  const blocked = await aiBlocked(deps.db, seen, deps.ai)
  if (blocked) throw invalidState(blocked)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireEdit(ctx.tx, me, ws)
    if (isRunning(await lastRun(ctx.tx, ws))) throw invalidState('sketches_running')
    const model = WorkspaceModel.parse((await versionOf(ctx.tx, ws.id, ws.headN)).model)
    const all = model.screens.map((s) => s.id)
    const taken = await pictured(ctx.tx, ws.id, new Date(), all)
    const screens = mainScreens(model, WORKSPACE_AUTO_SKETCHES, all.filter((k) => !taken.has(k)))
    if (!screens.length) throw invalidState('nothing_to_sketch')
    if ((await sketchesToday(ctx.tx, ws.id)) >= WORKSPACE_DAILY_SKETCHES) throw new HttpError(429, { error: 'rate_limited', reason: 'sketch_limit' })
    await begin(ctx, ws, ws.headN, screens, me.id)
  })
}

/** Ends run `started` unless something else already did: what is left and why. Returns whether it was still on. */
async function end(deps: ScreensDeps, ws: WorkspaceRow, started: RunEvent, reason: AutoSketchReason | null, by: string | null = null): Promise<boolean> {
  return runWork(deps, by ? { id: by, kind: 'person' } : { id: null, kind: 'system' }, async (ctx) => {
    await lockWorkspace(ctx.tx, ws.id)
    if ((await lastRun(ctx.tx, ws))?.id !== started.id) return false
    const planned = keysIn(started.payload.screens)
    const missing = await withoutPage(ctx.tx, ws.id, planned)
    const why = missing.length ? (reason ?? 'failed') : null
    await recordEvent(ctx, { type: 'workspace.sketches_ended', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, n: started.payload.n ?? null, made: planned.length - missing.length, missing, reason: why } })
    return true
  })
}

/** `POST /workspaces/:id/screens/sketch-stop`: an editor stops the run; what is drawn so far stays. */
export async function stopSketches(deps: ScreensDeps, me: Me, id: string): Promise<void> {
  const ws = await visibleWorkspace(deps.db, me, id)
  await requireEdit(deps.db, me, ws)
  const started = await lastRun(deps.db, ws)
  if (!isRunning(started) || !(await end(deps, ws, started, 'stopped', me.id))) throw invalidState('no_sketches')
  stopTurns(runKey(ws.id))
}

/** What the page shows of the main line's run: the screens still to come, or those the last run left out. */
export async function autoSketchOf(db: Conn, ws: WorkspaceRow): Promise<WorkspaceAutoSketch | null> {
  const last = await lastRun(db, ws)
  if (!last) return null
  const { screens, missing, reason } = last.payload
  if (last.type === 'workspace.sketches_started') {
    const keys = await withoutPage(db, ws.id, keysIn(screens))
    return isRunning(last) ? { running: true, screens: keys, reason: null } : keys.length ? { running: false, screens: keys, reason: 'failed' } : null
  }
  const keys = await withoutPage(db, ws.id, keysIn(missing))
  return keys.length ? { running: false, screens: keys, reason: (reason as AutoSketchReason | null) ?? 'failed' } : null
}

/** Why no sketch of the run may work any more; null for a failure of one screen only (the others go on). */
function endsRun(err: unknown): AutoSketchReason | null {
  if (err instanceof AiRefused) return err.reason === 'no_ai' ? 'no_ai' : err.reason === 'budget_exceeded' ? 'budget_exceeded' : 'ai_unavailable'
  if (err instanceof AiFailed) return err.reason === 'not_configured' ? 'ai_unavailable' : null
  if (!(err instanceof HttpError)) return null
  const reason = err.body.reason
  if (reason === 'sketch_limit' || reason === 'ai_unavailable') return reason
  return reason === 'project_archived' || reason === 'item_done' || reason === 'item_cancelled' ? 'closed' : null
}

/**
 * `workspace-sketches` job: sketches the screens of the workspace's current run, two at a time. Before each one it looks
 * again whether the run is still on, the workspace open, the AI allowed and the budget enough. A retry (the job was cut
 * off) goes on with the screens not tried yet; one that failed is not paid for twice.
 */
export async function runSketches(deps: ScreensDeps, workspaceId: string, run: { signal?: AbortSignal } = {}): Promise<void> {
  const { db } = deps
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId))
  if (!ws) return
  const started = await lastRun(db, ws)
  if (!isRunning(started)) return
  const n = Number(started.payload.n)
  const personId = typeof started.payload.personId === 'string' ? started.payload.personId : null
  const model = WorkspaceModel.parse((await versionOf(db, ws.id, n)).model)
  const queue = keysIn(started.payload.screens)
  const tracked = trackTurn(runKey(ws.id), null, run.signal)
  let halt: AutoSketchReason | null = null

  const mayNot = async (now: WorkspaceRow): Promise<AutoSketchReason | null> => {
    if (tracked.signal.aborted || (await lastRun(db, now))?.id !== started.id) return 'stopped'
    if (await workspaceClosed(db, now)) return 'closed'
    const blocked = await aiBlocked(db, now, deps.ai)
    if (blocked) return blocked === 'ai_unavailable' ? 'ai_unavailable' : 'no_ai'
    const budget = await deps.ai.coversLoop?.({ projectId: now.projectId }, 'deep', BUDGET_TOKENS)
    return budget && !budget.covered ? 'budget_exceeded' : null
  }
  const worker = async () => {
    for (let key = queue.shift(); key && !halt; key = queue.shift()) {
      const [now] = await db.select().from(workspaces).where(eq(workspaces.id, ws.id))
      const no = now ? await mayNot(now) : 'closed'
      if (no) return void (halt ??= no)
      // Removed by a person while the others were drawn: nothing to show it on.
      if (!WorkspaceModel.parse((await versionOf(db, ws.id, now!.headN)).model).screens.some((s) => s.id === key)) continue
      if ((await pictured(db, ws.id, started.createdAt, [key])).has(key)) continue
      try {
        await sketchScreen(deps, personId ? { id: personId } : null, now!, { model, screenKey: key, request: REQUEST, versionN: n, lineId: null, signal: tracked.signal, run: { since: started.createdAt } })
      } catch (err) {
        if (tracked.signal.aborted) return void (halt ??= 'stopped')
        if (err instanceof HttpError && err.body.reason === 'already_sketched') continue
        console.warn(`workspace-sketches ${ws.id}: ${key} was not sketched: ${errorSummary(err)}`)
        halt ??= endsRun(err)
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: AT_ONCE }, worker))
  } finally {
    tracked.done()
  }
  // The job was cut off (expired, or core is stopping), not stopped by a person: the queue's retry goes on with the rest.
  if (run.signal?.aborted) throw new Error(`workspace ${ws.id}: the sketches were cut off`)
  await end(deps, ws, started, halt)
}
