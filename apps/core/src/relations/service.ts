import { createHash } from 'node:crypto'
import {
  compareVersions,
  isPackageName,
  type ContractKind,
  type DetectedRepo,
  type DirectoryCard,
  type Me,
  type PackageEcosystem,
  type ProjectRelations,
  type ProjectSurface,
  type ProjectSurfacePatch,
  type PublishedPackage,
  type RelationDeclare,
  type RelationDecide,
  type RelationEvidence,
  type RelationKind,
  type RelationPackageUse,
  type RelationState,
  type RelationView,
  type RelationWhat,
} from '@yoda/shared'
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { hostForRepo, repoRef, type CodeHostDeps } from '../code-hosts/connections.js'
import { pgClient, type Db, type Tx } from '../db/client.js'
import { deployEnvironments, people, projectAppUrls, projectMembers, projectRelations, projectRepos, projects, projectSurfaces, projectTestEnvironments, releases } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { canManageProject } from '../projects/access.js'
import { unitRefs, unitScope } from '../projects/owner-unit.js'
import { normalise } from '../secretary/project-tools.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { scanRepo, type ScanHost, type ScanOptions } from './detect.js'

/**
 * Work across projects phase A (docs/design/2026-12-19-cross-project.md §4, §8, §11): relations between projects,
 * what a project publishes, Yoda's suggestions from the repositories, and the project directory. A relation grants
 * reading the provider's surface (phase C), nothing more: no membership, no repository rights.
 */

type Conn = Db | Tx
type RelationRow = typeof projectRelations.$inferSelect
type SurfaceRow = typeof projectSurfaces.$inferSelect

export type RelationDeps = WorkDeps & Pick<CodeHostDeps, 'gitlab' | 'settings' | 'outbound' | 'githubApiUrl'>

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

/* ---------- reading ---------- */

async function surfaceRow(db: Conn, projectId: string): Promise<SurfaceRow | null> {
  const [row] = await db.select().from(projectSurfaces).where(eq(projectSurfaces.projectId, projectId))
  return row ?? null
}

