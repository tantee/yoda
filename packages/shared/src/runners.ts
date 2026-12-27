import { z } from 'zod'
import { AskOption } from './discussion-options.js'
import { KnowledgeDueReason, KnowledgeSources, KnowledgeStatus, KnowledgeType } from './knowledge.js'
import { AgentResult, ArtifactFormat, RunnerToolTag } from './agent-tasks.js'
import { RunTests } from './run-tests.js'
import { RunSessionReport } from './work-sessions.js'
import { GiveBackCause, GiveBackView } from './give-back.js'

const uuid = z.string().uuid()

/** `infra`: a server inside the network that only collects infrastructure facts (infra assets §6.5); it takes no tasks. */
export const RunnerKind = z.enum(['server', 'dev-machine', 'infra'])
export type RunnerKind = z.infer<typeof RunnerKind>
export const RunnerMode = z.enum(['on-demand', 'unattended'])
export type RunnerMode = z.infer<typeof RunnerMode>
export const AccountType = z.enum(['api-key', 'org-plan', 'personal-subscription'])
export type AccountType = z.infer<typeof AccountType>
/**
 * Template capabilities a runner can work (`draft-text` is drafted by core and never offered), and `agent`: the
 * runner takes agent tasks (docs/design/agent-tasks-proposal.md) when it also asks for them; `agent-write` (§5.2,
 * phase 5): it may also take agent tasks that write to a repository (a `yoda/agent-*` branch and a merge request).
 */
export const RunnerCapability = z.enum(['analyze-repo', 'code-change', 'run-tests', 'agent', 'agent-write', 'infra', 'infra-apply', 'infra-ssh'])
export type RunnerCapability = z.infer<typeof RunnerCapability>

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)

/** When an unattended runner may claim work, in Asia/Bangkok. Days are 0 (Sunday) to 6. */
export const WorkingHours = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1),
    start: hhmm,
    end: hhmm,
  })
  .refine((w) => w.end > w.start, { message: 'end must be after start', path: ['end'] })
export type WorkingHours = z.infer<typeof WorkingHours>

const releaseVersion = z.string().max(64).regex(/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/)

/**
 * 1.124.0: how the last automatic update of an infra runner went. `current`: nothing newer; `updated`; `waiting`: for the
 * running job, or for the site's other runner; `busy`: it waited as long as it may and gives up until the next check;
 * `stopped`: a person stopped the service; `check_failed`: the release list or a download did not answer; `refused`: a wrong
 * signature or checksum, an older release or a test setting; `failed`: nothing was replaced; `rolled_back`: the new
 * version did not come up, the previous one is back; `broken`: that did not come up either.
 */
export const InfraUpdateResult = z.enum(['current', 'updated', 'waiting', 'busy', 'stopped', 'check_failed', 'refused', 'failed', 'rolled_back', 'broken'])
export type InfraUpdateResult = z.infer<typeof InfraUpdateResult>

/**
 * 1.124.0, `POST /runner/update-state`: an infra runner's auto-update as it reads it on its machine, for the Runners page only
 * (nothing is decided from it). `auto`: `none` when the machine has no update timer (installed before 1.124.0); `stopped` when it is
 * turned on but its timer does not run.
 */
export const RunnerUpdateReport = z.object({
  auto: z.enum(['on', 'off', 'stopped', 'none']),
  checkedAt: z.string().datetime().nullable(),
  /** The latest release that check found. */
  latest: releaseVersion.nullable(),
  result: InfraUpdateResult.nullable(),
  /** The service has just started: its turn to update (`/runner/update-turn`), if it had one, is over. */
  started: z.boolean().optional(),
})
export type RunnerUpdateReport = z.infer<typeof RunnerUpdateReport>
export const RunnerUpdateState = RunnerUpdateReport.omit({ started: true })
export type RunnerUpdateState = z.infer<typeof RunnerUpdateState>

/** 1.124.0, `POST /runner/update-turn`: may this infra runner update now, or is another runner of its site updating? */
export const RunnerUpdateTurn = z.object({ go: z.boolean() })
export type RunnerUpdateTurn = z.infer<typeof RunnerUpdateTurn>
/** How long a turn lasts unless the runner asks again or starts again. */
export const RUNNER_UPDATE_TURN_MINUTES = 15
/** One runner's turn in all, however often it asks again (as long as its updater waits), and how long the others then go first. */
export const RUNNER_UPDATE_TURN_MAX_MINUTES = 3 * 60
export const RUNNER_UPDATE_TURN_PAUSE_MINUTES = 60
/** An infra runner that updates itself looks about every 6 hours: a last check older than this is a problem. */
export const UPDATE_CHECK_OVERDUE_MS = 24 * 3_600_000

