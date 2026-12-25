import {
  PATIENT_MARK_WAIT_DAYS,
  SOURCE_EDITABLE_FIELDS,
  type AssetLinkKind,
  type AssetState,
  type AttrValue,
  type InfraAsset,
  type InfraAssetCreate,
  type InfraAssetDetail,
  type InfraAssetPatch,
  type InfraAuditEntry,
  type InfraGraph,
  type InfraImport,
  type InfraImportResult,
  type InfraLink,
  type InfraLinkCreate,
  type Me,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { infraAssetProjects, infraAssets, infraAudit, infraLinks, people, projectMembers, projects } from '../db/schema.js'
import type { WorkCtx } from '../work/context.js'
import { isUnderLink, keepPatientMarkDate, tellAdmins, tellUnlinked } from './patient-mark.js'
import { assertNoSecrets } from './secrets.js'
import { endSetupLink } from './ssh/setup-link.js'

/**
 * The inventory (docs/design/infra-assets-proposal.md, phase A): assets, their projects, links and history. Staff see
 * the assets of projects they belong to; admins see all, including assets no project has adopted yet. Yoda is an
 * index (D2): an imported asset's facts change at its source, people change only the Yoda-only fields.
 */

type Conn = Db | Tx
export type AssetRow = typeof infraAssets.$inferSelect

/** Assets a person may see: an admin all; staff those linked to a project they belong to. */
export function visibleTo(me: Me): SQL {
  if (me.isAdmin) return sql`true`
  return sql`exists (select 1 from ${infraAssetProjects} ap join ${projectMembers} pm on pm.project_id = ap.project_id
    where ap.asset_id = ${infraAssets.id} and pm.person_id = ${me.id})`
}

/**
 * Hand-entered facts nobody confirmed within the review period (the smallest of its projects', default 90 days).
 * Assets a source or a collector keeps current are never due.
 */
export function dueSql(): SQL<boolean> {
  return sql<boolean>`coalesce(${checkDueSql()} < now(), false)`
}

/** When such an asset should be checked again; null for one a source or a collector keeps current, or a retired one. */
function checkDueSql(): SQL<Date | null> {
  // `${a}.id`, not `${a.id}`: a select from one table drops the table name of a column, and `id` was then the project's, so
  // the project's review period was ignored (always 90 days) wherever `due` was read.
  const a = infraAssets
  return sql<Date | null>`(case when ${a.sourceKind} = 'manual' and ${a.observedBy} is null and ${a.state} = 'active'
    then coalesce(${a.checkedAt}, ${a.createdAt}) + make_interval(days => coalesce(
      (select min(p.knowledge_review_days) from ${infraAssetProjects} ap join ${projects} p on p.id = ap.project_id where ap.asset_id = ${a}.id), 90)) end)`.mapWith(infraAssets.checkedAt)
}

/** Who last confirmed the asset, adopted it, or (one entered by hand) recorded or changed it: each sets `checkedAt`. */
async function checkedBy(db: Conn, row: AssetRow): Promise<string | null> {
  if (!row.checkedAt) return null
  const actions = ['confirmed', 'adopted', ...(row.sourceKind === 'manual' ? ['created', 'updated', 'imported'] : [])]
  const [r] = await db
    .select({ name: people.displayName })
    .from(infraAudit)
    .leftJoin(people, eq(people.id, infraAudit.actorId))
    .where(and(eq(infraAudit.assetId, row.id), eq(infraAudit.actorKind, 'person'), inArray(infraAudit.action, actions)))
    .orderBy(desc(infraAudit.at), desc(infraAudit.id))
    .limit(1)
  return r?.name ?? null
}

export async function writeAudit(
  tx: Conn,
  e: { assetId?: string | null; sourceId?: string | null; actorId: string | null; actorKind: 'person' | 'system' | 'runner'; action: string; summary: string; payload?: Record<string, unknown> },
): Promise<void> {
  await tx.insert(infraAudit).values({
    assetId: e.assetId ?? null,
    sourceId: e.sourceId ?? null,
    actorId: e.actorId,
    actorKind: e.actorKind,
    action: e.action,
    summary: e.summary.slice(0, 500),
    payload: e.payload ?? {},
  })
}

const actorOf = (ctx: WorkCtx): { actorId: string | null; actorKind: 'person' | 'system' | 'runner' } => ({
  actorId: ctx.actorId,
  actorKind: ctx.actorKind === 'person' ? 'person' : ctx.actorKind === 'ai' ? 'runner' : 'system',
})

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

/** Rows to the portal shape, with project names, owner names and whether `me` may change each. */
export async function toAssets(db: Conn, me: Me, rows: (AssetRow & { due: boolean })[]): Promise<InfraAsset[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const links = await db
    .select({ assetId: infraAssetProjects.assetId, projectId: infraAssetProjects.projectId, relation: infraAssetProjects.relation, projectName: projects.name })
    .from(infraAssetProjects)
    .innerJoin(projects, eq(projects.id, infraAssetProjects.projectId))
    .where(inArray(infraAssetProjects.assetId, ids))
    .orderBy(asc(projects.name))
  const ownerIds = [...new Set(rows.flatMap((r) => r.owners.map((o) => o.personId).filter((x): x is string => !!x)))]
  const names = new Map<string, string>()
  if (ownerIds.length) for (const p of await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, ownerIds))) names.set(p.id, p.name)
  const editorOf = me.isAdmin
    ? null
    : new Set(
        (
          await db
            .select({ projectId: projectMembers.projectId })
            .from(projectMembers)
            .where(and(eq(projectMembers.personId, me.id), sql`${projectMembers.roles} && array['PM','DEV']::text[]`))
        ).map((r) => r.projectId),
      )
  // When each retired asset was retired: its newest `retired` history line (indexed by asset; none are read for a list in use).
  const retiredIds = rows.filter((r) => r.state === 'retired').map((r) => r.id)
  const retiredAt = new Map<string, Date>()
  if (retiredIds.length) {
    const lines = await db
      .selectDistinctOn([infraAudit.assetId], { assetId: infraAudit.assetId, at: infraAudit.at })
      .from(infraAudit)
      .where(and(inArray(infraAudit.assetId, retiredIds), eq(infraAudit.action, 'retired')))
      .orderBy(infraAudit.assetId, desc(infraAudit.at))
    for (const l of lines) if (l.assetId) retiredAt.set(l.assetId, l.at)
  }
  return rows.map((r) => {
    const own = links.filter((l) => l.assetId === r.id)
    const canEdit = me.isAdmin || r.owners.some((o) => o.personId === me.id) || own.some((l) => editorOf!.has(l.projectId))
    return {
      id: r.id,
      kind: r.kind as InfraAsset['kind'],
      name: r.name,
      title: r.title,
      environment: r.environment as InfraAsset['environment'],
      criticality: r.criticality as InfraAsset['criticality'],
      holdsPatientData: r.holdsPatientData,
      noAi: r.noAi,
      owners: r.owners.map((o) => ({ personId: o.personId ?? null, team: o.team ?? null, displayName: o.personId ? (names.get(o.personId) ?? null) : null })),
      projects: own.map((l) => ({ projectId: l.projectId, relation: l.relation as 'owns' | 'uses', projectName: l.projectName })),
      repos: r.repos,
      attributes: r.attributes,
      observed: r.observed,
      secretRefs: r.secretRefs,
      notes: r.notes,
      sourceKind: r.sourceKind as InfraAsset['sourceKind'],
      sourceId: r.sourceId,
      sourceRef: r.sourceRef,
      observedAt: iso(r.observedAt),
      checkedAt: iso(r.checkedAt),
      due: r.due,
      drift: r.drift as InfraAsset['drift'],
      driftSince: iso(r.driftSince),
      driftDiff: r.driftDiff,
      state: r.state as InfraAsset['state'],
      retiredAt: iso(retiredAt.get(r.id)),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      canEdit,
    }
  })
}

