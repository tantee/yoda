import {
  isRunnerSource,
  parseSourceSettings,
  type AttrValue,
  type CollectorSource,
  type ConfiguredSourceKind,
  type InfraSource,
  type InfraSourceCreate,
  type InfraSourcePatch,
  type Me,
  type ReportSnapshotInput,
  type SnapshotItem,
  type SnapshotResult,
} from '@yoda/shared'
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import { parse as parseYaml } from 'yaml'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { hostForRepo, repoRef } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { deployEnvironments, infraAssetProjects, infraAssets, infraLinks, infraSources, people, projectMembers, projectRepos, projects, runners } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import type { RunnerCtx } from '../runners/claims.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { isUnderLink, keepPatientMarkDate } from './patient-mark.js'
import { scrubAttributes, scrubText } from './secrets.js'
import { diffAttributes, writeAudit } from './service.js'

/**
 * Sources and snapshots (docs/design/infra-assets-proposal.md §3.5, §3.6, §5.4, phase B). Core reads compose files and
 * code-host environments itself; an infra runner collects the rest and reports a scrubbed snapshot. A snapshot is
 * applied the same way whoever made it: new things are created, changed facts updated, unseen ones marked missing, and
 * an asset another source describes gets the collector's view as `observed` (the difference is drift).
 */

type Conn = Db | Tx
type SourceRow = typeof infraSources.$inferSelect
type AssetRow = typeof infraAssets.$inferSelect

const iso = (d: Date | null) => (d ? d.toISOString() : null)

export async function listSources(db: Conn): Promise<InfraSource[]> {
  const rows = await db
    .select({ s: infraSources, projectName: projects.name, runnerName: runners.name })
    .from(infraSources)
    .leftJoin(projects, eq(projects.id, infraSources.projectId))
    .leftJoin(runners, eq(runners.id, infraSources.runnerId))
    .orderBy(asc(infraSources.kind), asc(infraSources.label))
  return rows.map(({ s, projectName, runnerName }) => ({
    id: s.id,
    kind: s.kind as ConfiguredSourceKind,
    label: s.label,
    projectId: s.projectId,
    projectName: projectName ?? null,
    runnerId: s.runnerId,
    runnerName: runnerName ?? null,
    settings: s.settings,
    intervalHours: s.intervalHours,
    enabled: s.enabled,
    requestedAt: iso(s.requestedAt),
    lastRunAt: iso(s.lastRunAt),
    lastStatus: s.lastStatus as InfraSource['lastStatus'],
    lastError: s.lastError,
    lastCounts: s.lastCounts ?? null,
  }))
}

/** Checks where a source points: runner sources need a live infra runner; compose needs a repo of its project. */
async function checkSource(tx: Tx, kind: ConfiguredSourceKind, v: { projectId: string | null; runnerId: string | null; settings: Record<string, unknown> }): Promise<void> {
  if (v.projectId) {
    const [p] = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, v.projectId))
    if (!p) throw notFound()
  }
  if (isRunnerSource(kind)) {
    if (!v.runnerId) throw invalidState('runner_required')
    const [r] = await tx.select({ kind: runners.kind, revokedAt: runners.revokedAt }).from(runners).where(eq(runners.id, v.runnerId))
    if (!r) throw notFound()
    if (r.kind !== 'infra' || r.revokedAt) throw invalidState('not_infra_runner')
  } else {
    if (v.runnerId) throw invalidState('core_source')
    if (!v.projectId) throw invalidState('project_required')
    if (kind === 'compose') {
      const repo = String(v.settings.repo ?? '').toLowerCase()
      const [r] = await tx
        .select({ id: projectRepos.id })
        .from(projectRepos)
        .where(and(eq(projectRepos.projectId, v.projectId), sql`lower(${projectRepos.pathWithNamespace}) = ${repo}`))
      if (!r) throw new HttpError(422, { error: 'repo_not_found' })
    }
  }
}

export async function createSource(ctx: WorkCtx, me: Me, input: InfraSourceCreate): Promise<string> {
  const settings = parseSourceSettings(input.kind, input.settings)
  await checkSource(ctx.tx, input.kind, { projectId: input.projectId, runnerId: input.runnerId, settings })
  const [row] = await ctx.tx
    .insert(infraSources)
    .values({ kind: input.kind, label: input.label, projectId: input.projectId, runnerId: input.runnerId, settings, intervalHours: input.intervalHours, enabled: input.enabled, createdBy: me.id })
    .returning({ id: infraSources.id })
  await writeAudit(ctx.tx, { sourceId: row!.id, actorId: me.id, actorKind: 'person', action: 'source.created', summary: `${input.kind} source "${input.label}"` })
  return row!.id
}

