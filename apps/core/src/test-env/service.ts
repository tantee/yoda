import {
  ACTIVE_TASK_STATES,
  evidenceUrlProblem,
  matchesPattern,
  ProjectTestEnvironment,
  WorkItemTestEnvironment,
  type MappingRule,
  type MappingWorkItem,
  type PipelineStatus,
  type TestState,
  type TestStatusDetail,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { HttpError } from '../auth/plugin.js'
import { hostForRepo, repoRef, type CodeHostDeps } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { deployEnvironments, mergeRequests, projectRepos, projectTestEnvironments, tasks, workItems, workItemTestStatus } from '../db/schema.js'
import { externalUrlPattern, productionEnvironmentPatterns } from '../gitlab/environments.js'
import type { JobRun } from '../jobs/queue.js'
import { productionAppUrls } from '../projects/app-urls.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { acceptTaskAsSystem, lockItem } from '../work/engine.js'
import { templateById } from '../workflow/seed.js'
import { foundDefects } from './defects.js'

/**
 * Test environments, phase 1 (docs/design/test-environments-proposal.md, plan 2026-12-02): each project may declare
 * one shared test environment by URL. Its CI deploys there and reports a GitLab environment or GitHub deployment
 * with that URL; Yoda only tracks it. A work item is `ready` once every merged change of a repo that deploys to the
 * test URL is contained in that deployment; the "ready for test" gate task (`gate: test-deployment`) is then
 * accepted by the system and testing opens.
 */

type Conn = Db | Tx
export type TestEnvDeps = WorkDeps & CodeHostDeps

const SYSTEM = { id: null, kind: 'system' } as const

/** The gate's result when the project has no test environment (the step is skipped). */
export const NO_TEST_ENVIRONMENT_RESULT = {
  text: 'โครงการนี้ยังไม่ได้กำหนดระบบทดสอบ จึงข้ามขั้นตอนนี้ / This project has no test environment, so this step is skipped.',
  attachmentIds: [] as string[],
}

/** `https://test.example.org:8443` for any URL on that site; null for anything that is not http(s). */
export function originOf(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin.toLowerCase() : null
  } catch {
    return null
  }
}

export async function getTestEnvironment(q: Conn, projectId: string): Promise<ProjectTestEnvironment | null> {
  const [row] = await q.select().from(projectTestEnvironments).where(eq(projectTestEnvironments.projectId, projectId))
  return row ? ProjectTestEnvironment.parse({ url: row.url, updatedAt: row.updatedAt.toISOString() }) : null
}

/** The production URL patterns of one project: Application URLs marked production and production-tier environments. */
export async function productionPatterns(q: Conn, projectId: string): Promise<string[]> {
  return [...(await productionAppUrls(q, [projectId])), ...(await productionEnvironmentPatterns(q, [projectId]))]
}

/**
 * Sets (or with null removes) the project's test environment. The caller checked the PM / admin right and holds the
 * project lock. A URL one of the project's production patterns matches is refused (422 `production_url`): a test
 * environment is never production (proposal §5.2), and production wins in the extension anyway. A change re-checks
 * the project's work items.
 */
export async function putTestEnvironment(ctx: WorkCtx, projectId: string, url: string | null, by: string): Promise<ProjectTestEnvironment | null> {
  const { tx } = ctx
  if (url === null) {
    await tx.delete(projectTestEnvironments).where(eq(projectTestEnvironments.projectId, projectId))
  } else {
    if ((await productionPatterns(tx, projectId)).some((p) => matchesPattern(p, url))) {
      throw new HttpError(422, { error: 'bad_request', reason: 'production_url' })
    }
    await tx
      .insert(projectTestEnvironments)
      .values({ projectId, url, updatedBy: by })
      .onConflictDoUpdate({ target: projectTestEnvironments.projectId, set: { url, updatedBy: by, updatedAt: sql`now()` } })
  }
  queueTestSweep(ctx, projectId)
  return getTestEnvironment(tx, projectId)
}

/**
 * D13: may a dev profile's app address be used for screenshots in this project? Loopback addresses and the project's
 * test environment host may; never one the project's production patterns match. 422 `production_url` /
 * `dev_profile_url`.
 */