export type AssetFilter = {
  projectId?: string
  kind?: string
  environment?: string
  drift?: string
  due?: boolean
  q?: string
  /** Default `active`; `retired` lists only the retired ones (1.122.1). Who sees an asset is the same for both. */
  state?: AssetState
  /** Admins: assets no project has adopted yet. */
  unassigned?: boolean
}

export async function listAssets(db: Conn, me: Me, f: AssetFilter): Promise<InfraAsset[]> {
  const a = infraAssets
  const where: SQL[] = [visibleTo(me), eq(a.state, f.state ?? 'active')]
  if (f.projectId) where.push(sql`exists (select 1 from ${infraAssetProjects} ap where ap.asset_id = ${a.id} and ap.project_id = ${f.projectId})`)
  if (f.unassigned) where.push(sql`not exists (select 1 from ${infraAssetProjects} ap where ap.asset_id = ${a.id})`)
  if (f.kind) where.push(eq(a.kind, f.kind))
  if (f.environment) where.push(eq(a.environment, f.environment))
  if (f.drift) where.push(eq(a.drift, f.drift))
  if (f.due) where.push(dueSql())
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    where.push(or(sql`${a.name} ilike ${like}`, sql`coalesce(${a.title}, '') ilike ${like}`)!)
  }
  const rows = await db
    .select({ row: a, due: dueSql() })
    .from(a)
    .where(and(...where))
    .orderBy(asc(a.environment), asc(a.kind), asc(sql`lower(${a.name})`))
    .limit(2000)
  return toAssets(db, me, rows.map((r) => ({ ...r.row, due: r.due })))
}

/**
 * Links among the given assets that `me` sees at both ends (the Infrastructure tab draws its tree from `runs_on` and
 * `part_of`, and shows the rest as relations).
 */
export async function linksAmong(db: Conn, me: Me, ids: string[]): Promise<{ fromId: string; toId: string; kind: AssetLinkKind }[]> {
  if (!ids.length) return []
  const visible = await db.select({ id: infraAssets.id }).from(infraAssets).where(and(inArray(infraAssets.id, ids), visibleTo(me)))
  const ok = visible.map((v) => v.id)
  if (!ok.length) return []
  const rows = await db
    .select({ fromId: infraLinks.fromId, toId: infraLinks.toId, kind: infraLinks.kind })
    .from(infraLinks)
    .where(and(inArray(infraLinks.fromId, ok), inArray(infraLinks.toId, ok)))
  return rows.map((r) => ({ ...r, kind: r.kind as AssetLinkKind }))
}