export async function updateSource(ctx: WorkCtx, me: Me, id: string, patch: InfraSourcePatch): Promise<void> {
  const [s] = await ctx.tx.select().from(infraSources).where(eq(infraSources.id, id)).for('update')
  if (!s) throw notFound()
  const kind = s.kind as ConfiguredSourceKind
  const settings = patch.settings !== undefined ? parseSourceSettings(kind, patch.settings) : s.settings
  const next = { projectId: patch.projectId !== undefined ? patch.projectId : s.projectId, runnerId: patch.runnerId !== undefined ? patch.runnerId : s.runnerId, settings }
  await checkSource(ctx.tx, kind, next)
  await ctx.tx
    .update(infraSources)
    .set({ ...next, label: patch.label ?? s.label, intervalHours: patch.intervalHours ?? s.intervalHours, enabled: patch.enabled ?? s.enabled })
    .where(eq(infraSources.id, id))
  await writeAudit(ctx.tx, { sourceId: id, actorId: me.id, actorKind: 'person', action: 'source.updated', summary: `changed ${Object.keys(patch).sort().join(', ')}` })
}

/** Removing a source keeps its assets: they become hand-entered (editable) and the history says so. */
export async function deleteSource(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const [s] = await ctx.tx.select().from(infraSources).where(eq(infraSources.id, id)).for('update')
  if (!s) throw notFound()
  const kept = await ctx.tx
    .update(infraAssets)
    .set({ sourceKind: 'manual', sourceId: null, sourceRef: null, checkedAt: new Date(), updatedAt: new Date() })
    .where(eq(infraAssets.sourceId, id))
    .returning({ id: infraAssets.id })
  for (const a of kept) await writeAudit(ctx.tx, { assetId: a.id, actorId: me.id, actorKind: 'person', action: 'source.removed', summary: `its source "${s.label}" was removed; now kept by hand` })
  await ctx.tx.update(infraLinks).set({ sourceKind: 'manual', sourceId: null }).where(eq(infraLinks.sourceId, id))
  await writeAudit(ctx.tx, { actorId: me.id, actorKind: 'person', action: 'source.deleted', summary: `${s.kind} source "${s.label}" deleted (${kept.length} assets kept)` })
  await ctx.tx.delete(infraSources).where(eq(infraSources.id, id))
}

/** May `me` ask for a source to be collected again: an admin, or a PM of its project. */
export async function assertCanRequest(db: Conn, me: Me, s: Pick<SourceRow, 'projectId'>): Promise<void> {
  if (me.isAdmin) return
  if (!s.projectId) throw forbidden()
  const [m] = await db
    .select({ roles: projectMembers.roles })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, s.projectId), eq(projectMembers.personId, me.id)))
  if (!m?.roles.includes('PM')) throw forbidden()
}

/** "Collect again" (สำรวจใหม่): a core source runs now (a job); a runner source is due on the runner's next poll. */
export async function requestCollect(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const [s] = await ctx.tx.select().from(infraSources).where(eq(infraSources.id, id)).for('update')
  if (!s) throw notFound()
  await assertCanRequest(ctx.tx, me, s)
  await ctx.tx.update(infraSources).set({ requestedAt: new Date() }).where(eq(infraSources.id, id))
  if (!isRunnerSource(s.kind)) ctx.jobs.push({ name: 'infra-import', id })
}

const dueSql = sql<boolean>`(${infraSources.requestedAt} is not null or ${infraSources.lastRunAt} is null
  or ${infraSources.lastRunAt} < now() - make_interval(hours => ${infraSources.intervalHours}))`

/**
 * `infra_list_sources` (infra runners): the sources this runner collects, with what to read. DNS and TLS sources
 * check the names and addresses an admin listed; with `fromInventory` on and none listed, those of the DNS records,
 * certificates and endpoints of the source's own project (never all projects: anyone who may enter an asset could
 * otherwise make the runner probe an address). A DNS or TLS source with nothing to check is not handed out.
 */
