import { ProjectChatAgent } from './chat-agent.js'
import { PROJECT_STEP_AGENT_EMPTY, ProjectStepAgent } from './step-agent.js'
import { z } from 'zod'
import { InfraAiDetail } from './infra.js'
import { WebDomainList } from './web.js'
import { ProjectLanguage } from './language.js'
import { AI_MODEL_SPEC_RE } from './settings/registry.js'
import { UnitRef } from './owner-units.js'

/**
 * Project roles. `OPS` runs infrastructure (infra changes, incidents); `OWNER` is the owner of a system or its data,
 * who approves access and data requests (workflow library D11).
 */
export const ProjectRole = z.enum(['PM', 'BA', 'SA', 'DEV', 'QC', 'OPS', 'OWNER'])
export type ProjectRole = z.infer<typeof ProjectRole>

/**
 * A project's kind: an ordinary `project`, or the department's built-in shared space (`shared`, "งานส่วนกลาง" /
 * "Shared work", 1.43.0) for work that belongs to no project. There is exactly one shared space; it is never archived
 * or deleted, every staff member belongs to it, and its PMs ("ผู้ดูแลงานส่วนกลาง") take its intake and triage.
 */
export const ProjectKind = z.enum(['project', 'shared'])
export type ProjectKind = z.infer<typeof ProjectKind>

/** The shared space's names (its stored name is the Thai one; the UI shows the one for the language). */
export const SHARED_SPACE_NAME = { th: 'งานส่วนกลาง', en: 'Shared work' } as const
/** The shared space's PM role, in the UI: "ผู้ดูแลงานส่วนกลาง" / "Shared work coordinator". */
export const SHARED_SPACE_COORDINATOR = { th: 'ผู้ดูแลงานส่วนกลาง', en: 'Shared work coordinator' } as const

/**
 * Roles a member may hold: the project roles, plus `MEMBER` (the shared space only): a staff member with no role
 * there, who can see it and create work items but is never picked for a role's task automatically.
 */
export const MemberRole = z.enum([...ProjectRole.options, 'MEMBER'])
export type MemberRole = z.infer<typeof MemberRole>

const workflowKey = z.string().regex(/^[a-z0-9-]+$/).max(60)

/**
 * A project's workflow choices: built-in workflows it does not offer (`disabled`) and the workflow a request type
 * starts with when nobody chose (`defaults`, by request type; absent types use the workflow that serves the type).
 */
export const ProjectWorkflowSettings = z.object({
  disabled: z.array(workflowKey).max(50).default([]),
  defaults: z.record(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), workflowKey).default({}),
})
export type ProjectWorkflowSettings = z.infer<typeof ProjectWorkflowSettings>

/** Runner minutes a month (D10): whole minutes, at most a month's worth of one runner (31 days are 44 640 minutes). */
export const RUNNER_MINUTES_MAX = 45_000
export const RunnerMinutesBudget = z.number().int().min(0).max(RUNNER_MINUTES_MAX)
/** The department's limit for a project that has none of its own, until an admin changes it (1.122.3; 600 before). */
export const RUNNER_MINUTES_PROJECT_DEFAULT = 3000
/** `default`: the project follows the department's; `own`: its own number; `none`: an admin set no limit. */
export const RunnerMinutesSource = z.enum(['default', 'own', 'none'])
export type RunnerMinutesSource = z.infer<typeof RunnerMinutesSource>

/** Minutes used this month against a limit (null = no limit). `near`: 80% or more; `used_up`: no agent run starts or goes on. */
export const RunnerMinutesLevel = z.enum(['ok', 'near', 'used_up'])
export type RunnerMinutesLevel = z.infer<typeof RunnerMinutesLevel>

/** `GET /projects/:id/runner-minutes` (1.122.3): both limits apply; the one reached first stops agent tasks. */
export const RunnerMinutesUse = z.object({
  projectId: z.string().uuid(),
  used: z.number().int(),
  limit: z.number().int().nullable(),
  source: RunnerMinutesSource,
  level: RunnerMinutesLevel,
  /** The total across all projects: to admins, and to others only when it is near or used up; null otherwise. */
  department: z.object({ used: z.number().int(), limit: z.number().int().nullable(), level: RunnerMinutesLevel }).nullable(),
  /** The caller may change the limits (an admin). */
  canChange: z.boolean(),
})
export type RunnerMinutesUse = z.infer<typeof RunnerMinutesUse>