async function assetRow(db: Conn, me: Me, id: string, lock = false): Promise<AssetRow & { due: boolean }> {
  const q = db.select({ row: infraAssets, due: dueSql() }).from(infraAssets).where(and(eq(infraAssets.id, id), visibleTo(me)))
  const [r] = lock ? await q.for('update', { of: infraAssets }) : await q
  if (!r) throw notFound()
  return { ...r.row, due: r.due }
}

/** Links of an asset both ways, each end shown only when `me` may see it. */
async function linksOf(db: Conn, me: Me, id: string): Promise<InfraLink[]> {
  const rows = await db
    .select()
    .from(infraLinks)
    .where(or(eq(infraLinks.fromId, id), eq(infraLinks.toId, id)))
    .orderBy(asc(infraLinks.kind), asc(infraLinks.createdAt))
  const otherIds = [...new Set(rows.flatMap((l) => [l.fromId, l.toId]))]
  const seen = otherIds.length
    ? await db
        .select({ id: infraAssets.id, kind: infraAssets.kind, name: infraAssets.name })
        .from(infraAssets)
        .where(and(inArray(infraAssets.id, otherIds), visibleTo(me)))
    : []
  const byId = new Map(seen.map((s) => [s.id, { id: s.id, kind: s.kind as InfraAsset['kind'], name: s.name }]))
  return rows.map((l) => ({
    id: l.id,
    fromId: l.fromId,
    toId: l.toId,
    kind: l.kind as AssetLinkKind,
    from: byId.get(l.fromId) ?? null,
    to: byId.get(l.toId) ?? null,
    sourceKind: l.sourceKind as InfraLink['sourceKind'],
  }))
}

export async function historyOf(db: Conn, assetId: string, limit = 100): Promise<InfraAuditEntry[]> {
  const rows = await db
    .select({ id: infraAudit.id, at: infraAudit.at, action: infraAudit.action, actorKind: infraAudit.actorKind, summary: infraAudit.summary, actorName: people.displayName })
    .from(infraAudit)
    .leftJoin(people, eq(people.id, infraAudit.actorId))
    .where(eq(infraAudit.assetId, assetId))
    .orderBy(desc(infraAudit.at), desc(infraAudit.id))
    .limit(limit)
  return rows.map((r) => ({ id: r.id, at: r.at.toISOString(), action: r.action, actorKind: r.actorKind as InfraAuditEntry['actorKind'], summary: r.summary, actorName: r.actorName }))
}

export async function getAsset(db: Conn, me: Me, id: string): Promise<InfraAssetDetail> {
  const row = await assetRow(db, me, id)
  const [asset] = await toAssets(db, me, [row])
  const [check] = await db.select({ dueAt: checkDueSql() }).from(infraAssets).where(eq(infraAssets.id, id))
  return { ...asset!, checkedByName: await checkedBy(db, row), checkDueAt: iso(check?.dueAt), links: await linksOf(db, me, id), history: await historyOf(db, id) }
}

/** Project ids `me` holds PM or DEV in (null: an admin, every project). */
async function editableProjects(db: Conn, me: Me): Promise<Set<string> | null> {
  if (me.isAdmin) return null
  const rows = await db
    .select({ projectId: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), sql`${projectMembers.roles} && array['PM','DEV']::text[]`))
  return new Set(rows.map((r) => r.projectId))
}

/** May `me` change this asset: an admin, one of its owners, or a PM or DEV of one of its projects. */
async function assertCanEdit(db: Conn, me: Me, row: AssetRow): Promise<void> {
  if (me.isAdmin || row.owners.some((o) => o.personId === me.id)) return
  const mine = await editableProjects(db, me)
  const linked = await db.select({ projectId: infraAssetProjects.projectId }).from(infraAssetProjects).where(eq(infraAssetProjects.assetId, row.id))
  if (!linked.some((l) => mine!.has(l.projectId))) throw forbidden()
}

const ownerIds = (owners: { personId?: string | null; team?: string | null }[]) =>
  owners.map((o) => `${o.personId ?? ''}|${o.team ?? ''}`).sort().join(',')

/**
 * D14: the patient-data flag and the owners decide who must approve an infrastructure change and whether it may be
 * made directly. Only an admin or an existing owner changes the owners or turns the flag off (turning it on is
 * always allowed: it only adds protection). Returns what changes, for the audit line; 403 `owner_or_admin_only`.
 */
function protectedChanges(me: Me, row: AssetRow, next: { owners?: { personId?: string | null; team?: string | null }[]; holdsPatientData?: boolean }): string[] {
  const changed: string[] = []
  if (next.owners && ownerIds(next.owners) !== ownerIds(row.owners)) changed.push(`owners: ${ownerIds(row.owners) || 'none'} → ${ownerIds(next.owners) || 'none'}`)
  if (next.holdsPatientData === false && row.holdsPatientData) changed.push('holdsPatientData: yes → no')
  if (changed.length && !me.isAdmin && !row.owners.some((o) => o.personId === me.id)) throw new HttpError(403, { error: 'forbidden', reason: 'owner_or_admin_only' })
  return changed
}

