import {
  DiskFacts,
  FactSet,
  diskSystemOnly,
  findSecret,
  scrubFacts,
  type FactsBySet,
  type HostNote,
  type HostNoteInput,
  type Me,
  type ServerProfile,
  type SshJobView,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, lt } from 'drizzle-orm'
import { HttpError, forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraHostFacts, infraHostNotes, people } from '../../db/schema.js'
import type { WorkCtx } from '../../work/context.js'
import { canOperate, canSeeHostOps, opsAudit } from './access.js'
import { hostVisibility, sshHostView } from './hosts.js'
import { hostJobs } from './jobs.js'

/** What Yoda remembers per server (§10): the latest facts of each set (and the one before), notes and run history. */

type Conn = Db | Tx
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

/** Stores one set's facts, scrubbed again here (§4.4: core re-checks what the runner masked). Returns hidden field paths. */
export async function storeFacts(ctx: WorkCtx, assetId: string, set: FactSet, facts: unknown, jobId: string): Promise<string[]> {
  const { clean, hidden } = scrubFacts(facts)
  const [row] = await ctx.tx.select().from(infraHostFacts).where(and(eq(infraHostFacts.assetId, assetId), eq(infraHostFacts.set, set))).for('update')
  const now = new Date()
  if (row) {
    await ctx.tx
      .update(infraHostFacts)
      .set({ facts: clean, observedAt: now, jobId, previous: row.facts, previousAt: row.observedAt })
      .where(and(eq(infraHostFacts.assetId, assetId), eq(infraHostFacts.set, set)))
  } else {
    await ctx.tx.insert(infraHostFacts).values({ assetId, set, facts: clean, observedAt: now, jobId })
  }
  return hidden
}

/** The `disk` facts as they may be kept and shown (1.127.0): only the fixed system folders, whatever a runner sent. */
export function diskFactsFor(facts: unknown): unknown {
  const f = DiskFacts.safeParse(facts)
  return f.success ? diskSystemOnly(f.data) : {}
}

/** How long the set before the latest is kept (for "what changed"); older copies are dropped by the daily job. */
export const PREVIOUS_FACTS_DAYS = 90

/** Retention (§10): drop `previous` copies older than `PREVIOUS_FACTS_DAYS`. Returns how many were cleared. */
export async function prunePreviousFacts(db: Conn, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PREVIOUS_FACTS_DAYS * 86_400_000)
  const rows = await db
    .update(infraHostFacts)
    .set({ previous: null, previousAt: null })
    .where(and(isNotNull(infraHostFacts.previousAt), lt(infraHostFacts.previousAt, cutoff)))
    .returning({ assetId: infraHostFacts.assetId })
  return rows.length
}

type FactRows = { assetId: string; set: string; facts: unknown; observedAt: Date; previousAt: Date | null }[]

async function factRows(db: Conn, assetIds: string[]): Promise<FactRows> {
  if (!assetIds.length) return []
  return db
    .select({ assetId: infraHostFacts.assetId, set: infraHostFacts.set, facts: infraHostFacts.facts, observedAt: infraHostFacts.observedAt, previousAt: infraHostFacts.previousAt })
    .from(infraHostFacts)
    .where(inArray(infraHostFacts.assetId, assetIds))
}

const factOf = <S extends FactSet>(rows: FactRows, assetId: string, set: S): FactsBySet[S] | null =>
  (rows.find((r) => r.assetId === assetId && r.set === set)?.facts as FactsBySet[S] | undefined) ?? null