/** Every published package of a project: detected ones its PM did not hide, then the ones added by hand. */
export function publishedPackages(s: Pick<SurfaceRow, 'detected' | 'manualPackages' | 'hiddenPackages'> | null): PublishedPackage[] {
  if (!s) return []
  const hidden = new Set(s.hiddenPackages)
  const out: PublishedPackage[] = []
  const seen = new Set<string>()
  for (const r of s.detected) {
    for (const p of r.published) {
      const k = `${p.ecosystem}|${p.name}`
      // Checked again here (M2): a name stored by an older look is shown only if it is a package name.
      if (hidden.has(p.name) || seen.has(k) || !isPackageName(p.ecosystem, p.name)) continue
      seen.add(k)
      out.push({ ecosystem: p.ecosystem, name: p.name, repoId: r.repoId, repoPath: r.repoPath, version: p.version, source: 'detected' })
    }
  }
  for (const p of s.manualPackages) {
    const k = `${p.ecosystem}|${p.name}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ ecosystem: p.ecosystem, name: p.name, repoId: null, repoPath: null, version: null, source: 'manual' })
  }
  return out
}

const apiKindsOf = (s: SurfaceRow | null): ContractKind[] => [...new Set((s?.detected ?? []).flatMap((r) => r.apiKinds))].sort()
const apiNamesOf = (s: SurfaceRow | null): string[] => [...new Set((s?.detected ?? []).flatMap((r) => r.apiNames))].sort()

async function namesOf(db: Conn, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, [...new Set(ids)]))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** The latest released version of each project (its Yoda releases). */
async function latestVersions(db: Conn, projectIds: string[]): Promise<Map<string, string>> {
  if (!projectIds.length) return new Map()
  const rows = await db
    .select({ projectId: releases.projectId, version: releases.version })
    .from(releases)
    .where(and(inArray(releases.projectId, [...new Set(projectIds)]), eq(releases.state, 'released')))
  const out = new Map<string, string>()
  for (const r of rows) {
    const cur = out.get(r.projectId)
    if (!cur || compareVersions(r.version, cur) > 0) out.set(r.projectId, r.version)
  }
  return out
}

export async function getSurface(db: Conn, projectId: string): Promise<ProjectSurface> {
  const s = await surfaceRow(db, projectId)
  const contacts = await namesOf(db, s?.defaultContacts ?? [])
  return {
    projectId,
    packages: publishedPackages(s),
    contractGlobs: s?.contractGlobs ?? [],
    openToConsumers: s?.openToConsumers ?? false,
    unlisted: s?.unlisted ?? false,
    defaultContacts: (s?.defaultContacts ?? []).filter((id) => contacts.has(id)).map((id) => ({ id, name: contacts.get(id)! })),
    apiKinds: apiKindsOf(s),
    apiNames: apiNamesOf(s),
    scannedAt: iso(s?.scannedAt),
    scanProblems: (s?.detected ?? []).filter((r) => r.problem).map((r) => ({ repoPath: r.repoPath, problem: r.problem! })),
  }
}

/**
 * Of `ids`, the projects a reader may see named (re-review of PR #211, N1): active ordinary projects that are listed,
 * or unlisted ones the reader is a member of (admins: all), the same rule as the directory.
 */
async function nameableProjects(db: Conn, me: Me, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)]
  if (!unique.length) return new Set()
  const live = (await db.select({ id: projects.id }).from(projects).where(and(inArray(projects.id, unique), eq(projects.status, 'active'), eq(projects.kind, 'project')))).map((p) => p.id)
  if (!live.length || me.isAdmin) return new Set(live)
  const unlisted = new Set(
    (await db.select({ id: projectSurfaces.projectId }).from(projectSurfaces).where(and(inArray(projectSurfaces.projectId, live), eq(projectSurfaces.unlisted, true)))).map((r) => r.id),
  )
  if (!unlisted.size) return new Set(live)
  const mine = new Set(
    (await db.select({ id: projectMembers.projectId }).from(projectMembers).where(and(inArray(projectMembers.projectId, [...unlisted]), eq(projectMembers.personId, me.id)))).map((r) => r.id),
  )
  return new Set(live.filter((id) => !unlisted.has(id) || mine.has(id)))
}

async function toViews(db: Conn, me: Me, rows: RelationRow[]): Promise<RelationView[]> {
  if (!rows.length) return []
  const projectIds = [...new Set(rows.flatMap((r) => [r.consumerProjectId, r.providerProjectId, ...(r.what.alsoClaimedBy ?? [])]))]
  const names = new Map((await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds))).map((p) => [p.id, p.name]))
  const contacts = await namesOf(db, rows.flatMap((r) => r.contacts))
  const latest = await latestVersions(db, rows.map((r) => r.providerProjectId))
  const claimers = await nameableProjects(db, me, rows.flatMap((r) => r.what.alsoClaimedBy ?? []))
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind as RelationKind,
    state: r.state as RelationState,
    consumer: { id: r.consumerProjectId, name: names.get(r.consumerProjectId) ?? '' },
    provider: { id: r.providerProjectId, name: names.get(r.providerProjectId) ?? '' },
    declaredBy: r.declaredBy,
    what: { packages: r.what.packages ?? [], endpoints: r.what.endpoints ?? [], claims: r.what.claims ?? [] },
    evidence: r.evidence,
    contacts: r.contacts.filter((id) => contacts.has(id)).map((id) => ({ id, name: contacts.get(id)! })),
    latestVersion: latest.get(r.providerProjectId) ?? null,
    alsoClaimedBy: (r.what.alsoClaimedBy ?? []).filter((id) => claimers.has(id) && names.has(id)).map((id) => ({ id, name: names.get(id)! })),
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }))
}

/** The relations tab: members and admins of the project; suggestions for its PM and admins only. */
export async function projectRelationsTab(db: Db, me: Me, projectId: string): Promise<ProjectRelations> {
  if (!(await canSeeProject(db, me, projectId))) throw notFound()
  const canManage = await canManageProject(db, me, projectId)
  const rows = await db
    .select()
    .from(projectRelations)
    .where(or(eq(projectRelations.consumerProjectId, projectId), eq(projectRelations.providerProjectId, projectId)))
    .orderBy(asc(projectRelations.createdAt))
  const views = await toViews(db, me, rows)
  const shown = (v: RelationView) => v.state === 'proposed' || v.state === 'active'
  const sortWaiting = (a: RelationView, b: RelationView) => Number(b.state === 'proposed') - Number(a.state === 'proposed') || a.provider.name.localeCompare(b.provider.name)
  return {
    projectId,
    uses: views.filter((v) => v.kind !== 'related' && v.consumer.id === projectId && shown(v)).sort(sortWaiting),
    usedBy: views.filter((v) => v.kind !== 'related' && v.provider.id === projectId && shown(v)).sort(sortWaiting),
    related: views.filter((v) => v.kind === 'related' && shown(v)).sort(sortWaiting),
    // A suggestion is the consumer's to confirm (either side of a `related` one).
    suggestions: canManage ? views.filter((v) => v.state === 'suggested' && (v.consumer.id === projectId || v.kind === 'related')) : [],
    surface: await getSurface(db, projectId),
    canManage,
  }
}

/* ---------- people to tell ---------- */

async function pmsOf(db: Conn, projectId: string): Promise<string[]> {
  const rows = await db.select({ personId: projectMembers.personId, roles: projectMembers.roles }).from(projectMembers).where(eq(projectMembers.projectId, projectId))
  return rows.filter((r) => r.roles.includes('PM')).map((r) => r.personId)
}

async function tellPms(ctx: WorkCtx, projectId: string, title: string, body: string, dedupeKey: string | null): Promise<void> {
  for (const personId of await pmsOf(ctx.tx, projectId)) {
    if (personId === ctx.actorId) continue
    await notify(ctx, { personId, kind: 'project_relation', title, body, link: `/projects/${projectId}?tab=relations`, dedupeKey })
  }
}

const KIND_TH: Record<RelationKind, string> = { uses_library: 'ใช้ไลบรารี', calls_api: 'เรียก API', related: 'เกี่ยวข้อง' }

/**
 * A notification's dedupe key per relation, what happened and day (security review of PR #211, L4): declaring,
 * ending and declaring again tells the other side's PMs once a day, not once per round.
 */
const dailyKey = (r: RelationRow, what: string) => `relation:${r.consumerProjectId}:${r.providerProjectId}:${r.kind}:${what}:${new Date().toISOString().slice(0, 10)}`

/** Records a relation event on both projects' timelines (once on each). */
async function relationEvent(ctx: WorkCtx, type: 'relation.suggested' | 'relation.dismissed' | 'relation.proposed' | 'relation.activated' | 'relation.declined' | 'relation.ended' | 'relation.contacts_changed', r: RelationRow, opts: { reason?: string | null; only?: string; payload?: Record<string, unknown> } = {}): Promise<void> {
  for (const projectId of opts.only ? [opts.only] : [r.consumerProjectId, r.providerProjectId]) {
    await recordEvent(ctx, {
      type,
      projectId,
      workItemId: null,
      taskId: null,
      reason: opts.reason ?? null,
      payload: {
        relationId: r.id,
        kind: r.kind,
        consumerProjectId: r.consumerProjectId,
        providerProjectId: r.providerProjectId,
        otherProjectId: projectId === r.consumerProjectId ? r.providerProjectId : r.consumerProjectId,
        ...opts.payload,
      },
    })
  }
}

async function projectName(db: Conn, id: string): Promise<string> {
  const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, id))
  return p?.name ?? ''
}

/* ---------- acting on a relation ---------- */

/** A project another project may relate to: an active ordinary project (never the shared space). */
async function relatableProject(db: Conn, id: string): Promise<{ id: string; name: string } | null> {
  const [p] = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.id, id), eq(projects.status, 'active'), eq(projects.kind, 'project')))
  return p ?? null
}

async function isMemberOf(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const [m] = await db.select({ p: projectMembers.projectId }).from(projectMembers).where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id)))
  return !!m
}

/** An unlisted project is known to its members and admins only: to anyone else it does not exist. */
async function requireVisibleInDirectory(db: Conn, me: Me, projectId: string): Promise<void> {
  const s = await surfaceRow(db, projectId)
  if (s?.unlisted && !(await isMemberOf(db, me, projectId))) throw notFound()
}

const lockRelation = async (tx: Tx, id: string): Promise<RelationRow> => {
  const [r] = await tx.select().from(projectRelations).where(eq(projectRelations.id, id)).for('update')
  if (!r) throw notFound()
  return r
}

/** Packages a PM named, as uses without a repository (the detection fills repositories and versions later). */
const namedPackages = (names: string[] | undefined): RelationPackageUse[] =>
  (names ?? []).map((name) => ({ ecosystem: (name.includes(':') && !name.startsWith('@') ? 'maven' : 'npm') as PackageEcosystem, name, repoId: null, repoPath: null, range: null, resolved: null }))

/**
 * The consumer's PM declares a relation (or confirms a suggestion). It becomes `proposed`, or `active` at once for a
 * library that is open to consumers (D2). A `related` link may be declared from either side; the other side accepts.
 */
export async function declareRelation(deps: RelationDeps, me: Me, fromProjectId: string, input: RelationDeclare): Promise<RelationView> {
  const db = deps.db
  if (!(await canSeeProject(db, me, fromProjectId))) throw notFound()
  if (input.providerProjectId === fromProjectId) throw invalidState('same_project')
  const from = await relatableProject(db, fromProjectId)
  if (!from) throw invalidState('project_not_relatable')
  const other = await relatableProject(db, input.providerProjectId)
  if (!other) throw notFound()
  await requireVisibleInDirectory(db, me, other.id)
  const [consumer, provider] = input.kind === 'related' ? [fromProjectId, other.id].sort() as [string, string] : [fromProjectId, other.id]
  const id = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (!(await canManageProject(ctx.tx, me, fromProjectId))) throw forbidden()
    await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext('project-relations'))`)
    const [existing] = await ctx.tx
      .select()
      .from(projectRelations)
      .where(and(eq(projectRelations.consumerProjectId, consumer), eq(projectRelations.providerProjectId, provider), eq(projectRelations.kind, input.kind)))
      .for('update')
    return activate(ctx, me, existing ?? null, { consumer, provider, kind: input.kind, from: fromProjectId, packages: namedPackages(input.packages) })
  })
  return (await toViews(db, me, await db.select().from(projectRelations).where(eq(projectRelations.id, id))))[0]!
}