/**
 * `projects.triage`: request triage for the project (docs/design/request-triage.md, 1.90.0; D1: on by default). With
 * it on, every source files a request (คำขอ) and nothing becomes a work item until it is triaged; off keeps the
 * earlier behaviour (create_work_item proposals, direct creation). Later phases add SLAs and categories here.
 */
export const ProjectTriage = z.object({
  enabled: z.boolean().default(true),
  /**
   * Phase B (1.111.0, §5): request categories (request types) the PM always reviews: in an auto-assign project a request
   * of one of them never skips triage (`triage_category`).
   */
  alwaysReview: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)).max(30).default([]),
  /**
   * Phase B (§5): at most this many work items may wait in their first step before a request stops skipping triage
   * (`triage_capacity`); null: no limit.
   */
  maxWaiting: z.number().int().min(0).max(1000).nullable().default(null),
  /**
   * 1.117.2: a confirmed request may become work without a triager accepting it: a PM's or admin's own, and, in an
   * auto-assign project, one that passes every skip rule. Off by default: everything waits in the inbox.
   */
  autoAccept: z.boolean().default(false),
  /** D7: an incident the person confirmed starts at once (its PMs are told). Off: it waits in the inbox too. */
  incidentsAtOnce: z.boolean().default(true),
})
export type ProjectTriage = z.infer<typeof ProjectTriage>
/** A change to `projects.triage`: only the fields sent change (MembersTab sends `enabled` alone). */
export const ProjectTriagePatch = z
  .object({
    enabled: z.boolean(),
    alwaysReview: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)).max(30),
    maxWaiting: z.number().int().min(0).max(1000).nullable(),
    autoAccept: z.boolean(),
    incidentsAtOnce: z.boolean(),
  })
  .partial()
export type ProjectTriagePatch = z.infer<typeof ProjectTriagePatch>

