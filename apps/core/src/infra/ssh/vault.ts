import {
  CREDENTIAL_REMIND_DAYS,
  PASSWORD_TARGETS_MAX,
  authorizedKeysLine,
  findSecret,
  isSealBlob,
  loginKeyProblem,
  parsePublicKeyLine,
  publicKeyFingerprint,
  runnerKeyFingerprint,
  targetAllowed,
  type CredentialPatch,
  type CredentialTarget,
  type SealTarget,
  type GenerateCredentialInput,
  type ImportCredentialInput,
  type InfraCredential,
  type InfraRunnerKey,
  type InfraSite,
  type InfraSiteInput,
  type Me,
  type RegisterRunnerKeyResult,
  type ReplaceCredentialInput,
  type RunnerPairAddress,
  type RunnerPairedSsh,
  type SealInput,
  type SealKey,
} from '@yoda/shared'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { infraAssets, infraCredentialSeals, infraCredentials, infraHostKeys, infraRunnerKeys, infraSites, infraSshHosts, people, runners } from '../../db/schema.js'
import type { RunnerCtx } from '../../runners/claims.js'
import { ONLINE_MS } from '../../runners/queue.js'
import { runWork, type WorkCtx, type WorkDeps } from '../../work/context.js'
import { canManageCredentials, hostsOfProjects, inScope, normalizeTags, opsAudit, opsProjects } from './access.js'
import { cancelJobsUsing, queueJob } from './jobs.js'

/**
 * The credential vault (§4): sites, the infra runners' own keys, and credentials sealed to those keys. Core keeps
 * ciphertext it cannot open; no function here returns a seal to a person, and none takes a value in clear.
 */

type Conn = Db | Tx
const DAY = 86_400_000
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)
const online = (lastSeenAt: Date | null, now = new Date()) => !!lastSeenAt && now.getTime() - lastSeenAt.getTime() < ONLINE_MS

const actor = (ctx: WorkCtx) => ({ actorId: ctx.actorId, actorKind: (ctx.actorKind === 'person' ? 'person' : 'system') as 'person' | 'system' })

export const vaultRefused = (reason: string) => new HttpError(422, { error: 'vault_refused', reason })

// ---------------------------------------------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------------------------------------------

export async function listSites(db: Conn): Promise<InfraSite[]> {
  const sites = await db.select().from(infraSites).orderBy(asc(infraSites.name))
  if (!sites.length) return []
  const keys = await db
    .select({ siteId: infraRunnerKeys.siteId, runnerId: infraRunnerKeys.runnerId, fingerprint: infraRunnerKeys.fingerprint, name: runners.name, lastSeenAt: runners.lastSeenAt, revokedAt: runners.revokedAt })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(eq(infraRunnerKeys.status, 'confirmed'))
  const hosts = await db.select({ siteId: infraSshHosts.siteId, n: sql<number>`count(*)::int` }).from(infraSshHosts).groupBy(infraSshHosts.siteId)
  return sites.map((s) => ({
    id: s.id,
    name: s.name,
    note: s.note,
    fromAddresses: s.fromAddresses,
    runners: keys
      .filter((k) => k.siteId === s.id && !k.revokedAt)
      .map((k) => ({ runnerId: k.runnerId, name: k.name, fingerprint: k.fingerprint, online: online(k.lastSeenAt) })),
    hostCount: hosts.find((h) => h.siteId === s.id)?.n ?? 0,
    createdAt: s.createdAt.toISOString(),
  }))
}

const nameTaken = () => new HttpError(409, { error: 'name_taken' })
const isUnique = (err: unknown) => (err as { code?: string; cause?: { code?: string } })?.code === '23505' || (err as { cause?: { code?: string } })?.cause?.code === '23505'

export async function createSite(ctx: WorkCtx, input: InfraSiteInput): Promise<string> {
  const [same] = await ctx.tx.select({ id: infraSites.id }).from(infraSites).where(sql`lower(${infraSites.name}) = lower(${input.name})`)
  if (same) throw nameTaken()
  const [row] = await ctx.tx.insert(infraSites).values({ ...input, createdBy: ctx.actorId }).returning({ id: infraSites.id })
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.site.created', siteId: row!.id, summary: `สร้างไซต์ ${input.name}`, payload: { fromAddresses: input.fromAddresses } })
  return row!.id
}

export async function updateSite(ctx: WorkCtx, id: string, input: InfraSiteInput): Promise<void> {
  const [same] = await ctx.tx.select({ id: infraSites.id }).from(infraSites).where(and(sql`lower(${infraSites.name}) = lower(${input.name})`, ne(infraSites.id, id)))
  if (same) throw nameTaken()
  const rows = await ctx.tx.update(infraSites).set(input).where(eq(infraSites.id, id)).returning({ id: infraSites.id })
  if (!rows.length) throw notFound()
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.site.updated', siteId: id, summary: `แก้ไขไซต์ ${input.name}`, payload: { fromAddresses: input.fromAddresses } })
}

// ---------------------------------------------------------------------------------------------------------------
// Runner keys (§4.2): registered by the runner, confirmed by an admin
// ---------------------------------------------------------------------------------------------------------------