export async function collectorSources(db: Conn, rc: RunnerCtx, dueOnly: boolean): Promise<CollectorSource[]> {
  const rows = await db
    .select({ s: infraSources, due: dueSql })
    .from(infraSources)
    .where(and(eq(infraSources.runnerId, rc.runner.id), eq(infraSources.enabled, true), dueOnly ? dueSql : undefined))
    .orderBy(asc(infraSources.lastRunAt))
  const out: CollectorSource[] = []
  for (const { s, due } of rows) {
    if (!isRunnerSource(s.kind)) continue
    const settings = { ...s.settings }
    const fromInventory = settings.fromInventory === true && !!s.projectId
    if (s.kind === 'dns' && !(settings.names as string[] | undefined)?.length) {
      settings.names = fromInventory ? await inventoryNames(db, s.projectId!) : []
      if (!(settings.names as string[]).length) continue
    }
    if (s.kind === 'tls' && !(settings.endpoints as string[] | undefined)?.length) {
      settings.endpoints = fromInventory ? await inventoryEndpoints(db, s.projectId!) : []
      if (!(settings.endpoints as string[]).length) continue
    }
    out.push({ sourceId: s.id, kind: s.kind as CollectorSource['kind'], label: s.label, settings, due })
  }
  return out
}

/** Assets linked to `projectId`. */
const inProject = (projectId: string) => sql`exists (select 1 from ${infraAssetProjects} ap where ap.asset_id = ${infraAssets.id} and ap.project_id = ${projectId})`

/** Names of the project's active DNS records (wildcards are checked by a sample name). */
async function inventoryNames(db: Conn, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ name: infraAssets.name })
    .from(infraAssets)
    .where(and(eq(infraAssets.kind, 'dns'), eq(infraAssets.state, 'active'), inProject(projectId)))
    .limit(200)
  return [...new Set(rows.map((r) => r.name.replace(/^\*\./, 'yoda-check.').toLowerCase()))]
}

/** `host:port` of the project's active certificates (their `host` attribute) and HTTPS endpoints. */
async function inventoryEndpoints(db: Conn, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ kind: infraAssets.kind, name: infraAssets.name, attributes: infraAssets.attributes })
    .from(infraAssets)
    .where(and(inArray(infraAssets.kind, ['certificate', 'endpoint']), eq(infraAssets.state, 'active'), inProject(projectId)))
    .limit(400)
  const out = new Set<string>()
  for (const r of rows) {
    const a = r.attributes
    if (r.kind === 'certificate' && typeof a.host === 'string' && a.host) out.add(a.host.includes(':') ? a.host : `${a.host}:443`)
    if (r.kind === 'endpoint' && typeof a.url === 'string' && a.url.startsWith('https://')) {
      try {
        const u = new URL(a.url)
        out.add(`${u.hostname}:${u.port || '443'}`)
      } catch {
        /* not an address */
      }
    }
  }
  return [...out].slice(0, 200)
}

/** `report_infra_snapshot`: only for a source this infra runner collects. */
export async function reportSnapshot(deps: WorkDeps, rc: RunnerCtx, input: ReportSnapshotInput): Promise<SnapshotResult> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [s] = await ctx.tx.select().from(infraSources).where(eq(infraSources.id, input.sourceId)).for('update')
    if (!s || s.runnerId !== rc.runner.id) throw notFound()
    if (!s.enabled) throw invalidState('source_disabled')
    return applySnapshot(ctx, s, input, 'runner')
  })
}

const EMPTY: SnapshotResult = { seen: 0, created: 0, updated: 0, missing: 0, drifted: 0, rejected: [], skipped: [] }
const same = (a: Record<string, AttrValue>, b: Record<string, AttrValue>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort())

/** Is this asset important enough to tell people about a change at once (production, or high criticality)? */
const alertWorthy = (a: Pick<AssetRow, 'environment' | 'criticality'>) => a.environment === 'prod' || a.criticality === 'high'

/**
 * Applies one snapshot of `source` (§3.6). Matching: the source's own key, then a collector's earlier match, then the
 * same kind and name among active assets (an asset entered by hand or described by IaC is then *observed*). Unseen
 * assets of a complete snapshot are marked missing. Never deletes anything.
 */