/** Linking an asset to projects: each must exist, and `me` must be a PM or DEV there (or an admin). */
async function assertProjects(db: Conn, me: Me, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)]
  const found = await db.select({ id: projects.id }).from(projects).where(inArray(projects.id, unique.length ? unique : ['00000000-0000-0000-0000-000000000000']))
  if (found.length !== unique.length) throw notFound()
  const mine = await editableProjects(db, me)
  if (mine && !unique.every((p) => mine.has(p))) throw forbidden()
}

async function assertOwners(db: Conn, owners: { personId?: string | null }[]): Promise<void> {
  const ids = [...new Set(owners.map((o) => o.personId).filter((x): x is string => !!x))]
  if (!ids.length) return
  const found = await db.select({ id: people.id }).from(people).where(inArray(people.id, ids))
  if (found.length !== ids.length) throw notFound()
}

const nameTaken = () => new HttpError(409, { error: 'name_taken' })

async function assertNameFree(db: Conn, kind: string, name: string, except?: string): Promise<void> {
  const [hit] = await db
    .select({ id: infraAssets.id })
    .from(infraAssets)
    .where(and(eq(infraAssets.kind, kind), sql`lower(${infraAssets.name}) = lower(${name})`, eq(infraAssets.state, 'active'), except ? sql`${infraAssets.id} <> ${except}` : undefined))
  if (hit) throw nameTaken()
}

async function setProjects(tx: Tx, assetId: string, links: { projectId: string; relation: string }[]): Promise<void> {
  await tx.delete(infraAssetProjects).where(eq(infraAssetProjects.assetId, assetId))
  const unique = new Map(links.map((l) => [l.projectId, l.relation]))
  if (unique.size) await tx.insert(infraAssetProjects).values([...unique].map(([projectId, relation]) => ({ assetId, projectId, relation })))
}

/** May `me` open this asset's page. */
export async function canSeeAsset(db: Conn, me: Me, id: string): Promise<boolean> {
  return (await db.select({ id: infraAssets.id }).from(infraAssets).where(and(eq(infraAssets.id, id), visibleTo(me)))).length > 0
}

/** A hand-entered asset (§3.5: `manual`). Returns its id. */
export async function createAsset(ctx: WorkCtx, me: Me, input: InfraAssetCreate): Promise<string> {
  assertNoSecrets(input)
  await assertProjects(ctx.tx, me, input.projects.map((p) => p.projectId))
  await assertOwners(ctx.tx, input.owners)
  await assertNameFree(ctx.tx, input.kind, input.name)
  const [row] = await ctx.tx
    .insert(infraAssets)
    .values({
      kind: input.kind,
      name: input.name,
      title: input.title,
      environment: input.environment,
      criticality: input.criticality,
      holdsPatientData: input.holdsPatientData,
      noAi: input.noAi,
      owners: input.owners,
      repos: input.repos,
      attributes: input.attributes,
      secretRefs: input.secretRefs,
      notes: input.notes,
      sourceKind: 'manual',
      checkedAt: new Date(),
      createdBy: me.id,
    })
    .returning({ id: infraAssets.id })
  await setProjects(ctx.tx, row!.id, input.projects)
  await writeAudit(ctx.tx, { assetId: row!.id, ...actorOf(ctx), action: 'created', summary: `${input.kind} ${input.name} (${input.environment})` })
  return row!.id
}

/** Field names a patch changes, for the history line (never values: notes and attributes may be long). */
const changedFields = (patch: Record<string, unknown>) => Object.keys(patch).sort().join(', ')

/**
 * A person's change. Taking the patient-data mark off (security review of #294, M1) needs a reason and a sign-in just now,
 * is told to every admin, and holds back approving alone for some days: `recentSignIn` is the page's word for it.
 */
