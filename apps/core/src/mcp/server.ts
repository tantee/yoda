import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  ArtifactTemplateInput,
  askedNeedsDetail,
  AskHumanInput,
  askOptionTitle,
  AwaitApprovalInput,
  AttachArtifactInput,
  ClaimInput,
  ListStaleInput,
  ListTasksInput,
  MyRunsInput,
  MarkCheckedInput,
  OpenMrInput,
  ProgressInput,
  ProjectContextInput,
  ReadAttachmentInput,
  ReadMeetingInput,
  ReleaseInput,
  RunRef,
  SearchInput,
  SubmitInput,
  FetchUrlInput,
  WebSearchInput,
  WriteKnowledgeInput,
  RecordConventionInput,
  GetInfraAssetInput,
  InfraContextInput,
  InfraGraphInput,
  ListSourcesInput,
  RegisterRunnerKeyInput,
  PollPeersInput,
  SendPeerMessageInput,
  ReportSshJobInput,
  OpsProgressInput,
  ProposeInfraChangeInput,
  RecordInfraVerificationInput,
  ReportInfraStepInput,
  ReportSnapshotInput,
  KeptSessionsInput,
  CheckPushInput,
  RecordAgentPushInput,
  RequestToolApprovalInput,
  ToolApprovalStatusInput,
  ReportToolDecisionsInput,
  codegenByMatches,
  DESIGN_BODY_CHARS,
  KNOWLEDGE_BODY_CHARS,
  GetBaselineInput,
  ReportSetupScanInput,
  splitAgentResult,
  type AgentResult,
  LookClaimInput,
  LookNextInput,
  LookReport,
} from '@yoda/shared'
import { clipVisibly, MARK_CHARS, markTranslated, projectLanguages, projectOfRun, toTeamLanguage, TRANSLATE_TIMEOUT_MS, withOriginalDetails, type TeamTextInput } from '../ai/language.js'
import { translationWithheld } from '../defects/ai-view.js'
import { agentTasks, tasks } from '../db/schema.js'
import { eq } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import { z, ZodError } from 'zod'
import type { AppDeps } from '../app.js'
import { HttpError } from '../auth/plugin.js'
import { asOwner, claimTask, heartbeat, listAvailableTasks, myRuns, nowOf, releaseRun, requireAnyLiveRun, type RunnerCtx } from '../runners/claims.js'
import { runWork } from '../work/context.js'
import { keptSessions } from '../runners/sessions.js'
import { reportToolDecisions, requestToolApproval, toolApprovalStatus } from '../runners/tool-approvals.js'
import { checkPush, openMergeRequest, recordAgentPush } from '../runners/merge-requests.js'
import { agentHeartbeat, agentProgress, agentProjectContext, agentRelease, agentSearch, agentSubmit, claimAgentTask, getAgentContextPack, isAgentRun, isAgentTask } from '../agent-tasks/runs.js'
import { agentFetchUrl, agentWebSearch } from '../agent-tasks/web.js'
import { agentArtifactTemplate, agentAttachArtifact, agentReadAttachment, agentReadMeeting } from '../agent-tasks/artifact-tools.js'
import { agentListStale, agentMarkChecked, agentWriteKnowledge } from '../agent-tasks/knowledge.js'
import { agentBaselineFor, packBaseline } from '../agent-baseline/effective.js'
import { pollScan, reportScan } from '../agent-baseline/scans.js'
import { collectorSources, reportSnapshot } from '../infra/collect.js'
import { infraAssetForRun, infraContextForRun, infraGraphForRun } from '../infra/runs.js'
import { claimInfraStep, proposeInfraChange, recordInfraVerification, reportInfraStep } from '../infra/changes.js'
import { claimLook, nextLook, reportLook } from '../infra/ssh/look.js'
import { claimSshJob, reportSshJob, sshJobActive } from '../infra/ssh/jobs.js'
import { opsProgress } from '../infra/ssh/ops.js'
import { registerRunnerKey } from '../infra/ssh/vault.js'
import { pollPeers, sendPeerMessage } from '../infra/ssh/peers.js'
import { attachTaskRunFile, readTaskRunFile } from '../runners/run-files.js'
import { askHuman, awaitApproval, getContextPack, postProgress, projectContextForRunner, searchForRunner, recordConvention, submitResult, writeKnowledge } from '../runners/work.js'

type ToolDef<S extends z.AnyZodObject> = {
  description: string
  input: S
  run: (input: z.infer<S>) => Promise<unknown>
}

const tool = <S extends z.AnyZodObject>(t: ToolDef<S>) => t as unknown as ToolDef<z.AnyZodObject>

/**
 * The runner tools, bound to one authenticated runner. Every result is JSON (see the Task 6 report for the
 * shapes the runner relies on); names and shapes are a contract with `@yoda/runner`.
 */
