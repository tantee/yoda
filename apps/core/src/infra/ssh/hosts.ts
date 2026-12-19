import {
  HOST_KEY_PREFERENCE,
  INFRA_SSH_MAX_HOSTS,
  b64Decode,
  knownHostsName,
  parseKnownHostsLine,
  sha256Fingerprint,
  type ConfirmHostKeyInput,
  type ImportKnownHostsResult,
  type Me,
  type ScannedHostKey,
  type ServerTarget,
  type SshHost,
  type SshHostInput,
} from '@yoda/shared'
import { and, asc, eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { HttpError, forbidden, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraSites, infraSshHosts, people } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import type { RunnerCtx } from '../../runners/claims.js'
import type { WorkCtx } from '../../work/context.js'
import { recipientsOf } from '../collect.js'
import { visibleTo } from '../service.js'
import { canConfirmHostKey, canEditSshHost, canManageCredentials, cannotOperate, inScope, isInfraOperator, opsAudit, tagsOf } from './access.js'
import { queueJob } from './jobs.js'

/** How to reach a host (§5) and its pinned host key (§4.6, O12). */

type Conn = Db | Tx
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)
const HOST_KINDS = ['host', 'vm'] as const

export const hostRefused = (reason: string) => new HttpError(422, { error: 'host_refused', reason })

/** Hosts `me` sees: their projects' (as the inventory), and every host for admins and infra operators. */
export async function hostVisibility(db: Conn, me: Me): Promise<SQL> {
  if (me.isAdmin || (me.isStaff && (await isInfraOperator(db, me.id)))) return sql`true`
  return visibleTo(me)
}

/** The SSH view of each host `me` may see (null entries are dropped). */
export async function sshHostViews(db: Conn, me: Me, assetIds: string[]): Promise<Map<string, SshHost>> {
  const out = new Map<string, SshHost>()
  if (!assetIds.length || !me.isStaff) return out
  const rows = await db
    .select({ h: infraSshHosts, attributes: infraAssets.attributes, siteName: infraSites.name, k: infraHostKeys, confirmedByName: people.displayName })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .innerJoin(infraSites, eq(infraSites.id, infraSshHosts.siteId))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraSshHosts.assetId))
    .leftJoin(people, eq(people.id, infraHostKeys.confirmedBy))
    .where(and(inArray(infraSshHosts.assetId, assetIds), await hostVisibility(db, me)))
  if (!rows.length) return out
  const credIds = [...new Set(rows.map((r) => r.h.credentialId).filter((x): x is string => !!x))]
  const creds = credIds.length ? await db.select().from(infraCredentials).where(inArray(infraCredentials.id, credIds)) : []
  const sealed = credIds.length
    ? new Set((await db.select({ id: infraCredentialSeals.credentialId }).from(infraCredentialSeals).where(inArray(infraCredentialSeals.credentialId, credIds))).map((r) => r.id))
    : new Set<string>()
  const blockedOps = new Set(await cannotOperate(db, me, rows.map((r) => r.h.assetId)))
  const manager = await canManageCredentials(db, me)
  for (const r of rows) {
    const c = creds.find((x) => x.id === r.h.credentialId) ?? null
    const scoped = !!c && inScope({ siteId: c.siteId, scope: c.scope }, { assetId: r.h.assetId, siteId: r.h.siteId, tags: tagsOf(r.attributes) })
    const blockers: string[] = []
    if (!c || c.status !== 'active' || !sealed.has(c.id)) blockers.push('no_login')
    else if (!scoped) blockers.push('out_of_scope')
    const keyStatus = r.k?.status ?? 'none'
    if (keyStatus === 'changed') blockers.push('host_key_changed')
    else if (keyStatus !== 'confirmed') blockers.push('host_key_unconfirmed')
    const confirm = manager || (await canConfirmHostKey(db, me, r.h.assetId))
    out.set(r.h.assetId, {
      assetId: r.h.assetId,
      siteId: r.h.siteId,
      siteName: r.siteName,
      address: r.h.address,
      port: r.h.port,
      credentialId: c?.id ?? null,
      credentialName: c?.name ?? null,
      credentialStatus: (c?.status as SshHost['credentialStatus']) ?? null,
      inScope: scoped,
      hostKey: {
        status: keyStatus as SshHost['hostKey']['status'],
        algorithm: r.k?.algorithm ?? null,
        fingerprint: r.k?.fingerprint ?? null,
        confirmedByName: r.k?.confirmedBy ? r.confirmedByName : null,
        confirmedAt: iso(r.k?.confirmedAt),
        scanned: r.k?.scanned ?? [],
        scannedAt: iso(r.k?.scannedAt),
        changedFingerprint: r.k?.changedFingerprint ?? null,
        changedAt: iso(r.k?.changedAt),
      },
      ready: !blockers.length,
      blockers,
      canOperate: !blockedOps.has(r.h.assetId),
      canConfirmKey: confirm,
      canEdit: confirm,
    })
  }
  return out
}