export async function updateAsset(ctx: WorkCtx, me: Me, id: string, input: InfraAssetPatch, page: { recentSignIn: boolean } = { recentSignIn: false }): Promise<void> {
  const { patientDataReason, ...patch } = input
  const row = await assetRow(ctx.tx, me, id, true)
  await assertCanEdit(ctx.tx, me, row)
  if (row.state !== 'active') throw invalidState('retired')
  if (row.sourceKind !== 'manual') {
    const locked = Object.keys(patch).find((k) => !(SOURCE_EDITABLE_FIELDS as readonly string[]).includes(k))
    if (locked) throw new HttpError(422, { error: 'source_field', key: locked })
  }
  assertNoSecrets(patch)
  if (patch.projects) await assertProjects(ctx.tx, me, patch.projects.map((p) => p.projectId))
  if (patch.owners) await assertOwners(ctx.tx, patch.owners)
  const guarded = protectedChanges(me, row, patch)
  if (patch.holdsPatientData === true && !row.holdsPatientData) guarded.push('holdsPatientData: no → yes')
  const unmark = patch.holdsPatientData === false && row.holdsPatientData
  if (unmark) {
    if (!patientDataReason) throw new HttpError(422, { error: 'bad_request', reason: 'patient_data_reason_required' })
    if (!page.recentSignIn) throw new HttpError(401, { error: 'reauth_required' })
    assertNoSecrets({ notes: patientDataReason })
    await keepPatientMarkDate(ctx, id, { how: 'cleared', reason: patientDataReason })
    guarded.push(`reason: ${patientDataReason}`)
  }
  if (patch.name && patch.name.toLowerCase() !== row.name.toLowerCase()) await assertNameFree(ctx.tx, row.kind, patch.name, id)
  const { projects: links, ...fields } = patch
  const set: Partial<typeof infraAssets.$inferInsert> = { ...fields, updatedAt: new Date() }
  // A person's edit of hand-entered facts counts as checking them.
  if (row.sourceKind === 'manual') set.checkedAt = new Date()
  // New recorded facts: the difference to what a collector saw is worked out again.
  if (patch.attributes && row.observed) {
    const diff = diffAttributes(patch.attributes, row.observed)
    set.driftDiff = diff
    set.drift = diff.length ? 'drifted' : row.drift === 'drifted' ? 'none' : row.drift
    set.driftSince = diff.length ? (row.drift === 'drifted' ? row.driftSince : new Date()) : row.drift === 'drifted' ? null : row.driftSince
  }
  await ctx.tx.update(infraAssets).set(set).where(eq(infraAssets.id, id))
  if (links) await setProjects(ctx.tx, id, links)
  await writeAudit(ctx.tx, { assetId: id, ...actorOf(ctx), action: 'updated', summary: `changed ${changedFields(patch)}` })
  if (guarded.length) {
    await writeAudit(ctx.tx, { assetId: id, ...actorOf(ctx), action: 'protection_changed', summary: guarded.join('; ').slice(0, 500), payload: { changes: guarded } })
  }
  if (unmark) {
    await tellAdmins(ctx, {
      title: 'เอาเครื่องหมายข้อมูลผู้ป่วยออกแล้ว',
      body: `${me.displayName} เอาเครื่องหมายออกจาก ${patch.name ?? row.name} เหตุผล: ${patientDataReason!.slice(0, 300)} จะอนุมัติแผนบนเครื่องนี้คนเดียวไม่ได้ ${PATIENT_MARK_WAIT_DAYS} วัน หากไม่ถูกต้อง ให้ใส่เครื่องหมายกลับทันที`,
      link: `/infra/assets/${id}`,
    })
  }
}

/**
 * "Still correct" (ยืนยันว่าถูกต้อง): the review period starts again; an asset a collector found that nobody had
 * adopted (`unmanaged`) is adopted; a missing one stays missing until it is seen again or retired.
 */
export async function confirmAsset(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const row = await assetRow(ctx.tx, me, id, true)
  await assertCanEdit(ctx.tx, me, row)
  if (row.state !== 'active') throw invalidState('retired')
  const adopt = row.drift === 'unmanaged'
  await ctx.tx
    .update(infraAssets)
    .set({ checkedAt: new Date(), updatedAt: new Date(), ...(adopt ? { drift: 'none', driftSince: null } : {}) })
    .where(eq(infraAssets.id, id))
  await writeAudit(ctx.tx, { assetId: id, ...actorOf(ctx), action: adopt ? 'adopted' : 'confirmed', summary: adopt ? 'adopted (owner confirmed it belongs here)' : 'confirmed as correct' })
}

/** Retire (ปลดระวาง): kept for history, hidden from lists and from the AI; its name is free again. */
export async function retireAsset(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const row = await assetRow(ctx.tx, me, id, true)
  await assertCanEdit(ctx.tx, me, row)
  if (row.state === 'retired') return
  await ctx.tx.update(infraAssets).set({ state: 'retired', updatedAt: new Date() }).where(eq(infraAssets.id, id))
  await endSetupLink(ctx.tx, id)
  await writeAudit(ctx.tx, { assetId: id, ...actorOf(ctx), action: 'retired', summary: 'retired' })
}

/**
 * The rights retiring needs, checked before anything else is said about the asset (security re-check of #280, A4): an
 * outsider gets the same 404 as for a read, and `retired` asks for a retired asset.
 */
export async function assertMayRetire(ctx: WorkCtx, me: Me, id: string, opts: { retired?: boolean } = {}): Promise<void> {
  const row = await assetRow(ctx.tx, me, id, true)
  await assertCanEdit(ctx.tx, me, row)
  if (opts.retired && row.state !== 'retired') throw invalidState('not_retired')
}

/** Restore a retired asset (1.120.0), with the rights retiring needs; its name must still be free. */
export async function restoreAsset(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const row = await assetRow(ctx.tx, me, id, true)
  await assertCanEdit(ctx.tx, me, row)
  if (row.state === 'active') return
  await assertNameFree(ctx.tx, row.kind, row.name, id)
  await ctx.tx.update(infraAssets).set({ state: 'active', updatedAt: new Date() }).where(eq(infraAssets.id, id))
  await endSetupLink(ctx.tx, id)
  await writeAudit(ctx.tx, { assetId: id, ...actorOf(ctx), action: 'restored', summary: 'restored' })
}

