import { OpsWindowInput, hostNeedsWindow, hostWindows, nextOpening, windowCloses, windowsOpen, type Me, type OpsWindow, type ResolvedPlan } from '@yoda/shared'
import { asc, eq, inArray } from 'drizzle-orm'
import { forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraSshHosts, serverOpsWindows } from '../../db/schema.js'
import type { WorkCtx } from '../../work/context.js'
import { canManageCredentials, normalizeTags, opsAudit, rolesOn } from './access.js'

/**
 * Maintenance windows of server operations (§8.3, phase 3). Admins and infra operators set them per environment or
 * per group (a host scope tag); a plan on production or shared hosts (or on any host a window names) runs only while
 * every target's windows are open, unless a PM of the hosts' projects or an admin starts it as urgent.
 */

type Conn = Db | Tx

export async function listWindows(db: Conn): Promise<OpsWindow[]> {
  const rows = await db.select().from(serverOpsWindows).orderBy(asc(serverOpsWindows.createdAt))
  return rows.map((r) => ({ id: r.id, environment: r.environment, tag: r.tag, days: r.days, start: r.start, end: r.end, note: r.note }))
}

export async function addWindow(ctx: WorkCtx, me: Me, raw: unknown): Promise<string> {
  if (!(await canManageCredentials(ctx.tx, me))) throw forbidden()
  const w = OpsWindowInput.parse(raw)
  const [row] = await ctx.tx.insert(serverOpsWindows).values({ environment: w.environment, tag: w.tag, days: [...new Set(w.days)].sort(), start: w.start, end: w.end, note: w.note, createdBy: me.id }).returning({ id: serverOpsWindows.id })
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: null, action: 'infra.ops.window.added', summary: `เพิ่มช่วงเวลาบำรุงรักษา ${w.environment ?? `กลุ่ม ${w.tag}`} วัน ${w.days.join(',')} ${w.start}–${w.end}`, payload: { windowId: row!.id, ...w } })
  return row!.id
}

export async function removeWindow(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  if (!(await canManageCredentials(ctx.tx, me))) throw forbidden()
  const [w] = await ctx.tx.delete(serverOpsWindows).where(eq(serverOpsWindows.id, id)).returning()
  if (!w) throw notFound()
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: null, action: 'infra.ops.window.removed', summary: `ลบช่วงเวลาบำรุงรักษา ${w.environment ?? `กลุ่ม ${w.tag}`} ${w.start}–${w.end}`, payload: { windowId: id } })
}

/** What the window rules need of each host: environment, shared, scope tags, name. */
export async function hostScopes(db: Conn, ids: string[]): Promise<Map<string, { name: string; environment: string; shared: boolean; tags: string[] }>> {
  const out = new Map<string, { name: string; environment: string; shared: boolean; tags: string[] }>()
  if (!ids.length) return out
  const assets = await db.select({ id: infraAssets.id, name: infraAssets.name, environment: infraAssets.environment }).from(infraAssets).where(inArray(infraAssets.id, ids))
  const ssh = await db.select({ assetId: infraSshHosts.assetId, tags: infraSshHosts.tags }).from(infraSshHosts).where(inArray(infraSshHosts.assetId, ids))
  // `shared` does not depend on who asks: the department's hosts, or hosts of the shared space.
  const roles = await rolesOn(db, { id: '00000000-0000-0000-0000-000000000000' } as Me, ids)
  for (const a of assets) out.set(a.id, { name: a.name, environment: a.environment, shared: roles.get(a.id)?.shared ?? true, tags: normalizeTags(ssh.find((s) => s.assetId === a.id)?.tags) })
  return out
}

export type WindowState = {
  /** Some target needs a window (production, shared, or named by a window). */
  needed: boolean
  open: boolean
  nextOpen: Date | null
  closes: Date | null
  /** Hosts that need a window and have none (a plan for them is refused: `no_change_window`). */
  missing: string[]
}

/** The windows of a plan's targets at `at`. */
export async function windowState(db: Conn, targets: readonly string[], at: Date, windows?: OpsWindow[]): Promise<WindowState> {
  const all = windows ?? (await listWindows(db))
  const hosts = await hostScopes(db, [...targets])
  const perHost: OpsWindow[][] = []
  const missing: string[] = []
  for (const id of targets) {
    const h = hosts.get(id)
    if (!h || !hostNeedsWindow(h, all)) continue
    const ws = hostWindows(h, all) as OpsWindow[]
    if (!ws.length) missing.push(h.name)
    perHost.push(ws)
  }
  if (!perHost.length) return { needed: false, open: true, nextOpen: null, closes: null, missing }
  const open = windowsOpen(perHost, at)
  return { needed: true, open, nextOpen: open ? at : nextOpening(perHost, at), closes: open ? windowCloses(perHost, at) : null, missing }
}

/**
 * When a batch of `plan` may start: now (`null`), or the next time every window is open with `batchMinutes` to spare
 * (`window_closing` when the window open now ends too soon). `undefined`: no window ahead within two weeks.
 */
export async function batchStart(db: Conn, plan: Pick<ResolvedPlan, 'targets' | 'batchMinutes'>, at: Date): Promise<{ wait: false } | { wait: true; until: Date | null; why: 'window_closed' | 'window_closing' }> {
  const ws = await windowState(db, plan.targets, at)
  if (!ws.needed) return { wait: false }
  const need = (plan.batchMinutes ?? 30) * 60_000
  if (ws.open && ws.closes && ws.closes.getTime() - at.getTime() >= need) return { wait: false }
  if (ws.open) {
    // Too little time left: the next opening after this window closes.
    const after = ws.closes ? await windowState(db, plan.targets, ws.closes) : null
    return { wait: true, until: after?.nextOpen ?? null, why: 'window_closing' }
  }
  return { wait: true, until: ws.nextOpen, why: 'window_closed' }
}