async function activate(
  ctx: WorkCtx,
  me: Me,
  existing: RelationRow | null,
  v: { consumer: string; provider: string; kind: RelationKind; from: string; packages: RelationPackageUse[] },
): Promise<string> {
  if (existing && (existing.state === 'proposed' || existing.state === 'active')) throw invalidState('relation_exists')
  const providerSurface = await surfaceRow(ctx.tx, v.provider)
  const open = v.kind === 'uses_library' && !!providerSurface?.openToConsumers
  const state: RelationState = open ? 'active' : 'proposed'
  const what: RelationWhat = existing ? { packages: mergePackages(existing.what.packages ?? [], v.packages), endpoints: existing.what.endpoints ?? [] } : { packages: v.packages, endpoints: [] }
  const values = { state, declaredBy: v.from, what, reason: null, evidenceHash: null, createdBy: me.id, confirmedBy: open ? me.id : null, endedBy: null, updatedAt: new Date() }
  const [row] = existing
    ? await ctx.tx.update(projectRelations).set(values).where(eq(projectRelations.id, existing.id)).returning()
    : await ctx.tx.insert(projectRelations).values({ consumerProjectId: v.consumer, providerProjectId: v.provider, kind: v.kind, ...values }).returning()
  const r = row!
  const other = v.from === r.consumerProjectId ? r.providerProjectId : r.consumerProjectId
  const fromName = await projectName(ctx.tx, v.from)
  if (open) {
    await relationEvent(ctx, 'relation.activated', r, { payload: { openToConsumers: true } })
    await tellPms(ctx, other, `${fromName} ใช้ไลบรารีของโครงการนี้แล้ว`, 'เชื่อมโยงทันทีเพราะโครงการนี้เปิดให้โครงการอื่นใช้ (ดูได้ในแท็บความเชื่อมโยง)', dailyKey(r, 'active'))
  } else {
    await relationEvent(ctx, 'relation.proposed', r)
    await tellPms(ctx, other, `${fromName} ขอเชื่อมโยงกับโครงการนี้ (${KIND_TH[v.kind]})`, 'กรุณายืนยันหรือปฏิเสธในแท็บความเชื่อมโยง', dailyKey(r, 'proposed'))
  }
  return r.id
}

function mergePackages(a: RelationPackageUse[], b: RelationPackageUse[]): RelationPackageUse[] {
  const out = [...a]
  for (const p of b) if (!out.some((x) => x.name === p.name)) out.push(p)
  return out
}

/** Which side may act as "the consumer's PM" on a suggestion: the consumer, or either side of a `related` one. */
async function suggestionSide(db: Conn, me: Me, r: RelationRow, asProjectId: string | undefined): Promise<string> {
  const sides = r.kind === 'related' ? [r.consumerProjectId, r.providerProjectId] : [r.consumerProjectId]
  const side = asProjectId ?? sides[0]!
  if (!sides.includes(side)) throw forbidden()
  if (!(await canSeeProject(db, me, side))) throw notFound()
  if (!(await canManageProject(db, me, side))) throw forbidden()
  return side
}

/** The consumer's PM confirms one of Yoda's suggestions: the same as declaring it. */
export async function confirmSuggestion(deps: RelationDeps, me: Me, relationId: string, asProjectId?: string): Promise<RelationView> {
  const [r] = await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))
  if (!r) throw notFound()
  if (r.state !== 'suggested' && r.state !== 'dismissed') throw invalidState('not_a_suggestion')
  const side = await suggestionSide(deps.db, me, r, asProjectId)
  if (!(await relatableProject(deps.db, r.consumerProjectId)) || !(await relatableProject(deps.db, r.providerProjectId))) throw invalidState('project_not_relatable')
  // A project made unlisted since (L2) is not there to propose to, as when declaring.
  await requireVisibleInDirectory(deps.db, me, side === r.consumerProjectId ? r.providerProjectId : r.consumerProjectId)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const locked = await lockRelation(ctx.tx, relationId)
    if (locked.state !== 'suggested' && locked.state !== 'dismissed') throw invalidState('not_a_suggestion')
    await activate(ctx, me, locked, { consumer: locked.consumerProjectId, provider: locked.providerProjectId, kind: locked.kind as RelationKind, from: side, packages: [] })
  })
  return (await toViews(deps.db, me, await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))))[0]!
}

/** "Not this": the suggestion is remembered with its evidence and comes back only when the evidence changes. */
export async function dismissSuggestion(deps: RelationDeps, me: Me, relationId: string, asProjectId?: string): Promise<void> {
  const [r] = await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))
  if (!r) throw notFound()
  const side = await suggestionSide(deps.db, me, r, asProjectId)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const locked = await lockRelation(ctx.tx, relationId)
    if (locked.state !== 'suggested') throw invalidState('not_a_suggestion')
    const [row] = await ctx.tx
      .update(projectRelations)
      .set({ state: 'dismissed', evidenceHash: evidenceHash(locked.evidence), updatedAt: new Date() })
      .where(eq(projectRelations.id, relationId))
      .returning()
    await relationEvent(ctx, 'relation.dismissed', row!, { only: side })
  })
}

