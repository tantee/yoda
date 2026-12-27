import { sql } from 'drizzle-orm'
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgSequence,
  pgTable,
  real,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

/** Binary columns (sealed secrets, small images). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })
import {
  type ContractGlobs,
  type DetectedRepo,
  type PackageEcosystem,
  type RelationEvidence,
  type RelationWhat,
  RelationKind,
  XpCondition,
  XpDependencyState,
  XpQuestionState,
  type XpRequestDetails,
  RelationState,
  type ProjectLanguage,
  type ProjectTriage,
  type RequestSourceRef,
  type RequestAiSuggestion,
  type InboxFilters,
  type RequestSimilarity,
  type IntakeTriage,
  type LocalizedText,
  LabelColor,
  RequestLinkKind,
  RequestLinkMethod,
  RequestMessageKind,
  RequestRequesterRole,
  RequestSource,
  RequestState,
  AccountType,
  AttendeeRole,
  MeetingResponse,
  MeetingState,
  MeetingVisibility,
  ActorKind,
  CoordinatorAskReason,
  CoordinatorAskState,
  CoordinatorChoice,
  CoordinatorLevel,
  CoordinatorLogCode,
  CoordinatorLogKind,
  CoordinatorSignal,
  ReviewState,
  KnowledgeCaptureKind,
  DecisionState,
  KnowledgeCaptureState,
  KudosKind,
  type KudosTag,
  AgentOrigin,
  AgentOutput,
  type AgentPresetField,
  AgentPresetKey,
  AgentPresetStarter,
  ArtifactFormat,
  AgentRoute,
  AgentRunState,
  RunSessionEventKind,
  AgentTaskState,
  type AgentResult,
  type AgentTaskMergeRequest,
  type AgentApply,
  type RunnerPoll,
  type RunnerUpdateState,
  type SessionDigest,
  ReviewCommentState,
  StreamStatus,
  BranchMode,
  ReleaseState,
  ResolutionState,
  TrainCadence,
  AuthorKind,
  ChannelName,
  ConversationKind,
  DiscussionResponseKind,
  DiscussionState,
  IssueSyncStatus,
  KnowledgeScope,
  KnowledgeShare,
  KnowledgeStatus,
  type KnowledgeSource,
  KnowledgeTopic,
  KnowledgeType,
  MergeRequestState,
  MessageSource,
  NotificationKind,
  PipelineStatus,
  Priority,
  ProposalKind,
  ProposalState,
  RunnerCapability,
  RunnerKind,
  RunnerMode,
  SourceKind,
  TaskExecutor,
  TaskState,
  TaskType,
  TemplateRole,
  WorkItemState,
  IntakeState,
  type IntakeFieldValue,
  type IntakeLastQuestion,
  type IntakeSummary,
  type WorkItemIntake,
  type ItemAdaptations,
  type NotificationPrefs,
  type RunUsage,
  type GiveBackCategory,
  type TaskResult,
  type StoredProposal,
  type TaskViewData,
  type DesignReviewBody,
  type DesignReviewQuestion,
  type DesignReviewGap,
  type TaskAskTurn,
  type TaskBriefing,
  type BriefingSource,
  type WorkingHours,
  GrantRevokeReason,
  StoredAttachmentRole,
  StoredKnowledgeState,
  AttachmentKnowledgeBy,
  DefectKind,
  DefectSeverity,
  type DefectBackendBuild,
  type DefectBuild,
  type DefectClient,
  TestState,
  type TestStatusDetail,
  AssetCriticality,
  AssetEnvironment,
  AssetKind,
  AssetLinkKind,
  AssetProjectRelation,
  AssetState,
  ConfiguredSourceKind,
  DriftState,
  InfraAiDetail,
  InfraChangeLevel,
  InfraChangeState,
  InfraChangeStep,
  InfraSourceKind,
  type AssetOwner,
  type InfraChangeApproval,
  type InfraPlan,
  type InfraPolicy,
  type ProjectWorkflowSettings,
  type WorkflowPolicy,
  type InfraStepClaim,
  type InfraStepResult,
  type AssetRepoLink,
  type AttrValue,
  type DriftDiff,
  type SecretRef,
  type DefectCaptureInfo,
  type ChatAgentSettings,
  type ChatTrace,
  type CardAnswer,
  type ProjectChatAgent,
  type ProjectStepAgent,
  type StepAgentSettings,
  type ChatPlanItem as StepPlanItem,
  type ChatStep as StepLogStep,
  type StepQuestion,
  type StepRunStats,
  StepFallback,
  StepRunKind,
  StepRunState,
  type ProjectCoordinator,
  type DepartmentCoordinator,
  type CoordinatorParams,
  type SendBackState,
  type OutsideTasks,
  type ExpectedResult,
  type HandBackInput,
  type StoredDevProfile,
  type AgendaItemOption,
  type Deck,
  TimeCategory,
  TimeEntrySource,
  TimesheetAuditAction,
  type TimesheetSettings,
  type OfficeHours,
  type Recurrence,
  AwayKind,
  AwayPart,
  CalendarFeedScope,
  type PersonalRepeat,
  PersonalVisibility,
  PersonalSource,
  PersonalLogAction,
  PersonalScope,
  Employment,
  StaffSource,
  StaffLinkSource,
  HrGrantKind,
  HrAuditAction,
  RubricState,
  ThresholdOperator,
  SkillKind,
  SkillOrigin,
  SkillState,
  SkillDecisionKind,
  SkillActorRole,
  CycleState,
  CyclePhaseKind,
  HrAiModel,
  PlanState,
  LevelBasis,
  IdpState,
  CertBasis,
  PortfolioState,
  EvidenceOwnerRole,
  YodaRefKind,
  AnalysisState,
  type AnalysisFact,
  type AnalysisSuggestion,
  type FcLink,
  type SkillLevel,
  type CertPolicyRules,
  ApplicationKind,
  ApplicationState,
  DecisionStage,
  AssessmentActorRole,
  ExamMode,
  ResultOutcome,
  BaselineKind,
  SetupScanState,
  type BaselineFile,
  type BaselineSource,
  type BuiltinHook,
  type ScanItem,
  type ClaimLinksHeld,
  type DirectorySyncResult,
  type WorkspaceModel,
  type WsOp,
  CredentialKind,
  CredentialOrigin,
  CredentialStatus,
  FactSet,
  LookItemStatus,
  LookMode,
  type LookFinding,
  type LookSandbox,
  type LookScope,
  SshJobKind,
  ServerPlanStatus,
  ServerRunStatus,
  type SecondCheck,
  type StepSpace,
  RunHostStatus,
  OpsPhase,
  OpsStepStatus,
  OpsRisk,
  type ResolvedPlan,
  SshJobStatus,
  SudoMode,
  type CredentialScope,
  type MockLook,
  type SealTarget,
  type ScannedHostKey,
  type CodeUnread,
} from '@yoda/shared'

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '))

export const people = pgTable('people', {
  id: uuid('id').primaryKey().defaultRandom(),
  keycloakSub: text('keycloak_sub').notNull().unique(),
  username: text('username').notNull(),
  displayName: text('display_name').notNull(),
  email: text('email'),
  isAdmin: boolean('is_admin').notNull().default(false),
  /** A department infra operator (1.101.0, O13): manages server credentials and host keys; set by an admin. */
  isInfraOperator: boolean('is_infra_operator').notNull().default(false),
  staffOverride: boolean('staff_override'),
  lastSeenStaff: boolean('last_seen_staff').notNull().default(false),
  skills: text('skills').array().notNull().default(sql`'{}'::text[]`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * The first sign-in to Yoda; null for a person an admin added with a Yoda record (Admin → People → เพิ่มบุคลากร,
   * 1.105.0) who has not signed in yet.
   */
  firstSignInAt: timestamp('first_sign_in_at', { withTimezone: true }),
  /** The admin who added the person's account from Yoda (null: the person signed in first, or was added elsewhere). */
  addedBy: uuid('added_by').references((): AnyPgColumn => people.id, { onDelete: 'set null' }),
  /**
   * Turned off from Admin → People (1.105.0): Yoda refuses the person everywhere it would accept them (a Keycloak
   * token still within its minutes, Yoda Reporter, calendar feed links, runners, LINE and Telegram chat), not only at
   * Keycloak's sign-in. Cleared when the account is turned on again.
   */
  accountDisabledAt: timestamp('account_disabled_at', { withTimezone: true }),
})

/**
 * An account whose sign-in an administrator set from Admin → People (1.105.0 security re-review R4): added (with a
 * password, or the email to set one, to an address the administrator typed) or a password typed for it. Keyed by the
 * Keycloak id, since an account added without a Yoda record has no person row yet. For `ACCOUNT_SET_COOLING_DAYS` such
 * an account is not counted as a production approver (D7): one administrator could otherwise be both approvers.
 */
export const accountCredentialSets = pgTable(
  'account_credential_sets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    keycloakSub: text('keycloak_sub').notNull(),
    /** The username then: /recovery refuses to pre-grant it within the cooling (re-review 2, N5). */
    username: text('username').notNull(),
    /** `created` (added from Admin → People, either way) or `password` (a temporary password typed for it). */
    kind: text('kind').notNull(),
    setBy: uuid('set_by').references((): AnyPgColumn => people.id, { onDelete: 'set null' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('account_credential_sets_kind_check', sql`${t.kind} in ('created', 'password')`),
    index('account_credential_sets_sub_idx').on(t.keycloakSub, t.at),
    index('account_credential_sets_username_idx').on(t.username, t.at),
  ],
)

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** `shared`: the department's shared space (งานส่วนกลาง, 1.43.0), at most one, never archived; else `project`. */
    kind: text('kind').notNull().default('project'),
    status: text('status').notNull().default('active'),
    /** When the project was archived (status `archived`); null while active. Never set on the shared space. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    noAi: boolean('no_ai').notNull().default(false),
    autonomy: text('autonomy').notNull().default('propose'),
    aiBudgetUsd: numeric('ai_budget_usd', { precision: 12, scale: 2 }),
    /** The project's own deep-role model (1.91.0), `provider:model`; null = the department's (admins only set it). */
    aiModelDeep: text('ai_model_deep'),
    /** May the AI complete intake from a confirmed chat summary; null = the default (on for auto-assign). */
    aiIntake: boolean('ai_intake'),
    /** Request triage (1.90.0, D1): requests wait in the project's inbox until triaged; `{"enabled":false}` = as before. */
    triage: jsonb('triage').$type<{ enabled: boolean } & Partial<ProjectTriage>>().notNull().default(sql`'{"enabled":true}'::jsonb`),
    /** Web lookup for the project's AI (D6): on unless the PM turns it off; the domain lists add to the department's. */
    webEnabled: boolean('web_enabled').notNull().default(true),
    webBlockedDomains: text('web_blocked_domains').array().notNull().default(sql`'{}'::text[]`),
    webAllowedDomains: text('web_allowed_domains').array().notNull().default(sql`'{}'::text[]`),
    /** Days after which confirmed knowledge is due for review (D7). */
    knowledgeReviewDays: integer('knowledge_review_days').notNull().default(90),
    /** Scheduled knowledge refresh (D7); null = the default (on for auto-assign, off for propose). */
    knowledgeRefresh: boolean('knowledge_refresh'),
    /** Large projects D3: releases cut `release/<x.y>` at freeze. */
    releaseBranches: boolean('release_branches').notNull().default(false),
    /**
     * Monthly runner minutes for agent tasks (D10): read through `projectMinutesLimit` only. It counts when
     * `runner_minutes_follow_default` is false: the project's own number, or null for no limit. While the project
     * follows the department's default it holds 600, which only releases before 1.122.3 read.
     */
    runnerMinutesBudget: integer('runner_minutes_budget').default(600),
    /** 1.122.3: the project follows `department_settings.project_runner_minutes`. */
    runnerMinutesFollowDefault: boolean('runner_minutes_follow_default').notNull().default(true),
    /** May agent tasks run commands on the runner (D5); the ceiling for every preset (D3). */
    agentExec: boolean('agent_exec').notNull().default(true),
    /** 1.82.0: runner agents of this project's code tasks run in Claude Code auto mode where the runner supports it. */
    runnerAutoMode: boolean('runner_auto_mode').notNull().default(true),
    /** Linked repos (`project_repos.id`) agent tasks may write (phase 5, §6.1): a `yoda/agent-*` branch and an MR. None by default. */
    agentWriteRepoIds: uuid('agent_write_repo_ids').array().notNull().default(sql`'{}'::uuid[]`),
    /** How much of the project's infrastructure its AI sees (infra assets D6). */
    infraAiDetail: text('infra_ai_detail').notNull().default('full'),
    /** Infra changes (phase C): the highest change level per environment, and the routine actions auto-approved on dev/preview. */
    infraPolicy: jsonb('infra_policy').$type<InfraPolicy>().notNull().default(sql`'{"levels":{"dev":"panel","preview":"panel","test":"panel","prod":"code"},"autoApprove":[]}'::jsonb`),
    /** Other names people use for the project's system (chat project resolution); set by the PM or an admin. */
    aliases: text('aliases').array().notNull().default(sql`'{}'::text[]`),
    /** Workflow library D5: the project's systems are used in patient care (code-changing workflows keep `clinical`). */
    clinical: boolean('clinical').notNull().default(false),
    /** Workflow library §6.1: workflows the project does not offer, and its default per request type. */
    workflowSettings: jsonb('workflow_settings').$type<ProjectWorkflowSettings>().notNull().default(sql`'{"disabled":[],"defaults":{}}'::jsonb`),
    /** The secretary's limits for the project (1.41.0, its PM): each null = the department's, never above it. */
    chatAgent: jsonb('chat_agent').$type<ProjectChatAgent>().notNull().default(sql`'{"maxSteps":null,"maxSeconds":null,"maxTokens":null,"reasoning":null}'::jsonb`),
    /** Agentic steps for the project (1.63.0, its PM): `{}` = the department's; only off or lower (ProjectStepAgent). */
    stepAgent: jsonb('step_agent').$type<Partial<ProjectStepAgent>>().notNull().default(sql`'{}'::jsonb`),
    /** The phase coordinator (phase A): on per project, off by default (D4), and its caps per item (null = the department's). */
    /** 1.84.0 language settings: the project's working, team and commit language; each null or missing = the department's. */
    language: jsonb('language').$type<ProjectLanguage>().notNull().default(sql`'{}'::jsonb`),
    coordinator: jsonb('coordinator').$type<ProjectCoordinator>().notNull().default(sql`'{"enabled":false,"capUsd":null,"capRunnerMinutes":null}'::jsonb`),
    /**
     * 1.108.0: the unit (`org_units`) that owns the project: on creation the creator's staff unit, then set by a PM or
     * an admin (event `project.owner_unit_changed`). A closed unit stays for history; a deleted one leaves it empty.
     */
    ownerUnitId: uuid('owner_unit_id').references((): AnyPgColumn => orgUnits.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('projects_status_check', sql`${t.status} in ('active', 'archived')`),
    check('projects_kind_check', sql`${t.kind} in ('project', 'shared')`),
    check('projects_shared_active_check', sql`${t.kind} <> 'shared' OR ${t.status} = 'active'`),
    uniqueIndex('projects_one_shared_idx').on(t.kind).where(sql`${t.kind} = 'shared'`),
    check('projects_autonomy_check', sql`${t.autonomy} in ('propose', 'auto-assign')`),
    check('projects_knowledge_review_days_check', sql`${t.knowledgeReviewDays} between 7 and 730`),
    check('projects_infra_ai_detail_check', sql`${t.infraAiDetail} in (${list(InfraAiDetail.options)})`),
    index('projects_owner_unit_idx').on(t.ownerUnitId),
  ],
)

export const projectMembers = pgTable(
  'project_members',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id),
    roles: text('roles').array().notNull(),
    /**
     * The shared space (1.43.0): roles its membership sync set (`MEMBER`, or `PM` for an administrator), kept in step
     * with the person's administrator status. Roles set by hand (Edit roles) are false and left alone. Always false in
     * an ordinary project.
     */
    autoRoles: boolean('auto_roles').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.personId] }),
    check(
      'project_members_roles_check',
      sql`cardinality(${t.roles}) > 0 AND ${t.roles} <@ ARRAY['PM','BA','SA','DEV','QC','OPS','OWNER','MEMBER']::text[]`,
    ),
  ],
)

export const workflowTemplates = pgTable(
  'workflow_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull(),
    version: integer('version').notNull(),
    definition: jsonb('definition').notNull(),
    /** Who published this version (customized workflows); null for built-in versions the seed wrote. */
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('workflow_templates_key_version_unique').on(t.key, t.version)],
)

/**
 * Who owns each workflow key (workflow customization §6.1): `builtin` (the seed's JSON files), `department` (admins
 * edit) or `project` (that project's PMs and admins edit). A key belongs to one scope for good; a key with versions
 * but no row here is built-in. `basedOn*`: the workflow and version it was cloned from (§6.2).
 */
export const workflowRegistry = pgTable(
  'workflow_registry',
  {
    key: text('key').primaryKey(),
    scope: text('scope').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    basedOnKey: text('based_on_key'),
    basedOnVersion: integer('based_on_version'),
    /** Hidden from new work; open items finish on it (§6.5). */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('workflow_registry_scope_check', sql`${t.scope} in ('builtin', 'department', 'project')`),
    check('workflow_registry_project_check', sql`(${t.scope} = 'project') = (${t.projectId} is not null)`),
    check('workflow_registry_key_check', sql`${t.key} ~ '^[a-z][a-z0-9-]{1,39}$'`),
    index('workflow_registry_project_idx').on(t.projectId),
  ],
)

/** The one draft of a customized workflow (§6.5): edited freely, checked, then published as a new version. */
export const workflowDrafts = pgTable('workflow_drafts', {
  key: text('key')
    .primaryKey()
    .references(() => workflowRegistry.key, { onDelete: 'cascade' }),
  definition: jsonb('definition').notNull(),
  /** The published version the draft started from (null: the workflow has none yet). */
  baseVersion: integer('base_version'),
  updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    templateId: uuid('template_id')
      .notNull()
      .references(() => workflowTemplates.id),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    priority: text('priority').notNull().default('normal'),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => people.id),
    requesterId: uuid('requester_id').references(() => people.id),
    currentStepKey: text('current_step_key'),
    state: text('state').notNull().default('active'),
    /** Optional, set by the PM or owner; an active item is overdue once this Asia/Bangkok date has passed. */
    targetDate: date('target_date', { mode: 'string' }),
    /** The chat intake summary the requester confirmed (pre-fills the intake step; null when not from intake). */
    intake: jsonb('intake').$type<WorkItemIntake>(),
    /**
     * The request type it was filed as (`bug`, `access`, …; workflow library §5): its policy floors (D5) hold for the
     * item's whole life, so a switch can never drop them. Null when created without one (the create dialog).
     */
    requestType: text('request_type'),
    /**
     * Workflow customization §8.2: steps added from the library and optional steps agreed to be skipped, for this
     * item only (adaptDefinition); cleared when the item switches workflow.
     */
    adaptations: jsonb('adaptations').$type<ItemAdaptations>().notNull().default(sql`'{"added":[],"skipped":[],"autoSkipped":[]}'::jsonb`),
    /** Large projects D14: the item was sent back from `from` to `to` and returns to `from` once `to` is done. */
    sendBack: jsonb('send_back').$type<SendBackState>(),
    /**
     * Work outside Yoda (code-agent-handoff §14, D13): per template task key, the mark that the task is done outside
     * (by hand or with any AI tool; `code_agent` for a code task taken to a code agent), for every attempt.
     */
    outsideTasks: jsonb('outside_tasks').$type<OutsideTasks>().notNull().default(sql`'{}'::jsonb`),
    /** Large projects D1: the stream (สายงาน) of the item, null for "General". */
    streamId: uuid('stream_id').references((): AnyPgColumn => streams.id, { onDelete: 'set null' }),
    /** §4.4: the feature flag the change hides behind. */
    featureFlag: text('feature_flag'),
    /** D7: the change breaks compatibility (major version). */
    breaking: boolean('breaking').notNull().default(false),
    /** Development phases (1.53.0): the item this one is a phase of (it runs only the repeated step). */
    parentId: uuid('parent_id').references((): AnyPgColumn => workItems.id, { onDelete: 'cascade' }),
    /** 1.67.0: the AI is deciding which repositories this change needs (job `repo-scope`); runners wait for it. */
    reposDecidingAt: timestamp('repos_deciding_at', { withTimezone: true }),
    /** Request triage (1.90.0): the request this item was made from, and who triaged it (D15: its intake step counts as done by them). */
    requestId: uuid('request_id').references((): AnyPgColumn => requests.id, { onDelete: 'set null' }),
    triagedBy: uuid('triaged_by').references(() => people.id, { onDelete: 'set null' }),
    /** Request triage phase B (1.111.0, §6): the labels its request carried (request_labels ids). */
    labels: uuid('labels').array().notNull().default(sql`'{}'::uuid[]`),
    /** §8.1: title and description embedded for the duplicate search (refreshed by `work-item-embed` after an edit). */
    embedding: vector('embedding', { dimensions: 1024 }),
    embeddedAt: timestamp('embedded_at', { withTimezone: true }),
    /**
     * 1.110.0: the item (or one of its phases) was cancelled and its code host is not cleaned up yet: open merge
     * requests to close, Yoda's branches to delete (job `work-cleanup`; the hourly `work-cleanup-sweep` tries again).
     * Cleared once nothing is left that a host could not be reached for.
     */
    cleanupPendingAt: timestamp('cleanup_pending_at', { withTimezone: true }),
    /** 1.110.0: when the `work-cleanup` job last tried (the sweep takes the least recently tried first). */
    cleanupTriedAt: timestamp('cleanup_tried_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('work_items_priority_check', sql`${t.priority} in (${list(Priority.options)})`),
    check('work_items_state_check', sql`${t.state} in (${list(WorkItemState.options)})`),
    index('work_items_stream_idx').on(t.streamId),
    index('work_items_parent_idx').on(t.parentId),
    index('work_items_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
    index('work_items_title_trgm_idx').using('gin', t.title.op('gin_trgm_ops')),
  ],
)

/**
 * Development phases (1.53.0): the phase plan of a work item. `planning` while the AI drafts it, `proposed` until a
 * person confirms it, `confirmed`, or `single` (the step runs as one, as before).
 */
export const phasePlans = pgTable(
  'phase_plans',
  {
    workItemId: uuid('work_item_id')
      .primaryKey()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    state: text('state').notNull(),
    branchMode: text('branch_mode').notNull().default('after-merge'),
    source: text('source').notNull().default('ai'),
    reason: jsonb('reason').$type<{ th: string; en: string }>(),
    confirmedBy: uuid('confirmed_by').references(() => people.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('phase_plans_state_check', sql`${t.state} in ('planning', 'proposed', 'confirmed', 'single')`),
    check('phase_plans_branch_mode_check', sql`${t.branchMode} in ('after-merge', 'stacked')`),
    check('phase_plans_source_check', sql`${t.source} in ('ai', 'person')`),
  ],
)

/** One phase of a plan; once it starts, `childItemId` is its own work item. `dependsOn`: ids of earlier phases. */
export const workItemPhases = pgTable(
  'work_item_phases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    title: text('title').notNull(),
    scope: text('scope').notNull().default(''),
    acceptance: text('acceptance').notNull().default(''),
    testCases: text('test_cases').notNull().default(''),
    dependsOn: uuid('depends_on').array().notNull().default(sql`'{}'::uuid[]`),
    /** 1.67.0: the repositories the phase changes (`project_repos.id`); empty: every repository of the item. */
    repoIds: uuid('repo_ids').array().notNull().default(sql`'{}'::uuid[]`),
    shipsSeparately: boolean('ships_separately').notNull().default(false),
    featureFlag: text('feature_flag'),
    branchMode: text('branch_mode'),
    state: text('state').notNull().default('planned'),
    childItemId: uuid('child_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    cancelReason: text('cancel_reason'),
    /** Why a done or running phase is redone (a send back or reopen of its item): the next attempt's feedback. */
    redoFeedback: text('redo_feedback'),
    /**
     * Coordinator phase B: held (no runner claims its tasks) since when, by whom (null: the coordinator) and why (a
     * code from the coordinator, or a person's words); and handed to a person (the coordinator no longer acts on it).
     */
    holdAt: timestamp('hold_at', { withTimezone: true }),
    holdBy: uuid('hold_by').references(() => people.id, { onDelete: 'set null' }),
    holdReason: text('hold_reason'),
    manualAt: timestamp('manual_at', { withTimezone: true }),
    /**
     * Coordinator phase C (D3): the person's code review of the phase waits for the independent review. The gate is
     * about one code attempt (`reviewGateTaskId`); held since `reviewGateHeldAt`, opened at `reviewGateOpenedAt` with
     * why (`reviewGateReason`: clean, limit, skipped, no_runner, no_ai, ...) and who (a planner's skip; null: the
     * coordinator). `reviewExtraRound`: the one extra fix round a person granted after the third round.
     */
    reviewGateTaskId: uuid('review_gate_task_id'),
    reviewGateHeldAt: timestamp('review_gate_held_at', { withTimezone: true }),
    reviewGateOpenedAt: timestamp('review_gate_opened_at', { withTimezone: true }),
    reviewGateReason: text('review_gate_reason'),
    reviewGateBy: uuid('review_gate_by').references(() => people.id, { onDelete: 'set null' }),
    reviewGateNote: text('review_gate_note'),
    reviewExtraRound: boolean('review_extra_round').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('work_item_phases_item_idx').on(t.workItemId),
    uniqueIndex('work_item_phases_child_unique').on(t.childItemId),
    check('work_item_phases_state_check', sql`${t.state} in ('planned', 'running', 'held', 'done', 'cancelled')`),
    check('work_item_phases_branch_mode_check', sql`${t.branchMode} is null or ${t.branchMode} in ('after-merge', 'stacked')`),
  ],
)

/** What the coordinator last saw on an item: raised signals (key → since and params), each phase's state and progress. */
export type CoordinatorSnapshot = {
  /** Open signals by key; `backSince`: the subject (a runner) is healthy again since then, not yet long enough to clear. */
  signals: Record<string, { since: string; params: CoordinatorParams; backSince?: string }>
  phases: Record<string, { state: string; done: number; total: number }>
  /** When each signal group (`signal:phaseId|item`) was last notified, for the cooldown. */
  notified?: Record<string, string>
  /** The watch restarted (switched back on, kill switch off): the next tick sends one summary instead of a burst. */
  summarize?: boolean
}

/**
 * The phase coordinator of one phased work item (phase A, docs/design/phase-coordinator-proposal.md): paused or not,
 * what it last saw, and when it last ticked, changed and sent its digest.
 */
export const coordinatorStates = pgTable('coordinator_states', {
  workItemId: uuid('work_item_id')
    .primaryKey()
    .references(() => workItems.id, { onDelete: 'cascade' }),
  pausedAt: timestamp('paused_at', { withTimezone: true }),
  pausedBy: uuid('paused_by').references(() => people.id, { onDelete: 'set null' }),
  pauseReason: text('pause_reason'),
  snapshot: jsonb('snapshot').$type<CoordinatorSnapshot>(),
  lastTickAt: timestamp('last_tick_at', { withTimezone: true }),
  /** The last log entry that counts for the digest (D8: only on days with a change). */
  lastChangeAt: timestamp('last_change_at', { withTimezone: true }),
  lastDigestAt: timestamp('last_digest_at', { withTimezone: true }),
  /** Phase D: what the merge order and the release plan last were (a key), so a change is logged once. */
  mergeOrderKey: text('merge_order_key'),
  releasePlanKey: text('release_plan_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** The coordinator's decision log: what it saw and did, and who paused or resumed it. Parameters only, never free text from runners. */
export const coordinatorLog = pgTable(
  'coordinator_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    phaseId: uuid('phase_id').references(() => workItemPhases.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    code: text('code').notNull(),
    level: text('level').notNull().default('info'),
    signal: text('signal'),
    params: jsonb('params').$type<CoordinatorParams>().notNull().default(sql`'{}'::jsonb`),
    actorId: uuid('actor_id').references(() => people.id, { onDelete: 'set null' }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('coordinator_log_item_created_idx').on(t.workItemId, t.createdAt),
    check('coordinator_log_kind_check', sql`${t.kind} in (${list(CoordinatorLogKind.options)})`),
    check('coordinator_log_code_check', sql`${t.code} in (${list(CoordinatorLogCode.options)})`),
    check('coordinator_log_level_check', sql`${t.level} in (${list(CoordinatorLevel.options)})`),
    check('coordinator_log_signal_check', sql`${t.signal} is null or ${t.signal} in (${list(CoordinatorSignal.options)})`),
  ],
)

/**
 * Coordinator phase B (D5): a question to one person, with two to four choices and a recommendation. Never resolved by
 * a timeout: reminded at 24 h, moved to the PM at 48 h. One open per person per item; later ones wait (`queued`).
 * `withdrawn` when it no longer applies (the phase finished, the run it was about ended, the item closed).
 */
export const coordinatorQuestions = pgTable(
  'coordinator_questions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    phaseId: uuid('phase_id').references(() => workItemPhases.id, { onDelete: 'set null' }),
    reason: text('reason').notNull(),
    params: jsonb('params').$type<CoordinatorParams>().notNull().default(sql`'{}'::jsonb`),
    state: text('state').notNull().default('open'),
    askedTo: uuid('asked_to')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
    escalatedAt: timestamp('escalated_at', { withTimezone: true }),
    choices: text('choices').array().notNull(),
    recommended: text('recommended').notNull(),
    recommendedBy: text('recommended_by').notNull().default('rules'),
    /** The AI's reason for its recommendation (plain text, shown as text). */
    aiReason: text('ai_reason'),
    /** What applying a choice needs: the run it was about, the send-back step, the AI's split draft. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    answer: text('answer'),
    note: text('note'),
    answeredBy: uuid('answered_by').references(() => people.id, { onDelete: 'set null' }),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('coordinator_questions_item_idx').on(t.workItemId, t.state),
    index('coordinator_questions_person_idx').on(t.askedTo, t.state),
    check('coordinator_questions_state_check', sql`${t.state} in (${list(CoordinatorAskState.options)})`),
    check('coordinator_questions_reason_check', sql`${t.reason} in (${list(CoordinatorAskReason.options)})`),
    check('coordinator_questions_recommended_check', sql`${t.recommended} in (${list(CoordinatorChoice.options)})`),
    check('coordinator_questions_answer_check', sql`${t.answer} is null or ${t.answer} in (${list(CoordinatorChoice.options)})`),
  ],
)

/**
 * Phase C (independent review, D3): one review round of a phase's merge request at one head commit, by an
 * `independent-review` agent task on a runner that did not write the code. Its findings (text from the reviewer,
 * shown as text) and verdict; a blocking verdict sends the fixes to the phase's code task once (`sent_back_at`). It
 * never counts as the person's code review and never approves.
 */
export const coordinatorReviews = pgTable(
  'coordinator_reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The phased (parent) item, the phase and its item. */
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    phaseId: uuid('phase_id')
      .notNull()
      .references(() => workItemPhases.id, { onDelete: 'cascade' }),
    childItemId: uuid('child_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    mergeRequestId: uuid('merge_request_id').references((): AnyPgColumn => mergeRequests.id, { onDelete: 'set null' }),
    /** The code task attempt it reviews (its fixes go to the next attempt only while this one is the latest). */
    codeTaskId: uuid('code_task_id').references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    round: integer('round').notNull(),
    headSha: text('head_sha').notNull(),
    state: text('state').notNull().default('queued'),
    agentTaskId: uuid('agent_task_id').references((): AnyPgColumn => agentTasks.id, { onDelete: 'set null' }),
    /** The runners that wrote the code (the review never runs there) and the model they reported. */
    writerRunnerIds: uuid('writer_runner_ids').array().notNull().default(sql`'{}'::uuid[]`),
    writerModel: text('writer_model'),
    reviewerRunnerId: uuid('reviewer_runner_id').references((): AnyPgColumn => runners.id, { onDelete: 'set null' }),
    reviewerModel: text('reviewer_model'),
    findings: jsonb('findings').$type<ReviewFindingRow[]>().notNull().default(sql`'[]'::jsonb`),
    summary: text('summary'),
    reason: text('reason'),
    sentBackAt: timestamp('sent_back_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    index('coordinator_reviews_phase_idx').on(t.phaseId, t.createdAt),
    index('coordinator_reviews_item_idx').on(t.workItemId),
    uniqueIndex('coordinator_reviews_agent_task_idx').on(t.agentTaskId).where(sql`${t.agentTaskId} is not null`),
    check('coordinator_reviews_state_check', sql`${t.state} in (${list(ReviewState.options)})`),
    check('coordinator_reviews_round_check', sql`${t.round} between 1 and 99`),
  ],
)
/**
 * Coordinator phase D (D7): each thing that may call for a re-plan, looked at once: new scope in a phase's code
 * result (`task:<id>`), a phase split (`log:<id>`) or sent back (`event:<id>`). `outcome`: what came of it (a question
 * proposing a revised plan, no change, an invalid draft, skipped and why), then applied or kept by a person.
 */
export const coordinatorReplans = pgTable(
  'coordinator_replans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    triggerKey: text('trigger_key').notNull(),
    trigger: text('trigger').notNull(),
    phaseId: uuid('phase_id').references(() => workItemPhases.id, { onDelete: 'set null' }),
    outcome: text('outcome').notNull().default('pending'),
    why: text('why'),
    questionId: uuid('question_id').references(() => coordinatorQuestions.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('coordinator_replans_trigger_idx').on(t.workItemId, t.triggerKey),
    check('coordinator_replans_trigger_check', sql`${t.trigger} in ('new_scope', 'split', 'send_back', 'repos_changed')`),
    check('coordinator_replans_outcome_check', sql`${t.outcome} in ('pending', 'proposed', 'none', 'invalid', 'skipped', 'applied', 'kept', 'moot')`),
  ],
)

type ReviewFindingRow = { severity: 'blocking' | 'should_fix' | 'note'; file: string; line: number | null; title: string; scenario: string; fix: string }

/** Large projects D1/D2: a stream (สายงาน) inside a project, with its lead and branch mode (D3). */
export const streams = pgTable(
  'streams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    nameTh: text('name_th').notNull(),
    nameEn: text('name_en').notNull().default(''),
    description: text('description').notNull().default(''),
    leadId: uuid('lead_id').references(() => people.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('planning'),
    branchMode: text('branch_mode').notNull().default('trunk'),
    branchCreatedAt: timestamp('branch_created_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('streams_project_key_unique').on(t.projectId, t.key),
    check('streams_status_check', sql`${t.status} in (${list(StreamStatus.options)})`),
    check('streams_branch_mode_check', sql`${t.branchMode} in (${list(BranchMode.options)})`),
    check('streams_key_check', sql`${t.key} ~ '^[a-z0-9][a-z0-9-]{0,39}$'`),
  ],
)

/**
 * Large projects phase D: a release train of a project or one of its streams. Before each departure the tick job
 * opens the train's next release with the ready items and carries over what the last one held or did not merge.
 */
export const releaseTrains = pgTable(
  'release_trains',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    streamId: uuid('stream_id').references(() => streams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    cadence: text('cadence').notNull(),
    /** Weekday 1-7 (weekly, biweekly) or day of month 1-28 (monthly). */
    day: integer('day').notNull(),
    /** Departure time, Asia/Bangkok `HH:MM`. */
    time: text('time').notNull().default('10:00'),
    leadDays: integer('lead_days').notNull().default(2),
    active: boolean('active').notNull().default(true),
    /** The next departure the tick works toward; recomputed after each departure and on edits. */
    nextDeparture: timestamp('next_departure', { withTimezone: true }),
    /** The departure whose release the tick has already opened (once per departure). */
    openedFor: timestamp('opened_for', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('release_trains_cadence_check', sql`${t.cadence} in (${list(TrainCadence.options)})`),
    check('release_trains_day_check', sql`${t.day} between 1 and 28`),
    index('release_trains_project_idx').on(t.projectId),
  ],
)

/** Large projects §4.4: a release (รุ่น) of a project; its items, merge run, tags and changelog. */
export const releases = pgTable(
  'releases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    name: text('name').notNull().default(''),
    targetDate: date('target_date', { mode: 'string' }),
    state: text('state').notNull().default('planning'),
    branch: text('branch'),
    changelogTh: text('changelog_th').notNull().default(''),
    changelogEn: text('changelog_en').notNull().default(''),
    /** The merge run a person confirmed (D6): `{ state, order, done, stoppedAt, reason, by }`. */
    merge: jsonb('merge').$type<ReleaseMergeRun>().notNull().default(sql`'{"state":"idle","order":[],"done":[],"stoppedAt":null,"reason":null,"by":null}'::jsonb`),
    /** Per repo: the tag and its host release URL, or a tag recorded as made by hand. */
    tags: jsonb('tags').$type<ReleaseTagRow[]>().notNull().default(sql`'[]'::jsonb`),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    /** Phase D: the release train that opened it, and the departure it is for. */
    trainId: uuid('train_id').references(() => releaseTrains.id, { onDelete: 'set null' }),
    departure: timestamp('departure', { withTimezone: true }),
  },
  (t) => [
    unique('releases_project_version_unique').on(t.projectId, t.version),
    check('releases_state_check', sql`${t.state} in (${list(ReleaseState.options)})`),
  ],
)

/**
 * The confirmed merge run. Security review of #113: the confirmation is bound to the commits the person saw (`heads`:
 * merge request id → head commit; `targets`: each target branch's commit at confirmation, moved on by each merge Yoda
 * makes) and lapses at `expiresAt`; `merges` is the last commit each merge produced per repo and branch (the tag goes
 * there).
 */
export type ReleaseMergeRun = {
  state: 'idle' | 'running' | 'waiting' | 'stopped' | 'done'
  order: string[]
  done: string[]
  stoppedAt: string | null
  reason: string | null
  by: string | null
  confirmedAt?: string | null
  expiresAt?: string | null
  heads?: Record<string, string>
  targets?: ReleaseBranchCommit[]
  merges?: ReleaseBranchCommit[]
}
export type ReleaseBranchCommit = { repoId: string; branch: string; sha: string }
export type ReleaseTagRow = { repoId: string; repoPath: string; tag: string; sha: string | null; url: string | null; byHand: boolean }

export const releaseItems = pgTable(
  'release_items',
  {
    releaseId: uuid('release_id')
      .notNull()
      .references(() => releases.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    position: integer('position'),
    heldReason: text('held_reason'),
    heldBy: uuid('held_by').references(() => people.id, { onDelete: 'set null' }),
    manual: boolean('manual').notNull().default(false),
    addedBy: uuid('added_by').references(() => people.id, { onDelete: 'set null' }),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    /** Phase D: carried over from this earlier release of the train (it held the item or did not merge it). */
    carriedFrom: uuid('carried_from').references(() => releases.id, { onDelete: 'set null' }),
  },
  (t) => [primaryKey({ columns: [t.releaseId, t.workItemId] }), index('release_items_item_idx').on(t.workItemId)],
)

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    templateTaskKey: text('template_task_key').notNull(),
    attempt: integer('attempt').notNull(),
    type: text('type').notNull(),
    role: text('role').notNull(),
    executor: text('executor').notNull(),
    feedback: text('feedback'),
    state: text('state').notNull(),
    assigneeId: uuid('assignee_id').references(() => people.id),
    proposedAssigneeId: uuid('proposed_assignee_id').references(() => people.id),
    result: jsonb('result').$type<TaskResult>(),
    /**
     * Set when a PM reopened the work item to this task's step or an earlier one: the attempt is history and
     * no longer counts toward its step (an accepted one must be done again).
     */
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    /**
     * The workflow version this attempt belongs to when it is not the item's own: set on the attempts a workflow
     * switch left behind (workflow library D9), so history still reads under the old workflow. Null: the item's.
     */
    templateId: uuid('template_id').references((): AnyPgColumn => workflowTemplates.id),
    /** Set while a runner's question to people is open; the task is not offered to runners meanwhile. */
    parkedDiscussionId: uuid('parked_discussion_id').references((): AnyPgColumn => discussions.id, { onDelete: 'set null' }),
    /**
     * 1.82.0: the round stopped for a command approval nobody answered in time (`await_approval`): runners skip the task
     * until a person answers it on the task page. No foreign key (tool_approvals is defined after tasks); cleared then.
     */
    parkedApprovalId: uuid('parked_approval_id'),
    /**
     * A person chose to run this step without its files (no runner that takes files exists): the runner gets the
     * text only, and runners too old for files may take it (docs/design/runner-step-files.md §4).
     */
    textOnly: boolean('text_only').notNull().default(false),
    /**
     * D8: the runner that holds this code task's agent session (its worktree and Claude session). Until `home_until`
     * the task is offered only to it while it is online; a follow-up (comments, changes, a failed pipeline, an answer)
     * sets both.
     */
    homeRunnerId: uuid('home_runner_id').references((): AnyPgColumn => runners.id, { onDelete: 'set null' }),
    homeUntil: timestamp('home_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('tasks_type_check', sql`${t.type} in (${list(TaskType.options)})`),
    check('tasks_role_check', sql`${t.role} in (${list(TemplateRole.options)})`),
    check('tasks_executor_check', sql`${t.executor} in (${list(TaskExecutor.options)})`),
    check('tasks_state_check', sql`${t.state} in (${list(TaskState.options)})`),
    unique('tasks_attempt_unique').on(t.workItemId, t.templateTaskKey, t.attempt),
    uniqueIndex('tasks_one_active_attempt')
      .on(t.workItemId, t.templateTaskKey)
      .where(sql`${t.state} in ('proposed', 'open', 'in_progress', 'submitted')`),
    index('tasks_assignee_state_idx').on(t.assigneeId, t.state),
    index('tasks_project_state_idx').on(t.projectId, t.state),
  ],
)

/**
 * A person's unsent work on a task (task views D12): the view's fields, their own text and the done-when items they
 * ticked by hand, saved as they type so a reload or another device finds it. Deleted when the task is submitted.
 */
/**
 * ทำได้ดี and ขอบคุณทีม (task views phase D, D9): praise for one person's task, given with an approval (`kudos`, by a
 * reviewer or approver) or at acceptance (`thanks`, by the requester). Read only by the receiver, the giver and the
 * project's PMs; never ranked and never in a report. One per giver, approving task and praised task.
 */
export const taskKudos = pgTable(
  'task_kudos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    /** The praised task (the receiver's). */
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    /** The approval or acceptance it came with. */
    fromTaskId: uuid('from_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    giverId: uuid('giver_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    receiverId: uuid('receiver_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    tags: jsonb('tags').$type<KudosTag[]>().notNull().default(sql`'[]'::jsonb`),
    note: text('note').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('task_kudos_kind_check', sql`${t.kind} in (${list(KudosKind.options)})`),
    check('task_kudos_not_self_check', sql`${t.giverId} <> ${t.receiverId}`),
    unique('task_kudos_once').on(t.fromTaskId, t.taskId, t.giverId),
    index('task_kudos_receiver_idx').on(t.receiverId, t.createdAt),
    index('task_kudos_task_idx').on(t.taskId),
  ],
)

export const taskDrafts = pgTable(
  'task_drafts',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    data: jsonb('data').$type<TaskViewData>(),
    text: text('text').notNull().default(''),
    checks: jsonb('checks').$type<number[]>().notNull().default([]),
    /** 1.117.11: result files uploaded for the draft (outside panel or a hand-back link); linked on submit. */
    attachmentIds: uuid('attachment_ids').array().notNull().default(sql`'{}'::uuid[]`),
    /** 1.117.11: a result an AI posted through a hand-back link, waiting for the person to use or dismiss it. */
    proposal: jsonb('proposal').$type<StoredProposal>(),
    /**
     * What the draft held before a result from outside replaced it, so nothing typed is lost. 1.117.15: `underResult`,
     * the draft now is a result the person has not edited; `isResult`, the kept one is.
     */
    previous: jsonb('previous').$type<{ data: TaskViewData | null; text: string; checks: number[]; underResult?: boolean; isResult?: boolean }>(),
    /** Changes each time a result from outside replaces the draft: a save based on an older one is refused. */
    appliedId: uuid('applied_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.personId] })],
)

/**
 * The AI briefing of a task (task views phase B, D4): made the first time someone opens the task, cached under the
 * hash of what it was made from, made again when that changes or on the refresh button, at most
 * BRIEFING_DAILY_RUNS times per Bangkok day (`day`, `runs`). `state`: `pending` while the job runs, `ready` with a
 * briefing, `failed` with `reason` (the plain briefing shows). A failed or pending row keeps the last briefing.
 */
export const taskBriefings = pgTable('task_briefings', {
  taskId: uuid('task_id')
    .primaryKey()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  state: text('state').notNull(),
  /** The inputs hash of the pending or failed run; `briefingHash` is that of the stored briefing. */
  hash: text('hash').notNull(),
  briefingHash: text('briefing_hash'),
  briefing: jsonb('briefing').$type<TaskBriefing>(),
  sources: jsonb('sources').$type<BriefingSource[]>().notNull().default([]),
  reason: text('reason'),
  model: text('model'),
  day: text('day').notNull(),
  runs: integer('runs').notNull().default(0),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
})

/** A merge request at the commit an AI reads. `knownSha`: the commit Yoda's own record had then (it may lag the host). */
export type MergeRef = {
  id: string
  repoId: string
  iid: number
  url: string
  /** The repository's path. */
  path: string
  title: string
  sourceBranch: string
  targetBranch: string | null
  headSha: string
  knownSha: string | null
}
/**
 * What an agent task reads (`agent_tasks.merges`). `required`: it reviews them, so nothing but their code will do.
 * `fixed`: chosen when it was started (an independent review of one commit); otherwise read afresh for each run
 * (`runId`), and the same for every read of that run.
 */
export type AgentTaskMerges = { required: boolean; fixed?: boolean; runId?: string; merges: MergeRef[]; missing: { iid: number | null; why: CodeUnread }[] }

/** The code a draft of a review read (`task_ai_drafts.code`): by a runner that had it checked out, or as the diff only. */
export type TaskDraftCode = { merges: MergeRef[]; by: 'checkout' | 'diff' }

/**
 * The AI's draft of a person's task (docs/design/task-ai-draft.md), apart from what the person typed (`task_drafts`).
 * One row per task, so per attempt. `state`: `pending` while the job works, `runner` while `agent_task_id` reads the
 * code, `ready`, `failed` or `skipped` with `reason`, `discarded` by the assignee. A new run keeps the last draft until
 * its own is ready. `requested_at` names the run: a run whose row has moved on writes nothing.
 */
export const taskAiDrafts = pgTable('task_ai_drafts', {
  taskId: uuid('task_id')
    .primaryKey()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  state: text('state').notNull(),
  reason: text('reason'),
  data: jsonb('data').$type<TaskViewData>(),
  text: text('text').notNull().default(''),
  confidence: text('confidence'),
  missing: jsonb('missing').$type<string[]>().notNull().default([]),
  model: text('model'),
  /** 1.122.2: a review of code: the merge requests it read, at their commits, and whether from their code or the diff alone. */
  code: jsonb('code').$type<TaskDraftCode>(),
  /** The read-only runner task that writes (or wrote) it. */
  agentTaskId: uuid('agent_task_id').references((): AnyPgColumn => agentTasks.id, { onDelete: 'set null' }),
  day: text('day').notNull(),
  runs: integer('runs').notNull().default(1),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
})

/** A runner review of a design a person asked for, beside the deep model's own (`design_reviews.runner`). */
export type DesignRunnerRun = {
  /** `running` until its agent task ends. */
  state: 'running' | 'done' | 'outdated' | 'failed' | 'stopped'
  reason: string | null
  note: string
  at: string
  basis: string
  designN: number | null
  /** What runners found that is in the review now, and the design it is about; a later run that fails keeps it. */
  found: { body: DesignReviewBody; basis: string; designN: number | null } | null
  /** What an `outdated` run handed back, until a person adds it or asks again. */
  late: { body: DesignReviewBody; questions: Pick<DesignReviewQuestion, 'question' | 'why' | 'area' | 'severity' | 'options' | 'source'>[] } | null
}

/**
 * The AI's deep review of a design under approval (docs/design/design-review-qa.md): one row per approval task, so per
 * attempt. `state`: `pending` while the AI reads, `ready`, `stopped`, `failed` or `skipped` with `reason`; a new run
 * keeps the last `body` until its own is ready. `basis` is the hash of the design and requirements it read (another
 * value now: stale). `requested_at` names the run: a run whose row has moved on writes nothing.
 */
export const designReviews = pgTable('design_reviews', {
  taskId: uuid('task_id')
    .primaryKey()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  state: text('state').notNull(),
  reason: text('reason'),
  body: jsonb('body').$type<DesignReviewBody>(),
  gaps: jsonb('gaps').$type<DesignReviewGap[]>().notNull().default([]),
  basis: text('basis'),
  designN: integer('design_n'),
  model: text('model'),
  day: text('day').notNull(),
  runs: integer('runs').notNull().default(1),
  /** Who asked for the run; null: Yoda, when the task got its assignee. */
  requestedBy: uuid('requested_by').references(() => people.id, { onDelete: 'set null' }),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
  /** The last runner review a person asked for, who asked, and its agent task. */
  runner: jsonb('runner').$type<DesignRunnerRun>(),
  runnerBy: uuid('runner_by').references(() => people.id, { onDelete: 'set null' }),
  agentTaskId: uuid('agent_task_id').references((): AnyPgColumn => agentTasks.id, { onDelete: 'set null' }),
})

/** A question of a design review: `open`, `checking` (an answer waits for the AI), `resolved`, or `dropped` by a later review. */
export const designReviewQuestions = pgTable(
  'design_review_questions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => designReviews.taskId, { onDelete: 'cascade' }),
    n: integer('n').notNull(),
    question: text('question').notNull(),
    /** What is asked now: the question, or the AI's last follow-up. */
    ask: text('ask').notNull(),
    why: text('why').notNull().default(''),
    area: text('area').notNull(),
    severity: text('severity').notNull(),
    options: jsonb('options').$type<string[]>().notNull().default([]),
    source: text('source').notNull().default(''),
    byRunner: boolean('by_runner').notNull().default(false),
    state: text('state').notNull().default('open'),
    resolution: text('resolution'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('design_review_questions_state_check', sql`${t.state} in ('open', 'checking', 'resolved', 'dropped')`),
    uniqueIndex('design_review_questions_n_idx').on(t.taskId, t.n),
  ],
)

/** Every answer to a design review's question, and every conclusion a person wrote (`settle`): never changed or removed. */
export const designReviewAnswers = pgTable(
  'design_review_answers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    questionId: uuid('question_id')
      .notNull()
      .references(() => designReviewQuestions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    ask: text('ask').notNull(),
    text: text('text').notNull(),
    personId: uuid('person_id').references(() => people.id, { onDelete: 'set null' }),
    day: text('day').notNull(),
    /** The AI's word on it (`resolved`, `follow_up`), or why it was not checked. */
    verdict: text('verdict'),
    failed: text('failed'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('design_review_answers_kind_check', sql`${t.kind} in ('answer', 'settle')`),
    uniqueIndex('design_review_answers_seq_idx').on(t.questionId, t.seq),
  ],
)

/**
 * One question to ถาม AI (task views phase B), recorded before the model is called so parallel requests cannot pass
 * the daily limits (per task and per person, per Bangkok `day`). 1.117.22: the person's newest questions keep their text
 * and how they ended (`answer`, or `failed` with the reason; neither while it is being answered), so leaving the page
 * loses no answer; older rows only count.
 */
export const taskAsks = pgTable(
  'task_asks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    day: text('day').notNull(),
    question: text('question'),
    answer: jsonb('answer').$type<Omit<TaskAskTurn, 'id' | 'question'>>(),
    failed: text('failed'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('task_asks_task_day_idx').on(t.taskId, t.day), index('task_asks_person_day_idx').on(t.personId, t.day)],
)

export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    /** Request triage (1.90.0): the request a `request.*` event is about. */
    requestId: uuid('request_id').references((): AnyPgColumn => requests.id, { onDelete: 'set null' }),
    type: text('type').notNull(),
    actorId: uuid('actor_id').references(() => people.id),
    actorKind: text('actor_kind').notNull().default('person'),
    reason: text('reason'),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('events_work_item_seq_idx').on(t.workItemId, t.seq),
    index('events_request_seq_idx').on(t.requestId, t.seq).where(sql`${t.requestId} is not null`),
    // The projects list's last activity: newest event per project.
    index('events_project_created_idx').on(t.projectId, t.createdAt),
    // The daily task cap counts today's automatic assignments (work/assign.ts).
    index('events_auto_assigned_idx')
      .on(t.createdAt)
      .where(sql`${t.type} = 'task.assigned' and ${t.payload}->>'auto' = 'true'`),
    check('events_actor_kind_check', sql`${t.actorKind} in (${list(ActorKind.options)})`),
  ],
)

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => people.id),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    /** Own conversations: the AI may (re)title it; false once the person renamed it. */
    titleAuto: boolean('title_auto').notNull().default(true),
    /** Own conversations: kept at the top of the person's list. */
    pinned: boolean('pinned').notNull().default(false),
    /** Own conversations: out of the list (still searchable, reopened by unarchiving). */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** Own conversations: the project the conversation is about (the person or the AI set it). */
    focusProjectId: uuid('focus_project_id').references(() => projects.id, { onDelete: 'set null' }),
    /** Rolling AI summary of the messages older than the history window ("สรุปก่อนหน้า"); never instructions. */
    summary: text('summary'),
    /** The newest message seq the summary covers (0: none). */
    summaryUptoSeq: bigint('summary_upto_seq', { mode: 'number' }).notNull().default(0),
    summaryAt: timestamp('summary_at', { withTimezone: true }),
    /**
     * A conversation with a project bot (1.72.0): personal, bound to this project for good (no focus change, no
     * project detection). One open (not archived) per person and project.
     */
    botProjectId: uuid('bot_project_id').references((): AnyPgColumn => projects.id, { onDelete: 'cascade' }),
    /**
     * A project bot's group conversation (PR #152 review): the group's route key (`g:<group>`, `oa:<project>:g:<group>`,
     * `tg:g:<chat>`, `tgb:<project>:g:<chat>`). A person's questions in a group never share their private conversation
     * with the bot (history, the answered check and delivery stay apart). Null: the private one.
     */
    botGroup: text('bot_group'),
  },
  (t) => [
    uniqueIndex('conversations_bot_open_unique')
      .on(t.ownerId, t.botProjectId, sql`coalesce(${t.botGroup}, '')`)
      .where(sql`${t.botProjectId} is not null and ${t.archivedAt} is null`),
    check('conversations_bot_kind_check', sql`${t.botProjectId} is null or ${t.kind} = 'personal'`),
    check('conversations_kind_check', sql`${t.kind} in (${list(ConversationKind.options)})`),
    check(
      'conversations_scope_ids_check',
      sql`(${t.kind} in ('personal', 'intake'))
        OR (${t.kind} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.workItemId} IS NULL)
        OR (${t.kind} = 'work_item' AND ${t.projectId} IS NOT NULL AND ${t.workItemId} IS NOT NULL)`,
    ),
    index('conversations_owner_idx').on(t.ownerId, t.kind),
  ],
)

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    authorKind: text('author_kind').notNull(),
    authorId: uuid('author_id').references(() => people.id),
    text: text('text').notNull(),
    attachmentIds: uuid('attachment_ids').array().notNull().default(sql`'{}'::uuid[]`),
    actions: jsonb('actions').notNull().default(sql`'[]'::jsonb`),
    /** A card button the person pressed (answer, offer or live question identity); null for typed text. */
    cardAnswer: jsonb('card_answer').$type<CardAnswer | null>(),
    /** For secretary replies (`ai` / `system`): the person message being answered. */
    replyToId: uuid('reply_to_id').references((): AnyPgColumn => messages.id, { onDelete: 'set null' }),
    /** `web`, or the chat channel a person message came from / a secretary reply was also delivered to. */
    source: text('source').notNull().default('web'),
    /** The channel's own message id (LINE message id, Telegram `<chat>:<message>`): a redelivery is stored once. */
    externalId: text('external_id'),
    /** Secretary replies (1.41.0): the plan, tool steps and stats of the turn (`ChatTrace`); null otherwise. */
    trace: jsonb('trace').$type<ChatTrace>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('messages_conversation_seq_idx').on(t.conversationId, t.seq),
    index('messages_reply_to_idx').on(t.replyToId),
    check('messages_author_kind_check', sql`${t.authorKind} in (${list(AuthorKind.options)})`),
    check('messages_source_check', sql`${t.source} in (${list(MessageSource.options)})`),
    uniqueIndex('messages_source_external_unique').on(t.source, t.externalId).where(sql`${t.externalId} is not null`),
  ],
)

export const conversationReads = pgTable(
  'conversation_reads',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    lastReadSeq: bigint('last_read_seq', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.personId] })],
)

