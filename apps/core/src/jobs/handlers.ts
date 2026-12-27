import { copySplitFiles } from '../requests/split-files.js'
import { runRequestSuggest } from '../requests/suggest.js'
import { embedWorkItems } from '../requests/similar.js'
import { resumeStepRun } from '../ai/step-jobs.js'
import { postAnswer, remindOpenQuestions } from '../relations/questions.js'
import { checkProviderDependencies, dailyDependencies } from '../relations/xp.js'
import { draftWorkspace } from '../workspace/turn.js'
import { runSketches } from '../workspace/auto-sketch.js'
import { autoDraftDesignWorkspace } from '../workspace/design-turn.js'
import { autoSubmit } from '../staff/assessment.js'
import { failStaleReadings, purgeLeaverEvidence } from '../staff/portfolio.js'
import { staleWaits, trimStepLogs } from '../ai/steps.js'
import type { AppDeps } from '../app.js'
import { runPhasePlan, runPhaseSync, runRepoScope, sweepUndecidedRepos } from '../work/phases.js'
import { runWorkCleanup, sweepWorkCleanup } from '../work/cleanup.js'
import { removeDroppedFiles } from '../work/drafts.js'
import { runDraft } from '../ai/drafter.js'
import { runBriefing } from '../work/briefing.js'
import { runTaskAiDraft } from '../work/ai-draft.js'
import { runDesignReview } from '../work/design-review.js'
import { runBrief } from '../discussions/brief.js'
import { runDeck } from '../discussions/decks.js'
import { runPresentation, sweepPresentations } from '../presentations/service.js'
import { notifyOverdueActions, runActionProposals } from '../discussions/actions.js'
import { returnDueDeferred } from '../requests/service.js'
import { draftDecisionRecord } from '../discussions/decision-records.js'
import { runMrEffect } from '../gitlab/effects.js'
import { reconcileMergeRequests } from '../gitlab/reconcile.js'
import { syncIssues } from '../gitlab/sync.js'
import { refreshChecks } from '../github/checks.js'
import { autoFixPipeline } from '../work/followups.js'
import { embedEntry } from '../knowledge/service.js'
import { deliver } from '../notifications/deliver.js'
import { expireLeases } from '../runners/claims.js'
import { secretaryChat } from '../secretary/chat.js'
import { secretaryEvent } from '../secretary/events.js'
import { secretarySweep } from '../secretary/sweep.js'
import { applyDueResults, autoApplyAfterSubmit } from '../agent-tasks/apply.js'
import { slaSweep } from '../workflow/sla.js'
import { fanOutWeeklySummaries, weeklySummaryJob } from '../status/weekly.js'
import { syncEnvironmentsJob } from '../gitlab/environments.js'
import { purgeExpired, sweepOrphans } from '../defects/retention.js'
import { pruneTokens } from '../extension/grants.js'
import { pruneSessions } from '../runners/session.js'
import { flushBatch } from '../channel-chat/service.js'
import { checkWorkItem, sweepProject } from '../test-env/service.js'
import { scheduleKnowledgeRefresh } from '../agent-tasks/refresh.js'
import { queueCodebaseOnboarding } from '../agent-tasks/onboarding.js'
import { purgeAiFailures } from '../ai/failures.js'
import { pruneTranslations } from '../ai/language.js'
import { pruneScreenLocks } from '../workspace/team.js'
import { closeExpired } from '../work/teammates.js'
import { runEach } from './each.js'
import { translateApprovalTexts } from '../runners/tool-approvals.js'
import { runLightAgentTask } from '../agent-tasks/light.js'
import { queueDueImports, runImport } from '../infra/collect.js'
import { infraReminders } from '../infra/alerts.js'
import { sweepSshJobs } from '../infra/ssh/jobs.js'
import { prunePreviousFacts } from '../infra/ssh/facts.js'
import { credentialReminders } from '../infra/ssh/reminders.js'
import { runLookPlanAi } from '../infra/ssh/look-plan.js'
import { asideReminders } from '../infra/ssh/set-aside.js'
import { purgeLookOutputs, sweepLooks } from '../infra/ssh/look.js'
import { runLookAi } from '../infra/ssh/look-ai.js'
import { summariseRun } from '../infra/ssh/ops-summary.js'
import { startDueRuns } from '../infra/ssh/ops.js'
import { maintainConversation } from '../secretary/memory.js'
import { postAgentResult } from '../secretary/agent-result.js'
import { suggestSteps } from '../workflow/adaptive.js'
import { refreshMrHealth, sweepAwaitedMrs, sweepMrHealth, sweepMrPipelines } from '../streams/health.js'
import { runReleaseMerge } from '../releases/service.js'
import { runTrainTick } from '../releases/trains.js'
import { runResolutionApply } from '../conflicts/service.js'
import { summarizeImport } from '../imports/service.js'
import { captureKnowledge } from '../knowledge/capture.js'
import { screenKnowledge, sweepScreening } from '../knowledge/screen.js'
import { coordinatorDigest, coordinatorSweep, coordinatorTick } from '../coordinator/service.js'
import { meetingReminders } from '../meetings/reminders.js'
import { personalReminders } from '../meetings/personal-reminders.js'
import { topUpSeries } from '../meetings/series.js'
import { timesheetReminders } from '../timesheet/reminders.js'
import { importRunnerTask } from '../workspace/screens.js'
import { hrDeadlineReminders } from '../staff/cycles.js'
import { refreshSuggestions, scanProject } from '../relations/service.js'
import { projects } from '../db/schema.js'
import { and, eq } from 'drizzle-orm'