export async function checkEvidenceUrl(q: Conn, projectId: string, url: string): Promise<void> {
  const filled = url.replaceAll('{port}', '4173')
  if ((await productionPatterns(q, projectId)).some((p) => matchesPattern(p, filled))) {
    throw new HttpError(422, { error: 'bad_request', reason: 'production_url' })
  }
  const env = await getTestEnvironment(q, projectId)
  const hosts = env ? [new URL(env.url).hostname] : []
  const why = evidenceUrlProblem(url, hosts)
  if (why) throw new HttpError(422, { error: 'bad_request', reason: 'dev_profile_url' })
}

export function queueTestCheck(ctx: WorkCtx, workItemId: string): void {
  if (!ctx.jobs.some((j) => j.name === 'test-env-check' && j.id === workItemId)) ctx.jobs.push({ name: 'test-env-check', id: workItemId })
}

export function queueTestSweep(ctx: WorkCtx, projectId: string): void {
  if (!ctx.jobs.some((j) => j.name === 'test-env-sweep' && j.id === projectId)) ctx.jobs.push({ name: 'test-env-sweep', id: projectId })
}

/** A deployment of these repos changed: their projects' work items are re-checked. */
export async function queueSweepForRepos(ctx: WorkCtx, repoIds: readonly string[]): Promise<void> {
  if (!repoIds.length) return
  const rows = await ctx.tx.selectDistinct({ projectId: projectRepos.projectId }).from(projectRepos).where(inArray(projectRepos.id, [...repoIds]))
  for (const r of rows) queueTestSweep(ctx, r.projectId)
}

/**
 * A gate task was created for the work item: its test status starts (again) at `waiting`, and a check is queued
 * (which accepts the gate at once when the project has no test environment).
 */
export async function gateOpened(ctx: WorkCtx, workItemId: string, projectId: string): Promise<void> {
  // Without a test environment the engine accepts the gate at once (progressWorkItem); nothing to track.
  if (!(await getTestEnvironment(ctx.tx, projectId))) return
  await ctx.tx
    .insert(workItemTestStatus)
    .values({ workItemId, state: 'waiting' })
    .onConflictDoUpdate({ target: workItemTestStatus.workItemId, set: { state: 'waiting', readyAt: null, checkedAt: null } })
  queueTestCheck(ctx, workItemId)
}

/** The keys of the gate tasks of a template step. */
function gateKeys(def: WorkflowTemplateDef | null, stepKey: string | null): string[] {
  const step = def?.steps.find((s) => s.key === stepKey)
  return step ? step.tasks.filter((t) => t.gate === 'test-deployment').map((t) => t.key) : []
}

/** The item's active gate task in its current step (latest, not superseded), if any. */
async function activeGate(q: Conn, item: typeof workItems.$inferSelect): Promise<string | null> {
  const keys = gateKeys(await templateById(q, item.templateId), item.currentStepKey)
  if (!keys.length || !item.currentStepKey) return null
  const [row] = await q
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.workItemId, item.id),
        eq(tasks.stepKey, item.currentStepKey),
        inArray(tasks.templateTaskKey, keys),
        isNull(tasks.supersededAt),
        inArray(tasks.state, [...ACTIVE_TASK_STATES]),
      ),
    )
    .orderBy(desc(tasks.attempt))
    .limit(1)
  return row?.id ?? null
}

/**
 * The item's merged changes against the test environment's deployments (outside any transaction: it asks the code
 * hosts). A host that is unavailable throws (the job retries); one that does not know a commit leaves it unknown.
 */