export const proposals = pgTable(
  'proposals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    summary: text('summary').notNull().default(''),
    reason: text('reason').notNull().default(''),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    state: text('state').notNull().default('pending'),
    createdByKind: text('created_by_kind').notNull(),
    onBehalfOf: uuid('on_behalf_of').references(() => people.id),
    decidedBy: uuid('decided_by').references(() => people.id),
    decisionNote: text('decision_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    check('proposals_kind_check', sql`${t.kind} in (${list(ProposalKind.options)})`),
    check('proposals_state_check', sql`${t.state} in (${list(ProposalState.options)})`),
    check('proposals_created_by_kind_check', sql`${t.createdByKind} in (${list(ActorKind.options)})`),
    uniqueIndex('proposals_one_pending_step_advance')
      .on(t.workItemId, t.kind)
      .where(sql`${t.state} = 'pending' and ${t.kind} = 'step_advance'`),
  ],
)

/**
 * Request triage (1.90.0, docs/design/request-triage.md): a request (คำขอ) waits in its project's inbox until a person
 * triages it (or the AI does, in an auto-assign project, within the intake rules). It carries what the work item will
 * be made from; `work_item_id` is set once it is converted (a new item, or an active item it was added to). A null
 * project: no project matched (the shared space's PMs and admins triage it, D11).
 */
export const requestNumberSeq = pgSequence('request_number_seq', { startWith: 1001 })

export const requests = pgTable(
  'requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** R-1042: one department-wide sequence (D17), so the number stays when a request moves between projects. */
    number: integer('number').notNull().default(sql`nextval('request_number_seq')`),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    /** The category (§6): the request type the workflows declare (`bug`, `feature`, …). */
    requestType: text('request_type'),
    priority: text('priority').notNull().default('normal'),
    /** The workflow suggested for it (the intake's or the source's choice); the triager picks at conversion. */
    templateKey: text('template_key'),
    /** The chat intake summary the requester confirmed (pre-fills the work item's intake). */
    intake: jsonb('intake').$type<WorkItemIntake>(),
    /** Files the requester attached in the chat (uploaded by them, linked to the work item on conversion). */
    attachmentIds: uuid('attachment_ids').array().notNull().default(sql`'{}'::uuid[]`),
    source: text('source').notNull(),
    sourceRef: jsonb('source_ref').$type<RequestSourceRef>().notNull().default(sql`'{}'::jsonb`),
    /** Work across projects phase B (1.109.0): what a request from another project carries (source `project`). */
    crossProject: jsonb('cross_project').$type<XpRequestDetails>(),
    state: text('state').notNull().default('new'),
    /** To the requester: required to reject, defer or park. */
    stateReason: text('state_reason'),
    /** To the team only. */
    stateNote: text('state_note'),
    deferUntil: date('defer_until', { mode: 'string' }),
    /** Who filed it when not the requester (a staff member for someone, a discussion's confirmer, a runner's starter). */
    filedBy: uuid('filed_by').references(() => people.id, { onDelete: 'set null' }),
    workItemId: uuid('work_item_id').references((): AnyPgColumn => workItems.id, { onDelete: 'set null' }),
    /** `auto`: became work without a person (an incident, a Tester defect, the AI in an auto-assign project). */
    convertedBy: text('converted_by'),
    /** Phase C (1.113.0, §9): the request this one was merged into, or split from. */
    mergedIntoId: uuid('merged_into_id').references((): AnyPgColumn => requests.id, { onDelete: 'set null' }),
    splitFromId: uuid('split_from_id').references((): AnyPgColumn => requests.id, { onDelete: 'set null' }),
    /**
     * Phase C: on a merged request, what the merge changed, so "แยกออก" restores it: its state before, and the
     * requesters, files and labels it brought to the primary that the primary did not have.
     */
    mergeUndo: jsonb('merge_undo').$type<RequestMergeUndo>(),
    /** Phase C (§11): the person assigned to triage it. */
    triagerId: uuid('triager_id').references(() => people.id, { onDelete: 'set null' }),
    /** Phase B (1.111.0, §6): labels (request_labels ids, the department's and the project's) and the stream. */
    labelIds: uuid('label_ids').array().notNull().default(sql`'{}'::uuid[]`),
    streamId: uuid('stream_id').references((): AnyPgColumn => streams.id, { onDelete: 'set null' }),
    /** §7: impact and urgency, 1..3; the priority follows the matrix unless a PM pinned it (`priority_override`). */
    impact: integer('impact'),
    urgency: integer('urgency'),
    priorityOverride: jsonb('priority_override').$type<{ note: string; by: string | null; at: string }>(),
    /** §7: the AI's suggestion, kept apart from the fields so agreement can be counted per field. */
    aiSuggestion: jsonb('ai_suggestion').$type<RequestAiSuggestion>(),
    /** §8.1: the English working summary that is embedded (the AI writes it; never shown to the requester). */
    workingText: text('working_text'),
    embedding: vector('embedding', { dimensions: 1024 }),
    embeddedAt: timestamp('embedded_at', { withTimezone: true }),
    stateChangedAt: timestamp('state_changed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('requests_number_unique').on(t.number),
    check('requests_state_check', sql`${t.state} in (${list(RequestState.options)})`),
    check('requests_source_check', sql`${t.source} in (${list(RequestSource.options)})`),
    check('requests_priority_check', sql`${t.priority} in (${list(Priority.options)})`),
    check('requests_converted_by_check', sql`${t.convertedBy} is null or ${t.convertedBy} in ('person', 'auto')`),
    check('requests_type_check', sql`${t.requestType} is null or ${t.requestType} ~ '^[a-z][a-z0-9-]{1,39}$'`),
    check('requests_converted_check', sql`${t.state} <> 'converted' or ${t.workItemId} is not null or ${t.convertedBy} is not null`),
    index('requests_project_state_idx').on(t.projectId, t.state),
    index('requests_work_item_idx').on(t.workItemId).where(sql`${t.workItemId} is not null`),
    check('requests_impact_check', sql`${t.impact} is null or ${t.impact} between 1 and 3`),
    check('requests_urgency_check', sql`${t.urgency} is null or ${t.urgency} between 1 and 3`),
    index('requests_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
    index('requests_title_trgm_idx').using('gin', t.title.op('gin_trgm_ops')),
    // Review N3: a project's requests to others (the daily limit and the outgoing panel).
    index('requests_from_project_idx').on(sql`(${t.sourceRef}->>'fromProjectId')`).where(sql`${t.source} = 'project'`),
    index('requests_merged_into_idx').on(t.mergedIntoId).where(sql`${t.mergedIntoId} is not null`),
    index('requests_split_from_idx').on(t.splitFromId).where(sql`${t.splitFromId} is not null`),
    // Phase C (D12): one request per code host issue imported into the inbox.
    // One request per code host issue (D12 "never twice"; split parts carry no source issue).
    uniqueIndex('requests_issue_idx').on(sql`(${t.sourceRef}->'issue'->>'repoId')`, sql`(${t.sourceRef}->'issue'->>'number')`).where(sql`${t.sourceRef} ? 'issue'`),
  ],
)

/** What a merge changed on the primary (phase C), kept on the merged request until it is undone. */
export type RequestMergeUndo = {
  fromState: string
  deferUntil: string | null
  stateReason: string | null
  requesters: string[]
  attachmentIds: string[]
  labelIds: string[]
  /**
   * The primary as it was before this merge (every request of one merge carries the same `mergeId`): restored when the
   * last of them is undone, field by field, where the primary still has what the merge gave it.
   */
  primary?: {
    mergeId: string
    before: { title: string; summary: string; impact: number | null; urgency: number | null; priority: string }
    after: { title: string; summary: string; impact: number | null; urgency: number | null; priority: string }
  }
}

/**
 * Request triage phase C (1.113.0, §12.3): the co-requesters of a work item: the people of the requests merged into it
 * or added to it, besides its own requester (`work_items.requester_id`, the primary, who accepts the delivery: D9).
 * They see the work on My requests and hear when it ends.
 */
export const workItemRequesters = pgTable(
  'work_item_requesters',
  {
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    fromRequestId: uuid('from_request_id').references(() => requests.id, { onDelete: 'set null' }),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.personId] }),
    index('work_item_requesters_person_idx').on(t.personId),
  ],
)

/**
 * Saved inbox views (phase C, §11): a person's own filters, or one a PM shares with the project. `project_id` null: a
 * view of the cross-project inbox (`/inbox`), never shared.
 */
export const requestViews = pgTable(
  'request_views',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    shared: boolean('shared').notNull().default(false),
    filters: jsonb('filters').$type<InboxFilters>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('request_views_owner_idx').on(t.ownerId),
    index('request_views_project_idx').on(t.projectId).where(sql`${t.shared}`),
    check('request_views_shared_check', sql`not ${t.shared} or ${t.projectId} is not null`),
  ],
)

/** Everyone a request is for (§9): the original requester now; merged and me-too requesters in phases B and C. */
export const requestRequesters = pgTable(
  'request_requesters',
  {
    requestId: uuid('request_id')
      .notNull()
      .references(() => requests.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('original'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.personId] }),
    index('request_requesters_person_idx').on(t.personId),
    check('request_requesters_role_check', sql`${t.role} in (${list(RequestRequesterRole.options)})`),
  ],
)

/** The team's questions to the requesters and their answers (§12.2, "ขอข้อมูลเพิ่ม"). */
export const requestMessages = pgTable(
  'request_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => requests.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    text: text('text').notNull(),
    authorId: uuid('author_id').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('request_messages_request_idx').on(t.requestId, t.createdAt),
    check('request_messages_kind_check', sql`${t.kind} in (${list(RequestMessageKind.options)})`),
  ],
)

/**
 * Request labels (phase B, §6): a department label (`project_id` null, set by admins) or a project's own (set by its
 * PM). A label is archived, never deleted, so the requests and work items that carry it keep their meaning.
 */
export const requestLabels = pgTable(
  'request_labels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: jsonb('name').$type<LocalizedText>().notNull(),
    color: text('color').notNull().default('slate'),
    archived: boolean('archived').notNull().default(false),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('request_labels_project_idx').on(t.projectId),
    check('request_labels_color_check', sql`${t.color} in (${list(LabelColor.options)})`),
  ],
)

/**
 * Possible duplicates and similar items of a request (phase B, §8.1): another request or a work item, with the cosine
 * score (or the title's trigram similarity), the fast model's check and its reason. `different` pairs are kept (so the
 * check is not paid again) but never shown; a person's "not the same" dismisses a pair.
 */
export const requestLinks = pgTable(
  'request_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id')
      .notNull()
      .references(() => requests.id, { onDelete: 'cascade' }),
    targetRequestId: uuid('target_request_id').references(() => requests.id, { onDelete: 'cascade' }),
    targetWorkItemId: uuid('target_work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    score: real('score').notNull(),
    method: text('method').notNull().default('embedding'),
    aiVerdict: text('ai_verdict'),
    reason: text('reason'),
    dismissedBy: uuid('dismissed_by').references(() => people.id, { onDelete: 'set null' }),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('request_links_request_unique').on(t.requestId, t.targetRequestId).where(sql`${t.targetRequestId} is not null`),
    uniqueIndex('request_links_item_unique').on(t.requestId, t.targetWorkItemId).where(sql`${t.targetWorkItemId} is not null`),
    index('request_links_target_request_idx').on(t.targetRequestId),
    check('request_links_one_target', sql`(${t.targetRequestId} is null) <> (${t.targetWorkItemId} is null)`),
    check('request_links_kind_check', sql`${t.kind} in (${list(RequestLinkKind.options)})`),
    check('request_links_method_check', sql`${t.method} in (${list(RequestLinkMethod.options)})`),
    check('request_links_verdict_check', sql`${t.aiVerdict} is null or ${t.aiVerdict} in ('same', 'related', 'different')`),
  ],
)

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    link: text('link'),
    dedupeKey: text('dedupe_key'),
    /** A meeting invite, update or cancellation (1.68.0): the .ics the email carries, as it was when sent. */
    ics: text('ics'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check('notifications_kind_check', sql`${t.kind} in (${list(NotificationKind.options)})`),
    uniqueIndex('notifications_dedupe_unique')
      .on(t.personId, t.dedupeKey)
      .where(sql`${t.dedupeKey} is not null`),
    index('notifications_person_read_idx').on(t.personId, t.readAt, t.createdAt),
  ],
)

export const attachments = pgTable(
  'attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    storageKey: text('storage_key').notNull().unique(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    noAi: boolean('no_ai').notNull().default(false),
    extractedText: text('extracted_text'),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Set on defect files only (Yoda Tester): noAi when from a production site or sensitive; removable, purged by retention. */
    role: text('role'),
    /** When a defect file's object was removed (by a person or retention); the row stays. */
    purgedAt: timestamp('purged_at', { withTimezone: true }),
    /** A defect screenshot or video (1.38): its place in the report's gallery, caption and page. */
    capture: jsonb('capture').$type<DefectCaptureInfo>(),
    /**
     * `draft`: a file an agent task handed back (§9) until its result is kept, listed on the task's card; or
     * (1.117.11, no agent task) a file in a person's unsent task draft: only its uploader sees it until they submit.
     */
    agentTaskId: uuid('agent_task_id').references((): AnyPgColumn => agentTasks.id, { onDelete: 'cascade' }),
    draft: boolean('draft').notNull().default(false),
    format: text('format'),
    title: text('title'),
    /** The PDF render the portal previews for this file (a pptx / docx / xlsx). */
    previewAttachmentId: uuid('preview_attachment_id').references((): AnyPgColumn => attachments.id, { onDelete: 'set null' }),
    /**
     * A file a workflow step's runner handed back through `out/` (a filled template): stored while the run is live,
     * then the task's result file when the run's result is accepted, removed when it is not.
     */
    runId: uuid('run_id').references((): AnyPgColumn => agentRuns.id, { onDelete: 'set null' }),
    /** A file of a discussion topic (1.58): a deck may show it (an image) or read it (its text). */
    discussionId: uuid('discussion_id').references((): AnyPgColumn => discussions.id, { onDelete: 'set null' }),
    /**
     * 1.122.0 (knowledge/screen.ts): what screening decided about the file; null = not decided (waiting, or a file that is
     * never screened, see `knowledgeView`). `knowledge_reason` with a null state says why the last try did not finish.
     */
    knowledgeState: text('knowledge_state'),
    knowledgeReason: text('knowledge_reason'),
    /** The AI's own words for leaving it out (team language). */
    knowledgeNote: text('knowledge_note'),
    knowledgeBy: text('knowledge_by'),
    knowledgePersonId: uuid('knowledge_person_id').references(() => people.id, { onDelete: 'set null' }),
    /** The model that decided. */
    knowledgeModel: text('knowledge_model'),
    /** When it was decided, or last tried. */
    knowledgeAt: timestamp('knowledge_at', { withTimezone: true }),
    /** `knowledge_entries.lineage_id` of the entry that holds the file (its summary or its text): any version of it. */
    knowledgeLineageId: uuid('knowledge_lineage_id'),
    /** SHA-256 of the extracted text, set when the file is screened: the same text is never screened twice. */
    contentHash: text('content_hash'),
    /** Handed in from outside Yoda, or copied from a request: not staff's own file although a staff member's name is on it. */
    origin: text('origin'),
  },
  (t) => [
    check('attachments_knowledge_state_check', sql`${t.knowledgeState} in (${list(StoredKnowledgeState.options)})`),
    check('attachments_knowledge_by_check', sql`${t.knowledgeBy} in (${list(AttachmentKnowledgeBy.options)})`),
    check('attachments_origin_check', sql`${t.origin} in ('outside', 'request')`),
    index('attachments_project_created_idx').on(t.projectId, t.createdAt).where(sql`${t.projectId} is not null`),
    index('attachments_knowledge_lineage_idx').on(t.knowledgeLineageId).where(sql`${t.knowledgeLineageId} is not null`),
    check('attachments_owner_check', sql`${t.projectId} is not null or ${t.conversationId} is not null`),
    check('attachments_format_check', sql`${t.format} in (${list(ArtifactFormat.options)})`),
    index('attachments_agent_task_idx').on(t.agentTaskId).where(sql`${t.agentTaskId} is not null`),
    check('attachments_role_check', sql`${t.role} in (${list(StoredAttachmentRole.options)})`),
  ],
)

