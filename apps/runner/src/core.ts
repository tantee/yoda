import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  AvailableTask,
  CollectorSource,
  StoredDevProfile,
  InfraStepClaim,
  SnapshotResult,
  RegisterRunnerKeyResult,
  PollPeersResult,
  type PollPeersInput,
  type SendPeerMessageInput,
  SshJob,
  type RegisterRunnerKeyInput,
  type ReportSshJobInput,
  type OpsProgressInput,
  type LookClaimInput,
  LookNext,
  type LookNextInput,
  type LookReport,
  LookSessionJob,
  type RecordInfraVerificationInput,
  type ReportInfraStepInput,
  type ListSourcesInput,
  type ReportSnapshotInput,
  KnowledgeSearchHit,
  MyRun,
  RunnerCapability,
  StaleKnowledge,
  StepFile,
  StepFileLeftOut,
  type AskHumanInput,
  type AttachArtifactInput,
  type ReadAttachmentInput,
  type ClaimInput,
  type ListStaleInput,
  type ListTasksInput,
  type MarkCheckedInput,
  type OpenMrInput,
  type ProgressInput,
  type ReleaseInput,
  type RunRef,
  type SearchInput,
  type SubmitInput,
  type WriteKnowledgeInput,
  type RecordConventionInput,
  type KeptSessionsInput,
  type CheckPushInput,
  type RecordAgentPushInput,
  PackSession,
  ToolApprovalState,
  type RequestToolApprovalInput,
  type ToolApprovalStatusInput,
  type AwaitApprovalInput,
  type ReportToolDecisionsInput,
  ReportToolDecisionsResult,
  AgentBaselineBody,
  PackBaseline,
  SetupScanPollBody,
  type ReportSetupScanInput,
  WorkLanguage,
} from '@yoda/shared'
import { z } from 'zod'
import { mcpUrl, type RunnerConfig } from './config.js'
import { RUNNER_VERSION, RUNNER_VERSION_HEADER } from './version.js'

/** Repositories and the branch of a run, as `get_context_pack` returns them (core: knowledge/context-pack.ts). */
export const RunCode = z.object({
  repos: z.array(
    z.object({
      repoId: z.string(),
      path: z.string(),
      webUrl: z.string(),
      defaultBranch: z.string().nullable(),
      /** D3 (core 1.45+): the stream branch to start from and merge into, when not the default branch. */
      baseBranch: z.string().nullable().optional(),
      issueIid: z.number().int().nullable(),
      issueUrl: z.string().nullable(),
      /** The GitLab host (`gitlab.example.org`) and connection slug (core 1.9+); absent from older cores. */
      host: z.string().nullable().optional(),
      connection: z.string().nullable().optional(),
      /** The repo's dev profile from the project settings (core 1.42+, D11). */
      /** Read leniently (security re-review 3, F1): a profile stored before 1.85.0 never fails the run. */
      devProfile: StoredDevProfile.nullable().optional(),
      /** Core 1.67+: its role in the project, whether this item still needs work in it, and the plan's word on it. */
      role: z.string().nullable().optional(),
      pending: z.boolean().optional(),
      scope: z.enum(['change', 'no_change']).nullable().optional(),
      scopeReason: z.string().nullable().optional(),
    }),
  ),
  /** Core 1.67+: work in other repositories the run builds on, checked out read-only beside the worktree at `ref`. */
  upstream: z
    .array(
      z.object({
        repoId: z.string(),
        path: z.string(),
        webUrl: z.string(),
        defaultBranch: z.string().nullable(),
        host: z.string().nullable().optional(),
        connection: z.string().nullable().optional(),
        ref: z.string(),
        state: z.enum(['opened', 'merged']),
        mrUrl: z.string(),
        from: z.string(),
      }),
    )
    .optional(),
  branch: z.string(),
  /**
   * Core 1.122.2+ (agent tasks): the item's open merge requests, to check out at their head commits (detached) in place
   * of the default branch. `required`: the task reviews them, so it ends when one cannot be read; `missing`: what core
   * itself could not find.
   */
  review: z
    .object({
      required: z.boolean(),
      merges: z.array(
        z.object({
          repoId: z.string(),
          iid: z.number().int().positive(),
          url: z.string(),
          sourceBranch: z.string(),
          targetBranch: z.string().nullable(),
          headSha: z.string().regex(/^[0-9a-f]{40,64}$/),
        }),
      ),
      missing: z.array(z.object({ iid: z.number().int().nullable(), why: z.string() })),
    })
    .nullable()
    .optional(),
  /** Core 1.47+: `branch` is a branch imported into the work item (started outside Yoda), in the repo `repoId`. */
  imported: z.object({ repoId: z.string(), branch: z.string() }).nullable().optional(),
  /** Core 1.42+: whether an admin allows checks outside a sandbox, and the preview hosts a dev profile's url may use. */
  checks: z.object({ allowUnsandboxed: z.boolean(), previewHosts: z.array(z.string()) }).optional(),
  /** 1.82.0: the project lets its code tasks' agents run in Claude Code auto mode (absent from an older core: on). */
  autoMode: z.boolean().optional(),
  /**
   * Core 1.112+: the contract files of projects this project uses (an active relation), read by core through their
   * code host connections; written read-only beside the worktree. Never another project's repository.
   */
  contracts: z
    .array(
      z.object({
        projectId: z.string(),
        projectName: z.string().max(200),
        relation: z.string().max(40),
        repos: z
          .array(
            z.object({
              repoPath: z.string().max(400),
              ref: z.string().max(200),
              files: z.array(z.object({ path: z.string().max(400), content: z.string() })).max(100),
              missing: z.array(z.string().max(400)).max(200),
            }),
          )
          .max(20),
      }),
    )
    .max(20)
    .optional(),
})
export type RunCode = z.infer<typeof RunCode>

