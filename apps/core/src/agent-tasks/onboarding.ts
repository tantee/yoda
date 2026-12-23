import { AGENT_PRESETS, LIVE_AGENT_TASK_STATES, type Me } from '@yoda/shared'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { agentTasks, knowledgeOnboardings, projectRepos, projects } from '../db/schema.js'
import { lockProject } from '../projects/access.js'
import { canSeeProject } from '../work/queries.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { minutesUse, overBudget } from './budget.js'

export const ONBOARDING_PRESET = 'codebase-onboarding' as const
const PRESET = AGENT_PRESETS[ONBOARDING_PRESET]
/** A task reads at most this many repositories; later repositories are queued by their own task. */
const MAX_REPOS = 10

/** What an onboarding task asks, and the bounds it says out loud to the agent (repo list comes from the task). */
export const ONBOARDING_GOAL =
  "Read the linked repositories of this project (read-only) and draft knowledge for the team: what the system is, architecture and modules, key flows, APIs and data, conventions, build and test commands, configuration quirks and important do/don't rules. Cite repository, path and commit; never copy secrets, credentials, .env values or personal/patient data."

export type OnboardingTrigger = 'auto' | 'manual'

/** Repos a submitted or accepted onboarding task has already initialized for the branch it was queued on. */
async function coveredRepos(tx: Tx, projectId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ repoId: knowledgeOnboardings.repoId, branch: knowledgeOnboardings.branch })
    .from(knowledgeOnboardings)
    .innerJoin(agentTasks, eq(agentTasks.id, knowledgeOnboardings.agentTaskId))
    .where(
      and(
        eq(knowledgeOnboardings.projectId, projectId),
        inArray(agentTasks.state, ['submitted', 'accepted']),
      ),
    )
  return new Set(rows.map((r) => `${r.repoId}:${r.branch}`))
}

/**
 * Queues (or extends) the one live codebase-onboarding task of a project: at most one queued/running task per
 * project. Automatic calls (`trigger: 'auto'`, no `me`) skip archived/no-AI projects, projects over their runner
 * minutes, projects with no repositories, repositories and default branches already initialized, and any project
 * with a live onboarding task; a queued task is extended with newly linked repositories. A manual call (`me`) is a
 * person's re-run: it keeps the same live-task coalescing, otherwise starts over every linked repository (a new
 * attempt after a failure or after big changes). Returns the task id, or null when an automatic call has nothing
 * to do. Records `agent_task.created` with the origin (`schedule` for automatic, `person` for manual).
 */
export async function queueCodebaseOnboarding(
  deps: WorkDeps,
  projectId: string,
  opts: { me?: Me; trigger?: OnboardingTrigger } = {},
): Promise<string | null> {
  const me = opts.me ?? null
  const manual = me !== null
  return runWork(deps, manual ? { id: me.id, kind: 'person' } : { id: null, kind: 'system' }, async (ctx) => {
    const { tx } = ctx
    await lockProject(tx, projectId, 'exclusive')
    const [p] = await tx.select({ status: projects.status, noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
    if (!p) {
      // An automatic job for a project deleted while queued is a no-op.
      if (!manual) return null
      throw notFound()
    }
    if (manual && !(await canSeeProject(tx, me, projectId))) throw notFound()
    if (p.status !== 'active' || p.noAi) {
      if (!manual) return null
      throw invalidState(p.noAi ? 'no_ai' : 'project_archived')
    }
    const linked = await tx
      .select({ id: projectRepos.id, defaultBranch: projectRepos.defaultBranch })
      .from(projectRepos)
      .where(eq(projectRepos.projectId, projectId))
      .orderBy(asc(projectRepos.pathWithNamespace), asc(projectRepos.id))
    if (!linked.length) {
      if (!manual) return null
      throw invalidState('repo_not_linked')
    }

    const live = (
      await tx
        .select()
        .from(agentTasks)
        .where(
          and(
            eq(agentTasks.projectId, projectId),
            eq(agentTasks.presetKey, ONBOARDING_PRESET),
            inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES]),
          ),
        )
        .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
        .limit(1)
    )[0]
    if (live) {
      // A queued task has not been claimed yet, so it can safely take a repository linked meanwhile. A running
      // task keeps its scope; its submit queues this job again for the repositories it did not cover.
      if (live.state === 'queued') {
        const liveIds = new Set(live.repoIds)
        const kept = linked.filter((r) => liveIds.has(r.id))
        const missing = linked.filter((r) => !liveIds.has(r.id))
        const added = missing.slice(0, Math.max(0, MAX_REPOS - kept.length))
        if (added.length) {
          await tx
            .update(agentTasks)
            .set({ repoIds: [...kept, ...added].map((r) => r.id), updatedAt: sql`now()` })
            .where(eq(agentTasks.id, live.id))
          await tx
            .insert(knowledgeOnboardings)
            .values(added.map((r) => ({ projectId, repoId: r.id, branch: r.defaultBranch ?? '', agentTaskId: live.id })))
            .onConflictDoNothing()
        } else if (kept.length !== live.repoIds.length) {
          // The task's repositories lost one that was unlinked meanwhile: keep only the linked ones.
          await tx
            .update(agentTasks)
            .set({ repoIds: kept.map((r) => r.id), updatedAt: sql`now()` })
            .where(eq(agentTasks.id, live.id))
        }
      }
      return live.id
    }

    if (overBudget(await minutesUse(tx, projectId))) {
      if (!manual) return null
      throw invalidState('budget_exceeded')
    }
    const covered = manual ? new Set<string>() : await coveredRepos(tx, projectId)
    const targets = linked.filter((r) => !covered.has(`${r.id}:${r.defaultBranch ?? ''}`)).slice(0, MAX_REPOS)
    if (!targets.length) {
      if (!manual) return null
      // Manual re-run with an empty target set can only happen if no repo is linked (handled above).
      return null
    }
    const [row] = await tx
      .insert(agentTasks)
      .values({
        projectId,
        workItemId: null,
        taskId: null,
        presetKey: ONBOARDING_PRESET,
        goal: ONBOARDING_GOAL,
        repoIds: targets.map((r) => r.id),
        outputs: PRESET.outputs,
        exec: PRESET.exec,
        // The onboarding agent reads the code only: no outside web lookups of internal names or code.
        web: PRESET.web ?? false,
        timeoutMinutes: PRESET.timeoutMinutes,
        maxCostUsd: PRESET.maxCostUsd.toFixed(2),
        createdBy: manual ? me.id : null,
        origin: manual ? 'person' : 'schedule',
        route: 'runner',
        state: 'queued',
      })
      .returning({ id: agentTasks.id })
    if (!row) throw new Error('agent task insert returned no row')
    await tx.insert(knowledgeOnboardings).values(
      targets.map((r) => ({ projectId, repoId: r.id, branch: r.defaultBranch ?? '', agentTaskId: row.id })),
    )
    await recordEvent(ctx, {
      type: 'agent_task.created',
      projectId,
      workItemId: null,
      taskId: null,
      payload: {
        agentTaskId: row.id,
        presetKey: ONBOARDING_PRESET,
        origin: manual ? 'person' : 'schedule',
        route: 'runner',
        repos: targets.length,
        repoIds: targets.map((r) => r.id),
        trigger: manual ? 'manual' : (opts.trigger ?? 'auto'),
        ...(manual ? { rerun: true } : { automatic: true }),
      },
    })
    return row.id
  })
}