function runnerTools(deps: AppDeps, rc: RunnerCtx): Record<string, ToolDef<z.AnyZodObject>> {
  /** Agent tasks' runs take their own path (docs/design/agent-tasks-proposal.md); the rest is the workflow's. */
  const byRun = async <A, W>(runId: string, agent: () => Promise<A>, workflow: () => Promise<W>): Promise<A | W> =>
    (await isAgentRun(deps, runId)) ? agent() : workflow()
  /**
   * 1.84.0: where a run's text for people is translated. Runners work in the working language; what they write for
   * people is asked in the team language, and anything that still arrives in another one is translated here, outside
   * the run's transaction (a cached fast-model call, billed to the project). Only once the run is checked as this
   * runner's own live run (security review of PR #166, finding 2): any other run gets no translation, and the tool
   * itself then refuses or answers as before. Work on a sensitive or production-site defect is never sent (finding 6).
   * One deadline for all the fields of a call, so a slow model cannot hold the call past the run's lease (finding 9).
   */
  type TextPlace = { projectId: string | null; taskId: string | null; runId: string; signal: AbortSignal }
  const textPlace = async (runId: string): Promise<TextPlace | null> => {
    let run: Awaited<ReturnType<typeof requireAnyLiveRun>>
    try {
      run = await requireAnyLiveRun(deps.db, rc, runId, nowOf(deps))
    } catch {
      return null
    }
    const [row] = run.taskId
      ? await deps.db.select({ projectId: tasks.projectId, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, run.taskId))
      : run.agentTaskId
        ? await deps.db.select({ projectId: agentTasks.projectId, workItemId: agentTasks.workItemId }).from(agentTasks).where(eq(agentTasks.id, run.agentTaskId))
        : []
    if (!row || (await translationWithheld(deps.db, row.workItemId))) return null
    return { projectId: row.projectId, taskId: run.taskId, runId: run.id, signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS) }
  }
  // The runner's share of its project's daily translation cap (security re-review of PR #166, B).
  const teamText = async (place: TextPlace | null, text: string, feature: string, opts: Pick<TeamTextInput, 'max' | 'keepOriginal'> = {}) =>
    place
      ? toTeamLanguage(deps, { projectId: place.projectId, taskId: place.taskId, runId: place.runId, actor: `runner:${rc.runner.id}`, signal: place.signal, text, feature, ...opts })
      : text
  /** An agent task's result (parsed from the runner's own text first) with its summary, report and open points in the team language. */
  const agentResultForTeam = async (i: SubmitInput): Promise<AgentResult> => {
    const r = i.agent ?? splitAgentResult(i.text, { withPatch: true })
    const place = await textPlace(i.runId)
    const [summary, report, partial, missing] = await Promise.all([
      teamText(place, r.summary, 'agent-result', { max: 2000, keepOriginal: false }),
      teamText(place, r.report, 'agent-result', { max: 50000 }),
      r.partial ? teamText(place, r.partial, 'agent-result', { max: 500, keepOriginal: false }) : r.partial,
      r.missing ? Promise.all(r.missing.map((m) => teamText(place, m, 'agent-result', { max: 200, keepOriginal: false }))) : undefined,
    ])
    return { ...r, summary, report, partial, ...(missing ? { missing } : {}) }
  }
  return {
    list_available_tasks: tool({
      description:
        'List tasks you may claim now, most urgent first (at most 20). Optionally narrow by capability; pass agent: { repos } (your repo keys) to also list agent tasks. Returns { tasks }.',
      input: ListTasksInput,
      run: async (i) => ({ tasks: await listAvailableTasks(deps, rc, i) }),
    }),
    claim_task: tool({
      description:
        'Claim a task to work on it (files: true when you copy its step files into in/). Returns { runId, leaseExpiresAt, holdUntil }. Keep the lease alive with heartbeat (every minute); every other run tool takes the runId. If the runner goes silent past the lease, the run is held for it until holdUntil: any call on the run (heartbeat first) revives it.',
      input: ClaimInput,
      run: async (i) => {
        if (await isAgentTask(deps, i.taskId)) return claimAgentTask(deps, rc, i.taskId, { files: i.files })
        const { run } = await claimTask(deps, rc, i.taskId, { files: i.files })
        return { runId: run.id, leaseExpiresAt: run.leaseExpiresAt, holdUntil: run.holdUntil ?? run.leaseExpiresAt }
      },
    }),
    my_runs: tool({
      description:
        "This runner's own live runs: running, or held for it after it went silent (network down, asleep, restarted) until holdUntil. A runner that restarts continues these first (heartbeat revives a held run), or releases one it cannot continue. Returns { runs }.",
      input: MyRunsInput,
      run: async () => ({ runs: await myRuns(deps, rc) }),
    }),
    heartbeat: tool({
      description: 'Extend the lease of your run. Call it about once a minute while you work. Returns { leaseExpiresAt }.',
      input: RunRef,
      run: (i) => byRun(i.runId, () => agentHeartbeat(deps, rc, i.runId), () => heartbeat(deps, rc, i.runId)),
    }),
    get_context_pack: tool({
      description:
        'Get everything known about the run\'s task: the task, the work item, knowledge and the code (repos, issues, the branch to push). Returns { text, code, capability, files, filesLeftOut, language }: language is the working, team and commit language of the run; files are the step\'s real files the runner copies into in/. Read text first. When done, report with post_progress and finish with submit_result (or ask_human / release_task).',
      input: RunRef,
      run: async (i) => {
        // 1.84.0: the run's languages (the runner tells its agent to work in one and write for people in the other),
        // read once the pack call has checked the run is this runner's (security review of PR #166, finding 2).
        const language = async () => projectLanguages(deps.db, deps.config, await projectOfRun(deps.db, i.runId))
        const pack = await byRun(
          i.runId,
          async () => {
            const pack = await getAgentContextPack(deps, rc, i.runId)
            return { ...pack, language: await language() }
          },
          async () => {
            const { text, code, capability, files, filesLeftOut, session } = await getContextPack(deps, rc, i.runId)
            return { text, code, capability, files, filesLeftOut, language: await language(), ...(session ? { session } : {}) }
          },
        )
        // 1.83.0: the agent baseline the run gets (a runner before 1.83 ignores it). Never fails the pack.
        const baseline = await packBaseline(deps.db, rc, i.runId).catch(() => null)
        return { ...(pack as object), baseline }
      },
    }),
    get_agent_baseline: tool({
      description:
        "The runner's own tool (never an agent's): the run's agent baseline (docs/design/runner-agent-baseline.md): its manifest and every file's content (base64) by SHA-256. The runner checks each hash and caches it read-only. Returns { revision, manifest, blobs } or { revision: null }.",
      input: GetBaselineInput,
      run: async (i) => (await agentBaselineFor(deps.db, rc, i.runId)) ?? { revision: null },
    }),
    setup_scan_poll: tool({
      description: "The runner's own tool (never an agent's): an admin's request to list this runner's Claude Code setup, or to upload the picked text. Returns { scan } (null: none).",
      input: z.object({}),
      run: async () => pollScan(deps.db, rc),
    }),
    report_setup_scan: tool({
      description: "The runner's own tool (never an agent's): the list of the runner host's Claude Code setup (names, sources, never secrets), the picked text, or a refusal. Returns { state }.",
      input: ReportSetupScanInput,
      run: async (i) => runWork(deps, asOwner(rc), (ctx) => reportScan(ctx, rc, i)),
    }),
    project_context: tool({
      description:
        "What Yoda knows about the run's project: linked repositories (path, web address, host, default branch, connection), the runners that can reach them, members and roles, who approves, reviews and verifies in the workflow, how knowledge is stored, posted (write_knowledge) and verified, the project mode and AI intake, existing knowledge titles, and setup warnings. Call it before asking anyone about repositories, people, conventions or the knowledge format. Takes the runId, and optionally the projectId of another project your owner can see. Returns { projectContext }.",
      input: ProjectContextInput,
      run: async (i) => ({ projectContext: await byRun(i.runId, () => agentProjectContext(deps, rc, i), () => projectContextForRunner(deps, rc, i)) }),
    }),
    search_knowledge: tool({
      description:
        'Search the knowledge base (facts, documents, decisions) for your run: the run\'s project and department-wide knowledge your owner can see. Takes the runId. Returns { hits }.',
      input: SearchInput,
      run: async (i) => ({ hits: await byRun(i.runId, () => agentSearch(deps, rc, i), () => searchForRunner(deps, rc, i)) }),
    }),
    web_search: tool({
      description:
        'Search the public web (agent tasks that allow the web only). Public terms only: never patient data, HN or ID numbers, names of people, internal hosts, projects or repositories, or text from Yoda or the code; core refuses such queries. Takes the runId. Returns { results } or { refused, why }.',
      input: WebSearchInput,
      run: async (i) => {
        if (!(await isAgentRun(deps, i.runId))) throw new HttpError(409, { error: 'invalid_state', reason: 'web_off' })
        return agentWebSearch(deps, rc, i)
      },
    }),
    fetch_url: tool({
      description:
        'Read a public web page (http or https) as text through core (agent tasks that allow the web only): internal addresses and blocked sites are refused. Cite what you use as evidence (the URL). Takes the runId. Returns { url, title, text, truncated } or { refused, why }.',
      input: FetchUrlInput,
      run: async (i) => {
        if (!(await isAgentRun(deps, i.runId))) throw new HttpError(409, { error: 'invalid_state', reason: 'web_off' })
        return agentFetchUrl(deps, rc, i)
      },
    }),
    write_knowledge: tool({
      description:
        'Save a fact, memory, document or progress note on the run\'s work item (or project), as a draft for people to confirm. Give sources for what it rests on: { repo, path, commit } for files of a linked repository, { url } for web pages, { knowledgeId } for other entries; a push that changes a cited file marks it for review. With supersedes (the id of a current entry) it is a proposed new version of that entry: the full corrected text, which people compare side by side and confirm. With supersedes, reason says why it changed; noLongerTrue: true instead proposes that the entry is no longer true (title and body are then ignored). design holds the typed tokens of the design document, when the task asks for one. Agent tasks may write only when they hand back knowledge. Returns { entryId }.',
      input: WriteKnowledgeInput,
      // 1.84.0: knowledge is stored in the team language (docs/design/language-settings.md §4).
      run: async (raw) => {
        const place = await textPlace(raw.runId)
        if (!raw.design && raw.body.length > KNOWLEDGE_BODY_CHARS) throw new HttpError(400, { error: 'bad_request', reason: `body: at most ${KNOWLEDGE_BODY_CHARS} characters` })
        const [title, body, reason] = await Promise.all([
          teamText(place, raw.title, 'knowledge', { max: 200, keepOriginal: false }),
          raw.noLongerTrue ? raw.body : teamText(place, raw.body, 'knowledge', { max: raw.design ? DESIGN_BODY_CHARS : KNOWLEDGE_BODY_CHARS }),
          raw.reason ? teamText(place, raw.reason, 'knowledge', { max: 1000, keepOriginal: false }) : undefined,
        ])
        const i = { ...raw, title, body, reason }
        return { entryId: await byRun(i.runId, () => agentWriteKnowledge(deps, rc, i), () => writeKnowledge(deps, rc, i)) }
      },
    }),
    record_convention: tool({
      description:
        "The runner's own tool (never an agent's): report the codegen command it detected in the run's repository (repoId, the command, the package.json script or config file it was found by, the repository's codegen config files). Core checks them and records the convention as an unverified fact on the project's Knowledge page, once per project and repository. Returns { entryId }.",
      input: RecordConventionInput,
      run: async (i) => {
        if (await isAgentRun(deps, i.runId)) throw new HttpError(409, { error: 'invalid_state', reason: 'task_unavailable' })
        // Structured fields, checked here; core writes the note's text (security re-review N1).
        if (!codegenByMatches(i)) throw new HttpError(400, { error: 'bad_request', reason: 'codegen_by' })
        return { entryId: await recordConvention(deps, rc, i) }
      },
    }),
    list_stale_knowledge: tool({
      description:
        'The knowledge entries this refresh run reviews (agent tasks that hand back knowledge): id, type, title, full body, sources, why it is due (review_period or source_changed) and when it was last checked; at most 20 at a time (offset for the next page). Returns { entries, total }.',
      input: ListStaleInput,
      run: (i) => agentListStale(deps, rc, i),
    }),
    mark_knowledge_checked: tool({
      description:
        'Record that one of the entries under review is still correct, as of a commit you checked against (optional note, one line). Its review period starts again; no new version. Returns { checked: true }.',
      input: MarkCheckedInput,
      run: async (i) => {
        await agentMarkChecked(deps, rc, i)
        return { checked: true }
      },
    }),
    get_artifact_template: tool({
      description:
        'The Yoda template for a file you hand back (agent tasks that hand back files): the style guide (colours, font, Thai dates, layouts) and starting files for a format (md, html, svg, mermaid, csv, pdf, docx, pptx, xlsx), optionally of a kind (agenda, minutes, report, deck). Call it before building the file. Returns { format, kind, guide, files: [{ name, content }] }.',
      input: ArtifactTemplateInput,
      run: async (i) => {
        if (!(await isAgentRun(deps, i.runId))) throw new HttpError(409, { error: 'invalid_state', reason: 'no_artifact_output' })
        return agentArtifactTemplate(deps, rc, i)
      },
    }),
    attach_artifact: tool({
      description:
        'Hand back one file (agent tasks that hand back files, and workflow steps that fill a template): text formats as content, others as contentBase64 (at most 20 MB, 10 files per task), with a short title in the team language (language.team of the context pack). previewOf names an earlier file of this run that this PDF renders. It lands as a draft people keep or discard. The runner attaches the files you write in out/ itself; use this only for a file you cannot write there. Returns { attachmentId }.',
      input: AttachArtifactInput,
      // A workflow step's run hands back the filled template (runner-step-files §3); refused when its step names none.
      run: async (raw) => {
        const i = raw.title ? { ...raw, title: await teamText(await textPlace(raw.runId), raw.title, 'artifact-title', { max: 200, keepOriginal: false }) } : raw
        return byRun(i.runId, () => agentAttachArtifact(deps, rc, i), () => attachTaskRunFile(deps, rc, i))
      },
    }),
    read_meeting: tool({
      description:
        "The meeting the agent task is about: the agenda's title and time, then each discussion with its details, brief (context, options, recommendation), responses and the recorded decision. Returns { text }.",
      input: ReadMeetingInput,
      run: async (i) => {
        if (!(await isAgentRun(deps, i.runId))) throw new HttpError(409, { error: 'invalid_state', reason: 'no_meeting' })
        return agentReadMeeting(deps, rc, i)
      },
    }),
    read_attachment: tool({
      description:
        "One of the run's files (its input files, the work item's files, earlier steps' files, its template; the runner already copies them into in/): its extracted text (a log redacted), and with binary: true the file as base64. Returns { fileName, contentType, sizeBytes, text, contentBase64? }.",
      input: ReadAttachmentInput,
      run: (i) => byRun(i.runId, () => agentReadAttachment(deps, rc, i), () => readTaskRunFile(deps, rc, i)),
    }),
    post_progress: tool({
      description: 'Post a short progress note on the run (also extends its lease). Returns { entryId }.',
      input: ProgressInput,
      // An agent run's note is an event only; its id stands in for the entry id.
      run: async (raw) => {
        const i = { ...raw, note: await teamText(await textPlace(raw.runId), raw.note, 'progress', { max: 4000, keepOriginal: false }) }
        return { entryId: await byRun(i.runId, () => agentProgress(deps, rc, i), () => postProgress(deps, rc, i)) }
      },
    }),
    open_merge_request: tool({
      description:
        'After pushing your branch (never the default branch), ask core to open the merge request into the repo\'s default branch. Returns { mrIid, url }. An agent task may only when it has repo write on that repo, from its own yoda/agent-* branch; any other agent run is refused (read_only_task) and logged.',
      input: OpenMrInput,
      // 1.84.0: the description is for the team (in its language); the agent's own words follow in a closed section.
      run: async (i) => {
        const team = await teamText(await textPlace(i.runId), i.description, 'mr-description', { keepOriginal: false })
        return openMergeRequest(deps, rc, { ...i, description: team === i.description ? i.description : withOriginalDetails(team, i.description, 20000) })
      },
    }),
    submit_result: tool({
      description:
        'Finish the run with your result: what you did, and the merge request when there is one (an agent task: the report, with an optional structured agent part, and the branch the runner pushed for a write task). Report model usage when known. Returns { outcome }.',
      input: SubmitInput,
      run: (i) =>
        byRun(
          i.runId,
          async () => agentSubmit(deps, rc, { ...i, agent: await agentResultForTeam(i) }),
          // The runner's own text is what core parses (`YODA-NO-CHANGE:`); the translation is only what people read.
          async () => submitResult(deps, rc, i, { display: await teamText(await textPlace(i.runId), i.text, 'runner-result', { max: 50000 }) }),
        ),
    }),
    ask_human: tool({
      description:
        'Stop and ask a person when you cannot go on without a decision. Give up to 5 options when you have them; give one as { title, needsDetail: true } when choosing it is useless without more words ("some points are wrong", "other"). Ends the run. Returns { discussionId }.',
      input: AskHumanInput,
      run: async (raw) => {
        const place = await textPlace(raw.runId)
        const [question, titles] = await Promise.all([
          teamText(place, raw.question, 'ask-human', { max: 500, keepOriginal: false }),
          raw.options ? Promise.all(raw.options.map((o) => teamText(place, askOptionTitle(o), 'ask-human', { max: 200, keepOriginal: false }))) : undefined,
        ])
        // The question and options are short fields with no room for a toggle: when either was translated, the
        // runner's own question and options are shown in the details, under a rule (security review of PR #166,
        // finding 4). They stay in the discussion's own text, never in core's originals: nothing a runner sends becomes
        // the kept original of another text (security re-review, A). The details' original is the runner's details.
        const changed = question !== raw.question || (titles ?? []).some((title, n) => title !== askOptionTitle(raw.options![n]!))
        const head = [`Question: ${raw.question}`, ...(raw.options?.length ? ['Options:', ...raw.options.map((o, n) => `${n + 1}. ${askOptionTitle(o)}`)] : [])].join('\n')
        const translated = await teamText(place, raw.details, 'ask-human', { max: 4000, keepOriginal: false })
        const withHead = (d: string) => (changed ? `${d.trimEnd()}\n\n---\n\n${head}`.trim() : d)
        // A translation that leaves no room for the runner's own question, options and the mark is not used: the
        // details are never cut where nobody sees it (security re-review 3 of PR #166, 1a).
        const fits = translated !== raw.details && [...withHead(translated)].length <= 4000 - MARK_CHARS
        let details = clipVisibly(withHead(fits ? translated : raw.details), 4000)
        if (place && fits) {
          const { working } = await projectLanguages(deps.db, deps.config, place.projectId)
          details = await markTranslated(deps.db, place.projectId, details, raw.details, working)
        }
        const options = titles?.map((title, n) => ({ title, needsDetail: askedNeedsDetail(raw.options![n]!) }))
        const i = { ...raw, question, details, ...(options ? { options } : {}) }
        return { discussionId: await askHuman(deps, rc, i) }
      },
    }),
    await_approval: tool({
      description:
        "Code runs (1.82+): stop the round for a command approval nobody answered in time, when you truly cannot finish without that command. The run ends; a person answers on the task page (approve and go on, refuse and go on, or end the round) and the round resumes in this session. Give runId, and why you cannot go on without it. Your final message must then start with ASKED_HUMAN. Returns { approvalId }.",
      input: AwaitApprovalInput,
      run: (i) => awaitApproval(deps, rc, i),
    }),
    infra_context: tool({
      description:
        "The infrastructure recorded for the run's project (servers, VMs, stacks, services, databases, DNS, certificates, environments), by environment, with drift and out-of-date markers. Read only: it never changes anything. Assets marked not for AI are left out, and assets holding patient data never show where they are. Optionally narrow to one environment (prod, test, preview, dev, shared). Takes the runId. Returns { infraContext }.",
      input: InfraContextInput,
      run: async (i) => ({ infraContext: await infraContextForRun(deps, rc, i) }),
    }),
    get_infra_asset: tool({
      description:
        "One infrastructure asset of the run's project, by the name infra_context shows: its facts, owners, links, the names and kind of place of its secrets (never their values), its source and when it was last seen or confirmed. Takes the runId. Returns the asset.",
      input: GetInfraAssetInput,
      run: (i) => infraAssetForRun(deps, rc, i),
    }),
    infra_graph: tool({
      description:
        "What an infrastructure asset of the run's project depends on and what depends on it (the blast radius), to a depth of 1 to 4: direction dependencies, dependents or both. Takes the runId. Returns { root, nodes, edges }.",
      input: InfraGraphInput,
      run: (i) => infraGraphForRun(deps, rc, i),
    }),
    propose_infra_change: tool({
      description:
        "Infra change tasks only: record the plan of the change you prepared (you never apply it). Give a one-line summary (in the team language), each field from → to, every affected asset (kind and the name infra_context shows: only the change's scope), the dry run you ran with its output, the expected downtime, how to roll it back, the checks that prove it worked, the routine action it is if any, and for a direct test-environment change the infra-control-panel action (instance, templateId, images, reseed). Never a secret value. Call again to replace the plan. People approve it before anything is applied. Returns { changeId, affectedAssets }.",
      input: ProposeInfraChangeInput,
      run: (i) => proposeInfraChange(deps, rc, i),
    }),
    check_push: tool({
      description:
        'Runner only (1.47+): right before pushing an imported branch, ask whether the run may still push it (the run is live, the branch is still imported into the item in that repo, and the project still lets the AI write the repo). Refused otherwise; then push nothing. Returns { ok }.',
      input: CheckPushInput,
      run: (i) => checkPush(deps, rc, i),
    }),
    record_agent_push: tool({
      description:
        "Runner only (1.82+): the agent pushed its own task branch through the runner (fast-forward or --force-with-lease, the runner's credentials). Records code.agent_pushed on the timeline. Returns { ok }.",
      input: RecordAgentPushInput,
      run: (i) => recordAgentPush(deps, rc, RecordAgentPushInput.parse(i)),
    }),
    request_tool_approval: tool({
      description:
        "Runner only (1.80+): the agent of a code run asked to run something the runner's own policy does not decide. Core decides it: a standing approval of the project, Yoda's AI for a low-risk call, or a person on the task page. Idempotent per requestKey (the agent's tool call). Returns { approvalId, status, decidedBy, note, binding }: binding is the sha256 of the run, tool, cwd and exact command; check it before running anything. Poll tool_approval_status while status is pending.",
      input: RequestToolApprovalInput,
      run: (i) => requestToolApproval(deps, rc, RequestToolApprovalInput.parse(i)),
    }),
    tool_approval_status: tool({
      description:
        'Runner only (1.80+): the answer so far to request_tool_approval. expire: true when you stop waiting (your time ran out): a pending one becomes expired and nobody can approve it later. Returns { approvalId, status, decidedBy, note, binding }.',
      input: ToolApprovalStatusInput,
      run: (i) => toolApprovalStatus(deps, rc, i),
    }),
    report_tool_decisions: tool({
      description:
        "Runner only (1.80+): what the runner's own policy allowed and refused in the run (each distinct call with a count), once at its end, for the task's timeline. Returns { ok }.",
      input: ReportToolDecisionsInput,
      run: (i) => reportToolDecisions(deps, rc, i),
    }),
    kept_sessions: tool({
      description:
        "Runner housekeeping (D9): list the agent sessions whose worktrees you keep for follow-ups (and those you dropped yourself to stay under your disk cap). Core answers which to drop now: the work item closed, its merge request merged or closed, idle for 7 days, or another runner holds it. Returns { drop }.",
      input: KeptSessionsInput,
      run: (i) => keptSessions(deps.db, rc, i, nowOf(deps)),
    }),
    release_task: tool({
      description:
        'Give the task back without a result. Set failed: true when you tried and could not do it; give cause when the runner could not work it (git fetch, auth, disk). Ends the run. Returns { released: true, retryAt? } (retryAt: the task is not claimable before it).',
      input: ReleaseInput,
      run: async (i) => {
        const out = await byRun(i.runId, async () => (await agentRelease(deps, rc, i), {}), () => releaseRun(deps, rc, i))
        return { released: true as const, ...out }
      },
    }),
  }
}