export const knowledgeEntries = pgTable(
  'knowledge_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    lineageId: uuid('lineage_id').notNull(),
    version: integer('version').notNull(),
    scope: text('scope').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceRef: text('source_ref'),
    noAi: boolean('no_ai').notNull().default(false),
    attachmentId: uuid('attachment_id').references(() => attachments.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by').references(() => people.id),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** When a person confirmed it or a refresh re-checked it; due for review counts from here (else created_at). */
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    /** What it rests on (repo files at a commit, web pages, other entries); a push to a cited file marks it due. */
    sources: jsonb('sources').$type<KnowledgeSource[]>().notNull().default(sql`'[]'::jsonb`),
    /** Due for review now, whatever its age (a cited source changed); cleared when checked or replaced. */
    dueAt: timestamp('due_at', { withTimezone: true }),
    dueReason: text('due_reason'),
    /** A proposed new version (a draft in its own lineage): the live entry it would replace once accepted. */
    supersedesId: uuid('supersedes_id').references((): AnyPgColumn => knowledgeEntries.id, { onDelete: 'set null' }),
    /** Decision records (1.58): the topic (ประเด็นหารือ) the entry records. */
    discussionId: uuid('discussion_id').references((): AnyPgColumn => discussions.id, { onDelete: 'set null' }),
    /** `active` / `open` (ประเด็นเปิด) / `superseded` for decision records; null for other entries. */
    decisionState: text('decision_state'),
    /** The decision record that replaced this one (แทนที่ข้อตัดสินใจเดิม), and when. */
    replacedById: uuid('replaced_by_id').references((): AnyPgColumn => knowledgeEntries.id, { onDelete: 'set null' }),
    replacedAt: timestamp('replaced_at', { withTimezone: true }),
    /**
     * Work across projects phase C (1.112.0, D11): who reads a project entry beyond its project: `related` (projects
     * with an active relation to it) or `department` (all staff). "Do not send to AI" entries never reach their AI.
     */
    share: text('share').notNull().default('none'),
    /** 1.118.0: a proposal (`supersedes_id`) that the entry is no longer true; accepting it takes the entry out of use. */
    proposes: text('proposes').$type<'retire'>(),
    /** 1.118.0: why the AI proposes the draft; cleared once a person confirms it. */
    proposalReason: text('proposal_reason'),
    /** 1.118.0: `design`: the project's one design document (packages/shared design-system.ts). */
    topic: text('topic').$type<'design'>(),
  },
  (t) => [
    check('knowledge_entries_proposes_check', sql`${t.proposes} is null or (${t.proposes} = 'retire' and ${t.status} = 'draft')`),
    check('knowledge_entries_topic_check', sql`${t.topic} is null or ${t.topic} = 'design'`),
    index('knowledge_entries_design_idx').on(t.projectId).where(sql`${t.topic} is not null and ${t.supersededAt} is null`),
    check('knowledge_entries_scope_check', sql`${t.scope} in (${list(KnowledgeScope.options)})`),
    check('knowledge_entries_share_check', sql`${t.share} in (${list(KnowledgeShare.options)})`),
    check('knowledge_entries_share_scope_check', sql`${t.share} = 'none' OR ${t.scope} = 'project'`),
    index('knowledge_entries_shared_idx').on(t.projectId).where(sql`${t.share} <> 'none' AND ${t.supersededAt} IS NULL`),
    check('knowledge_entries_type_check', sql`${t.type} in (${list(KnowledgeType.options)})`),
    check('knowledge_entries_status_check', sql`${t.status} in (${list(KnowledgeStatus.options)})`),
    check('knowledge_entries_source_kind_check', sql`${t.sourceKind} in (${list(SourceKind.options)})`),
    check(
      'knowledge_entries_scope_ids_check',
      sql`(${t.scope} = 'department' AND ${t.projectId} IS NULL AND ${t.workItemId} IS NULL)
        OR (${t.scope} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.workItemId} IS NULL)
        OR (${t.scope} = 'work_item' AND ${t.projectId} IS NOT NULL AND ${t.workItemId} IS NOT NULL)`,
    ),
    unique('knowledge_entries_lineage_version_unique').on(t.lineageId, t.version),
    uniqueIndex('knowledge_entries_one_live_version')
      .on(t.lineageId)
      .where(sql`${t.supersededAt} is null`),
    index('knowledge_entries_title_trgm_idx').using('gin', t.title.op('gin_trgm_ops')),
    index('knowledge_entries_body_trgm_idx').using('gin', t.body.op('gin_trgm_ops')),
    index('knowledge_entries_attachment_idx').on(t.attachmentId).where(sql`${t.attachmentId} is not null`),
    index('knowledge_entries_supersedes_idx').on(t.supersedesId).where(sql`${t.supersedesId} is not null`),
    index('knowledge_entries_discussion_idx').on(t.discussionId).where(sql`${t.discussionId} is not null`),
    check('knowledge_entries_decision_state_check', sql`${t.decisionState} is null or ${t.decisionState} in (${list(DecisionState.options)})`),
  ],
)

/**
 * Knowledge capture (1.48): a stable point of a work item's work (a task the workflow marks with `capture`, the code
 * merging, a decision) that Yoda turns into project knowledge. The `knowledge-capture` job (one per work item, batched)
 * drafts each queued capture as a new project entry or a proposed new version of an existing one (`entry_id`, with
 * `target_id` the entry it updates); people confirm or drop it on the work item. `source_ref` makes a trigger
 * idempotent (a task id, `mr:<id>`, `discussion:<id>`, an event id).
 */