/** `infra_ssh_register_key` (infra runners): the runner's public key. A new key is pending until an admin confirms it. */
export async function registerRunnerKey(deps: WorkDeps, rc: RunnerCtx, publicKey: string): Promise<RegisterRunnerKeyResult> {
  const fingerprint = await runnerKeyFingerprint(publicKey)
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [row] = await ctx.tx.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, rc.runner.id)).for('update')
    if (row && row.publicKey === publicKey) return { fingerprint, status: row.status as 'pending' | 'confirmed', siteId: row.siteId }
    let rotate: { id: string; name: string }[] = []
    if (row) {
      // A new key: the old one's seals go (whoever holds the old private key must not get anything new opened for it),
      // and the key leaves its site until an admin confirms the new one into a site.
      rotate = await dropSealsOf(ctx.tx, row.fingerprint)
      await ctx.tx
        .update(infraRunnerKeys)
        .set({ publicKey, fingerprint, status: 'pending', siteId: null, confirmedBy: null, confirmedAt: null, confirmedVia: null, registeredAt: new Date() })
        .where(eq(infraRunnerKeys.runnerId, rc.runner.id))
    } else {
      await ctx.tx.insert(infraRunnerKeys).values({ runnerId: rc.runner.id, publicKey, fingerprint })
    }
    await opsAudit(ctx.tx, {
      actorId: null,
      actorKind: 'runner',
      runnerId: rc.runner.id,
      siteId: row?.siteId ?? null,
      action: row ? 'infra.runner_key.changed' : 'infra.runner_key.registered',
      summary: `${rc.runner.name}: ${row ? 'กุญแจเครื่องรันเปลี่ยน รอผู้ดูแลยืนยันใหม่' : 'ลงทะเบียนกุญแจเครื่องรัน รอผู้ดูแลยืนยัน'}`,
      payload: { fingerprint, previous: row?.fingerprint ?? null, previousSiteId: row?.siteId ?? null, rotate },
    })
    return { fingerprint, status: 'pending' as const, siteId: null }
  })
}

export async function listRunnerKeys(db: Conn): Promise<InfraRunnerKey[]> {
  const rows = await db
    .select({ k: infraRunnerKeys, runnerName: runners.name, lastSeenAt: runners.lastSeenAt, capabilities: runners.capabilities, revokedAt: runners.revokedAt, siteName: infraSites.name, confirmedByName: people.displayName })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .leftJoin(infraSites, eq(infraSites.id, infraRunnerKeys.siteId))
    .leftJoin(people, eq(people.id, infraRunnerKeys.confirmedBy))
    .orderBy(asc(runners.name))
  const live = rows.filter((r) => !r.revokedAt)
  // The peer invite (1.116.0): which other confirmed runners of the same site a runner does not seal to yet.
  const peerState = (r: (typeof live)[number]) => {
    if (r.k.status !== 'confirmed' || !r.k.siteId || !r.k.peers || !r.k.peersReportedAt) return null
    const others = live.filter((o) => o.k.siteId === r.k.siteId && o.k.status === 'confirmed' && o.k.runnerId !== r.k.runnerId)
    return { reportedAt: r.k.peersReportedAt.toISOString(), count: r.k.peers.length, missing: others.filter((o) => !r.k.peers!.includes(o.k.fingerprint)).map((o) => o.runnerName) }
  }
  return live
    .map((r) => ({
      runnerId: r.k.runnerId,
      runnerName: r.runnerName,
      siteId: r.k.siteId,
      siteName: r.siteName,
      publicKey: r.k.publicKey,
      fingerprint: r.k.fingerprint,
      status: r.k.status as 'pending' | 'confirmed',
      confirmedByName: r.confirmedByName,
      confirmedAt: iso(r.k.confirmedAt),
      confirmedVia: r.k.status === 'confirmed' ? ((r.k.confirmedVia as 'pairing' | 'fingerprint' | null) ?? 'fingerprint') : null,
      registeredAt: r.k.registeredAt.toISOString(),
      online: online(r.lastSeenAt),
      sshCapable: r.capabilities.includes('infra-ssh'),
      peers: peerState(r),
    }))
}

/**
 * An admin confirms the fingerprint they read on the runner, and puts it in a site. A key confirmed in one site is
 * removed from it first (which drops its seals) before it may join another.
 */
export async function confirmRunnerKey(ctx: WorkCtx, runnerId: string, input: { siteId: string; fingerprint: string }): Promise<void> {
  const [row] = await ctx.tx.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, runnerId)).for('update')
  if (!row) throw notFound()
  if (row.fingerprint !== input.fingerprint.trim()) throw vaultRefused('fingerprint_mismatch')
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, input.siteId))
  if (!site) throw notFound()
  if (row.siteId && row.siteId !== site.id) throw vaultRefused('key_in_other_site')
  await ctx.tx
    .update(infraRunnerKeys)
    .set({ status: 'confirmed', siteId: site.id, confirmedBy: ctx.actorId, confirmedAt: new Date(), confirmedVia: 'fingerprint' })
    .where(eq(infraRunnerKeys.runnerId, runnerId))
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.runner_key.confirmed', siteId: site.id, runnerId, summary: `ยืนยันกุญแจเครื่องรันในไซต์ ${site.name}`, payload: { fingerprint: row.fingerprint } })
}

// ---------------------------------------------------------------------------------------------------------------
// Pairing (1.114.0, docs/design/2026-12-21-infra-easy-setup.md E1, E2)
// ---------------------------------------------------------------------------------------------------------------

/** The network an address is in (`10.20.0.0/24`, `fd00:1::/64`), or null for one that is not an address. */
export function networkOf(a: Pick<RunnerPairAddress, 'address' | 'prefix' | 'family'>): string | null {
  if (a.family === 'IPv4') {
    const parts = a.address.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) || a.prefix > 32) return null
    const n = parts.reduce((acc, p) => acc * 256 + p, 0)
    const size = 2 ** (32 - a.prefix)
    const net = Math.floor(n / size) * size
    return `${[24, 16, 8, 0].map((sh) => Math.floor(net / 2 ** sh) % 256).join('.')}/${a.prefix}`
  }
  if (a.prefix > 128) return null
  const [head, tail] = a.address.toLowerCase().split('::') as [string, string | undefined]
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  if (tail === undefined && h.length !== 8) return null
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  let v = groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n)
  const keep = BigInt(a.prefix)
  v = keep === 0n ? 0n : (v >> (128n - keep)) << (128n - keep)
  const out: string[] = []
  for (let i = 7; i >= 0; i--) out.push(((v >> BigInt(i * 16)) & 0xffffn).toString(16))
  // The longest run of zero groups (two or more) becomes `::`, as addresses are written.
  let best = { at: -1, len: 0 }
  for (let i = 0; i < 8; ) {
    let j = i
    while (j < 8 && out[j] === '0') j++
    if (j - i > best.len) best = { at: i, len: j - i }
    i = j > i ? j : i + 1
  }
  const text = best.len >= 2 ? `${out.slice(0, best.at).join(':')}::${out.slice(best.at + best.len).join(':')}` : out.join(':')
  return `${text}/${a.prefix}`
}