/** `holdUntil` (core 1.22+): how long core holds the run for this runner if it goes silent past the lease. */
const Lease = z.object({ leaseExpiresAt: z.string(), holdUntil: z.string().optional() })
const Entry = z.object({ entryId: z.string() })

/** Success bodies of core's MCP tools (Task 6 contract). */
const Outputs = {
  list_available_tasks: z.object({ tasks: z.array(AvailableTask) }),
  my_runs: z.object({ runs: z.array(MyRun) }),
  claim_task: Lease.extend({ runId: z.string() }),
  heartbeat: Lease,
  // `capability` is the template task's (null without one); optional for a core that does not send it yet.
  get_context_pack: z.object({
    text: z.string(),
    code: RunCode,
    capability: z.union([RunnerCapability, z.literal('draft-text')]).nullable().optional(),
    /** An agent task's settings (core 1.17+, capability `agent`). */
    agent: z
      .object({
        presetKey: z.string(),
        outputs: z.array(z.string()),
        exec: z.boolean(),
        /** Core's web_search / fetch_url are allowed (core 1.19+). */
        web: z.boolean().default(false),
        /** Sent for runners before 1.117.38; not used: the runner's own `idleMinutes` and `maxTurnsMinutes` apply. */
        timeoutMinutes: z.number().int().positive().optional(),
        maxCostUsd: z.number(),
        /** Files (core 1.24+): the format to hand back, the tool tags it needs, its input files, its meeting. */
        artifactFormat: z.string().nullable().default(null),
        needs: z.array(z.string()).default([]),
        inputs: z.array(z.object({ id: z.string(), fileName: z.string() })).default([]),
        agendaId: z.string().nullable().default(null),
        /** Repo write (core 1.26+): the one repository the agent may change and the branch the runner pushes. */
        write: z.object({ repoId: z.string(), path: z.string(), branch: z.string() }).nullable().default(null),
        /** A conflict resolution (core 1.46+): start the write branch from `itemBranch`, merge `targetBranch` in; or only run the checks. */
        resolve: z
          .object({ itemBranch: z.string(), targetBranch: z.string(), checksOnly: z.boolean(), itemSha: z.string().nullable().default(null), targetSha: z.string().nullable().default(null) })
          .optional(),
        /** Its files for in/ (core 1.30+): input files and the template (under `templates/`), labelled; absent: `inputs`. */
        files: z.array(StepFile).optional(),
        filesLeftOut: z.array(StepFileLeftOut).default([]),
        /** A UI mockup (core 1.52+): the runner renders mock/ and keeps the session; `revisionOf`: the round it continues. */
        mockup: z.object({ taskId: z.string().uuid(), round: z.number().int(), revisionOf: z.string().uuid().nullable() }).optional(),
      })
      .optional(),
    /** A workflow step's real files for in/ (core 1.30+), and what was left out; absent from older cores. */
    files: z.array(StepFile).default([]),
    filesLeftOut: z.array(StepFileLeftOut).default([]),
    /** A code run's agent session (core 1.44+, D8): continue it when this runner keeps it, else start one under this id. */
    session: PackSession.optional(),
    /** 1.83.0: the run's agent baseline revision (absent from an older core; null: none). */
    baseline: PackBaseline.nullable().optional(),
    /** Core 1.84+: the run's working, team and commit language; absent from older cores (the prompt then follows the goal's language). */
    language: z.object({ working: WorkLanguage, team: WorkLanguage, commit: WorkLanguage }).optional(),
  }),
  get_agent_baseline: z.union([AgentBaselineBody, z.object({ revision: z.null() })]),
  setup_scan_poll: SetupScanPollBody,
  report_setup_scan: z.object({ state: z.string() }),
  search_knowledge: z.object({ hits: z.array(KnowledgeSearchHit) }),
  write_knowledge: Entry,
  record_convention: Entry,
  list_stale_knowledge: z.object({ entries: z.array(StaleKnowledge), total: z.number().int().optional() }),
  mark_knowledge_checked: z.object({ checked: z.literal(true) }),
  post_progress: Entry,
  open_merge_request: z.object({ mrIid: z.number().int(), url: z.string() }),
  kept_sessions: z.object({ drop: z.array(z.string()) }),
  check_push: z.object({ ok: z.literal(true) }),
  record_agent_push: z.object({ ok: z.literal(true) }),
  request_tool_approval: ToolApprovalState,
  tool_approval_status: ToolApprovalState,
  await_approval: z.object({ approvalId: z.string() }),
  // 1.84.1: the shared schema (core up to 1.84.0 answered `{ ok: true }` only).
  report_tool_decisions: ReportToolDecisionsResult,
  submit_result: z.object({ outcome: z.enum(['accepted', 'needs_person', 'already_done', 'task_unavailable', 'repos_pending']) }),
  ask_human: z.object({ discussionId: z.string() }),
  release_task: z.object({ released: z.literal(true), retryAt: z.string().optional() }),
  attach_artifact: z.object({ attachmentId: z.string() }),
  read_attachment: z.object({
    fileName: z.string(),
    contentType: z.string(),
    sizeBytes: z.number(),
    text: z.string().nullable(),
    contentBase64: z.string().optional(),
  }),
  infra_list_sources: z.object({ sources: z.array(CollectorSource) }),
  report_infra_snapshot: SnapshotResult,
  infra_claim_step: z.object({ step: InfraStepClaim.nullable() }),
  report_infra_step: z.object({ state: z.string() }),
  record_infra_verification: z.object({ state: z.string() }),
  infra_ssh_register_key: RegisterRunnerKeyResult,
  infra_ssh_claim: z.object({ job: SshJob.nullable() }),
  infra_ssh_job_active: z.object({ active: z.boolean() }),
  infra_ssh_ops_progress: z.object({ active: z.boolean() }),
  report_infra_ssh_job: z.object({ status: z.string() }),
  infra_ssh_peer_send: z.object({ id: z.string() }),
  infra_look_claim: z.object({ session: LookSessionJob.nullable() }),
  infra_look_next: LookNext,
  infra_look_report: z.object({ active: z.boolean() }),
  infra_ssh_peer_poll: PollPeersResult,
}
type ToolName = keyof typeof Outputs
type Output<N extends ToolName> = z.infer<(typeof Outputs)[N]>

