import { z } from 'zod'
import { ChatPlanItem, ChatStep } from './chat-agent.js'

/**
 * Agentic steps (1.63.0, docs/design/agentic-steps-proposal.md): the AI's preparing steps work step by step, like the
 * secretary and a runner do: plan, gather with read-only tools, draft, check the draft against the step's done
 * criteria (code checks), revise, and ask a runner for heavy parts. Wave 1 (1.63.0): task drafts and discussion
 * briefs. Wave 2 (1.64.0): phase plans, agenda decks and ถาม AI on the task page. Wave 3 (1.65.0): the phase
 * coordinator's re-plan.
 */

/** The step kinds with their own switch and limits (department; a project may only lower them). */
export const STEP_KINDS = ['draft', 'brief', 'phase_plan', 'deck', 'replan'] as const
export const StepKind = z.enum(STEP_KINDS)
export type StepKind = z.infer<typeof StepKind>

/** Every kind of run in the work log: the step kinds, and ถาม AI (a switch only; it runs on the secretary's limits). */
export const STEP_RUN_KINDS = [...STEP_KINDS, 'ask', 'workspace'] as const
export const StepRunKind = z.enum(STEP_RUN_KINDS)
export type StepRunKind = z.infer<typeof StepRunKind>

export const STEP_STEPS_MIN = 1
export const STEP_STEPS_MAX = 100
export const STEP_SECONDS_MIN = 60
/** At most 30 minutes of model work per step (time spent waiting for a runner does not count). */
export const STEP_SECONDS_MAX = 1800
export const STEP_TOKENS_MIN = 20_000
export const STEP_TOKENS_MAX = 5_000_000
export const STEP_ROUNDS_MAX = 5
export const STEP_LOG_DAYS_MIN = 30
export const STEP_LOG_DAYS_MAX = 730

const steps = z.number().int().min(STEP_STEPS_MIN).max(STEP_STEPS_MAX)
const seconds = z.number().int().min(STEP_SECONDS_MIN).max(STEP_SECONDS_MAX)
const tokens = z.number().int().min(STEP_TOKENS_MIN).max(STEP_TOKENS_MAX)
const rounds = z.number().int().min(0).max(STEP_ROUNDS_MAX)

/** One step kind's switch and limits (department). */
export const StepKindSettings = z.object({
  enabled: z.boolean(),
  maxSteps: steps,
  maxSeconds: seconds,
  maxTokens: tokens,
  /** Self-check → revise rounds. */
  checkRounds: rounds,
})
export type StepKindSettings = z.infer<typeof StepKindSettings>

/** The owner's starting values (quality before cost, D5 as changed on 2026-12-08). */
export const STEP_KIND_DEFAULTS: Record<StepKind, StepKindSettings> = {
  draft: { enabled: true, maxSteps: 40, maxSeconds: 900, maxTokens: 1_000_000, checkRounds: 3 },
  brief: { enabled: true, maxSteps: 30, maxSeconds: 600, maxTokens: 800_000, checkRounds: 3 },
  phase_plan: { enabled: true, maxSteps: 30, maxSeconds: 600, maxTokens: 800_000, checkRounds: 3 },
  deck: { enabled: true, maxSteps: 20, maxSeconds: 480, maxTokens: 500_000, checkRounds: 2 },
  /** Wave 3 (1.65.0): the phase coordinator's re-plan. */
  replan: { enabled: true, maxSteps: 25, maxSeconds: 480, maxTokens: 500_000, checkRounds: 2 },
}

/** A model the loop found cannot call tools: steps take the one-call path until an admin saves the settings again. */
export const StepNoTools = z.object({ model: z.string().max(200), at: z.string() })
export type StepNoTools = z.infer<typeof StepNoTools>
/** Models remembered as unable to call tools, at most (1.91.0: a project's own deep model is one more). */
export const STEP_NO_TOOLS_MAX = 8