export const knowledgeCaptures = pgTable(
  'knowledge_captures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Null for a topic's decision record (1.58), which has `discussion_id` instead. */
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    discussionId: uuid('discussion_id').references((): AnyPgColumn => discussions.id, { onDelete: 'cascade' }),
    /** The task whose acceptance captured (its role decides who confirms); null for decisions and merges without one. */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    kind: text('kind').notNull(),
    sourceRef: text('source_ref').notNull(),
    state: text('state').notNull().default('queued'),
    reason: text('reason'),
    /** Small material taken when it was queued (a decision's text, a send-back reason, a merged commit). */
    material: jsonb('material').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    /** Who triggered it (a decision's maker); may confirm it too. */
    actorId: uuid('actor_id').references(() => people.id, { onDelete: 'set null' }),
    /** The current version of the AI draft (a new entry, or a proposal with supersedes_id). */
    entryId: uuid('entry_id').references(() => knowledgeEntries.id, { onDelete: 'set null' }),
    /** The live entry the draft updates (its lineage's version when drafted); null for a new entry. */
    targetId: uuid('target_id').references(() => knowledgeEntries.id, { onDelete: 'set null' }),
    confidence: text('confidence'),
    decidedBy: uuid('decided_by').references(() => people.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** When the job sent this capture to the AI (one value per call, shared by its batch): the project's daily call cap counts these. */
    calledAt: timestamp('called_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('knowledge_captures_kind_check', sql`${t.kind} in (${list(KnowledgeCaptureKind.options)})`),
    check('knowledge_captures_state_check', sql`${t.state} in (${list(KnowledgeCaptureState.options)})`),
    check('knowledge_captures_confidence_check', sql`${t.confidence} is null or ${t.confidence} in ('high', 'medium', 'low')`),
    unique('knowledge_captures_source_unique').on(t.workItemId, t.kind, t.sourceRef),
    unique('knowledge_captures_topic_source_unique').on(t.discussionId, t.kind, t.sourceRef),
    check('knowledge_captures_owner_check', sql`${t.workItemId} is not null or ${t.discussionId} is not null`),
    index('knowledge_captures_entry_idx').on(t.entryId).where(sql`${t.entryId} is not null`),
    index('knowledge_captures_queued_idx').on(t.workItemId).where(sql`${t.state} = 'queued'`),
    index('knowledge_captures_called_idx').on(t.projectId, t.calledAt).where(sql`${t.calledAt} is not null`),
  ],
)

export const knowledgeChunks = pgTable(
  'knowledge_chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entryId: uuid('entry_id')
      .notNull()
      .references(() => knowledgeEntries.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
    text: text('text').notNull(),
    embedding: vector('embedding', { dimensions: 1024 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('knowledge_chunks_entry_idx_unique').on(t.entryId, t.idx),
    index('knowledge_chunks_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
    index('knowledge_chunks_text_trgm_idx').using('gin', t.text.op('gin_trgm_ops')),
  ],
)

export const aiCalls = pgTable(
  'ai_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    /** The work item a call without a task was about (phase planning), for the coordinator's budget (1.57). */
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    job: text('job').notNull(),
    /** The feature that called (task views phase B: `briefing`, `task-ask`), for the usage breakdown; null before. */
    feature: text('feature'),
    provider: text('provider'),
    model: text('model'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    ok: boolean('ok').notNull(),
    error: text('error'),
    /** Multi-step chat calls (1.41.0): model steps, wall-clock milliseconds and why the loop ended (`ChatStopReason`). */
    steps: integer('steps'),
    durationMs: integer('duration_ms'),
    stopReason: text('stop_reason'),
    /**
     * Secretary replies (1.47.1): the conversation history sent with the question: messages looked at, sent and
     * dropped (retries, stale, unrelated, old cards), characters sent, and whether it started a new topic.
     */
    history: jsonb('history').$type<Record<string, number | boolean>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ai_calls_project_created_idx').on(t.projectId, t.createdAt),
    index('ai_calls_task_created_idx').on(t.taskId, t.createdAt),
    index('ai_calls_work_item_idx').on(t.workItemId),
  ],
)

/**
 * 1.84.0: translations of text a runner or an AI step wrote in the working language into the team language, cached per
 * project by the hash of the masked source text, the target language and the prompt version, so a text read again (a
 * retry, a re-render) costs nothing. `state` makes it single-flight: `pending` while one call translates it, `failed`
 * (no usable translation) for an hour, so a text the model cannot translate is not paid for again and again.
 */
export const aiTranslations = pgTable('ai_translations', {
  hash: text('hash').primaryKey(),
  lang: text('lang').notNull(),
  /** The translation (with the code placeholders of the masked source); null while pending or after a failure. */
  text: text('text'),
  state: text('state').$type<'pending' | 'done' | 'failed'>().notNull().default('done'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * 1.84.0: the original a stored translation was made from, kept by core only (never in the text, which people and
 * agents can write). Insert-only, one row per translation, under a random id the text's mark carries
 * (`<!--yoda-translated:ID-->`). A reader checks the row's project and `textHash` (the exact text shown) too, so a
 * copied or forged id, or a text edited since, finds nothing, and no later write can change an original.
 */
export const aiOriginals = pgTable('ai_originals', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** `sha256(shownText)` of the text the mark ends. */
  textHash: text('text_hash').notNull(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  lang: text('lang').notNull(),
  original: text('original').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * 1.84.0: what translation used, in the database so every core process counts the same (security re-review of PR
 * #166, B and E). `call`: model calls reserved before they are made (`parts` of a text), for the daily cap per project
 * and the share per actor. `request`: on-demand translations, for the per-person and per-run rate limits; `lookup`: reads of an original. Kept two days.
 */
export const aiTranslationLog = pgTable(
  'ai_translation_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    /** Who it is for: `person:<id>` (on demand) or `runner:<id>` (a runner's text). */
    actor: text('actor'),
    runId: uuid('run_id'),
    kind: text('kind').$type<'call' | 'request' | 'lookup'>().notNull(),
    parts: integer('parts').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ai_translation_log_project_idx').on(t.projectId, t.kind, t.createdAt), index('ai_translation_log_actor_idx').on(t.actor, t.kind, t.createdAt)],
)

/**
 * A failed or refused AI gateway call (1.40), for the admin's error log: the feature that called, the stable error
 * class and the provider's one-line message with secrets redacted (never the prompt). Kept 30 days. The id is the
 * request id the chat's failure links to.
 */
export const aiFailures = pgTable(
  'ai_failures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    feature: text('feature').notNull(),
    job: text('job'),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    provider: text('provider'),
    model: text('model'),
    errorClass: text('error_class').notNull(),
    message: text('message'),
    latencyMs: integer('latency_ms'),
    /** An agentic chat run (1.41): the steps it started and why it stopped (e.g. timeout, step_limit). */
    steps: integer('steps'),
    stopReason: text('stop_reason'),
  },
  (t) => [index('ai_failures_created_idx').on(t.createdAt)],
)

/** Department-wide settings: a single row (id 1), seeded by its migration. */
export const departmentSettings = pgTable(
  'department_settings',
  {
    id: integer('id').primaryKey().default(1),
    /** Monthly budget for project-less AI calls (null = no limit). */
    aiBudgetUsd: numeric('ai_budget_usd', { precision: 12, scale: 2 }),
    /** The optional fun touches in the portal (mark, wise-master microcopy, easter egg); cosmetic only. */
    funMode: boolean('fun_mode').notNull().default(true),
    /** Badges and streaks on each person's own progress panel (task views D10): off until an admin turns them on. */
    badges: boolean('badges').notNull().default(false),
    /** Monthly runner minutes for agent tasks across the department (D10, null = no limit). */
    runnerMinutesBudget: integer('runner_minutes_budget'),
    /** 1.122.3: monthly runner minutes of each project that follows the default. */
    projectRunnerMinutes: integer('project_runner_minutes').notNull().default(3000),
    /**
     * 1.126.0 (admins): since when an admin may approve a server plan they asked for, alone (null: off, the default). An
     * approval given alone before this moment no longer counts, so turning the setting off ends them for good.
     */
    oneAdminSince: timestamp('one_admin_since', { withTimezone: true }),
    /**
     * 1.127.0 (admins): may the AI look at servers: `off`, `readers` (Yoda's own fixed readers) or `commands` (also ones it
     * writes, in a sandbox). The infra runner has its own switch; the lower of the two counts.
     */
    serverLook: text('server_look').notNull().default('off'),
    /** How a patient number looks here (`#` is a digit): an output with one ends the session and is not sent. */
    serverLookPatientNumber: text('server_look_patient_number').notNull().default(''),
    /** 1.128.0 (admins): may an AI write a plan after a look? A switch of its own: agreeing to reading is not agreeing to this. */
    serverPropose: boolean('server_propose').notNull().default(false),
    /** Workflow policy (workflow customization D5, admins): extra request type floors and hidden built-ins. */
    workflowPolicy: jsonb('workflow_policy').$type<WorkflowPolicy>().notNull().default(sql`'{"requestTypeFloors":{},"hidden":[]}'::jsonb`),
    /** The secretary's agentic limits per reply (1.41.0): most tool steps and seconds, and the reasoning level. */
    chatAgent: jsonb('chat_agent').$type<ChatAgentSettings>().notNull().default(sql`'{"maxSteps":30,"maxSeconds":240,"maxTokens":200000,"reasoning":"medium"}'::jsonb`),
    /** Agentic steps (1.63.0, admins): `{}` reads as the defaults (StepAgentSettings). */
    stepAgent: jsonb('step_agent').$type<Partial<StepAgentSettings>>().notNull().default(sql`'{}'::jsonb`),
    /** The phase coordinator (D6): the kill switch and the default caps per item. */
    coordinator: jsonb('coordinator').$type<DepartmentCoordinator>().notNull().default(sql`'{"killSwitch":false,"capUsd":15,"capRunnerMinutes":600}'::jsonb`),
    /** บันทึกงาน (1.66.0, admins): the reminder default and the edit window; `{}` reads as the defaults. */
    timesheet: jsonb('timesheet').$type<Partial<TimesheetSettings>>().notNull().default(sql`'{}'::jsonb`),
    /** เวลาทำงาน (1.69.0, admins): the free-time finder's days and hours; null reads as `OFFICE_HOURS_DEFAULT`. */
    officeHours: jsonb('office_hours').$type<OfficeHours>(),
    /** บุคลากรและสมรรถนะ (staff directory, admins): off by default (D2); every /hr route answers 404 while off. */
    staffModule: boolean('staff_module').notNull().default(false),
    /** Request triage phase B (1.111.0, §8.1): the similarity thresholds; `{}` reads as the defaults. */
    requestSimilarity: jsonb('request_similarity').$type<Partial<RequestSimilarity>>().notNull().default(sql`'{}'::jsonb`),
    /** HR AI (1.74.0, §7.3): off hides every HR AI feature; the module works fully by hand. */
    hrAi: boolean('hr_ai').notNull().default(false),
    /** Which models may read HR text (D7): `self_hosted` (the default) or the department's draft model. */
    hrAiModel: text('hr_ai_model').notNull().default('self_hosted'),
    /**
     * Hosts (besides loopback and private addresses) whose models count as self-hosted for HR AI, such as a compose
     * service name (`ollama`) or an internal DNS name. Admin-entered; matched exactly, case-insensitively.
     */
    hrAiHosts: text('hr_ai_hosts').array().notNull().default(sql`'{}'::text[]`),
    /**
     * The draft model HR AI last saw (provider, type, host, model, as canonical JSON): a change while HR AI is on is
     * audited and sent to the HR admins (D7).
     */
    hrAiDraft: text('hr_ai_draft'),
    /**
     * 1.88.0 (security review M2): automatic links by the directory's `employee_id` held for an HR admin since an
     * admin changed where the claim comes from; null = links as usual. Cleared by an HR admin.
     */
    claimLinksHeld: jsonb('claim_links_held').$type<ClaimLinksHeld>(),
    /** 1.88.0: the built-in Keycloak directory's last manual sync (System settings → Sign-in → Directory). */
    directoryLastSync: jsonb('directory_last_sync').$type<DirectorySyncResult>(),
    /** 1.88.0: the employee-ID attribute and server Yoda saved last; a different one in Keycloak holds claim links. */
    directoryEmployeeSource: jsonb('directory_employee_source').$type<{ attribute: string; target: string; pending?: boolean }>(),
    /** Phase 3 (1.75.0): the fewest approved skills a team plan chooses per competency a track needs (HR admins). */
    hrPlanMinSkills: integer('hr_plan_min_skills').notNull().default(2),
    /** Phase 4 (1.76.0): fiscal years after leaving that evidence files and free text are kept (D17; HR admins). */
    hrEvidenceRetentionYears: integer('hr_evidence_retention_years').notNull().default(2),
    updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('department_settings_single_row', sql`${t.id} = 1`),
    check('department_settings_server_look_check', sql`${t.serverLook} in (${list(LookMode.options)})`),
    check('department_settings_hr_ai_model_check', sql`${t.hrAiModel} in (${list(HrAiModel.options)})`),
  ],
)

export const projectRepos = pgTable(
  'project_repos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** GitLab project id or GitHub repository id (bigint: GitHub's ids are past one billion and growing). */
    externalId: bigint('external_id', { mode: 'number' }).notNull(),
    pathWithNamespace: text('path_with_namespace').notNull(),
    webUrl: text('web_url').notNull(),
    /** Null for an empty GitLab project (no commits yet). */
    defaultBranch: text('default_branch'),
    addedBy: uuid('added_by').references(() => people.id, { onDelete: 'set null' }),
    /**
     * The code host connection calls for this repo use (1.9.0). Nullable until the boot step has backfilled the
     * repos linked before 1.9.0 onto the legacy connection.
     */
    connectionId: uuid('connection_id').references((): AnyPgColumn => codeHostConnections.id, { onDelete: 'restrict' }),
    /** GitHub App repos: the installation whose token reaches it (null for GitLab and token connections). */
    installationId: bigint('installation_id', { mode: 'number' }),
    /** Large projects D11: the repo's dev profile from the project settings (a `.yoda/dev.yml` in the repo wins). */
    devProfile: jsonb('dev_profile').$type<StoredDevProfile>(),
    /** 1.67.0: what the repository is in the project (a person's words), read when a change is planned across repos. */
    role: text('role'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Per connection: the same GitLab project id on two GitLabs is two projects (one host's connections are kept
    // apart by the link route, under the project lock).
    unique('project_repos_project_connection_gitlab_unique').on(t.projectId, t.connectionId, t.externalId).nullsNotDistinct(),
    index('project_repos_connection_idx').on(t.connectionId),
  ],
)

/** `work_item_repos.imported_identities` (1.47.0). */
export type ImportedIdentities = { authors: { emails: string[]; login: string | null; id: number | null }[]; complete: boolean }

export const workItemRepos = pgTable(
  'work_item_repos',
  {
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => projectRepos.id, { onDelete: 'cascade' }),
    issueIid: integer('issue_iid'),
    issueUrl: text('issue_url'),
    /** Hash of the last section pushed to the issue; a push happens only when it changes. */
    sectionHash: text('section_hash'),
    syncStatus: text('sync_status').notNull().default('pending'),
    syncError: text('sync_error'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    /**
     * 1.47.0: a branch made outside Yoda, imported into the item: its code tasks work on it instead of a `yoda/…`
     * branch. Null for Yoda's own branch. At most one per item, and a branch belongs to one item.
     */
    importedBranch: text('imported_branch'),
    /** The branch head when it was imported (the preview the person saw). */
    importedHeadSha: text('imported_head_sha'),
    /** Who wrote it: the merge request's author, else the head commit's (a code host login or name). */
    importedAuthor: text('imported_author'),
    /**
     * Everyone who wrote the branch when it was imported, as the code host reports them: one entry per distinct writer
     * (a commit's author and committer emails with the author's host login and user id where the host gives them; the
     * merge request's author by login and id). `complete` is false when the host's commit list was cut or could not be
     * read. People are matched by email or host login at read time (never by display name); all of them count as
     * implementers of the item (the merge gate).
     */
    importedIdentities: jsonb('imported_identities').$type<ImportedIdentities>(),
    /**
     * The code host repository the branch lives in, across projects: `<host>/<host repo id>` (two projects may link
     * the same repository; a branch is imported into one work item of one of them).
     */
    importedRepoKey: text('imported_repo_key'),
    importedBy: uuid('imported_by').references(() => people.id, { onDelete: 'set null' }),
    importedAt: timestamp('imported_at', { withTimezone: true }),
    /**
     * Work across repositories (1.67.0): does the change need this repository (`change`), or not (`no_change`, with
     * the reason, shown on the task page)? Null: not decided, which counts as needing work. `scopeOrder`: its place in
     * the order of work (1 first); `scopeBy`: the person who decided (null with `scopeSource` `ai`).
     */
    scope: text('scope'),
    scopeReason: text('scope_reason'),
    scopeOrder: integer('scope_order'),
    scopeSource: text('scope_source'),
    scopeBy: uuid('scope_by').references(() => people.id, { onDelete: 'set null' }),
    scopeAt: timestamp('scope_at', { withTimezone: true }),
    /**
     * 1.79.0 (docs/design/repo-order-and-mr-watch.md): the planned repositories this one waits for (their merge request
     * open, without conflicts, its pipeline green, or merged) before its work starts. Null: every planned repository
     * before it in the order of work (the plan's default, one after another); empty: none (it may run in parallel).
     */
    scopeAfter: uuid('scope_after').array(),
    /**
     * 1.79.0: a PM (or lead) let the work that waits for this repository go on although it is not ready (a red pipeline
     * that is known flaky, a conflict a person resolves later). Cleared by a person, or when the repository leaves the plan.
     */
    proceedAt: timestamp('proceed_at', { withTimezone: true }),
    proceedBy: uuid('proceed_by').references(() => people.id, { onDelete: 'set null' }),
    proceedReason: text('proceed_reason'),
    /**
     * The merge request and head commit the "go on" was given for (security review L4): it holds only while the
     * repository's merge request and its head are the same; a new push or another merge request needs a new decision.
     */
    proceedMrId: uuid('proceed_mr_id'),
    proceedHeadSha: text('proceed_head_sha'),
    /**
     * 1.79.1: every open merge request of the repository (on the item and its phases) and its head commit when the
     * "go on" was given. It holds while that set is the same: a push to any of them, or a new one, needs a new decision.
     */
    proceedHeads: jsonb('proceed_heads').$type<Record<string, string | null>>(),
  },
  (t) => [
    primaryKey({ columns: [t.workItemId, t.repoId] }),
    check('work_item_repos_scope_check', sql`${t.scope} is null or ${t.scope} in ('change', 'no_change')`),
    check('work_item_repos_scope_source_check', sql`${t.scopeSource} is null or ${t.scopeSource} in ('ai', 'person')`),
    check('work_item_repos_sync_status_check', sql`${t.syncStatus} in (${list(IssueSyncStatus.options)})`),
    // A GitLab issue belongs to at most one work item.
    uniqueIndex('work_item_repos_repo_issue_unique').on(t.repoId, t.issueIid).where(sql`${t.issueIid} is not null`),
    // 1.47.0: an imported branch (of a code host repository, whichever project links it) belongs to one work item, and
    // an item imports at most one branch.
    uniqueIndex('work_item_repos_host_branch_unique').on(t.importedRepoKey, t.importedBranch).where(sql`${t.importedBranch} is not null`),
    uniqueIndex('work_item_repos_item_branch_unique').on(t.workItemId).where(sql`${t.importedBranch} is not null`),
  ],
)

export const mergeRequests = pgTable(
  'merge_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => projectRepos.id, { onDelete: 'cascade' }),
    mrIid: integer('mr_iid').notNull(),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    url: text('url').notNull(),
    state: text('state').notNull(),
    sourceBranch: text('source_branch').notNull(),
    /** The head commit (GitHub checks are per commit); null for GitLab MRs recorded before 1.14. */
    headSha: text('head_sha'),
    /** The commit that landed on the target branch (merge or squash commit), once merged; null when the host did not say. */
    mergeCommitSha: text('merge_commit_sha'),
    /** 1.76.0: the author's login on the host, when the host said (GitHub, GitLab's open hook, reconcile); null otherwise. */
    authorLogin: text('author_login'),
    draft: boolean('draft').notNull().default(false),
    pipeline: text('pipeline').notNull().default('none'),
    /**
     * 1.79.2: the commit `pipeline` is the state of (a pipeline webhook's sha, the checks read, the host's head pipeline).
     * Null: never read (merge requests recorded before 1.79.2). Readiness trusts `pipeline` only for the current head.
     */
    pipelineSha: text('pipeline_sha'),
    /** 1.79.2: when Yoda first read a pipeline state for `pipelineSha`, and when it last read one. */
    pipelineShaAt: timestamp('pipeline_sha_at', { withTimezone: true }),
    pipelineCheckedAt: timestamp('pipeline_checked_at', { withTimezone: true }),
    /** Large projects §4.3: the branch it merges into, and its health as the host last reported it. */
    targetBranch: text('target_branch'),
    behindBy: integer('behind_by'),
    hasConflicts: boolean('has_conflicts').notNull().default(false),
    changedFiles: text('changed_files').array().notNull().default(sql`'{}'::text[]`),
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    /** 1.128.5: when Yoda last asked the host about it, answered or not (the back-off of the sweep, the limit of "check again"). */
    hostAskedAt: timestamp('host_asked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('merge_requests_repo_iid_unique').on(t.repoId, t.mrIid),
    index('merge_requests_work_item_idx').on(t.workItemId),
    check('merge_requests_state_check', sql`${t.state} in (${list(MergeRequestState.options)})`),
    check('merge_requests_pipeline_check', sql`${t.pipeline} in (${list(PipelineStatus.options)})`),
  ],
)

/**
 * 1.110.0: a branch Yoda created on a code host for a work item (a runner's push made it), with the last commit Yoda
 * pushed to it. Cancelling the work deletes it only while its head is still that commit (nobody's later commits are
 * lost), never a protected or default branch; otherwise it is kept and why is recorded. A branch with no row here
 * (an imported branch, one pushed before 1.110.0) is never deleted. `state`: `live`, `deleted`, `kept` (why in
 * `keptReason`) or `gone` (already deleted on the host).
 */
export const workItemBranches = pgTable(
  'work_item_branches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => projectRepos.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    /** The run whose push created it (null once the run is gone). */
    runId: uuid('run_id').references((): AnyPgColumn => agentRuns.id, { onDelete: 'set null' }),
    lastPushedSha: text('last_pushed_sha').notNull(),
    pushedAt: timestamp('pushed_at', { withTimezone: true }).notNull().defaultNow(),
    state: text('state').notNull().default('live'),
    keptReason: text('kept_reason'),
    cleanedAt: timestamp('cleaned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('work_item_branches_item_repo_branch_unique').on(t.workItemId, t.repoId, t.branch),
    index('work_item_branches_repo_branch_idx').on(t.repoId, t.branch),
    check('work_item_branches_state_check', sql`${t.state} in ('live', 'deleted', 'kept', 'gone')`),
  ],
)

/** De-duplicates webhook deliveries by `X-Gitlab-Event-UUID`. */
export const gitlabDeliveries = pgTable('gitlab_deliveries', {
  eventUuid: text('event_uuid').primaryKey(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
})

/** GitLab settings: a single row (id 1), seeded by its migration. */
export const gitlabSettings = pgTable(
  'gitlab_settings',
  {
    id: integer('id').primaryKey().default(1),
    lastWebhookAt: timestamp('last_webhook_at', { withTimezone: true }),
  },
  (t) => [check('gitlab_settings_single_row', sql`${t.id} = 1`)],
)

export const agendas = pgTable(
  'agendas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title').notNull(),
    meetingAt: timestamp('meeting_at', { withTimezone: true }).notNull(),
    /** The end (1.68.0); older agendas got `meeting_at` + 60 minutes. */
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    /**
     * Who is invited (1.58): people ids, no foreign key. Since 1.68.0 a read-only mirror of `meeting_attendees` (every
     * attendee but the chair), kept for one release, then dropped.
     */
    attendeeIds: uuid('attendee_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    /**
     * Who chairs the meeting (1.58): its creator unless an agenda editor names another member of staff. A chair manages
     * the actions and decision records of the meeting's topics only where they are also a PM or the lead of the topic's
     * stream (`canManageActions`): chairing never grants more than the person already has.
     */
    chairId: uuid('chair_id').references(() => people.id, {
      onDelete: 'set null',
    }),
    /** A project meeting (1.68.0): on the project's calendar, editable by its PMs. Null: a department meeting. */
    projectId: uuid('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    location: text('location').notNull().default(''),
    onlineUrl: text('online_url'),
    description: text('description').notNull().default(''),
    extraPoints: jsonb('extra_points')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** บันทึกการประชุม for the meeting as a whole (per-topic minutes stay on `agenda_items.notes`). */
    generalNotes: text('general_notes').notNull().default(''),
    state: text('state').notNull().default('scheduled'),
    visibility: text('visibility').notNull().default('staff'),
    reminderMinutes: integer('reminder_minutes')
      .array()
      .notNull()
      .default(sql`'{15}'::int[]`),
    /** The .ics SEQUENCE: bumped on every change attendees are told about. */
    sequence: integer('sequence').notNull().default(0),
    /** ประชุมประจำ (1.69.0): the series this meeting was made from, and the date the series planned it for. */
    seriesId: uuid('series_id').references(() => meetingSeries.id, { onDelete: 'set null' }),
    occurrenceDate: date('occurrence_date', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'agendas_state_check',
      sql`${t.state} in (${list(MeetingState.options)})`,
    ),
    check(
      'agendas_visibility_check',
      sql`${t.visibility} in (${list(MeetingVisibility.options)})`,
    ),
    check('agendas_ends_after_start', sql`${t.endsAt} > ${t.meetingAt}`),
    index('agendas_meeting_at_idx').on(t.meetingAt),
    index('agendas_project_idx').on(t.projectId, t.meetingAt),
    uniqueIndex('agendas_series_occurrence_idx').on(t.seriesId, t.occurrenceDate),
  ],
)

/** Who is invited to a meeting (1.68.0), with their role and answer. The chair has a row too (role `chair`). */
export const meetingAttendees = pgTable(
  'meeting_attendees',
  {
    agendaId: uuid('agenda_id')
      .notNull()
      .references(() => agendas.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('required'),
    response: text('response').notNull().default('pending'),
    comment: text('comment').notNull().default(''),
    respondedAt: timestamp('responded_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.agendaId, t.personId] }),
    check(
      'meeting_attendees_role_check',
      sql`${t.role} in (${list(AttendeeRole.options)})`,
    ),
    check(
      'meeting_attendees_response_check',
      sql`${t.response} in (${list(MeetingResponse.options)})`,
    ),
    index('meeting_attendees_person_idx').on(t.personId),
  ],
)

/** Meeting notification choices (1.68.0): the 08:00 'ประชุมวันนี้' digest, off unless turned on. */
export const meetingPrefs = pgTable('meeting_prefs', {
  personId: uuid('person_id')
    .primaryKey()
    .references(() => people.id, { onDelete: 'cascade' }),
  digest: boolean('digest').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
})

/** What each meeting of a series is made from (1.69.0): the first meeting's fields, its time of day and length. */
export type SeriesTemplate = {
  title: string
  /** Bangkok wall-clock start, HH:MM. */
  startTime: string
  minutes: number
  projectId: string | null
  location: string
  onlineUrl: string | null
  description: string
  extraPoints: string[]
  visibility: string
  reminderMinutes: number[]
  chairId: string | null
  attendeeIds: string[]
  optionalIds: string[]
}

/**
 * ประชุมประจำ (1.69.0, §4.6): a rule and a template. Its meetings exist as `agendas` rows `SERIES_AHEAD_DAYS` ahead,
 * topped up daily (`meeting-series`). "This and the ones after" ends a series (`until`) and starts a new one.
 */
export const meetingSeries = pgTable('meeting_series', {
  id: uuid('id').primaryKey().defaultRandom(),
  recurrence: jsonb('recurrence').$type<Recurrence>().notNull(),
  /** The same rule as an RRULE (RFC 5545), for other calendars. */
  rule: text('rule').notNull(),
  /** The first meeting's date (Bangkok). */
  startDate: date('start_date', { mode: 'string' }).notNull(),
  /** The last date a meeting may fall on (the rule's own end, or where "this and the ones after" cut it). */
  until: date('until', { mode: 'string' }),
  template: jsonb('template').$type<SeriesTemplate>().notNull(),
  /** Holiday dates skipped when the series invite went out (EXDATE). */
  skipped: date('skipped', { mode: 'string' })
    .array()
    .notNull()
    .default(sql`'{}'::date[]`),
  /** The series invite's .ics SEQUENCE. */
  sequence: integer('sequence').notNull().default(0),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => people.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** ไม่อยู่ (1.69.0, §4.7): a planning marker, not a leave request (D7). Others see only "ไม่อยู่". */
export const awayPeriods = pgTable(
  'away_periods',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    part: text('part').notNull().default('full'),
    kind: text('kind').notNull().default('leave'),
    note: text('note').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('away_periods_dates', sql`${t.endDate} >= ${t.startDate}`),
    check('away_periods_part_check', sql`${t.part} in (${list(AwayPart.options)})`),
    check('away_periods_kind_check', sql`${t.kind} in (${list(AwayKind.options)})`),
    index('away_periods_person_idx').on(t.personId, t.startDate),
  ],
)

/** วันหยุด (1.69.0): public holidays, kept by admins. */
export const holidays = pgTable('holidays', {
  date: date('date', { mode: 'string' }).primaryKey(),
  nameTh: text('name_th').notNull(),
  nameEn: text('name_en').notNull().default(''),
  updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Calendar feeds (1.69.0, §4.9): a secret address another calendar app subscribes to. Only the token's SHA-256 is
 * kept; the person revokes their own, admins any.
 */
export const calendarFeeds = pgTable(
  'calendar_feeds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    busyOnly: boolean('busy_only').notNull().default(false),
    /** A `me` feed with the person's own personal entries (1.71.0). Off for feeds made before. */
    includePersonal: boolean('include_personal').notNull().default(false),
    /** A `me` feed with the staff and competency cycle dates (1.74.0). Off unless the person asks for them. */
    includeHr: boolean('include_hr').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('calendar_feeds_token_idx').on(t.tokenHash),
    index('calendar_feeds_person_idx').on(t.personId),
    check('calendar_feeds_scope_check', sql`${t.scope} in (${list(CalendarFeedScope.options)})`),
    check('calendar_feeds_project_scope', sql`(${t.scope} = 'project') = (${t.projectId} is not null)`),
  ],
)

/**
 * นัดหมายส่วนตัว (1.71.0): a person's own calendar entries. Private to the owner (admins included): others meet them only
 * as busy time, with the title when the owner made the entry visible. All-day entries run from Bangkok midnight to
 * midnight after the last day. A repeat is expanded on read (nothing materialised); `skipped` holds the dates removed
 * from it. `series_parent_id` links an occurrence changed on its own to the entry it came from.
 */
export const personalEntries = pgTable(
  'personal_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    allDay: boolean('all_day').notNull().default(false),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    location: text('location').notNull().default(''),
    onlineUrl: text('online_url'),
    notes: text('notes').notNull().default(''),
    visibility: text('visibility').notNull().default('private'),
    busy: boolean('busy').notNull().default(true),
    reminderMinutes: integer('reminder_minutes')
      .array()
      .notNull()
      .default(sql`'{}'::int[]`),
    repeat: jsonb('repeat').$type<PersonalRepeat>(),
    /** The repeat's last date (its own `until`, or the date its `count` ends on); null: never ends or no repeat. */
    repeatUntil: date('repeat_until', { mode: 'string' }),
    skipped: date('skipped', { mode: 'string' })
      .array()
      .notNull()
      .default(sql`'{}'::date[]`),
    seriesParentId: uuid('series_parent_id').references((): AnyPgColumn => personalEntries.id, { onDelete: 'set null' }),
    source: text('source').notNull().default('web'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('personal_entries_times', sql`${t.endsAt} > ${t.startsAt}`),
    check('personal_entries_visibility_check', sql`${t.visibility} in (${list(PersonalVisibility.options)})`),
    check('personal_entries_source_check', sql`${t.source} in (${list(PersonalSource.options)})`),
    index('personal_entries_person_idx').on(t.personId, t.startsAt),
  ],
)

/**
 * The owner's history of their personal entries (1.71.0): what was created, changed or deleted, when and from where.
 * Only the owner reads it; it goes with the person.
 */
export const personalEntryLog = pgTable(
  'personal_entry_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    /** No foreign key: the history outlives a deleted entry. */
    entryId: uuid('entry_id').notNull(),
    action: text('action').notNull(),
    scope: text('scope'),
    occurrence: date('occurrence', { mode: 'string' }),
    via: text('via').notNull(),
    title: text('title').notNull(),
    changes: jsonb('changes').$type<Record<string, { from: unknown; to: unknown }>>().notNull().default({}),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('personal_entry_log_action_check', sql`${t.action} in (${list(PersonalLogAction.options)})`),
    check('personal_entry_log_scope_check', sql`${t.scope} is null or ${t.scope} in (${list(PersonalScope.options)})`),
    check('personal_entry_log_via_check', sql`${t.via} in (${list(PersonalSource.options)})`),
    index('personal_entry_log_person_idx').on(t.personId, t.at),
  ],
)

export const discussions = pgTable(
  'discussions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    stepKey: text('step_key'),
    question: text('question').notNull(),
    details: text('details').notNull().default(''),
    priority: text('priority').notNull().default('normal'),
    state: text('state').notNull().default('open'),
    brief: jsonb('brief'),
    raisedBy: uuid('raised_by')
      .notNull()
      .references(() => people.id),
    decision: text('decision'),
    decidedOptionKey: text('decided_option_key'),
    decidedBy: uuid('decided_by').references(() => people.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    agendaId: uuid('agenda_id').references(() => agendas.id, { onDelete: 'set null' }),
    agendaPosition: integer('agenda_position'),
    /** Finished by a person with a reason (1.58): a topic otherwise counts as finished once its actions are done. */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedBy: uuid('closed_by').references(() => people.id, { onDelete: 'set null' }),
    closeReason: text('close_reason'),
    /** The AI was asked to propose actions (1.58) and has not answered yet. */
    actionsRequestedAt: timestamp('actions_requested_at', { withTimezone: true }),
    /** AI action-proposal runs today (Bangkok day `actionRunsDay`): capped per topic per day (1.58). */
    actionRunsDay: date('action_runs_day', { mode: 'string' }),
    actionRuns: integer('action_runs').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('discussions_state_check', sql`${t.state} in (${list(DiscussionState.options)})`),
    check('discussions_priority_check', sql`${t.priority} in (${list(Priority.options)})`),
    index('discussions_work_item_state_idx').on(t.workItemId, t.state),
    index('discussions_project_state_idx').on(t.projectId, t.state),
  ],
)

/**
 * A discussion topic on one meeting (1.58): a topic can be on several meetings (continued, deferred), each time with
 * what the meeting needs (summary, options with votes, positions, the decision asked, the time to allow), then the
 * minutes and outcome; and its deck (state here, versions in `agenda_deck_versions`). `discussions.agenda_id` stays
 * the latest meeting the topic was put on.
 */
export const agendaItems = pgTable(
  'agenda_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agendaId: uuid('agenda_id')
      .notNull()
      .references(() => agendas.id, { onDelete: 'cascade' }),
    discussionId: uuid('discussion_id')
      .notNull()
      .references(() => discussions.id, { onDelete: 'cascade' }),
    position: integer('position').notNull().default(0),
    summary: text('summary').notNull().default(''),
    options: jsonb('options').$type<AgendaItemOption[]>().notNull().default(sql`'[]'::jsonb`),
    positions: text('positions').notNull().default(''),
    decisionNeeded: text('decision_needed').notNull().default(''),
    minutesAllowed: integer('minutes_allowed').notNull().default(15),
    notes: text('notes').notNull().default(''),
    outcome: text('outcome'),
    deckState: text('deck_state').notNull().default('none'),
    /** The AI run asked for: one slide (its key) or the whole deck (null), with the person's instruction. */
    deckRequest: jsonb('deck_request').$type<{ slideKey: string | null; instruction: string; by: string | null }>(),
    deckRequestedAt: timestamp('deck_requested_at', { withTimezone: true }),
    deckReason: text('deck_reason'),
    deckFailClass: text('deck_fail_class'),
    deckFailureId: uuid('deck_failure_id'),
    /** AI runs today (Bangkok day `deck_runs_day`), at most DECK_DAILY_RUNS. */
    deckRunsDay: text('deck_runs_day'),
    deckRuns: integer('deck_runs').notNull().default(0),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('agenda_items_agenda_discussion').on(t.agendaId, t.discussionId),
    index('agenda_items_discussion_idx').on(t.discussionId),
    check('agenda_items_outcome_check', sql`${t.outcome} in ('decided', 'continued', 'deferred', 'dropped')`),
    check('agenda_items_deck_state_check', sql`${t.deckState} in ('none', 'pending', 'ready', 'failed')`),
    check('agenda_items_minutes_check', sql`${t.minutesAllowed} between 5 and 180`),
  ],
)

/** Every version of an agenda item's deck (1.58): the newest is the current one; older ones can be restored. */
export const agendaDeckVersions = pgTable(
  'agenda_deck_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agendaItemId: uuid('agenda_item_id')
      .notNull()
      .references(() => agendaItems.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    deck: jsonb('deck').$type<Deck>().notNull(),
    origin: text('origin').notNull(),
    /** A plain deck: why it is not the AI one. */
    reason: text('reason'),
    model: text('model'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('agenda_deck_versions_item_version').on(t.agendaItemId, t.version),
    check('agenda_deck_versions_origin_check', sql`${t.origin} in ('ai', 'plain', 'person', 'restore')`),
  ],
)

/**
 * An action a topic or a meeting leads to (1.58): proposed by the AI from the decision and the minutes (or added by a
 * person), confirmed by a person, then tracked to done. See `@yoda/shared` topic-actions for the kinds.
 */
export const topicActions = pgTable(
  'topic_actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    discussionId: uuid('discussion_id')
      .notNull()
      .references(() => discussions.id, { onDelete: 'cascade' }),
    agendaId: uuid('agenda_id').references(() => agendas.id, { onDelete: 'set null' }),
    agendaItemId: uuid('agenda_item_id').references(() => agendaItems.id, { onDelete: 'set null' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    details: text('details').notNull().default(''),
    ownerId: uuid('owner_id').references(() => people.id, { onDelete: 'set null' }),
    dueDate: text('due_date'),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    /** Request triage (1.90.0): the request a confirmed `work_item` action filed (D6), while it waits in the inbox. */
    requestId: uuid('request_id').references((): AnyPgColumn => requests.id, { onDelete: 'set null' }),
    templateKey: text('template_key'),
    followDiscussionId: uuid('follow_discussion_id').references((): AnyPgColumn => discussions.id, { onDelete: 'set null' }),
    knowledgeId: uuid('knowledge_id').references(() => knowledgeEntries.id, { onDelete: 'set null' }),
    state: text('state').notNull().default('proposed'),
    source: text('source').notNull(),
    confidence: real('confidence'),
    autoNote: text('auto_note'),
    closedReason: text('closed_reason'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    confirmedBy: uuid('confirmed_by').references(() => people.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    overdueNotifiedAt: timestamp('overdue_notified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('topic_actions_discussion_idx').on(t.discussionId),
    index('topic_actions_owner_open_idx').on(t.ownerId).where(sql`${t.state} = 'open'`),
    index('topic_actions_agenda_idx').on(t.agendaId),
    check('topic_actions_kind_check', sql`${t.kind} in ('work_item', 'task', 'topic', 'todo', 'knowledge')`),
    check('topic_actions_state_check', sql`${t.state} in ('proposed', 'open', 'done', 'cancelled', 'rejected')`),
    check('topic_actions_source_check', sql`${t.source} in ('ai', 'person')`),
  ],
)

export const discussionResponses = pgTable(
  'discussion_responses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    discussionId: uuid('discussion_id')
      .notNull()
      .references(() => discussions.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => people.id),
    kind: text('kind').notNull(),
    optionKey: text('option_key'),
    text: text('text').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('discussion_responses_kind_check', sql`${t.kind} in (${list(DiscussionResponseKind.options)})`),
    uniqueIndex('discussion_responses_one_vote')
      .on(t.discussionId, t.authorId)
      .where(sql`${t.kind} = 'vote'`),
  ],
)

/** A machine that works AI tasks for its owner over MCP. Only the SHA-256 of its token is stored. */
export const runners = pgTable(
  'runners',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => people.id),
    /** The AI account of the runner's coding agent; null exactly for an infra runner, which runs no AI (1.116.3). */
    accountType: text('account_type'),
    capabilities: text('capabilities').array().notNull(),
    mode: text('mode').notNull(),
    maxConcurrent: integer('max_concurrent').notNull().default(1),
    workingHours: jsonb('working_hours').$type<WorkingHours>(),
    paused: boolean('paused').notNull().default(false),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    /** The version the runner last reported (its x-yoda-runner-version header); null before 1.21.2. */
    version: text('version'),
    /** What the runner last asked core for (repo keys, tool tags, write, files), for the runner queue (1.40). */
    lastPoll: jsonb('last_poll').$type<RunnerPoll>(),
    /** 1.124.0: an infra runner's auto-update as it last reported it (shown on the Runners page, decides nothing). */
    updateState: jsonb('update_state').$type<RunnerUpdateState>(),
    /** 1.124.0: this infra runner may update until then; the other runners of its site wait (runners/infra-update.ts). */
    updateTurnUntil: timestamp('update_turn_until', { withTimezone: true }),
    /** When that turn began: it is renewed for 3 hours at most. */
    updateTurnSince: timestamp('update_turn_since', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('runners_kind_check', sql`${t.kind} in (${list(RunnerKind.options)})`),
    check('runners_account_type_check', sql`${t.accountType} in (${list(AccountType.options)})`),
    check('runners_account_type_kind_check', sql`(${t.kind} = 'infra') = (${t.accountType} is null)`),
    check('runners_mode_check', sql`${t.mode} in (${list(RunnerMode.options)})`),
    check(
      'runners_capabilities_check',
      sql`cardinality(${t.capabilities}) > 0 and ${t.capabilities} <@ array[${list(RunnerCapability.options)}]::text[]`,
    ),
    check('runners_max_concurrent_check', sql`${t.maxConcurrent} between 1 and 4`),
    index('runners_owner_idx').on(t.ownerId),
  ],
)

/**
 * A one-time code that pairs a machine with a runner (`yoda-runner pair <url> <code>`): redeeming it gives the
 * runner a new token. Only the SHA-256 of the code is stored; it expires after 15 minutes and works once.
 */
export const runnerPairings = pgTable(
  'runner_pairings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runnerId: uuid('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** 1.114.0 (E3): an admin's code may also register one infra runner on the same machine (`role: 'infra'`). */
    infraAllowed: boolean('infra_allowed').notNull().default(false),
    /** The code's ceiling for that infra runner: whether it may run approved changes (`infra-apply`); an admin's choice. */
    infraApply: boolean('infra_apply').notNull().default(false),
    /** When that infra runner was registered (the code then allows no other). */
    infraUsedAt: timestamp('infra_used_at', { withTimezone: true }),
    /** The site an infra runner's key joins (E2); null: a site made from its network. */
    siteId: uuid('site_id').references((): AnyPgColumn => infraSites.id, { onDelete: 'set null' }),
  },
  (t) => [index('runner_pairings_runner_idx').on(t.runnerId)],
)

/** Runner settings: a single row (id 1), seeded by its migration. */
/** Audit of runner changes (1.41.1): created, edited (name, capabilities, mode, concurrency, hours, pause), revoked. */
export const runnerChanges = pgTable(
  'runner_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runnerId: uuid('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id').references(() => people.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    changes: jsonb('changes').$type<Record<string, { from: unknown; to: unknown }>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('runner_changes_runner_idx').on(t.runnerId, t.createdAt)],
)

export const runnerSettings = pgTable(
  'runner_settings',
  {
    id: integer('id').primaryKey().default(1),
    paused: boolean('paused').notNull().default(false),
    allowPersonalUnattended: boolean('allow_personal_unattended').notNull().default(false),
    /** D12: runners may run the agent's checks outside a sandbox container (an admin's choice; off). */
    allowUnsandboxedChecks: boolean('allow_unsandboxed_checks').notNull().default(false),
    /** D8: minutes a follow-up waits for the runner that holds its agent session (0: off). */
    affinityMinutes: integer('affinity_minutes').notNull().default(10),
    /** D10: a failed pipeline on an item's merge request starts an automatic fix (at most 2 per item per day). */
    autoFixPipelines: boolean('auto_fix_pipelines').notNull().default(true),
  },
  (t) => [
    check('runner_settings_single_row', sql`${t.id} = 1`),
    check('runner_settings_affinity_check', sql`${t.affinityMinutes} between 0 and 120`),
  ],
)

/**
 * D8/D9: the agent session of one code task of a work item (all its attempts): the runner that holds it (its kept
 * worktree and Claude session; null once dropped), the session id, the item's branch, and the agent's digest of what
 * it decided, tried and left open, which a fresh session elsewhere gets instead (never stored for a sensitive item).
 */
export const workSessions = pgTable(
  'work_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    templateTaskKey: text('template_task_key').notNull(),
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    sessionId: text('session_id').notNull(),
    branch: text('branch'),
    digest: jsonb('digest').$type<SessionDigest>(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('work_sessions_item_task_unique').on(t.workItemId, t.templateTaskKey), index('work_sessions_runner_idx').on(t.runnerId)],
)

/**
 * Work taken outside Yoda (code-agent-handoff §8.1, §14.4): one row each time a person takes a marked task out. A
 * code handoff (`channel: cli`) has a one-time code and a task-scoped token (hashes only); it holds the task while
 * `issued` or `open` (one per task) and ends `handed_back`, `released`, `revoked` or `expired`.
 */
export const taskHandoffs = pgTable(
  'task_handoffs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    channel: text('channel').notNull(),
    state: text('state').notNull(),
    agentKind: text('agent_kind'),
    contract: jsonb('contract').$type<ExpectedResult>().notNull(),
    codeHash: text('code_hash').unique(),
    codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }),
    codeUsedAt: timestamp('code_used_at', { withTimezone: true }),
    tokenHash: text('token_hash').unique(),
    tokenPrefix: text('token_prefix'),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => people.id, { onDelete: 'set null' }),
    revokeReason: text('revoke_reason'),
    /** The branch and, per repository, the base and the handed-back head. */
    repos: jsonb('repos').$type<{ repoId: string; branch: string; headSha?: string; noChange?: string }[]>().notNull().default(sql`'[]'::jsonb`),
    /** The agent's draft of the hand-back (`draft_hand_back`): the summary and the digest. */
    draft: jsonb('draft').$type<{ summary: string; digest?: HandBackInput['digest'] }>(),
    /** What was handed back (summary, checks), kept for the audit. */
    bundle: jsonb('bundle').$type<Pick<HandBackInput, 'summary' | 'checks'>>(),
    knowledgeWrites: integer('knowledge_writes').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    lastIp: text('last_ip'),
    cliVersion: text('cli_version'),
    handedBackAt: timestamp('handed_back_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('task_handoffs_kind_check', sql`${t.kind} in ('code', 'form', 'files', 'decision', 'text')`),
    check('task_handoffs_channel_check', sql`${t.channel} in ('cli', 'brief', 'link')`),
    check('task_handoffs_state_check', sql`${t.state} in ('issued', 'open', 'handed_back', 'released', 'revoked', 'expired')`),
    uniqueIndex('task_handoffs_one_live')
      .on(t.taskId)
      .where(sql`${t.state} in ('issued', 'open')`),
    index('task_handoffs_person_idx').on(t.personId, t.state),
    index('task_handoffs_item_idx').on(t.workItemId),
  ],
)

/**
 * Stored files whose row was deleted in a transaction (1.117.11: the files of a dropped task draft). The bytes are
 * removed after the commit by `removeDroppedFiles`, which tries again until storage answers.
 */
export const storageRemovals = pgTable('storage_removals', {
  storageKey: text('storage_key').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Temporary hand-back links for non-code work outside Yoda (1.117.11, docs/design/code-agent-handoff.md §14.3): a
 * scoped URL + bearer token (`yoda_ob_…`) an AI assistant posts a result bundle and result files back with. Only the
 * SHA-256 of the token is stored; it can add to the assignee's draft only, never submit or read the task. At most
 * one live (not revoked) link per task; regenerating revokes the old one.
 */
export const outsideLinks = pgTable(
  'outside_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => people.id, { onDelete: 'set null' }),
    revokeReason: text('revoke_reason'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    resultPostedAt: timestamp('result_posted_at', { withTimezone: true }),
    uploadCount: integer('upload_count').notNull().default(0),
    uploadBytes: bigint('upload_bytes', { mode: 'number' }).notNull().default(0),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('outside_links_one_live_per_task')
      .on(t.taskId)
      .where(sql`${t.revokedAt} is null`),
    index('outside_links_person_idx').on(t.personId),
  ],
)

/**
 * The requirements workspace (1.89.0, docs/design/requirements-workspace.md): one per work item and kind. Its versions
 * are whole model snapshots (small, tens of KB), so compare and restore need no replay.
 */
export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    /** The person's task it was last opened on (a newer attempt takes it over). */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    headN: integer('head_n').notNull().default(1),
    agreedN: integer('agreed_n'),
    /** An AI turn is running since (one at a time per workspace); null: none. */
    turnStartedAt: timestamp('turn_started_at', { withTimezone: true }),
    /** 1.98.0: who asked for the running turn (null: the system's first draft, or none running). */
    turnPersonId: uuid('turn_person_id').references(() => people.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('workspaces_kind_check', sql`${t.kind} in ('requirements', 'design')`), unique('workspaces_item_kind').on(t.workItemId, t.kind), index('workspaces_project_idx').on(t.projectId)],
)

export const workspaceVersions = pgTable(
  'workspace_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    n: integer('n').notNull(),
    model: jsonb('model').$type<WorkspaceModel>().notNull(),
    /** The operations from the version before (none for a seed or a restore). */
    ops: jsonb('ops').$type<WsOp[]>().notNull().default(sql`'[]'::jsonb`),
    /** One line in the team language. */
    summary: text('summary').notNull().default(''),
    source: text('source').notNull(),
    authorKind: text('author_kind').notNull(),
    authorId: uuid('author_id').references(() => people.id, { onDelete: 'set null' }),
    aiRunId: uuid('ai_run_id').references(() => aiStepRuns.id, { onDelete: 'set null' }),
    added: integer('added').notNull().default(0),
    changed: integer('changed').notNull().default(0),
    removed: integer('removed').notNull().default(0),
    agreedAt: timestamp('agreed_at', { withTimezone: true }),
    agreedBy: uuid('agreed_by').references(() => people.id, { onDelete: 'set null' }),
    /** The AI's introduction to the SRS of this version (written once, shown in the preview and handed in). */
    intro: text('intro'),
    /** 1.93.0: the alternative (ทางเลือก) the version belongs to; null is the main line. */
    alternativeId: uuid('alternative_id').references((): AnyPgColumn => workspaceAlternatives.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('workspace_versions_n').on(t.workspaceId, t.n),
    check('workspace_versions_source_check', sql`${t.source} in ('seed', 'chat', 'edit', 'restore', 'answers', 'rebase', 'alternative', 'draft')`),
    check('workspace_versions_author_check', sql`${t.authorKind} in ('person', 'ai', 'system')`),
  ],
)

export const workspaceMessages = pgTable(
  'workspace_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    authorKind: text('author_kind').notNull(),
    /** The person who wrote it, or for whom the AI answered. */
    personId: uuid('person_id').references(() => people.id, { onDelete: 'set null' }),
    text: text('text').notNull(),
    /** A person's message that asked the AI for a turn (counted against the daily limits, Bangkok day). */
    askedAi: boolean('asked_ai').notNull().default(false),
    day: date('day'),
    /** `chat`: shown in the chat; `intro`: the AI's SRS introduction, a counted turn that is not a message. */
    purpose: text('purpose').notNull().default('chat'),
    versionN: integer('version_n'),
    aiRunId: uuid('ai_run_id').references(() => aiStepRuns.id, { onDelete: 'set null' }),
    /** 1.93.0: the alternative the turn worked on (null: the main line). */
    alternativeId: uuid('alternative_id').references((): AnyPgColumn => workspaceAlternatives.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('workspace_messages_author_check', sql`${t.authorKind} in ('person', 'ai')`),
    check('workspace_messages_purpose_check', sql`${t.purpose} in ('chat', 'intro')`),
    index('workspace_messages_ws_idx').on(t.workspaceId, t.createdAt),
    index('workspace_messages_turns_idx').on(t.personId, t.day).where(sql`${t.askedAi}`),
  ],
)

/**
 * 1.93.0 (requirements workspace phase 2, D6): a named alternative, its own line of versions forked from a version. At
 * most 3 open; "use this alternative" makes it the main line and parks the old main line (nothing is lost).
 */
export const workspaceAlternatives = pgTable(
  'workspace_alternatives',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    headN: integer('head_n').notNull(),
    fromN: integer('from_n').notNull(),
    state: text('state').notNull().default('open'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('workspace_alternatives_state_check', sql`${t.state} in ('open', 'parked', 'adopted')`), index('workspace_alternatives_ws_idx').on(t.workspaceId)],
)

/**
 * 1.93.0 (§8): one round of one screen of the mock UI: a sketch by the built-in AI, or a runner's polished page
 * (pending while its agent task works). The page is sanitized when it is saved and only ever shown in a sandboxed,
 * opaque-origin frame; it is never served from a URL of the portal.
 */
export const workspaceScreens = pgTable(
  'workspace_screens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    /** The screen's element id in the model (`S-3`). */
    screenKey: text('screen_key').notNull(),
    round: integer('round').notNull(),
    versionN: integer('version_n'),
    alternativeId: uuid('alternative_id').references(() => workspaceAlternatives.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    status: text('status').notNull().default('ready'),
    /** The sanitized page (null while a runner round is pending, or when it failed). */
    html: text('html'),
    /** The page's look, as it was when the page was made (its style sheet included); null: the page brings its own. */
    look: jsonb('look').$type<MockLook>(),
    states: jsonb('states').$type<{ id: string; label: string }[]>().notNull().default(sql`'[]'::jsonb`),
    imageIds: uuid('image_ids').array().notNull().default(sql`'{}'::uuid[]`),
    agentTaskId: uuid('agent_task_id').references(() => agentTasks.id, { onDelete: 'set null' }),
    personId: uuid('person_id').references(() => people.id, { onDelete: 'set null' }),
    /** A sketch's Bangkok day (the daily limit counts them). */
    day: date('day'),
    /** Billed model calls of a sketch (a retry for made-up data is a second one): the daily limit sums them. */
    calls: integer('calls').notNull().default(1),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('workspace_screens_round').on(t.workspaceId, t.screenKey, t.round),
    check('workspace_screens_source_check', sql`${t.source} in ('sketch', 'runner', 'hand')`),
    check('workspace_screens_status_check', sql`${t.status} in ('ready', 'pending', 'failed')`),
    index('workspace_screens_day_idx').on(t.workspaceId, t.day).where(sql`${t.source} = 'sketch'`),
    index('workspace_screens_task_idx').on(t.agentTaskId).where(sql`${t.agentTaskId} is not null`),
  ],
)

/**
 * 1.92.0, the design workspace: a pin on one element of a workspace. `review`: a DEV reviewer's comment on a design
 * element (resolved by the SA); `sendback`: on a requirements workspace, the element a design sent back with why
 * (resolved by the BA). Kept with the workspace.
 */
export const workspacePins = pgTable(
  'workspace_pins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    elementId: text('element_id').notNull(),
    text: text('text').notNull(),
    /** The version the pin was made on. */
    versionN: integer('version_n'),
    authorId: uuid('author_id').references(() => people.id, { onDelete: 'set null' }),
    /** The task the author pinned from (the review), when there was one. */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('workspace_pins_kind_check', sql`${t.kind} in ('review', 'sendback')`),
    index('workspace_pins_ws_idx').on(t.workspaceId, t.createdAt),
  ],
)

/** 1.93.0 (§8.3, §3.3): a pin, a comment on a point of a screen's state or on an element, by staff or the requester. */
export const workspaceScreenPins = pgTable(
  'workspace_screen_pins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    screenId: uuid('screen_id').references(() => workspaceScreens.id, { onDelete: 'set null' }),
    screenKey: text('screen_key'),
    state: text('state'),
    x: real('x'),
    y: real('y'),
    elementId: text('element_id'),
    body: text('body').notNull(),
    authorId: uuid('author_id').references(() => people.id, { onDelete: 'set null' }),
    authorKind: text('author_kind').notNull(),
    /** The requester's task the pin was made in. */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('open'),
    /** The chat message (the person's) whose turn the pin was given to. */
    messageId: uuid('message_id').references(() => workspaceMessages.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('workspace_screen_pins_author_check', sql`${t.authorKind} in ('staff', 'requester')`),
    check('workspace_screen_pins_status_check', sql`${t.status} in ('open', 'sent', 'question', 'resolved')`),
    check('workspace_screen_pins_point_check', sql`(${t.x} is null or (${t.x} >= 0 and ${t.x} <= 1)) and (${t.y} is null or (${t.y} >= 0 and ${t.y} <= 1))`),
    index('workspace_screen_pins_ws_idx').on(t.workspaceId, t.status),
  ],
)

/**
 * 1.94.0: the open questions a BA sent the requester from the workspace (the BA step as one workspace). The requester
 * answers them on a page showing only these questions and what they block; the answers come in as one version.
 */
export const workspaceAsks = pgTable(
  'workspace_asks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Who answers (the item's requester when it was sent). */
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    /** The question ids (Q-n) sent. */
    questionIds: jsonb('question_ids').$type<string[]>().notNull(),
    /** The BA's line above the questions. */
    note: text('note'),
    /** What the requester answered: `{ id, answer, teamDecides }` per question. */
    answers: jsonb('answers').$type<{ id: string; answer: string; teamDecides: boolean }[]>().notNull().default(sql`'[]'::jsonb`),
    /** What the requester was sent, per question (its text and the elements it blocks, in plain words): the answer page serves this, never the live model (security review of PR #182, M1). */
    snapshot: jsonb('snapshot').$type<{ id: string; question: string; blocks: { id: string; kind: string; title: string; lines: string[] }[] }[]>().notNull().default([]),
    state: text('state').notNull().default('open'),
    sentBy: uuid('sent_by').references(() => people.id, { onDelete: 'set null' }),
    /** The version the answers made. */
    versionN: integer('version_n'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('workspace_asks_state_check', sql`${t.state} in ('open', 'answered', 'closed')`),
    index('workspace_asks_ws_idx').on(t.workspaceId, t.createdAt),
    index('workspace_asks_requester_idx').on(t.requesterId, t.state),
    uniqueIndex('workspace_asks_one_open').on(t.workspaceId).where(sql`${t.state} = 'open'`),
  ],
)

/**
 * 1.106.0, teammates on any task (docs/design/workspace-teammates.md, follow-up): the team of one task "slot", the
 * template task of a work item (`work_item_id`, `template_task_key`), so every attempt of it (a send-back, a PM's
 * reopen) keeps the same teammates. A workspace's team is the team of the task it is bound to (one list). `owner_id`:
 * the owner (assignee) last seen, so a reassignment keeps the previous one as a teammate for 7 days (D12).
 * Replaces 1.98.0's `workspace_members` (its rows moved here).
 */
export const taskTeams = pgTable(
  'task_teams',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    stepKey: text('step_key').notNull(),
    templateTaskKey: text('template_task_key').notNull(),
    ownerId: uuid('owner_id').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('task_teams_slot').on(t.workItemId, t.templateTaskKey)],
)

/**
 * 1.106.0: a teammate (เพื่อนร่วมทีม) on a task's team: a staff member of the project who works on the task with its
 * owner (co-editor of its workspace, chat, comments) but does not hand it in. A removed row stays as history.
 * `kept_until`: the previous owner after a reassignment, kept for 7 days unless the new owner keeps them (D12).
 * `note`: the part given to them ("please do the payment screens"); `seen_at`: when they last looked at the task.
 */
export const taskTeammates = pgTable(
  'task_teammates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => taskTeams.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('editor'),
    addedBy: uuid('added_by').references(() => people.id, { onDelete: 'set null' }),
    note: text('note'),
    keptUntil: timestamp('kept_until', { withTimezone: true }),
    seenAt: timestamp('seen_at', { withTimezone: true }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    removedBy: uuid('removed_by').references(() => people.id, { onDelete: 'set null' }),
    /** `removed`, `left`, `expired` (a previous owner not kept), `owner` (they own the task now) or `project` (no longer a member). */
    removedReason: text('removed_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('task_teammates_role_check', sql`${t.role} in ('editor')`),
    uniqueIndex('task_teammates_one_active').on(t.teamId, t.personId).where(sql`${t.removedAt} is null`),
    index('task_teammates_person_idx').on(t.personId).where(sql`${t.removedAt} is null`),
  ],
)

/**
 * 1.98.0: the soft lock on a screen while one person edits its page by hand (D10). It ends on save or close, or when its
 * heartbeat is older than two minutes; the owner, a PM or an admin may take it over.
 */
export const workspaceScreenLocks = pgTable(
  'workspace_screen_locks',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    screenKey: text('screen_key').notNull(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.screenKey] })],
)

/**
 * D10: review comments on a work item's merge request (GitLab MR notes and discussions, GitHub PR reviews and review
 * comments), with their file and line. They reach the AI only when a member sends them (`sent`, with who and the code
 * task attempt they went to) or with a `changes` decision on the code review.
 */
export const reviewComments = pgTable(
  'review_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    mergeRequestId: uuid('merge_request_id')
      .notNull()
      .references(() => mergeRequests.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    author: text('author').notNull(),
    body: text('body').notNull(),
    path: text('path'),
    line: integer('line'),
    url: text('url'),
    state: text('state').notNull().default('open'),
    /** Bumped on every edit of the text on the code host; the portal sends the version it showed (review of #112). */
    version: integer('version').notNull().default(1),
    /** Last edit on the code host; an edited comment needs a fresh look before it goes to the AI. */
    editedAt: timestamp('edited_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    sentBy: uuid('sent_by').references(() => people.id, { onDelete: 'set null' }),
    sentTaskId: uuid('sent_task_id').references(() => tasks.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('review_comments_mr_external_unique').on(t.mergeRequestId, t.externalId),
    index('review_comments_item_idx').on(t.workItemId, t.state),
    check('review_comments_state_check', sql`${t.state} in (${list(ReviewCommentState.options)})`),
  ],
)

/** One runner's attempt at one task, held by a lease that heartbeats extend. */
/**
 * Department (`project_id` null, admins) and project (its PMs) agent presets (agent tasks §3, D3), edited in a form.
 * One row per preset: an edit bumps `version` (tasks keep the version, title and instructions they started with);
 * archiving hides it and frees its key.
 */
/**
 * The template library (docs/design/runner-step-files.md §3): document templates of the department (`project_id`
 * null, admins) or a project (its PMs and admins). Steps and presets name one by key; a project's key wins. Replacing
 * the file bumps `version` and stores a new object; a run copies the current one.
 */
/** One-time data steps a migration leaves for code to run (e.g. the 1.30.0 Tester-file release); removed once done. */
export const pendingDataSteps = pgTable('pending_data_steps', {
  key: text('key').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const fileTemplates = pgTable(
  'file_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    storageKey: text('storage_key').notNull().unique(),
    fileName: text('file_name').notNull(),
    format: text('format').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    version: integer('version').notNull().default(1),
    /** "Do not send to AI": the template is never copied to a runner (steps naming it run without it). */
    noAi: boolean('no_ai').notNull().default(false),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('file_templates_format_check', sql`${t.format} in (${list(ArtifactFormat.options)})`),
    check('file_templates_key_check', sql`${t.key} ~ '^[a-z][a-z0-9-]{1,39}$'`),
    uniqueIndex('file_templates_live_key')
      .on(sql`coalesce(${t.projectId}, '00000000-0000-0000-0000-000000000000'::uuid)`, t.key)
      .where(sql`${t.archivedAt} is null`),
    index('file_templates_project_idx').on(t.projectId),
  ],
)

export const agentPresets = pgTable(
  'agent_presets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    version: integer('version').notNull().default(1),
    title: jsonb('title').$type<{ th: string; en: string }>().notNull(),
    description: jsonb('description').$type<{ th: string; en: string }>().notNull(),
    goalTemplate: text('goal_template').notNull().default(''),
    instructions: text('instructions').notNull(),
    fields: jsonb('fields').$type<AgentPresetField[]>().notNull().default(sql`'[]'::jsonb`),
    outputs: text('outputs').array().notNull(),
    repos: boolean('repos').notNull().default(true),
    exec: boolean('exec').notNull().default(false),
    web: boolean('web').notNull().default(true),
    /** Not read since 1.117.38 (an agent has no time limit of its own); kept so that an older version still runs on this database. */
    timeoutMinutes: integer('timeout_minutes').notNull().$default(() => 120),
    maxCostUsd: numeric('max_cost_usd', { precision: 8, scale: 2 }).notNull(),
    startableBy: text('startable_by').array().notNull(),
    /** With the `artifact` output: the file formats (the first is the default). */
    formats: text('formats').array().notNull().default(sql`'{}'::text[]`),
    /** A template of the library (`file_templates.key`, the project's before the department's) the agent fills. */
    fileTemplateKey: text('file_template_key'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('agent_presets_outputs_check', sql`${t.outputs} <@ array['report', 'patch', 'artifact']::text[] and 'report' = any(${t.outputs})`),
    check('agent_presets_formats_check', sql`${t.formats} <@ array[${list(ArtifactFormat.options)}]::text[]`),
    check('agent_presets_starters_check', sql`${t.startableBy} <@ array[${list(AgentPresetStarter.options)}]::text[]`),
    check('agent_presets_timeout_check', sql`${t.timeoutMinutes} between 5 and 120`),
    uniqueIndex('agent_presets_live_key')
      .on(sql`coalesce(${t.projectId}, '00000000-0000-0000-0000-000000000000'::uuid)`, t.key)
      .where(sql`${t.archivedAt} is null`),
    index('agent_presets_project_idx').on(t.projectId),
  ],
)

/**
 * Agent tasks (docs/design/agent-tasks-proposal.md): a free-form request for a runner agent. Phase 1: read-only,
 * report out, anchored on a work item (and optionally one of its tasks), started by a staff member.
 */
export const agentTasks = pgTable(
  'agent_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    presetKey: text('preset_key').notNull(),
    goal: text('goal').notNull(),
    /** Project repos (`project_repos.id`) the agent reads; an unlinked repo is dropped from the task. */
    repoIds: uuid('repo_ids').array().notNull().default(sql`'{}'::uuid[]`),
    outputs: text('outputs').array().notNull(),
    exec: boolean('exec').notNull().default(false),
    /** May the agent use core's web_search / fetch_url (D6). */
    web: boolean('web').notNull().default(false),
    /** Not read since 1.117.38 (an agent has no time limit of its own); kept so that an older version still runs on this database. */
    timeoutMinutes: integer('timeout_minutes').notNull().$default(() => 120),
    maxCostUsd: numeric('max_cost_usd', { precision: 8, scale: 2 }).notNull(),
    state: text('state').notNull().default('queued'),
    result: jsonb('result').$type<AgentResult>(),
    /** Why the task failed, expired or was cancelled. */
    reason: text('reason'),
    /** Null for a task the knowledge-refresh schedule started. */
    createdBy: uuid('created_by').references(() => people.id),
    /** The knowledge entries a `refresh` task or a read of the code checks. */
    knowledgeIds: uuid('knowledge_ids').array().notNull().default(sql`'{}'::uuid[]`),
    /** Entries a read of the code had no room for (1.118.0): they wait for the next read. */
    knowledgeLeft: integer('knowledge_left').notNull().default(0),
    /** A department or project preset it started from, with the version, title and instructions it used then. */
    presetId: uuid('preset_id').references(() => agentPresets.id, { onDelete: 'set null' }),
    presetVersion: integer('preset_version'),
    presetTitle: jsonb('preset_title').$type<{ th: string; en: string }>(),
    instructions: text('instructions'),
    origin: text('origin').notNull().default('person'),
    /** `gateway`: a light run on core's AI gateway (§5.1); `runner`: listed to runners. */
    route: text('route').notNull().default('runner'),
    /** Why the secretary proposed it. */
    why: text('why'),
    /** The secretary started it without a click (`auto-assign`, D12): counts toward its daily caps. */
    autoStarted: boolean('auto_started').notNull().default(false),
    /** The chat conversation it was started from (its card shows there). */
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    /** The meeting it is about (agenda / minutes presets). */
    agendaId: uuid('agenda_id').references(() => agendas.id, { onDelete: 'set null' }),
    /** A preparing step asked for it (`origin = 'step'`, 1.63.0): the step run that waits for its result. */
    stepRunId: uuid('step_run_id').references((): AnyPgColumn => aiStepRuns.id, { onDelete: 'set null' }),
    /** The file format it hands back (with the `artifact` output). */
    artifactFormat: text('artifact_format'),
    /** Runner tool tags it needs (§5.2): listed only to runners that have them all. */
    needs: text('needs').array().notNull().default(sql`'{}'::text[]`),
    /** Input files (project attachments) the agent reads. */
    attachmentIds: uuid('attachment_ids').array().notNull().default(sql`'{}'::uuid[]`),
    /** The library template (§3 of runner-step-files) the agent fills, copied into `in/templates/`. */
    fileTemplateId: uuid('file_template_id').references((): AnyPgColumn => fileTemplates.id, { onDelete: 'set null' }),
    /** A person chose to run it without its files: no input files or template; runners too old for files may take it. */
    textOnly: boolean('text_only').notNull().default(false),
    /**
     * Repo write (phase 5): the one repository the task may change (a project repo the project lets agent tasks
     * write), the `yoda/agent-*` branch it pushes, and the DEV or PM who granted it (null while it waits in
     * `approval`). Unlinking the repo drops the write: the task can then open no merge request.
     */
    writeRepoId: uuid('write_repo_id').references(() => projectRepos.id, { onDelete: 'set null' }),
    writeBranch: text('write_branch'),
    writeApprovedBy: uuid('write_approved_by').references(() => people.id, { onDelete: 'set null' }),
    writeApprovedAt: timestamp('write_approved_at', { withTimezone: true }),
    /** The merge request it opened through core. */
    mergeRequest: jsonb('merge_request').$type<AgentTaskMergeRequest>(),
    /** Its result applied to the work item (1.50.0, "ใช้ผลนี้กับงาน"): the draft, its state and who applied it. */
    apply: jsonb('apply').$type<AgentApply>(),
    /** A scheduled automatic apply (`auto-assign`) lands at this time unless cancelled; null otherwise. */
    applyDueAt: timestamp('apply_due_at', { withTimezone: true }),
    /**
     * A UI mockup round made from comments on an earlier round (1.52, "แก้ตามคอมเมนต์"): that round (the runner keeps
     * its mockup folder and agent session under that round's id), and this round's number.
     */
    revisionOf: uuid('revision_of').references((): AnyPgColumn => agentTasks.id, { onDelete: 'set null' }),
    round: integer('round').notNull().default(1),
    /** Affinity: the runner that made the earlier round gets the revision first, until `homeUntil`. */
    homeRunnerId: uuid('home_runner_id').references((): AnyPgColumn => runners.id, { onDelete: 'set null' }),
    homeUntil: timestamp('home_until', { withTimezone: true }),
    /** Runners that may not take it (an independent review never runs where the code was written, D3). */
    excludedRunnerIds: uuid('excluded_runner_ids').array().notNull().default(sql`'{}'::uuid[]`),
    /** 1.122.2: the item's open merge requests it reads, at their commits (agent-tasks/mr-code.ts); null: none recorded. */
    merges: jsonb('merges').$type<AgentTaskMerges>(),
    decidedBy: uuid('decided_by').references(() => people.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('agent_tasks_state_check', sql`${t.state} in (${list(AgentTaskState.options)})`),
    check('agent_tasks_preset_check', sql`${t.presetKey} in (${list(AgentPresetKey.options)})`),
    check('agent_tasks_outputs_check', sql`${t.outputs} <@ array[${list(AgentOutput.options)}]::text[]`),
    check('agent_tasks_timeout_check', sql`${t.timeoutMinutes} between 5 and 120`),
    check('agent_tasks_origin_check', sql`${t.origin} in (${list(AgentOrigin.options)})`),
    check('agent_tasks_route_check', sql`${t.route} in (${list(AgentRoute.options)})`),
    check('agent_tasks_artifact_format_check', sql`${t.artifactFormat} in (${list(ArtifactFormat.options)})`),
    check('agent_tasks_write_branch_check', sql`${t.writeBranch} is null or ${t.writeBranch} ~ '^yoda/((agent|infra)-[0-9a-f]{8}-[a-z0-9-]{1,60}|[0-9a-f]{8}-resolve-[0-9]{1,3})$'`),
    index('agent_tasks_conversation_idx').on(t.conversationId).where(sql`${t.conversationId} is not null`),
    index('agent_tasks_task_idx').on(t.taskId).where(sql`${t.taskId} is not null`),
    index('agent_tasks_work_item_idx').on(t.workItemId, t.createdAt),
    index('agent_tasks_queued_idx').on(t.createdAt).where(sql`${t.state} = 'queued'`),
    index('agent_tasks_project_idx').on(t.projectId, t.createdAt),
    index('agent_tasks_apply_due_idx').on(t.applyDueAt).where(sql`${t.applyDueAt} is not null`),
    index('agent_tasks_revision_idx').on(t.revisionOf).where(sql`${t.revisionOf} is not null`),
  ],
)

/**
 * Knowledge onboarding from code (1.117.13): the repositories a `codebase-onboarding` task was queued for, with
 * the default branch each was on then. A repository is initialized for that branch once its task is submitted or
 * accepted; a new repository or a changed default branch queues a new task without redoing the others.
 */
export const knowledgeOnboardings = pgTable(
  'knowledge_onboardings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => projectRepos.id, { onDelete: 'cascade' }),
    /** The repository's default branch when the task was queued ('' for an empty repository). */
    branch: text('branch').notNull().default(''),
    agentTaskId: uuid('agent_task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    /** 1.118.0: what the read looks for in this repository; empty: it only checks existing knowledge (`review`). */
    topics: text('topics').array().notNull().default(sql`'{overview}'::text[]`),
    /** 1.118.0: existing knowledge citing the repository is checked against the code. */
    review: boolean('review').notNull().default(false),
    /** 1.118.0: the default branch's commit when the (last) run got its brief; null when the code host did not answer. */
    commitSha: text('commit_sha'),
    /** 1.118.0: the run `commit_sha` was read for: a run that asks for its brief again keeps the commit it checked out. */
    commitRunId: uuid('commit_run_id'),
    /** 1.118.0: when a run of it was handed in: the repository's "last read". */
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('knowledge_onboardings_topics_check', sql`${t.topics} <@ array[${list(KnowledgeTopic.options)}]::text[]`),
    unique('knowledge_onboardings_task_repo_unique').on(t.agentTaskId, t.repoId),
    index('knowledge_onboardings_project_idx').on(t.projectId, t.repoId),
    index('knowledge_onboardings_repo_idx').on(t.repoId),
  ],
)

/**
 * Reviewers' comments on one file an agent task handed back (1.52: a UI mockup screenshot in the gallery). A later
 * round made "แก้ตามคอมเมนต์" marks the comments it was given (`addressed_by`). Removed with the task or the file.
 */
export const artifactComments = pgTable(
  'artifact_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    agentTaskId: uuid('agent_task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    attachmentId: uuid('attachment_id')
      .notNull()
      .references(() => attachments.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => people.id),
    body: text('body').notNull(),
    addressedBy: uuid('addressed_by').references(() => agentTasks.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('artifact_comments_task_idx').on(t.agentTaskId, t.createdAt), check('artifact_comments_body_check', sql`length(${t.body}) between 1 and 2000`)],
)

/**
 * What staff shared from a kept agent task with the requester of its request (D9): a kept file of the task, or a
 * plain-language summary staff wrote or checked. The requester sees it on their request page; staff may withdraw it
 * (the row is deleted). Removed with the work item, the agent task or the file.
 */
export const requestShares = pgTable(
  'request_shares',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    agentTaskId: uuid('agent_task_id')
      .notNull()
      .references(() => agentTasks.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    attachmentId: uuid('attachment_id').references(() => attachments.id, { onDelete: 'cascade' }),
    text: text('text'),
    sharedBy: uuid('shared_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('request_shares_kind_check', sql`${t.kind} in ('artifact', 'summary')`),
    check(
      'request_shares_shape_check',
      sql`(${t.kind} = 'artifact' and ${t.attachmentId} is not null and ${t.text} is null) or (${t.kind} = 'summary' and ${t.attachmentId} is null and ${t.text} is not null)`,
    ),
    index('request_shares_work_item_idx').on(t.workItemId),
    uniqueIndex('request_shares_attachment_uq').on(t.workItemId, t.attachmentId),
  ],
)

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The workflow task of the run; null for an agent task's run (`agent_task_id`). Exactly one is set. */
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    agentTaskId: uuid('agent_task_id').references(() => agentTasks.id, { onDelete: 'cascade' }),
    runnerId: uuid('runner_id')
      .notNull()
      .references(() => runners.id),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => people.id),
    state: text('state').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
    /**
     * Until when the run is held for its runner. Past the lease the runner is silent (network down, asleep,
     * restarting) and the run waits for it ("held"); past this the run expires. Never before the lease; null
     * (runs from before 1.22, or no hold): the lease alone.
     */
    holdUntil: timestamp('hold_until', { withTimezone: true }),
    /** Seconds the run spent held (its runner silent): not counted as runner minutes or toward a timeout. */
    heldSeconds: integer('held_seconds').notNull().default(0),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    branch: text('branch'),
    error: text('error'),
    usage: jsonb('usage').$type<RunUsage>(),
    /** Web searches and page reads of an agent run, counted as they are reserved (D6 per-run limits). */
    webSearches: integer('web_searches').notNull().default(0),
    webFetches: integer('web_fetches').notNull().default(0),
    /**
     * 1.81.0: why the runner gave the run back (give-back.ts): the cause it sent (redacted again here), how many
     * runs of the task in a row gave it back for this cause (`count`, since `since`), and until when the task waits
     * before it may be claimed again (`retryAt`).
     */
    giveBack: jsonb('give_back').$type<{ category: GiveBackCategory; message: string; at: string; count: number; since: string; retryAt: string | null; host?: 'GitLab' | 'GitHub' }>(),
    /** 1.83.0: the agent baseline revision (SHA-256 of its manifest) the run was given, and how it was built. */
    baselineRevision: text('baseline_revision'),
    baselineInfo: jsonb('baseline_info').$type<{ org: number | null; project: number | null; entries: number; memory: number }>(),
  },
  (t) => [
    check('agent_runs_state_check', sql`${t.state} in (${list(AgentRunState.options)})`),
    uniqueIndex('agent_runs_one_running')
      .on(t.taskId)
      .where(sql`${t.state} = 'running'`),
    uniqueIndex('agent_runs_one_running_agent')
      .on(t.agentTaskId)
      .where(sql`${t.state} = 'running'`),
    check('agent_runs_one_target_check', sql`(${t.taskId} is null) <> (${t.agentTaskId} is null)`),
    index('agent_runs_runner_state_idx').on(t.runnerId, t.state),
  ],
)

/**
 * A run's session, step by step (the task page's "การทำงานของ agent"): what the runner's agent said and which
 * tools it called, as the runner sent them (already redacted and cut; core redacts and cuts again). Capped per
 * run (`SESSION_STEPS_MAX`) and removed some time after the run ended (`RUN_SESSION_RETENTION_DAYS`).
 */
export const runSessionEvents = pgTable(
  'run_session_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    kind: text('kind').notNull(),
    text: text('text').notNull().default(''),
    tool: text('tool'),
    ok: boolean('ok'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('run_session_events_run_seq').on(t.runId, t.seq),
    check('run_session_events_kind_check', sql`${t.kind} in (${list(RunSessionEventKind.options)})`),
  ],
)

/** Admin switches for the outside channels (single row). A channel also needs its env credentials to be on. */
export const notificationChannelSettings = pgTable(
  'notification_channel_settings',
  {
    id: integer('id').primaryKey().default(1),
    emailEnabled: boolean('email_enabled').notNull().default(false),
    lineEnabled: boolean('line_enabled').notNull().default(false),
    telegramEnabled: boolean('telegram_enabled').notNull().default(false),
    updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('notification_channel_settings_single_row', sql`${t.id} = 1`)],
)

/** A person's channel choice per notification kind; no row (or a missing kind) means the role default. */
export const notificationPrefs = pgTable('notification_prefs', {
  personId: uuid('person_id')
    .primaryKey()
    .references(() => people.id, { onDelete: 'cascade' }),
  kinds: jsonb('kinds').$type<NotificationPrefs['kinds']>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** A person's linked LINE user id / Telegram chat id. One person per external id. */
export const channelLinks = pgTable(
  'channel_links',
  {
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    externalId: text('external_id').notNull(),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.channel] }),
    unique('channel_links_external_unique').on(t.channel, t.externalId),
    check('channel_links_channel_check', sql`${t.channel} in ('line', 'telegram')`),
  ],
)

/**
 * A person's LINE / Telegram messages waiting to go to the secretary as one turn (debounce): flushed once
 * `debounce` has passed since the last message, or `max wait` since the first. One open batch per person.
 */
export const channelChatBatches = pgTable(
  'channel_chat_batches',
  {
    /** The flush job's id (1.72.0; before, the person id). */
    id: uuid('id').notNull().defaultRandom().unique(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    /**
     * Which chat the batch came from (1.72.0): '' for the person's own chat with the main account; `g:<group>` for a
     * LINE group bound to a project; `oa:<project>` and `oa:<project>:g:<group>` for a project's own LINE OA.
     */
    route: text('route').notNull().default(''),
    channel: text('channel').notNull(),
    /** Where replies go: the person's chat, or the LINE group. */
    externalId: text('external_id').notNull(),
    /** The sender's LINE user id when the replies go to a group (null: `external_id`). */
    senderExternalId: text('sender_external_id'),
    /** The project bot the batch is for (its conversation), null for the main assistant. */
    botProjectId: uuid('bot_project_id').references(() => projects.id, { onDelete: 'cascade' }),
    /** The project whose own LINE OA received the batch (its credentials answer), null for the main account. */
    oaProjectId: uuid('oa_project_id').references(() => projects.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    firstSeq: bigint('first_seq', { mode: 'number' }).notNull(),
    lastMessageId: uuid('last_message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    firstAt: timestamp('first_at', { withTimezone: true }).notNull(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull(),
    /** LINE: the newest event's reply token (free to use, about a minute), so a quick answer needs no push. */
    replyToken: text('reply_token'),
    replyTokenAt: timestamp('reply_token_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.personId, t.route] }), check('channel_chat_batches_channel_check', sql`${t.channel} in ('line', 'telegram')`)],
)

/**
 * Project bots (บอทโครงการ, 1.72.0): one row per project whose PM or an admin set one up. The OA's channel secret
 * and access token are sealed with the settings master key (AAD `project_bot:<project>:<field>`), never returned.
 */
export const projectBots = pgTable('project_bots', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(false),
  displayName: text('display_name'),
  greeting: text('greeting'),
  avatar: bytea('avatar'),
  avatarType: text('avatar_type'),
  avatarVersion: integer('avatar_version').notNull().default(0),
  web: boolean('web').notNull().default(true),
  lineGroups: boolean('line_groups').notNull().default(true),
  lineOa: boolean('line_oa').notNull().default(false),
  /** The secret part of the OA's webhook URL (`/webhooks/line/projects/<key>`): random, never derived from the project. */
  oaWebhookKey: text('oa_webhook_key').unique(),
  oaSecretBlob: bytea('oa_secret_blob'),
  oaSecretKeyId: text('oa_secret_key_id'),
  oaTokenBlob: bytea('oa_token_blob'),
  oaTokenKeyId: text('oa_token_key_id'),
  /** From LINE's bot info after a check: the OA's user id (webhook `destination`), basic id and name. */
  oaBotUserId: text('oa_bot_user_id'),
  oaBasicId: text('oa_basic_id'),
  oaDisplayName: text('oa_display_name'),
  oaCheckedAt: timestamp('oa_checked_at', { withTimezone: true }),
  oaCheckResult: text('oa_check_result'),
  /** Groups bound through the main Yoda Telegram bot (`/bind`, a `BIND-` code), and the project's own Telegram bot. */
  telegramGroups: boolean('telegram_groups').notNull().default(true),
  telegramBot: boolean('telegram_bot').notNull().default(false),
  /** The secret part of the own bot's webhook URL (`/webhooks/telegram/projects/<key>`). */
  tgWebhookKey: text('tg_webhook_key').unique(),
  /** The own bot's token (BotFather) and the `secret_token` Yoda gave `setWebhook`, both sealed. */
  tgTokenBlob: bytea('tg_token_blob'),
  tgTokenKeyId: text('tg_token_key_id'),
  tgSecretBlob: bytea('tg_secret_blob'),
  tgSecretKeyId: text('tg_secret_key_id'),
  /** From `getMe` after a check: the bot's id, @username and name. One project per bot (PR #152 review). */
  tgBotId: text('tg_bot_id').unique(),
  tgUsername: text('tg_username'),
  tgName: text('tg_name'),
  /** When the token was last checked and the webhook registered, and the result (`ok`, `auth_rejected`, `webhook_failed`, ...). */
  tgCheckedAt: timestamp('tg_checked_at', { withTimezone: true }),
  tgCheckResult: text('tg_check_result'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
})

/**
 * LINE groups (and multi-person chats) and Telegram groups bound to a project through the main Yoda account of
 * that channel. LINE ids (`C…`, `R…`) and Telegram chat ids (negative numbers) never collide.
 */
export const projectBotGroups = pgTable(
  'project_bot_groups',
  {
    groupId: text('group_id').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull().default('line'),
    kind: text('kind').notNull(),
    name: text('name'),
    boundBy: uuid('bound_by').references(() => people.id, { onDelete: 'set null' }),
    boundAt: timestamp('bound_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('project_bot_groups_project_idx').on(t.projectId),
    check('project_bot_groups_kind_check', sql`${t.kind} in ('group', 'room')`),
    check('project_bot_groups_channel_check', sql`${t.channel} in ('line', 'telegram')`),
  ],
)

/** One-time codes (`BIND-XXXXXXXX`, 15 minutes) a PM types in a LINE group to bind it to the project. */
export const projectBotBindCodes = pgTable(
  'project_bot_bind_codes',
  {
    code: text('code').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [index('project_bot_bind_codes_project_idx').on(t.projectId)],
)

/**
 * A person's account as a project's own LINE OA or Telegram bot sees it (1.72.0), linked with the person's usual
 * `LINK-` code sent to that account. LINE user ids are per provider: an OA under the main account's provider sees
 * the same id (the person's `channel_links` row works), one under another provider another id. Telegram user ids
 * are the same for every bot, so a person linked to the main Yoda bot needs no row here.
 */
export const projectBotLinks = pgTable(
  'project_bot_links',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    externalId: text('external_id').notNull(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.channel, t.externalId] }),
    unique('project_bot_links_person_unique').on(t.projectId, t.channel, t.personId),
    check('project_bot_links_channel_check', sql`${t.channel} in ('line', 'telegram')`),
  ],
)

/**
 * Telegram long polling (`getUpdates`), one row: the next offset for the bot it belongs to (`bot_key`, a hash of
 * the token's bot id part, never the token), and what the card shows: the last poll, the last update received
 * (either mode) and the last error. The offset is saved after each update, so a restart neither replays nor drops.
 */
export const telegramPollState = pgTable(
  'telegram_poll_state',
  {
    id: integer('id').primaryKey().default(1),
    botKey: text('bot_key'),
    nextOffset: bigint('next_offset', { mode: 'number' }),
    lastPollAt: timestamp('last_poll_at', { withTimezone: true }),
    lastUpdateAt: timestamp('last_update_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    lastErrorMessage: text('last_error_message'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  },
  (t) => [check('telegram_poll_state_single_row', sql`${t.id} = 1`)],
)

/**
 * Telegram updates already taken in (webhook or polling), by `update_id` per bot: a redelivered webhook or an
 * update fetched again after a crash is skipped. Kept a week (Telegram holds an update 24 hours at most).
 */
export const telegramUpdatesSeen = pgTable(
  'telegram_updates_seen',
  {
    botKey: text('bot_key').notNull(),
    updateId: bigint('update_id', { mode: 'number' }).notNull(),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.botKey, t.updateId] }), index('telegram_updates_seen_seen_at_idx').on(t.seenAt)],
)

/**
 * The secretary's intake of one new request in a person's own conversation (web, LINE and Telegram share it):
 * what is known so far, the questions asked, and the summary waiting for the person's confirmation. Several may
 * be open in a conversation, with at most one collecting answers.
 */
export const intakeSessions = pgTable(
  'intake_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    state: text('state').notNull().default('collecting'),
    type: text('type'),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    /** Staff only: the person the request is for (not the staff member themself). */
    requesterId: uuid('requester_id').references(() => people.id, { onDelete: 'set null' }),
    title: text('title'),
    /** field key → the answer, how it was given (`person`, `choice`, `inferred`) or `skipped`. */
    fields: jsonb('fields').$type<Record<string, IntakeFieldValue>>().notNull().default({}),
    questionsAsked: integer('questions_asked').notNull().default(0),
    /** The open question: its field, choices and the message that asked it. */
    lastQuestion: jsonb('last_question').$type<IntakeLastQuestion | null>(),
    /** Bumped by every change after a summary: a confirm must name the version the person saw. */
    version: integer('version').notNull().default(0),
    summary: jsonb('summary').$type<IntakeSummary | null>(),
    /** Order among requests split from the same message (1.117.2). */
    position: integer('position').notNull().default(0),
    /** Seq of the first message of the intake (history scope). */
    fromSeq: bigint('from_seq', { mode: 'number' }).notNull().default(0),
    /** Files explicitly attached to this request (never inferred from a shared message range). */
    attachmentIds: uuid('attachment_ids').array().notNull().default(sql`'{}'::uuid[]`),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    proposalId: uuid('proposal_id').references(() => proposals.id, { onDelete: 'set null' }),
    /**
     * Request triage phase B (1.111.0): the AI's triage of the summary (folded into intake_summary, §14.5), the closest
     * open request or work item found, and the person's me-too answer (§8.2). Never shown to the requester.
     */
    triage: jsonb('triage').$type<IntakeTriage>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('intake_sessions_state_check', sql`${t.state} in (${list(IntakeState.options)})`),
    // Request types are declared by workflows (workflow library §5.3): only their shape is fixed here.
    check('intake_sessions_type_check', sql`${t.type} is null or ${t.type} ~ '^[a-z][a-z0-9-]{1,39}$'`),
    // One request at a time is asked about; others wait their turn or for the person's confirm (1.117.2).
    uniqueIndex('intake_sessions_one_collecting')
      .on(t.conversationId)
      .where(sql`${t.state} = 'collecting'`),
  ],
)

/** Per-person options for chatting from LINE / Telegram; no row means the defaults. */
export const channelChatPrefs = pgTable('channel_chat_prefs', {
  personId: uuid('person_id')
    .primaryKey()
    .references(() => people.id, { onDelete: 'cascade' }),
  /** Files the person sends from LINE / Telegram are stored as "do not send to AI". */
  filesNoAi: boolean('files_no_ai').notNull().default(false),
  /** The own conversation LINE / Telegram messages go to (`/new`, `/chats`); null: the most recent one. */
  activeConversationId: uuid('active_conversation_id').references((): AnyPgColumn => conversations.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** One-time codes (`LINK-XXXXXXXX`) a person sends to the LINE account or Telegram bot to link it. */
export const channelLinkCodes = pgTable(
  'channel_link_codes',
  {
    code: text('code').primaryKey(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [
    check('channel_link_codes_channel_check', sql`${t.channel} in ('line', 'telegram')`),
    index('channel_link_codes_person_idx').on(t.personId, t.channel),
  ],
)

/**
 * Invalid link-code attempts per chat account, for throttling guesses (rows older than a day are pruned).
 * Kept in the database so the limit holds across restarts and core instances.
 */
export const channelLinkAttempts = pgTable(
  'channel_link_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channel: text('channel').notNull(),
    externalId: text('external_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('channel_link_attempts_channel_check', sql`${t.channel} in ('line', 'telegram')`),
    index('channel_link_attempts_channel_at_idx').on(t.channel, t.at),
    index('channel_link_attempts_external_idx').on(t.channel, t.externalId, t.at),
  ],
)

/**
 * One outcome per notification and channel: a `sent` row makes delivery on that channel idempotent, and a
 * `failed` row with `permanent` set is never retried.
 */
export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    state: text('state').notNull(),
    errorCode: text('error_code'),
    /** The failure cannot be fixed by retrying (rejected credentials or recipient, blocked bot). */
    permanent: boolean('permanent').notNull().default(false),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.notificationId, t.channel] }),
    check('notification_deliveries_channel_check', sql`${t.channel} in (${list(ChannelName.options)})`),
    check('notification_deliveries_state_check', sql`${t.state} in ('sent', 'failed', 'skipped')`),
  ],
)

const inet = customType<{ data: string }>({ dataType: () => 'inet' })

/**
 * Code host connections (docs/design/code-hosts-proposal.md §3.1). Secrets are sealed with the settings master key
 * (`SettingsStore.seal`, AAD `code_host:<id>:<field>`) and never leave core. The legacy row (the single GitLab of
 * 1.8.x) has no URL or secrets of its own: they are the `gitlab.*` settings.
 */
export const codeHostConnections = pgTable(
  'code_host_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    baseUrl: text('base_url'),
    credentialType: text('credential_type').notNull().default('access_token'),
    tokenBlob: bytea('token_blob'),
    tokenKeyId: text('token_key_id'),
    webhookSecretBlob: bytea('webhook_secret_blob'),
    webhookSecretKeyId: text('webhook_secret_key_id'),
    scopeLabel: text('scope_label'),
    /** GitHub App connections: the App's id, slug and client id (not secret); its private key is the token blob. */
    appId: text('app_id'),
    appSlug: text('app_slug'),
    clientId: text('client_id'),
    isDefault: boolean('is_default').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    legacy: boolean('legacy').notNull().default(false),
    runnerCredentials: text('runner_credentials').notNull().default('runner'),
    botUserId: text('bot_user_id'),
    botLogin: text('bot_login'),
    lastWebhookAt: timestamp('last_webhook_at', { withTimezone: true }),
    lastTestAt: timestamp('last_test_at', { withTimezone: true }),
    lastTestOk: boolean('last_test_ok'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    check('code_host_connections_type_check', sql`${t.type} in ('gitlab', 'github')`),
    check('code_host_connections_credential_check', sql`${t.credentialType} in ('access_token', 'app', 'fine_grained_pat', 'classic_pat')`),
    check('code_host_connections_app_complete', sql`(${t.credentialType} = 'app') = (${t.appId} is not null)`),
    check('code_host_connections_runner_credentials_check', sql`${t.runnerCredentials} in ('runner')`),
    check('code_host_connections_token_complete', sql`(${t.tokenBlob} is null) = (${t.tokenKeyId} is null)`),
    check('code_host_connections_secret_complete', sql`(${t.webhookSecretBlob} is null) = (${t.webhookSecretKeyId} is null)`),
    check('code_host_connections_url_unless_legacy', sql`${t.legacy} or ${t.baseUrl} is not null`),
    uniqueIndex('code_host_connections_one_default').on(t.isDefault).where(sql`${t.isDefault}`),
    uniqueIndex('code_host_connections_one_legacy').on(t.legacy).where(sql`${t.legacy}`),
  ],
)

/** A GitHub App connection's installations (one per organisation or account it is installed on). */
export const codeHostInstallations = pgTable(
  'code_host_installations',
  {
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => codeHostConnections.id, { onDelete: 'cascade' }),
    installationId: bigint('installation_id', { mode: 'number' }).notNull(),
    accountLogin: text('account_login').notNull(),
    accountType: text('account_type').notNull(),
    repositorySelection: text('repository_selection').notNull().default('selected'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.installationId] })],
)

/**
 * One row per stored setting (installer proposal §10.1); env-only and default values have no row. A row holds a
 * plain `value` or an encrypted secret (AES-256-GCM envelope: a per-secret data key wrapped by the master key
 * `key_id`, the setting key as AAD), never both.
 */
export const settings = pgTable(
  'settings',
  {
    key: text('key').primaryKey(),
    value: jsonb('value'),
    keyId: text('key_id'),
    wrappedDek: bytea('wrapped_dek'),
    dekNonce: bytea('dek_nonce'),
    nonce: bytea('nonce'),
    /** AES-256-GCM output with the tag appended. */
    ciphertext: bytea('ciphertext'),
    /** Secrets: the last 4 characters when the value has 20 or more, else null. */
    hint: text('hint'),
    source: text('source').notNull(),
    /** A staged change (OIDC issuer, 8.6). */
    pending: jsonb('pending'),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
    updatedByLabel: text('updated_by_label'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('settings_value_or_secret', sql`${t.value} is null or ${t.ciphertext} is null`),
    check(
      'settings_secret_complete',
      sql`(${t.ciphertext} is null) = (${t.keyId} is null) and (${t.ciphertext} is null) = (${t.wrappedDek} is null) and (${t.ciphertext} is null) = (${t.dekNonce} is null) and (${t.ciphertext} is null) = (${t.nonce} is null)`,
    ),
    check('settings_source_check', sql`${t.source} in ('ui', 'setup', 'env', 'import', 'cli', 'recovery', 'upgrade')`),
  ],
)

/**
 * Every settings write, test and security event, kept forever (D10). Append-only: a trigger (migration 0022)
 * rejects UPDATE and DELETE, except the `on delete set null` of `actor_person`. Secrets are never stored, only
 * HMAC fingerprints of the old and new value. TRUNCATE fires no row trigger, so it bypasses this (the tests'
 * resetDb relies on that); it needs table ownership, which the app never uses for it. A database owner can
 * always drop the trigger: append-only guards against the application, not against the DBA.
 */
export const settingsAudit = pgTable(
  'settings_audit',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorPerson: uuid('actor_person').references(() => people.id, { onDelete: 'set null' }),
    /** Display name, `break-glass:<user>`, `system` or `cli`. */
    actorLabel: text('actor_label').notNull(),
    source: text('source').notNull(),
    /** `set`, `clear`, `import`, `test`, `apply_pending`, `rollback`, `master_key.rotated`, `recovery.signin`, ... */
    action: text('action').notNull(),
    key: text('key'),
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value'),
    oldFp: text('old_fp'),
    newFp: text('new_fp'),
    result: text('result'),
    ip: inet('ip'),
    requestId: text('request_id'),
  },
  (t) => [index('settings_audit_key_at').on(t.key, t.at.desc()), index('settings_audit_at').on(t.at.desc())],
)

/**
 * The install's single state row (§10.1 `install_state`): install id, whether setup is done and how, the master key
 * canary, the forced recovery switch, the setup token (its SHA-256 only) and the staged OIDC change (8.6).
 */
export const setupState = pgTable(
  'setup_state',
  {
    id: integer('id').primaryKey().default(1),
    installId: uuid('install_id').notNull().defaultRandom(),
    setupCompletedAt: timestamp('setup_completed_at', { withTimezone: true }),
    setupCompletedBy: uuid('setup_completed_by').references(() => people.id, { onDelete: 'set null' }),
    /** `setup` (the wizard) or `upgrade` (an existing env-based install, §6.5). */
    setupCompletedSource: text('setup_completed_source'),
    setupProgress: jsonb('setup_progress').notNull().default({}),
    /** A known constant encrypted with the master key; a key that cannot decrypt it is the wrong key. */
    keyCanary: bytea('key_canary'),
    keyCanaryKeyId: text('key_canary_key_id'),
    recoveryMode: boolean('recovery_mode').notNull().default(false),
    /** SHA-256 of the current setup token (8.2); null once it is used or setup is done. */
    setupTokenHash: bytea('setup_token_hash'),
    setupTokenExpires: timestamp('setup_token_expires', { withTimezone: true }),
    /** A staged issuer / client id / JWKS URL change from /recovery and its test sign-in (shared `OidcPending`). */
    oidcPending: jsonb('oidc_pending'),
    /** The sign-in values before the last apply, kept 7 days for one-click rollback (shared `OidcRollback`). */
    oidcRollback: jsonb('oidc_rollback'),
  },
  (t) => [
    check('setup_state_single_row', sql`${t.id} = 1`),
    check('setup_state_source_check', sql`${t.setupCompletedSource} is null or ${t.setupCompletedSource} in ('setup', 'upgrade')`),
  ],
)

/**
 * The break-glass admin (§7.2, §10.1 `local_admins`): a local account for /setup and /recovery only, never a
 * portal session. The password is an argon2id PHC string (R1); the TOTP seed is encrypted with the master key
 * (one packed envelope, `totp_key_id` names the key). `totp_last_step` is the last accepted 30 s step, so a code
 * cannot be used twice (R2).
 */
export const localAdmins = pgTable('local_admins', {
  id: uuid('id').primaryKey().defaultRandom(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: bytea('totp_secret'),
  totpKeyId: text('totp_key_id'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  /** Set by `yoda-admin reset-break-glass`: a temporary password, changed before anything else. */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
})

/** Single-use recovery codes: HMAC-SHA-256 under a key derived from the master key (R2), looked up by hash. */
export const localRecoveryCodes = pgTable(
  'local_recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => localAdmins.id, { onDelete: 'cascade' }),
    codeHash: bytea('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('local_recovery_codes_hash').on(t.codeHash)],
)

/**
 * Setup and recovery cookie sessions (§8.3): only the SHA-256 of the cookie value is kept, bound to the user
 * agent. `data` holds the session's short-lived state (a TOTP seed being enrolled, encrypted; an OIDC test
 * sign-in's state, nonce and PKCE verifier).
 */
export const localSessions = pgTable(
  'local_sessions',
  {
    idHash: bytea('id_hash').primaryKey(),
    kind: text('kind').notNull(),
    adminId: uuid('admin_id').references(() => localAdmins.id, { onDelete: 'cascade' }),
    uaHash: bytea('ua_hash'),
    ip: inet('ip'),
    data: jsonb('data').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeen: timestamp('last_seen', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [check('local_sessions_kind_check', sql`${t.kind} in ('setup', 'recovery')`), index('local_sessions_expires').on(t.expiresAt)],
)

/**
 * Yoda Reporter grants (plan 2026-11-28-yoda-reporter, A2): one per connected browser. Only token hashes are kept:
 * the current access token's on the grant, each rotating refresh token's in `extension_refresh_tokens`.
 */
export const extensionGrants = pgTable(
  'extension_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    extensionId: text('extension_id').notNull(),
    browserLabel: text('browser_label').notNull(),
    accessHash: text('access_hash').unique(),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
    familyId: uuid('family_id').notNull().defaultRandom(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    lastIp: text('last_ip'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => people.id, { onDelete: 'set null' }),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    check('extension_grants_revoke_reason_check', sql`${t.revokeReason} in (${list(GrantRevokeReason.options)})`),
    index('extension_grants_person').on(t.personId),
  ],
)

/** Authorization codes: 60 s, single use, claimed atomically (`used_at`). */
export const extensionAuthCodes = pgTable('extension_auth_codes', {
  codeHash: text('code_hash').primaryKey(),
  personId: uuid('person_id')
    .notNull()
    .references(() => people.id, { onDelete: 'cascade' }),
  extensionId: text('extension_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  browserLabel: text('browser_label').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
})

/** Every refresh token a grant was given; a used one presented again revokes the grant (`reuse_detected`). */
export const extensionRefreshTokens = pgTable(
  'extension_refresh_tokens',
  {
    hash: text('hash').primaryKey(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => extensionGrants.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (t) => [index('extension_refresh_tokens_grant').on(t.grantId)],
)

/**
 * The structured report behind a `defect` (or extension `bug-fix`) work item. For a sensitive report the text
 * lives only here: the work item description holds `DEFECT_WITHHELD_DESCRIPTION`.
 */
export const defectReports = pgTable(
  'defect_reports',
  {
    workItemId: uuid('work_item_id')
      .primaryKey()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    severity: text('severity').notNull(),
    description: text('description').notNull().default(''),
    steps: jsonb('steps').$type<string[]>().notNull(),
    expected: text('expected').notNull().default(''),
    actual: text('actual').notNull().default(''),
    pageUrl: text('page_url').notNull(),
    pageTitle: text('page_title').notNull().default(''),
    route: text('route'),
    build: jsonb('build').$type<DefectBuild>(),
    backendBuilds: jsonb('backend_builds').$type<DefectBackendBuild[]>().notNull(),
    client: jsonb('client').$type<DefectClient>().notNull(),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull(),
    reportedBy: uuid('reported_by')
      .notNull()
      .references(() => people.id),
    source: text('source').notNull().default('extension'),
    extensionVersion: text('extension_version'),
    grantId: uuid('grant_id').references(() => extensionGrants.id, { onDelete: 'set null' }),
    productionSite: boolean('production_site').notNull().default(false),
    textMayContainPatientData: boolean('text_may_contain_patient_data').notNull().default(false),
    /** The tester's flag or the project's noAi at report time: the text is kept from AI. */
    sensitive: boolean('sensitive').notNull(),
    idempotencyKey: uuid('idempotency_key'),
    /** The work item the tester was testing when they found it (test environments, D9); null when none was picked. */
    testingWorkItemId: uuid('testing_work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    /** The tester marked it as blocking the tested item's release (D9; blocker and critical block anyway). */
    blocksRelease: boolean('blocks_release').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('defect_reports_testing_idx').on(t.testingWorkItemId),
    check('defect_reports_kind_check', sql`${t.kind} in (${list(DefectKind.options)})`),
    check('defect_reports_severity_check', sql`${t.severity} in (${list(DefectSeverity.options)})`),
    check('defect_reports_source_check', sql`${t.source} in ('extension', 'portal')`),
    unique('defect_reports_idempotency').on(t.reportedBy, t.idempotencyKey),
  ],
)

/** Where a project's application runs (Yoda Reporter URL mapping, plan A7); production rows get stricter rules. */
export const projectAppUrls = pgTable(
  'project_app_urls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    pattern: text('pattern').notNull(),
    environment: text('environment'),
    production: boolean('production').notNull().default(false),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('project_app_urls_pattern').on(t.projectId, t.pattern)],
)

/** A project's shared test environment (test environments phase 1): the URL testers open. One per project. */
export const projectTestEnvironments = pgTable('project_test_environments', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  url: text('url').notNull(),
  updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Where a work item stands on its project's test environment, written by `test-env-check` from the deployments
 * Yoda tracks. A row exists once the item reached its "ready for test" gate.
 */
export const workItemTestStatus = pgTable(
  'work_item_test_status',
  {
    workItemId: uuid('work_item_id')
      .primaryKey()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    state: text('state').notNull().default('waiting'),
    /** Per merged MR: repo, environment, deployed sha and time, and whether the deployment contains it. */
    details: jsonb('details').$type<TestStatusDetail[]>().notNull().default([]),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('work_item_test_status_state_check', sql`${t.state} in (${list(TestState.options)})`)],
)

/** A linked repo's GitLab environments and their last deployment (Yoda Reporter URL mapping, plan A8). */
export const deployEnvironments = pgTable(
  'deploy_environments',
  {
    repoId: uuid('repo_id')
      .notNull()
      .references(() => projectRepos.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    externalUrl: text('external_url'),
    tier: text('tier'),
    ref: text('ref'),
    sha: text('sha'),
    status: text('status'),
    deployedAt: timestamp('deployed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.name] })],
)

/**
 * Every web search and page fetch the AI made (D6): what was asked (the query or the URL), for whom, and the
 * outcome. A refused query or URL is kept too (`ok` false, `reason`), so admins can see what the filter stopped.
 */
export const webLookups = pgTable(
  'web_lookups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    /** The search query or the URL (clipped to 2000 characters). */
    target: text('target').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    personId: uuid('person_id').references(() => people.id, { onDelete: 'set null' }),
    agentRunId: uuid('agent_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    /** `secretary` or `agent`. */
    via: text('via').notNull(),
    /** The search backend or provider; null for fetches. */
    backend: text('backend'),
    ok: boolean('ok').notNull(),
    reason: text('reason'),
    /** Results returned (search) or bytes read (fetch). */
    size: integer('size'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('web_lookups_kind_check', sql`${t.kind} in ('search', 'fetch')`),
    check('web_lookups_via_check', sql`${t.via} in ('secretary', 'agent')`),
    index('web_lookups_created_idx').on(t.createdAt),
    index('web_lookups_project_created_idx').on(t.projectId, t.createdAt),
    index('web_lookups_agent_run_idx').on(t.agentRunId),
  ],
)

/**
 * Where infrastructure facts come from (docs/design/infra-assets-proposal.md §3.5): a compose file or the code-host
 * environments core reads itself, or a system an infra runner collects (Proxmox, infra-control-panel, DNS, TLS).
 * Settings are plain values; a credential is only ever named (it lives on the runner machine).
 */
export const infraSources = pgTable(
  'infra_sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    label: text('label').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    intervalHours: integer('interval_hours').notNull().default(24),
    enabled: boolean('enabled').notNull().default(true),
    /** "Collect again" (or a push touching a compose file): due at once. */
    requestedAt: timestamp('requested_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastStatus: text('last_status').notNull().default('never'),
    lastError: text('last_error'),
    lastCounts: jsonb('last_counts').$type<{ seen: number; created: number; updated: number; missing: number; drifted: number }>(),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('infra_sources_kind_check', sql`${t.kind} in (${list(ConfiguredSourceKind.options)})`),
    check('infra_sources_status_check', sql`${t.lastStatus} in ('ok', 'failed', 'never')`),
    check('infra_sources_interval_check', sql`${t.intervalHours} between 1 and 168`),
    index('infra_sources_runner_idx').on(t.runnerId),
  ],
)

/**
 * An infrastructure asset (§3): one thing a project runs on or depends on. `attributes` are the recorded facts
 * (from its source, or by hand); `observed` is what a collector last saw for an asset another source describes, and
 * `drift_diff` the difference. Never a secret value: `secret_refs` say where secrets live.
 */
export const infraAssets = pgTable(
  'infra_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    title: text('title'),
    environment: text('environment').notNull(),
    criticality: text('criticality').notNull().default('normal'),
    holdsPatientData: boolean('holds_patient_data').notNull().default(false),
    /**
     * 1.127.0: a person said this server holds no patient data, and when. Without it, `holdsPatientData: false` means nobody
     * answered. `signs`: what spoke against it that this person saw. Cleared by a trigger when the mark is turned on.
     */
    patientDataNoneAt: timestamp('patient_data_none_at', { withTimezone: true }),
    patientDataNoneBy: uuid('patient_data_none_by').references(() => people.id, { onDelete: 'set null' }),
    patientDataNoneSigns: jsonb('patient_data_none_signs').$type<string[]>(),
    noAi: boolean('no_ai').notNull().default(false),
    owners: jsonb('owners').$type<AssetOwner[]>().notNull().default(sql`'[]'::jsonb`),
    repos: jsonb('repos').$type<AssetRepoLink[]>().notNull().default(sql`'[]'::jsonb`),
    attributes: jsonb('attributes').$type<Record<string, AttrValue>>().notNull().default(sql`'{}'::jsonb`),
    observed: jsonb('observed').$type<Record<string, AttrValue>>(),
    secretRefs: jsonb('secret_refs').$type<SecretRef[]>().notNull().default(sql`'[]'::jsonb`),
    notes: text('notes').notNull().default(''),
    sourceKind: text('source_kind').notNull().default('manual'),
    sourceId: uuid('source_id').references(() => infraSources.id, { onDelete: 'set null' }),
    /** The source's own key for it (a VM id, an instance id, a compose service). */
    sourceRef: text('source_ref'),
    /** A collector that matched this asset (it may be described by another source). */
    observedBy: uuid('observed_by').references(() => infraSources.id, { onDelete: 'set null' }),
    observedRef: text('observed_ref'),
    observedAt: timestamp('observed_at', { withTimezone: true }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    drift: text('drift').notNull().default('none'),
    driftSince: timestamp('drift_since', { withTimezone: true }),
    driftDiff: jsonb('drift_diff').$type<DriftDiff[]>().notNull().default(sql`'[]'::jsonb`),
    state: text('state').notNull().default('active'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('infra_assets_kind_check', sql`${t.kind} in (${list(AssetKind.options)})`),
    check('infra_assets_environment_check', sql`${t.environment} in (${list(AssetEnvironment.options)})`),
    check('infra_assets_criticality_check', sql`${t.criticality} in (${list(AssetCriticality.options)})`),
    check('infra_assets_source_kind_check', sql`${t.sourceKind} in (${list(InfraSourceKind.options)})`),
    check('infra_assets_drift_check', sql`${t.drift} in (${list(DriftState.options)})`),
    check('infra_assets_state_check', sql`${t.state} in (${list(AssetState.options)})`),
    uniqueIndex('infra_assets_active_name_idx').on(t.kind, sql`lower(${t.name})`).where(sql`${t.state} = 'active'`),
    uniqueIndex('infra_assets_source_ref_idx').on(t.sourceId, t.sourceRef).where(sql`${t.sourceRef} is not null`),
    index('infra_assets_observed_by_idx').on(t.observedBy, t.observedRef),
  ],
)

/** Which projects an asset serves: `owns` (the project answers for it) or `uses` (a shared host, the hospital Keycloak). */
export const infraAssetProjects = pgTable(
  'infra_asset_projects',
  {
    assetId: uuid('asset_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    relation: text('relation').notNull().default('uses'),
  },
  (t) => [
    primaryKey({ columns: [t.assetId, t.projectId] }),
    check('infra_asset_projects_relation_check', sql`${t.relation} in (${list(AssetProjectRelation.options)})`),
    index('infra_asset_projects_project_idx').on(t.projectId),
  ],
)

/** The dependency graph (§3.4): `from` runs on / depends on / is exposed by … `to`. */
export const infraLinks = pgTable(
  'infra_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fromId: uuid('from_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    toId: uuid('to_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    sourceKind: text('source_kind').notNull().default('manual'),
    sourceId: uuid('source_id').references(() => infraSources.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('infra_links_kind_check', sql`${t.kind} in (${list(AssetLinkKind.options)})`),
    check('infra_links_not_self_check', sql`${t.fromId} <> ${t.toId}`),
    unique('infra_links_unique').on(t.fromId, t.toId, t.kind),
    index('infra_links_to_idx').on(t.toId),
  ],
)

/**
 * When a patient-data mark went away (1.126.0, security review of #294, M1 and R1): cleared, its asset deleted, its server moved
 * to another address, or its link to the server gone (`unlinked`: the row is the server's, with the marked asset's name). Kept by asset and by site and address, without references, so it outlives a server that is deleted
 * and added again. For some days nobody approves a plan on that server alone.
 */
export const infraPatientMarksLifted = pgTable(
  'infra_patient_marks_lifted',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    assetId: uuid('asset_id').notNull(),
    /** The asset that carried the mark (for the page, once it is gone). */
    assetName: text('asset_name').notNull(),
    siteId: uuid('site_id'),
    address: text('address'),
    how: text('how').notNull(),
    reason: text('reason'),
    by: uuid('by'),
  },
  (t) => [check('infra_patient_marks_lifted_how_check', sql`${t.how} in ('cleared', 'deleted', 'moved', 'unlinked')`), index('infra_patient_marks_lifted_at_idx').on(t.at)],
)

/**
 * When a server stopped counting as production (1.128.0): its environment was changed, or what made it count went. Written by
 * triggers (migration 0145), so no way of changing an asset, a link or an address goes past it.
 */
export const infraProductionLeft = pgTable(
  'infra_production_left',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    assetId: uuid('asset_id').notNull(),
    /** What was production: the server itself, or what ran on it. */
    name: text('name').notNull(),
    siteId: uuid('site_id'),
    address: text('address'),
  },
  (t) => [index('infra_production_left_at_idx').on(t.at)],
)

/** Every change to an asset or a source (§6.9): who, what, when. Never deleted (also not with its asset); never holds a secret. */
export const infraAudit = pgTable(
  'infra_audit',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    /** No foreign key (1.120.0): an asset deleted for good keeps its history. */
    assetId: uuid('asset_id'),
    sourceId: uuid('source_id').references(() => infraSources.id, { onDelete: 'set null' }),
    actorId: uuid('actor_id').references(() => people.id, { onDelete: 'set null' }),
    actorKind: text('actor_kind').notNull(),
    action: text('action').notNull(),
    summary: text('summary').notNull().default(''),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    check('infra_audit_actor_kind_check', sql`${t.actorKind} in ('person', 'system', 'runner')`),
    index('infra_audit_asset_idx').on(t.assetId, t.at),
  ],
)

/**
 * An infrastructure change (infra assets §6, phases C and D): the plan an `infra-change` agent task made, who approved which
 * plan hash, the merge request (level C) or panel action (level T), and what apply, verify and rollback reported.
 * Also emergency changes people recorded afterwards (D12). Rows are never deleted (a trigger refuses it, §6.9).
 */
export const infraChanges = pgTable(
  'infra_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    agentTaskId: uuid('agent_task_id').references(() => agentTasks.id, { onDelete: 'set null' }),
    /** The work item whose `infra-change` gate this change completes (workflow library §5.2); null when none. */
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    /** The `infra-change` gate task this change was requested for: only that task is completed by it. */
    gateTaskId: uuid('gate_task_id').references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    environment: text('environment').notNull(),
    /** Null for an emergency record. */
    level: text('level'),
    state: text('state').notNull(),
    reason: text('reason'),
    goal: text('goal').notNull(),
    /** `person` (asked by a DEV or PM), `auto` (started by auto mode: may plan, never apply, D9), `rollback`, `emergency`. */
    origin: text('origin').notNull().default('person'),
    requestedBy: uuid('requested_by').references(() => people.id, { onDelete: 'set null' }),
    /** The scope: the assets the change may touch (the plan's affected assets must be among them). */
    assetIds: uuid('asset_ids').array().notNull(),
    /** Level C: the repository the plan changes. */
    repoId: uuid('repo_id').references(() => projectRepos.id, { onDelete: 'set null' }),
    plan: jsonb('plan').$type<InfraPlan>(),
    planHash: text('plan_hash'),
    plannedAt: timestamp('planned_at', { withTimezone: true }),
    mergeRequest: jsonb('merge_request').$type<{ url: string; iid: number; path: string; commit: string | null; mergeCommit?: string | null }>(),
    approvals: jsonb('approvals').$type<InfraChangeApproval[]>().notNull().default(sql`'[]'::jsonb`),
    /** Level T: the infra runner's next step, who claimed it and when (30 minutes each, D15). */
    step: text('step'),
    stepRunnerId: uuid('step_runner_id').references(() => runners.id, { onDelete: 'set null' }),
    stepClaimedAt: timestamp('step_claimed_at', { withTimezone: true }),
    /** What the panel instance was before apply (rollback restores it). */
    before: jsonb('before').$type<InfraStepClaim['before']>(),
    applyResult: jsonb('apply_result').$type<InfraStepResult>(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    verifyResult: jsonb('verify_result').$type<InfraStepResult>(),
    rollbackResult: jsonb('rollback_result').$type<InfraStepResult>(),
    /** Production (D7): the written reason, and urgency (approve and merge outside the change window) with its reason. */
    requestReason: text('request_reason'),
    urgent: boolean('urgent').notNull().default(false),
    urgentReason: text('urgent_reason'),
    /** Who set urgency (a PM or an admin): never carried over by a revise. */
    urgentBy: uuid('urgent_by').references(() => people.id, { onDelete: 'set null' }),
    /** The people who revised the plan (the requester stays the original one): none of them may approve it. */
    revisedBy: uuid('revised_by').array().notNull().default(sql`'{}'::uuid[]`),
    /**
     * Emergency records (D12) and unapproved merges: the review after the fact by a PM or an admin other than the
     * person who recorded (or asked for) it.
     */
    reviewedBy: uuid('reviewed_by').references(() => people.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewNote: text('review_note'),
    /** The change this one rolls back. */
    rollbackOf: uuid('rollback_of').references((): AnyPgColumn => infraChanges.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('infra_changes_state_check', sql`${t.state} in (${list(InfraChangeState.options)})`),
    check('infra_changes_level_check', sql`${t.level} is null or ${t.level} in (${list(InfraChangeLevel.options)})`),
    check('infra_changes_step_check', sql`${t.step} is null or ${t.step} in (${list(InfraChangeStep.options)})`),
    check('infra_changes_origin_check', sql`${t.origin} in ('person', 'auto', 'rollback', 'emergency')`),
    check('infra_changes_environment_check', sql`${t.environment} in (${list(AssetEnvironment.options)})`),
    check('infra_changes_assets_check', sql`cardinality(${t.assetIds}) between 1 and 20`),
    // D5: a shared host only in an emergency record; production only in one, or as code asked by a person (or its
    // rollback) with a written reason: never a panel action, never auto mode (D9).
    check(
      'infra_changes_test_like_check',
      sql`${t.origin} = 'emergency' or ${t.environment} in ('test', 'preview', 'dev') or (${t.environment} = 'prod' and ${t.level} = 'code' and ${t.origin} in ('person', 'rollback') and ${t.step} is null and ${t.requestReason} is not null)`,
    ),
    // D7: Yoda approves (and applies) a production change only with at least two different people who approved this
    // plan hash, none of them its requester or a reviser (`infra_change_people`, 0049; the trigger
    // `infra_changes_prod_guard` also leaves out the plan run's runner owner). A merge people made in the code host
    // without that is `merged_unapproved`, never `done`.
    check(
      'infra_changes_prod_approvals_check',
      sql`${t.environment} <> 'prod' or ${t.origin} = 'emergency' or ${t.state} not in ('approved', 'applying', 'verifying', 'done') or infra_change_people(${t.approvals}, ${t.planHash}, ${t.requestedBy}, ${t.revisedBy}) >= 2`,
    ),
    uniqueIndex('infra_changes_agent_task_idx').on(t.agentTaskId).where(sql`${t.agentTaskId} is not null`),
    index('infra_changes_project_idx').on(t.projectId, t.createdAt),
    index('infra_changes_assets_idx').using('gin', t.assetIds),
    index('infra_changes_step_idx').on(t.step).where(sql`${t.step} is not null`),
    // One change in flight per environment of a project (§6.8).
    uniqueIndex('infra_changes_live_idx')
      .on(t.projectId, t.environment)
      .where(sql`${t.state} in ('planning', 'dry_run', 'awaiting_approval', 'approved', 'applying', 'verifying')`),
  ],
)

/**
 * Audit of what the chat AI read from a project's repositories (list_files / read_file / search_code): who, which
 * project and repo, the tool, the path or query, and how much. Never the content.
 */
export const chatRepoReads = pgTable(
  'chat_repo_reads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id').references(() => people.id, { onDelete: 'set null' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id').references(() => projectRepos.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    tool: text('tool').notNull(),
    path: text('path').notNull().default(''),
    query: text('query'),
    bytes: integer('bytes').notNull().default(0),
    /** `ok`, `refused` (secret-like file, too large, limits), `not_found` or `failed`; 1.112.1: `reserved` while a person's surface read runs. */
    outcome: text('outcome').notNull(),
    redactions: integer('redactions').notNull().default(0),
    /** 1.112.0: a read of another project's published surface: the project it was read for (null: a person on the page). */
    readerProjectId: uuid('reader_project_id').references(() => projects.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('chat_repo_reads_project_idx').on(t.projectId, t.createdAt)],
)

/**
 * Production readiness of a repository (D7): the last check that the code host protects production (a protected
 * deploy branch, and a production environment with required approvals). Production paths need `ok`.
 */
export const infraProdReadiness = pgTable('infra_prod_readiness', {
  repoId: uuid('repo_id')
    .primaryKey()
    .references(() => projectRepos.id, { onDelete: 'cascade' }),
  environment: text('environment').notNull(),
  branch: text('branch').notNull(),
  ok: boolean('ok').notNull(),
  detail: jsonb('detail').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  checkedBy: uuid('checked_by').references(() => people.id, { onDelete: 'set null' }),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
})

/** The production deploy job's gate token of a repository (`GET /infra/gate`): only its hash is stored. */
export const infraGateTokens = pgTable('infra_gate_tokens', {
  repoId: uuid('repo_id')
    .primaryKey()
    .references(() => projectRepos.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  prefix: text('prefix').notNull(),
  createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
})

/**
 * Workflow choices (workflow library §9.1): every time a workflow is suggested or chosen for a request: at intake, in
 * the create dialog, by the secretary's proposal or a switch. Records what the AI suggested and what people kept,
 * for learning (phase C) and reports. Learning reads only `learnableChoices` (select.ts): never a row of a "do not
 * send to AI" project (`no_ai`) or of a request touching patient data or access (`sensitive`), set when recorded.
 */
export const workflowChoices = pgTable(
  'workflow_choices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    requestType: text('request_type'),
    suggestedKey: text('suggested_key'),
    confidence: text('confidence'),
    reason: jsonb('reason').$type<{ th: string; en: string }>(),
    alternatives: text('alternatives').array().notNull().default(sql`'{}'::text[]`),
    /** Policy tags the request needs (computed by code, not the AI). */
    requiredTags: text('required_tags').array().notNull().default(sql`'{}'::text[]`),
    chosenKey: text('chosen_key'),
    /** `auto`: applied without asking (D3); `person`: a person chose or confirmed; null while undecided. */
    chosenBy: text('chosen_by'),
    chosenById: uuid('chosen_by_id').references(() => people.id),
    /** A person chose another workflow than the AI suggested (at creation, or later by a switch). */
    corrected: boolean('corrected').notNull().default(false),
    /** The project was "do not send to AI" when recorded: never read for learning. */
    noAi: boolean('no_ai').notNull().default(true),
    /** The request needs the patient-data or access floor: never read for learning. */
    sensitive: boolean('sensitive').notNull().default(true),
    /** Why the AI's choice was not applied on its own (`workflow_choice` proposals). */
    heldReason: text('held_reason'),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('workflow_choices_source_check', sql`${t.source} in ('intake', 'create', 'propose', 'import', 'switch')`),
    check('workflow_choices_confidence_check', sql`${t.confidence} is null or ${t.confidence} in ('high', 'medium', 'low')`),
    check('workflow_choices_chosen_by_check', sql`${t.chosenBy} is null or ${t.chosenBy} in ('auto', 'person')`),
    index('workflow_choices_project_created_idx').on(t.projectId, t.createdAt),
    index('workflow_choices_work_item_idx').on(t.workItemId),
  ],
)

/**
 * The AI's step suggestions (workflow customization §8.2, D10): skip an optional step or add one from the library,
 * made as an item enters a step; what became of each (`outcome`) feeds the reports (§9.3). The learning markers
 * follow workflow_choices (D13): never read for learning when the project was "do not send to AI" or the item sensitive.
 */
export const stepSuggestions = pgTable(
  'step_suggestions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    /** The workflow and the step the item stood in when it was suggested. */
    templateKey: text('template_key').notNull(),
    stepKey: text('step_key').notNull(),
    action: text('action').notNull(),
    /** The step to skip, or the library step to add. */
    target: text('target').notNull(),
    reason: jsonb('reason').$type<{ th: string; en: string }>().notNull(),
    confidence: text('confidence').notNull(),
    outcome: text('outcome').notNull(),
    proposalId: uuid('proposal_id').references(() => proposals.id, { onDelete: 'set null' }),
    decidedById: uuid('decided_by_id').references(() => people.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    noAi: boolean('no_ai').notNull().default(true),
    sensitive: boolean('sensitive').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // `none`: the AI saw nothing to change (recorded so the same step entry is never asked twice).
    check('step_suggestions_action_check', sql`${t.action} in ('skip', 'add', 'none')`),
    check('step_suggestions_outcome_check', sql`${t.outcome} in ('applied', 'proposed', 'accepted', 'rejected', 'superseded', 'none')`),
    check('step_suggestions_confidence_check', sql`${t.confidence} in ('high', 'medium', 'low')`),
    uniqueIndex('step_suggestions_item_step_idx').on(t.workItemId, t.stepKey),
    index('step_suggestions_project_created_idx').on(t.projectId, t.createdAt),
  ],
)

/**
 * Large projects phase D (§4.6, D5 as the owner changed it): an assisted conflict resolution of one item merge request.
 * A `resolve-conflicts` agent task pushes `branch` (from the item branch, with the target merged in and the conflicts
 * resolved) and core opens `resolutionMr` into the item branch; a person confirms the diff they saw (bound to `headSha`
 * and the item branch commit, until `confirmation.expiresAt`), and only then does Yoda merge it through the host.
 */
export const conflictResolutions = pgTable(
  'conflict_resolutions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    mergeRequestId: uuid('merge_request_id')
      .notNull()
      .references(() => mergeRequests.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => projectRepos.id, { onDelete: 'cascade' }),
    itemBranch: text('item_branch').notNull(),
    targetBranch: text('target_branch').notNull(),
    branch: text('branch').notNull(),
    attempt: integer('attempt').notNull(),
    state: text('state').notNull().default('requested'),
    /** The resolve run, and the checks-only run after a person's edit (the latest). */
    agentTaskId: uuid('agent_task_id').references(() => agentTasks.id, { onDelete: 'set null' }),
    checkTaskId: uuid('check_task_id').references(() => agentTasks.id, { onDelete: 'set null' }),
    resolutionMr: jsonb('resolution_mr').$type<{ iid: number; url: string }>(),
    headSha: text('head_sha'),
    itemSha: text('item_sha'),
    targetSha: text('target_sha'),
    confidence: text('confidence'),
    summary: text('summary'),
    conflicted: text('conflicted').array().notNull().default(sql`'{}'::text[]`),
    notes: jsonb('notes').$type<{ path: string; note: string }[]>().notNull().default(sql`'[]'::jsonb`),
    /** The sandboxed checks and the commit they ran on. */
    checks: jsonb('checks').$type<ResolutionChecks>(),
    confirmation: jsonb('confirmation').$type<ResolutionConfirmation>(),
    /** The resolution delta at `delta.sha` (the head against git's own merge of the two sides), from the runner. */
    delta: jsonb('delta').$type<ResolutionDelta>(),
    /** The head the agent pushed; commits after it are people's edits. */
    agentHeadSha: text('agent_head_sha'),
    /** People who pushed edits to the resolve branch (by their commits' emails); they do not confirm. */
    editors: uuid('editors').array().notNull().default(sql`'{}'::uuid[]`),
    reason: text('reason'),
    requestedBy: uuid('requested_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('conflict_resolutions_mr_attempt_unique').on(t.mergeRequestId, t.attempt),
    check('conflict_resolutions_state_check', sql`${t.state} in (${list(ResolutionState.options)})`),
    index('conflict_resolutions_item_idx').on(t.workItemId),
  ],
)

export type ResolutionChecks = { sha: string; status: 'passing' | 'failing' | 'not_run'; sandbox: 'container' | 'host' | 'off'; items: { name: string; command: string; ok: boolean; output: string }[] }
/** A person's confirmation of the diff they saw: the resolve and item branch commits, until `expiresAt`. */
/**
 * A person's confirmation of the diff they saw: the resolve and item branch commits, until `expiresAt`. `scoped`: the
 * resolution changes nothing but the conflicted files against git's own merge (checked on the runner's delta and on
 * the host's file lists); only then does the item's earlier code review count across it (`releases/gate.ts`).
 */
export type ResolutionConfirmation = { by: string; at: string; expiresAt: string; headSha: string; itemSha: string; appliedSha?: string; scoped?: boolean; outside?: string[] }
/** The resolution delta the runner computed at `sha`: the files and the diff against git's own merge. */
export type ResolutionDelta = { sha: string; files: string[]; diff: string; truncated: boolean }

/**
 * Agentic steps (1.63.0, docs/design/agentic-steps-proposal.md): one run of a preparing step (a task draft, a discussion
 * brief) and its work log: the plan, the tool steps (labels and short inputs, never tool output), the reasoning
 * summary, the self-check left, the one question, and its numbers. `saved` holds a run waiting for a runner (the
 * conversation so far, to continue from). After the retention (`stepAgent.logDays`) only the numbers are kept.
 */
export const aiStepRuns = pgTable(
  'ai_step_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    discussionId: uuid('discussion_id').references(() => discussions.id, { onDelete: 'cascade' }),
    /** A phase plan's subject (1.64.0). */
    workItemId: uuid('work_item_id').references((): AnyPgColumn => workItems.id, { onDelete: 'cascade' }),
    /** An agenda deck's subject (1.64.0). */
    agendaItemId: uuid('agenda_item_id').references((): AnyPgColumn => agendaItems.id, { onDelete: 'cascade' }),
    state: text('state').notNull().default('running'),
    fallback: text('fallback'),
    plan: jsonb('plan').$type<StepPlanItem[]>().notNull().default(sql`'[]'::jsonb`),
    steps: jsonb('steps').$type<StepLogStep[]>().notNull().default(sql`'[]'::jsonb`),
    reasoning: text('reasoning'),
    question: jsonb('question').$type<StepQuestion>(),
    check: jsonb('check').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    unfinished: jsonb('unfinished').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    stats: jsonb('stats').$type<StepRunStats>().notNull().default(sql`'{"steps":0,"toolCalls":0,"rounds":0,"inputTokens":0,"outputTokens":0,"ms":0,"model":null,"stop":null}'::jsonb`),
    runnerTaskIds: uuid('runner_task_ids').array().notNull().default(sql`'{}'::uuid[]`),
    waitingFor: uuid('waiting_for'),
    saved: jsonb('saved').$type<Record<string, unknown>>(),
    trimmed: boolean('trimmed').notNull().default(false),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('ai_step_runs_kind_check', sql`${t.kind} in (${list(StepRunKind.options)})`),
    check('ai_step_runs_state_check', sql`${t.state} in (${list(StepRunState.options)})`),
    check('ai_step_runs_fallback_check', sql`${t.fallback} is null or ${t.fallback} in (${list(StepFallback.options)})`),
    check(
      'ai_step_runs_subject_check',
      sql`(${t.taskId} is not null)::int + (${t.discussionId} is not null)::int + (${t.workItemId} is not null)::int + (${t.agendaItemId} is not null)::int = 1`,
    ),
    index('ai_step_runs_task_idx').on(t.taskId, t.startedAt),
    index('ai_step_runs_discussion_idx').on(t.discussionId, t.startedAt),
    index('ai_step_runs_work_item_idx').on(t.workItemId, t.startedAt),
    index('ai_step_runs_agenda_item_idx').on(t.agendaItemId, t.startedAt),
    index('ai_step_runs_state_idx').on(t.state),
    index('ai_step_runs_ended_idx').on(t.endedAt),
  ],
)

/**
 * บันทึกงาน / Timesheet (1.66.0, docs/design/worklog-calendar-proposal.md §3): one piece of work by one person on one
 * Asia/Bangkok day. Read by the person, the PMs of its project, the leads of its item's stream and admins (§7);
 * `private_note` by the person only. Links are kept loosely (`set null`) so hours stay in the log when work is removed.
 */
export const timeEntries = pgTable(
  'time_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    date: date('date', { mode: 'string' }).notNull(),
    minutes: integer('minutes').notNull(),
    startTime: text('start_time'),
    endTime: text('end_time'),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    workItemId: uuid('work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    agendaId: uuid('agenda_id').references(() => agendas.id, { onDelete: 'set null' }),
    category: text('category').notNull(),
    description: text('description').notNull(),
    privateNote: text('private_note').notNull().default(''),
    source: text('source').notNull(),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('time_entries_minutes_check', sql`${t.minutes} between 5 and 1440 and ${t.minutes} % 5 = 0`),
    check('time_entries_category_check', sql`${t.category} in (${list(TimeCategory.options)})`),
    check('time_entries_source_check', sql`${t.source} in (${list(TimeEntrySource.options)})`),
    check('time_entries_description_check', sql`length(${t.description}) between 1 and 500`),
    check('time_entries_note_check', sql`length(${t.privateNote}) <= 2000`),
    index('time_entries_person_date_idx').on(t.personId, t.date),
    index('time_entries_project_date_idx').on(t.projectId, t.date),
    index('time_entries_work_item_idx').on(t.workItemId),
  ],
)

/** A suggestion the person dismissed (ไม่ใช่) for one day: `signal_key` is the suggestion's key. */
export const timeEntryDismissals = pgTable(
  'time_entry_dismissals',
  {
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    date: date('date', { mode: 'string' }).notNull(),
    signalKey: text('signal_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.personId, t.date, t.signalKey] })],
)

/** A person's reminder choice (§3.4); no row = the department default with TIMESHEET_PREFS_DEFAULT. */
export const timesheetPrefs = pgTable('timesheet_prefs', {
  personId: uuid('person_id')
    .primaryKey()
    .references(() => people.id, { onDelete: 'cascade' }),
  reminder: boolean('reminder').notNull(),
  reminderTime: text('reminder_time').notNull().default('17:30'),
  weekly: boolean('weekly').notNull().default(true),
  days: integer('days').array().notNull().default(sql`'{1,2,3,4,5}'::int[]`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Who else read or changed a person's timesheet rows (D12): an admin's view or export of other people's rows, and
 * any change made to a row by someone other than its owner. The owner sees their own list (`GET /timesheet/audit`).
 */
export const timesheetAudit = pgTable(
  'timesheet_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorId: uuid('actor_id').references(() => people.id, { onDelete: 'set null' }),
    subjectId: uuid('subject_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    action: text('action').notNull(),
    entryId: uuid('entry_id'),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('timesheet_audit_action_check', sql`${t.action} in (${list(TimesheetAuditAction.options)})`),
    index('timesheet_audit_subject_idx').on(t.subjectId, t.createdAt),
  ],
)

/**
 * บุคลากรและสมรรถนะ, phase 1 (docs/design/staff-management-proposal.md §6.1). Departments and units: a small tree,
 * kept by HR admins; a closed unit (`active_to`) stays for history.
 */
export const orgUnits = pgTable(
  'org_units',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    parentId: uuid('parent_id').references((): AnyPgColumn => orgUnits.id, { onDelete: 'set null' }),
    code: text('code').notNull().unique(),
    nameTh: text('name_th').notNull(),
    nameEn: text('name_en').notNull().default(''),
    activeTo: date('active_to', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('org_units_parent_check', sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`)],
)

/**
 * A staff record (§6.1): one per staff member, HR-owned. `person_id` links the Yoda account (name and email stay
 * in `people`); it is null until the person signs in with a matching `employee_id` claim (D6) or an HR admin links
 * them (D18). `display_name` names an unlinked record. No salary, national ID, birth date or address (§7.2).
 */
export const staffProfiles = pgTable(
  'staff_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .unique()
      .references(() => people.id, { onDelete: 'set null' }),
    employeeId: text('employee_id').notNull().unique(),
    displayName: text('display_name').notNull(),
    position: text('position').notNull().default(''),
    orgUnitId: uuid('org_unit_id').references(() => orgUnits.id, { onDelete: 'set null' }),
    employment: text('employment').notNull().default('active'),
    leftOn: date('left_on', { mode: 'string' }),
    source: text('source').notNull().default('manual'),
    sourceRef: text('source_ref'),
    /** How `person_id` got set (claim, hr, import) and when: the person's own audit starts there (L4). */
    linkSource: text('link_source'),
    linkedAt: timestamp('linked_at', { withTimezone: true }),
    /** A claim link held for an HR admin (the record leads people at the time of the claim). */
    pendingPersonId: uuid('pending_person_id')
      .unique()
      .references(() => people.id, { onDelete: 'set null' }),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('staff_profiles_employment_check', sql`${t.employment} in (${list(Employment.options)})`),
    check('staff_profiles_source_check', sql`${t.source} in (${list(StaffSource.options)})`),
    check('staff_profiles_left_check', sql`(${t.employment} = 'left') or ${t.leftOn} is null`),
    check('staff_profiles_link_source_check', sql`${t.linkSource} is null or ${t.linkSource} in (${list(StaffLinkSource.options)})`),
  ],
)

/**
 * Reporting lines (§6.1): dated, the only source of supervisor scope. A staff member has at most one line on any
 * day (checked in the service under a lock); a change ends today's line and adds a new one; a mistake is revoked,
 * never deleted.
 */
export const reportingLines = pgTable(
  'reporting_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id, { onDelete: 'cascade' }),
    supervisorId: uuid('supervisor_id')
      .notNull()
      .references(() => staffProfiles.id, { onDelete: 'cascade' }),
    validFrom: date('valid_from', { mode: 'string' }).notNull(),
    validTo: date('valid_to', { mode: 'string' }),
    supersedesId: uuid('supersedes_id').references((): AnyPgColumn => reportingLines.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    reason: text('reason').notNull().default(''),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('reporting_lines_self_check', sql`${t.staffId} <> ${t.supervisorId}`),
    check('reporting_lines_dates_check', sql`${t.validTo} is null or ${t.validTo} >= ${t.validFrom}`),
    index('reporting_lines_staff_idx').on(t.staffId, t.validFrom),
    index('reporting_lines_supervisor_idx').on(t.supervisorId),
  ],
)

/** HR grants (§6.1, D4): separate from `people.is_admin`. One active grant of a kind per person. */
export const hrGrants = pgTable(
  'hr_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    grant: text('grant').notNull(),
    scope: text('scope'),
    grantedBy: uuid('granted_by').references(() => people.id, { onDelete: 'set null' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    revokedBy: uuid('revoked_by').references(() => people.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    check('hr_grants_grant_check', sql`${t.grant} in (${list(HrGrantKind.options)})`),
    /** One active grant per person, kind and scope (a committee member may sit for several track groups). */
    uniqueIndex('hr_grants_one_active_idx')
      .on(t.personId, t.grant, sql`coalesce(${t.scope}, '')`)
      .where(sql`${t.revokedAt} is null`),
    check('hr_grants_scope_check', sql`(${t.grant} = 'committee') = (${t.scope} is not null)`),
  ],
)

/**
 * HR audit (§6.1, §7.2): every write, and every read of another person's HR data by an HR admin or HR viewer (and
 * every export). The subject sees their own rows. Append-only: a trigger (the staff directory migration) refuses
 * UPDATE, DELETE and TRUNCATE with no exception, and the foreign keys refuse deleting an account or record it names
 * (nothing in Yoda deletes either). The trigger does not stop the database owner, who can disable it.
 */
export const hrAudit = pgTable(
  'hr_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorId: uuid('actor_id').references(() => people.id),
    subjectStaffId: uuid('subject_staff_id').references(() => staffProfiles.id),
    subjectPersonId: uuid('subject_person_id').references(() => people.id),
    subjectName: text('subject_name'),
    /** A list read or export: every record it showed, in one row (L6). */
    subjectStaffIds: uuid('subject_staff_ids').array().notNull().default(sql`'{}'::uuid[]`),
    subjectPersonIds: uuid('subject_person_ids').array().notNull().default(sql`'{}'::uuid[]`),
    action: text('action').notNull(),
    objectKind: text('object_kind').notNull(),
    objectId: uuid('object_id'),
    reason: text('reason').notNull().default(''),
    before: jsonb('before').$type<Record<string, unknown>>(),
    after: jsonb('after').$type<Record<string, unknown>>(),
    commandId: uuid('command_id').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('hr_audit_action_check', sql`${t.action} in (${list(HrAuditAction.options)})`),
    index('hr_audit_subject_staff_idx').on(t.subjectStaffId, t.createdAt),
    index('hr_audit_subject_person_idx').on(t.subjectPersonId, t.createdAt),
    index('hr_audit_created_idx').on(t.createdAt),
    index('hr_audit_subject_staff_ids_idx').using('gin', t.subjectStaffIds),
    index('hr_audit_subject_person_ids_idx').using('gin', t.subjectPersonIds),
  ],
)

/**
 * บุคลากรและสมรรถนะ, phase 2 (docs/design/staff-management-proposal.md §6.2): the competency catalogue. The
 * organisation's own data (D11), imported or entered by HR admins; nothing of it ships with Yoda.
 */
export const competencies = pgTable('competencies', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull().unique(),
  titleTh: text('title_th').notNull(),
  titleEn: text('title_en').notNull().default(''),
  description: text('description').notNull().default(''),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Career tracks; tracks of one `group_code` share a committee (phase 3 onwards). */
export const careerTracks = pgTable(
  'career_tracks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    nameTh: text('name_th').notNull(),
    nameEn: text('name_en').notNull().default(''),
    groupCode: text('group_code').notNull().default(''),
    maxLevel: integer('max_level').notNull().default(4),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('career_tracks_max_level_check', sql`${t.maxLevel} between 1 and 4`)],
)

/**
 * Rubric versions: track requirements, document criteria and pass thresholds as data. Immutable once approved:
 * a trigger (the catalogue migration) refuses changing an approved or retired version's rows.
 */
export const rubricVersions = pgTable(
  'rubric_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    label: text('label').notNull().unique(),
    state: text('state').notNull().default('draft'),
    approvedBy: uuid('approved_by').references(() => people.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    sourceHash: text('source_hash').notNull(),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('rubric_versions_state_check', sql`${t.state} in (${list(RubricState.options)})`),
    check('rubric_versions_approved_check', sql`${t.state} = 'draft' or ${t.approvedAt} is not null`),
  ],
)

export const trackRequirements = pgTable(
  'track_requirements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    rubricVersionId: uuid('rubric_version_id')
      .notNull()
      .references(() => rubricVersions.id),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    competencyId: uuid('competency_id')
      .notNull()
      .references(() => competencies.id),
    careerLevel: integer('career_level').notNull(),
    requiredLevel: integer('required_level').notNull(),
  },
  (t) => [
    uniqueIndex('track_requirements_unique_idx').on(t.rubricVersionId, t.trackId, t.competencyId, t.careerLevel),
    check('track_requirements_levels_check', sql`${t.careerLevel} between 1 and 4 and ${t.requiredLevel} between 0 and 4`),
  ],
)

export const rubricCriteria = pgTable(
  'rubric_criteria',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    rubricVersionId: uuid('rubric_version_id')
      .notNull()
      .references(() => rubricVersions.id),
    competencyId: uuid('competency_id')
      .notNull()
      .references(() => competencies.id),
    variant: text('variant').notNull().default(''),
    level: integer('level').notNull(),
    code: text('code').notNull(),
    title: text('title').notNull(),
    manualReview: boolean('manual_review').notNull().default(false),
    rule: jsonb('rule').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    uniqueIndex('rubric_criteria_code_idx').on(t.rubricVersionId, t.code),
    check('rubric_criteria_level_check', sql`${t.level} between 1 and 4`),
  ],
)

export const rubricThresholds = pgTable(
  'rubric_thresholds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    rubricVersionId: uuid('rubric_version_id')
      .notNull()
      .references(() => rubricVersions.id),
    competencyId: uuid('competency_id')
      .notNull()
      .references(() => competencies.id),
    variant: text('variant').notNull().default(''),
    level: integer('level').notNull(),
    minPercent: numeric('min_percent', { precision: 5, scale: 2 }).notNull(),
    operator: text('operator').notNull().default('>='),
  },
  (t) => [
    uniqueIndex('rubric_thresholds_unique_idx').on(t.rubricVersionId, t.competencyId, t.variant, t.level),
    check('rubric_thresholds_level_check', sql`${t.level} between 1 and 4`),
    check('rubric_thresholds_percent_check', sql`${t.minPercent} between 0 and 100`),
    check('rubric_thresholds_operator_check', sql`${t.operator} in (${list(ThresholdOperator.options)})`),
  ],
)

/** Certification policies (D10): versioned; a change is a new version, a cycle names the one it uses. */
export const certPolicies = pgTable('cert_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  version: integer('version').notNull().unique(),
  label: text('label').notNull(),
  rules: jsonb('rules').$type<CertPolicyRules>().notNull(),
  createdBy: uuid('created_by').references(() => people.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * The skill registry (§6.2): one shared registry. `skills` is the identity and a cache of the state its decisions
 * derive (kept in the same transaction as each decision); revisions and decisions are append-only (a trigger).
 */
export const skills = pgTable(
  'skills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** SK-0001, … from a sequence; never reused. */
    code: text('code').notNull().unique(),
    state: text('state').notNull().default('draft'),
    currentRevisionId: uuid('current_revision_id').references((): AnyPgColumn => skillRevisions.id),
    draftRevisionId: uuid('draft_revision_id').references((): AnyPgColumn => skillRevisions.id),
    aliases: text('aliases').array().notNull().default(sql`'{}'::text[]`),
    mergedIntoId: uuid('merged_into_id').references((): AnyPgColumn => skills.id),
    /** Search text: current (or draft) title and aliases, for the trigram duplicate check. */
    searchText: text('search_text').notNull().default(''),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('skills_state_check', sql`${t.state} in (${list(SkillState.options)})`),
    check('skills_merge_check', sql`(${t.state} = 'merged') = (${t.mergedIntoId} is not null)`),
    check('skills_merge_self_check', sql`${t.mergedIntoId} is null or ${t.mergedIntoId} <> ${t.id}`),
    index('skills_search_trgm_idx').using('gin', sql`${t.searchText} gin_trgm_ops`),
  ],
)

export const skillRevisions = pgTable(
  'skill_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    fcLinks: jsonb('fc_links').$type<FcLink[]>().notNull().default(sql`'[]'::jsonb`),
    levels: jsonb('levels').$type<SkillLevel[]>().notNull().default(sql`'[]'::jsonb`),
    origin: text('origin').notNull().default('human'),
    /** The AI draft's receipt (an hr_audit `skill_ai` row: model, prompt version, input hash). */
    aiReceiptId: uuid('ai_receipt_id').references(() => hrAudit.id),
    reason: text('reason').notNull().default(''),
    contentHash: text('content_hash').notNull(),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('skill_revisions_seq_idx').on(t.skillId, t.seq),
    check('skill_revisions_kind_check', sql`${t.kind} in (${list(SkillKind.options)})`),
    check('skill_revisions_origin_check', sql`${t.origin} in (${list(SkillOrigin.options)})`),
  ],
)

export const skillDecisions = pgTable(
  'skill_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id),
    revisionId: uuid('revision_id').references(() => skillRevisions.id),
    decision: text('decision').notNull(),
    mergedIntoId: uuid('merged_into_id').references(() => skills.id),
    reason: text('reason').notNull().default(''),
    actorId: uuid('actor_id').references(() => people.id),
    actorRole: text('actor_role').notNull(),
    commandId: uuid('command_id').unique(),
    /** An HR admin approved a draft they wrote themselves (allowed for HR admins only, marked: proposal §7.1). */
    selfApproved: boolean('self_approved').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('skill_decisions_decision_check', sql`${t.decision} in (${list(SkillDecisionKind.options)})`),
    check('skill_decisions_role_check', sql`${t.actorRole} in (${list(SkillActorRole.options)})`),
    index('skill_decisions_skill_idx').on(t.skillId, t.createdAt),
  ],
)

/** Assessment cycles: the assessment and certification fiscal years kept apart (Common Era years). */
export const hrCycles = pgTable(
  'hr_cycles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    label: text('label').notNull(),
    assessmentFy: integer('assessment_fy').notNull(),
    certificationFy: integer('certification_fy').notNull(),
    state: text('state').notNull().default('draft'),
    policyId: uuid('policy_id').references(() => certPolicies.id),
    rubricVersionId: uuid('rubric_version_id').references(() => rubricVersions.id),
    timelineRevision: integer('timeline_revision').notNull().default(0),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('hr_cycles_state_check', sql`${t.state} in (${list(CycleState.options)})`)],
)

/** Each published timeline is a revision of rows; earlier revisions stay (append-only). */
export const hrCyclePhases = pgTable(
  'hr_cycle_phases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    revision: integer('revision').notNull(),
    phase: text('phase').notNull(),
    opensOn: date('opens_on', { mode: 'string' }).notNull(),
    closesOn: date('closes_on', { mode: 'string' }).notNull(),
    publishedBy: uuid('published_by').references(() => people.id),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
    reason: text('reason').notNull().default(''),
  },
  (t) => [
    uniqueIndex('hr_cycle_phases_unique_idx').on(t.cycleId, t.revision, t.phase),
    check('hr_cycle_phases_phase_check', sql`${t.phase} in (${list(CyclePhaseKind.options)})`),
    check('hr_cycle_phases_dates_check', sql`${t.closesOn} >= ${t.opensOn}`),
  ],
)

/** A cycle's frozen skill set (immutable: a trigger refuses UPDATE and DELETE). One per cycle. */
export const skillReleases = pgTable('skill_releases', {
  id: uuid('id').primaryKey().defaultRandom(),
  cycleId: uuid('cycle_id')
    .notNull()
    .unique()
    .references(() => hrCycles.id),
  previousId: uuid('previous_id').references((): AnyPgColumn => skillReleases.id),
  revisionIds: uuid('revision_ids').array().notNull(),
  /** skill id → its revision's content hash at the freeze. */
  hashes: jsonb('hashes').$type<Record<string, string>>().notNull(),
  frozenBy: uuid('frozen_by').references(() => people.id),
  frozenAt: timestamp('frozen_at', { withTimezone: true }).notNull().defaultNow(),
  commandId: uuid('command_id').unique(),
})

/**
 * บุคลากรและสมรรถนะ, phase 3 (docs/design/staff-management-proposal.md §6.3): the cut-over imports (D19). Each import
 * that wrote something is a run; the rows it created name it, and a re-run of the same rows (by `source_ref`) adds
 * nothing twice.
 */
export const hrImportRuns = pgTable('hr_import_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').notNull(),
  bundleHash: text('bundle_hash').notNull(),
  counts: jsonb('counts').$type<Record<string, unknown>>().notNull(),
  createdBy: uuid('created_by').references(() => people.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  commandId: uuid('command_id').unique(),
})

/**
 * A supervisor's plan for a cycle (§6.3): one per supervisor (a staff record) per cycle. `approved` locks it with a
 * snapshot; an HR admin may reopen one person (`reopened_staff_ids`) or reset the plan to draft.
 */
export const teamPlans = pgTable(
  'team_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    supervisorId: uuid('supervisor_id')
      .notNull()
      .references(() => staffProfiles.id),
    state: text('state').notNull().default('draft'),
    version: integer('version').notNull().default(1),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    submittedBy: uuid('submitted_by').references(() => people.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedBy: uuid('approved_by').references(() => people.id),
    selfApproved: boolean('self_approved').notNull().default(false),
    /** What was approved: basket, skills per track and competency, every member's expectation version. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>(),
    reopenedStaffIds: uuid('reopened_staff_ids').array().notNull().default(sql`'{}'::uuid[]`),
    sourceRef: text('source_ref').unique(),
    importRunId: uuid('import_run_id').references(() => hrImportRuns.id),
    createdBy: uuid('created_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('team_plans_cycle_supervisor_idx').on(t.cycleId, t.supervisorId),
    check('team_plans_state_check', sql`${t.state} in (${list(PlanState.options)})`),
  ],
)

/**
 * A plan's skills: the basket (no track or competency: the skills the supervisor starred) and the skills chosen for
 * a track's competency. Each names the skill's revision when it was chosen.
 */
export const teamPlanSkills = pgTable(
  'team_plan_skills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => teamPlans.id),
    trackId: uuid('track_id').references(() => careerTracks.id),
    competencyId: uuid('competency_id').references(() => competencies.id),
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id),
    revisionId: uuid('revision_id').references(() => skillRevisions.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('team_plan_skills_slot_check', sql`(${t.trackId} is null) = (${t.competencyId} is null)`),
    uniqueIndex('team_plan_skills_basket_idx').on(t.planId, t.skillId).where(sql`${t.trackId} is null`),
    uniqueIndex('team_plan_skills_choice_idx').on(t.planId, t.trackId, t.competencyId, t.skillId).where(sql`${t.trackId} is not null`),
  ],
)

/**
 * What a supervisor expects of a person in a cycle (§6.3): versions 1, 2, … per person per cycle (append-only: a
 * trigger). The latest is current; an IDP answer for an older version is dropped.
 */
export const expectations = pgTable(
  'expectations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    seq: integer('seq').notNull(),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    expectedLevel: integer('expected_level').notNull(),
    currentLevel: integer('current_level'),
    basis: text('basis').notNull().default('unknown'),
    reason: text('reason').notNull().default(''),
    setBy: uuid('set_by').references(() => people.id),
    setByRole: text('set_by_role').notNull(),
    sourceRef: text('source_ref').unique(),
    importRunId: uuid('import_run_id').references(() => hrImportRuns.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('expectations_seq_idx').on(t.cycleId, t.staffId, t.seq),
    check('expectations_level_check', sql`${t.expectedLevel} between 1 and 4 and (${t.currentLevel} is null or ${t.currentLevel} between 0 and 4)`),
    check('expectations_basis_check', sql`${t.basis} in (${list(LevelBasis.options)})`),
    check('expectations_role_check', sql`${t.setByRole} in ('supervisor', 'hr_admin', 'import')`),
  ],
)

/** A person's own target for a cycle (§6.3): theirs alone, never overwritten by the supervisor's expectation. */
export const personalGoals = pgTable(
  'personal_goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    targetLevel: integer('target_level').notNull(),
    note: text('note').notNull().default(''),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('personal_goals_unique_idx').on(t.cycleId, t.staffId), check('personal_goals_level_check', sql`${t.targetLevel} between 1 and 4`)],
)

/**
 * A person's IDP for a cycle (§6.3, §9): bound to the expectation version (`expectation_seq`). The AI's draft
 * (`ai_text`, for `ai_seq`) never overwrites the supervisor's text (`human_text`, written for `human_seq`).
 */
export const idps = pgTable(
  'idps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    expectationId: uuid('expectation_id')
      .notNull()
      .references(() => expectations.id),
    expectationSeq: integer('expectation_seq').notNull(),
    state: text('state').notNull().default('pending'),
    aiText: text('ai_text').notNull().default(''),
    aiSeq: integer('ai_seq'),
    /** The AI draft's receipt (an hr_audit `idp_ai` row: model, prompt version, input hash). */
    aiReceiptId: uuid('ai_receipt_id').references(() => hrAudit.id),
    humanText: text('human_text').notNull().default(''),
    humanSeq: integer('human_seq'),
    editedBy: uuid('edited_by').references(() => people.id),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    staffComment: text('staff_comment').notNull().default(''),
    staffCommentAt: timestamp('staff_comment_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    sourceRef: text('source_ref').unique(),
    importRunId: uuid('import_run_id').references(() => hrImportRuns.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('idps_unique_idx').on(t.cycleId, t.staffId), check('idps_state_check', sql`${t.state} in (${list(IdpState.options)})`)],
)

/**
 * Certifications (§6.3): facts with a basis; the status (current, continuing, expired, …) is computed from them and
 * the policy, never stored. An imported or entered one counts only once an HR admin verifies it.
 */
export const certifications = pgTable(
  'certifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    level: integer('level').notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    expiresOn: date('expires_on', { mode: 'string' }),
    basis: text('basis').notNull(),
    conditional: boolean('conditional').notNull().default(false),
    verified: boolean('verified').notNull().default(false),
    verifiedBy: uuid('verified_by').references(() => people.id),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    /** Verified by the only HR admin (none other in 30 days) who recorded or imported it, with a reason. */
    selfVerified: boolean('self_verified').notNull().default(false),
    policyId: uuid('policy_id').references(() => certPolicies.id),
    /** The result publication (phase 5) it came from, or the rollover that stepped it down. */
    publicationId: uuid('publication_id').references((): AnyPgColumn => resultPublications.id),
    rolloverId: uuid('rollover_id').references((): AnyPgColumn => hrRollovers.id),
    reason: text('reason').notNull().default(''),
    sourceRef: text('source_ref').unique(),
    importRunId: uuid('import_run_id').references(() => hrImportRuns.id),
    /** Who recorded or imported it: never the one who verifies it, except a lone HR admin (security review M1). */
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    /** The account the staff record was linked to when it was recorded: that person never verifies it (M1-bis). */
    subjectPersonId: uuid('subject_person_id').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('certifications_level_check', sql`${t.level} between 1 and 4`),
    check('certifications_basis_check', sql`${t.basis} in (${list(CertBasis.options)})`),
    check('certifications_dates_check', sql`${t.expiresOn} is null or ${t.expiresOn} >= ${t.effectiveFrom}`),
    index('certifications_staff_idx').on(t.staffId, t.effectiveFrom),
  ],
)

/**
 * Another HR admin's second look at a verified certification whose record is now linked to who recorded or verified
 * it (security re-check 3 of 1.75.0, G1). Until one exists for the person linked now, the certification does not
 * count. Append-only.
 */
export const certificationReverifications = pgTable(
  'certification_reverifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    certificationId: uuid('certification_id')
      .notNull()
      .references(() => certifications.id),
    /** The account the record was linked to: the look holds for this person only. */
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id),
    verifiedBy: uuid('verified_by')
      .notNull()
      .references(() => people.id),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('certification_reverifications_cert_person_idx').on(t.certificationId, t.personId),
    check('certification_reverifications_four_eyes_check', sql`${t.verifiedBy} <> ${t.personId}`),
  ],
)

/** Imported exam history (§6.3): read-only (append-only), never a certification by itself. */
export const legacyResults = pgTable(
  'legacy_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    trackId: uuid('track_id').references(() => careerTracks.id),
    requestedLevel: integer('requested_level'),
    resultLevel: integer('result_level'),
    score: numeric('score', { precision: 7, scale: 2 }),
    examDate: date('exam_date', { mode: 'string' }),
    documentStatus: text('document_status').notNull().default(''),
    conditional: boolean('conditional').notNull().default(false),
    sourceRef: text('source_ref').notNull().unique(),
    importRunId: uuid('import_run_id').references(() => hrImportRuns.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('legacy_results_staff_idx').on(t.staffId)],
)

// ---- บุคลากรและสมรรถนะ, phase 4: portfolios and evidence (proposal §6.4) ----

/**
 * A person's portfolio for one cycle and track. At most one is open per person and cycle: opening another track
 * closes the open one (kept, with its evidence). Phase 5 adds submitted and withdrawn.
 */
export const portfolios = pgTable(
  'portfolios',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    targetLevel: integer('target_level').notNull(),
    state: text('state').notNull().default('open'),
    /** "Do not use AI on my portfolio" (§7.3): nothing of it goes to the AI. */
    noAi: boolean('no_ai').notNull().default(false),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** A supervisor returned the application (phase 5): the person may change it again until this day (Bangkok). */
    reopenedUntil: date('reopened_until', { mode: 'string' }),
  },
  (t) => [
    uniqueIndex('portfolios_open_idx').on(t.staffId, t.cycleId).where(sql`${t.state} = 'open'`),
    index('portfolios_cycle_idx').on(t.cycleId),
    check('portfolios_state_check', sql`${t.state} in (${list(PortfolioState.options)})`),
    check('portfolios_level_check', sql`${t.targetLevel} between 1 and 4`),
  ],
)

/**
 * One uploaded evidence file version: its bytes (object storage, `hr/evidence/…`, never reachable through the project
 * attachment routes), hash and the text of each page (page-aware extraction; an empty page is unreadable). Facts:
 * append-only, except that retention (D17) removes the bytes and the text (`purged_at`).
 */
export const evidenceFiles = pgTable(
  'evidence_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    storageKey: text('storage_key').notNull().unique(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    contentHash: text('content_hash').notNull(),
    pageCount: integer('page_count').notNull(),
    /** The text of each page; null after retention removed it. */
    pageTexts: text('page_texts').array(),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    purgedAt: timestamp('purged_at', { withTimezone: true }),
  },
  (t) => [index('evidence_files_staff_idx').on(t.staffId)],
)

/** A piece of evidence: an uploaded file, or a link to the person's own work in Yoda (never a copy of it). */
export const evidenceItems = pgTable(
  'evidence_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    portfolioId: uuid('portfolio_id')
      .notNull()
      .references(() => portfolios.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    title: text('title').notNull(),
    workDate: date('work_date', { mode: 'string' }).notNull(),
    ownerRole: text('owner_role').notNull().default('member'),
    explanation: text('explanation').notNull().default(''),
    fileId: uuid('file_id').references(() => evidenceFiles.id),
    yodaKind: text('yoda_kind'),
    yodaId: uuid('yoda_id'),
    /** The file's hash, or the hash of the Yoda item's text when it was added. */
    contentHash: text('content_hash').notNull(),
    staleAfter: date('stale_after', { mode: 'string' }),
    noAi: boolean('no_ai').notNull().default(false),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    purgedAt: timestamp('purged_at', { withTimezone: true }),
  },
  (t) => [
    index('evidence_items_portfolio_idx').on(t.portfolioId),
    index('evidence_items_staff_idx').on(t.staffId),
    check('evidence_items_source_check', sql`(${t.fileId} is not null) <> (${t.yodaKind} is not null and ${t.yodaId} is not null)`),
    check('evidence_items_owner_role_check', sql`${t.ownerRole} in (${list(EvidenceOwnerRole.options)})`),
    check('evidence_items_yoda_kind_check', sql`${t.yodaKind} is null or ${t.yodaKind} in (${list(YodaRefKind.options)})`),
  ],
)

/** A confirmed link from evidence to one rubric criterion or one skill: counted once per criterion (§6.4). */
export const evidenceLinks = pgTable(
  'evidence_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    evidenceId: uuid('evidence_id')
      .notNull()
      .references(() => evidenceItems.id),
    criterionId: uuid('criterion_id').references(() => rubricCriteria.id),
    skillId: uuid('skill_id').references(() => skills.id),
    competencyId: uuid('competency_id')
      .notNull()
      .references(() => competencies.id),
    /** `person` (chosen by hand) or `ai` (a suggestion the person accepted). */
    origin: text('origin').notNull(),
    analysisId: uuid('analysis_id').references((): AnyPgColumn => evidenceAnalyses.id),
    confirmedBy: uuid('confirmed_by')
      .notNull()
      .references(() => people.id),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('evidence_links_criterion_idx').on(t.evidenceId, t.criterionId).where(sql`${t.criterionId} is not null`),
    uniqueIndex('evidence_links_skill_idx').on(t.evidenceId, t.skillId).where(sql`${t.skillId} is not null`),
    check('evidence_links_target_check', sql`(${t.criterionId} is null) <> (${t.skillId} is null)`),
    check('evidence_links_origin_check', sql`${t.origin} in ('person', 'ai')`),
  ],
)

/**
 * The AI's reading of one evidence version (§9): document type, facts with page and excerpt, suggested criteria and
 * skills (only ids from the allow-list sent), missing information and flags. A proposal, never a score (D12). Once it
 * leaves `running` it is a fact: append-only, except that retention (D17) clears the text it holds (`purged_at`).
 */
export const evidenceAnalyses = pgTable(
  'evidence_analyses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    evidenceId: uuid('evidence_id')
      .notNull()
      .references(() => evidenceItems.id),
    contentHash: text('content_hash').notNull(),
    rubricVersionId: uuid('rubric_version_id').references(() => rubricVersions.id),
    /** Hash of exactly what was sent: the same input returns this proposal instead of asking again. */
    inputHash: text('input_hash').notNull(),
    state: text('state').notNull().default('running'),
    documentType: text('document_type').notNull().default(''),
    pageCount: integer('page_count').notNull().default(0),
    unreadablePages: integer('unreadable_pages').array().notNull().default(sql`'{}'::integer[]`),
    facts: jsonb('facts').$type<AnalysisFact[]>().notNull().default(sql`'[]'::jsonb`),
    suggestions: jsonb('suggestions').$type<AnalysisSuggestion[]>().notNull().default(sql`'[]'::jsonb`),
    missing: jsonb('missing').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    flags: jsonb('flags')
      .$type<{ personalData: boolean; injectionSuspected: boolean; dropped: number }>()
      .notNull()
      .default(sql`'{"personalData":false,"injectionSuspected":false,"dropped":0}'::jsonb`),
    model: text('model'),
    promptVersion: text('prompt_version').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    purgedAt: timestamp('purged_at', { withTimezone: true }),
  },
  (t) => [
    index('evidence_analyses_evidence_idx').on(t.evidenceId, t.createdAt),
    check('evidence_analyses_state_check', sql`${t.state} in (${list(AnalysisState.options)})`),
  ],
)


// ---- บุคลากรและสมรรถนะ, phase 5: assessment, exams, publication, rollover (proposal §6.4) ----

/**
 * One person's application in a cycle: the portfolio as submitted (`snapshot`: rules, evidence versions and hashes,
 * links; `snapshot_hash` proves it unchanged), then the supervisor's and committee's stages and the exam. Never
 * deleted (a trigger); the snapshot changes only on a resubmission after a return, and a published application no
 * longer changes (a trigger).
 */
export const assessmentApplications = pgTable(
  'assessment_applications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    portfolioId: uuid('portfolio_id')
      .notNull()
      .references(() => portfolios.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    targetLevel: integer('target_level').notNull(),
    kind: text('kind').notNull(),
    state: text('state').notNull().default('submitted'),
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    snapshotHash: text('snapshot_hash').notNull(),
    autoSubmitted: boolean('auto_submitted').notNull().default(false),
    /** Null: the auto-submit job at the cut-off. */
    submittedBy: uuid('submitted_by').references(() => people.id),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
    /** The account the staff record was linked to at submission: never one of its reviewers, scorers or publishers. */
    subjectPersonId: uuid('subject_person_id').references(() => people.id),
    examGroupId: uuid('exam_group_id').references((): AnyPgColumn => examGroups.id),
    examSessionId: uuid('exam_session_id').references((): AnyPgColumn => examSessions.id),
    /** The published exam configuration the scores were entered against (fixed at the first score). */
    examConfigId: uuid('exam_config_id').references((): AnyPgColumn => examConfigs.id),
    examFinalizedAt: timestamp('exam_finalized_at', { withTimezone: true }),
    examAbsent: boolean('exam_absent').notNull().default(false),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('assessment_applications_one_idx').on(t.staffId, t.cycleId).where(sql`${t.state} <> 'withdrawn'`),
    index('assessment_applications_cycle_idx').on(t.cycleId, t.state),
    check('assessment_applications_kind_check', sql`${t.kind} in (${list(ApplicationKind.options)})`),
    check('assessment_applications_state_check', sql`${t.state} in (${list(ApplicationState.options)})`),
    check('assessment_applications_level_check', sql`${t.targetLevel} between 1 and 4`),
  ],
)

/** Every step on an application, with who (name and role as they were) and why: append-only (a trigger). */
export const assessmentDecisions = pgTable(
  'assessment_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicationId: uuid('application_id')
      .notNull()
      .references(() => assessmentApplications.id),
    stage: text('stage').notNull(),
    decision: text('decision').notNull(),
    reason: text('reason').notNull().default(''),
    /** manual_score: { criterionId, points }; committee: the scorer's result as recorded. */
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    actorId: uuid('actor_id').references(() => people.id),
    actorName: text('actor_name'),
    actorRole: text('actor_role').notNull(),
    commandId: uuid('command_id').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('assessment_decisions_application_idx').on(t.applicationId, t.createdAt),
    check('assessment_decisions_stage_check', sql`${t.stage} in (${list(DecisionStage.options)})`),
    check('assessment_decisions_role_check', sql`${t.actorRole} in (${list(AssessmentActorRole.options)})`),
  ],
)

/** An exam group of a cycle: the track group it examines and how (computer, oral, pitching; entry only, D13). */
export const examGroups = pgTable(
  'exam_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    trackGroup: text('track_group').notNull(),
    mode: text('mode').notNull(),
    title: text('title').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('exam_groups_cycle_idx').on(t.cycleId), check('exam_groups_mode_check', sql`${t.mode} in (${list(ExamMode.options)})`)],
)

/**
 * A version of a group's exam rules: components (weights total 100, checked on publishing) and the pass total per
 * target level (D10). A draft may change; a published one never does (a trigger), a change is a new version.
 */
export const examConfigs = pgTable(
  'exam_configs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => examGroups.id),
    version: integer('version').notNull(),
    passRules: jsonb('pass_rules').$type<Record<string, { minTotal: number; operator: '>' | '>=' }>>().notNull(),
    reason: text('reason').notNull().default(''),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    publishedBy: uuid('published_by').references(() => people.id),
  },
  (t) => [
    uniqueIndex('exam_configs_version_idx').on(t.groupId, t.version),
    uniqueIndex('exam_configs_one_draft_idx').on(t.groupId).where(sql`${t.publishedAt} is null`),
  ],
)

export const examComponents = pgTable(
  'exam_components',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    configId: uuid('config_id')
      .notNull()
      .references(() => examConfigs.id),
    ordinal: integer('ordinal').notNull(),
    name: text('name').notNull(),
    maxScore: numeric('max_score', { precision: 9, scale: 2 }).notNull(),
    weight: numeric('weight', { precision: 6, scale: 2 }).notNull(),
    minPercent: numeric('min_percent', { precision: 5, scale: 2 }),
  },
  (t) => [
    uniqueIndex('exam_components_ordinal_idx').on(t.configId, t.ordinal),
    check('exam_components_values_check', sql`${t.maxScore} > 0 and ${t.weight} > 0 and ${t.weight} <= 100 and (${t.minPercent} is null or ${t.minPercent} between 0 and 100)`),
  ],
)

export const examSessions = pgTable(
  'exam_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => examGroups.id),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    place: text('place').notNull().default(''),
    agendaId: uuid('agenda_id').references(() => agendas.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('exam_sessions_group_idx').on(t.groupId), check('exam_sessions_dates_check', sql`${t.endsAt} > ${t.startsAt}`)],
)

/**
 * A component's score for an application: a draft (committee and HR admins only) until finalized; a final score never
 * changes (a trigger). A correction after publication is a new publication, not an edit.
 */
export const examScores = pgTable(
  'exam_scores',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    applicationId: uuid('application_id')
      .notNull()
      .references(() => assessmentApplications.id),
    componentId: uuid('component_id')
      .notNull()
      .references(() => examComponents.id),
    score: numeric('score', { precision: 9, scale: 2 }).notNull(),
    state: text('state').notNull().default('draft'),
    enteredBy: uuid('entered_by')
      .notNull()
      .references(() => people.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('exam_scores_unique_idx').on(t.applicationId, t.componentId),
    check('exam_scores_state_check', sql`${t.state} in ('draft', 'final')`),
    check('exam_scores_score_check', sql`${t.score} >= 0`),
  ],
)

/**
 * A publication of results, citing the committee meeting that approved them. Immutable (a trigger); a correction is
 * a new publication with a reason that names the one it corrects.
 */
export const resultPublications = pgTable(
  'result_publications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    agendaId: uuid('agenda_id')
      .notNull()
      .references(() => agendas.id),
    meetingTitle: text('meeting_title').notNull(),
    meetingAt: timestamp('meeting_at', { withTimezone: true }).notNull(),
    publishedBy: uuid('published_by')
      .notNull()
      .references(() => people.id),
    publishedByName: text('published_by_name'),
    reason: text('reason').notNull().default(''),
    correctsId: uuid('corrects_id').references((): AnyPgColumn => resultPublications.id),
    commandId: uuid('command_id').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('result_publications_cycle_idx').on(t.cycleId),
    check('result_publications_correction_reason_check', sql`${t.correctsId} is null or length(btrim(${t.reason})) > 0`),
  ],
)

/** One published result: immutable (a trigger). The latest for an application is the one that counts. */
export const assessmentResults = pgTable(
  'assessment_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    publicationId: uuid('publication_id')
      .notNull()
      .references(() => resultPublications.id),
    applicationId: uuid('application_id')
      .notNull()
      .references(() => assessmentApplications.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    trackId: uuid('track_id')
      .notNull()
      .references(() => careerTracks.id),
    targetLevel: integer('target_level').notNull(),
    kind: text('kind').notNull(),
    outcome: text('outcome').notNull(),
    levelAwarded: integer('level_awarded'),
    /** The weighted exam total as an exact fraction "numerator/denominator", and to two decimals (cut) for showing. */
    examTotal: text('exam_total'),
    examTotalShown: text('exam_total_shown'),
    /** The scores and the document result the outcome came from (the configuration and component ids, as they were). */
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull(),
    certificationId: uuid('certification_id').references(() => certifications.id),
    supersedesId: uuid('supersedes_id').references((): AnyPgColumn => assessmentResults.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('assessment_results_application_idx').on(t.applicationId, t.createdAt),
    index('assessment_results_staff_idx').on(t.staffId),
    uniqueIndex('assessment_results_publication_application_idx').on(t.publicationId, t.applicationId),
    check('assessment_results_outcome_check', sql`${t.outcome} in (${list(ResultOutcome.options)})`),
    check('assessment_results_level_check', sql`${t.levelAwarded} is null or ${t.levelAwarded} between 1 and 4`),
  ],
)

/** A certification a correction took back (append-only): it no longer counts. */
export const certificationRevocations = pgTable('certification_revocations', {
  id: uuid('id').primaryKey().defaultRandom(),
  certificationId: uuid('certification_id')
    .notNull()
    .unique()
    .references(() => certifications.id),
  publicationId: uuid('publication_id')
    .notNull()
    .references(() => resultPublications.id),
  reason: text('reason').notNull(),
  revokedBy: uuid('revoked_by')
    .notNull()
    .references(() => people.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** A cycle's rollover into the next (once per cycle): what happened to each person, as it was. Immutable. */
export const hrRollovers = pgTable('hr_rollovers', {
  id: uuid('id').primaryKey().defaultRandom(),
  fromCycleId: uuid('from_cycle_id')
    .notNull()
    .unique()
    .references(() => hrCycles.id),
  toCycleId: uuid('to_cycle_id')
    .notNull()
    .references(() => hrCycles.id),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  rows: jsonb('rows').$type<Record<string, unknown>[]>().notNull(),
  reason: text('reason').notNull(),
  runBy: uuid('run_by')
    .notNull()
    .references(() => people.id),
  runByName: text('run_by_name'),
  commandId: uuid('command_id').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Someone the rollover says must sit in a cycle (the policy's mandatory sitting rule). Append-only. */
export const mandatorySittings = pgTable(
  'mandatory_sittings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleId: uuid('cycle_id')
      .notNull()
      .references(() => hrCycles.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staffProfiles.id),
    trackId: uuid('track_id').references(() => careerTracks.id),
    level: integer('level'),
    rolloverId: uuid('rollover_id')
      .notNull()
      .references(() => hrRollovers.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('mandatory_sittings_unique_idx').on(t.cycleId, t.staffId)],
)

/**
 * 1.80.0: supervised approvals (docs/design/runner-supervised-approvals.md). A code run's agent asked to run something
 * the runner's own policy does not decide; core decides it: a project's standing approval (`rule`), Yoda's AI for a
 * low-risk call (`ai`), a person on the task page (`person`), or nobody in time (`timeout`). `binding` is the sha256 of
 * the run, the tool, where it runs and the exact call: an answer is for that call only. `command` is the call as shown
 * (secrets cut out); the exact call is never stored. One row per agent tool call (`run_id`, `request_key`).
 */
export const toolApprovals = pgTable(
  'tool_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workItemId: uuid('work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id').references(() => projectRepos.id, { onDelete: 'set null' }),
    requestKey: text('request_key').notNull(),
    tool: text('tool').notNull(),
    command: text('command').notNull(),
    normalized: text('normalized').notNull(),
    /** sha256 of the normalized command and tool: what a standing approval of the project matches. */
    normalizedHash: text('normalized_hash').notNull(),
    cwd: text('cwd').notNull().default('.'),
    purpose: text('purpose'),
    why: text('why').notNull(),
    binding: text('binding').notNull(),
    status: text('status').notNull().default('pending'),
    decidedBy: text('decided_by'),
    deciderId: uuid('decider_id').references(() => people.id),
    scope: text('scope'),
    note: text('note'),
    aiRisk: text('ai_risk'),
    aiReason: text('ai_reason'),
    waitUntil: timestamp('wait_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** 1.82.0: a person answered after the agent stopped waiting (the request had expired): a late answer. */
    lateAt: timestamp('late_at', { withTimezone: true }),
    /** 1.82.0: a late approval counts once: the later request of the same call it approved. */
    usedById: uuid('used_by_id'),
    /** 1.82.0: the agent stopped the round for this approval (`await_approval`), and why it cannot go on without it. */
    awaitedAt: timestamp('awaited_at', { withTimezone: true }),
    awaitWhy: text('await_why'),
    /**
     * 1.84.0: team-language translations of purpose, aiReason, note and awaitWhy for people (the job
     * `approval-translate`), each with the text it translates: used only while the column still holds that text.
     * The columns above stay as written: the runner and the approval rules read those.
     */
    shown: jsonb('shown').$type<Partial<Record<'purpose' | 'aiReason' | 'note' | 'awaitWhy', { from: string; to: string }>>>(),
  },
  (t) => [
    uniqueIndex('tool_approvals_request_idx').on(t.runId, t.requestKey),
    index('tool_approvals_task_idx').on(t.taskId, t.createdAt),
    check('tool_approvals_status_check', sql`${t.status} in ('pending', 'approved', 'denied', 'expired')`),
    check('tool_approvals_decided_by_check', sql`${t.decidedBy} is null or ${t.decidedBy} in ('rule', 'ai', 'person', 'policy', 'timeout')`),
    check('tool_approvals_scope_check', sql`${t.scope} is null or ${t.scope} in ('once', 'always')`),
  ],
)

/**
 * 1.80.0: a project's standing approvals ("always for this project", given by a person on a task's approval): the
 * exact command (normalized, wrappers off) in one repository, for the agents of the project's code runs. Revoked ones
 * stay for the record.
 */
export const projectCommandAllowances = pgTable(
  'project_command_allowances',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    repoId: uuid('repo_id').references(() => projectRepos.id, { onDelete: 'cascade' }),
    tool: text('tool').notNull(),
    command: text('command').notNull(),
    normalizedHash: text('normalized_hash').notNull(),
    fromApprovalId: uuid('from_approval_id').references(() => toolApprovals.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => people.id),
  },
  (t) => [index('project_command_allowances_match_idx').on(t.projectId, t.normalizedHash)],
)

/**
 * 1.83.0: the agent baseline (docs/design/runner-agent-baseline.md). An item is one instructions text, skill, agent or
 * plugin of the organisation (`project_id` null) or of a project. Its files are content-addressed blobs. Publishing
 * a scope snapshots its items into a revision; a run gets the org's and its project's latest revisions.
 */
export const agentBaselineItems = pgTable(
  'agent_baseline_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    source: jsonb('source').$type<BaselineSource>().notNull(),
    files: jsonb('files').$type<BaselineFile[]>().notNull().default(sql`'[]'::jsonb`),
    disabledParts: jsonb('disabled_parts').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    keepLsp: boolean('keep_lsp').notNull().default(false),
    hasScripts: boolean('has_scripts').notNull().default(false),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by').references(() => people.id),
  },
  (t) => [
    check('agent_baseline_items_kind_check', sql`${t.kind} in (${list(BaselineKind.options)})`),
    uniqueIndex('agent_baseline_items_org_name_idx').on(t.kind, t.name).where(sql`${t.projectId} is null`),
    uniqueIndex('agent_baseline_items_project_name_idx').on(t.projectId, t.kind, t.name).where(sql`${t.projectId} is not null`),
  ],
)

/** File contents of baseline items, by SHA-256 (shared by items and revisions; never changed). */
export const agentBaselineBlobs = pgTable('agent_baseline_blobs', {
  sha256: text('sha256').primaryKey(),
  content: bytea('content').notNull(),
  size: integer('size').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/** A scope's settings that are not items: its built-in hooks (org) and the org items a project switched off. */
export const agentBaselineScopes = pgTable(
  'agent_baseline_scopes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    hooks: jsonb('hooks').$type<Partial<Record<BuiltinHook, boolean>>>().notNull().default(sql`'{}'::jsonb`),
    disabledOrgItems: jsonb('disabled_org_items').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by').references(() => people.id),
  },
  (t) => [
    uniqueIndex('agent_baseline_scopes_scope_idx').on(sql`(coalesce(${t.projectId}, '00000000-0000-0000-0000-000000000000'::uuid))`),
  ],
)

export type BaselineSnapshot = {
  /** `hasScripts` since the security review of PR #164 (L5): an org item with scripts is never shadowed by a project's. */
  items: { id: string; kind: BaselineKind; name: string; files: BaselineFile[]; disabledParts: string[]; keepLsp: boolean; hasScripts?: boolean }[]
  hooks: Partial<Record<BuiltinHook, boolean>>
  disabledOrgItems: string[]
}

/** A published revision of a scope: an immutable snapshot of its enabled items, hooks and switches. */
export const agentBaselineRevisions = pgTable(
  'agent_baseline_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    n: integer('n').notNull(),
    snapshot: jsonb('snapshot').$type<BaselineSnapshot>().notNull(),
    note: text('note').notNull().default(''),
    publishedBy: uuid('published_by').references(() => people.id),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('agent_baseline_revisions_org_n_idx').on(t.n).where(sql`${t.projectId} is null`),
    uniqueIndex('agent_baseline_revisions_project_n_idx').on(t.projectId, t.n).where(sql`${t.projectId} is not null`),
  ],
)

/** An import from a runner's machine (design 2.2): a list of what it has, the admin's picks, what was made. */
export const setupScans = pgTable(
  'setup_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runnerId: uuid('runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    state: text('state').notNull().default('requested'),
    items: jsonb('items').$type<ScanItem[]>().notNull().default(sql`'[]'::jsonb`),
    picks: jsonb('picks').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    memoryProjectId: uuid('memory_project_id').references(() => projects.id, { onDelete: 'set null' }),
    error: text('error'),
    result: jsonb('result').$type<{ items: number; memoryDrafts: number; refused: { key: string; why: string }[] }>(),
    requestedBy: uuid('requested_by').references(() => people.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('setup_scans_state_check', sql`${t.state} in (${list(SetupScanState.options)})`), index('setup_scans_runner_idx').on(t.runnerId, t.state)],
)

// ---------------------------------------------------------------------------------------------------------------
// Server operations over SSH, phase 1 (docs/design/2026-12-19-infra-ssh-operations.md, 1.101.0)
// ---------------------------------------------------------------------------------------------------------------

/** A site (§5): a network area whose hosts its infra runners reach. `from_addresses` go into generated keys' `from=`. */
export const infraSites = pgTable(
  'infra_sites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    note: text('note').notNull().default(''),
    fromAddresses: text('from_addresses').array().notNull().default(sql`'{}'::text[]`),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('infra_sites_name_idx').on(sql`lower(${t.name})`)],
)

/**
 * An infra runner's own X25519 key (§4.2): made on the runner, the private half never leaves it. An admin confirms the
 * fingerprint and the site; only confirmed keys get seals. A new key (the runner lost its file) is pending again.
 */
export const infraRunnerKeys = pgTable(
  'infra_runner_keys',
  {
    runnerId: uuid('runner_id')
      .primaryKey()
      .references(() => runners.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id').references(() => infraSites.id, { onDelete: 'set null' }),
    publicKey: text('public_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    status: text('status').notNull().default('pending'),
    confirmedBy: uuid('confirmed_by').references(() => people.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** 1.114.0 (E1): `pairing` (sent with the pairing code its maker vouches for) or `fingerprint` (typed by an admin). */
    confirmedVia: text('confirmed_via'),
    registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * 1.116.0 (peer invite): the fingerprints this runner says it seals to besides its own, as it last reported them.
     * For the Vault page only; core never decides who a runner trusts.
     */
    peers: text('peers').array(),
    peersReportedAt: timestamp('peers_reported_at', { withTimezone: true }),
    /** 1.127.0: what this runner's own config allows the AI to do on servers, as it last said (null: never said). */
    lookMode: text('look_mode'),
  },
  (t) => [
    check('infra_runner_keys_status_check', sql`${t.status} in ('pending', 'confirmed')`),
    check('infra_runner_keys_confirmed_via_check', sql`${t.confirmedVia} is null or ${t.confirmedVia} in ('pairing', 'fingerprint')`),
    check('infra_runner_keys_confirmed_check', sql`${t.status} = 'pending' or (${t.siteId} is not null and ${t.confirmedAt} is not null)`),
    index('infra_runner_keys_site_idx').on(t.siteId),
  ],
)

/**
 * 1.116.0 (peer invite, design §4.3 a): messages one runner of a site sends another (a join request, its answer, an
 * introduction), relayed as they are: core checks the shape and that both keys are confirmed in the same site, and
 * cannot make or check their MACs. Delivered once (deleted when the recipient polls), dropped after a day.
 */
export const infraPeerMessages = pgTable(
  'infra_peer_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'cascade' }),
    fromRunnerId: uuid('from_runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    fromFingerprint: text('from_fingerprint').notNull(),
    toRunnerId: uuid('to_runner_id')
      .notNull()
      .references(() => runners.id, { onDelete: 'cascade' }),
    toFingerprint: text('to_fingerprint').notNull(),
    kind: text('kind').notNull(),
    body: jsonb('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('infra_peer_messages_kind_check', sql`${t.kind} in ('join', 'accept', 'refuse', 'introduce')`), index('infra_peer_messages_to_idx').on(t.toRunnerId, t.createdAt)],
)

/**
 * A server credential (§4.1): metadata in clear, the value only as seals core cannot open (`infra_credential_seals`).
 * There is no column for a value and no way to read one back (O1, O13).
 */
export const infraCredentials = pgTable(
  'infra_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    origin: text('origin').notNull(),
    status: text('status').notNull().default('active'),
    loginUser: text('login_user'),
    sudoMode: text('sudo_mode').notNull().default('none'),
    boundTo: uuid('bound_to').references((): AnyPgColumn => infraCredentials.id, { onDelete: 'restrict' }),
    scope: jsonb('scope').$type<CredentialScope>().notNull(),
    publicKey: text('public_key'),
    fingerprint: text('fingerprint'),
    /** The value's generation (bumped by a replace): part of every seal's AAD, so an older seal never opens as current. */
    generation: integer('generation').notNull().default(1),
    /** Passwords and sudo passwords: a public copy of the hosts sealed with the value (blockers only; runners enforce the sealed list). */
    targets: jsonb('targets').$type<SealTarget[]>().notNull().default([]),
    rotateDays: integer('rotate_days').notNull().default(180),
    rotateDueAt: timestamp('rotate_due_at', { withTimezone: true }),
    /** When the last rotation reminder went out (one before the due date, one when overdue). */
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
    overdueRemindedAt: timestamp('overdue_reminded_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    lastUsedAsset: uuid('last_used_asset').references(() => infraAssets.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => people.id, { onDelete: 'set null' }),
  },
  (t) => [
    check('infra_credentials_kind_check', sql`${t.kind} in (${list(CredentialKind.options)})`),
    check('infra_credentials_origin_check', sql`${t.origin} in (${list(CredentialOrigin.options)})`),
    check('infra_credentials_status_check', sql`${t.status} in (${list(CredentialStatus.options)})`),
    check('infra_credentials_sudo_check', sql`${t.sudoMode} in (${list(SudoMode.options)})`),
    check('infra_credentials_generated_check', sql`${t.origin} = 'imported' or ${t.kind} = 'ssh_key'`),
    check('infra_credentials_login_check', sql`(${t.kind} = 'sudo') = (${t.boundTo} is not null) and (${t.kind} = 'sudo' or ${t.loginUser} is not null)`),
    check('infra_credentials_rotate_days_check', sql`${t.rotateDays} between 7 and 3650`),
    uniqueIndex('infra_credentials_name_idx').on(t.siteId, sql`lower(${t.name})`).where(sql`${t.status} <> 'revoked'`),
    index('infra_credentials_bound_idx').on(t.boundTo),
  ],
)

/** One sealed copy of a credential's value, for one runner key (by its fingerprint): ciphertext only. */
export const infraCredentialSeals = pgTable(
  'infra_credential_seals',
  {
    credentialId: uuid('credential_id')
      .notNull()
      .references(() => infraCredentials.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    blob: text('blob').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.credentialId, t.fingerprint] }), check('infra_credential_seals_blob_check', sql`${t.blob} ~ '^ys1\\.' and length(${t.blob}) <= 16000`)],
)

/** How to reach a host over SSH (§5): its site, address, port and login credential. */
export const infraSshHosts = pgTable(
  'infra_ssh_hosts',
  {
    assetId: uuid('asset_id')
      .primaryKey()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'restrict' }),
    address: text('address').notNull(),
    port: integer('port').notNull().default(22),
    credentialId: uuid('credential_id').references(() => infraCredentials.id, { onDelete: 'set null' }),
    /** Scope tags (credentials scoped by tag match these): set by vault managers only, never the asset's own tags. */
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    /** Yoda ran on this host before (a first run is always looked at, §9). */
    firstRunAt: timestamp('first_run_at', { withTimezone: true }),
    updatedBy: uuid('updated_by').references(() => people.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('infra_ssh_hosts_port_check', sql`${t.port} between 1 and 65535`), index('infra_ssh_hosts_site_idx').on(t.siteId), index('infra_ssh_hosts_credential_idx').on(t.credentialId)],
)

/**
 * A host's pinned key (§4.6, O12): `scanned` is what the last scan saw; a person confirms one (status `confirmed`).
 * A mismatch sets `changed` and the host takes no jobs until a person confirms again; nothing re-pins on its own.
 */
export const infraHostKeys = pgTable(
  'infra_host_keys',
  {
    assetId: uuid('asset_id')
      .primaryKey()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('scanned'),
    algorithm: text('algorithm'),
    key: text('key'),
    fingerprint: text('fingerprint'),
    scanned: jsonb('scanned').$type<ScannedHostKey[]>().notNull().default(sql`'[]'::jsonb`),
    scannedAt: timestamp('scanned_at', { withTimezone: true }),
    confirmedBy: uuid('confirmed_by').references(() => people.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** Pinned by an admin or infra operator: only then may a password (login or sudo) be sent to the host. */
    confirmedByManager: boolean('confirmed_by_manager').notNull().default(false),
    changedFingerprint: text('changed_fingerprint'),
    changedAt: timestamp('changed_at', { withTimezone: true }),
  },
  (t) => [
    check('infra_host_keys_status_check', sql`${t.status} in ('scanned', 'confirmed', 'changed')`),
    check('infra_host_keys_pin_check', sql`${t.status} = 'scanned' or (${t.algorithm} is not null and ${t.key} is not null and ${t.fingerprint} is not null)`),
  ],
)

/**
 * The short address of the key-only Add server script (1.123.0): at most one per server, so a new command replaces the
 * one before. Only the token's SHA-256 is kept. The row goes when the login works, the server is retired, restored,
 * deleted or started again (infra/ssh/setup-link.ts); past `expires_at` it answers nothing.
 */
export const infraSetupLinks = pgTable(
  'infra_setup_links',
  {
    assetId: uuid('asset_id')
      .primaryKey()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    id: uuid('id').notNull().defaultRandom(),
    tokenHash: text('token_hash').notNull(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'cascade' }),
    credentialId: uuid('credential_id')
      .notNull()
      .references(() => infraCredentials.id, { onDelete: 'cascade' }),
    sudoMode: text('sudo_mode').notNull(),
    /** SHA-256 of the script the page showed: another text (a new key, other runner addresses) is never served. */
    scriptHash: text('script_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    fetches: integer('fetches').notNull().default(0),
    lastFetchedAt: timestamp('last_fetched_at', { withTimezone: true }),
    lastFetchedFrom: text('last_fetched_from'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('infra_setup_links_token_idx').on(t.tokenHash), check('infra_setup_links_sudo_check', sql`${t.sudoMode} in ('none', 'full')`)],
)

/**
 * Work an infra runner of a site does (no model on that machine): make a key, scan host keys, a read-only fact run,
 * a test login, re-seal credentials for a new runner key. `payload` and `result` never hold a value in clear.
 */
export const infraSshJobs = pgTable(
  'infra_ssh_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('queued'),
    assetIds: uuid('asset_ids').array().notNull().default(sql`'{}'::uuid[]`),
    sets: text('sets').array().notNull().default(sql`'{}'::text[]`),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    result: jsonb('result').$type<Record<string, unknown>>(),
    error: text('error'),
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    requestedBy: uuid('requested_by').references(() => people.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    /** Phase 2: the last sign of life of a long job (a step reported, or the runner asked before a step). */
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    check('infra_ssh_jobs_kind_check', sql`${t.kind} in (${list(SshJobKind.options)})`),
    check('infra_ssh_jobs_status_check', sql`${t.status} in (${list(SshJobStatus.options)})`),
    index('infra_ssh_jobs_queue_idx').on(t.siteId, t.createdAt).where(sql`${t.status} = 'queued'`),
    index('infra_ssh_jobs_assets_idx').using('gin', t.assetIds),
  ],
)

/** The latest facts of one set for one host (§10), and the one before (for "what changed since"). Scrubbed twice. */
export const infraHostFacts = pgTable(
  'infra_host_facts',
  {
    assetId: uuid('asset_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    set: text('set').notNull(),
    facts: jsonb('facts').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    jobId: uuid('job_id').references(() => infraSshJobs.id, { onDelete: 'set null' }),
    previous: jsonb('previous'),
    previousAt: timestamp('previous_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.assetId, t.set] }), check('infra_host_facts_set_check', sql`${t.set} in (${list(FactSet.options)})`)],
)

/**
 * A looking session (1.127.0, docs/design/2026-12-25-ai-server-investigation.md): one person's question about one server, one
 * AI run of its own, one runner. What ran stays; outputs and the finding are deleted after 30 days, or by a person.
 */
export const infraLookSessions = pgTable(
  'infra_look_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'restrict' }),
    startedBy: uuid('started_by').references(() => people.id, { onDelete: 'set null' }),
    /** The card or page it was started from: works once. */
    offerId: uuid('offer_id').notNull().unique(),
    question: text('question').notNull(),
    scope: jsonb('scope').$type<LookScope>().notNull(),
    /** AI-written commands allowed by core and by the runner that took it. */
    commands: boolean('commands').notNull(),
    status: text('status').notNull().default('waiting'),
    endReason: text('end_reason'),
    endDetail: text('end_detail'),
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    /** The login, address and host key it was started with: a change of any of them ends it. */
    loginRef: text('login_ref'),
    sandbox: jsonb('sandbox').$type<LookSandbox>(),
    finding: jsonb('finding').$type<LookFinding>(),
    model: text('model'),
    /** Characters of server output sent to the AI provider. */
    sentChars: integer('sent_chars').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    check('infra_look_sessions_status_check', sql`${t.status} in ('waiting', 'active', 'ended')`),
    check('infra_look_sessions_ended_check', sql`(${t.status} = 'ended') = (${t.endReason} is not null and ${t.endedAt} is not null)`),
    uniqueIndex('infra_look_sessions_live_asset_idx').on(t.assetId).where(sql`${t.status} <> 'ended'`),
    uniqueIndex('infra_look_sessions_live_person_idx').on(t.startedBy).where(sql`${t.status} <> 'ended'`),
    index('infra_look_sessions_asset_idx').on(t.assetId, t.startedAt),
  ],
)

/** One step of a looking session: a reader or a command, and what came back (masked by the runner and again by core). */
export const infraLookItems = pgTable(
  'infra_look_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => infraLookSessions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    /** What the runner gets; emptied when it has it (`text` is the masked form people read). */
    args: jsonb('args').$type<Record<string, unknown>>(),
    text: text('text').notNull(),
    why: text('why').notNull().default(''),
    status: text('status').notNull().default('queued'),
    exitCode: integer('exit_code'),
    output: text('output'),
    cut: boolean('cut').notNull().default(false),
    hiddenLines: integer('hidden_lines').notNull().default(0),
    /** SHA-256 of the exact text that ran, as the runner says. */
    sha256: text('sha256'),
    /** The unit is gone from the server (null: not reported). */
    stopped: boolean('stopped'),
    outputGone: text('output_gone'),
    outputGoneBy: uuid('output_gone_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('infra_look_items_seq_idx').on(t.sessionId, t.seq),
    check('infra_look_items_kind_check', sql`${t.kind} in ('reader', 'command')`),
    check('infra_look_items_status_check', sql`${t.status} in (${list(LookItemStatus.options)})`),
    check('infra_look_items_gone_check', sql`${t.outputGone} is null or (${t.outputGone} in ('expired', 'deleted') and ${t.output} is null)`),
  ],
)

/** A person asked the AI for a plan after a look (1.128.0): the second AI run, and the plan it made or why there is none. */
export const infraLookProposals = pgTable(
  'infra_look_proposals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => infraLookSessions.id, { onDelete: 'cascade' }),
    askedBy: uuid('asked_by').references(() => people.id, { onDelete: 'set null' }),
    wish: text('wish').notNull().default(''),
    status: text('status').notNull().default('running'),
    /** `failed`: a fixed word; `none`: the AI's own words on why it proposes nothing. */
    reason: text('reason'),
    planId: uuid('plan_id').references(() => serverPlans.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    check('infra_look_proposals_status_check', sql`${t.status} in ('running', 'planned', 'none', 'failed')`),
    check('infra_look_proposals_plan_check', sql`${t.status} <> 'running' or ${t.planId} is null`),
    uniqueIndex('infra_look_proposals_running_idx').on(t.sessionId).where(sql`${t.status} = 'running'`),
  ],
)

/** A folder a plan moved aside instead of deleting it (1.128.0): it waits on the server until a person's plan puts it back or deletes it. */
export const serverSetAside = pgTable(
  'server_set_aside',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id')
      .notNull()
      .references(() => serverPlans.id, { onDelete: 'restrict' }),
    fromPath: text('from_path').notNull(),
    atPath: text('at_path').notNull(),
    hash: text('hash').notNull(),
    entries: integer('entries').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    state: text('state').notNull().default('aside'),
    /** False: a removal broke off, so nobody knows whether it is there and how much of it (security review of #296, S6). */
    whole: boolean('whole').notNull().default(true),
    movedAt: timestamp('moved_at', { withTimezone: true }).notNull().defaultNow(),
    doneAt: timestamp('done_at', { withTimezone: true }),
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
  },
  (t) => [check('server_set_aside_state_check', sql`${t.state} in ('aside', 'deleted', 'restored', 'gone')`), uniqueIndex('server_set_aside_place_idx').on(t.assetId, t.atPath)],
)

/** What Yoda learned about a host (§10): short notes with a source; the AI's are drafts until a person keeps them. */
export const infraHostNotes = pgTable(
  'infra_host_notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => infraAssets.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    source: text('source').notNull().default(''),
    status: text('status').notNull().default('kept'),
    byAi: boolean('by_ai').notNull().default(false),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('infra_host_notes_status_check', sql`${t.status} in ('draft', 'kept')`), index('infra_host_notes_asset_idx').on(t.assetId, t.createdAt)],
)

/**
 * The server operations audit (§12): append-only (triggers refuse UPDATE, DELETE and TRUNCATE). Never a value: names,
 * fingerprints, hosts and outcomes only.
 */
export const infraOpsAudit = pgTable(
  'infra_ops_audit',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid('actor_id'),
    actorKind: text('actor_kind').notNull(),
    action: text('action').notNull(),
    siteId: uuid('site_id'),
    credentialId: uuid('credential_id'),
    assetId: uuid('asset_id'),
    jobId: uuid('job_id'),
    runnerId: uuid('runner_id'),
    summary: text('summary').notNull().default(''),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    check('infra_ops_audit_actor_kind_check', sql`${t.actorKind} in ('person', 'system', 'runner')`),
    index('infra_ops_audit_at_idx').on(t.at),
    index('infra_ops_audit_credential_idx').on(t.credentialId, t.at),
    index('infra_ops_audit_asset_idx').on(t.assetId, t.at),
  ],
)

// ---------------------------------------------------------------------------------------------------------------
// Server operations phase 2 (1.103.0): plans of typed steps, approvals, runs and their per-host logs
// ---------------------------------------------------------------------------------------------------------------

/**
 * A plan (§7.2): the resolved plan (targets, batches, steps, risks, approval rule) and its hash, the dry run's
 * outcome and hash. Approvals sign both hashes. Rows are never deleted.
 */
export const serverPlans = pgTable(
  'server_plans',
  {
    id: uuid('id').primaryKey(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => infraSites.id, { onDelete: 'restrict' }),
    requestedBy: uuid('requested_by').references(() => people.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('checking'),
    plan: jsonb('plan').$type<ResolvedPlan>().notNull(),
    planHash: text('plan_hash').notNull(),
    risk: text('risk').notNull(),
    assetIds: uuid('asset_ids').array().notNull(),
    dryRunJobId: uuid('dry_run_job_id').references(() => infraSshJobs.id, { onDelete: 'set null' }),
    /** Per host: the dry run's outcome (`{ assetId, outcome, error }`). */
    dryRun: jsonb('dry_run').$type<{ assetId: string; outcome: string; error: string | null }[]>(),
    dryRunHash: text('dry_run_hash'),
    dryRunAt: timestamp('dry_run_at', { withTimezone: true }),
    /** 1.128.0: a second AI's look at a plan from a look (help for the approver, never part of what is approved). */
    secondCheck: jsonb('second_check').$type<SecondCheck>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('server_plans_status_check', sql`${t.status} in (${list(ServerPlanStatus.options)})`),
    check('server_plans_risk_check', sql`${t.risk} in (${list(OpsRisk.options)})`),
    index('server_plans_assets_idx').using('gin', t.assetIds),
    index('server_plans_requested_idx').on(t.requestedBy, t.createdAt),
  ],
)

/** Who confirmed, approved or rejected a plan, and the plan and dry-run hashes they saw (append-only). */
export const serverPlanApprovals = pgTable(
  'server_plan_approvals',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => serverPlans.id, { onDelete: 'restrict' }),
    personId: uuid('person_id').notNull(),
    decision: text('decision').notNull(),
    planHash: text('plan_hash').notNull(),
    dryRunHash: text('dry_run_hash'),
    /** What qualified them (`admin`, `OPS`, `PM`, `DEV`, `OWNER`, `requester`). */
    roles: text('roles').array().notNull().default(sql`'{}'::text[]`),
    blastRadiusAck: boolean('blast_radius_ack').notNull().default(false),
    reason: text('reason'),
    /** 1.126.0: the admin who asked for the plan approved it alone (the "one admin" setting), always with a reason. */
    alone: boolean('alone').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('server_plan_approvals_decision_check', sql`${t.decision} in ('confirm', 'approve', 'reject')`),
    check('server_plan_approvals_alone_check', sql`not ${t.alone} or (${t.decision} = 'approve' and coalesce(${t.reason}, '') <> '')`),
    index('server_plan_approvals_plan_idx').on(t.planId, t.createdAt),
  ],
)

/** One run of an approved plan: batch by batch (§8.2), stop on first failure, the AI's summary at the end. */
export const serverRuns = pgTable(
  'server_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => serverPlans.id, { onDelete: 'restrict' }),
    status: text('status').notNull().default('queued'),
    startedBy: uuid('started_by').references(() => people.id, { onDelete: 'set null' }),
    batchIndex: integer('batch_index').notNull().default(0),
    batchCount: integer('batch_count').notNull(),
    jobId: uuid('job_id').references(() => infraSshJobs.id, { onDelete: 'set null' }),
    summary: text('summary'),
    summaryAt: timestamp('summary_at', { withTimezone: true }),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** Phase 3 (§8.3): a run (or its next batch) waiting for its maintenance window starts at this time. */
    notBefore: timestamp('not_before', { withTimezone: true }),
    /** Started outside the window by a PM of the hosts' projects or an admin, with a reason (audited `infra.ops.urgent`). */
    urgentBy: uuid('urgent_by').references(() => people.id, { onDelete: 'set null' }),
    urgentReason: text('urgent_reason'),
  },
  (t) => [
    check('server_runs_status_check', sql`${t.status} in (${list(ServerRunStatus.options)})`),
    uniqueIndex('server_runs_plan_idx').on(t.planId),
    index('server_runs_due_idx').on(t.status, t.notBefore),
  ],
)

/**
 * Maintenance windows of server operations (§8.3, phase 3): per environment, or per group (a host scope tag). Set by
 * admins and infra operators; production and shared hosts take plans only inside one (or urgently).
 */
export const serverOpsWindows = pgTable(
  'server_ops_windows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    environment: text('environment'),
    tag: text('tag'),
    days: integer('days').array().notNull(),
    start: text('start').notNull(),
    end: text('end').notNull(),
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('server_ops_windows_scope_check', sql`(${t.environment} is null) <> (${t.tag} is null)`), check('server_ops_windows_time_check', sql`${t.end} > ${t.start}`)],
)

/** Each host of a run: its batch, status and outcome. */
export const serverRunHosts = pgTable(
  'server_run_hosts',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => serverRuns.id, { onDelete: 'restrict' }),
    assetId: uuid('asset_id').notNull(),
    batch: integer('batch').notNull(),
    canary: boolean('canary').notNull().default(false),
    status: text('status').notNull().default('waiting'),
    outcome: text('outcome'),
    error: text('error'),
    currentStep: text('current_step'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.assetId] }),
    check('server_run_hosts_status_check', sql`${t.status} in (${list(RunHostStatus.options)})`),
    index('server_run_hosts_asset_idx').on(t.assetId),
  ],
)

/**
 * The per-host log (§7.1 step 7): every step of a dry run (`check`) or a run, masked on the runner and checked again
 * here. Append-only: a step reported twice keeps its first row.
 */
export const serverRunSteps = pgTable(
  'server_run_steps',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => serverPlans.id, { onDelete: 'restrict' }),
    runId: uuid('run_id'),
    jobId: uuid('job_id').notNull(),
    assetId: uuid('asset_id').notNull(),
    stepId: text('step_id').notNull(),
    kind: text('kind').notNull(),
    phase: text('phase').notNull(),
    status: text('status').notNull(),
    exitCode: integer('exit_code'),
    changed: boolean('changed'),
    command: text('command').notNull().default(''),
    output: text('output').notNull().default(''),
    diff: text('diff'),
    note: text('note'),
    /** Check mode: what the run must find (a file's pre-image, apt's exact plan); covered by the dry-run hash (M1). */
    expect: text('expect'),
    /** Run mode, steps that remove something (1.128.0): what it gave back, and what stayed and why. */
    space: jsonb('space').$type<StepSpace>(),
    /** A vault manager or admin hid `output`, `diff` and `note` after the fact (the only update allowed, B3). */
    redactedAt: timestamp('redacted_at', { withTimezone: true }),
    /** No foreign key: a person removed later must not need an update of this append-only row. */
    redactedBy: uuid('redacted_by'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('server_run_steps_phase_check', sql`${t.phase} in (${list(OpsPhase.options)})`),
    check('server_run_steps_status_check', sql`${t.status} in (${list(OpsStepStatus.options)})`),
    uniqueIndex('server_run_steps_once_idx').on(t.jobId, t.assetId, t.stepId, t.phase),
    index('server_run_steps_plan_idx').on(t.planId, t.assetId, t.id),
    index('server_run_steps_run_idx').on(t.runId, t.assetId, t.id),
  ],
)

/**
 * Work across projects phase A (docs/design/2026-12-19-cross-project.md §4, §12; 1.104.0): how two projects depend on
 * each other. One provider (B) and one consumer (A); a `related` link keeps the lower project id as the consumer. One
 * row per pair and kind: a suggestion, a dismissal, a proposal, an active relation and its end are states of that row.
 */
export const projectRelations = pgTable(
  'project_relations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    consumerProjectId: uuid('consumer_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    providerProjectId: uuid('provider_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    /** The project whose PM declared it (the other side accepts); null while it is only Yoda's suggestion. */
    declaredBy: uuid('declared_by').references(() => projects.id, { onDelete: 'set null' }),
    what: jsonb('what').$type<RelationWhat>().notNull().default(sql`'{"packages":[],"endpoints":[]}'::jsonb`),
    evidence: jsonb('evidence').$type<RelationEvidence[]>().notNull().default(sql`'[]'::jsonb`),
    /** A digest of the evidence when it was dismissed: the suggestion comes back only when the evidence changes. */
    evidenceHash: text('evidence_hash'),
    /** The provider's contacts for this relation; empty = the provider's default contacts. */
    contacts: uuid('contacts').array().notNull().default(sql`'{}'::uuid[]`),
    /** D7, D10 (phases C and D): set by the provider's PM; off by default. */
    allowFullRead: boolean('allow_full_read').notNull().default(false),
    allowContrib: boolean('allow_contrib').notNull().default(false),
    /** Why it was declined, dismissed or ended. */
    reason: text('reason'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    confirmedBy: uuid('confirmed_by').references(() => people.id, { onDelete: 'set null' }),
    endedBy: uuid('ended_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('project_relations_pair_kind_unique').on(t.consumerProjectId, t.providerProjectId, t.kind),
    check('project_relations_kind_check', sql`${t.kind} in (${list(RelationKind.options)})`),
    check('project_relations_state_check', sql`${t.state} in (${list(RelationState.options)})`),
    check('project_relations_two_projects_check', sql`${t.consumerProjectId} <> ${t.providerProjectId}`),
    check('project_relations_related_order_check', sql`${t.kind} <> 'related' OR ${t.consumerProjectId} < ${t.providerProjectId}`),
    index('project_relations_provider_idx').on(t.providerProjectId),
  ],
)

/**
 * What a project publishes for other projects and its directory settings (§4.5, §8.1), with what the last look at its
 * repositories found (`detected`, plain code, no AI: manifests, codegen settings, API addresses, GraphQL type names).
 */
export const projectSurfaces = pgTable('project_surfaces', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** Packages its PM added by hand (`{ ecosystem, name }`), and detected ones the PM hid (names). */
  manualPackages: jsonb('manual_packages').$type<{ ecosystem: PackageEcosystem; name: string }[]>().notNull().default(sql`'[]'::jsonb`),
  hiddenPackages: text('hidden_packages').array().notNull().default(sql`'{}'::text[]`),
  contractGlobs: jsonb('contract_globs').$type<ContractGlobs[]>().notNull().default(sql`'[]'::jsonb`),
  /** D2: relations from library consumers are active without the PM's confirmation. */
  openToConsumers: boolean('open_to_consumers').notNull().default(false),
  /** D5: shown in the directory to members and admins only, never suggested. */
  unlisted: boolean('unlisted').notNull().default(false),
  defaultContacts: uuid('default_contacts').array().notNull().default(sql`'{}'::uuid[]`),
  detected: jsonb('detected').$type<DetectedRepo[]>().notNull().default(sql`'[]'::jsonb`),
  scannedAt: timestamp('scanned_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Work across projects phase B (docs/design/2026-12-19-cross-project.md §6, 1.109.0): A's work item (or one of its
 * phases) waits on a request in another project (B). It follows the request to B's work item and B's release until
 * its condition is met; a waiting phase is held (`waiting_on_project`), a waiting item without phases is not offered
 * to runners.
 */
export const crossDependencies = pgTable(
  'cross_dependencies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    waitingProjectId: uuid('waiting_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    waitingWorkItemId: uuid('waiting_work_item_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    waitingPhaseId: uuid('waiting_phase_id').references(() => workItemPhases.id, { onDelete: 'set null' }),
    /**
     * The wait names a phase (review L5): once that phase is removed by a re-plan (`waiting_phase_id` set null) it is
     * dropped as `phase_removed`, never widened to the whole item.
     */
    phaseScoped: boolean('phase_scoped').notNull().default(false),
    providerProjectId: uuid('provider_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    requestId: uuid('request_id')
      .notNull()
      .references(() => requests.id, { onDelete: 'cascade' }),
    condition: text('condition').notNull(),
    /** For `released`: at least this version (`>= 2.4.0`); null: any release with the work. */
    versionRange: text('version_range'),
    neededBy: date('needed_by', { mode: 'string' }),
    state: text('state').notNull().default('waiting'),
    /** Why it is blocked (B's reason), and the version B said already has it. */
    blockedReason: text('blocked_reason'),
    availableIn: text('available_in'),
    /** What met it: the release, or null (a merge, done, by hand). */
    metReleaseId: uuid('met_release_id').references(() => releases.id, { onDelete: 'set null' }),
    metAt: timestamp('met_at', { withTimezone: true }),
    /** Null: Yoda found it met. */
    metBy: uuid('met_by').references(() => people.id, { onDelete: 'set null' }),
    metReason: text('met_reason'),
    /** Reminders sent once (§6.4): the needed-by date passed; B's plan is later than the needed-by date (that date). */
    lateNotifiedAt: timestamp('late_notified_at', { withTimezone: true }),
    planLateFor: text('plan_late_for'),
    createdBy: uuid('created_by').references(() => people.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('cross_dependencies_condition_check', sql`${t.condition} in (${list(XpCondition.options)})`),
    check('cross_dependencies_state_check', sql`${t.state} in (${list(XpDependencyState.options)})`),
    check('cross_dependencies_two_projects_check', sql`${t.waitingProjectId} <> ${t.providerProjectId}`),
    index('cross_dependencies_request_idx').on(t.requestId),
    index('cross_dependencies_waiting_idx').on(t.waitingWorkItemId),
    index('cross_dependencies_provider_open_idx').on(t.providerProjectId).where(sql`${t.state} in ('waiting', 'blocked')`),
    // Review N3: phase holds and phase starts look waits up by phase.
    index('cross_dependencies_phase_open_idx').on(t.waitingPhaseId).where(sql`${t.state} in ('waiting', 'blocked')`),
  ],
)


/**
 * Work across projects phase C (docs/design/2026-12-19-cross-project.md §7.1, §12; 1.112.0, D13): a question from a
 * person in project A to project B's contacts, when B's published surface does not answer it. It is not a request: it
 * makes no work in B and has no SLA. B's contacts and members answer it (and may keep the answer as knowledge shared
 * with related projects) or turn it into a request in B's inbox; B's PMs are told once after 3 business days.
 */
export const xpQuestions = pgTable(
  'xp_questions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fromProjectId: uuid('from_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    toProjectId: uuid('to_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    fromWorkItemId: uuid('from_work_item_id').references(() => workItems.id, { onDelete: 'set null' }),
    askedBy: uuid('asked_by').references(() => people.id, { onDelete: 'set null' }),
    /** In the asker's words (the team language), and the AI's English working text (empty for a noAi project). */
    question: text('question').notNull(),
    workingText: text('working_text').notNull().default(''),
    /** The asking project was "do not send to AI" when it was asked: B's AI never reads it. */
    noAi: boolean('no_ai').notNull().default(false),
    /** Where the answer goes back to: the chat it was asked from (null: the asker's own chat). */
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    state: text('state').notNull().default('open'),
    answer: text('answer'),
    answeredBy: uuid('answered_by').references(() => people.id, { onDelete: 'set null' }),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    savedEntryId: uuid('saved_entry_id').references(() => knowledgeEntries.id, { onDelete: 'set null' }),
    convertedRequestId: uuid('converted_request_id').references(() => requests.id, { onDelete: 'set null' }),
    /** B's PMs were told it is still open (once, D13). */
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('xp_questions_state_check', sql`${t.state} in (${list(XpQuestionState.options)})`),
    check('xp_questions_two_projects_check', sql`${t.fromProjectId} <> ${t.toProjectId}`),
    index('xp_questions_to_idx').on(t.toProjectId, t.state),
    index('xp_questions_from_idx').on(t.fromProjectId, t.createdAt),
    index('xp_questions_asked_by_idx').on(t.askedBy, t.createdAt),
  ],
)

/** A project's bulletin board (ประกาศ): updates its members post for the others to acknowledge; not work items. */
export const projectBulletins = pgTable(
  'project_bulletins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => people.id),
    title: text('title').notNull(),
    body: text('body').notNull(),
    pinned: boolean('pinned').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** When its author last changed the text; null when never. */
    editedAt: timestamp('edited_at', { withTimezone: true }),
  },
  (t) => [index('project_bulletins_project_idx').on(t.projectId, t.pinned, t.createdAt)],
)

/** Who acknowledged a post, and when; the author has no row (posting it is enough). */
export const projectBulletinAcks = pgTable(
  'project_bulletin_acks',
  {
    bulletinId: uuid('bulletin_id')
      .notNull()
      .references(() => projectBulletins.id, { onDelete: 'cascade' }),
    personId: uuid('person_id')
      .notNull()
      .references(() => people.id),
    ackedAt: timestamp('acked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.bulletinId, t.personId] })],
)