export const Project = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  /** `shared`: the department's shared space (งานส่วนกลาง); listed first, never archived or deleted. */
  kind: ProjectKind.default('project'),
  status: z.enum(['active', 'archived']),
  /** When the project was archived (status `archived`); null while active. */
  archivedAt: z.string().nullable().default(null),
  noAi: z.boolean(),
  autonomy: z.enum(['propose', 'auto-assign']),
  aiBudgetUsd: z.number().nullable(),
  /**
   * The project's own model for the deep role (1.91.0), `provider:model`; null = the department's deep model (or the
   * drafting model when none is set). Admins only, like the AI budget.
   */
  aiModelDeep: z.string().nullable().default(null),
  /**
   * May the AI complete the intake step from a summary the requester confirmed in the chat? null follows the
   * default: on for `auto-assign` projects. `propose` projects never skip intake (the PM confirms it).
   */
  aiIntake: z.boolean().nullable().default(null),
  /** Request triage (1.90.0): requests wait in the project's inbox until triaged. */
  triage: ProjectTriage.default({}),
  /** May the project's AI (secretary, agent tasks) search the web and read pages (D6)? On by default. */
  webEnabled: z.boolean().default(true),
  /** 1.84.0: the project's working, team and commit language; each null or missing = the department's. */
  language: ProjectLanguage.default({}),
  /** Domains never fetched for this project, on top of the department's list. */
  webBlockedDomains: z.array(z.string()).default([]),
  /** When set, only these domains are fetched for this project (and search results outside them dropped). */
  webAllowedDomains: z.array(z.string()).default([]),
  /** Days after which confirmed knowledge is due for review (D7, default 90). */
  knowledgeReviewDays: z.number().int().default(90),
  /** Scheduled knowledge refresh by a runner agent (D7): null follows the default, on for `auto-assign` projects. */
  knowledgeRefresh: z.boolean().nullable().default(null),
  /** Large projects D3 (`release` mode): a release cuts `release/<x.y>` from the default branch when it is frozen. */
  releaseBranches: z.boolean().default(false),
  /** Monthly runner minutes for agent tasks (D10), as they apply now; null = no limit. */
  runnerMinutesBudget: z.number().int().nullable().default(RUNNER_MINUTES_PROJECT_DEFAULT),
  /** 1.122.3: where that limit comes from: the department's default, the project's own number, or set to no limit. */
  runnerMinutesSource: RunnerMinutesSource.default('default'),
  /** The department's default for projects, in minutes a month. */
  runnerMinutesDefault: z.number().int().default(RUNNER_MINUTES_PROJECT_DEFAULT),
  /** May agent tasks run commands (tests, scripts) on the runner (D5)? On by default; the ceiling for every preset (D3). */
  agentExec: z.boolean().default(true),
  /** 1.82.0: runner agents of code tasks run in Claude Code auto mode where the runner supports it (Yoda's hard rules first). */
  runnerAutoMode: z.boolean().default(true),
  /**
   * Linked repositories agent tasks may write (phase 5, §6.1): a `yoda/agent-*` branch and a merge request, never the
   * default branch. Set by the PM or an admin; none by default.
   */
  agentWriteRepoIds: z.array(z.string().uuid()).default([]),
  /** How much of the project's infrastructure its AI sees (infra assets D6): full, or summary (aliases, no addresses). */
  infraAiDetail: InfraAiDetail.default('full'),
  /** Other names people use for the project's system (the chat matches requests against them); PM or admin. */
  aliases: z.array(z.string()).default([]),
  /**
   * The project's systems are used in patient care (workflow library D5): every workflow that changes code must
   * keep the `clinical` floor (QC release approval held by blocking defects). Off by default.
   */
  clinical: z.boolean().default(false),
  /** Which workflows the project uses and its default per request type (workflow library §6.1). */
  workflowSettings: ProjectWorkflowSettings.default({ disabled: [], defaults: {} }),
  /** The secretary's limits for the project (1.41.0, its PM): each null = the department's, never above it. */
  chatAgent: ProjectChatAgent.default({ maxSteps: null, maxSeconds: null, maxTokens: null, reasoning: null }),
  /** Agentic steps for the project (1.63.0, its PM): each null = the department's; only off or lower. */
  stepAgent: ProjectStepAgent.default(PROJECT_STEP_AGENT_EMPTY),
  /** 1.108.0: the unit that owns the project (`org_units`); null = not set yet (its PMs and admins see a hint). */
  ownerUnitId: z.string().uuid().nullable().default(null),
  createdAt: z.string(),
})
export type Project = z.infer<typeof Project>

/** Whether due knowledge is refreshed on a schedule: on in `auto-assign` projects unless turned off, opt-in in `propose`. */
export function knowledgeRefreshOn(p: { autonomy: string; knowledgeRefresh: boolean | null; noAi?: boolean }): boolean {
  if (p.noAi) return false
  return p.knowledgeRefresh ?? p.autonomy === 'auto-assign'
}


/** Whether the AI may complete intake in this project: `auto-assign` only, on unless turned off. */
export function aiIntakeOn(p: { autonomy: string; aiIntake: boolean | null }): boolean {
  return p.autonomy === 'auto-assign' && p.aiIntake !== false
}

/** `GET /projects` row: the project plus what the projects list shows (PM names, member count, last event). */
export const ProjectListItem = Project.extend({
  pmNames: z.array(z.string()),
  memberCount: z.number().int(),
  /** Time of the project's newest event; null when it has none. */
  lastActivityAt: z.string().nullable(),
  /** 1.108.0: the owning unit, for the chip (a closed unit is still named). */
  ownerUnit: UnitRef.nullable().default(null),
  /** 1.113.4: the reader may change the project's settings (an admin or one of its PMs): the list offers "set the unit". */
  canManage: z.boolean().default(false),
})
export type ProjectListItem = z.infer<typeof ProjectListItem>

export const ProjectCreate = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  /** 1.108.0: the owning unit; left out = the creator's staff unit (none when they have none), null = none. */
  ownerUnitId: z.string().uuid().nullable().optional(),
})
export type ProjectCreate = z.infer<typeof ProjectCreate>