export async function applySnapshot(ctx: WorkCtx, source: SourceRow, input: Pick<ReportSnapshotInput, 'items' | 'complete' | 'error'>, actor: 'runner' | 'system'): Promise<SnapshotResult> {
  const now = new Date()
  if (input.error) {
    // A runner's error is free text: stored only once nothing in it looks like a secret.
    const error = (scrubText(input.error.slice(0, 300)) ?? 'the collection failed (its message looked like a secret and was not kept)').slice(0, 300)
    await ctx.tx.update(infraSources).set({ lastRunAt: now, requestedAt: null, lastStatus: 'failed', lastError: error }).where(eq(infraSources.id, source.id))
    await writeAudit(ctx.tx, { sourceId: source.id, actorId: null, actorKind: actor, action: 'snapshot.failed', summary: error })
    return EMPTY
  }
  const result: SnapshotResult = { seen: 0, created: 0, updated: 0, missing: 0, drifted: 0, rejected: [], skipped: [] }
  const fromRunner = isRunnerSource(source.kind)
  const byKey = new Map<string, string>()
  const seenKinds = new Set<string>()
  const alerts: { asset: AssetRow; what: 'drifted' | 'missing' }[] = []
  for (const [index, item] of input.items.entries()) {
    // An item's name and key are stored too (as the asset's name and source reference): one that looks like a
    // secret is dropped whole, and reported by position only.
    if (scrubText(item.name) !== item.name || scrubText(item.key) !== item.key) {
      result.rejected.push(`item ${index + 1}`)
      continue
    }
    const nameKey = `${item.kind}\u0000${item.name.toLowerCase()}`
    if (byKey.has(item.key) || seenKinds.has(nameKey)) continue
    seenKinds.add(nameKey)
    result.seen++
    const { clean, dropped } = scrubAttributes(item.attributes)
    result.rejected.push(...dropped.map((d) => `${item.key}.${d}`))
    const asset = await matchAsset(ctx.tx, source, item)
    if (!asset && source.projectId && (await nameInUse(ctx.tx, item.kind, item.name))) {
      // Another project's asset has this name: a project's source neither observes it nor makes a second one.
      result.skipped.push(`${item.key}: the name is used by an asset outside this source's project`)
      continue
    }
    if (!asset) {
      const [row] = await ctx.tx
        .insert(infraAssets)
        .values({
          kind: item.kind,
          name: item.name,
          environment: item.environment ?? (typeof source.settings.environment === 'string' ? source.settings.environment : 'shared'),
          attributes: clean,
          sourceKind: source.kind,
          sourceId: source.id,
          sourceRef: item.key,
          observedAt: now,
          // Found by a collector and adopted by nobody yet (ไม่มีที่มา); IaC and environments are described already.
          drift: fromRunner ? 'unmanaged' : 'none',
          driftSince: fromRunner ? now : null,
        })
        .returning()
      if (source.projectId) {
        await ctx.tx
          .insert(infraAssetProjects)
          .values({ assetId: row!.id, projectId: source.projectId, relation: fromRunner ? 'uses' : 'owns' })
          .onConflictDoNothing()
      }
      await writeAudit(ctx.tx, { assetId: row!.id, sourceId: source.id, actorId: null, actorKind: actor, action: 'discovered', summary: `found by "${source.label}"` })
      byKey.set(item.key, row!.id)
      result.created++
      continue
    }
    byKey.set(item.key, asset.id)
    if (asset.sourceId === source.id) {
      // This source describes the asset: its facts are the source's.
      const changed = !same(asset.attributes, clean)
      await ctx.tx
        .update(infraAssets)
        .set({
          attributes: clean,
          observedAt: now,
          // Back after being missing: unadopted collector finds are still ไม่มีที่มา.
          ...(asset.drift === 'missing' ? (fromRunner && !asset.checkedAt ? { drift: 'unmanaged', driftSince: now } : { drift: 'none', driftSince: null }) : {}),
          ...(changed ? { updatedAt: now } : {}),
        })
        .where(eq(infraAssets.id, asset.id))
      if (changed) {
        result.updated++
        await writeAudit(ctx.tx, { assetId: asset.id, sourceId: source.id, actorId: null, actorKind: actor, action: 'updated', summary: `facts changed at the source (${changedKeys(asset.attributes, clean)})` })
      }
      continue
    }
    // Another source (or a person) describes it: this is what is really running.
    const diff = diffAttributes(asset.attributes, clean)
    const drifted = diff.length > 0
    const wasDrifted = asset.drift === 'drifted'
    await ctx.tx
      .update(infraAssets)
      .set({
        observedBy: source.id,
        observedRef: item.key,
        observed: clean,
        observedAt: now,
        driftDiff: diff,
        drift: drifted ? 'drifted' : asset.drift === 'unmanaged' ? 'unmanaged' : 'none',
        driftSince: drifted ? (wasDrifted ? asset.driftSince : now) : asset.drift === 'unmanaged' ? asset.driftSince : null,
      })
      .where(eq(infraAssets.id, asset.id))
    if (drifted && !wasDrifted) {
      result.drifted++
      alerts.push({ asset, what: 'drifted' })
      await writeAudit(ctx.tx, { assetId: asset.id, sourceId: source.id, actorId: null, actorKind: actor, action: 'drifted', summary: `"${source.label}" sees different ${diff.map((d) => d.key).join(', ')}` })
    }
  }

  // Links among this snapshot's items: kept current for this source.
  const wanted = new Set<string>()
  for (const item of input.items) {
    const from = byKey.get(item.key)
    if (!from) continue
    for (const l of item.links) {
      const to = byKey.get(l.to)
      if (!to || to === from) continue
      wanted.add(`${from}|${to}|${l.kind}`)
      await ctx.tx.insert(infraLinks).values({ fromId: from, toId: to, kind: l.kind, sourceKind: source.kind, sourceId: source.id }).onConflictDoNothing()
    }
  }
  if (input.complete) {
    const mine = await ctx.tx.select().from(infraLinks).where(eq(infraLinks.sourceId, source.id))
    const stale = mine.filter((l) => !wanted.has(`${l.fromId}|${l.toId}|${l.kind}`))
    // A marked asset the collector lost sight of: its data may still be on the server, which keeps the 7 days (R1 of #294).
    // No notice: nobody acted, and machines that move or come and go would send one each time.
    const cut = new Map<string, string[]>()
    for (const l of stale) if (isUnderLink(l.kind)) cut.set(l.fromId, [...(cut.get(l.fromId) ?? []), l.toId])
    for (const [from, toIds] of cut) await keepPatientMarkDate(ctx, from, { how: 'unlinked', toIds })
    if (stale.length) await ctx.tx.delete(infraLinks).where(inArray(infraLinks.id, stale.map((l) => l.id)))

    // Unseen: this source's assets, and assets it observed before.
    const keys = [...byKey.keys()]
    const unseen = await ctx.tx
      .select()
      .from(infraAssets)
      .where(
        and(
          eq(infraAssets.state, 'active'),
          sql`${infraAssets.drift} <> 'missing'`,
          or(
            and(eq(infraAssets.sourceId, source.id), keys.length ? notInArray(infraAssets.sourceRef, keys) : undefined),
            and(eq(infraAssets.observedBy, source.id), keys.length ? notInArray(infraAssets.observedRef, keys) : undefined),
          ),
        ),
      )
    for (const a of unseen) {
      await ctx.tx.update(infraAssets).set({ drift: 'missing', driftSince: now }).where(eq(infraAssets.id, a.id))
      await writeAudit(ctx.tx, { assetId: a.id, sourceId: source.id, actorId: null, actorKind: actor, action: 'missing', summary: `"${source.label}" no longer sees it` })
      alerts.push({ asset: a, what: 'missing' })
      result.missing++
    }
  }
  const counts = { seen: result.seen, created: result.created, updated: result.updated, missing: result.missing, drifted: result.drifted }
  await ctx.tx.update(infraSources).set({ lastRunAt: now, requestedAt: null, lastStatus: 'ok', lastError: null, lastCounts: counts }).where(eq(infraSources.id, source.id))
  await writeAudit(ctx.tx, {
    sourceId: source.id,
    actorId: null,
    actorKind: actor,
    action: 'snapshot',
    summary: `seen ${result.seen}, new ${result.created}, changed ${result.updated}, drifted ${result.drifted}, missing ${result.missing}${result.rejected.length ? `, ${result.rejected.length} secret-looking fields dropped` : ''}`,
    payload: result.rejected.length ? { rejected: result.rejected.slice(0, 50) } : {},
  })
  for (const a of alerts) if (alertWorthy(a.asset)) await alertAsset(ctx, a.asset, a.what)
  if (fromRunner && result.created) await alertAdmins(ctx, source, result.created)
  return result
}