/** Department settings (admins raise or lower them); a stored `{}` reads as the defaults. */
export const StepAgentSettings = z.object({
  draft: StepKindSettings.default(STEP_KIND_DEFAULTS.draft),
  brief: StepKindSettings.default(STEP_KIND_DEFAULTS.brief),
  phase_plan: StepKindSettings.default(STEP_KIND_DEFAULTS.phase_plan),
  deck: StepKindSettings.default(STEP_KIND_DEFAULTS.deck),
  replan: StepKindSettings.default(STEP_KIND_DEFAULTS.replan),
  /** ถาม AI looks things up step by step (on the secretary's limits); off: one call from the task's material. */
  ask: z.boolean().default(true),
  /** Steps may hand heavy parts to a runner themselves (D8 as changed by the owner). */
  runners: z.boolean().default(true),
  /** Days a finished run keeps its work log (plan, steps, reasoning); then only its numbers are kept. */
  logDays: z.number().int().min(STEP_LOG_DAYS_MIN).max(STEP_LOG_DAYS_MAX).default(180),
  /** The latest model found unable to call tools (shown on the step settings card). */
  noTools: StepNoTools.nullable().default(null),
  /**
   * Every model found unable to call tools, with when (1.91.0 re-review R3): the department's model and the projects'
   * own deep models each keep their entry. Cleared, like `noTools`, by any save of the step settings.
   */
  noToolsModels: z.record(z.string().max(200), z.string()).default({}),
})
export type StepAgentSettings = z.infer<typeof StepAgentSettings>
export const STEP_AGENT_DEFAULTS: StepAgentSettings = StepAgentSettings.parse({})

/** What an admin saves (the detected `noTools` is cleared by any save). */
export const StepAgentSettingsInput = StepAgentSettings.omit({ noTools: true, noToolsModels: true })
export type StepAgentSettingsInput = z.infer<typeof StepAgentSettingsInput>

/** A project's own values (its PM): each null = the department's; it may only turn off or lower. */
export const ProjectStepKind = z.object({
  enabled: z.boolean().nullable().default(null),
  maxSteps: steps.nullable().default(null),
  maxSeconds: seconds.nullable().default(null),
  maxTokens: tokens.nullable().default(null),
  checkRounds: rounds.nullable().default(null),
})
export type ProjectStepKind = z.infer<typeof ProjectStepKind>
const PROJECT_KIND_EMPTY: ProjectStepKind = { enabled: null, maxSteps: null, maxSeconds: null, maxTokens: null, checkRounds: null }

export const ProjectStepAgent = z.object({
  draft: ProjectStepKind.default(PROJECT_KIND_EMPTY),
  brief: ProjectStepKind.default(PROJECT_KIND_EMPTY),
  phase_plan: ProjectStepKind.default(PROJECT_KIND_EMPTY),
  deck: ProjectStepKind.default(PROJECT_KIND_EMPTY),
  replan: ProjectStepKind.default(PROJECT_KIND_EMPTY),
  ask: z.boolean().nullable().default(null),
  runners: z.boolean().nullable().default(null),
})
export type ProjectStepAgent = z.infer<typeof ProjectStepAgent>
export const PROJECT_STEP_AGENT_EMPTY: ProjectStepAgent = ProjectStepAgent.parse({})

/** What a project may not set: turning a step or runners on that the department has off, or a limit above it. */
export function projectStepAgentIssue(dept: StepAgentSettings, p: ProjectStepAgent): string | null {
  for (const kind of STEP_KINDS) {
    const d = dept[kind]
    const v = p[kind]
    if (v.enabled === true && !d.enabled) return 'above_department_limit'
    if ((v.maxSteps ?? 0) > d.maxSteps || (v.maxSeconds ?? 0) > d.maxSeconds || (v.maxTokens ?? 0) > d.maxTokens || (v.checkRounds ?? 0) > d.checkRounds) {
      return 'above_department_limit'
    }
  }
  if (p.runners === true && !dept.runners) return 'above_department_limit'
  if (p.ask === true && !dept.ask) return 'above_department_limit'
  return null
}