export const ProjectMember = z.object({
  personId: z.string().uuid(),
  displayName: z.string(),
  roles: z.array(MemberRole).min(1),
  /**
   * `GET /projects/:id` only: the member's outstanding staff tasks across all projects (assigned open or in
   * progress, plus proposed to them), for the assign picker. Absent in other responses.
   */
  openTasks: z.number().int().optional(),
})
export type ProjectMember = z.infer<typeof ProjectMember>

export const ProjectDetail = Project.extend({ members: z.array(ProjectMember), ownerUnit: UnitRef.nullable().default(null) })
export type ProjectDetail = z.infer<typeof ProjectDetail>

export const MemberRolesPut = z.object({ roles: z.array(MemberRole).min(1) })
export type MemberRolesPut = z.infer<typeof MemberRolesPut>

/** A project's deep model (1.91.0): `provider:model`, the provider one in System settings → AI. */
export const ProjectAiModel = z.string().trim().max(200).regex(AI_MODEL_SPEC_RE, 'must be provider:model, e.g. anthropic:claude-opus-5-5')

/** An AI budget in USD: fits numeric(12,2) exactly (whole cents, at most 9 999 999 999.99). */
export const AiBudgetUsd = z.number().min(0).max(9_999_999_999.99).multipleOf(0.01)

/** Project aliases: short names, abbreviations, old names (at most 20, each up to 60 characters, no duplicates). */
export const ProjectAliases = z
  .array(z.string().trim().min(1).max(60))
  .max(20)
  .transform((xs) => [...new Map(xs.map((x) => [x.toLowerCase(), x])).values()])

export const ProjectPatch = z
  .object({
    autonomy: z.enum(['propose', 'auto-assign']),
    noAi: z.boolean(),
    aiBudgetUsd: AiBudgetUsd.nullable(),
    aiModelDeep: ProjectAiModel.nullable(),
    aiIntake: z.boolean().nullable(),
    triage: ProjectTriagePatch,
    webEnabled: z.boolean(),
    language: ProjectLanguage,
    webBlockedDomains: WebDomainList,
    webAllowedDomains: WebDomainList,
    knowledgeReviewDays: z.number().int().min(7).max(730),
    knowledgeRefresh: z.boolean().nullable(),
    /** The project's own limit, null for no limit, or `default` to follow the department's (admins). */
    runnerMinutesBudget: z.union([RunnerMinutesBudget, z.literal('default')]).nullable(),
    agentExec: z.boolean(),
    runnerAutoMode: z.boolean(),
    agentWriteRepoIds: z.array(z.string().uuid()).max(20),
    infraAiDetail: InfraAiDetail,
    aliases: ProjectAliases,
    clinical: z.boolean(),
    workflowSettings: ProjectWorkflowSettings,
    chatAgent: ProjectChatAgent,
    stepAgent: ProjectStepAgent,
    releaseBranches: z.boolean(),
    /** 1.108.0: the owning unit (a PM or an admin); an open unit, or null to clear it. */
    ownerUnitId: z.string().uuid().nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type ProjectPatch = z.infer<typeof ProjectPatch>

/**
 * `POST /projects/:id/move-items`: move work items of the shared space to a real project (1.43.0): an existing one
 * (`projectId`), or a new one an administrator creates from them (`newProject`). History, files, knowledge links and
 * agent tasks go with each item; its workflow must be offered by the target and keep the target's floors.
 */
export const MoveWorkItems = z
  .object({
    workItemIds: z.array(z.string().uuid()).min(1).max(50),
    projectId: z.string().uuid().optional(),
    newProject: ProjectCreate.optional(),
    reason: z.string().trim().max(2000).default(''),
  })
  .refine((v) => !!v.projectId !== !!v.newProject, { message: 'give either projectId or newProject' })
export type MoveWorkItems = z.infer<typeof MoveWorkItems>

/** The answer to a move: the target project and the items moved (all or none). */
export const MoveWorkItemsResult = z.object({
  projectId: z.string().uuid(),
  moved: z.array(z.string().uuid()),
  /** Active tasks whose assignee is not a member of the target: back to its PM to assign. */
  unassigned: z.number().int(),
})
export type MoveWorkItemsResult = z.infer<typeof MoveWorkItemsResult>
