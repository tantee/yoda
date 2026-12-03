import { randomBytes } from 'node:crypto'
import { INFRA_GATE_TOKEN_PREFIX, InfraGateQuery, InfraProdReadinessCheck, type InfraProdReadiness, type Me } from '@yoda/shared'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { infraAssets, infraChanges, infraGateTokens, infraProdReadiness, people, projectRepos } from '../db/schema.js'
import { hostForRepo, repoRef } from '../code-hosts/connections.js'
import { hashToken } from '../runners/tokens.js'
import type { MrDeps } from '../runners/merge-requests.js'
import { recordEvent, runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { prodProgress } from './changes.js'

/**
 * Production readiness and the deploy gate (D7, phase D). Yoda never approves a production MR in the code host, so
 * the code host must hold the line itself: an admin checks per repository that the deploy branch is protected and the
 * production environment requires approvals (`productionProtection`), and production paths (and production changes)
 * need a passing check. The production deploy job may also ask Yoda (`GET /infra/gate`, with the repository's gate
 * token) whether the commit it deploys carries a complete two-person approval.
 */

type Conn = Db | Tx
const GATE_TOKEN_RE = new RegExp(`^${INFRA_GATE_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`)

/** Has the repository's production readiness check passed (its last one)? */
export async function prodReady(db: Conn, repoId: string): Promise<boolean> {
  const [r] = await db.select({ ok: infraProdReadiness.ok }).from(infraProdReadiness).where(eq(infraProdReadiness.repoId, repoId))
  return !!r?.ok
}

async function linkedRepo(db: Conn, projectId: string, repoId: string) {
  const [repo] = await db.select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, projectId)))
  if (!repo) throw new HttpError(422, { error: 'bad_request', reason: 'repo_not_linked' })
  return repo
}

/**
 * `POST /projects/:id/infra-prod-readiness/:repoId` (an admin): asks the code host how it protects production and
 * stores the result. `ok` needs a protected deploy branch and a protected production environment with at least one
 * required approval. A host that cannot tell (no such method, an error) fails the check (`check_failed`).
 */
export async function checkProdReadiness(deps: MrDeps, me: Me, projectId: string, repoId: string, raw: unknown): Promise<InfraProdReadiness> {
  if (!me.isAdmin) throw forbidden()
  const input = InfraProdReadinessCheck.parse(raw ?? {})
  const repo = await linkedRepo(deps.db, projectId, repoId)
  const branch = input.branch ?? repo.defaultBranch ?? 'main'
  const detail: string[] = []
  let ok = false
  try {
    const host = await hostForRepo(deps, repo)
    if (!host?.productionProtection) throw new Error('unsupported')
    const p = await host.productionProtection(repoRef(repo), { environment: input.environment, branch })
    detail.push(p.branchProtected ? 'branch_protected' : 'branch_unprotected')
    detail.push(p.environmentProtected ? 'environment_protected' : 'environment_unprotected')
    if (p.requiredApprovals < 1) detail.push('no_required_approvals')
    ok = p.branchProtected && p.environmentProtected && p.requiredApprovals >= 1
  } catch {
    detail.push('check_failed')
  }
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = { environment: input.environment, branch, ok, detail, checkedBy: me.id, checkedAt: new Date() }
    await ctx.tx.insert(infraProdReadiness).values({ repoId, ...row }).onConflictDoUpdate({ target: infraProdReadiness.repoId, set: row })
    await recordEvent(ctx, { type: 'infra.prod.readiness_checked', projectId, workItemId: null, taskId: null, reason: ok ? null : 'not_ready', payload: { repoId, environment: input.environment, branch, ok, detail } })
  })
  return (await listProdReadiness(deps.db, me, projectId)).find((r) => r.repoId === repoId)!
}

/** `GET /projects/:id/infra-prod-readiness`: the last check of each linked repository (staff of the project). */
export async function listProdReadiness(db: Conn, me: Me, projectId: string): Promise<InfraProdReadiness[]> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db
    .select({ r: infraProdReadiness, checkerName: people.displayName, tokenPrefix: infraGateTokens.prefix })
    .from(infraProdReadiness)
    .innerJoin(projectRepos, eq(projectRepos.id, infraProdReadiness.repoId))
    .leftJoin(people, eq(people.id, infraProdReadiness.checkedBy))
    .leftJoin(infraGateTokens, eq(infraGateTokens.repoId, infraProdReadiness.repoId))
    .where(eq(projectRepos.projectId, projectId))
  return rows.map(({ r, checkerName, tokenPrefix }) => ({
    repoId: r.repoId,
    environment: r.environment,
    branch: r.branch,
    ok: r.ok,
    detail: r.detail,
    checkedAt: r.checkedAt.toISOString(),
    checkedBy: r.checkedBy ? { id: r.checkedBy, name: checkerName ?? '' } : null,
    gateTokenPrefix: tokenPrefix ?? null,
  }))
}