const linkLocal = (a: RunnerPairAddress) => (a.family === 'IPv4' ? a.address.startsWith('169.254.') : /^fe[89ab]/i.test(a.address))

/** The address the runner reaches core from (its default route), else its first IPv4, else its first address. */
export function routeAddress(addresses: RunnerPairAddress[]): RunnerPairAddress | null {
  const usable = addresses.filter((a) => !linkLocal(a))
  return usable.find((a) => a.route) ?? usable.find((a) => a.family === 'IPv4') ?? usable[0] ?? null
}

/** A free site name: `base`, else `base (2)`, `base (3)`… */
async function freeSiteName(tx: Conn, base: string): Promise<string> {
  const name = base.slice(0, 70)
  for (let i = 1; i <= 50; i++) {
    const candidate = i === 1 ? name : `${name} (${i})`
    const [same] = await tx.select({ id: infraSites.id }).from(infraSites).where(sql`lower(${infraSites.name}) = lower(${candidate})`)
    if (!same) return candidate
  }
  return `${name} (${Date.now()})`
}

export type PairKeyInput = {
  runner: { id: string; name: string; capabilities: string[] }
  publicKey: string
  hostname?: string
  addresses: RunnerPairAddress[]
  /** The person who made the pairing code: they vouch for the key (E1) when they are an admin. */
  vouchedBy: { id: string; isAdmin: boolean }
  /** The site the code named, if any; none: the key's previous site, else a new site made from its network (E2). */
  siteId: string | null
}

/**
 * The sealing key an infra runner sent with its pairing code. The code's maker (an admin, who could confirm the key by
 * hand) vouches for it, so it is confirmed here, in the pairing's transaction, into the code's site, the key's previous
 * site, or a site made from the runner's network. A new key drops every seal of the old one, as a key change does. A
 * key whose code was made by someone who is not an admin, or whose runner lacks `infra-ssh`, is only registered:
 * pending, as when the runner registers it on start. So is one that would need a new site but reports no address it
 * reaches core from (`no_address`): a site never starts without `from=`.
 */
export async function pairRunnerKey(tx: Tx, input: PairKeyInput): Promise<RunnerPairedSsh> {
  const fingerprint = await runnerKeyFingerprint(input.publicKey)
  const { runner, vouchedBy } = input
  const [row] = await tx.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, runner.id)).for('update')
  const changed = !!row && row.publicKey !== input.publicKey
  const rotate = changed ? await dropSealsOf(tx, row.fingerprint) : []
  let reason: string | null = !vouchedBy.isAdmin ? 'not_admin' : !runner.capabilities.includes('infra-ssh') ? 'not_infra_ssh' : null
  const route = routeAddress(input.addresses)
  const hostname = input.hostname?.replace(/[^A-Za-z0-9._-]/g, '') || null
  const seen = { hostname, route: route?.address ?? null }

  // Where the key would go: the code's site, else (a new key) its previous site, else a new site from its network.
  let siteId: string | null = null
  let siteName: string | null = null
  const alreadyConfirmed = !!row && !changed && row.status === 'confirmed' && !!row.siteId
  if (!reason && !alreadyConfirmed) {
    const want = input.siteId ?? (changed ? row.siteId : null)
    if (want) {
      const [site] = await tx.select().from(infraSites).where(eq(infraSites.id, want))
      if (site) [siteId, siteName] = [site.id, site.name]
    }
    // A new site's `from=` is the address the runner reaches core from. With none, no site is made: a site without
    // `from=` would let its generated keys log in from anywhere. The key waits for an admin, who picks the site.
    if (!siteId && !route) reason = 'no_address'
  }

  if (reason) {
    if (!row) await tx.insert(infraRunnerKeys).values({ runnerId: runner.id, publicKey: input.publicKey, fingerprint })
    else if (changed)
      await tx
        .update(infraRunnerKeys)
        .set({ publicKey: input.publicKey, fingerprint, status: 'pending', siteId: null, confirmedBy: null, confirmedAt: null, confirmedVia: null, registeredAt: new Date() })
        .where(eq(infraRunnerKeys.runnerId, runner.id))
    if (!row || changed) {
      await opsAudit(tx, {
        actorId: null,
        actorKind: 'runner',
        runnerId: runner.id,
        siteId: row?.siteId ?? null,
        action: row ? 'infra.runner_key.changed' : 'infra.runner_key.registered',
        summary: `${runner.name}: ${row ? 'กุญแจเครื่องรันเปลี่ยน รอผู้ดูแลยืนยันใหม่' : 'ลงทะเบียนกุญแจเครื่องรัน รอผู้ดูแลยืนยัน'}`,
        payload: { fingerprint, previous: row?.fingerprint ?? null, previousSiteId: row?.siteId ?? null, rotate, pairing: true, reason },
      })
    }
    // The row is left as it is, so the answer says what it holds (re-review of #231, N2: a confirmed key without a site
    // stays confirmed).
    const kept = !!row && !changed && row.status === 'confirmed'
    const keptSite = kept ? row.siteId : null
    const [site] = keptSite ? await tx.select().from(infraSites).where(eq(infraSites.id, keptSite)) : []
    return { fingerprint, status: kept ? 'confirmed' : 'pending', siteId: keptSite, siteName: site?.name ?? null, siteCreated: false, reason }
  }

  // The same key already confirmed: it stays where it is (a key in one site never moves to another by itself).
  if (row && !changed && row.status === 'confirmed' && row.siteId) {
    const [site] = await tx.select().from(infraSites).where(eq(infraSites.id, row.siteId))
    const other = input.siteId && input.siteId !== row.siteId
    return { fingerprint, status: 'confirmed', siteId: row.siteId, siteName: site?.name ?? null, siteCreated: false, ...(other ? { reason: 'key_in_other_site' } : {}) }
  }

  let siteCreated = false
  if (!siteId) {
    const net = route ? networkOf(route) : null
    siteName = await freeSiteName(tx, net ?? hostname ?? runner.name)
    const fromAddresses = route ? [route.address] : []
    const [created] = await tx.insert(infraSites).values({ name: siteName, note: `สร้างจากการจับคู่เครื่องรัน ${runner.name}`.slice(0, 500), fromAddresses, createdBy: vouchedBy.id }).returning({ id: infraSites.id })
    siteId = created!.id
    siteCreated = true
    await opsAudit(tx, {
      actorId: vouchedBy.id,
      actorKind: 'person',
      action: 'infra.site.created',
      siteId,
      runnerId: runner.id,
      summary: `สร้างไซต์ ${siteName} จากเครือข่ายของเครื่องรัน ${runner.name} (จับคู่)`,
      payload: { fromAddresses, pairing: true, ...seen },
    })
  }
  const now = new Date()
  const values = { publicKey: input.publicKey, fingerprint, status: 'confirmed', siteId, confirmedBy: vouchedBy.id, confirmedAt: now, confirmedVia: 'pairing', registeredAt: now }
  if (row) await tx.update(infraRunnerKeys).set(values).where(eq(infraRunnerKeys.runnerId, runner.id))
  else await tx.insert(infraRunnerKeys).values({ runnerId: runner.id, ...values })
  await opsAudit(tx, {
    actorId: vouchedBy.id,
    actorKind: 'person',
    action: 'infra.runner_key.paired',
    siteId,
    runnerId: runner.id,
    summary: `${runner.name}: ยืนยันกุญแจเครื่องรันด้วยรหัสจับคู่ ในไซต์ ${siteName}${rotate.length ? ` กุญแจเดิมถูกแทน ควรเปลี่ยนค่า ${rotate.length} รายการ` : ''}`,
    payload: { fingerprint, previous: row?.fingerprint ?? null, previousSiteId: row?.siteId ?? null, rotate, ...seen },
  })
  return { fingerprint, status: 'confirmed', siteId, siteName, siteCreated }
}