const changedKeys = (a: Record<string, AttrValue>, b: Record<string, AttrValue>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => String(a[k]) !== String(b[k])).sort().join(', ')

async function nameInUse(tx: Tx, kind: string, name: string): Promise<boolean> {
  const [hit] = await tx
    .select({ id: infraAssets.id })
    .from(infraAssets)
    .where(and(eq(infraAssets.kind, kind), sql`lower(${infraAssets.name}) = lower(${name})`, eq(infraAssets.state, 'active')))
    .limit(1)
  return !!hit
}

/**
 * The asset an item describes: this source's own (by key), one it observed before, else the same kind and name, or
 * for a certificate the same `host`. Name and host matching stay within the source's project when it has one: a
 * project's compose file (or any project source) must not observe, and so drift or mark missing, another project's
 * assets by naming them. Department-wide sources (no project, admins only) match across projects.
 */
async function matchAsset(tx: Tx, source: Pick<SourceRow, 'id' | 'projectId'>, item: SnapshotItem): Promise<AssetRow | null> {
  const sourceId = source.id
  const scope = source.projectId ? inProject(source.projectId) : undefined
  const [own] = await tx.select().from(infraAssets).where(and(eq(infraAssets.sourceId, sourceId), eq(infraAssets.sourceRef, item.key), eq(infraAssets.state, 'active'))).for('update')
  if (own) return own
  const [seen] = await tx.select().from(infraAssets).where(and(eq(infraAssets.observedBy, sourceId), eq(infraAssets.observedRef, item.key), eq(infraAssets.state, 'active'))).for('update')
  if (seen) return seen
  const [named] = await tx
    .select()
    .from(infraAssets)
    .where(and(eq(infraAssets.kind, item.kind), sql`lower(${infraAssets.name}) = lower(${item.name})`, eq(infraAssets.state, 'active'), scope))
    .limit(1)
    .for('update')
  if (named) return named
  // A TLS check reports the certificate an address serves: the one recorded with that `host` (with or without :443).
  const host = item.kind === 'certificate' && typeof item.attributes.host === 'string' ? item.attributes.host.toLowerCase() : null
  if (!host) return null
  const bare = host.endsWith(':443') ? host.slice(0, -4) : host
  const [byHost] = await tx
    .select()
    .from(infraAssets)
    .where(and(eq(infraAssets.kind, 'certificate'), eq(infraAssets.state, 'active'), sql`lower(${infraAssets.attributes}->>'host') in (${bare}, ${`${bare}:443`})`, scope))
    .limit(1)
    .for('update')
  return byHost ?? null
}

