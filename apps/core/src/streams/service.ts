import { type Me, Stream, type StreamCreate, type StreamPatch, streamBranch } from '@yoda/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound, notMember } from '../auth/plugin.js'
import { type CodeHostDeps, hostForRepo, repoRef } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { people, projectRepos, projects, streams, workItems } from '../db/schema.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { isPmOrAdmin, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'

type Conn = Db | Tx

/** D3: runners that branch from and merge into the stream branch (`baseBranch` in the pack's code). */
export const RUNNER_STREAMS_VERSION = '1.45.0'

/**
 * Large projects phase C, D1/D2: streams (สายงาน) inside a project. The PM (or an admin) creates them and names the
 * lead; the lead edits their own stream's names, description and status, never its lead or branch mode. D3: a stream in
 * `stream` mode gets `stream/<key>` on every repo of the project when a person asks (never on its own).
 */

const streamCols = {
  s: streams,
  leadName: people.displayName,
  total: sql<number>`(select count(*)::int from ${workItems} w where w.stream_id = ${streams.id})`,
  active: sql<number>`(select count(*)::int from ${workItems} w where w.stream_id = ${streams.id} and w.state = 'active')`,
  done: sql<number>`(select count(*)::int from ${workItems} w where w.stream_id = ${streams.id} and w.state = 'done')`,
}

function toStream(r: { s: typeof streams.$inferSelect; leadName: string | null; total: number; active: number; done: number }): Stream {
  const s = r.s
  return Stream.parse({
    id: s.id,
    projectId: s.projectId,
    key: s.key,
    nameTh: s.nameTh,
    nameEn: s.nameEn,
    description: s.description,
    leadId: s.leadId,
    leadName: r.leadName ?? null,
    status: s.status,
    branchMode: s.branchMode,
    branchCreatedAt: s.branchCreatedAt?.toISOString() ?? null,
    counts: { total: r.total, active: r.active, done: r.done },
    // §3.2: Yoda suggests, the lead decides: every item of an active stream is finished.
    suggestAwaitingRelease: s.status === 'active' && r.total > 0 && r.active === 0 && r.done > 0,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  })
}

function streamQuery(db: Conn) {
  return db.select(streamCols).from(streams).leftJoin(people, eq(people.id, streams.leadId))
}

export async function listStreams(db: Conn, me: Me, projectId: string): Promise<Stream[]> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await streamQuery(db).where(eq(streams.projectId, projectId)).orderBy(asc(streams.key))
  return rows.map(toStream)
}

export async function getStream(db: Conn, me: Me, id: string): Promise<Stream> {
  const [r] = await streamQuery(db).where(eq(streams.id, id))
  if (!r || !me.isStaff || !(await canSeeProject(db, me, r.s.projectId))) throw notFound()
  return toStream(r)
}

async function requireLeadMember(tx: Tx, projectId: string, leadId: string | null): Promise<void> {
  if (leadId && (await memberRoles(tx, projectId, leadId)) === null) throw notMember()
}

export async function createStream(ctx: WorkCtx, me: Me, projectId: string, input: StreamCreate): Promise<string> {
  const { tx } = ctx
  const [p] = await tx.select({ id: projects.id, kind: projects.kind }).from(projects).where(eq(projects.id, projectId))
  if (!p || !(await canSeeProject(tx, me, projectId))) throw notFound()
  if (!(await isPmOrAdmin(tx, me, projectId))) throw forbidden()
  // The shared space (งานส่วนกลาง) has no streams: its items are not one product.
  if (p.kind === 'shared') throw invalidState('shared_space')
  await requireLeadMember(tx, projectId, input.leadId)
  const [taken] = await tx.select({ id: streams.id }).from(streams).where(and(eq(streams.projectId, projectId), eq(streams.key, input.key)))
  if (taken) throw new HttpError(409, { error: 'name_taken' })
  const [row] = await tx
    .insert(streams)
    .values({ projectId, key: input.key, nameTh: input.nameTh, nameEn: input.nameEn, description: input.description, leadId: input.leadId, branchMode: input.branchMode, createdBy: me.id })
    .returning({ id: streams.id })
  await recordEvent(ctx, { type: 'stream.created', projectId, workItemId: null, taskId: null, payload: { streamId: row!.id, key: input.key, leadId: input.leadId, branchMode: input.branchMode } })
  return row!.id
}