/**
 * A tool call core refused (`{ code, reason? }` with `isError`), or `unauthorized` when core rejects the token
 * (revoked runner, wrong token), or `bad_response` when the reply does not match the contract.
 */
export class McpToolError extends Error {
  override name = 'McpToolError'
  constructor(
    readonly code: string,
    readonly reason?: string,
  ) {
    super(reason ? `${code}: ${reason}` : code)
  }
}

const ErrorBody = z.object({ code: z.string(), reason: z.string().optional() })

function translate(err: unknown): unknown {
  if (err instanceof StreamableHTTPError && err.code === 401) return new McpToolError('unauthorized')
  return err
}

/** Core's runner protocol over MCP: one typed method per tool. */
export class CoreClient {
  constructor(private readonly client: Client) {}

  /** Connects over an existing transport (tests use the SDK's in-memory pair). */
  static async over(transport: Transport): Promise<CoreClient> {
    const client = new Client({ name: 'yoda-runner', version: RUNNER_VERSION })
    try {
      await client.connect(transport)
    } catch (err) {
      throw translate(err)
    }
    return new CoreClient(client)
  }

  close(): Promise<void> {
    return this.client.close()
  }

  private async call<N extends ToolName>(name: N, args: object): Promise<Output<N>> {
    let result
    try {
      result = await this.client.callTool({ name, arguments: args as Record<string, unknown> })
    } catch (err) {
      throw translate(err)
    }
    const content = Array.isArray(result.content) ? result.content : []
    const first = content[0] as { type?: string; text?: string } | undefined
    let body: unknown
    try {
      body = first?.type === 'text' && typeof first.text === 'string' ? JSON.parse(first.text) : undefined
    } catch {
      body = undefined
    }
    if (result.isError) {
      const e = ErrorBody.safeParse(body)
      throw e.success ? new McpToolError(e.data.code, e.data.reason) : new McpToolError('bad_response', `${name} failed`)
    }
    const parsed = Outputs[name].safeParse(body)
    if (!parsed.success) throw new McpToolError('bad_response', `${name} returned an unexpected body`)
    return parsed.data as Output<N>
  }