/**
 * Delete every seal made for a runner key; returns the credentials it could open (active ones), which should be
 * rotated: the machine that held that key may still hold their values.
 */
async function dropSealsOf(tx: Conn, fingerprint: string): Promise<{ id: string; name: string }[]> {
  const gone = await tx.delete(infraCredentialSeals).where(eq(infraCredentialSeals.fingerprint, fingerprint)).returning({ credentialId: infraCredentialSeals.credentialId })
  const ids = [...new Set(gone.map((g) => g.credentialId))]
  if (!ids.length) return []
  return tx
    .select({ id: infraCredentials.id, name: infraCredentials.name })
    .from(infraCredentials)
    .where(and(inArray(infraCredentials.id, ids), ne(infraCredentials.status, 'revoked')))
    .orderBy(asc(infraCredentials.name))
}

/**
 * Take a runner key out of its site: its seals are deleted (nothing can be handed to it again) and the key leaves the
 * site. Returns the credentials it held, to rotate (§4.5: the machine may keep a copy of what it could open).
 */
export async function removeRunnerKey(ctx: WorkCtx, runnerId: string): Promise<{ rotate: { id: string; name: string }[] }> {
  const [row] = await ctx.tx.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, runnerId)).for('update')
  if (!row) throw notFound()
  const rotate = await dropSealsOf(ctx.tx, row.fingerprint)
  await ctx.tx.update(infraRunnerKeys).set({ status: 'pending', siteId: null, confirmedBy: null, confirmedAt: null, confirmedVia: null }).where(eq(infraRunnerKeys.runnerId, runnerId))
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.runner_key.removed',
    siteId: row.siteId,
    runnerId,
    summary: `นำกุญแจเครื่องรันออกจากไซต์${rotate.length ? ` ควรเปลี่ยนค่า ${rotate.length} รายการ` : ''}`,
    payload: { fingerprint: row.fingerprint, rotate },
  })
  return { rotate }
}

/** The confirmed runner keys of a site (what the browser seals to, and what a generated key is sealed to). */
export async function sealKeys(db: Conn, siteId: string): Promise<SealKey[]> {
  const rows = await db
    .select({ runnerId: infraRunnerKeys.runnerId, fingerprint: infraRunnerKeys.fingerprint, publicKey: infraRunnerKeys.publicKey, runnerName: runners.name, confirmedVia: infraRunnerKeys.confirmedVia })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
    .where(and(eq(infraRunnerKeys.siteId, siteId), eq(infraRunnerKeys.status, 'confirmed'), sql`${runners.revokedAt} is null`))
    .orderBy(asc(runners.name))
  return rows.map((r) => ({ ...r, confirmedVia: r.confirmedVia === 'pairing' ? 'pairing' : 'fingerprint' }))
}

// ---------------------------------------------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------------------------------------------

type CredRow = typeof infraCredentials.$inferSelect

export function rotateState(dueAt: Date | null, now = new Date()): 'ok' | 'due' | 'overdue' {
  if (!dueAt) return 'ok'
  if (dueAt.getTime() <= now.getTime()) return 'overdue'
  return dueAt.getTime() - now.getTime() <= CREDENTIAL_REMIND_DAYS * DAY ? 'due' : 'ok'
}

/** The SSH hosts of a site with their tags (to resolve scopes). */
async function siteHosts(db: Conn, siteIds: string[]) {
  if (!siteIds.length) return []
  const rows = await db
    .select({ assetId: infraSshHosts.assetId, siteId: infraSshHosts.siteId, credentialId: infraSshHosts.credentialId, tags: infraSshHosts.tags })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .where(and(inArray(infraSshHosts.siteId, siteIds), eq(infraAssets.state, 'active')))
  return rows.map((r) => ({ assetId: r.assetId, siteId: r.siteId, credentialId: r.credentialId, tags: normalizeTags(r.tags) }))
}

/**
 * The credentials `me` may see (§4.3): all for admins and infra operators; for OPS members, those whose scope covers
 * a host their projects own. Never a value or a seal.
 */