export const Runner = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(80),
  kind: RunnerKind,
  ownerId: uuid,
  ownerName: z.string(),
  /** The AI account the runner's coding agent uses; null for an infra runner, which runs no AI (1.116.3). */
  accountType: AccountType.nullable(),
  capabilities: z.array(RunnerCapability).min(1),
  mode: RunnerMode,
  maxConcurrent: z.number().int().min(1).max(4),
  workingHours: WorkingHours.nullable(),
  paused: z.boolean(),
  revokedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  /** The version the runner last reported; null for a runner older than 1.21.2 (it reports none). */
  version: z.string().nullable(),
  /** An infra runner's auto-update as it last reported it (1.124.0); null: not reported (an older runner, a task runner). */
  updateState: RunnerUpdateState.nullable().optional(),
  activeRuns: z.number().int(),
  createdAt: z.string(),
})
export type Runner = z.infer<typeof Runner>

export const RunnerCreate = Runner.pick({
  name: true,
  kind: true,
  accountType: true,
  capabilities: true,
  mode: true,
  maxConcurrent: true,
  workingHours: true,
}).extend({
  /** Required for a task runner; an infra runner has none (core refuses one, 1.116.3). */
  accountType: AccountType.optional(),
  ownerId: uuid.optional(),
  /** Pair the machine with a one-time code (`yoda-runner pair <url> <code>`) instead of showing the token here. */
  pairing: z.boolean().optional(),
  /** With `pairing` (admins): the same install may also register an infra runner for server operations (1.114.0, E3). */
  pairingInfra: z.boolean().optional(),
  /**
   * With `pairingInfra` (admins): that infra runner may run approved changes (`infra-apply`). The code's ceiling: the
   * installer may ask for less, never more.
   */
  pairingInfraApply: z.boolean().optional(),
  /** With `pairing` (admins): the site the infra runner's key joins; none makes a site from its network (E2). */
  pairingSiteId: uuid.optional(),
})
export type RunnerCreate = z.infer<typeof RunnerCreate>

export const RunnerPatch = Runner.pick({
  name: true,
  capabilities: true,
  mode: true,
  maxConcurrent: true,
  workingHours: true,
  paused: true,
}).partial()
export type RunnerPatch = z.infer<typeof RunnerPatch>

/**
 * What each capability needs beyond the tick (1.41.1, the runner edit dialog explains these): another capability,
 * a minimum runner version, the runner kind. Core enforces the kind rule (`infra_capability`); the rest are claim
 * gates, so a runner with the tick but not the rest is simply never offered that work.
 */
export const RUNNER_CAPABILITY_NEEDS: Record<RunnerCapability, { requires?: RunnerCapability; minVersion?: string; infraOnly?: boolean }> = {
  'analyze-repo': {},
  'code-change': {},
  'run-tests': {},
  agent: {},
  'agent-write': { requires: 'agent', minVersion: '1.27.0' },
  infra: { infraOnly: true },
  'infra-apply': { requires: 'infra', minVersion: '1.29.0', infraOnly: true },
  // 1.101.0: server operations over SSH (key generation, host key scans, read-only fact runs).
  'infra-ssh': { requires: 'infra', minVersion: '1.101.0', infraOnly: true },
}

/** The capabilities a runner of this kind may have: an infra runner only `infra` (+ `infra-apply`, `infra-ssh`), others never those. */
export function capabilitiesForKind(kind: RunnerKind): RunnerCapability[] {
  return RunnerCapability.options.filter((c) => (kind === 'infra') === !!RUNNER_CAPABILITY_NEEDS[c].infraOnly)
}

/** As core checks it on create and edit: an infra runner has `infra` and only infra capabilities; no other runner has either. */
export function validInfraCapabilities(kind: RunnerKind | string, capabilities: readonly string[]): boolean {
  const own = (c: string) => c === 'infra' || c === 'infra-apply' || c === 'infra-ssh'
  return kind === 'infra' ? capabilities.includes('infra') && capabilities.every(own) : !capabilities.some(own)
}

export const RunnerChangeAction = z.enum(['created', 'updated', 'revoked'])
export type RunnerChangeAction = z.infer<typeof RunnerChangeAction>

/** One audited change to a runner (1.41.1): who, when, and each changed field's old and new value. */
export const RunnerChange = z.object({
  id: uuid,
  runnerId: uuid,
  action: RunnerChangeAction,
  actorId: uuid.nullable(),
  actorName: z.string().nullable(),
  changes: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })),
  createdAt: z.string(),
})
export type RunnerChange = z.infer<typeof RunnerChange>

/** A one-time pairing code (`ABCD-1234`): `yoda-runner pair <portal url> <code>` trades it for the token. */
export const RunnerPairing = z.object({ code: z.string(), expiresAt: z.string(), infra: z.boolean().optional(), infraApply: z.boolean().optional() })
export type RunnerPairing = z.infer<typeof RunnerPairing>