/**
 * The tools of an infra runner (infra assets §5.4, §6.5): it only collects. It lists the sources it reads and reports
 * scrubbed snapshots; it never sees tasks, knowledge or the AI tools, and other runners never see these.
 */
function infraRunnerTools(deps: AppDeps, rc: RunnerCtx): Record<string, ToolDef<z.AnyZodObject>> {
  return {
    infra_list_sources: tool({
      description: 'The infrastructure sources this infra runner collects (Proxmox, infra-control-panel, DNS, TLS), with what to read and the name of the local credential. dueOnly (default true): only those due now. Returns { sources }.',
      input: ListSourcesInput,
      run: async (i) => ({ sources: await collectorSources(deps.db, rc, i.dueOnly) }),
    }),
    infra_claim_step: tool({
      description:
        'Runners with infra-apply only: the next step of an infra change this runner runs on a test-like environment (dry_run, apply, verify or rollback), with the panel address, the names of the local credentials to call it with, the approved action and dry run, and what the instance was before apply. Returns { step } (null when there is nothing to do).',
      input: z.object({}),
      run: async () => ({ step: await claimInfraStep(deps, rc) }),
    }),
    report_infra_step: tool({
      description:
        'Report a dry run (the panel\'s answer), an apply (ok, or the error: base_changed when the fresh dry run differs from the approved one; the instance before apply; the panel status and job status) or a rollback. Never include tokens, environment variables or container output. Returns { state }.',
      input: ReportInfraStepInput,
      run: (i) => reportInfraStep(deps, rc, i),
    }),
    record_infra_verification: tool({
      description:
        'Report the checks after an apply (the instance is running, its deployment job succeeded, the panel audit shows the call). ok false starts the rollback. Returns { state }.',
      input: RecordInfraVerificationInput,
      run: (i) => recordInfraVerification(deps, rc, i),
    }),
    infra_ssh_register_key: tool({
      description:
        'Runners with infra-ssh (1.101+): register this runner\'s own X25519 public key (raw, base64url). Credentials are sealed to it; an admin confirms its fingerprint and site before any seal is made. Returns { fingerprint, status, siteId }.',
      input: RegisterRunnerKeyInput,
      run: (i) => registerRunnerKey(deps, rc, i.publicKey),
    }),
    infra_ssh_peer_send: tool({
      description:
        'Runners with infra-ssh (1.116.0+), the peer invite: send another confirmed runner key of this site a join request, its answer or an introduction ({ to, message }), relayed as it is (core cannot make or check its MAC). Returns { id }.',
      input: SendPeerMessageInput,
      run: (i) => sendPeerMessage(deps, rc, i),
    }),
    infra_ssh_peer_poll: tool({
      description:
        'Runners with infra-ssh (1.116.0+): report the runner keys this runner seals to besides its own ({ peers }), and take the peer messages waiting for it (each once) and the other confirmed keys of its site (null when its own key is not confirmed in a site). Returns { messages, site }.',
      input: PollPeersInput,
      run: (i) => pollPeers(deps, rc, i),
    }),
    infra_ssh_claim: tool({
      description:
        'Runners with infra-ssh and a confirmed key (1.101+): the next SSH job of this runner\'s site (generate_key, scan_host_key, facts, test_login, reseal), with only the seals made for this runner\'s key and the pinned host keys. Returns { job } (null when there is nothing to do).',
      input: z.object({}),
      run: async () => ({ job: await claimSshJob(deps, rc) }),
    }),
    infra_ssh_job_active: tool({
      description:
        'Runners with infra-ssh (1.101+): is this claimed SSH job still standing ({ jobId })? Asked before each host; a revoked credential, a cancel or the timeout stops the rest of the run. Returns { active }.',
      input: z.object({ jobId: z.string().uuid() }),
      run: async (i) => ({ active: await sshJobActive(deps.db, rc, i.jobId) }),
    }),
    infra_ssh_ops_progress: tool({
      description:
        'Runners with infra-ssh (1.103+): step results of a claimed dry run or batch as they finish ({ jobId, steps, current }), masked on the runner, and the step each host is on now. Also a sign of life. Returns { active } (false: stop before the next step).',
      input: OpsProgressInput,
      run: (i) => opsProgress(deps, rc, i),
    }),
    report_infra_ssh_job: tool({
      description:
        'Report a claimed SSH job once ({ report }): a generated key (its public line and the seals), scanned host keys, per-host facts (scrubbed, masked) or login checks, or re-seals. Never a value in clear, an environment variable or raw command output. Returns { status }.',
      input: z.object({ report: ReportSshJobInput }),
      run: (i) => reportSshJob(deps, rc, i.report),
    }),
    infra_look_claim: tool({
      description:
        "Runners with infra-ssh and a confirmed key (1.127.0+): say what this runner's own config allows the AI to do on servers ({ mode }: off, readers or commands) and take the next looking session a person started on this site, never with more than that. Returns { session } (null when there is none).",
      input: LookClaimInput,
      run: async (i) => ({ session: await claimLook(deps, rc, i.mode) }),
    }),
    infra_look_next: tool({
      description:
        'Runners with infra-ssh (1.127.0+): does this looking session still stand, and its next step ({ sessionId, busy }; busy: one is running, none is wanted). Rights, marks, switches and the login are checked each time. Also a sign of life. Returns { active, item }; active false: end the running unit on the server and stop.',
      input: LookNextInput,
      run: (i) => nextLook(deps, rc, i),
    }),
    infra_look_report: tool({
      description:
        "Runners with infra-ssh (1.127.0+): report on a looking session ({ report }): the sandbox check (ready), one step's masked output (item), or why the runner ended it (ended). Returns { active }.",
      input: z.object({ report: LookReport }),
      run: (i) => reportLook(deps, rc, i.report),
    }),
    report_infra_snapshot: tool({
      description:
        'Report what a source holds now: one item per thing seen (key, kind, name, plain facts, links by key). Never include secret values, environment variables or command output; core drops anything that looks like a secret. complete: false when only part could be read (then nothing is marked missing). On failure send error and no items. Returns the counts.',
      input: ReportSnapshotInput,
      run: (i) => reportSnapshot(deps, rc, i),
    }),
  }
}