export async function listCredentials(db: Conn, me: Me, opts: { includeRevoked?: boolean; id?: string } = {}): Promise<InfraCredential[]> {
  if (!me.isStaff) return []
  const manage = await canManageCredentials(db, me)
  const opsHosts = manage ? null : await hostsOfProjects(db, await opsProjects(db, me))
  if (!manage && !opsHosts!.size) return []
  const where = and(opts.includeRevoked ? undefined : ne(infraCredentials.status, 'revoked'), opts.id ? eq(infraCredentials.id, opts.id) : undefined)
  const rows = await db
    .select({ c: infraCredentials, siteName: infraSites.name, fromAddresses: infraSites.fromAddresses, createdByName: people.displayName, lastHost: infraAssets.name })
    .from(infraCredentials)
    .innerJoin(infraSites, eq(infraSites.id, infraCredentials.siteId))
    .leftJoin(people, eq(people.id, infraCredentials.createdBy))
    .leftJoin(infraAssets, eq(infraAssets.id, infraCredentials.lastUsedAsset))
    .where(where)
    .orderBy(asc(infraSites.name), asc(infraCredentials.name))
  if (!rows.length) return []
  const ids = rows.map((r) => r.c.id)
  const siteIds = [...new Set(rows.map((r) => r.c.siteId))]
  const seals = await db.select({ credentialId: infraCredentialSeals.credentialId, fingerprint: infraCredentialSeals.fingerprint }).from(infraCredentialSeals).where(inArray(infraCredentialSeals.credentialId, ids))
  const keys = await db
    .select({ siteId: infraRunnerKeys.siteId, runnerId: infraRunnerKeys.runnerId, fingerprint: infraRunnerKeys.fingerprint, status: infraRunnerKeys.status, name: runners.name })
    .from(infraRunnerKeys)
    .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
  const hosts = await siteHosts(db, siteIds)
  const now = new Date()
  const out: InfraCredential[] = []
  for (const { c, siteName, fromAddresses, createdByName, lastHost } of rows) {
    const covered = hosts.filter((h) => inScope({ siteId: c.siteId, scope: c.scope }, h))
    if (opsHosts && !covered.some((h) => opsHosts.has(h.assetId))) continue
    const mine = seals.filter((s) => s.credentialId === c.id)
    const siteKeys = keys.filter((k) => k.siteId === c.siteId && k.status === 'confirmed')
    out.push({
      id: c.id,
      siteId: c.siteId,
      siteName,
      name: c.name,
      kind: c.kind as InfraCredential['kind'],
      origin: c.origin as InfraCredential['origin'],
      status: c.status as InfraCredential['status'],
      loginUser: c.loginUser,
      sudoMode: c.sudoMode as InfraCredential['sudoMode'],
      boundTo: c.boundTo,
      scope: c.scope,
      publicKey: c.publicKey,
      fingerprint: c.fingerprint,
      generation: c.generation,
      targets: c.targets,
      authorizedKeysLine: c.origin === 'generated' && c.publicKey ? authorizedKeysLine(c.publicKey, fromAddresses) : null,
      sealedTo: mine.map((s) => {
        const k = keys.find((x) => x.fingerprint === s.fingerprint)
        return { runnerId: k?.runnerId ?? null, runnerName: k?.name ?? null, fingerprint: s.fingerprint }
      }),
      missingSeals: c.status === 'active' ? siteKeys.filter((k) => !mine.some((s) => s.fingerprint === k.fingerprint)).map((k) => ({ runnerId: k.runnerId, runnerName: k.name, fingerprint: k.fingerprint })) : [],
      rotateDays: c.rotateDays,
      rotateDueAt: iso(c.rotateDueAt),
      rotateState: c.status === 'active' ? rotateState(c.rotateDueAt, now) : 'ok',
      lastUsedAt: iso(c.lastUsedAt),
      lastUsedHost: lastHost,
      createdByName,
      createdAt: c.createdAt.toISOString(),
      revokedAt: iso(c.revokedAt),
      hostCount: c.kind === 'sudo' ? hosts.filter((h) => h.credentialId === c.boundTo).length : hosts.filter((h) => h.credentialId === c.id).length,
      canManage: manage,
    })
  }
  return out
}

export async function getCredential(db: Conn, me: Me, id: string): Promise<InfraCredential> {
  const [c] = await listCredentials(db, me, { id, includeRevoked: true })
  if (!c) throw notFound()
  return c
}

async function requireManager(ctx: WorkCtx, me: Me): Promise<void> {
  if (!(await canManageCredentials(ctx.tx, me))) throw forbidden()
}

/** Plain fields must not hold a secret either (a password pasted into the name). */
function checkPlain(fields: Record<string, string | null | undefined>): void {
  for (const [k, v] of Object.entries(fields)) {
    if (v && findSecret(v)) throw new HttpError(422, { error: 'secret_value', reason: `${k}: looks like a secret` })
  }
}

/** The scope's hosts must be hosts of the credential's site. */
async function checkScope(tx: Conn, siteId: string, scope: CredentialPatch['scope']): Promise<void> {
  if (scope?.kind !== 'hosts') return
  const rows = await tx.select({ assetId: infraSshHosts.assetId }).from(infraSshHosts).where(and(inArray(infraSshHosts.assetId, scope.assetIds), eq(infraSshHosts.siteId, siteId)))
  if (rows.length !== new Set(scope.assetIds).size) throw vaultRefused('scope_other_site')
}

/** Every seal is for a confirmed key of the site, and every confirmed key of the site has one (§4.2). */
export async function checkSeals(tx: Conn, siteId: string, seals: SealInput[]): Promise<void> {
  const keys = await sealKeys(tx, siteId)
  if (!keys.length) throw vaultRefused('no_runner_key')
  const given = new Set(seals.map((s) => s.fingerprint))
  if (given.size !== seals.length) throw vaultRefused('seal_duplicate')
  for (const s of seals) {
    if (!keys.some((k) => k.fingerprint === s.fingerprint)) throw vaultRefused('seal_unknown_key')
    if (!isSealBlob(s.blob)) throw vaultRefused('seal_shape')
  }
  if (keys.some((k) => !given.has(k.fingerprint))) throw vaultRefused('seal_missing_key')
}

