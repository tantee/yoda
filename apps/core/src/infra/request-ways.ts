import {
  changeWindowOpen,
  changeWindowsFor,
  codePathsFor,
  findSecret,
  INFRA_PLAN_VALID_HOURS,
  InfraChangeEnvironment,
  infraLevelAllowed,
  nextOpening,
  OPS_PLAN_VALID_HOURS,
  planRisk,
  type InfraChangeApproval,
  type InfraRequestWays,
  type Me,
  type RequestApprovers,
  type RequestWindow,
  type ResolvedPlan,
  type ServerPlanInput,
  type ServerRequestInput,
} from '@yoda/shared'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { canGrantWrite, writeAllowed } from '../agent-tasks/write.js'
import { credentialCooling } from '../auth/credential-cooling.js'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import { ensurePersonalConversation, postMessage } from '../chat/service.js'
import type { Db, Tx } from '../db/client.js'
import { infraAssetProjects, infraAssets, infraChanges, people, projectMembers, projectRepos, projects } from '../db/schema.js'
import { meFromPerson } from '../runners/records.js'
import { aiHosts } from '../secretary/server-tools.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { LIVE, panelTargets, policyOf, prodProgress } from './changes.js'
import { prodReady } from './prod-readiness.js'
import { visibleTo } from './service.js'
import { canManageCredentials, cannotOperate } from './ssh/access.js'
import { approverRoles, busyHosts, hostInfo, waitingFor } from './ssh/ops.js'
import { windowState } from './ssh/ops-windows.js'

/**
 * What the request dialog of an asset may offer (1.125.0, owner reports: a way that could not work was offered, and the
 * person learned it only after sending). Read only: every rule is asked of the code that enforces it, and is enforced
 * again when the request, the plan, the approval and the run come.
 */

type Conn = Db | Tx
type Asset = typeof infraAssets.$inferSelect
const HOUR = 3_600_000
const isServer = (a: Asset) => a.kind === 'host' || a.kind === 'vm'

async function scopeOf(db: Conn, me: Me, ids: string[]): Promise<Asset[]> {
  const unique = [...new Set(ids)]
  const rows = await db.select().from(infraAssets).where(and(inArray(infraAssets.id, unique), visibleTo(me)))
  if (rows.length !== unique.length) throw notFound()
  return unique.map((id) => rows.find((r) => r.id === id)!)
}

const windowOf = (o: { needed: boolean; set: boolean; open: boolean; nextOpen: Date | null }, now: Date, validHours: number): RequestWindow => ({
  needed: o.needed,
  set: o.set,
  open: o.open,
  nextOpen: o.nextOpen?.toISOString() ?? null,
  late: o.needed && o.set && !o.open && (!o.nextOpen || o.nextOpen.getTime() - now.getTime() >= validHours * HOUR),
})

/** Staff whose account works, among admins, infra operators, these people and the members of these projects; never `me`. */
async function candidates(db: Conn, me: Me, projectIds: string[], personIds: string[] = []): Promise<Me[]> {
  const rows = await db
    .select()
    .from(people)
    .where(
      and(
        sql`${people.id} <> ${me.id}`,
        sql`${people.accountDisabledAt} is null`,
        or(
          eq(people.isAdmin, true),
          eq(people.isInfraOperator, true),
          personIds.length ? inArray(people.id, personIds) : undefined,
          projectIds.length ? inArray(people.id, db.select({ id: projectMembers.personId }).from(projectMembers).where(inArray(projectMembers.projectId, projectIds))) : undefined,
        ),
      ),
    )
    .orderBy(people.displayName)
  return rows.map(meFromPerson).filter((p) => p.isStaff)
}

/** Those who may approve, those who may not yet, and what all of them together would still leave open. */
async function approversOf<T>(db: Conn, who: Me[], right: (p: Me) => Promise<T | null>, missing: (all: { me: Me; right: T }[]) => string[]): Promise<RequestApprovers> {
  const can: { me: Me; right: T }[] = []
  const cooling: string[] = []
  for (const p of who) {
    const r = await right(p)
    if (!r) continue
    if (await credentialCooling(db, p.id)) cooling.push(p.displayName)
    else can.push({ me: p, right: r })
  }
  return { names: can.map((c) => c.me.displayName), cooling, missing: missing(can) }
}