export async function sshHostView(db: Conn, me: Me, assetId: string): Promise<SshHost | null> {
  return (await sshHostViews(db, me, [assetId])).get(assetId) ?? null
}

async function hostAsset(db: Conn, me: Me, assetId: string) {
  const [a] = await db
    .select()
    .from(infraAssets)
    .where(and(eq(infraAssets.id, assetId), await hostVisibility(db, me)))
  if (!a) throw notFound()
  return a
}

const actor = (ctx: WorkCtx) => ({ actorId: ctx.actorId, actorKind: (ctx.actorKind === 'person' ? 'person' : 'system') as 'person' | 'system' })

/** Set how Yoda reaches a host. A new address or port un-pins its key (the pin belongs to the old address). */
export async function setSshHost(ctx: WorkCtx, me: Me, assetId: string, input: SshHostInput): Promise<void> {
  const a = await hostAsset(ctx.tx, me, assetId)
  if (!(HOST_KINDS as readonly string[]).includes(a.kind)) throw hostRefused('not_a_host')
  if (a.state !== 'active') throw hostRefused('retired')
  if (!(await canEditSshHost(ctx.tx, me, assetId))) throw forbidden()
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, input.siteId))
  if (!site) throw notFound()
  if (input.credentialId) {
    const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, input.credentialId))
    if (!c || c.siteId !== site.id || c.kind === 'sudo' || c.status === 'revoked') throw hostRefused('credential')
  }
  const [before] = await ctx.tx.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)).for('update')
  const moved = !!before && (before.address !== input.address || before.port !== input.port || before.siteId !== input.siteId)
  await ctx.tx
    .insert(infraSshHosts)
    .values({ assetId, ...input, updatedBy: me.id })
    .onConflictDoUpdate({ target: infraSshHosts.assetId, set: { ...input, updatedBy: me.id, updatedAt: new Date() } })
  if (moved) {
    await ctx.tx.delete(infraHostKeys).where(eq(infraHostKeys.assetId, assetId))
  }
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.host.access_set',
    siteId: site.id,
    assetId,
    credentialId: input.credentialId,
    summary: `${a.name}: ${input.address}:${input.port} ไซต์ ${site.name}${moved ? ' (ที่อยู่เปลี่ยน ต้องยืนยันกุญแจเครื่องใหม่)' : ''}`,
    payload: { address: input.address, port: input.port, unpinned: moved },
  })
}

export async function removeSshHost(ctx: WorkCtx, me: Me, assetId: string): Promise<void> {
  const a = await hostAsset(ctx.tx, me, assetId)
  if (!(await canEditSshHost(ctx.tx, me, assetId))) throw forbidden()
  await ctx.tx.delete(infraHostKeys).where(eq(infraHostKeys.assetId, assetId))
  const rows = await ctx.tx.delete(infraSshHosts).where(eq(infraSshHosts.assetId, assetId)).returning({ siteId: infraSshHosts.siteId })
  if (rows.length) await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.host.access_removed', siteId: rows[0]!.siteId, assetId, summary: `${a.name}: เลิกเข้าใช้ทาง SSH` })
}