/** A login key's public line, checked (O3) and with its fingerprint computed here (never trusted from the browser). */
async function checkedPublicKey(line: string): Promise<{ publicKey: string; fingerprint: string }> {
  const k = parsePublicKeyLine(line)
  if (!k) throw vaultRefused('public_key')
  const problem = loginKeyProblem(k)
  if (problem) throw vaultRefused(problem)
  return { publicKey: `${k.type} ${k.base64}${k.comment ? ` ${k.comment.slice(0, 100)}` : ''}`, fingerprint: await publicKeyFingerprint(k) }
}

const dueFrom = (days: number, from = new Date()) => new Date(from.getTime() + days * DAY)

/** "นำเข้า": a value the browser sealed to the site's runners. */
export async function importCredential(ctx: WorkCtx, me: Me, input: ImportCredentialInput): Promise<string> {
  await requireManager(ctx, me)
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, input.siteId))
  if (!site) throw notFound()
  checkPlain({ name: input.name, loginUser: 'loginUser' in input ? input.loginUser : null })
  const [exists] = await ctx.tx.select({ id: infraCredentials.id }).from(infraCredentials).where(eq(infraCredentials.id, input.id))
  if (exists) throw new HttpError(409, { error: 'credential_exists' })
  await checkScope(ctx.tx, site.id, input.scope)
  await checkSeals(ctx.tx, site.id, input.seals)
  let pub: { publicKey: string; fingerprint: string } | null = null
  if (input.kind === 'ssh_key') pub = await checkedPublicKey(input.publicKey)
  if (input.kind === 'sudo') {
    const [login] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, input.boundTo))
    if (!login || login.siteId !== site.id || login.status !== 'active' || login.kind === 'sudo') throw vaultRefused('sudo_login')
    if (login.sudoMode !== 'password') throw vaultRefused('sudo_mode')
    const [other] = await ctx.tx.select({ id: infraCredentials.id }).from(infraCredentials).where(and(eq(infraCredentials.boundTo, login.id), eq(infraCredentials.status, 'active')))
    if (other) throw vaultRefused('sudo_exists')
  }
  try {
    await ctx.tx.insert(infraCredentials).values({
      id: input.id,
      siteId: site.id,
      name: input.name,
      kind: input.kind,
      origin: 'imported',
      status: 'active',
      loginUser: input.kind === 'sudo' ? null : input.loginUser,
      sudoMode: input.kind === 'sudo' ? 'none' : input.sudoMode,
      boundTo: input.kind === 'sudo' ? input.boundTo : null,
      scope: input.kind === 'sudo' ? { kind: 'site' } : input.scope,
      publicKey: pub?.publicKey ?? null,
      fingerprint: pub?.fingerprint ?? null,
      rotateDays: input.rotateDays,
      rotateDueAt: dueFrom(input.rotateDays),
      createdBy: me.id,
    })
  } catch (err) {
    if (isUnique(err)) throw nameTaken()
    throw err
  }
  await ctx.tx.insert(infraCredentialSeals).values(input.seals.map((s) => ({ credentialId: input.id, fingerprint: s.fingerprint, blob: s.blob })))
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.credential.created',
    siteId: site.id,
    credentialId: input.id,
    summary: `นำเข้า ${input.name} (${input.kind})`,
    payload: { kind: input.kind, origin: 'imported', fingerprint: pub?.fingerprint ?? null, scope: input.kind === 'sudo' ? null : input.scope },
  })
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.credential.sealed', siteId: site.id, credentialId: input.id, summary: `ปิดผนึกให้เครื่องรัน ${input.seals.length} เครื่อง`, payload: { fingerprints: input.seals.map((s) => s.fingerprint) } })
  return input.id
}

/** "สร้างกุญแจใหม่" (O3): a runner of the site makes an ed25519 key and seals it to every runner of the site. */
export async function generateCredential(ctx: WorkCtx, me: Me, input: GenerateCredentialInput): Promise<string> {
  await requireManager(ctx, me)
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, input.siteId))
  if (!site) throw notFound()
  checkPlain({ name: input.name, loginUser: input.loginUser })
  // Without the site's runner addresses the key's authorized_keys line has no `from=`: only with an acknowledgement.
  const anyAddress = !site.fromAddresses.length
  if (anyAddress && !input.allowAnyAddress) throw vaultRefused('no_from_addresses')
  await checkScope(ctx.tx, site.id, input.scope)
  const keys = await sealKeys(ctx.tx, site.id)
  if (!keys.length) throw vaultRefused('no_runner_key')
  let id: string
  try {
    const [row] = await ctx.tx
      .insert(infraCredentials)
      .values({ siteId: site.id, name: input.name, kind: 'ssh_key', origin: 'generated', status: 'pending', loginUser: input.loginUser, sudoMode: input.sudoMode, scope: input.scope, rotateDays: input.rotateDays, createdBy: me.id })
      .returning({ id: infraCredentials.id })
    id = row!.id
  } catch (err) {
    if (isUnique(err)) throw nameTaken()
    throw err
  }
  const slug = site.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site'
  const jobId = await queueJob(ctx, {
    kind: 'generate_key',
    siteId: site.id,
    requestedBy: me.id,
    payload: { credentialId: id, comment: `${input.loginUser}@${slug}`.slice(0, 80) },
  })
  await opsAudit(ctx.tx, {
    ...actor(ctx),
    action: 'infra.credential.generate_requested',
    siteId: site.id,
    credentialId: id,
    jobId,
    summary: `ขอสร้างกุญแจ ${input.name}${anyAddress ? ' (ไซต์ไม่มีที่อยู่เครื่องรัน: กุญแจใช้ได้จากทุกที่อยู่ ผู้ขอรับทราบแล้ว)' : ''}`,
    payload: { scope: input.scope, loginUser: input.loginUser, sudoMode: input.sudoMode, anyAddressAcknowledged: anyAddress },
  })
  return id
}