async function serverWay(db: Db, me: Me, assets: Asset[], now: Date): Promise<InfraRequestWays['server']> {
  const servers = assets.filter(isServer)
  if (!servers.length) return null
  const ids = servers.map((a) => a.id)
  const nameOf = new Map(assets.map((a) => [a.id, a.name]))
  const hosts = await hostInfo(db, me, ids)
  const denied = new Set(await cannotOperate(db, me, ids))
  const ai = await aiHosts(db, ids, null)
  const problems = assets.flatMap((a) => {
    const h = hosts.get(a.id)
    const reasons = !h ? ['not_server'] : h.state !== 'active' ? ['retired'] : !ai.has(a.id) ? ['no_ai'] : [...(denied.has(a.id) ? ['not_allowed'] : []), ...h.blockers]
    return reasons.map((reason) => ({ assetId: a.id, name: a.name, reason }))
  })
  if (new Set([...hosts.values()].flatMap((h) => h.siteId ?? [])).size > 1) problems.push({ assetId: ids[0]!, name: nameOf.get(ids[0]!)!, reason: 'several_sites' })

  // The rule of the mildest step there is: when even that needs two people, every plan on these servers does.
  const mildest = [{ id: 'any', kind: 'apt.update', params: {}, title: 'any', titleTh: 'any', why: '' }] as unknown as ServerPlanInput['steps']
  const risk = planRisk({ steps: mildest, targets: ids, unsure: false }, [...hosts.values()])
  const why = (['production', 'shared_host', 'patient_data', 'first_run'] as const).filter((w) => risk.steps[0]!.reasons.includes(w))
  // As a high-risk plan is judged, by the same code: with every eligible person's approval in, what is still waited for?
  const plan = { targets: ids, rule: 'two', ownerNeededFor: risk.ownerNeededFor, ownerOrAdminNeededFor: [...hosts.values()].filter((h) => h.highCriticality && !h.holdsPatientData).map((h) => h.assetId) } as unknown as ResolvedPlan
  const owning = await db.select({ id: infraAssetProjects.projectId }).from(infraAssetProjects).where(and(inArray(infraAssetProjects.assetId, ids), eq(infraAssetProjects.relation, 'owns')))
  const approvers = await approversOf(
    db,
    await candidates(db, me, owning.map((o) => o.id)),
    async (p) => {
      const q = await approverRoles(db, p, plan)
      return q.high ? q.roles : null
    },
    (all) =>
      waitingFor({ plan, planHash: 'p', dryRunHash: 'd', requestedBy: me.id }, all.map((a) => ({ personId: a.me.id, decision: 'approve', planHash: 'p', dryRunHash: 'd', roles: a.right }))).map((w) => {
        const m = /^(owner|owner_or_admin):(.+)$/.exec(w)
        return m ? `${m[1]}:${nameOf.get(m[2]!) ?? ''}` : w
      }),
  )
  const ws = await windowState(db, ids, now)
  const notes: ('host_busy' | 'no_root')[] = []
  if ((await busyHosts(db, ids)).length) notes.push('host_busy')
  if ([...hosts.values()].some((h) => h.ready && !h.canRoot)) notes.push('no_root')
  return {
    ok: !problems.length,
    problems,
    rule: risk.rule === 'two' ? 'two' : 'risk',
    why,
    approvers,
    window: windowOf({ needed: ws.needed, set: !ws.missing.length, open: ws.open, nextOpen: ws.nextOpen }, now, OPS_PLAN_VALID_HOURS),
    canSetWindow: await canManageCredentials(db, me),
    notes,
  }
}

/** Why neither way through the project can start now, before the way's own rules; null when it can. */
async function projectProblem(db: Conn, me: Me, assets: Asset[], projectId: string | null): Promise<string | null> {
  if (!projectId) return 'no_project'
  if (!(await canGrantWrite(db, me, projectId))) return 'not_pm_dev'
  const [project] = await db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  if (project?.noAi) return 'no_ai'
  if (assets.some((a) => a.noAi)) return 'asset_no_ai'
  if (new Set(assets.map((a) => a.environment)).size > 1) return 'asset_environment'
  const linked = await db.select({ id: infraAssetProjects.assetId }).from(infraAssetProjects).where(and(eq(infraAssetProjects.projectId, projectId), inArray(infraAssetProjects.assetId, assets.map((a) => a.id))))
  if (linked.length !== assets.length || assets.some((a) => a.state !== 'active')) return 'asset_not_in_project'
  const ids = sql.join(assets.map((a) => sql`${a.id}::uuid`), sql`, `)
  const [busy] = await db
    .select({ id: infraChanges.id })
    .from(infraChanges)
    .where(and(inArray(infraChanges.state, [...LIVE]), or(sql`${infraChanges.assetIds} && array[${ids}]`, and(eq(infraChanges.projectId, projectId), eq(infraChanges.environment, assets[0]!.environment)))))
    .limit(1)
  return busy ? 'change_in_flight' : null
}

/** The project's repositories a change to `environment` may be made in, else what the nearest one lacks. */
async function codeRepos(db: Conn, projectId: string, environment: InfraChangeEnvironment, policy: Awaited<ReturnType<typeof policyOf>>): Promise<{ repoIds: string[]; reason: string | null }> {
  const repos = await db.select({ id: projectRepos.id }).from(projectRepos).where(eq(projectRepos.projectId, projectId))
  const lacks = ['no_repo', 'repo_write_not_allowed', 'no_code_paths', 'prod_not_ready']
  let nearest = 0
  const repoIds: string[] = []
  for (const { id } of repos) {
    const step = !(await writeAllowed(db, projectId, id)) ? 1 : !codePathsFor(policy, id, environment).length ? 2 : environment === 'prod' && !(await prodReady(db, id)) ? 3 : 4
    if (step === 4) repoIds.push(id)
    nearest = Math.max(nearest, step)
  }
  return { repoIds, reason: repoIds.length ? null : lacks[nearest]! }
}