/**
 * Delete a retired asset for good (1.120.0), with the rights retiring needs. Its links, projects and access settings
 * go with it; its history stays (the audit rows keep the id, and this last one keeps the name). A patient-data mark that
 * goes with it leaves its date behind, and the admins are told. When the caller puts the mark on the next record
 * (`markCarried`), only the servers under this one need the date: their links go.
 */
export async function deleteAssetForever(ctx: WorkCtx, me: Me, id: string, opts: { markCarried?: boolean } = {}): Promise<void> {
  const row = await assetRow(ctx.tx, me, id, true)
  await assertCanEdit(ctx.tx, me, row)
  if (row.state !== 'retired') throw invalidState('not_retired')
  const gone = await keepPatientMarkDate(ctx, id, { how: opts.markCarried ? 'replaced' : 'deleted' })
  if (gone && row.holdsPatientData && !opts.markCarried) {
    await tellAdmins(ctx, {
      title: 'ลบรายการที่มีเครื่องหมายข้อมูลผู้ป่วย',
      body: `${me.displayName} ลบ ${row.name} ถาวร${gone.servers.length ? ` (เคยเชื่อมโยงกับ ${gone.servers.join(', ').slice(0, 200)})` : ''} จะอนุมัติแผนบนเครื่องที่เกี่ยวข้อง หรือบนเครื่องเดิมที่เพิ่มกลับมา คนเดียวไม่ได้ ${PATIENT_MARK_WAIT_DAYS} วัน`,
      link: '/infra',
    })
  } else if (gone?.servers.length) await tellUnlinked(ctx, me.displayName, gone, '/infra')
  await writeAudit(ctx.tx, { assetId: id, ...actorOf(ctx), action: 'deleted', summary: `deleted ${row.kind} ${row.name}`, payload: { kind: row.kind, name: row.name } })
  await ctx.tx.delete(infraAssets).where(eq(infraAssets.id, id))
}

export async function addLink(ctx: WorkCtx, me: Me, input: InfraLinkCreate): Promise<string> {
  const from = await assetRow(ctx.tx, me, input.fromId)
  const to = await assetRow(ctx.tx, me, input.toId)
  // Changing the graph changes what depends on what: the editor of either end may add it.
  try {
    await assertCanEdit(ctx.tx, me, from)
  } catch {
    await assertCanEdit(ctx.tx, me, to)
  }
  const [row] = await ctx.tx
    .insert(infraLinks)
    .values({ fromId: input.fromId, toId: input.toId, kind: input.kind, sourceKind: 'manual' })
    .onConflictDoNothing()
    .returning({ id: infraLinks.id })
  const id =
    row?.id ??
    (await ctx.tx
      .select({ id: infraLinks.id })
      .from(infraLinks)
      .where(and(eq(infraLinks.fromId, input.fromId), eq(infraLinks.toId, input.toId), eq(infraLinks.kind, input.kind))))[0]!.id
  if (row) await writeAudit(ctx.tx, { assetId: input.fromId, ...actorOf(ctx), action: 'linked', summary: `${input.kind} → ${to.kind} ${to.name}` })
  return id
}

export async function removeLink(ctx: WorkCtx, me: Me, linkId: string): Promise<void> {
  const [link] = await ctx.tx.select().from(infraLinks).where(eq(infraLinks.id, linkId))
  if (!link) throw notFound()
  const from = await assetRow(ctx.tx, me, link.fromId)
  const to = await assetRow(ctx.tx, me, link.toId)
  try {
    await assertCanEdit(ctx.tx, me, from)
  } catch {
    await assertCanEdit(ctx.tx, me, to)
  }
  // A collector's link comes back on its next run: only people's links are removed here.
  if (link.sourceKind !== 'manual') throw new HttpError(422, { error: 'source_field', key: 'link' })
  // Servers under a marked asset stay held back for some days: a wrong link is corrected at once, approving alone waits.
  const gone = isUnderLink(link.kind) ? await keepPatientMarkDate(ctx, link.fromId, { how: 'unlinked', toIds: [link.toId] }) : null
  await ctx.tx.delete(infraLinks).where(eq(infraLinks.id, linkId))
  await writeAudit(ctx.tx, { assetId: link.fromId, ...actorOf(ctx), action: 'unlinked', summary: `${link.kind} → ${to.kind} ${to.name}` })
  if (gone) await tellUnlinked(ctx, me.displayName, gone, `/infra/assets/${link.fromId}`)
}

/** Keys present on both sides whose values differ (what was recorded vs what a collector saw). */
export function diffAttributes(recorded: Record<string, AttrValue>, observed: Record<string, AttrValue>): { key: string; recorded: AttrValue | null; observed: AttrValue | null }[] {
  const out: { key: string; recorded: AttrValue | null; observed: AttrValue | null }[] = []
  for (const k of Object.keys(recorded).sort()) {
    if (!(k in observed)) continue
    if (String(recorded[k]).trim().toLowerCase() !== String(observed[k]).trim().toLowerCase()) out.push({ key: k, recorded: recorded[k]!, observed: observed[k]! })
  }
  return out
}