/** The one-line summary of a host's facts (server page header, target cards, the AI's profile). */
export function summaryOf(rows: FactRows, assetId: string): ServerProfile['summary'] {
  const sys = factOf(rows, assetId, 'system')
  const pk = factOf(rows, assetId, 'packages')
  const sv = factOf(rows, assetId, 'services')
  const ct = factOf(rows, assetId, 'containers')
  const st = factOf(rows, assetId, 'storage')
  const fullest = st?.filesystems.slice().sort((a, b) => b.usePercent - a.usePercent)[0]
  const mine = rows.filter((r) => r.assetId === assetId)
  return {
    os: sys ? sys.os.prettyName || `${sys.os.id} ${sys.os.versionId}` : null,
    kernel: sys?.kernel ?? null,
    updates: pk?.upgradable ?? null,
    securityUpdates: pk?.security ?? null,
    rebootRequired: pk?.rebootRequired ?? null,
    failedServices: sv?.failed.length ?? null,
    composeProjects: ct?.compose.length ?? null,
    fullestMount: fullest ? { target: fullest.target, usePercent: fullest.usePercent } : null,
    observedAt: mine.length ? iso(new Date(Math.max(...mine.map((r) => r.observedAt.getTime())))) : null,
  }
}

/** The few findings that matter across these hosts (fact card, §13.4): Thai for people, English for the AI. */
export async function findingsOf(db: Conn, assetIds: string[]): Promise<SshJobView['findings']> {
  const rows = await factRows(db, assetIds)
  const names = new Map((assetIds.length ? await db.select({ id: infraAssets.id, name: infraAssets.name }).from(infraAssets).where(inArray(infraAssets.id, assetIds)) : []).map((a) => [a.id, a.name]))
  const list = (ids: string[]) => ids.slice(0, 5).map((i) => names.get(i) ?? i).join(', ') + (ids.length > 5 ? ` +${ids.length - 5}` : '')
  const out: SshJobView['findings'] = []
  const pk = assetIds.map((id) => ({ id, f: factOf(rows, id, 'packages') })).filter((x) => x.f)
  const sec = pk.filter((x) => x.f!.security > 0).map((x) => x.id)
  const upd = pk.filter((x) => x.f!.upgradable > 0).map((x) => x.id)
  if (upd.length) {
    out.push({
      th: `อัปเดตค้าง ${upd.length} เครื่อง${sec.length ? ` (มีอัปเดตความปลอดภัย ${sec.length} เครื่อง)` : ''}: ${list(upd)}`,
      en: `${upd.length} host(s) have pending updates${sec.length ? ` (${sec.length} with security updates)` : ''}: ${list(upd)}`,
      level: sec.length ? 'warn' : 'info',
    })
  }
  const reboot = pk.filter((x) => x.f!.rebootRequired).map((x) => x.id)
  if (reboot.length) out.push({ th: `ต้องรีบูต ${reboot.length} เครื่อง: ${list(reboot)}`, en: `${reboot.length} host(s) need a reboot: ${list(reboot)}`, level: 'warn' })
  const failed = assetIds.filter((id) => (factOf(rows, id, 'services')?.failed.length ?? 0) > 0)
  if (failed.length) out.push({ th: `มีบริการล้มเหลว ${failed.length} เครื่อง: ${list(failed)}`, en: `${failed.length} host(s) have failed services: ${list(failed)}`, level: 'alert' })
  const full = assetIds.filter((id) => factOf(rows, id, 'storage')?.filesystems.some((f) => f.usePercent >= 90))
  if (full.length) out.push({ th: `พื้นที่ดิสก์เกิน 90% ${full.length} เครื่อง: ${list(full)}`, en: `${full.length} host(s) have a filesystem over 90% full: ${list(full)}`, level: 'alert' })
  const low = pk.filter((x) => (x.f!.freeMb.var ?? Infinity) < 500).map((x) => x.id)
  if (low.length) out.push({ th: `/var เหลือน้อยกว่า 500 MB ${low.length} เครื่อง: ${list(low)}`, en: `${low.length} host(s) have under 500 MB free in /var: ${list(low)}`, level: 'warn' })
  return out.slice(0, 6)
}

async function seeHost(db: Conn, me: Me, assetId: string) {
  const [a] = await db.select().from(infraAssets).where(and(eq(infraAssets.id, assetId), await hostVisibility(db, me)))
  if (!a || !me.isStaff) throw notFound()
  return a
}