/**
 * `POST /projects/:id/infra-gate-token/:repoId` (an admin): a new gate token for the repository's production deploy
 * job (it replaces the previous one). Only its hash is stored; the token is shown once.
 */
export async function createGateToken(deps: MrDeps, me: Me, projectId: string, repoId: string): Promise<{ token: string; prefix: string }> {
  if (!me.isAdmin) throw forbidden()
  await linkedRepo(deps.db, projectId, repoId)
  const token = INFRA_GATE_TOKEN_PREFIX + randomBytes(32).toString('base64url')
  const prefix = token.slice(0, 12)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = { tokenHash: hashToken(token), prefix, createdBy: me.id, createdAt: new Date(), lastUsedAt: null }
    await ctx.tx.insert(infraGateTokens).values({ repoId, ...row }).onConflictDoUpdate({ target: infraGateTokens.repoId, set: row })
    await recordEvent(ctx, { type: 'infra.gate.token_created', projectId, workItemId: null, taskId: null, payload: { repoId, prefix } })
  })
  return { token, prefix }
}

export type GateAnswer = { allowed: boolean; reason: string | null; changeId: string | null; approvals: number }

/**
 * `GET /infra/gate?commit=<sha>` (the production deploy job, `Authorization: Bearer <gate token>`): may this commit
 * deploy to production? Allowed when a production change as code of the token's repository was approved in Yoda by
 * the two people D7 needs and the commit is the one it approved (its MR head, or the merge commit the webhook
 * recorded). Every answer is an audit event. 401 for a missing or unknown token.
 */
export async function infraGate(deps: MrDeps, authorization: string | undefined, raw: unknown): Promise<GateAnswer> {
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (!token || !GATE_TOKEN_RE.test(token)) throw new HttpError(401, { error: 'unauthorized' })
  const [found] = await deps.db
    .select({ repoId: infraGateTokens.repoId, projectId: projectRepos.projectId })
    .from(infraGateTokens)
    .innerJoin(projectRepos, eq(projectRepos.id, infraGateTokens.repoId))
    .where(eq(infraGateTokens.tokenHash, hashToken(token)))
  if (!found) throw new HttpError(401, { error: 'unauthorized' })
  const { commit } = InfraGateQuery.parse(raw)
  const same = (x: string | null | undefined) => !!x && x.length >= 7 && (commit.startsWith(x) || x.startsWith(commit))
  const rows = await deps.db
    .select()
    .from(infraChanges)
    .where(and(eq(infraChanges.repoId, found.repoId), eq(infraChanges.environment, 'prod'), eq(infraChanges.level, 'code')))
    .orderBy(desc(infraChanges.updatedAt))
    .limit(50)
  const matching = rows.filter((c) => same(c.mergeRequest?.mergeCommit) || c.approvals.some((a) => a.planHash === c.planHash && same(a.commit)))
  let answer: GateAnswer = { allowed: false, reason: 'no_approved_change', changeId: null, approvals: 0 }
  for (const c of matching) {
    const signed = new Set(c.approvals.filter((a) => !a.auto && a.personId && a.planHash === c.planHash).map((a) => a.personId)).size
    if (!['approved', 'applying', 'verifying', 'done'].includes(c.state)) {
      if (!answer.changeId) answer = { allowed: false, reason: c.state === 'merged_unapproved' ? 'merged_unapproved' : 'not_approved', changeId: c.id, approvals: signed }
      continue
    }
    // Every approval must be of this commit (the head the approvers saw), unless the commit is the recorded merge commit.
    const ofCommit = same(c.mergeRequest?.mergeCommit) || c.approvals.filter((a) => !a.auto && a.personId && a.planHash === c.planHash).every((a) => same(a.commit))
    const assets = await deps.db.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
    if (ofCommit && prodProgress(c, assets).complete) {
      answer = { allowed: true, reason: null, changeId: c.id, approvals: signed }
      break
    }
    answer = { allowed: false, reason: 'not_approved', changeId: c.id, approvals: signed }
  }
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    await ctx.tx.update(infraGateTokens).set({ lastUsedAt: new Date() }).where(eq(infraGateTokens.repoId, found.repoId))
    await recordEvent(ctx, {
      type: 'infra.gate.checked',
      projectId: found.projectId,
      workItemId: null,
      taskId: null,
      reason: answer.reason,
      payload: { repoId: found.repoId, commit, allowed: answer.allowed, ...(answer.changeId ? { infraChangeId: answer.changeId } : {}) },
    })
  })
  return answer
}