/** The token is shown once, at creation; with `pairing`, no token is shown, only the pairing code. */
export const RunnerCreated = z.object({ runner: Runner, token: z.string().optional(), pairing: RunnerPairing.optional() })
export type RunnerCreated = z.infer<typeof RunnerCreated>

/** `POST /runners/:id/pairing`: a new code; admins may let it also register an infra runner, and pick its site. */
export const RunnerPairingOptions = z.object({ infra: z.boolean().optional(), infraApply: z.boolean().optional(), siteId: uuid.optional() }).strict()
export type RunnerPairingOptions = z.infer<typeof RunnerPairingOptions>

/** One address of the machine as the runner sees it (1.114.0): for the site's name and its `from=` addresses. */
export const RunnerPairAddress = z.object({
  address: z.string().ip(),
  prefix: z.number().int().min(0).max(128),
  family: z.enum(['IPv4', 'IPv6']),
  /** The address the machine uses to reach core (its default route, in practice). */
  route: z.boolean().optional(),
})
export type RunnerPairAddress = z.infer<typeof RunnerPairAddress>

/**
 * An infra runner's sealing key sent with the pairing code (1.114.0, E1): the person who made the code vouches for it,
 * so core confirms it in the same step. The private half never leaves the machine.
 */
export const RunnerPairSsh = z.object({
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'a raw X25519 public key, base64url'),
  /** A host name as the machine reports it; only its letters, digits, dots, dashes and underscores are kept. */
  hostname: z
    .string()
    .max(253)
    .transform((h) => h.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 253))
    .optional(),
  addresses: z.array(RunnerPairAddress).max(32).default([]),
})
export type RunnerPairSsh = z.infer<typeof RunnerPairSsh>

/**
 * `POST /runner-pairing`: the code the portal showed (case, spaces and the dash do not matter). `role: 'infra'`
 * (1.114.0, E3) registers the infra runner a code allows next to its own runner; it needs `ssh`.
 */
export const RunnerPairRequest = z.object({
  code: z.string().trim().min(1).max(32),
  role: z.enum(['main', 'infra']).default('main'),
  /** For `role: 'infra'`: the new runner's name (default: `<runner>-infra`) and whether it runs infra changes. */
  infra: z.object({ name: z.string().trim().min(1).max(80).optional(), apply: z.boolean().optional() }).strict().optional(),
  ssh: RunnerPairSsh.optional(),
})
export type RunnerPairRequest = z.input<typeof RunnerPairRequest>

/** `POST /runner-pairing/info` (1.114.0): what a code would pair, without using it (the installer asks from this). */
export const RunnerPairingInfo = z.object({
  runner: z.object({ name: z.string(), kind: RunnerKind, capabilities: z.array(RunnerCapability) }),
  /** Whether the code also allows an infra runner (E3), and whether that was already registered. */
  infra: z.object({ allowed: z.boolean(), used: z.boolean(), apply: z.boolean().optional() }),
  /** The site an infra runner's key joins (the code's), or null: a site made from its network. */
  siteName: z.string().nullable(),
  expiresAt: z.string(),
})
export type RunnerPairingInfo = z.infer<typeof RunnerPairingInfo>

/** What pairing did with an infra runner's sealing key (1.114.0, E1, E2). */
export const RunnerPairedSsh = z.object({
  fingerprint: z.string(),
  status: z.enum(['confirmed', 'pending']),
  siteId: uuid.nullable(),
  siteName: z.string().nullable(),
  /** The site was made by this pairing (named after the runner's network). */
  siteCreated: z.boolean(),
  /** When pending: why (`not_admin`: the code's maker is no admin; `not_infra_ssh`: the runner lacks `infra-ssh`). */
  reason: z.string().optional(),
})
export type RunnerPairedSsh = z.infer<typeof RunnerPairedSsh>

/** A runner as it sees itself (`yoda-runner setup`, `doctor`). */
/**
 * What a runner learns about itself. `accountType` stays set here: runners older than 1.116.3 require it, so core sends
 * `api-key` for an infra runner (which has none and ignores it).
 */
export const RunnerSelf = Runner.pick({ id: true, name: true, kind: true, capabilities: true, mode: true, maxConcurrent: true }).extend({ accountType: AccountType })
export type RunnerSelf = z.infer<typeof RunnerSelf>

/**
 * The answer to a redeemed pairing code: the runner token (shown this once), and the URL runners should use for
 * core (`RUNNER_CORE_URL`; null: the portal's `/api`, which the runner paired through).
 */
export const RunnerPaired = z.object({ token: z.string(), coreUrl: z.string().nullable(), runner: RunnerSelf, ssh: RunnerPairedSsh.optional() })
export type RunnerPaired = z.infer<typeof RunnerPaired>

/**
 * A repository linked to a project the runner's owner sees, for `yoda-runner setup`. `host` is its GitLab host
 * (`gitlab.example.org`, a non-default port kept): runner configs key clones by `<host>/<path>`.
 */