/** The switch and limits a step of `kind` runs under in a project: the project's values, never above the department's. */
export function effectiveStepKind(dept: StepAgentSettings, kind: StepKind, project?: ProjectStepAgent | null): StepKindSettings & { runners: boolean } {
  const d = dept[kind]
  const p = project?.[kind] ?? PROJECT_KIND_EMPTY
  return {
    enabled: d.enabled && p.enabled !== false,
    maxSteps: Math.min(d.maxSteps, p.maxSteps ?? d.maxSteps),
    maxSeconds: Math.min(d.maxSeconds, p.maxSeconds ?? d.maxSeconds),
    maxTokens: Math.min(d.maxTokens, p.maxTokens ?? d.maxTokens),
    checkRounds: Math.min(d.checkRounds, p.checkRounds ?? d.checkRounds),
    runners: dept.runners && project?.runners !== false,
  }
}

/** Is ถาม AI a loop in this project? (The department's switch, which a project may only turn off.) */
export function effectiveStepAsk(dept: StepAgentSettings, project?: ProjectStepAgent | null): boolean {
  return dept.ask && project?.ask !== false
}

/** Where a step run is now. `fell_back`: it took the one-call path (`fallback` says why). */
export const StepRunState = z.enum(['running', 'waiting_runner', 'done', 'failed', 'fell_back', 'cancelled'])
export type StepRunState = z.infer<typeof StepRunState>

/** Why a step took the one-call path instead of the loop. */
export const StepFallback = z.enum(['switched_off', 'budget_low', 'no_tools', 'provider_quirk', 'loop_failed'])
export type StepFallback = z.infer<typeof StepFallback>

/** The one question a step may ask (D3): it still drafts, with an assumption. */
export const StepQuestion = z.object({ text: z.string().max(500), choices: z.array(z.string().max(200)).max(4).default([]) })
export type StepQuestion = z.infer<typeof StepQuestion>

export const StepRunStats = z.object({
  steps: z.number().int(),
  toolCalls: z.number().int(),
  rounds: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  /** Model time; waiting for a runner is not counted. */
  ms: z.number().int(),
  model: z.string().nullable(),
  /** Why the loop ended: answered, or a limit (`step_limit`, `time_limit`, …). */
  stop: z.string().nullable(),
})
export type StepRunStats = z.infer<typeof StepRunStats>

/** A step run as the portal shows it (the work log). `trimmed`: older than the retention, only the numbers are kept. */
export const StepRunView = z.object({
  id: z.string().uuid(),
  kind: StepRunKind,
  state: StepRunState,
  fallback: StepFallback.nullable(),
  plan: z.array(ChatPlanItem),
  steps: z.array(ChatStep),
  reasoning: z.string().nullable(),
  question: StepQuestion.nullable(),
  /** The self-check problems left when the draft was handed in (none when it passed). */
  check: z.array(z.string()),
  /** What the step could not finish (a limit, a runner that could not help). */
  unfinished: z.array(z.string()),
  stats: StepRunStats,
  /** The runner task the step is waiting for, or asked earlier. */
  runnerTaskIds: z.array(z.string().uuid()),
  waitingFor: z.string().uuid().nullable(),
  trimmed: z.boolean(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
})
export type StepRunView = z.infer<typeof StepRunView>

/** Payload of the live-only `ai_step.progress` event (to staff who can see the project; the department's for none). */
export const StepProgress = z.object({
  runId: z.string().uuid(),
  kind: StepRunKind,
  taskId: z.string().uuid().nullable(),
  discussionId: z.string().uuid().nullable(),
  /** A phase plan's work item (1.64.0). */
  workItemId: z.string().uuid().nullable().default(null),
  /** An agenda deck's agenda item (1.64.0). */
  agendaItemId: z.string().uuid().nullable().default(null),
  state: StepRunState,
  phase: z.enum(['thinking', 'working', 'writing', 'checking', 'waiting', 'done']),
  plan: z.array(ChatPlanItem),
  steps: z.array(ChatStep),
  reasoning: z.string().nullable(),
  startedAt: z.string(),
})
export type StepProgress = z.infer<typeof StepProgress>