/** May `me` act on the stream as its lead (a project member still) or the PM. */
export async function streamRole(tx: Conn, me: Me, s: { projectId: string; leadId: string | null }): Promise<'pm' | 'lead' | null> {
  if (await isPmOrAdmin(tx, me, s.projectId)) return 'pm'
  if (s.leadId === me.id && (await memberRoles(tx, s.projectId, me.id)) !== null) return 'lead'
  return null
}

export async function patchStream(ctx: WorkCtx, me: Me, id: string, patch: StreamPatch): Promise<void> {
  const { tx } = ctx
  const [s] = await tx.select().from(streams).where(eq(streams.id, id)).for('update')
  if (!s || !(await canSeeProject(tx, me, s.projectId))) throw notFound()
  const role = await streamRole(tx, me, s)
  if (!role) throw forbidden()
  // D2: a lead runs the stream; who leads it and how it branches stay with the PM.
  if (role === 'lead' && (patch.leadId !== undefined || patch.branchMode !== undefined)) throw forbidden()
  if (patch.branchMode !== undefined && patch.branchMode !== s.branchMode && s.branchCreatedAt) throw invalidState('branch_exists')
  if (patch.leadId !== undefined) await requireLeadMember(tx, s.projectId, patch.leadId)
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const k of ['nameTh', 'nameEn', 'description', 'leadId', 'status', 'branchMode'] as const) {
    if (patch[k] !== undefined && patch[k] !== s[k]) changes[k] = { from: s[k], to: patch[k] }
  }
  if (!Object.keys(changes).length) return
  await tx.update(streams).set({ ...patch, updatedAt: sql`now()` }).where(eq(streams.id, id))
  await recordEvent(ctx, { type: 'stream.updated', projectId: s.projectId, workItemId: null, taskId: null, payload: { streamId: id, changes } })
}

export type BranchResult = { repoId: string; repoPath: string; created: boolean; error: string | null }

/**
 * D3: creates `stream/<key>` from each repo's default branch (the PM or the lead asks). A repo that already has it
 * counts as done; a host refusal is reported per repo and the stream keeps no branch date until every repo has it.
 */
export async function createStreamBranch(deps: CodeHostDeps & WorkDeps, me: Me, id: string): Promise<BranchResult[]> {
  const [s] = await deps.db.select().from(streams).where(eq(streams.id, id))
  if (!s || !me.isStaff || !(await canSeeProject(deps.db, me, s.projectId))) throw notFound()
  if (!(await streamRole(deps.db, me, s))) throw forbidden()
  if (s.branchMode !== 'stream') throw invalidState('trunk_mode')
  const repos = await deps.db.select().from(projectRepos).where(eq(projectRepos.projectId, s.projectId)).orderBy(asc(projectRepos.pathWithNamespace))
  if (!repos.length) throw invalidState('no_repos')
  const branch = streamBranch(s.key)
  const out: BranchResult[] = []
  for (const r of repos) {
    const base = { repoId: r.id, repoPath: r.pathWithNamespace }
    if (!r.defaultBranch) {
      out.push({ ...base, created: false, error: 'empty_repo' })
      continue
    }
    const host = await hostForRepo(deps, r)
    if (!host?.createBranch) {
      out.push({ ...base, created: false, error: 'not_connected' })
      continue
    }
    try {
      const res = await host.createBranch(repoRef(r), branch, r.defaultBranch)
      out.push({ ...base, created: res.created, error: null })
    } catch (err) {
      out.push({ ...base, created: false, error: err instanceof HostError ? err.code : 'unavailable' })
    }
  }
  const ok = out.every((o) => o.error === null)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    if (ok) await ctx.tx.update(streams).set({ branchCreatedAt: sql`coalesce(${streams.branchCreatedAt}, now())`, updatedAt: sql`now()` }).where(eq(streams.id, id))
    await recordEvent(ctx, { type: 'stream.branch_created', projectId: s.projectId, workItemId: null, taskId: null, payload: { streamId: id, branch, repos: out } })
  })
  return out
}

/** D3: the branch an item's code branches from and merges into: its stream's branch in stream mode, else null (the repo's default). */
export async function baseBranchFor(db: Conn, item: { streamId: string | null }): Promise<string | null> {
  if (!item.streamId) return null
  const [s] = await db.select({ key: streams.key, mode: streams.branchMode, at: streams.branchCreatedAt }).from(streams).where(eq(streams.id, item.streamId))
  return s && s.mode === 'stream' && s.at ? streamBranch(s.key) : null
}