export const RunnerRepo = z.object({
  path: z.string(),
  host: z.string().nullable(),
  webUrl: z.string(),
  cloneUrl: z.string(),
  projects: z.array(z.string()),
})
export type RunnerRepo = z.infer<typeof RunnerRepo>

/** 1.124.0: what an infra runner's own menu and doctor show about its site; jobs are counts only. */
export const RunnerInfraInfo = z.object({
  site: z.object({ name: z.string(), fromAddresses: z.array(z.string()) }).nullable(),
  /** The site's other runners. */
  runners: z.array(z.object({ name: z.string(), online: z.boolean(), version: z.string().nullable() })),
  /** SSH jobs and infra change steps this runner works now, and the SSH jobs waiting for a runner of its site. */
  jobs: z.object({ running: z.number().int(), waiting: z.number().int() }),
  /** Yoda's own version: a release source that names an older one is behind. */
  coreVersion: z.string().optional(),
})
export type RunnerInfraInfo = z.infer<typeof RunnerInfraInfo>

/** `GET /runner/info` (runner token): who the runner is, the repos it may be asked to work, and core's clock. */
export const RunnerInfo = z.object({ runner: RunnerSelf, repos: z.array(RunnerRepo), serverTime: z.string(), infra: RunnerInfraInfo.optional() })
export type RunnerInfo = z.infer<typeof RunnerInfo>

export const RunnerSettings = z.object({
  paused: z.boolean(),
  allowPersonalUnattended: z.boolean(),
  /**
   * D12: runners may run a dev profile's checks (the agent's code) outside a sandbox container. Off by default: a runner
   * set to `"verifySandbox": "none"` then skips its checks (`not_run`). Admins only, after weighing the risk.
   */
  allowUnsandboxedChecks: z.boolean(),
  /**
   * D8: for this many minutes a follow-up on a code task is offered only to the runner that holds its agent session
   * (while it is online); 0 turns the affinity off.
   */
  affinityMinutes: z.number().int().min(0).max(120),
  /** D10: a failed pipeline on an item's merge request starts one automatic fix (at most 2 per item per day). */
  autoFixPipelines: z.boolean(),
})
export type RunnerSettings = z.infer<typeof RunnerSettings>

export const AgentRunState = z.enum(['running', 'succeeded', 'failed', 'expired', 'parked', 'released'])
export type AgentRunState = z.infer<typeof AgentRunState>

/** Model usage a runner reports with its result; cost counts toward the project's AI budget. */
export const RunUsage = z.object({
  model: z.string().max(100),
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  costUsd: z.number().min(0).max(1000).optional(),
})
export type RunUsage = z.infer<typeof RunUsage>

export const AgentRun = z.object({
  id: uuid,
  taskId: uuid,
  runnerId: uuid,
  runnerName: z.string(),
  state: AgentRunState,
  startedAt: z.string(),
  heartbeatAt: z.string(),
  leaseExpiresAt: z.string(),
  /** Until when the run is held for its runner once the lease passes (core 1.22+); see core's runners/hold.ts. */
  holdUntil: z.string().nullable().optional(),
  endedAt: z.string().nullable(),
  branch: z.string().nullable(),
  error: z.string().nullable(),
  usage: RunUsage.nullable(),
})
export type AgentRun = z.infer<typeof AgentRun>

/** The latest run of a task, as staff see it on the work item (requesters never see runs). */
export const TaskRunSummary = z.object({
  state: AgentRunState,
  runnerName: z.string(),
  heartbeatAt: z.string(),
  branch: z.string().nullable(),
  /** Why the run failed, as the runner reported it (credential-free, at most 500 chars); null otherwise. */
  error: z.string().nullable().optional(),
  /**
   * The hold (core 1.22+): past `leaseExpiresAt` a running run's runner is silent and the run waits for it until
   * `holdUntil` (then it expires). `runId` is for "stop waiting" (`POST /runs/:id/release-hold`).
   */
  runId: uuid.optional(),
  leaseExpiresAt: z.string().optional(),
  holdUntil: z.string().nullable().optional(),
  /**
   * The run is a workflow agent step's (1.47.2): the agent task the step opened, which the runner works. Its session
   * is the agent task's (`/agent-tasks/:id/runs`).
   */
  agentTaskId: uuid.optional(),
  /** 1.81.0: the run was given back with a cause (give-back.ts): what, how many times in a row, when it is retried. */
  giveBack: GiveBackView.optional(),
  /** 1.83.0: the agent baseline the run worked with (its revision, and the org's and project's revision numbers). */
  baseline: z
    .object({ revision: z.string(), org: z.number().int().nullable(), project: z.number().int().nullable(), entries: z.number().int(), memory: z.number().int() })
    .optional(),
})
export type TaskRunSummary = z.infer<typeof TaskRunSummary>