/** Registers every job handler on `deps.jobs` (server.ts with pg-boss, tests with InlineJobQueue). */
export async function registerJobHandlers(deps: Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config' | 'gitlab' | 'mailTransport' | 'storage' | 'settings'> & Partial<Pick<AppDeps, 'outbound'>>): Promise<void> {
  await deps.jobs.work('embed-entry', (run) => embedEntry(deps, run))
  await deps.jobs.work('draft-task', (run) => runDraft(deps, run.id, run))
  // 1.94.0: the AI's first draft in a BA step's workspace.
  await deps.jobs.work('workspace-draft', (run) => draftWorkspace(deps, run.id, run))
  // 1.117.21: the mockups of the draft's main screens, or of the screens an editor asked for in one go.
  await deps.jobs.work('workspace-sketches', (run) => runSketches(deps, run.id, run))
  // 1.117.8: the automatic first AI draft of a design workspace opened for a design task.
  await deps.jobs.work('design-draft', (run) => autoDraftDesignWorkspace(deps, run.id, run))
  // Agentic steps (1.63.0): a step that waited for a runner continues; the daily retention of work logs.
  await deps.jobs.work('step-resume', (run) => resumeStepRun(deps, run.id, run))
  await deps.jobs.work('step-log-retention', async () => {
    const n = await trimStepLogs(deps.db)
    if (n) console.info(`step-log-retention: trimmed ${n} work log(s)`)
    for (const id of await staleWaits(deps.db)) await deps.jobs.send('step-resume', { id })
  })
  await deps.jobs.work('task-briefing', (run) => runBriefing(deps, run.id, run))
  await deps.jobs.work('task-ai-draft', (run) => runTaskAiDraft(deps, run.id, run))
  await deps.jobs.work('design-review', (run) => runDesignReview(deps, run.id, run))
  await deps.jobs.work('agent-light-run', (run) => runLightAgentTask(deps, run.id, run))
  // 1.84.0: what people read of a tool approval, in the team language.
  await deps.jobs.work('approval-translate', (run) => translateApprovalTexts(deps, run.id))
  // 1.50.0: an `auto-assign` project drafts the apply of a runner's result at once (and schedules a low-risk one).
  await deps.jobs.work('agent-apply-auto', (run) => autoApplyAfterSubmit(deps, run.id))
  // 1.93.0: a ui-mockup runner task handed back: its pages come into the requirements workspace (never on a view).
  await deps.jobs.work('workspace-runner-import', async (run) => {
    if (deps.storage) await importRunnerTask({ ...deps, storage: deps.storage }, run.id)
  })
  await deps.jobs.work('secretary-chat', (run) => secretaryChat(deps, run))
  await deps.jobs.work('secretary-event', (run) => secretaryEvent(deps, run))
  await deps.jobs.work('chat-maintain', (run) => maintainConversation(deps, run))
  // Server operations phase 2 (1.103.0): the AI's summary of a run that ended.
  await deps.jobs.work('infra-ops-summary', async (run) => {
    await summariseRun(deps, run.id)
  })
  // 1.127.0: the AI's own run of a looking session (its only tools read the one server).
  await deps.jobs.work('infra-look', (run) => runLookAi(deps, run))
  await deps.jobs.work('infra-look-plan', (run) => runLookPlanAi(deps, run))
  await deps.jobs.work('chat-agent-result', async (run) => {
    await postAgentResult(deps, run)
  })
  await deps.jobs.work('secretary-sweep', async () => {
    await secretarySweep(deps)
    // Workflow service levels (workflow library §5.4) ride along with the 15-minute sweep.
    const n = await slaSweep(deps)
    if (n) console.info(`secretary-sweep: ${n} task(s) past their SLA`)
    // 1.70.0: items at their code step with several repositories nobody planned get the AI's decision (once per attempt).
    const repos = await sweepUndecidedRepos(deps)
    if (repos) console.info(`secretary-sweep: deciding the repositories of ${repos} work item(s)`)
  })
  await deps.jobs.work('discussion-brief', (run) => runBrief(deps, run.id, run))
  await deps.jobs.work('agenda-deck', (run) => runDeck(deps, run.id, run))
  await deps.jobs.work('presentation-export', (run) => runPresentation(deps, run))
  await deps.jobs.work('presentation-sweep', async () => {
    const n = await sweepPresentations(deps.storage)
    if (n) console.info(`presentation-sweep: removed ${n} file(s)`)
  })
  await deps.jobs.work('topic-actions', (run) => runActionProposals(deps, run.id, run))
  await deps.jobs.work('topic-knowledge', (run) => draftDecisionRecord(deps, run))
  await deps.jobs.work('timesheet-reminders', async () => {
    const n = await timesheetReminders(deps)
    if (n) console.info(`timesheet-reminders: ${n} reminder(s) due`)
  })
  await deps.jobs.work('meeting-reminders', async () => {
    const n = (await meetingReminders(deps)) + (await personalReminders(deps))
    if (n) console.info(`meeting-reminders: ${n} notification(s)`)
  })
  await deps.jobs.work('hr-evidence-retention', async () => {
    await failStaleReadings(deps.db)
    const n = await purgeLeaverEvidence(deps)
    if (n) console.info(`hr-evidence-retention: purged the evidence of ${n} person(s)`)
  })
  await deps.jobs.work('hr-assessment-autosubmit', async () => {
    const n = await autoSubmit(deps)
    if (n) console.info(`hr-assessment-autosubmit: submitted ${n} portfolio(s) at the cut-off`)
  })
  await deps.jobs.work('hr-deadline-reminders', async () => {
    const n = await hrDeadlineReminders(deps)
    if (n) console.info(`hr-deadline-reminders: ${n} reminder(s)`)
  })
  await deps.jobs.work('meeting-series', async () => {
    const n = await topUpSeries(deps)
    if (n) console.info(`meeting-series: ${n} meeting(s) made`)
  })
  await deps.jobs.work('topic-actions-overdue', async () => {
    const n = await notifyOverdueActions(deps)
    if (n) console.info(`topic-actions-overdue: ${n} overdue action(s)`)
  })
  // Request triage phase B (1.111.0): the AI's suggestion, embedding and duplicate search of a filed request; the
  // embeddings of work items for that search.
  await deps.jobs.work('request-suggest', (run) => runRequestSuggest(deps, run))
  // 1.113.2: a later split part made into work gets its own copy of the parent's files.
  await deps.jobs.work('request-split-files', async (run) => {
    if (deps.storage) await copySplitFiles({ db: deps.db, storage: deps.storage }, run.id)
  })
  await deps.jobs.work('work-item-embed', async () => {
    const n = await embedWorkItems(deps)
    if (n) console.info(`work-item-embed: embedded ${n} work item(s)`)
  })
  await deps.jobs.work('request-deferred-due', async () => {
    const n = await returnDueDeferred(deps)
    if (n) console.info(`request-deferred-due: ${n} request(s) back in the inbox`)
  })
  // Work across projects (1.104.0): what a project's repositories publish and use; then every relation suggestion.
  // `now:<project>`: a look a person asked for (scan now, a repository linked) has its own singleton key, so a push's
  // delayed look queued for the same project does not absorb it (re-review of PR #211, nit).
  // One look per project at a time (R2): a look that finds another one of the project running waits for it.
  await deps.jobs.work('relations-scan', async (run) => {
    await scanProject(deps, run.id.replace(/^now:/, ''), { signal: run.signal, wait: true })
  })
  await deps.jobs.work('relations-refresh', async () => {
    await refreshSuggestions(deps)
  })
  // Work across projects phase B (1.109.0): waits on a provider project looked at again after its events; daily sweep.
  await deps.jobs.work('xp-deps-check', async (run) => {
    const n = await checkProviderDependencies(deps, run.id)
    if (n) console.info(`xp-deps-check: ${n} wait(s) met`)
  })
  await deps.jobs.work('xp-deps-daily', async () => {
    const r = await dailyDependencies(deps)
    if (r.late) console.info(`xp-deps-daily: ${r.late} wait(s) past their needed-by date`)
  })
  // Work across projects phase C (1.112.0): an answer from another project posted in the asker's chat; daily reminders.
  await deps.jobs.work('xp-question-answered', async (run) => {
    await postAnswer(deps, run.id)
  })
  await deps.jobs.work('xp-questions-daily', async () => {
    const n = await remindOpenQuestions(deps)
    if (n) console.info(`xp-questions-daily: ${n} open question(s) shown to the PMs`)
  })
  await deps.jobs.work('relations-weekly', async () => {
    const rows = await deps.db.select({ id: projects.id }).from(projects).where(and(eq(projects.status, 'active'), eq(projects.kind, 'project')))
    for (const p of rows) await deps.jobs.send('relations-scan', { id: p.id })
    if (rows.length) console.info(`relations-weekly: queued ${rows.length} project look(s)`)
  })
  await deps.jobs.work('gitlab-issue-sync', (run) => syncIssues(deps, run))
  await deps.jobs.work('gitlab-mr-effect', (run) => runMrEffect(deps, run))
  await deps.jobs.work('gitlab-mr-reconcile', (run) => reconcileMergeRequests(deps, run))
  await deps.jobs.work('code-checks-refresh', (run) => refreshChecks(deps, run))
  await deps.jobs.work('code-auto-fix', (run) => autoFixPipeline(deps, run))
  await deps.jobs.work('code-mr-health', (run) => refreshMrHealth(deps, run))
  await deps.jobs.work('branch-import-summary', (run) => summarizeImport(deps, run))
  await deps.jobs.work('knowledge-capture', (run) => captureKnowledge(deps, run))
  // 1.122.0: what of a project's files is worth keeping as knowledge, and the clean-up of the ones from before.
  await deps.jobs.work('knowledge-screen', (run) => screenKnowledge(deps, run))
  await deps.jobs.work('knowledge-screen-sweep', async () => {
    const n = await sweepScreening(deps)
    if (n) console.info(`knowledge-screen-sweep: ${n} project(s) with files to screen`)
  })
  await deps.jobs.work('code-mr-health-sweep', async (run) => {
    const n = await sweepMrHealth(deps, run)
    if (n) console.info(`code-mr-health-sweep: queued ${n} merge request health checks`)
  })
  await deps.jobs.work('code-mr-pipeline-sweep', async () => {
    const n = await sweepMrPipelines(deps)
    if (n) console.info(`code-mr-pipeline-sweep: queued ${n} merge request pipeline checks`)
    const awaited = await sweepAwaitedMrs(deps)
    if (awaited) console.info(`code-mr-pipeline-sweep: queued ${awaited} checks of merge requests that work waits for`)
  })
  await deps.jobs.work('release-merge', (run) => runReleaseMerge(deps, run))
  await deps.jobs.work('conflict-resolution-apply', (run) => runResolutionApply(deps, run))
  await deps.jobs.work('release-train-tick', async () => {
    const out = await runTrainTick(deps)
    if (out.opened.length || out.departed.length) console.info(`release-train-tick: opened ${out.opened.length}, departed ${out.departed.length}`)
  })
  await deps.jobs.work('runner-lease-sweep', async () => {
    // 1.121.1: each step runs whatever an earlier one did; the first error is raised after all of them ran.
    const errors: unknown[] = []
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await fn()
      } catch (err) {
        console.error(`runner-lease-sweep: ${name} failed`, err)
        errors.push(err)
      }
    }
    // Add server (security review of #280, N2): one-time passwords and removals past their time end without a runner.
    await step('ssh jobs', () => sweepSshJobs(deps))
    // Looking sessions nobody took, whose runner fell silent, or past their time (1.127.0).
    await step('looking sessions', () => sweepLooks(deps))
    await step('leases', () => expireLeases(deps))
    // Automatic applies of runner results whose undo window has passed (1.50.0).
    await step('applies', async () => {
      const n = await applyDueResults(deps)
      if (n) console.info(`runner-lease-sweep: applied ${n} runner result(s) to their work items`)
    })
    // Server operations phase 3 (1.107.0): runs waiting for their maintenance window whose time has come.
    await step('server runs', async () => {
      const due = await startDueRuns(deps)
      if (due) console.info(`runner-lease-sweep: ${due} server run(s) reached their window`)
    })
    if (errors.length) throw errors[0]
  })
  await deps.jobs.work('weekly-summary', () => fanOutWeeklySummaries(deps))
  await deps.jobs.work('weekly-summary-project', (run) => weeklySummaryJob(deps, run))
  await deps.jobs.work('notify-deliver', (run) => deliver(deps, run.id, run))
  await deps.jobs.work('step-suggest', (run) => suggestSteps(deps, run))
  await deps.jobs.work('phase-plan', (run) => runPhasePlan(deps, run))
  await deps.jobs.work('repo-scope', (run) => runRepoScope(deps, run))
  await deps.jobs.work('phase-sync', (run) => runPhaseSync(deps, run))
  // 1.110.0: a cancelled work item's merge requests closed and Yoda's branches deleted on the code host.
  await deps.jobs.work('work-cleanup', (run) => runWorkCleanup(deps, run))
  await deps.jobs.work('work-cleanup-sweep', async () => {
    await sweepWorkCleanup(deps)
    // 1.117.11: the bytes of files that went with a dropped task draft.
    const files = await removeDroppedFiles(deps)
    if (files) console.info(`work-cleanup-sweep: removed ${files} dropped draft file(s)`)
  })
  // The phase coordinator, phase A (watch): a tick per item after a phase changes, a sweep every 10 minutes, the digest.
  await deps.jobs.work('coordinator-tick', async (run) => {
    // The job's signal ends a re-plan working step by step when the job expires or the worker stops (1.65.0).
    await coordinatorTick(deps, run.id, new Date(), run.signal)
  })
  await deps.jobs.work('coordinator-sweep', async () => {
    await coordinatorSweep(deps)
  })
  await deps.jobs.work('coordinator-digest', async () => {
    const n = await coordinatorDigest(deps)
    if (n) console.info(`coordinator-digest: sent the digest of ${n} item(s)`)
  })
  await deps.jobs.work('gitlab-env-sync', (run) => syncEnvironmentsJob(deps, run.id, run.signal))
  await deps.jobs.work('channel-chat-flush', (run) => flushBatch(deps, run))
  await deps.jobs.work('test-env-check', (run) => checkWorkItem(deps, run.id))
  await deps.jobs.work('test-env-sweep', (run) => sweepProject(deps, run))
  await deps.jobs.work('knowledge-refresh', async () => {
    const n = await scheduleKnowledgeRefresh(deps)
    if (n) console.info(`knowledge-refresh: queued ${n} refresh tasks`)
  })
  // 1.117.13: a repository was linked (or an onboarding run finished): queue or extend the project's one
  // codebase-onboarding task, respecting its guards and coverage of repositories and default branches.
  await deps.jobs.work('knowledge-onboarding', async (run) => {
    try {
      const id = await queueCodebaseOnboarding(deps, run.id, { trigger: 'auto' })
      if (id) console.info(`knowledge-onboarding: project ${run.id} has task ${id}`)
    } catch (err) {
      // A project deleted while the job queued is a no-op; transient failures retry through the queue.
      if ((err as { statusCode?: number }).statusCode === 404) return
      throw err
    }
  })
  await deps.jobs.work('infra-import', async (run) => {
    await runImport(deps, run.id)
  })
  await deps.jobs.work('infra-daily', async () => {
    const n = await queueDueImports(deps)
    const flagged = await infraReminders(deps)
    const rotate = await credentialReminders(deps)
    const pruned = await prunePreviousFacts(deps.db)
    await asideReminders(deps)
    const outputs = await purgeLookOutputs(deps)
    if (outputs) console.info(`infra-daily: deleted ${outputs} outputs of old looking sessions`)
    if (n || flagged || rotate || pruned) console.info(`infra-daily: queued ${n} imports, ${flagged} reminders, ${rotate} rotation reminders, ${pruned} old fact copies dropped`)
  })
  await deps.jobs.work('defect-retention', async () => {
    const r = await purgeExpired(deps, new Date())
    if (r.media || r.logs) console.info(`defect-retention: purged ${r.media} media and ${r.logs} log files`)
  })
  await deps.jobs.work('defect-orphan-sweep', () =>
    // Each step on its own (re-review of #193, N3): an orphan that cannot be deleted must not keep the cheap database
    // prunes from running every night.
    runEach('defect-orphan-sweep', [
      // Agent sessions of runs that ended long ago (the task page's "การทำงานของ agent").
      ['run sessions', async () => {
        const steps = await pruneSessions(deps.db, new Date())
        if (steps) console.info(`defect-orphan-sweep: removed ${steps} old run session steps`)
      }],
      // Yoda Reporter token rows nothing needs any more.
      ['reporter tokens', () => pruneTokens(deps.db, new Date())],
      // The AI failure log keeps 30 days (1.40).
      ['AI failures', async () => {
        const failures = await purgeAiFailures(deps.db)
        if (failures) console.info(`defect-orphan-sweep: removed ${failures} old AI failure log rows`)
      }],
      // 1.84.0: cached translations keep 90 days (one is cheap to make again).
      ['translations', () => pruneTranslations(deps.db)],
      // 1.98.0 (security review of #193, B1 and L1): previous owners whose 7 days ran out leave the team, and screen
      // locks nobody has refreshed for a day go.
      ['workspace teammates', async () => {
        const expired = await closeExpired(deps.db)
        if (expired) console.info(`defect-orphan-sweep: ended ${expired} expired workspace teammate row(s)`)
      }],
      ['screen locks', () => pruneScreenLocks(deps.db)],
      // Last: deleting stored objects is the step that can keep failing (a bucket policy, permissions).
      ['orphaned objects', async () => {
        const n = await sweepOrphans(deps, new Date())
        if (n) console.info(`defect-orphan-sweep: removed ${n} orphaned objects`)
      }],
    ]),
  )
}