/** The side that answers a proposal: the provider, or for `related` the side that did not declare it. */
const answeringSide = (r: RelationRow) => (r.kind === 'related' ? (r.declaredBy === r.consumerProjectId ? r.providerProjectId : r.consumerProjectId) : r.providerProjectId)

/** The provider's PM accepts a proposed relation, or declines it with a reason. */
export async function decideRelation(deps: RelationDeps, me: Me, relationId: string, input: RelationDecide): Promise<RelationView> {
  const [r] = await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))
  if (!r) throw notFound()
  const side = answeringSide(r)
  if (!(await canSeeProject(deps.db, me, side))) throw notFound()
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (!(await canManageProject(ctx.tx, me, side))) throw forbidden()
    const locked = await lockRelation(ctx.tx, relationId)
    if (locked.state !== 'proposed') throw invalidState('not_proposed')
    const [row] = await ctx.tx
      .update(projectRelations)
      .set(input.accept ? { state: 'active', confirmedBy: me.id, reason: null, updatedAt: new Date() } : { state: 'declined', reason: input.reason, endedBy: me.id, updatedAt: new Date() })
      .where(eq(projectRelations.id, relationId))
      .returning()
    const other = side === row!.consumerProjectId ? row!.providerProjectId : row!.consumerProjectId
    const sideName = await projectName(ctx.tx, side)
    if (input.accept) {
      await relationEvent(ctx, 'relation.activated', row!)
      await tellPms(ctx, other, `${sideName} ยืนยันความเชื่อมโยงแล้ว`, KIND_TH[row!.kind as RelationKind], dailyKey(row!, 'accepted'))
    } else {
      await relationEvent(ctx, 'relation.declined', row!, { reason: input.reason })
      await tellPms(ctx, other, `${sideName} ปฏิเสธความเชื่อมโยง`, input.reason, dailyKey(row!, 'declined'))
    }
  })
  return (await toViews(deps.db, me, await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))))[0]!
}

/** Either side's PM ends a relation (or withdraws a proposal). Nothing else changes in either project. */
export async function endRelation(deps: RelationDeps, me: Me, relationId: string, reason: string): Promise<RelationView> {
  const [r] = await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))
  if (!r) throw notFound()
  const sides = [r.consumerProjectId, r.providerProjectId]
  const visible: string[] = []
  for (const s of sides) if (await canSeeProject(deps.db, me, s)) visible.push(s)
  if (!visible.length) throw notFound()
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    let side: string | null = null
    for (const s of visible) if (await canManageProject(ctx.tx, me, s)) side ??= s
    if (!side) throw forbidden()
    const locked = await lockRelation(ctx.tx, relationId)
    if (locked.state !== 'proposed' && locked.state !== 'active') throw invalidState('not_open')
    const [row] = await ctx.tx.update(projectRelations).set({ state: 'ended', reason, endedBy: me.id, updatedAt: new Date() }).where(eq(projectRelations.id, relationId)).returning()
    await relationEvent(ctx, 'relation.ended', row!, { reason })
    const other = side === row!.consumerProjectId ? row!.providerProjectId : row!.consumerProjectId
    await tellPms(ctx, other, `${await projectName(ctx.tx, side)} สิ้นสุดความเชื่อมโยง`, reason, dailyKey(row!, 'ended'))
  })
  return (await toViews(deps.db, me, await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))))[0]!
}

/** The provider's PM names the contacts other projects' questions go to for this relation (members of the provider). */
export async function setRelationContacts(deps: RelationDeps, me: Me, relationId: string, personIds: string[]): Promise<RelationView> {
  const [r] = await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))
  if (!r) throw notFound()
  const side = r.providerProjectId
  if (!(await canSeeProject(deps.db, me, side))) throw notFound()
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (!(await canManageProject(ctx.tx, me, side))) throw forbidden()
    const locked = await lockRelation(ctx.tx, relationId)
    if (locked.state !== 'proposed' && locked.state !== 'active') throw invalidState('not_open')
    await requireMembers(ctx.tx, side, personIds)
    const [row] = await ctx.tx.update(projectRelations).set({ contacts: [...new Set(personIds)], updatedAt: new Date() }).where(eq(projectRelations.id, relationId)).returning()
    await relationEvent(ctx, 'relation.contacts_changed', row!, { only: side, payload: { contacts: row!.contacts } })
  })
  return (await toViews(deps.db, me, await deps.db.select().from(projectRelations).where(eq(projectRelations.id, relationId))))[0]!
}

async function requireMembers(tx: Conn, projectId: string, personIds: string[]): Promise<void> {
  if (!personIds.length) return
  const rows = await tx.select({ personId: projectMembers.personId }).from(projectMembers).where(and(eq(projectMembers.projectId, projectId), inArray(projectMembers.personId, personIds)))
  if (new Set(rows.map((r) => r.personId)).size !== new Set(personIds).size) throw new HttpError(400, { error: 'not_member' })
}

/* ---------- the surface ---------- */

