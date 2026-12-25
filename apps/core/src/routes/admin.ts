import { DepartmentAiSettings, DepartmentAiSettingsPatch, RUNNER_MINUTES_PROJECT_DEFAULT, UiConfig } from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { HttpError, requireAdmin, requireSignedIn, requireStaff } from '../auth/plugin.js'
import { departmentMonthUsage } from '../ai/gateway.js'
import { departmentMinutesBudget, monthMinutes, projectMinutesDefault } from '../agent-tasks/budget.js'
import type { Db } from '../db/client.js'
import { departmentSettings } from '../db/schema.js'
import { chatAgentLimits } from '../secretary/agentic.js'
import { departmentStepAgent } from '../ai/steps.js'
import { badgesOn } from '../motivation/stats.js'
import { staffModuleOn } from '../staff/service.js'
import { actorOf } from './admin-settings.js'

export async function funMode(db: Db): Promise<boolean> {
  const [row] = await db.select({ funMode: departmentSettings.funMode }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return row?.funMode ?? true
}

async function aiSettings(db: Db): Promise<DepartmentAiSettings> {
  const [usage, fun, badges, runnerMinutesBudget, runnerMinutes, projectRunnerMinutes, chatAgent, stepAgent] = await Promise.all([
    departmentMonthUsage(db),
    funMode(db),
    badgesOn(db),
    departmentMinutesBudget(db),
    monthMinutes(db, null),
    projectMinutesDefault(db),
    chatAgentLimits(db, null),
    departmentStepAgent(db),
  ])
  return DepartmentAiSettings.parse({ aiBudgetUsd: usage.budgetUsd, funMode: fun, badges, usage, runnerMinutesBudget, runnerMinutes, projectRunnerMinutes, chatAgent, stepAgent })
}

export function adminRoutes(app: FastifyInstance): void {
  app.get('/admin/ai-settings', async (request) => {
    requireAdmin(request)
    return aiSettings(app.deps.db)
  })

  app.patch('/admin/ai-settings', async (request) => {
    requireAdmin(request)
    const body = DepartmentAiSettingsPatch.parse(request.body)
    const values = {
      ...(body.aiBudgetUsd !== undefined && { aiBudgetUsd: body.aiBudgetUsd === null ? null : body.aiBudgetUsd.toFixed(2) }),
      ...(body.funMode !== undefined && { funMode: body.funMode }),
      ...(body.badges !== undefined && { badges: body.badges }),
      ...(body.runnerMinutesBudget !== undefined && { runnerMinutesBudget: body.runnerMinutesBudget }),
      ...(body.projectRunnerMinutes !== undefined && { projectRunnerMinutes: body.projectRunnerMinutes }),
      ...(body.chatAgent !== undefined && { chatAgent: body.chatAgent }),
      // Saving the step settings also clears a remembered "this model cannot call tools" (the loop tries it again).
      ...(body.stepAgent !== undefined && { stepAgent: { ...body.stepAgent, noTools: null, noToolsModels: {} } }),
      updatedBy: request.me.id,
      updatedAt: sql`now()`,
    }
    // Upsert: the migration seeds the row, but never fail if it is missing.
    const minutes = body.runnerMinutesBudget !== undefined || body.projectRunnerMinutes !== undefined
    // The runner minutes are audited with the old and the new number (1.122.3): no audit store, no change.
    const settings = app.deps.settings
    if (minutes && !settings) throw new HttpError(503, { error: 'settings_unavailable' })
    await app.deps.db.transaction(async (tx) => {
      const [old] = minutes ? await tx.select({ total: departmentSettings.runnerMinutesBudget, each: departmentSettings.projectRunnerMinutes }).from(departmentSettings).where(eq(departmentSettings.id, 1)).for('update') : []
      await tx.insert(departmentSettings).values({ id: 1, ...values }).onConflictDoUpdate({ target: departmentSettings.id, set: values })
      const audit = (action: string, from: number | null, to: number | null) =>
        from === to ? undefined : settings!.audit({ action, actor: actorOf(request), key: 'department', newValue: { from, to }, result: 'ok' }, tx)
      if (body.runnerMinutesBudget !== undefined) await audit('department.runner_minutes', old?.total ?? null, body.runnerMinutesBudget)
      if (body.projectRunnerMinutes !== undefined) await audit('department.project_runner_minutes', old?.each ?? RUNNER_MINUTES_PROJECT_DEFAULT, body.projectRunnerMinutes)
    })
    // The built-in Keycloak's sign-in page follows the switch (realm attribute yoda.funMode, keycloak/sync.ts).
    if (body.funMode !== undefined) app.deps.keycloak?.kick()
    return aiSettings(app.deps.db)
  })

  // The secretary's department limits (1.41.0): staff read them (a PM sets a project's within them).
  app.get('/chat-agent/department', async (request) => {
    requireStaff(request)
    return chatAgentLimits(app.deps.db, null)
  })

  // Cosmetic shell settings, read-only for every signed-in user (requesters too).
  app.get('/ui-config', async (request) => {
    requireSignedIn(request)
    const [fun, staffModule] = await Promise.all([funMode(app.deps.db), staffModuleOn(app.deps.db)])
    return UiConfig.parse({ funMode: fun, staffModule })
  })
}