/** Who hears about an asset: its owners, else the PMs of its projects, else the admins. */
export async function recipientsOf(tx: Conn, asset: Pick<AssetRow, 'id' | 'owners'>): Promise<string[]> {
  const owners = asset.owners.map((o) => o.personId).filter((x): x is string => !!x)
  if (owners.length) return [...new Set(owners)]
  const pms = await tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .innerJoin(infraAssetProjects, eq(infraAssetProjects.projectId, projectMembers.projectId))
    .where(and(eq(infraAssetProjects.assetId, asset.id), sql`'PM' = any(${projectMembers.roles})`))
  const ids = [...new Set(pms.map((p) => p.id))]
  if (ids.length) return ids
  return (await tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))).map((p) => p.id)
}

const TEXT = {
  drifted: { title: 'ค่าจริงไม่ตรงกับที่กำหนด', body: (n: string) => `${n}: ระบบที่รันจริงต่างจากที่บันทึกไว้ (drift) ตรวจสอบและแก้ที่ต้นทาง` },
  missing: { title: 'ไม่พบในระบบ', body: (n: string) => `${n}: การสำรวจล่าสุดไม่พบรายการนี้ (missing)` },
} as const

export async function alertAsset(ctx: WorkCtx, asset: Pick<AssetRow, 'id' | 'name' | 'kind' | 'owners'>, what: 'drifted' | 'missing'): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  for (const personId of await recipientsOf(ctx.tx, asset)) {
    await notify(ctx, {
      personId,
      kind: 'infra_alert',
      title: TEXT[what].title,
      body: TEXT[what].body(`${asset.kind} ${asset.name}`),
      link: `/infra/assets/${asset.id}`,
      dedupeKey: `infra-${what}:${asset.id}:${day}`,
    })
  }
}