export async function hostNotes(db: Conn, assetId: string): Promise<HostNote[]> {
  const rows = await db
    .select({ n: infraHostNotes, name: people.displayName })
    .from(infraHostNotes)
    .leftJoin(people, eq(people.id, infraHostNotes.createdBy))
    .where(eq(infraHostNotes.assetId, assetId))
    .orderBy(asc(infraHostNotes.status), desc(infraHostNotes.createdAt))
  return rows.map(({ n, name }) => ({ id: n.id, text: n.text, source: n.source, status: n.status as HostNote['status'], byAi: n.byAi, createdByName: name, createdAt: n.createdAt.toISOString() }))
}

/** The server profile (§10) for the page and for the AI. */
export async function serverProfile(db: Conn, me: Me, assetId: string): Promise<ServerProfile> {
  const a = await seeHost(db, me, assetId)
  const rows = await factRows(db, [assetId])
  return {
    assetId,
    name: a.name,
    environment: a.environment,
    holdsPatientData: a.holdsPatientData,
    access: await sshHostView(db, me, assetId),
    facts: FactSet.options
      .map((set) => rows.find((r) => r.set === set))
      .filter((r): r is FactRows[number] => !!r)
      .map((r) => ({ set: r.set as FactSet, observedAt: r.observedAt.toISOString(), facts: r.set === 'disk' ? diskFactsFor(r.facts) : r.facts, previousAt: iso(r.previousAt) })),
    summary: summaryOf(rows, assetId),
    notes: await hostNotes(db, assetId),
    runs: (await canSeeHostOps(db, me, assetId)) ? await hostJobs(db, assetId) : [],
  }
}

const noteRefused = (reason: string) => new HttpError(422, { error: 'secret_value', reason })

/** A person's note is kept at once; the AI's is a draft until a person keeps it (as knowledge drafts). */
export async function addHostNote(ctx: WorkCtx, me: Me, assetId: string, input: HostNoteInput, opts: { byAi?: boolean } = {}): Promise<string> {
  const a = await seeHost(ctx.tx, me, assetId)
  if (!(await canOperate(ctx.tx, me, assetId))) throw forbidden()
  if (findSecret(input.text) || (input.source && findSecret(input.source))) throw noteRefused('note: looks like a secret')
  const [row] = await ctx.tx
    .insert(infraHostNotes)
    .values({ assetId, text: input.text, source: input.source, status: opts.byAi ? 'draft' : 'kept', byAi: !!opts.byAi, createdBy: me.id })
    .returning({ id: infraHostNotes.id })
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', assetId, action: opts.byAi ? 'infra.host_note.proposed' : 'infra.host_note.added', summary: `${a.name}: ${input.text.slice(0, 200)}` })
  return row!.id
}

export async function keepHostNote(ctx: WorkCtx, me: Me, assetId: string, noteId: string): Promise<void> {
  await seeHost(ctx.tx, me, assetId)
  if (!(await canOperate(ctx.tx, me, assetId))) throw forbidden()
  const rows = await ctx.tx.update(infraHostNotes).set({ status: 'kept' }).where(and(eq(infraHostNotes.id, noteId), eq(infraHostNotes.assetId, assetId))).returning({ text: infraHostNotes.text })
  if (!rows.length) throw notFound()
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', assetId, action: 'infra.host_note.kept', summary: rows[0]!.text.slice(0, 200) })
}

export async function dropHostNote(ctx: WorkCtx, me: Me, assetId: string, noteId: string): Promise<void> {
  await seeHost(ctx.tx, me, assetId)
  if (!(await canOperate(ctx.tx, me, assetId))) throw forbidden()
  const rows = await ctx.tx.delete(infraHostNotes).where(and(eq(infraHostNotes.id, noteId), eq(infraHostNotes.assetId, assetId))).returning({ text: infraHostNotes.text })
  if (!rows.length) throw notFound()
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', assetId, action: 'infra.host_note.dropped', summary: rows[0]!.text.slice(0, 200) })
}