/** The project's PM (or an admin) changes what it publishes and its directory settings. */
export async function patchSurface(deps: RelationDeps, me: Me, projectId: string, patch: ProjectSurfacePatch): Promise<ProjectSurface> {
  if (!(await canSeeProject(deps.db, me, projectId))) throw notFound()
  const fields = Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (!(await canManageProject(ctx.tx, me, projectId))) throw forbidden()
    if (!(await relatableProject(ctx.tx, projectId))) throw invalidState('project_not_relatable')
    if (patch.defaultContacts) await requireMembers(ctx.tx, projectId, patch.defaultContacts)
    if (patch.contractGlobs?.length) {
      const repoIds = new Set((await ctx.tx.select({ id: projectRepos.id }).from(projectRepos).where(eq(projectRepos.projectId, projectId))).map((r) => r.id))
      if (patch.contractGlobs.some((g) => !repoIds.has(g.repoId))) throw new HttpError(400, { error: 'bad_request', reason: 'unknown_repo' })
    }
    const set = {
      ...(patch.manualPackages ? { manualPackages: dedupeBy(patch.manualPackages, (p) => `${p.ecosystem}|${p.name}`) } : {}),
      ...(patch.hiddenPackages ? { hiddenPackages: [...new Set(patch.hiddenPackages)] } : {}),
      ...(patch.contractGlobs ? { contractGlobs: patch.contractGlobs } : {}),
      ...(patch.openToConsumers !== undefined ? { openToConsumers: patch.openToConsumers } : {}),
      ...(patch.unlisted !== undefined ? { unlisted: patch.unlisted } : {}),
      ...(patch.defaultContacts ? { defaultContacts: [...new Set(patch.defaultContacts)] } : {}),
      updatedAt: new Date(),
    }
    const before = await surfaceRow(ctx.tx, projectId)
    await ctx.tx.insert(projectSurfaces).values({ projectId, ...set }).onConflictDoUpdate({ target: projectSurfaces.projectId, set })
    // Only a change of the listing acts (re-review of PR #211, N2): the dialog sends `unlisted` on every save.
    const wasUnlisted = before?.unlisted ?? false
    const listingChanged = patch.unlisted !== undefined && patch.unlisted !== wasUnlisted
    // Made unlisted (L2): the suggestions that name it go, open or dismissed: where it is the provider, and `related`
    // ones on either side. Its own suggestions as a consumer (and its dismissals of them) stay.
    if (listingChanged && patch.unlisted) {
      await ctx.tx
        .delete(projectRelations)
        .where(
          and(
            or(eq(projectRelations.providerProjectId, projectId), and(eq(projectRelations.kind, 'related'), eq(projectRelations.consumerProjectId, projectId))),
            inArray(projectRelations.state, ['suggested', 'dismissed']),
          ),
        )
    }
    // Suggestions are recomputed in a job, not in this request (N2), when what other projects are told changed.
    const packagesChanged =
      (patch.manualPackages !== undefined && !sameJson(before?.manualPackages ?? [], set.manualPackages)) ||
      (patch.hiddenPackages !== undefined && !sameJson([...(before?.hiddenPackages ?? [])].sort(), [...(set.hiddenPackages ?? [])].sort()))
    if (listingChanged || packagesChanged) ctx.jobs.push({ name: 'relations-refresh', id: 'all' })
    await recordEvent(ctx, { type: 'surface.updated', projectId, workItemId: null, taskId: null, payload: { fields } })
  })
  return getSurface(deps.db, projectId)
}

const dedupeBy = <T>(list: T[], key: (t: T) => string): T[] => {
  const seen = new Set<string>()
  return list.filter((t) => (seen.has(key(t)) ? false : (seen.add(key(t)), true)))
}

/* ---------- looking at the repositories ---------- */

/** How often a look waiting for another look of the same project checks the lock (R2). */
const SCAN_LOCK_POLL_MS = 500

/** A repository's identity across projects: its web address, without a trailing slash or `.git`, lower case. */
export const repoKey = (webUrl: string) => webUrl.trim().replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()

/**
 * Looks at every linked repository of a project (the `relations-scan` job: when a repository is linked, when a push
 * touches a manifest, weekly, or when its PM asks), stores what it found, then refreshes every suggestion.
 * One look per project at a time, across instances (re-review 2 of PR #211, R2): a look asked for (`now:<id>`) and a
 * push's look (`<id>`) have their own job keys, so they hold a session advisory lock on a connection of its own (no
 * transaction stays open over the host calls). With `wait` (the job), a look that finds another one running waits for
 * it (checking every half second, until its job is stopped), then looks: what was asked for is looked at after the
 * running look, never at the same time. Without `wait`, `busy`.
 */
export async function scanProject(
  deps: RelationDeps,
  projectId: string,
  opts: { hostFor?: (repo: typeof projectRepos.$inferSelect) => Promise<ScanHost | null>; wait?: boolean } & Pick<ScanOptions, 'signal' | 'analyze'> = {},
): Promise<'busy' | void> {
  const key = `yoda.relations-scan:${projectId}`
  const conn = await pgClient(deps.db).reserve()
  try {
    for (;;) {
      const [row] = await conn`select pg_try_advisory_lock(hashtext(${key})::bigint) as ok`
      if (row?.ok === true) break
      if (!opts.wait) return 'busy'
      if (opts.signal?.aborted) throw new Error('relations_scan_stopped')
      await new Promise((r) => setTimeout(r, SCAN_LOCK_POLL_MS))
    }
    try {
      await scanProjectLocked(deps, projectId, opts)
    } finally {
      await conn`select pg_advisory_unlock(hashtext(${key})::bigint)`.catch(() => undefined)
    }
  } finally {
    conn.release()
  }
}

async function scanProjectLocked(
  deps: RelationDeps,
  projectId: string,
  opts: { hostFor?: (repo: typeof projectRepos.$inferSelect) => Promise<ScanHost | null> } & Pick<ScanOptions, 'signal' | 'analyze'>,
): Promise<void> {
  const [p] = await deps.db.select({ id: projects.id, status: projects.status, kind: projects.kind }).from(projects).where(eq(projects.id, projectId))
  // An archived project and the shared space are never suggested: no look (L3).
  if (!p || p.status !== 'active' || p.kind !== 'project') return
  const repos = await deps.db.select().from(projectRepos).where(eq(projectRepos.projectId, projectId)).orderBy(asc(projectRepos.pathWithNamespace))
  const detected: DetectedRepo[] = []
  // An expired or stopped job stops here (re-review of PR #211, N4): nothing more is read, parsed or written.
  const stopped = () => {
    if (opts.signal?.aborted) throw new Error('relations_scan_stopped')
  }
  for (const repo of repos) {
    stopped()
    const host = opts.hostFor ? await opts.hostFor(repo) : await hostForRepo({ ...deps, gitlab: deps.gitlab ?? null }, repo).catch(() => null)
    if (!host) {
      detected.push({ repoId: repo.id, repoPath: repo.pathWithNamespace, hostKey: repoKey(repo.webUrl), webUrl: repo.webUrl, published: [], uses: [], apiRefs: [], apiKinds: [], apiNames: [], files: [], problem: 'not_connected' })
      continue
    }
    detected.push(await scanRepo(host, { repoId: repo.id, repoPath: repo.pathWithNamespace, webUrl: repo.webUrl, hostKey: repoKey(repo.webUrl), ref: repo.defaultBranch, repo: repoRef(repo) }, { signal: opts.signal, analyze: opts.analyze }))
  }
  stopped()
  await deps.db
    .insert(projectSurfaces)
    .values({ projectId, detected, scannedAt: new Date() })
    .onConflictDoUpdate({ target: projectSurfaces.projectId, set: { detected, scannedAt: new Date() } })
  await refreshSuggestions(deps)
}