async function alertAdmins(ctx: WorkCtx, source: SourceRow, n: number): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
  for (const a of admins) {
    await notify(ctx, {
      personId: a.id,
      kind: 'infra_alert',
      title: 'พบรายการโครงสร้างพื้นฐานใหม่',
      body: `"${source.label}" พบ ${n} รายการที่ยังไม่มีเจ้าของ (ไม่มีที่มา) ให้ยืนยันหรือปลดระวาง`,
      link: '/infra?drift=unmanaged',
      dedupeKey: `infra-new:${source.id}:${day}`,
    })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Core-side importers (no infrastructure credential: the code-host connection and Yoda's own records)
// ---------------------------------------------------------------------------------------------------------------

type ImportDeps = WorkDeps & Parameters<typeof hostForRepo>[0]

/** The `infra-import` job: reads one compose or code-host-environment source and applies it. */
export async function runImport(deps: ImportDeps, sourceId: string): Promise<SnapshotResult | null> {
  const [s] = await deps.db.select().from(infraSources).where(eq(infraSources.id, sourceId))
  if (!s || !s.enabled || isRunnerSource(s.kind)) return null
  let items: SnapshotItem[]
  try {
    items = s.kind === 'compose' ? await composeItems(deps, s) : await environmentItems(deps.db, s)
  } catch (err) {
    const why = err instanceof ImportError ? err.message : err instanceof HostError ? `code host: ${err.code}` : 'import failed'
    return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [locked] = await ctx.tx.select().from(infraSources).where(eq(infraSources.id, sourceId)).for('update')
      return locked ? applySnapshot(ctx, locked, { items: [], complete: false, error: why }, 'system') : null
    })
  }
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [locked] = await ctx.tx.select().from(infraSources).where(eq(infraSources.id, sourceId)).for('update')
    return locked ? applySnapshot(ctx, locked, { items, complete: true, error: null }, 'system') : null
  })
}

export class ImportError extends Error {}

const DB_IMAGES = /(^|\/)(postgres|postgis|mysql|mariadb|mongo|mongodb|redis|valkey|mssql|oracle)(:|$)/i

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'stack'

/**
 * A compose file as assets (§3.5): the stack, each service (databases recognised by image), and `depends_on` links.
 * Only images, ports and limits are read: environment variables, commands and volumes are never imported.
 */
export function composeToItems(text: string, opts: { stackName: string; environment: string }): SnapshotItem[] {
  let doc: unknown
  try {
    doc = parseYaml(text, { maxAliasCount: 50 })
  } catch {
    throw new ImportError('compose file is not valid YAML')
  }
  if (!doc || typeof doc !== 'object' || typeof (doc as { services?: unknown }).services !== 'object') throw new ImportError('compose file has no services')
  const d = doc as { name?: unknown; services: Record<string, Record<string, unknown> | null> }
  const stack = slug(typeof d.name === 'string' && d.name ? d.name : opts.stackName)
  const env = opts.environment as SnapshotItem['environment']
  const items: SnapshotItem[] = [{ key: 'stack', kind: 'stack', name: stack, environment: env, attributes: { template: 'compose' }, links: [] }]
  for (const [name, svc] of Object.entries(d.services ?? {}).slice(0, 200)) {
    const s = svc ?? {}
    const attrs: Record<string, AttrValue> = {}
    const image = typeof s.image === 'string' ? s.image : null
    if (image) attrs.image = image.slice(0, 300)
    const ports = Array.isArray(s.ports) ? s.ports.map((p) => (typeof p === 'object' && p ? `${(p as { published?: unknown }).published ?? ''}:${(p as { target?: unknown }).target ?? ''}` : String(p))) : []
    if (ports.length) attrs.ports = ports.join(', ').slice(0, 300)
    const limits = ((s.deploy as { resources?: { limits?: { memory?: unknown; cpus?: unknown } } } | undefined)?.resources?.limits ?? {}) as { memory?: unknown; cpus?: unknown }
    const mem = limits.memory ?? s.mem_limit
    const cpu = limits.cpus ?? s.cpus
    if (mem !== undefined) attrs.memoryLimit = String(mem)
    if (cpu !== undefined) attrs.cpuLimit = String(cpu)
    const isDb = !!image && DB_IMAGES.test(image.split('@')[0]!)
    if (isDb && image) {
      const [repo, tag] = image.split('@')[0]!.split(/:(?=[^/]*$)/)
      attrs.engine = repo!.split('/').pop()!
      if (tag) attrs.version = tag
    }
    const deps = Array.isArray(s.depends_on) ? s.depends_on.map(String) : s.depends_on && typeof s.depends_on === 'object' ? Object.keys(s.depends_on) : []
    items.push({
      key: `service:${name}`,
      kind: isDb ? 'database' : 'service',
      name: `${stack}/${name}`,
      environment: env,
      attributes: attrs,
      links: [{ kind: 'part_of', to: 'stack' }, ...deps.map((dep) => ({ kind: 'depends_on' as const, to: `service:${dep}` }))],
    })
  }
  return items
}