/**
 * `POST /infra/import`: a prepared list for one project (CSV or JSON from the portal). A hand-entered asset with the
 * same kind and name that `me` can see is updated (when `me` may change it); an asset another source owns is skipped,
 * and so is a name already used by an asset `me` cannot see.
 */
export async function importAssets(ctx: WorkCtx, me: Me, input: InfraImport): Promise<InfraImportResult> {
  await assertProjects(ctx.tx, me, [input.projectId])
  let created = 0
  let updated = 0
  let linksMade = 0
  const skipped: string[] = []
  const ids = new Map<string, string>()
  const keyOf = (kind: string, name: string) => `${kind}\u0000${name.toLowerCase()}`
  for (const a of input.assets) {
    assertNoSecrets(a)
    await assertOwners(ctx.tx, a.owners)
    // Only assets `me` may see: one they may not see is neither updated, linked nor described (its source stays
    // unsaid); its name is taken all the same, as when creating one (`name_taken`).
    const [hit] = await ctx.tx
      .select()
      .from(infraAssets)
      .where(and(eq(infraAssets.kind, a.kind), sql`lower(${infraAssets.name}) = lower(${a.name})`, eq(infraAssets.state, 'active'), visibleTo(me)))
      .for('update')
    if (!hit) {
      try {
        await assertNameFree(ctx.tx, a.kind, a.name)
      } catch {
        skipped.push(`${a.kind} ${a.name}: the name is already in use`)
        continue
      }
    }
    if (hit) {
      if (hit.sourceKind !== 'manual') {
        skipped.push(`${a.kind} ${a.name}: kept by its source (${hit.sourceKind})`)
        ids.set(keyOf(a.kind, a.name), hit.id)
        continue
      }
      try {
        await assertCanEdit(ctx.tx, me, hit)
      } catch {
        skipped.push(`${a.kind} ${a.name}: you may not change it`)
        continue
      }
      const { relation, ...fields } = a
      // A list never takes the patient-data mark off (a file without the column would, unseen): the asset's page does.
      const marked = hit.holdsPatientData && !fields.holdsPatientData
      if (marked) {
        fields.holdsPatientData = true
        skipped.push(`${a.kind} ${a.name}: the patient-data mark is kept (take it off on the asset's page)`)
      }
      // D14: an import by someone who is neither an owner nor an admin keeps the owners and the patient-data flag.
      try {
        const guarded = protectedChanges(me, hit, fields)
        if (guarded.length) await writeAudit(ctx.tx, { assetId: hit.id, ...actorOf(ctx), action: 'protection_changed', summary: guarded.join('; ').slice(0, 500), payload: { changes: guarded } })
      } catch {
        fields.owners = hit.owners
        skipped.push(`${a.kind} ${a.name}: owners kept (only an owner or an admin changes them)`)
      }
      await ctx.tx.update(infraAssets).set({ ...fields, checkedAt: new Date(), updatedAt: new Date() }).where(eq(infraAssets.id, hit.id))
      await ctx.tx
        .insert(infraAssetProjects)
        .values({ assetId: hit.id, projectId: input.projectId, relation })
        .onConflictDoUpdate({ target: [infraAssetProjects.assetId, infraAssetProjects.projectId], set: { relation } })
      await writeAudit(ctx.tx, { assetId: hit.id, ...actorOf(ctx), action: 'imported', summary: 'updated by import' })
      ids.set(keyOf(a.kind, a.name), hit.id)
      updated++
      continue
    }
    const { relation, ...fields } = a
    const [row] = await ctx.tx
      .insert(infraAssets)
      .values({ ...fields, sourceKind: 'manual', checkedAt: new Date(), createdBy: me.id })
      .returning({ id: infraAssets.id })
    await ctx.tx.insert(infraAssetProjects).values({ assetId: row!.id, projectId: input.projectId, relation })
    await writeAudit(ctx.tx, { assetId: row!.id, ...actorOf(ctx), action: 'imported', summary: `${a.kind} ${a.name} (${a.environment}) imported` })
    ids.set(keyOf(a.kind, a.name), row!.id)
    created++
  }
  for (const l of input.links) {
    const from = ids.get(keyOf(l.from.kind, l.from.name)) ?? (await idByName(ctx.tx, me, l.from.kind, l.from.name))
    const to = ids.get(keyOf(l.to.kind, l.to.name)) ?? (await idByName(ctx.tx, me, l.to.kind, l.to.name))
    if (!from || !to || from === to) {
      skipped.push(`link ${l.from.name} ${l.kind} ${l.to.name}: an end is unknown`)
      continue
    }
    const [row] = await ctx.tx.insert(infraLinks).values({ fromId: from, toId: to, kind: l.kind, sourceKind: 'manual' }).onConflictDoNothing().returning({ id: infraLinks.id })
    if (row) linksMade++
  }
  return { created, updated, links: linksMade, skipped }
}