export async function computeTestStatus(deps: TestEnvDeps, workItemId: string, url: string): Promise<{ state: TestState; details: TestStatusDetail[] }> {
  const origin = originOf(url)
  const mrs = await deps.db
    .select({ mr: mergeRequests, repo: projectRepos })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.state, 'merged')))
    .orderBy(asc(projectRepos.pathWithNamespace), asc(mergeRequests.mrIid))
  if (!mrs.length) return { state: 'untracked', details: [] }
  const envs = await deps.db
    .select()
    .from(deployEnvironments)
    .where(inArray(deployEnvironments.repoId, [...new Set(mrs.map((m) => m.repo.id))]))
  const details: TestStatusDetail[] = []
  for (const { mr, repo } of mrs) {
    const env = envs
      .filter((e) => e.repoId === repo.id && e.sha && e.tier !== 'production' && origin !== null && originOf(e.externalUrl) === origin)
      .sort((a, b) => (b.deployedAt?.getTime() ?? 0) - (a.deployedAt?.getTime() ?? 0))[0]
    const commit = mr.mergeCommitSha ?? mr.headSha
    let contained: boolean | null = null
    if (env && commit) {
      try {
        const host = await hostForRepo(deps, repo)
        contained = host ? await host.commitContains(repoRef(repo), commit, env.sha!) : null
      } catch (err) {
        if (err instanceof HostError && err.code === 'unavailable') throw err
        contained = null
      }
    }
    details.push({
      repo: repo.pathWithNamespace,
      mrIid: mr.mrIid,
      commit,
      environment: env?.name ?? null,
      deployedSha: env?.sha ?? null,
      deployedAt: env?.deployedAt?.toISOString() ?? null,
      contained,
    })
  }
  const tracked = details.filter((d) => d.environment !== null)
  const state: TestState = !tracked.length
    ? 'untracked'
    : tracked.some((d) => d.contained === false)
      ? 'waiting'
      : tracked.some((d) => d.contained === null)
        ? 'unconfirmed'
        : 'ready'
  return { state, details }
}

/** Job `test-env-check` (id = work item id): re-reads where the item stands and accepts its gate when ready. */
export async function checkWorkItem(deps: TestEnvDeps, workItemId: string): Promise<void> {
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, workItemId))
  if (!item || item.state !== 'active') return
  const env = await getTestEnvironment(deps.db, item.projectId)
  if (!env) {
    // No test environment: the gate is not this project's concern, so it never holds the work.
    await runWork(deps, SYSTEM, async (ctx) => {
      const cur = await lockItem(ctx.tx, workItemId)
      const gate = cur.state === 'active' ? await activeGate(ctx.tx, cur) : null
      if (!gate) return
      await acceptTaskAsSystem(
        ctx,
        gate,
        NO_TEST_ENVIRONMENT_RESULT,
        { reason: 'no_test_environment' },
      )
    })
    return
  }
  const status = await computeTestStatus(deps, workItemId, env.url)
  await runWork(deps, SYSTEM, async (ctx) => {
    const cur = await lockItem(ctx.tx, workItemId)
    const [row] = await ctx.tx
      .update(workItemTestStatus)
      .set({
        state: status.state,
        details: status.details,
        checkedAt: sql`now()`,
        readyAt: status.state === 'ready' ? sql`coalesce(${workItemTestStatus.readyAt}, now())` : workItemTestStatus.readyAt,
      })
      .where(eq(workItemTestStatus.workItemId, workItemId))
      .returning({ id: workItemTestStatus.workItemId })
    // Only items that reached their gate are tracked (a row is made when the gate opens).
    if (!row || status.state !== 'ready' || cur.state !== 'active') return
    const gate = await activeGate(ctx.tx, cur)
    if (!gate) return
    const commits = status.details
      .filter((d) => d.environment)
      .map((d) => `${d.repo}@${(d.deployedSha ?? '').slice(0, 8)}`)
      .join(', ')
    await acceptTaskAsSystem(
      ctx,
      gate,
      { text: `ขึ้นระบบทดสอบแล้ว / Deployed to the test environment: ${env.url}\n${commits}`, attachmentIds: [] },
      { reason: 'deployed_to_test', payload: { url: env.url, details: status.details } },
    )
  })
}