async function composeItems(deps: ImportDeps, s: SourceRow): Promise<SnapshotItem[]> {
  const settings = s.settings as { repo: string; path: string; environment: string }
  const [repo] = await deps.db
    .select()
    .from(projectRepos)
    .where(and(eq(projectRepos.projectId, s.projectId ?? ''), sql`lower(${projectRepos.pathWithNamespace}) = lower(${settings.repo})`))
  if (!repo) throw new ImportError('the repository is no longer linked to the project')
  const host = await hostForRepo(deps, repo)
  if (!host) throw new ImportError('the repository has no working code host connection')
  const ref = repo.defaultBranch ?? 'main'
  const text = await host.readFile(repoRef(repo), settings.path, ref)
  const base = repo.pathWithNamespace.split('/').pop() ?? 'stack'
  return composeToItems(text, { stackName: `${base}-${settings.environment}`, environment: settings.environment })
}

/** Code-host environment tier → asset environment. */
export function environmentOf(name: string, tier: string | null): SnapshotItem['environment'] {
  if (tier === 'production') return 'prod'
  if (tier === 'staging' || tier === 'testing') return 'test'
  if (tier === 'development') return name.startsWith('review/') || name.startsWith('preview') ? 'preview' : 'dev'
  if (/^prod/i.test(name)) return 'prod'
  if (/^(review\/|preview)/i.test(name)) return 'preview'
  if (/test|uat|stag/i.test(name)) return 'test'
  return 'dev'
}

/** The project's code-host environments (already tracked by core) as `environment` assets. Previews are left out. */
async function environmentItems(db: Conn, s: SourceRow): Promise<SnapshotItem[]> {
  const rows = await db
    .select({ repoId: projectRepos.id, path: projectRepos.pathWithNamespace, name: deployEnvironments.name, url: deployEnvironments.externalUrl, tier: deployEnvironments.tier })
    .from(deployEnvironments)
    .innerJoin(projectRepos, eq(projectRepos.id, deployEnvironments.repoId))
    .where(eq(projectRepos.projectId, s.projectId ?? ''))
  return rows
    .map((r) => ({ ...r, env: environmentOf(r.name, r.tier) }))
    .filter((r) => r.env !== 'preview')
    .map((r) => ({
      key: `${r.repoId}:${r.name}`,
      kind: 'environment' as const,
      name: `${r.path}:${r.name}`,
      environment: r.env,
      attributes: { ...(r.tier ? { tier: r.tier } : {}), ...(r.url ? { url: r.url } : {}), codeHostEnvironment: r.name },
      links: [],
    }))
}

/** The daily job: core sources that are due run now. */
export async function queueDueImports(deps: WorkDeps): Promise<number> {
  const due = await deps.db
    .select({ id: infraSources.id })
    .from(infraSources)
    .where(and(eq(infraSources.enabled, true), isNull(infraSources.runnerId), inArray(infraSources.kind, ['compose', 'code-host-env']), dueSql))
  for (const s of due) await deps.jobs.send('infra-import', { id: s.id })
  return due.length
}

/**
 * A push to a repository's default branch touched `paths`: compose sources reading one of those files run again
 * (§3.6, "source changed").
 */
export async function markInfraSourcesChanged(ctx: WorkCtx, repo: { projectId: string; pathWithNamespace: string }, paths: string[]): Promise<number> {
  const files = new Set(paths.map((p) => p.trim().replace(/^\.?\/+/, '')))
  if (!files.size) return 0
  const rows = await ctx.tx
    .select()
    .from(infraSources)
    .where(and(eq(infraSources.kind, 'compose'), eq(infraSources.enabled, true), eq(infraSources.projectId, repo.projectId)))
  let n = 0
  for (const s of rows) {
    const set = s.settings as { repo?: string; path?: string }
    if (set.repo?.toLowerCase() !== repo.pathWithNamespace.toLowerCase() || !files.has(String(set.path ?? '').replace(/^\.?\/+/, ''))) continue
    await ctx.tx.update(infraSources).set({ requestedAt: new Date() }).where(eq(infraSources.id, s.id))
    ctx.jobs.push({ name: 'infra-import', id: s.id })
    n++
  }
  return n
}