/** Scan host keys (ssh-keyscan from inside the site). Returns the job. */
export async function requestScan(ctx: WorkCtx, me: Me, assetIds: string[]): Promise<string> {
  const ids = [...new Set(assetIds)].slice(0, INFRA_SSH_MAX_HOSTS)
  const hosts = await ctx.tx.select().from(infraSshHosts).where(inArray(infraSshHosts.assetId, ids))
  if (hosts.length !== ids.length) throw hostRefused('no_access_settings')
  for (const h of hosts) if (!(await canConfirmHostKey(ctx.tx, me, h.assetId)) && (await cannotOperate(ctx.tx, me, [h.assetId])).length) throw forbidden()
  const sites = [...new Set(hosts.map((h) => h.siteId))]
  if (sites.length !== 1) throw hostRefused('one_site')
  const jobId = await queueJob(ctx, {
    kind: 'scan_host_key',
    siteId: sites[0]!,
    requestedBy: me.id,
    assetIds: ids,
    payload: { hosts: hosts.map((h) => ({ assetId: h.assetId, address: h.address, port: h.port })) },
  })
  for (const h of hosts) await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.hostkey.scan_requested', siteId: h.siteId, assetId: h.assetId, jobId, summary: 'ขออ่านกุญแจเครื่อง' })
  return jobId
}

/** The fingerprint of a host key, computed here (the runner's own is not trusted). */
async function keyFingerprint(key: string): Promise<string> {
  return sha256Fingerprint(b64Decode(key))
}

const prefer = (a: string) => {
  const i = (HOST_KEY_PREFERENCE as readonly string[]).indexOf(a)
  return i < 0 ? 99 : i
}

/** What the runner's scan saw. A confirmed host whose pin is not among them is marked changed (never re-pinned). */
export async function completeScan(ctx: WorkCtx, rc: RunnerCtx, jobId: string, hosts: { assetId: string; keys: ScannedHostKey[]; error?: string }[], wanted: string[]): Promise<void> {
  for (const h of hosts) {
    if (!wanted.includes(h.assetId)) continue
    const keys: ScannedHostKey[] = []
    for (const k of h.keys) keys.push({ algorithm: k.algorithm, key: k.key, fingerprint: await keyFingerprint(k.key) })
    keys.sort((x, y) => prefer(x.algorithm) - prefer(y.algorithm))
    const [row] = await ctx.tx.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, h.assetId)).for('update')
    const base = { actorId: null, actorKind: 'runner' as const, runnerId: rc.runner.id, assetId: h.assetId, jobId }
    if (!keys.length) {
      await opsAudit(ctx.tx, { ...base, action: 'infra.hostkey.scan_failed', summary: `อ่านกุญแจเครื่องไม่ได้${h.error ? `: ${h.error.slice(0, 200)}` : ''}` })
      continue
    }
    if (!row) await ctx.tx.insert(infraHostKeys).values({ assetId: h.assetId, status: 'scanned', scanned: keys, scannedAt: new Date() })
    else await ctx.tx.update(infraHostKeys).set({ scanned: keys, scannedAt: new Date() }).where(eq(infraHostKeys.assetId, h.assetId))
    await opsAudit(ctx.tx, { ...base, action: 'infra.hostkey.scanned', summary: `อ่านกุญแจเครื่องได้ ${keys.length} ชนิด`, payload: { fingerprints: keys.map((k) => `${k.algorithm} ${k.fingerprint}`) } })
    if (row?.status === 'confirmed' && !keys.some((k) => k.key === row.key)) {
      await markHostKeyChanged(ctx, h.assetId, keys[0]!.fingerprint, jobId, rc.runner.id)
    }
  }
}