/** A digest of evidence that ignores line numbers (a moved line is not new evidence). */
export function evidenceHash(evidence: RelationEvidence[]): string {
  const lines = evidence.map((e) => `${e.repoPath}|${e.path}|${e.text}`).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32)
}

type Claim = NonNullable<RelationWhat['claims']>[number]
type Candidate = { consumer: string; provider: string; kind: RelationKind; evidence: RelationEvidence[]; packages: RelationPackageUse[]; endpoints: string[]; claims: Claim[]; alsoClaimedBy: string[] }

/** Hosts an address pattern names (`https://*.x.org/*` names none: a wildcard is not one host). */
const hostOfPattern = (pattern: string): string | null => {
  const m = pattern.match(/^[a-z]+:\/\/([^/:*]+)(?::\d+)?(?:\/|$)/i)
  return m ? m[1]!.toLowerCase() : null
}

/**
 * Recomputes every suggestion from what the last looks found (plain matching, §4.4): a dependency on a package another
 * project publishes (`uses_library`), a codegen schema, generator spec or API address that names another project's
 * repository or one of its addresses (`calls_api`), one repository linked by two projects (`related`). Unlisted,
 * archived projects and the shared space are never suggested. Dismissed suggestions come back only with new evidence.
 */
export async function refreshSuggestions(deps: WorkDeps): Promise<{ suggested: number; removed: number }> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext('project-relations'))`)
    const live = await ctx.tx.select({ id: projects.id }).from(projects).where(and(eq(projects.status, 'active'), eq(projects.kind, 'project')))
    const liveIds = new Set(live.map((p) => p.id))
    const surfaces = (await ctx.tx.select().from(projectSurfaces)).filter((s) => liveIds.has(s.projectId))
    const unlisted = new Set(surfaces.filter((s) => s.unlisted).map((s) => s.projectId))
    // What each project publishes, and the addresses it answers to.
    // Who publishes a package is a claim (L1): found in its repository or added by its PM. Every claimer is named.
    const publishers = new Map<string, Map<string, Claim>>()
    for (const s of surfaces) {
      if (unlisted.has(s.projectId)) continue
      for (const pkg of publishedPackages(s)) {
        const k = `${pkg.ecosystem}|${pkg.name}`
        publishers.set(k, (publishers.get(k) ?? new Map()).set(s.projectId, pkg.source === 'manual' ? 'package_manual' : 'package_detected'))
      }
    }
    const hostsOf = new Map<string, Set<string>>()
    const addHost = (projectId: string, host: string | null) => {
      if (!host || !liveIds.has(projectId)) return
      hostsOf.set(projectId, (hostsOf.get(projectId) ?? new Set()).add(host.toLowerCase()))
    }
    for (const u of await ctx.tx.select({ projectId: projectAppUrls.projectId, pattern: projectAppUrls.pattern }).from(projectAppUrls)) addHost(u.projectId, hostOfPattern(u.pattern))
    for (const t of await ctx.tx.select({ projectId: projectTestEnvironments.projectId, url: projectTestEnvironments.url }).from(projectTestEnvironments)) addHost(t.projectId, hostOfPattern(t.url))
    for (const d of await ctx.tx
      .select({ projectId: projectRepos.projectId, url: deployEnvironments.externalUrl })
      .from(deployEnvironments)
      .innerJoin(projectRepos, eq(projectRepos.id, deployEnvironments.repoId))) if (d.url) addHost(d.projectId, hostOfPattern(d.url))
    const repos = await ctx.tx.select({ id: projectRepos.id, projectId: projectRepos.projectId, webUrl: projectRepos.webUrl, path: projectRepos.pathWithNamespace }).from(projectRepos)
    const liveRepos = repos.filter((r) => liveIds.has(r.projectId))

    const candidates = new Map<string, Candidate>()
    const add = (c: Pick<Candidate, 'consumer' | 'provider' | 'kind'>, ev: RelationEvidence, pkg?: RelationPackageUse, endpoint?: string, claim?: { how: Claim; others: Iterable<string> }) => {
      if (c.consumer === c.provider || unlisted.has(c.provider) || (c.kind === 'related' && unlisted.has(c.consumer))) return
      const k = `${c.consumer}|${c.provider}|${c.kind}`
      const cur = candidates.get(k) ?? { ...c, evidence: [], packages: [], endpoints: [], claims: [], alsoClaimedBy: [] }
      if (claim && !cur.claims.includes(claim.how)) cur.claims.push(claim.how)
      for (const o of claim?.others ?? []) if (o !== c.provider && o !== c.consumer && !cur.alsoClaimedBy.includes(o) && cur.alsoClaimedBy.length < 10) cur.alsoClaimedBy.push(o)
      if (cur.evidence.length < 20 && !cur.evidence.some((e) => e.repoId === ev.repoId && e.path === ev.path && e.text === ev.text)) cur.evidence.push(ev)
      if (pkg && !cur.packages.some((p) => p.name === pkg.name && p.repoId === pkg.repoId)) cur.packages.push(pkg)
      if (endpoint && !cur.endpoints.includes(endpoint) && cur.endpoints.length < 10) cur.endpoints.push(endpoint)
      candidates.set(k, cur)
    }
    for (const s of surfaces) {
      for (const r of s.detected) {
        for (const u of r.uses) {
          const claimers = publishers.get(`${u.ecosystem}|${u.name}`)
          for (const [provider, how] of claimers ?? []) {
            add(
              { consumer: s.projectId, provider, kind: 'uses_library' },
              { repoId: r.repoId, repoPath: r.repoPath, path: u.path, line: u.line, text: `${u.name}${u.range ? ` ${u.range}` : ''}`.slice(0, 200) },
              { ecosystem: u.ecosystem, name: u.name, repoId: r.repoId, repoPath: r.repoPath, range: u.range, resolved: u.resolved },
              undefined,
              { how, others: claimers!.keys() },
            )
          }
        }
        const ownHosts = hostsOf.get(s.projectId) ?? new Set<string>()
        for (const ref of r.apiRefs) {
          const value = ref.value.toLowerCase()
          for (const repo of liveRepos) {
            if (repo.projectId === s.projectId) continue
            const key = repoKey(repo.webUrl)
            if (value === key || value.startsWith(`${key}/`)) add({ consumer: s.projectId, provider: repo.projectId, kind: 'calls_api' }, { repoId: r.repoId, repoPath: r.repoPath, path: ref.path, line: ref.line, text: ref.value }, undefined, ref.value, { how: 'repo_url', others: [] })
          }
          if (!ref.host || ownHosts.has(ref.host)) continue
          // Unlisted projects are never named, not even as another owner of the address (N1).
          const owners = [...hostsOf].filter(([projectId, hosts]) => projectId !== s.projectId && !unlisted.has(projectId) && hosts.has(ref.host!)).map(([projectId]) => projectId)
          for (const projectId of owners) add({ consumer: s.projectId, provider: projectId, kind: 'calls_api' }, { repoId: r.repoId, repoPath: r.repoPath, path: ref.path, line: ref.line, text: ref.value }, undefined, ref.value, { how: 'app_host', others: owners })
        }
      }
    }
    // One repository linked by two projects: related (one of them may be a duplicate project).
    const byKey = new Map<string, typeof liveRepos>()
    for (const r of liveRepos) byKey.set(repoKey(r.webUrl), [...(byKey.get(repoKey(r.webUrl)) ?? []), r])
    for (const list of byKey.values()) {
      for (const a of list) for (const b of list) {
        if (a.projectId >= b.projectId) continue
        add({ consumer: a.projectId, provider: b.projectId, kind: 'related' }, { repoId: a.id, repoPath: a.path, path: '', line: null, text: `${a.path} (same repository)` })
      }
    }

    const existing = await ctx.tx.select().from(projectRelations)
    const byPair = new Map(existing.map((r) => [`${r.consumerProjectId}|${r.providerProjectId}|${r.kind}`, r]))
    let suggested = 0
    let removed = 0
    for (const [k, c] of candidates) {
      if (!liveIds.has(c.consumer) || !liveIds.has(c.provider)) continue
      const row = byPair.get(k)
      const claims = { claims: c.claims, alsoClaimedBy: c.alsoClaimedBy.filter((id) => liveIds.has(id) && !unlisted.has(id)) }
      const what: RelationWhat = { packages: c.packages, endpoints: c.endpoints, ...claims }
      if (!row) {
        const [r] = await ctx.tx.insert(projectRelations).values({ consumerProjectId: c.consumer, providerProjectId: c.provider, kind: c.kind, state: 'suggested', what, evidence: c.evidence }).returning()
        await relationEvent(ctx, 'relation.suggested', r!, c.kind === 'related' ? {} : { only: c.consumer })
        suggested++
        continue
      }
      if (row.state === 'dismissed') {
        if (row.evidenceHash !== evidenceHash(c.evidence)) {
          const [r] = await ctx.tx.update(projectRelations).set({ state: 'suggested', what, evidence: c.evidence, evidenceHash: null, updatedAt: new Date() }).where(eq(projectRelations.id, row.id)).returning()
          await relationEvent(ctx, 'relation.suggested', r!, c.kind === 'related' ? { payload: { newEvidence: true } } : { only: c.consumer, payload: { newEvidence: true } })
          suggested++
        }
        continue
      }
      // Suggested, proposed, active, declined, ended: keep the state, bring the versions and evidence up to date.
      const packages = mergePackages(c.packages, (row.what.packages ?? []).filter((p) => p.repoId === null && !c.packages.some((x) => x.name === p.name)))
      const next: RelationWhat = { packages, endpoints: c.endpoints, ...claims }
      // Unchanged rows are not written (L3): a look that found the same leaves the table alone.
      if (sameJson(row.what, next) && sameJson(row.evidence, c.evidence)) continue
      await ctx.tx.update(projectRelations).set({ what: next, evidence: c.evidence }).where(eq(projectRelations.id, row.id))
    }
    // Suggestions whose evidence is gone (or whose provider became unlisted or inactive) go; a dismissed one too once
    // a side it names is unlisted (L2), so it cannot be confirmed later.
    for (const row of existing) {
      const hidden = unlisted.has(row.providerProjectId) || (row.kind === 'related' && unlisted.has(row.consumerProjectId))
      if (row.state === 'dismissed' && hidden) {
        await ctx.tx.delete(projectRelations).where(and(eq(projectRelations.id, row.id), eq(projectRelations.state, 'dismissed')))
        removed++
        continue
      }
      if (row.state !== 'suggested' || candidates.has(`${row.consumerProjectId}|${row.providerProjectId}|${row.kind}`)) continue
      await ctx.tx.delete(projectRelations).where(and(eq(projectRelations.id, row.id), eq(projectRelations.state, 'suggested')))
      removed++
    }
    return { suggested, removed }
  })
}

/** JSON with sorted keys and no undefined members (jsonb keeps its own key order). */
const stable = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => [k, stable((v as Record<string, unknown>)[k])])) : v
/** Two JSON values with the same content. */
const sameJson = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b))

/* ---------- the directory ---------- */

type DirectoryRow = { card: DirectoryCard; haystack: { text: string; label: string }[]; noAi: boolean }
/** The rows a reader may see, and which active projects are "do not send to AI" or unlisted (seen or not). */
type Directory = { rows: DirectoryRow[]; noAi: Set<string>; unlisted: Set<string> }

async function directoryRows(db: Conn, me: Me): Promise<Directory> {
  const rows = await db
    .select({ id: projects.id, name: projects.name, description: projects.description, aliases: projects.aliases, noAi: projects.noAi, ownerUnitId: projects.ownerUnitId })
    .from(projects)
    .where(and(eq(projects.status, 'active'), eq(projects.kind, 'project')))
    .orderBy(asc(projects.name))
  if (!rows.length) return { rows: [], noAi: new Set(), unlisted: new Set() }
  const ids = rows.map((r) => r.id)
  const surfaces = new Map((await db.select().from(projectSurfaces).where(inArray(projectSurfaces.projectId, ids))).map((s) => [s.projectId, s]))
  const unlisted = new Set([...surfaces.values()].filter((s) => s.unlisted).map((s) => s.projectId))
  // Every listed project publishing a name (L1: a second claimer is shown on the card).
  const publishersOf = new Map<string, string[]>()
  for (const s of surfaces.values()) {
    if (s.unlisted) continue
    for (const x of publishedPackages(s)) publishersOf.set(`${x.ecosystem}|${x.name}`, [...(publishersOf.get(`${x.ecosystem}|${x.name}`) ?? []), s.projectId])
  }
  const members = await db
    .select({ projectId: projectMembers.projectId, personId: projectMembers.personId, roles: projectMembers.roles, name: people.displayName })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(inArray(projectMembers.projectId, ids))
  const mine = new Set(members.filter((m) => m.personId === me.id).map((m) => m.projectId))
  const latest = await latestVersions(db, ids)
  const live = await db
    .select({ consumer: projectRelations.consumerProjectId, provider: projectRelations.providerProjectId, kind: projectRelations.kind })
    .from(projectRelations)
    .where(eq(projectRelations.state, 'active'))
  const names = new Map(rows.map((r) => [r.id, r.name]))
  const contactNames = await namesOf(db, [...surfaces.values()].flatMap((s) => s.defaultContacts))
  const units = await unitRefs(db, rows.map((r) => r.ownerUnitId))
  const out: DirectoryRow[] = []
  for (const p of rows) {
    const s = surfaces.get(p.id) ?? null
    const member = mine.has(p.id)
    if (s?.unlisted && !member && !me.isAdmin) continue
    const pkgs = publishedPackages(s)
    const pms = members.filter((m) => m.projectId === p.id && m.roles.includes('PM')).map((m) => ({ id: m.personId, name: m.name }))
    const relations = live
      .filter((r) => r.consumer === p.id || r.provider === p.id)
      .map((r) => {
        const otherId = r.consumer === p.id ? r.provider : r.consumer
        return { otherId, kind: r.kind as RelationKind, direction: (r.kind === 'related' ? 'related' : r.consumer === p.id ? 'uses' : 'usedBy') as 'uses' | 'usedBy' | 'related' }
      })
      // A relation to a project the reader may not see in the directory is left out.
      .filter((r) => names.has(r.otherId) && !(surfaces.get(r.otherId)?.unlisted && !mine.has(r.otherId) && !me.isAdmin))
      .map((r) => ({ project: { id: r.otherId, name: names.get(r.otherId)! }, kind: r.kind, direction: r.direction }))
    const card: DirectoryCard = {
      id: p.id,
      name: p.name,
      description: p.description,
      aliases: p.aliases,
      pms,
      contacts: (s?.defaultContacts ?? []).filter((id) => contactNames.has(id)).map((id) => ({ id, name: contactNames.get(id)! })),
      packages: pkgs.map((x) => ({
        ecosystem: x.ecosystem,
        name: x.name,
        source: x.source,
        alsoBy: (publishersOf.get(`${x.ecosystem}|${x.name}`) ?? []).filter((id) => id !== p.id && names.has(id)).map((id) => ({ id, name: names.get(id)! })),
      })),
      apiKinds: apiKindsOf(s),
      latestVersion: latest.get(p.id) ?? null,
      relations,
      openToConsumers: s?.openToConsumers ?? false,
      unlisted: s?.unlisted ?? false,
      member,
      ownerUnit: units.get(p.ownerUnitId ?? '') ?? null,
      matched: null,
    }
    const haystack = [
      { text: p.name, label: p.name },
      ...p.aliases.map((a) => ({ text: a, label: a })),
      ...pkgs.map((x) => ({ text: x.name, label: `package ${x.name}` })),
      ...apiNamesOf(s).map((n) => ({ text: n, label: `GraphQL ${n}` })),
      // 1.108.0: the owning unit's names and code find the projects it owns.
      ...(card.ownerUnit ? [card.ownerUnit.code, card.ownerUnit.nameTh, card.ownerUnit.nameEn].filter(Boolean).map((n) => ({ text: n, label: `unit ${card.ownerUnit!.code}` })) : []),
      { text: p.description, label: '' },
    ]
    out.push({ card, haystack, noAi: p.noAi })
  }
  return { rows: out, noAi: new Set(rows.filter((r) => r.noAi).map((r) => r.id)), unlisted }
}

/** How well `q` matches a project: a name or package equal to it, then one that contains it, then the description. */
function score(q: string, row: DirectoryRow): { score: number; label: string | null } {
  let best = { score: 0, label: null as string | null }
  for (const [i, h] of row.haystack.entries()) {
    const t = normalise(h.text)
    if (!t) continue
    const desc = i === row.haystack.length - 1
    const s = t === q ? 100 : t.includes(q) ? (desc ? 30 : 70) : !desc && q.includes(t) && t.length >= 4 ? 50 : 0
    if (s > best.score) best = { score: s, label: h.label || null }
  }
  return best
}

/**
 * The project directory (D5): every active project's card for staff; unlisted ones for their members and admins.
 * `unit` (1.108.0): only projects owned by that unit or one of its sub-units.
 *
 * `forAi`: the assistant never learns even the names of "do not send to AI" projects (as find_project): neither their
 * cards nor their names in other cards' relations or as other publishers (security review of PR #211, M1).
 * `sharedThread`: the answer is read by others in a team thread (L5): unlisted projects are left out, but the
 * thread's own project.
 */
export async function listDirectory(db: Conn, me: Me, query?: string, opts: { forAi?: boolean; limit?: number; sharedThread?: string; unit?: string } = {}): Promise<DirectoryCard[]> {
  const dir = await directoryRows(db, me)
  let rows = dir.rows
  // 1.108.0: `unit` keeps the projects owned by the unit or one of its sub-units (after the visibility rules above).
  if (opts.unit) {
    const scope = await unitScope(db, opts.unit)
    rows = rows.filter((r) => r.card.ownerUnit !== null && scope.has(r.card.ownerUnit.id))
  }
  const drop = new Set<string>()
  if (opts.forAi) for (const id of dir.noAi) drop.add(id)
  if (opts.sharedThread !== undefined) for (const id of dir.unlisted) if (id !== opts.sharedThread) drop.add(id)
  if (drop.size) {
    rows = rows
      .filter((r) => !drop.has(r.card.id))
      .map((r) => ({
        ...r,
        card: {
          ...r.card,
          relations: r.card.relations.filter((x) => !drop.has(x.project.id)),
          packages: r.card.packages.map((x) => ({ ...x, alsoBy: x.alsoBy.filter((o) => !drop.has(o.id)) })),
        },
      }))
  }
  const q = normalise(query ?? '')
  if (!q) return rows.map((r) => r.card).slice(0, opts.limit ?? 500)
  return rows
    .map((r) => ({ r, m: score(q, r) }))
    .filter((x) => x.m.score > 0)
    .sort((a, b) => b.m.score - a.m.score || a.r.card.name.localeCompare(b.r.card.name))
    .slice(0, opts.limit ?? 100)
    .map((x) => ({ ...x.r.card, matched: x.m.label }))
}

export async function directoryCard(db: Conn, me: Me, projectId: string): Promise<DirectoryCard> {
  const card = (await directoryRows(db, me)).rows.find((r) => r.card.id === projectId)?.card
  if (!card) throw notFound()
  return card
}
