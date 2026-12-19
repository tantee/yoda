import type { CredentialScope, Me } from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Db, Tx } from '../../db/client.js'
import { infraAssetProjects, infraAssets, infraOpsAudit, people, projectMembers, projects } from '../../db/schema.js'

/**
 * Who may do what with server operations (docs/design/2026-12-19-infra-ssh-operations.md §12, O13). Requesters never:
 * every check here starts from a staff member.
 */

type Conn = Db | Tx

/** A department infra operator (set by an admin). */
export async function isInfraOperator(db: Conn, personId: string): Promise<boolean> {
  const [p] = await db.select({ on: people.isInfraOperator }).from(people).where(eq(people.id, personId))
  return !!p?.on
}

/** Add, generate, replace, change scope, re-seal and revoke credentials; manage host keys in bulk (admins and infra operators). */
export async function canManageCredentials(db: Conn, me: Me): Promise<boolean> {
  return me.isStaff && (me.isAdmin || (await isInfraOperator(db, me.id)))
}

/** The roles `me` holds in the projects that own (or use) each asset. */
export async function rolesOn(db: Conn, me: Me, assetIds: string[]): Promise<Map<string, { owns: Set<string>; shared: boolean; owned: boolean }>> {
  const out = new Map<string, { owns: Set<string>; shared: boolean; owned: boolean }>()
  if (!assetIds.length) return out
  const assets = await db.select({ id: infraAssets.id, environment: infraAssets.environment }).from(infraAssets).where(inArray(infraAssets.id, assetIds))
  for (const a of assets) out.set(a.id, { owns: new Set(), shared: a.environment === 'shared', owned: false })
  const links = await db
    .select({ assetId: infraAssetProjects.assetId, relation: infraAssetProjects.relation, kind: projects.kind, roles: projectMembers.roles })
    .from(infraAssetProjects)
    .innerJoin(projects, eq(projects.id, infraAssetProjects.projectId))
    .leftJoin(projectMembers, and(eq(projectMembers.projectId, infraAssetProjects.projectId), eq(projectMembers.personId, me.id)))
    .where(inArray(infraAssetProjects.assetId, assetIds))
  for (const l of links) {
    const e = out.get(l.assetId)
    if (!e) continue
    if (l.kind === 'shared') e.shared = true
    if (l.relation === 'owns') {
      e.owned = true
      for (const r of l.roles ?? []) e.owns.add(r)
    }
  }
  // A host no project owns is the department's: shared.
  for (const e of out.values()) if (!e.owned) e.shared = true
  return out
}

/**
 * May `me` operate these hosts (ask for facts, later plans): DEV, OPS or PM on a project that owns the host; infra
 * operators for shared hosts; admins all. Returns the ids `me` may not operate.
 */
export async function cannotOperate(db: Conn, me: Me, assetIds: string[]): Promise<string[]> {
  if (!me.isStaff) return assetIds
  if (me.isAdmin) return []
  const operator = await isInfraOperator(db, me.id)
  const roles = await rolesOn(db, me, assetIds)
  return assetIds.filter((id) => {
    const e = roles.get(id)
    if (!e) return true
    if (e.shared && operator) return false
    return !['DEV', 'OPS', 'PM'].some((r) => e.owns.has(r))
  })
}

export async function canOperate(db: Conn, me: Me, assetId: string): Promise<boolean> {
  return !(await cannotOperate(db, me, [assetId])).length
}

/**
 * May `me` see a host's run history and its audit rows (who ran what, when): admins, infra operators and the people
 * who may operate it. Seeing the host in the inventory is not enough.
 */
export async function canSeeHostOps(db: Conn, me: Me, assetId: string): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || (await canManageCredentials(db, me))) return true
  return canOperate(db, me, assetId)
}

/** Confirm a host key: admins, infra operators, OPS members of a project that owns the host. */
export async function canConfirmHostKey(db: Conn, me: Me, assetId: string): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || (await isInfraOperator(db, me.id))) return true
  return !!(await rolesOn(db, me, [assetId])).get(assetId)?.owns.has('OPS')
}

/** Set a host's site, address and login: as confirming its key (admins, infra operators, its OPS members). */
export const canEditSshHost = canConfirmHostKey

/**
 * A host's scope tags: the `infra_ssh_hosts.tags` only vault managers set. Never the asset's `tags` attribute, which
 * anyone who may edit the asset can change (that would let them pull a `tags`-scoped credential onto any host).
 */
export function normalizeTags(tags: readonly string[] | null | undefined): string[] {
  return [...new Set((tags ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean))].sort()
}

/** Is a host of `hostSiteId` with these tags inside a credential's scope? */
export function inScope(cred: { siteId: string; scope: CredentialScope }, host: { assetId: string; siteId: string; tags: string[] }): boolean {
  if (cred.siteId !== host.siteId) return false
  switch (cred.scope.kind) {
    case 'site':
      return true
    case 'tags':
      return cred.scope.tags.some((t) => host.tags.includes(t.toLowerCase()))
    case 'hosts':
      return cred.scope.assetIds.includes(host.assetId)
  }
}

/** Projects where `me` has OPS (they see the credentials whose scope touches those projects' hosts). */
export async function opsProjects(db: Conn, me: Me): Promise<string[]> {
  const rows = await db
    .select({ projectId: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), sql`'OPS' = any(${projectMembers.roles})`))
  return rows.map((r) => r.projectId)
}

/** Hosts owned by these projects. */
export async function hostsOfProjects(db: Conn, projectIds: string[]): Promise<Set<string>> {
  if (!projectIds.length) return new Set()
  const rows = await db
    .select({ assetId: infraAssetProjects.assetId })
    .from(infraAssetProjects)
    .where(and(inArray(infraAssetProjects.projectId, projectIds), eq(infraAssetProjects.relation, 'owns')))
  return new Set(rows.map((r) => r.assetId))
}

export type OpsAuditInput = {
  actorId: string | null
  actorKind: 'person' | 'system' | 'runner'
  action: string
  summary: string
  siteId?: string | null
  credentialId?: string | null
  assetId?: string | null
  jobId?: string | null
  runnerId?: string | null
  payload?: Record<string, unknown>
}

/** One row of the server operations audit (§12). Never a value: callers pass names, fingerprints and outcomes. */
export async function opsAudit(tx: Conn, e: OpsAuditInput): Promise<void> {
  await tx.insert(infraOpsAudit).values({
    actorId: e.actorId,
    actorKind: e.actorKind,
    action: e.action,
    summary: e.summary.slice(0, 500),
    siteId: e.siteId ?? null,
    credentialId: e.credentialId ?? null,
    assetId: e.assetId ?? null,
    jobId: e.jobId ?? null,
    runnerId: e.runnerId ?? null,
    payload: e.payload ?? {},
  })
}