/** A mismatch (§4.6): the host stops taking jobs, its owners and the admins hear at once; nothing re-pins on its own. */
export async function markHostKeyChanged(ctx: WorkCtx, assetId: string, seen: string | null, jobId: string | null, runnerId: string | null): Promise<void> {
  const [row] = await ctx.tx.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId)).for('update')
  if (!row || row.status !== 'confirmed') return
  await ctx.tx.update(infraHostKeys).set({ status: 'changed', changedFingerprint: seen, changedAt: new Date() }).where(eq(infraHostKeys.assetId, assetId))
  const [a] = await ctx.tx.select().from(infraAssets).where(eq(infraAssets.id, assetId))
  await opsAudit(ctx.tx, {
    actorId: null,
    actorKind: 'runner',
    runnerId,
    assetId,
    jobId,
    action: 'infra.hostkey.changed',
    summary: `${a?.name ?? assetId}: กุญแจเครื่องไม่ตรงกับที่ยืนยันไว้ หยุดทุกงานบนเครื่องนี้`,
    payload: { pinned: row.fingerprint, seen },
  })
  if (!a) return
  const admins = (await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))).map((p) => p.id)
  const to = new Set([...(await recipientsOf(ctx.tx, a)), ...admins])
  for (const personId of to) {
    await notify(ctx, {
      personId,
      kind: 'security_alert',
      title: 'กุญแจเครื่องเปลี่ยน: หยุดงานบนเครื่องนี้แล้ว',
      body: `${a.name}: กุญแจที่เครื่องส่งมาไม่ตรงกับที่ยืนยันไว้ (${row.fingerprint ?? '-'}) อาจติดตั้งเครื่องใหม่หรือมีผู้ดักกลางทาง ตรวจที่คอนโซลก่อนยืนยันใหม่`,
      link: `/infra/assets/${a.id}`,
      dedupeKey: `infra-hostkey-changed:${a.id}:${seen ?? 'unknown'}`,
    })
  }
}

async function pin(ctx: WorkCtx, me: Me, assetId: string, k: { algorithm: string; key: string; fingerprint: string }, via: string): Promise<void> {
  const [row] = await ctx.tx.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId)).for('update')
  const set = { status: 'confirmed', algorithm: k.algorithm, key: k.key, fingerprint: k.fingerprint, confirmedBy: me.id, confirmedAt: new Date(), changedFingerprint: null, changedAt: null }
  if (row) await ctx.tx.update(infraHostKeys).set(set).where(eq(infraHostKeys.assetId, assetId))
  else await ctx.tx.insert(infraHostKeys).values({ assetId, ...set })
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.hostkey.pinned',
    assetId,
    summary: `ยืนยันกุญแจเครื่อง ${k.algorithm} ${k.fingerprint}${row?.status === 'changed' ? ' (หลังกุญแจเปลี่ยน)' : ''}`,
    payload: { fingerprint: k.fingerprint, algorithm: k.algorithm, via, after: row?.status ?? 'none' },
  })
}

/** A person confirms a fingerprint the scan saw, or a `known_hosts` line for this host's address. */
export async function confirmHostKey(ctx: WorkCtx, me: Me, assetId: string, input: ConfirmHostKeyInput): Promise<void> {
  await hostAsset(ctx.tx, me, assetId)
  if (!(await canConfirmHostKey(ctx.tx, me, assetId))) throw forbidden()
  const [h] = await ctx.tx.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, assetId))
  if (!h) throw hostRefused('no_access_settings')
  if ('fingerprint' in input) {
    const [row] = await ctx.tx.select().from(infraHostKeys).where(eq(infraHostKeys.assetId, assetId))
    const k = row?.scanned.find((s) => s.fingerprint === input.fingerprint.trim())
    if (!k) throw hostRefused('fingerprint_not_scanned')
    return pin(ctx, me, assetId, k, 'scan')
  }
  const line = parseKnownHostsLine(input.knownHostsLine)
  if (!line || line.hashed) throw hostRefused('known_hosts_line')
  const names = new Set([knownHostsName(h.address, h.port), ...(h.port === 22 ? [h.address.toLowerCase()] : [])])
  if (!line.hosts.some((x) => names.has(x))) throw hostRefused('known_hosts_host')
  return pin(ctx, me, assetId, { algorithm: line.algorithm, key: line.key, fingerprint: await keyFingerprint(line.key) }, 'known_hosts')
}