  listAvailableTasks = (input: ListTasksInput = {}) => this.call('list_available_tasks', input)
  claimTask = (input: ClaimInput) => this.call('claim_task', input)
  /** This runner's live runs, held ones included (core 1.22+; an older core refuses the unknown tool). */
  myRuns = () => this.call('my_runs', {})
  heartbeat = (input: RunRef) => this.call('heartbeat', input)
  getContextPack = (input: RunRef) => this.call('get_context_pack', input)
  searchKnowledge = (input: SearchInput) => this.call('search_knowledge', input)
  writeKnowledge = (input: WriteKnowledgeInput) => this.call('write_knowledge', input)
  /** 1.67.0: a convention the runner detected (core 1.67+; an older core refuses the unknown tool). */
  recordConvention = (input: RecordConventionInput) => this.call('record_convention', input)
  listStaleKnowledge = (input: ListStaleInput) => this.call('list_stale_knowledge', input)
  markKnowledgeChecked = (input: MarkCheckedInput) => this.call('mark_knowledge_checked', input)
  postProgress = (input: ProgressInput) => this.call('post_progress', input)
  openMergeRequest = (input: OpenMrInput) => this.call('open_merge_request', input)
  submitResult = (input: SubmitInput) => this.call('submit_result', input)
  askHuman = (input: AskHumanInput) => this.call('ask_human', input)
  releaseTask = (input: ReleaseInput) => this.call('release_task', input)
  /** D9: the sessions this runner keeps; core answers which to drop (core 1.44+; an older core refuses the unknown tool). */
  keptSessions = (input: KeptSessionsInput) => this.call('kept_sessions', input)
  /** 1.47.0: may the run still push this imported branch (core 1.47+)? Refused (an McpToolError) when not. */
  checkPush = (input: CheckPushInput) => this.call('check_push', input)
  recordAgentPush = (input: RecordAgentPushInput) => this.call('record_agent_push', input)
  /** 1.80.0: the supervisor asks core to decide an agent's call (core 1.80+; an older core refuses the unknown tool). */
  requestToolApproval = (input: RequestToolApprovalInput) => this.call('request_tool_approval', input)
  toolApprovalStatus = (input: ToolApprovalStatusInput) => this.call('tool_approval_status', input)
  /** 1.82.0: park the run on an approval nobody answered in time (core 1.82+). */
  awaitApproval = (input: AwaitApprovalInput) => this.call('await_approval', input)
  reportToolDecisions = (input: ReportToolDecisionsInput) => this.call('report_tool_decisions', input)
  /** 1.83.0: the run's agent baseline, every file's content (core 1.83+). */
  getAgentBaseline = (input: RunRef) => this.call('get_agent_baseline', input)
  /** 1.83.0: an admin's request to list this host's Claude Code setup (core 1.83+; an older core refuses the unknown tool). */
  setupScanPoll = () => this.call('setup_scan_poll', {})
  reportSetupScan = (input: ReportSetupScanInput) => this.call('report_setup_scan', input)
  attachArtifact = (input: AttachArtifactInput) => this.call('attach_artifact', input)
  readAttachment = (input: ReadAttachmentInput) => this.call('read_attachment', input)
  infraListSources = (input: Partial<ListSourcesInput> = {}) => this.call('infra_list_sources', input)
  reportInfraSnapshot = (input: ReportSnapshotInput) => this.call('report_infra_snapshot', input)
  infraClaimStep = () => this.call('infra_claim_step', {})
  reportInfraStep = (input: ReportInfraStepInput) => this.call('report_infra_step', input)
  recordInfraVerification = (input: RecordInfraVerificationInput) => this.call('record_infra_verification', input)
  /** 1.101.0: server operations over SSH (core 1.101+). */
  infraSshRegisterKey = (input: RegisterRunnerKeyInput) => this.call('infra_ssh_register_key', input)
  infraSshClaim = () => this.call('infra_ssh_claim', {})
  infraSshJobActive = (jobId: string) => this.call('infra_ssh_job_active', { jobId })
  /** 1.116.0: the peer invite's relay (core passes messages on; it cannot make or check their MACs). */
  infraSshPeerSend = (input: SendPeerMessageInput) => this.call('infra_ssh_peer_send', input)
  infraSshPeerPoll = (input: PollPeersInput) => this.call('infra_ssh_peer_poll', input)
  reportInfraSshJob = (report: ReportSshJobInput) => this.call('report_infra_ssh_job', { report })
  /** 1.127.0: looking sessions (the runner says what its own switch allows; core hands it no more). */
  infraLookClaim = (input: z.infer<typeof LookClaimInput>) => this.call('infra_look_claim', input)
  infraLookNext = (input: z.infer<typeof LookNextInput>) => this.call('infra_look_next', input)
  infraLookReport = (report: LookReport) => this.call('infra_look_report', { report })
  /** 1.103.0: step results of a dry run or a batch as they finish; `{ active: false }` stops before the next step. */
  infraSshOpsProgress = (input: OpsProgressInput) => this.call('infra_ssh_ops_progress', input)

  /** True when core gives this runner the collector tools (an infra runner, which works no tasks). */
  async isInfraRunner(): Promise<boolean> {
    try {
      const { tools } = await this.client.listTools()
      return tools.some((t) => t.name === 'infra_list_sources')
    } catch (err) {
      throw translate(err)
    }
  }
}

/** Connects to `<coreUrl>/mcp` with the runner token as a bearer header. */
export function connectCore(cfg: Pick<RunnerConfig, 'coreUrl' | 'token'>): Promise<CoreClient> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl(cfg)), {
    requestInit: { headers: { Authorization: `Bearer ${cfg.token}`, [RUNNER_VERSION_HEADER]: RUNNER_VERSION } },
  })
  return CoreClient.over(transport)
}