/** The runner made the key: its public half and the seals for every recipient of the job. */
export async function completeGenerate(ctx: WorkCtx, rc: RunnerCtx, jobId: string, credentialId: string, recipients: string[], out: { publicKey?: string; seals?: SealInput[] }): Promise<void> {
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, credentialId)).for('update')
  if (!c || c.status !== 'pending') throw invalidState('credential_not_pending')
  if (!out.publicKey || !out.seals?.length) throw vaultRefused('generate_incomplete')
  const pub = await checkedPublicKey(out.publicKey)
  const parsed = parsePublicKeyLine(pub.publicKey)
  if (parsed?.type !== 'ssh-ed25519') throw vaultRefused('key_type')
  for (const s of out.seals) if (!isSealBlob(s.blob) || !recipients.includes(s.fingerprint)) throw vaultRefused('seal_shape')
  if (recipients.some((f) => !out.seals!.some((s) => s.fingerprint === f))) throw vaultRefused('seal_missing_key')
  await ctx.tx.update(infraCredentials).set({ status: 'active', publicKey: pub.publicKey, fingerprint: pub.fingerprint, rotateDueAt: dueFrom(c.rotateDays) }).where(eq(infraCredentials.id, c.id))
  await ctx.tx.insert(infraCredentialSeals).values(out.seals.map((s) => ({ credentialId: c.id, fingerprint: s.fingerprint, blob: s.blob })))
  const base = { actorId: null, actorKind: 'runner' as const, runnerId: rc.runner.id, siteId: c.siteId, credentialId: c.id, jobId }
  await opsAudit(ctx.tx, { ...base, action: 'infra.credential.generated', summary: `สร้างกุญแจ ${c.name} บนเครื่องรัน ${rc.runner.name}`, payload: { fingerprint: pub.fingerprint } })
  await opsAudit(ctx.tx, { ...base, action: 'infra.credential.sealed', summary: `ปิดผนึกให้เครื่องรัน ${out.seals.length} เครื่อง`, payload: { fingerprints: out.seals.map((s) => s.fingerprint) } })
}

/** A generate job that failed: the pending credential is dropped (revoked, so its name is free again). */
export async function failGenerate(ctx: WorkCtx, credentialId: string): Promise<void> {
  await ctx.tx.update(infraCredentials).set({ status: 'revoked', revokedAt: new Date() }).where(and(eq(infraCredentials.id, credentialId), eq(infraCredentials.status, 'pending')))
}

/** Replace an imported credential's value (a rotated password or key): new seals for every runner of the site. */
export async function replaceCredential(ctx: WorkCtx, me: Me, id: string, input: ReplaceCredentialInput): Promise<void> {
  await requireManager(ctx, me)
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, id)).for('update')
  if (!c) throw notFound()
  if (c.status !== 'active') throw invalidState('credential_not_active')
  if (c.origin !== 'imported') throw vaultRefused('generated_replace')
  await checkSeals(ctx.tx, c.siteId, input.seals)
  let pub: { publicKey: string; fingerprint: string } | null = null
  if (c.kind === 'ssh_key') {
    if (!input.publicKey) throw vaultRefused('public_key')
    pub = await checkedPublicKey(input.publicKey)
  }
  // The new seals are bound to the next generation (the browser sealed with it): an old seal put back does not open.
  if (input.generation !== c.generation + 1) throw vaultRefused('generation')
  // Passwords: the public copy of the hosts the browser sealed the value for (blockers only; the runner enforces).
  const targets: SealTarget[] = c.kind === 'ssh_key' ? [] : (input.targets ?? [])
  if (c.kind === 'ssh_key' && input.targets?.length) throw vaultRefused('targets_key')
  await cancelJobsUsing(ctx, c.id, 'credential_replaced')
  await ctx.tx.delete(infraCredentialSeals).where(eq(infraCredentialSeals.credentialId, c.id))
  await ctx.tx.insert(infraCredentialSeals).values(input.seals.map((s) => ({ credentialId: c.id, fingerprint: s.fingerprint, blob: s.blob })))
  await ctx.tx
    .update(infraCredentials)
    .set({ ...(pub ? pub : {}), generation: c.generation + 1, targets, rotateDueAt: dueFrom(c.rotateDays), remindedAt: null, overdueRemindedAt: null })
    .where(eq(infraCredentials.id, c.id))
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.credential.rotated', siteId: c.siteId, credentialId: c.id, summary: `เปลี่ยนค่า ${c.name}${c.kind === 'ssh_key' ? '' : ` (ใช้ได้กับ ${targets.length} เครื่อง)`}`, payload: { fingerprint: pub?.fingerprint ?? null, previous: c.fingerprint, generation: c.generation + 1, targets } })
}

/**
 * The hosts a password (or the sudo password of a login) is used on, with their pins: what the manager's browser seals
 * the value for (security re-review of #205, N1). A host can only be included once a vault manager pinned its key.
 */
export async function credentialTargets(db: Conn, me: Me, id: string): Promise<CredentialTarget[]> {
  if (!(await canManageCredentials(db, me))) throw forbidden()
  const [c] = await db.select().from(infraCredentials).where(eq(infraCredentials.id, id))
  if (!c) throw notFound()
  const loginId = c.kind === 'sudo' ? c.boundTo : c.id
  if (!loginId) return []
  const [login] = await db.select().from(infraCredentials).where(eq(infraCredentials.id, loginId))
  const rows = await db
    .select({ h: infraSshHosts, name: infraAssets.name, k: infraHostKeys })
    .from(infraSshHosts)
    .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
    .leftJoin(infraHostKeys, eq(infraHostKeys.assetId, infraSshHosts.assetId))
    .where(and(eq(infraSshHosts.credentialId, loginId), eq(infraAssets.state, 'active')))
    .orderBy(asc(infraAssets.name))
  return rows.slice(0, PASSWORD_TARGETS_MAX).map(({ h, name, k }) => {
    const pinned = k?.status === 'confirmed' && !!k.fingerprint && k.confirmedByManager
    const user = login?.loginUser ?? null
    return {
      assetId: h.assetId,
      name,
      address: h.address,
      port: h.port,
      user,
      hostKey: pinned ? k!.fingerprint : null,
      hostKeyAlgorithm: pinned ? k!.algorithm : null,
      pinnedByManager: pinned,
      authorized: pinned && !!user && targetAllowed(c.targets, { address: h.address, port: h.port, user, hostKey: k!.fingerprint! }),
    }
  })
}