const text = (body: unknown, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
  ...(isError ? { isError: true } : {}),
})

function zodReason(err: ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ')
}

/**
 * A stateless MCP server for one request of one authenticated runner. Tool inputs are validated here (not by
 * the SDK) so that every failure is a tool error `{ code, reason? }`: `validation` for bad input, the HttpError
 * code (with its reason) for refusals, and `internal` for anything else, logged without request details.
 */
export function createMcpServer(deps: AppDeps, rc: RunnerCtx, log: FastifyBaseLogger): Server {
  const tools = rc.runner.kind === 'infra' ? infraRunnerTools(deps, rc) : runnerTools(deps, rc)
  const server = new Server({ name: 'yoda-core', version: '1.128.5' }, { capabilities: { tools: {} } })
  const listed: Tool[] = Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: toJsonSchemaCompat(t.input) as Tool['inputSchema'],
  }))
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    const t = Object.hasOwn(tools, name) ? tools[name] : undefined
    if (!t) return text({ code: 'unknown_tool' }, true)
    const parsed = t.input.safeParse(args ?? {})
    if (!parsed.success) return text({ code: 'validation', reason: zodReason(parsed.error) }, true)
    try {
      return text(await t.run(parsed.data))
    } catch (err) {
      if (err instanceof HttpError) {
        const { error, reason } = err.body
        return text(reason ? { code: error, reason } : { code: error }, true)
      }
      if (err instanceof ZodError) return text({ code: 'validation', reason: zodReason(err) }, true)
      // Name, message and stack only: a driver error's own fields (a query's params) may carry tool input.
      const e = err instanceof Error ? err : new Error(String(err))
      log.error({ err: { name: e.name, message: e.message, stack: e.stack }, tool: name, runnerId: rc.runner.id }, 'mcp tool failed')
      return text({ code: 'internal' }, true)
    }
  })
  return server
}
