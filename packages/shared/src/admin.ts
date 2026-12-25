import { CHAT_AGENT_DEFAULTS, ChatAgentSettings } from './chat-agent.js'
import { STEP_AGENT_DEFAULTS, StepAgentSettings, StepAgentSettingsInput } from './step-agent.js'
import { z } from 'zod'
import { AiUsage } from './knowledge.js'
import { AiBudgetUsd, RUNNER_MINUTES_PROJECT_DEFAULT, RunnerMinutesBudget } from './projects.js'

/**
 * Department-wide settings on the admin AI page: the AI budget (project-less AI calls are billed to it, null = no
 * limit) and the cosmetic fun-mode switch (docs/design/jedi-touch.md).
 */
export const DepartmentAiSettings = z.object({
  aiBudgetUsd: z.number().nullable(),
  funMode: z.boolean(),
  /** Badges and streaks on each person's own progress panel (task views D10): off by default. */
  badges: z.boolean().default(false),
  usage: AiUsage,
  /** Runner minutes a month for agent tasks across the department (D10, null = no limit), and this month's use. */
  runnerMinutesBudget: z.number().int().nullable().default(null),
  runnerMinutes: z.number().int().default(0),
  /** 1.122.3: runner minutes a month for each project that has no limit of its own. */
  projectRunnerMinutes: z.number().int().default(RUNNER_MINUTES_PROJECT_DEFAULT),
  /** The secretary's agentic limits per reply (1.41.0). */
  chatAgent: ChatAgentSettings.default(CHAT_AGENT_DEFAULTS),
  /** Agentic steps (1.63.0): per step kind on / off and limits, runner delegation, work log retention. */
  stepAgent: StepAgentSettings.default(STEP_AGENT_DEFAULTS),
})
export type DepartmentAiSettings = z.infer<typeof DepartmentAiSettings>

/** Change either setting; at least one must be given. */
export const DepartmentAiSettingsPatch = z
  .object({
    aiBudgetUsd: AiBudgetUsd.nullable().optional(),
    funMode: z.boolean().optional(),
    badges: z.boolean().optional(),
    runnerMinutesBudget: RunnerMinutesBudget.nullable().optional(),
    projectRunnerMinutes: RunnerMinutesBudget.optional(),
    chatAgent: ChatAgentSettings.optional(),
    stepAgent: StepAgentSettingsInput.optional(),
  })
  .refine((p) => p.aiBudgetUsd !== undefined || p.funMode !== undefined || p.badges !== undefined || p.runnerMinutesBudget !== undefined || p.projectRunnerMinutes !== undefined || p.chatAgent !== undefined || p.stepAgent !== undefined, {
    message: 'empty_patch',
  })
export type DepartmentAiSettingsPatch = z.infer<typeof DepartmentAiSettingsPatch>

/** Read-only look-and-feel settings for every signed-in user's portal shell (`GET /ui-config`). */
/** `staffModule`: บุคลากรและสมรรถนะ is on (the staff directory, docs/design/staff-management-proposal.md). */
export const UiConfig = z.object({ funMode: z.boolean(), staffModule: z.boolean().default(false) })
export type UiConfig = z.infer<typeof UiConfig>

/**
 * What the portal needs before anyone signs in (`GET /public-config`, no auth; installer proposal §5.6): where to
 * sign in (derived from the one OIDC issuer setting; null until sign-in is configured), the organisation lines,
 * links, fun mode and whether setup is still required. Never anything secret.
 */
export const PublicConfig = z.object({
  oidc: z.object({ url: z.string(), realm: z.string(), clientId: z.string() }).nullable(),
  org: z.object({
    name: z.string().nullable(),
    nameEn: z.string().nullable(),
    line: z.string().nullable(),
    defaultLocale: z.enum(['th', 'en']),
  }),
  runnerDocsUrl: z.string().nullable(),
  line: z.object({ addFriendUrl: z.string().nullable() }),
  funMode: z.boolean(),
  setup: z.enum(['required', 'done']),
  /** The master key is wrong or missing while secrets are stored (the /recovery route, Task 7). */
  recovery: z.boolean(),
  /** `yoda-admin recovery on` (7.4): the portal shows only /recovery and the portal API answers 503 `recovery_mode`. */
  recoveryForced: z.boolean().default(false),
  version: z.string(),
  /** Yoda Reporter: whether `/extension/*` answers, and the API version it speaks. */
  extension: z
    .object({
      enabled: z.boolean(),
      apiVersion: z.number().int(),
      /** Days defect media and logs are kept after their item closes (0: kept), for the Yoda Tester page. */
      mediaRetentionDays: z.number().int().optional(),
      logRetentionDays: z.number().int().optional(),
      /** The address testers paste into the extension (`org.publicUrl`). */
      publicUrl: z.string().optional(),
      /** The extension's store listings an admin set (`extension.chromeStoreUrl` / `edgeStoreUrl`), for "Install". */
      chromeStoreUrl: z.string().nullable().optional(),
      edgeStoreUrl: z.string().nullable().optional(),
    })
    .optional(),
})
export type PublicConfig = z.infer<typeof PublicConfig>