export async function patchCredential(ctx: WorkCtx, me: Me, id: string, patch: CredentialPatch): Promise<void> {
  await requireManager(ctx, me)
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, id)).for('update')
  if (!c) throw notFound()
  if (c.status === 'revoked') throw invalidState('credential_revoked')
  if (patch.name) checkPlain({ name: patch.name })
  if (patch.scope && c.kind === 'sudo') throw vaultRefused('sudo_scope')
  if (patch.sudoMode && c.kind === 'sudo') throw vaultRefused('sudo_mode')
  await checkScope(ctx.tx, c.siteId, patch.scope)
  const set: Partial<CredRow> = { ...patch }
  if (patch.rotateDays && c.rotateDueAt) set.rotateDueAt = new Date(c.rotateDueAt.getTime() + (patch.rotateDays - c.rotateDays) * DAY)
  try {
    await ctx.tx.update(infraCredentials).set(set).where(eq(infraCredentials.id, id))
  } catch (err) {
    if (isUnique(err)) throw nameTaken()
    throw err
  }
  if (patch.scope) {
    await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.credential.scope_changed', siteId: c.siteId, credentialId: c.id, summary: `แก้ขอบเขต ${c.name}`, payload: { from: c.scope, to: patch.scope } })
  }
  const others = Object.keys(patch).filter((k) => k !== 'scope')
  if (others.length) await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.credential.updated', siteId: c.siteId, credentialId: c.id, summary: `แก้ไข ${c.name}`, payload: { fields: others } })
}

/** "ปิดใช้งาน" (§4.5): at once; core drops its seals so nothing can be handed to a runner again. Its sudo password goes too. */
export async function revokeCredential(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  await requireManager(ctx, me)
  const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, id)).for('update')
  if (!c) throw notFound()
  if (c.status === 'revoked') return
  const bound = await ctx.tx.select({ id: infraCredentials.id }).from(infraCredentials).where(and(eq(infraCredentials.boundTo, c.id), ne(infraCredentials.status, 'revoked')))
  const ids = [c.id, ...bound.map((b) => b.id)]
  await ctx.tx.update(infraCredentials).set({ status: 'revoked', revokedAt: new Date(), revokedBy: me.id }).where(inArray(infraCredentials.id, ids))
  await ctx.tx.delete(infraCredentialSeals).where(inArray(infraCredentialSeals.credentialId, ids))
  // A run already under way stops before its next host (the runner asks `infra_ssh_job_active`).
  for (const x of ids) await cancelJobsUsing(ctx, x, 'credential_revoked')
  for (const x of ids) {
    await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.credential.revoked', siteId: c.siteId, credentialId: x, summary: x === c.id ? `ปิดใช้งาน ${c.name}` : `ปิดใช้งานรหัส sudo ของ ${c.name}`, payload: { fingerprint: x === c.id ? c.fingerprint : null } })
  }
}

/**
 * Re-seal (§4.2): an existing runner of the site opens the site's credentials and seals them to the confirmed keys
 * that have no seal yet, in memory. Core sees ciphertext only. Returns the job, or null when nothing is missing.
 */
export async function requestReseal(ctx: WorkCtx, me: Me, siteId: string): Promise<string | null> {
  await requireManager(ctx, me)
  const [site] = await ctx.tx.select().from(infraSites).where(eq(infraSites.id, siteId))
  if (!site) throw notFound()
  const creds = (await listCredentials(ctx.tx, me)).filter((c) => c.siteId === siteId && c.status === 'active' && c.missingSeals.length)
  if (!creds.length) return null
  const jobId = await queueJob(ctx, { kind: 'reseal', siteId, requestedBy: me.id, payload: { credentialIds: creds.map((c) => c.id) } })
  await opsAudit(ctx.tx, { ...actor(ctx), action: 'infra.credential.reseal_requested', siteId, jobId, summary: `ขอปิดผนึกใหม่ ${creds.length} รายการในไซต์ ${site.name}`, payload: { credentialIds: creds.map((c) => c.id) } })
  return jobId
}

/** The runner sealed credentials to the new keys: only seals for confirmed keys of the site that had none. */
export async function completeReseal(ctx: WorkCtx, rc: RunnerCtx, jobId: string, siteId: string, wanted: string[], out: { id: string; seals: SealInput[] }[]): Promise<number> {
  const keys = await sealKeys(ctx.tx, siteId)
  let added = 0
  for (const cr of out) {
    if (!wanted.includes(cr.id)) continue
    const [c] = await ctx.tx.select().from(infraCredentials).where(eq(infraCredentials.id, cr.id)).for('update')
    if (!c || c.status !== 'active' || c.siteId !== siteId) continue
    const have = await ctx.tx.select({ fingerprint: infraCredentialSeals.fingerprint }).from(infraCredentialSeals).where(eq(infraCredentialSeals.credentialId, c.id))
    const fresh = cr.seals.filter((s) => isSealBlob(s.blob) && keys.some((k) => k.fingerprint === s.fingerprint) && !have.some((h) => h.fingerprint === s.fingerprint))
    if (!fresh.length) continue
    await ctx.tx.insert(infraCredentialSeals).values(fresh.map((s) => ({ credentialId: c.id, fingerprint: s.fingerprint, blob: s.blob })))
    added += fresh.length
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc.runner.id, siteId, credentialId: c.id, jobId, action: 'infra.credential.resealed', summary: `ปิดผนึก ${c.name} ให้เครื่องรันใหม่ ${fresh.length} เครื่อง`, payload: { fingerprints: fresh.map((s) => s.fingerprint) } })
  }
  return added
}