async function idByName(db: Conn, me: Me, kind: string, name: string): Promise<string | null> {
  const [r] = await db
    .select({ id: infraAssets.id })
    .from(infraAssets)
    .where(and(eq(infraAssets.kind, kind), sql`lower(${infraAssets.name}) = lower(${name})`, eq(infraAssets.state, 'active'), visibleTo(me)))
  return r?.id ?? null
}

export type GraphDirection = 'both' | 'dependents' | 'dependencies'
const GRAPH_MAX_NODES = 200

/**
 * Neighbours of `rootId` to `depth` (§3.4). An edge `from → to` reads "from runs on / depends on / is exposed by to":
 * dependencies follow it forwards, dependents backwards (what breaks if the root goes down). `allowed` limits which
 * assets may appear (a person's visibility, or a run's project); others are not crossed.
 */
export async function walkGraph(
  db: Conn,
  rootId: string,
  opts: { depth: number; direction: GraphDirection; allowed: SQL },
): Promise<{ nodes: (AssetRow & { depth: number })[]; edges: { fromId: string; toId: string; kind: string }[]; truncated: boolean }> {
  const allowedIds = async (ids: string[]) =>
    ids.length
      ? await db
          .select()
          .from(infraAssets)
          .where(and(inArray(infraAssets.id, ids), eq(infraAssets.state, 'active'), opts.allowed))
      : []
  const [root] = await allowedIds([rootId])
  if (!root) return { nodes: [], edges: [], truncated: false }
  const nodes = new Map<string, AssetRow & { depth: number }>([[root.id, { ...root, depth: 0 }]])
  const edges = new Map<string, { fromId: string; toId: string; kind: string }>()
  let frontier = [root.id]
  let truncated = false
  for (let d = 1; d <= opts.depth && frontier.length; d++) {
    const conds: SQL[] = []
    if (opts.direction !== 'dependents') conds.push(inArray(infraLinks.fromId, frontier))
    if (opts.direction !== 'dependencies') conds.push(inArray(infraLinks.toId, frontier))
    const found = await db.select().from(infraLinks).where(or(...conds))
    const frontierSet = new Set(frontier)
    const candidates = new Set<string>()
    for (const l of found) {
      const forward = frontierSet.has(l.fromId) && opts.direction !== 'dependents'
      const backward = frontierSet.has(l.toId) && opts.direction !== 'dependencies'
      if (forward) candidates.add(l.toId)
      if (backward) candidates.add(l.fromId)
    }
    const ok = await allowedIds([...candidates].filter((id) => !nodes.has(id)))
    const next: string[] = []
    for (const n of ok) {
      if (nodes.size >= GRAPH_MAX_NODES) {
        truncated = true
        break
      }
      nodes.set(n.id, { ...n, depth: d })
      next.push(n.id)
    }
    for (const l of found) if (nodes.has(l.fromId) && nodes.has(l.toId)) edges.set(l.id, { fromId: l.fromId, toId: l.toId, kind: l.kind })
    frontier = next
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()], truncated }
}

/** The graph a person sees, with the projects whose assets depend on the root (the blast radius). */
export async function graphFor(db: Conn, me: Me, id: string, depth: number, direction: GraphDirection): Promise<InfraGraph> {
  await assetRow(db, me, id)
  const g = await walkGraph(db, id, { depth, direction, allowed: visibleTo(me) })
  const dependents = direction === 'dependencies' ? [id] : (await walkGraph(db, id, { depth: 4, direction: 'dependents', allowed: visibleTo(me) })).nodes.map((n) => n.id)
  const affected = dependents.length
    ? await db
        .selectDistinct({ id: projects.id, name: projects.name })
        .from(infraAssetProjects)
        .innerJoin(projects, eq(projects.id, infraAssetProjects.projectId))
        .where(inArray(infraAssetProjects.assetId, dependents))
        .orderBy(asc(projects.name))
    : []
  return {
    rootId: id,
    nodes: g.nodes.map((n) => ({ id: n.id, kind: n.kind as InfraAsset['kind'], name: n.name, environment: n.environment as InfraAsset['environment'], drift: n.drift as InfraAsset['drift'], depth: n.depth })),
    edges: g.edges.map((e) => ({ ...e, kind: e.kind as AssetLinkKind })),
    affectedProjects: affected,
    truncated: g.truncated,
  }
}

/** Counts for the project tab header and the project context. */
export async function projectCounts(db: Conn, projectId: string): Promise<{ total: number; drifted: number; missing: number; unmanaged: number; due: number }> {
  const a = infraAssets
  const [r] = await db
    .select({
      total: sql<number>`count(*)::int`,
      drifted: sql<number>`count(*) filter (where ${a.drift} = 'drifted')::int`,
      missing: sql<number>`count(*) filter (where ${a.drift} = 'missing')::int`,
      unmanaged: sql<number>`count(*) filter (where ${a.drift} = 'unmanaged')::int`,
      due: sql<number>`count(*) filter (where ${dueSql()})::int`,
    })
    .from(a)
    .where(and(eq(a.state, 'active'), sql`exists (select 1 from ${infraAssetProjects} ap where ap.asset_id = ${a.id} and ap.project_id = ${projectId})`))
  return r ?? { total: 0, drifted: 0, missing: 0, unmanaged: 0, due: 0 }
}