/** Why a claim (or a call on a run) was refused: the `reason` of a 409 `invalid_state`. */
export const ClaimRefusal = z.enum([
  'runner_revoked',
  'runner_paused',
  'all_runners_paused',
  'outside_hours',
  'at_capacity',
  'personal_unattended_not_allowed',
  'no_ai',
  'budget_exceeded',
  'task_unavailable',
  'already_claimed',
  'run_not_active',
  'needs_decision',
  'on_demand_runner',
  'not_code_change',
  /** An agent task's run may not open merge requests or ask people, nor write knowledge unless its outputs include it. */
  'read_only_task',
  /** A write agent task's repository is no longer among those the project lets agent tasks write (§6.1). */
  'repo_write_not_allowed',
  /** A write agent task, and the runner's owner is not a DEV or PM of its project (§6.1). */
  'owner_cannot_write',
  'web_off',
  /** `attach_artifact` on a task that hands back no file, a file over 20 MB or beyond 10 per task, a bad file. */
  'no_artifact_output',
  'artifact_too_large',
  'artifact_limit',
  'artifact_invalid',
  /** `read_attachment` of a file that is not one of the task's inputs; `read_meeting` on a task with no meeting. */
  'not_an_input',
  'no_meeting',
  /** The project's (or the department's) runner minutes for the month are spent (D10). */
  'budget_exceeded',
  /**
   * The step has files (or a template) for `in/` and the runner did not say it takes them (`files: true`, runner
   * 1.30+): it is left for a runner that does, unless a person chose to run it text only.
   */
  'runner_no_files',
  /** 1.81.0: the task's last run was given back for a cause; it is retried after a backoff (give-back.ts). */
  'retry_later',
])
export type ClaimRefusal = z.infer<typeof ClaimRefusal>

// Declared here, not imported from work.ts, which imports this file.
const TaskTitle = z.object({ th: z.string(), en: z.string() })