async function prodNeeds(db: Conn, me: Me, projectId: string, assets: Asset[]): Promise<RequestApprovers> {
  const owners = assets.flatMap((a) => a.owners.flatMap((o) => o.personId ?? []))
  const members = await db.select({ id: projectMembers.personId, roles: projectMembers.roles }).from(projectMembers).where(eq(projectMembers.projectId, projectId))
  return approversOf(
    db,
    await candidates(db, me, [projectId], owners),
    async (p) => {
      const as = { pm: !!members.find((m) => m.id === p.id)?.roles.includes('PM'), owner: assets.filter((a) => a.owners.some((o) => o.personId === p.id)).map((a) => a.id), admin: p.isAdmin }
      return as.pm || as.owner.length || as.admin ? as : null
    },
    (all) => prodProgress({ planHash: 'p', approvals: all.map((a) => ({ personId: a.me.id, planHash: 'p', as: a.right }) as unknown as InfraChangeApproval) }, assets).needs,
  )
}

/** `GET /infra/request-ways`. */
export async function requestWays(db: Db, me: Me, assetIds: string[], projectId: string | null, now = new Date()): Promise<InfraRequestWays> {
  const assets = await scopeOf(db, me, assetIds)
  if (projectId && !(await canSeeProject(db, me, projectId))) throw notFound()
  const server = await serverWay(db, me, assets, now)
  const env = InfraChangeEnvironment.safeParse(assets[0]!.environment)
  if (!env.success) return { server, panel: null, code: null }
  const problem = await projectProblem(db, me, assets, projectId)
  const policy = projectId ? await policyOf(db, projectId) : null

  const targets = env.data === 'prod' ? [] : await panelTargets(db, assets)
  const panelReason = problem ?? (assets.some((a) => a.holdsPatientData) ? 'patient_data' : policy && !infraLevelAllowed(policy, env.data, 'panel') ? 'level_not_allowed' : null)
  const panel = targets.length ? { ok: !panelReason, reason: panelReason } : null

  let code: NonNullable<InfraRequestWays['code']> = { ok: false, reason: problem, repoIds: [], approvers: null, window: null }
  if (projectId && policy) {
    const repos = await codeRepos(db, projectId, env.data, policy)
    const windows = changeWindowsFor(policy, env.data)
    const noWindow = env.data === 'prod' && !windows.length
    const reason = problem ?? (!infraLevelAllowed(policy, env.data, 'code') ? 'level_not_allowed' : noWindow ? 'no_change_window' : repos.reason)
    const open = changeWindowOpen(policy, env.data, now)
    code = {
      ok: !reason,
      reason,
      repoIds: repos.repoIds,
      approvers: env.data === 'prod' ? await prodNeeds(db, me, projectId, assets) : null,
      window:
        env.data === 'prod'
          ? windowOf({ needed: true, set: !noWindow, open, nextOpen: open ? now : nextOpening([windows.map((w) => ({ ...w, tag: null }))], now) }, now, INFRA_PLAN_VALID_HOURS)
          : null,
    }
  }
  return { server, panel, code }
}

/**
 * `POST /infra/server-requests`: puts the person's words in their own chat with the servers named by id, where the
 * assistant reads the servers and proposes a plan exactly as when they had typed it there. A server the assistant sees
 * without its name (patient data, a summary-only project) is not named here either.
 */
export async function requestServerWork(deps: WorkDeps, me: Me, input: ServerRequestInput): Promise<{ conversationId: string }> {
  const assets = await scopeOf(deps.db, me, input.assetIds)
  const way = await serverWay(deps.db, me, assets, new Date())
  if (!way) throw new HttpError(422, { error: 'bad_request', reason: 'not_server' })
  if (way.problems.some((p) => p.reason === 'not_allowed')) throw forbidden()
  if (!way.ok) throw new HttpError(422, { error: 'bad_request', reason: way.problems[0]!.reason })
  if (findSecret(input.goal)) throw new HttpError(422, { error: 'bad_request', reason: 'secret_value' })
  const ai = await aiHosts(deps.db, assets.map((a) => a.id), null)
  const lines = assets.map((a) => `- ${ai.get(a.id)!.masked ? 'เซิร์ฟเวอร์ / server' : a.name} (assetId: ${a.id})`)
  const conversationId = await ensurePersonalConversation(deps.db, me)
  await runWork(deps, { id: me.id, kind: 'person' }, (ctx) => postMessage(ctx, { conversationId, authorKind: 'person', authorId: me.id, text: `${input.goal}\n\nเครื่องที่เลือก / Servers:\n${lines.join('\n')}` }))
  return { conversationId }
}