/** Bulk (admins and infra operators): pin from a `known_hosts` file; the best algorithm per host. */
export async function importKnownHosts(ctx: WorkCtx, me: Me, text: string): Promise<ImportKnownHostsResult> {
  if (!(await canManageCredentials(ctx.tx, me))) throw forbidden()
  const hosts = await ctx.tx.select({ h: infraSshHosts, name: infraAssets.name }).from(infraSshHosts).innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
  const lines = text.split('\n').map(parseKnownHostsLine).filter((l): l is NonNullable<typeof l> => !!l)
  const pinned: string[] = []
  const used = new Set<number>()
  for (const { h, name } of hosts) {
    const names = new Set([knownHostsName(h.address, h.port), ...(h.port === 22 ? [h.address.toLowerCase()] : [])])
    const matches = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.hosts.some((x) => names.has(x)))
    if (!matches.length) continue
    for (const m of matches) used.add(m.i)
    const best = matches.sort((x, y) => prefer(x.l.algorithm) - prefer(y.l.algorithm))[0]!.l
    await pin(ctx, me, h.assetId, { algorithm: best.algorithm, key: best.key, fingerprint: await keyFingerprint(best.key) }, 'known_hosts_file')
    pinned.push(name)
  }
  const unmatched = lines.filter((l, i) => !used.has(i) && !l.hashed).map((l) => l.hosts.join(','))
  const skipped = lines.filter((l) => l.hashed).map(() => 'hashed')
  return { pinned, unmatched: [...new Set(unmatched)].slice(0, 200), skipped: skipped.length ? [`${skipped.length} hashed`] : [] }
}

/**
 * Bulk confirm from a fresh scan (admins and infra operators; the page warns that this trusts the network at that
 * moment): the preferred scanned key of each host that has no pin yet.
 */
export async function confirmScanned(ctx: WorkCtx, me: Me, assetIds: string[]): Promise<string[]> {
  if (!(await canManageCredentials(ctx.tx, me))) throw forbidden()
  const rows = await ctx.tx.select().from(infraHostKeys).where(inArray(infraHostKeys.assetId, assetIds))
  const done: string[] = []
  for (const r of rows) {
    if (r.status !== 'scanned' || !r.scanned.length) continue
    await pin(ctx, me, r.assetId, r.scanned[0]!, 'bulk_scan')
    done.push(r.assetId)
  }
  return done
}

export type ServerFilter = { q?: string; environment?: string; tag?: string; projectId?: string; siteId?: string; assetIds?: string[] }

/** Hosts and VMs `me` sees, with whether Yoda can reach each (`find_servers`, the vault's host list). */
export async function findServers(db: Conn, me: Me, f: ServerFilter): Promise<ServerTarget[]> {
  if (!me.isStaff) return []
  const a = infraAssets
  const where: SQL[] = [eq(a.state, 'active'), inArray(a.kind, [...HOST_KINDS]), await hostVisibility(db, me)]
  if (f.environment) where.push(eq(a.environment, f.environment))
  if (f.assetIds?.length) where.push(inArray(a.id, f.assetIds))
  if (f.projectId) where.push(sql`exists (select 1 from infra_asset_projects ap where ap.asset_id = ${a.id} and ap.project_id = ${f.projectId})`)
  if (f.siteId) where.push(sql`exists (select 1 from ${infraSshHosts} sh where sh.asset_id = ${a.id} and sh.site_id = ${f.siteId})`)
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    where.push(or(sql`${a.name} ilike ${like}`, sql`coalesce(${a.title}, '') ilike ${like}`)!)
  }
  let rows = await db.select().from(a).where(and(...where)).orderBy(asc(a.environment), asc(sql`lower(${a.name})`)).limit(500)
  if (f.tag) rows = rows.filter((r) => tagsOf(r.attributes).includes(f.tag!.toLowerCase()))
  rows = rows.slice(0, INFRA_SSH_MAX_HOSTS * 2)
  const views = await sshHostViews(db, me, rows.map((r) => r.id))
  return rows.map((r) => {
    const v = views.get(r.id)
    return {
      assetId: r.id,
      name: r.name,
      kind: r.kind,
      environment: r.environment,
      siteName: v?.siteName ?? null,
      ready: !!v?.ready && v.canOperate,
      blockers: v ? [...v.blockers, ...(v.canOperate ? [] : ['not_allowed'])] : ['no_access_settings'],
      holdsPatientData: r.holdsPatientData,
    }
  })
}