/** A task a runner may claim: a workflow task, or (`kind: 'agent'`, capability `agent`) an agent task. */
export const AvailableTask = z.object({
  /** Absent from cores before 1.17: a workflow task. */
  kind: z.enum(['task', 'agent']).default('task'),
  taskId: uuid,
  title: TaskTitle,
  /** Null for an agent task with no work item (knowledge refresh); listed only to runners that send `agent.unanchored`. */
  workItemId: uuid.nullable(),
  workItemTitle: z.string(),
  projectName: z.string(),
  capability: RunnerCapability,
  stepKey: z.string(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']),
  createdAt: z.string(),
})
export type AvailableTask = z.infer<typeof AvailableTask>

// MCP tool inputs, shared by core's MCP server and the runner.

export const ListTasksInput = z.object({
  capabilities: z.array(RunnerCapability).optional(),
  /**
   * Also list agent tasks (runners with the `agent` capability): `repos` are the runner's configured repo keys
   * (`host/path` or `path`); an agent task is listed only when every repo it reads is among them.
   */
  agent: z
    .object({
      repos: z.array(z.string().max(300)).max(500),
      /** The runner handles agent tasks with no work item (runner 1.21+); older runners are never offered them. */
      unanchored: z.boolean().optional(),
      /**
       * The runner's tool tags (§5.2, runner 1.24+: `office`, `python`, …): a task that needs tags is listed only when
       * they are all here. Older runners send none, so they are never offered such tasks.
       */
      tools: z.array(RunnerToolTag).max(30).optional(),
      /**
       * The runner can work agent tasks that write to a repository (runner 1.26+): a task with repo write is listed
       * only when this is true and the runner has the `agent-write` capability.
       */
      write: z.boolean().optional(),
    })
    .optional(),
  /**
   * The runner copies a workflow step's files and templates into `in/` (runner 1.30+, `get_context_pack` `files`).
   * A step with files is listed only to runners that send this, unless a person chose to run it text only.
   */
  files: z.boolean().optional(),
})
export type ListTasksInput = z.infer<typeof ListTasksInput>

/** `files`: as in `ListTasksInput` (runner 1.30+); a claim of a step with files without it is refused (`runner_no_files`). */
export const ClaimInput = z.object({ taskId: uuid, files: z.boolean().optional() })
export type ClaimInput = z.infer<typeof ClaimInput>

/** `my_runs` takes nothing: the runner's own live runs (running or held). */
export const MyRunsInput = z.object({})
export type MyRunsInput = z.infer<typeof MyRunsInput>

/**
 * One of the runner's own live runs (`my_runs`, core 1.22+): `taskId` is the workflow task or the agent task
 * (`kind`). `held` when its lease has passed (the runner was silent) and it waits for the runner until `holdUntil`.
 */
export const MyRun = z.object({
  runId: uuid,
  kind: z.enum(['task', 'agent']),
  taskId: uuid,
  startedAt: z.string(),
  leaseExpiresAt: z.string(),
  holdUntil: z.string(),
  held: z.boolean(),
})
export type MyRun = z.infer<typeof MyRun>

export const RunRef = z.object({ runId: uuid })
export type RunRef = z.infer<typeof RunRef>

/**
 * What Yoda knows about a project, for a run: the run's own project unless `projectId` names another project the
 * run's owner may see.
 */
export const ProjectContextInput = RunRef.extend({ projectId: uuid.optional() })
export type ProjectContextInput = z.infer<typeof ProjectContextInput>

/** Knowledge search for a run: scoped to the run's project (and department-wide knowledge). */
export const SearchInput = RunRef.extend({
  query: z.string().min(1).max(500),
  workItemId: uuid.optional(),
  limit: z.number().int().min(1).max(20).optional(),
})
export type SearchInput = z.infer<typeof SearchInput>

/** `web_search` (agent runs whose task allows the web, D6): public terms only; core filters and logs the query. */
export const WebSearchInput = RunRef.extend({ query: z.string().trim().min(2).max(400) })
export type WebSearchInput = z.infer<typeof WebSearchInput>

/** `fetch_url` (agent runs whose task allows the web): a public http(s) page, read by core as text. */
export const FetchUrlInput = RunRef.extend({ url: z.string().trim().url().max(2000) })
export type FetchUrlInput = z.infer<typeof FetchUrlInput>

/** The longest text of an entry a run writes, and of the project's design document (1.118.0). */
export const KNOWLEDGE_BODY_CHARS = 20_000
export const DESIGN_BODY_CHARS = 60_000

export const WriteKnowledgeInput = RunRef.extend({
  type: KnowledgeType.extract(['fact', 'memory', 'document', 'progress']),
  title: z.string().min(1).max(200),
  /** At most 20,000 characters; a design document (`design`) 60,000. */
  body: z.string().min(1).max(DESIGN_BODY_CHARS),
  /** What the text rests on: repo files (at a commit), web pages, other entries. */
  sources: KnowledgeSources.optional(),
  /** A confirmed entry this draft would replace: people see both side by side and confirm the new version. */
  supersedes: uuid.optional(),
  /** 1.118.0: why the entry changed or is no longer true, one or two sentences people read beside the two texts. */
  reason: z.string().trim().max(1000).optional(),
  /** 1.118.0, with `supersedes`: the entry is no longer true and nothing replaces it (a proposal; people decide). */
  noLongerTrue: z.boolean().optional(),
  /** 1.118.0: the typed tokens of the project's design document (`DesignSystem`); checked by core, which answers what is wrong. */
  design: z.record(z.string(), z.unknown()).optional(),
  /**
   * 1.83.0 (agent baseline, shared memory): where a `memory` entry belongs. `project` and `org` entries are shared
   * with every runner's agent once a person confirms them; the default stays the run's work item. Only for `memory`.
   */
  scope: z.enum(['work_item', 'project', 'org']).optional(),
})
export type WriteKnowledgeInput = z.infer<typeof WriteKnowledgeInput>

/** Codegen config files a repository may hold at its top level (1.67.0: the runner's detection, core's check). */
export const CODEGEN_CONFIG_FILES = [
  'codegen.yml',
  'codegen.yaml',
  'codegen.ts',
  'codegen.js',
  'codegen.json',
  'codegen.config.ts',
  'codegen.config.js',
  'graphql.config.yml',
  'graphql.config.ts',
  'graphql.config.js',
  '.graphqlrc',
  '.graphqlrc.yml',
  '.graphqlrc.json',
  'apollo.config.js',
  'orval.config.ts',
  'openapitools.json',
] as const
/** A codegen command the runner may report: a package.json script run by its package manager, or graphql-codegen alone. */
export const CODEGEN_COMMAND = /^(pnpm|yarn|bun|npm) run [\w:.-]{1,100}$|^npx graphql-codegen$/
const CODEGEN_BY_SCRIPT = /^package\.json script "([\w:.-]{1,100})"$/

/**
 * 1.67.0 `record_convention`: the runner itself (never its agent: every agent CLI is denied the tool) reports the codegen
 * command it detected in the run's repository. Structured fields only (security re-review N1): core checks them (the
 * repository is the run's, the command one the runner can detect, `by` its script or config file) and writes the note
 * itself, as a `fact` on the project's Knowledge page: an unverified draft, once per project and repository.
 */
export const RecordConventionInput = RunRef.extend({
  repoId: uuid,
  command: z.string().max(120).regex(CODEGEN_COMMAND),
  by: z.string().min(1).max(120),
  configs: z.array(z.enum(CODEGEN_CONFIG_FILES)).max(CODEGEN_CONFIG_FILES.length),
})
export type RecordConventionInput = z.infer<typeof RecordConventionInput>

/** Whether `by` names where `command` came from: its package.json script, or (for graphql-codegen) a codegen config. */
export function codegenByMatches(cg: Pick<RecordConventionInput, 'command' | 'by' | 'configs'>): boolean {
  const script = CODEGEN_BY_SCRIPT.exec(cg.by)?.[1]
  if (script) return cg.command.endsWith(` run ${script}`)
  return cg.command === 'npx graphql-codegen' && cg.by.startsWith('codegen') && (cg.configs as readonly string[]).includes(cg.by)
}

/** The convention note for a repository's codegen command (built by core from checked fields, never sent as text). */
export function codegenConvention(repoPath: string, cg: Pick<RecordConventionInput, 'command' | 'by' | 'configs'>): { title: string; body: string } {
  return {
    title: `Convention: codegen in ${repoPath}`,
    body: [
      `${repoPath} regenerates code from another repository's contract with \`${cg.command}\` (found by ${cg.by}).`,
      cg.configs.length ? `Its codegen configuration: ${cg.configs.map((c) => `\`${c}\``).join(', ')}.` : '',
      "Run it after the upstream change (for example the backend's updated GraphQL schema) is available, and commit the generated files with the change. To make it explicit, set `codegen` in the repository's dev profile (`.yoda/dev.yml` or the project settings).",
    ]
      .filter(Boolean)
      .join('\n\n'),
  }
}

/** `list_stale_knowledge`: the entries a refresh run reviews (agent runs whose task outputs knowledge). */
export const ListStaleInput = RunRef.extend({
  limit: z.number().int().min(1).max(20).optional(),
  /** 1.118.0: skip this many (a read of the code may review more than one page). */
  offset: z.number().int().min(0).max(1000).optional(),
})
export type ListStaleInput = z.infer<typeof ListStaleInput>

/** One entry due for review, as `list_stale_knowledge` returns it. */
export const StaleKnowledge = z.object({
  id: uuid,
  type: KnowledgeType,
  /** 1.118.0: `draft`: an AI draft nobody confirmed yet, which a read may rewrite in place. */
  status: KnowledgeStatus.default('confirmed'),
  title: z.string(),
  body: z.string(),
  sources: KnowledgeSources,
  due: KnowledgeDueReason.nullable(),
  checkedAt: z.string().nullable(),
  createdAt: z.string(),
})
export type StaleKnowledge = z.infer<typeof StaleKnowledge>

/** `mark_knowledge_checked`: the entry is still correct ("as of commit X"). */
export const MarkCheckedInput = RunRef.extend({
  knowledgeId: uuid,
  commit: z.string().trim().max(64).optional(),
  note: z.string().trim().max(500).optional(),
})
export type MarkCheckedInput = z.infer<typeof MarkCheckedInput>

/**
 * `attach_artifact` (agent runs whose task hands back a file, §7): one file, as text (`content`, the text formats)
 * or base64 (`contentBase64`, at most 20 MB), with a title. It lands as a draft on the task's anchor. `previewOf`
 * names an earlier file of the same run (its file name) this one is a PDF render of.
 */
export const AttachArtifactInput = RunRef.extend({
  fileName: z.string().trim().min(1).max(120),
  title: z.string().trim().max(200).optional(),
  format: ArtifactFormat.optional(),
  content: z.string().max(5_000_000).optional(),
  contentBase64: z.string().max(28_000_000).optional(),
  previewOf: z.string().trim().max(120).optional(),
  /**
   * Evidence of a code run (D13, runner 1.42+): a screenshot (png, jpg, webp), a short video (webm, mp4) or a text log
   * (txt, log), kept on the task with the run (`role: evidence`), not the step's result file. At most 10 per run.
   */
  evidence: z.boolean().optional(),
})
export type AttachArtifactInput = z.infer<typeof AttachArtifactInput>

/** `read_meeting`: the task's meeting (agenda) with its discussions, briefs, responses and decisions. */
export const ReadMeetingInput = RunRef
export type ReadMeetingInput = z.infer<typeof ReadMeetingInput>

/** `read_attachment`: an input file of the task, as extracted text, or (`binary`) base64 for tools such as office. */
export const ReadAttachmentInput = RunRef.extend({ attachmentId: z.string().uuid(), binary: z.boolean().optional() })
export type ReadAttachmentInput = z.infer<typeof ReadAttachmentInput>

/** `get_artifact_template`: the Yoda template and style guide for a format (default: the task's; optionally a kind: deck, minutes, …). */
export const ArtifactTemplateInput = RunRef.extend({ format: ArtifactFormat.optional(), kind: z.string().trim().max(40).optional() })
export type ArtifactTemplateInput = z.infer<typeof ArtifactTemplateInput>

export const ProgressInput = RunRef.extend({ note: z.string().min(1).max(4000) })
export type ProgressInput = z.infer<typeof ProgressInput>



/**
 * 1.47.0: the runner asks right before each push to an imported branch whether it still may: the run is live, the
 * item still has that branch imported in that repo, and the project still lets the AI write that repo. Refused with
 * `run_not_active`, `branch_unlinked` or `import_not_writable`; the runner then pushes nothing.
 */
export const CheckPushInput = RunRef.extend({ repoId: uuid, branch: z.string().min(1).max(255) })
export type CheckPushInput = z.infer<typeof CheckPushInput>
/**
 * 1.82.0: the agent pushed its own task branch through the runner (`git push`, fast-forward or `--force-with-lease`):
 * the commit the branch is at now, where it was (null: a new branch) and whether history was replaced.
 */
export const RecordAgentPushInput = RunRef.extend({
  repoId: uuid,
  branch: z.string().min(1).max(255),
  sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  before: z.string().regex(/^[0-9a-f]{40,64}$/).nullable(),
  forced: z.boolean(),
})
export type RecordAgentPushInput = z.infer<typeof RecordAgentPushInput>

export const OpenMrInput = RunRef.extend({
  repoId: uuid,
  sourceBranch: z.string().min(1),
  title: z.string().min(1).max(200),
  description: z.string().max(20000),
  /** Open it as a draft (runner 1.42+): the runner's check of the tests failed (D12). */
  draft: z.boolean().optional(),
  /** The commit the runner pushed (runner 1.27+): an agent write task records the push with it (`agent_task.pushed`). */
  commit: z
    .string()
    .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/)
    .optional(),
  /**
   * 1.110.0: the runner's push created the branch (it was not on the server when the run fetched). Core records the
   * branch as Yoda's, with `commit` as the last commit Yoda pushed, so cancelling the work may delete it.
   */
  created: z.boolean().optional(),
})
export type OpenMrInput = z.infer<typeof OpenMrInput>

export const SubmitInput = RunRef.extend({
  text: z.string().min(1).max(50000),
  usage: RunUsage.optional(),
  /** An agent task's structured result (core derives one from `text` when absent). */
  agent: AgentResult.optional(),
  /** A code run's test check (runner 1.42+): `failing` keeps the task for a person instead of accepting it (D12). */
  tests: RunTests.optional(),
  /**
   * The branch the runner pushed for an agent task (runner 1.27+). Only a task with repo write may push, and only its
   * own `yoda/agent-*` branch: any other run that reports one fails and is logged (§6.1).
   */
  branch: z.string().min(1).max(200).optional(),
  /** A code run's agent session (runner 1.44+, D8): kept for a follow-up, with the agent's digest. */
  session: RunSessionReport.optional(),
  /**
   * The repository a code run worked (runner 1.67+): on an item across repositories, a run that pushed nothing there
   * marks it "no change" when its summary says why (`YODA-NO-CHANGE: …`).
   */
  repoId: z.string().uuid().optional(),
})
export type SubmitInput = z.infer<typeof SubmitInput>

export const AskHumanInput = RunRef.extend({
  question: z.string().min(1).max(500),
  details: z.string().max(4000),
  options: z.array(AskOption).max(5).optional(),
  /**
   * 1.47.0: the runner itself asks because it held back a push: someone else pushed to the branch after it fetched
   * (`expected` is what it fetched, `found` what the remote has now). Core records `code.push_held`.
   */
  pushHeld: z.object({ branch: z.string().max(255), expected: z.string().max(64).nullable(), found: z.string().max(64).nullable() }).optional(),
})
export type AskHumanInput = z.infer<typeof AskHumanInput>

export const ReleaseInput = RunRef.extend({
  reason: z.string().min(1).max(500),
  failed: z.boolean(),
  /** 1.81.0: why this runner could not work the run (give-back.ts): shown on the task, retried with backoff. */
  cause: GiveBackCause.optional(),
})
export type ReleaseInput = z.infer<typeof ReleaseInput>

/**
 * Runners that know the outcome `repos_pending` (1.67.0): their run did one repository of an item across several and
 * the task stays open for the next. Older runners are told `needs_person` (they only log it).
 */
export const RUNNER_REPOS_VERSION = '1.67.0'

/** Runners that copy an agent task's input files into `in/` (and have the file tools). */
export const RUNNER_AGENT_FILES_VERSION = '1.24.0'
/** Runners that copy a workflow step's files and templates into `in/` (`files: true` when they list and claim). */
export const RUNNER_STEP_FILES_VERSION = '1.30.0'

/** Does a runner that reported `version` (null: none, older than 1.21.2) reach `min`? `dev` (from source) does. */
export function runnerReaches(version: string | null, min: string): boolean {
  if (!version) return false
  if (!/^\d+\.\d+\.\d+/.test(version)) return version === 'dev'
  return !olderVersion(version, min)
}

/**
 * Whether release `a` is older than release `b` (x.y.z; a pre-release is older than its release). Anything that is
 * not a release (`dev`, a typo) compares as not older.
 */
export function olderVersion(a: string, b: string): boolean {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v)
    return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] } : null
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i]! < y.n[i]!
  return x.pre !== undefined && y.pre === undefined
}