/** Job `test-env-sweep` (id = project id): every active work item of the project that reached its gate is re-checked. */
export async function sweepProject(deps: TestEnvDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  const rows = await deps.db
    .select({ id: workItemTestStatus.workItemId })
    .from(workItemTestStatus)
    .innerJoin(workItems, eq(workItems.id, workItemTestStatus.workItemId))
    .where(and(eq(workItems.projectId, run.id), eq(workItems.state, 'active')))
  let failed = 0
  for (const r of rows) {
    try {
      await checkWorkItem(deps, r.id)
    } catch (err) {
      failed++
      console.warn(`test-env-sweep: work item ${r.id} failed`, err instanceof Error ? err.message : err)
    }
  }
  if (failed && failed === rows.length) throw new Error(`test-env-sweep failed for ${failed} work item(s)`)
}

/** Mapping rules for the extension: each project's test URL, with the work items on it (ready ones first). */
export async function testEnvRules(q: Conn, projectIds: readonly string[]): Promise<MappingRule[]> {
  if (!projectIds.length) return []
  const envs = await q.select().from(projectTestEnvironments).where(inArray(projectTestEnvironments.projectId, [...projectIds]))
  if (!envs.length) return []
  const items = await q
    .select({ id: workItems.id, title: workItems.title, projectId: workItems.projectId, state: workItemTestStatus.state })
    .from(workItemTestStatus)
    .innerJoin(workItems, eq(workItems.id, workItemTestStatus.workItemId))
    .where(and(inArray(workItems.projectId, envs.map((e) => e.projectId)), eq(workItems.state, 'active')))
    .orderBy(sql`(${workItemTestStatus.state} = 'ready') desc`, desc(workItemTestStatus.readyAt), desc(workItems.createdAt))
  const rules: MappingRule[] = []
  for (const e of envs) {
    const pattern = externalUrlPattern(e.url)
    if (!pattern) continue
    const workItems: MappingWorkItem[] = items
      .filter((i) => i.projectId === e.projectId)
      .slice(0, 50)
      .map((i) => ({ id: i.id, title: i.title.slice(0, 200), state: i.state as TestState }))
    rules.push({ pattern, projectId: e.projectId, environment: 'test', production: false, source: 'app_url', build: null, workItems })
  }
  return rules
}

/**
 * The extension's rules with the test environments merged in: a test URL whose pattern is already an Application
 * URL of the same project lends that rule its work items instead of adding a second, equal rule.
 */
export function mergeTestRules(rules: MappingRule[], test: MappingRule[]): MappingRule[] {
  const out = [...rules]
  for (const t of test) {
    const at = out.findIndex((r) => r.source === 'app_url' && r.projectId === t.projectId && r.pattern === t.pattern)
    if (at >= 0) out[at] = { ...out[at]!, workItems: t.workItems }
    else out.push(t)
  }
  return out
}

const PIPELINE_ORDER: PipelineStatus[] = ['failed', 'running', 'pending', 'canceled', 'success', 'none']

/** The work item's test environment card (staff). */
export async function workItemTestEnvironment(q: Conn, item: { id: string; projectId: string }): Promise<WorkItemTestEnvironment> {
  const env = await getTestEnvironment(q, item.projectId)
  const [status] = await q.select().from(workItemTestStatus).where(eq(workItemTestStatus.workItemId, item.id))
  const pipes = await q.select({ p: mergeRequests.pipeline }).from(mergeRequests).where(eq(mergeRequests.workItemId, item.id))
  const pipeline = PIPELINE_ORDER.find((p) => pipes.some((r) => r.p === p)) ?? 'none'
  return WorkItemTestEnvironment.parse({
    url: env?.url ?? null,
    state: status?.state ?? null,
    details: status?.details ?? [],
    checkedAt: status?.checkedAt?.toISOString() ?? null,
    readyAt: status?.readyAt?.toISOString() ?? null,
    pipeline,
    defects: await foundDefects(q, item.id),
  })
}

/** The test URL to name in a tester's notification: set when the task depends on a gate of its step. */
export async function testUrlForTask(tx: Tx, workItemId: string, stepKey: string, dependsOn: readonly string[]): Promise<string | null> {
  if (!dependsOn.length) return null
  const [item] = await tx.select({ templateId: workItems.templateId, projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
  if (!item) return null
  const gates = gateKeys(await templateById(tx, item.templateId), stepKey)
  if (!dependsOn.some((k) => gates.includes(k))) return null
  return (await getTestEnvironment(tx, item.projectId))?.url ?? null
}
