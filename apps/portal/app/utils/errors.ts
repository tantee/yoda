const CODES: Record<string, string> = {
  invalid_state: 'errors.invalidState',
  not_member: 'errors.notMember',
  decision_required: 'errors.decisionRequired',
  comment_required: 'errors.commentRequired',
  project_required: 'errors.projectRequired',
  gitlab_not_connected: 'errors.gitlabNotConnected',
  repo_not_found: 'errors.repoNotFound',
  issue_not_found: 'errors.issueNotFound',
  gitlab_unavailable: 'errors.gitlabUnavailable',
  invalid_prefs: 'errors.invalidPrefs',
  channel_not_configured: 'errors.channelNotConfigured',
  channel_unavailable: 'errors.channelUnavailable',
  import_not_found: 'branchImport.notFound',
  view_mismatch: 'errors.viewMismatch',
  result_too_long: 'errors.resultTooLong',
  // 1.77.0: the file extraction queue is full (503) or the person already has one waiting (429): try again shortly.
  extraction_busy: 'errors.extractionBusy',
  // 1.90.0: too many requests filed or questions asked in a short time.
  rate_limited: 'errors.rateLimited',
}

/** Some errors are told apart by their `reason` (a 409 `invalid_state`, a 400 `bad_request`). */
const REASONS: Record<string, string> = {
  // 1.128.5: "check again" on a merge request.
  mr_checked_recently: 'mrCheck.recently',
  mr_host_unavailable: 'mrCheck.hostDown',
  mr_not_on_host: 'mrCheck.notFound',
  // 1.128.4: a decision with no text, without an option or with one that needs a detail.
  decision_text_required: 'discussions.decide.textMissing',
  decision_detail_required: 'discussions.decide.detailMissing',
  // 1.108.0: the owning unit picked is closed, or no longer exists.
  unit_closed: 'units.errors.closed',
  unknown_unit: 'units.errors.unknown',
  // 1.113.6: a unit added from the picker: its code is taken, or the staff directory is off.
  unit_code_taken: 'units.errors.codeTaken',
  staff_module_off: 'units.errors.moduleOff',
  // Work across projects phase B (1.109.0).
  dependency_cycle: 'xp.errors.cycle',
  xp_requests_per_day: 'xp.errors.perDay',
  same_project: 'xp.errors.sameProject',
  waiting_on_project: 'xp.errors.waitingOnProject',
  dependency_closed: 'xp.errors.closed',
  nothing_held: 'xp.errors.nothingHeld',
  item_not_active: 'xp.errors.itemNotActive',
  // Phase C (1.112.0): questions to another project, and its published surface.
  xp_restricted: 'xp.errors.restricted',
  xp_questions_per_day: 'xp.errors.questionsPerDay',
  xp_question_closed: 'xp.errors.questionClosed',
  surface_reads: 'xp.errors.surfaceReads',
  surface_refused: 'xp.errors.surfaceRefused',
  not_project_entry: 'xp.errors.notProjectEntry',
  // 1.105.0 re-review R10: the account is turned off in Yoda (Admin → People); signing in again would not help.
  account_disabled: 'errors.accountDisabled',
  // A project's own deep model (1.91.0): its provider is not listed, or is switched off or not set up.
  unknown_provider: 'ai.deepModel.unknownProvider',
  provider_unusable: 'ai.deepModel.providerUnusable',
  time_past: 'meetings.errors.time_past',
  // Planning (1.69.0).
  range_too_long: 'meetings.errors.range_too_long',
  holiday_year: 'meetings.errors.holiday_year',
  too_many_feeds: 'meetings.errors.too_many_feeds',
  step_ended: 'errors.stepEnded',
  screening_no_ai: 'knowledge.files.blocked.no_ai',
  screening_archived: 'knowledge.files.blocked.archived',
  screening_ai_unavailable: 'knowledge.files.blocked.ai_unavailable',
  screening_budget: 'knowledge.files.blocked.budget',
  screening_daily_limit: 'knowledge.files.blocked.daily_limit',
  capture_no_ai: 'errors.captureNoAi',
  capture_sensitive: 'errors.captureSensitive',
  blocking_defects: 'errors.blockingDefects',
  production_url: 'errors.productionUrl',
  defect_file_kept_from_ai: 'errors.defectFileKeptFromAi',
  policy_floor: 'errors.policyFloor',
  workflow_not_offered: 'errors.workflowNotOffered',
  same_workflow: 'errors.sameWorkflow',
  no_workflow_left: 'errors.noWorkflowLeft',
  default_not_offered: 'errors.defaultNotOffered',
  unknown_workflow: 'errors.unknownWorkflow',
  owner_admin_only: 'errors.ownerAdminOnly',
  // Project bots (PR #152 review).
  admin_only: 'errors.adminOnly',
  bot_conversation_open: 'errors.botConversationOpen',
  changed_meanwhile: 'errors.changedMeanwhile',
  owner_role_required: 'errors.ownerRoleRequired',
  owner_not_independent: 'errors.ownerNotIndependent',
  no_infra_gate: 'errors.noInfraGate',
  // 1.120.0 (security review of #280, S2): a password job may still create yoda-ops on this server.
  bootstrap_running: 'errors.bootstrapRunning',
  // Re-check of #280, A3: the removal of yoda-ops is still running; restore and add again wait for it.
  remove_ops_running: 'errors.removeOpsRunning',
  override_not_independent: 'errors.overrideNotIndependent',
  dev_profile_url: 'errors.devProfileUrl',
  not_tests_failing: 'errors.notTestsFailing',
  send_back_limit: 'errors.sendBackLimit',
  branch_not_owned: 'errors.branchNotOwned',
  update_running: 'errors.updateRunning',
  not_a_send_back_step: 'errors.notASendBackStep',
  // 1.47.0: importing a branch or merge request (422 `import_refused` names the first problem).
  repo_not_linked: 'branchImport.problem.repo_not_linked',
  fork: 'branchImport.problem.fork',
  default_branch: 'branchImport.problem.default_branch',
  protected_branch: 'branchImport.problem.protected_branch',
  release_branch: 'branchImport.problem.release_branch',
  linked_elsewhere: 'branchImport.problem.linked_elsewhere',
  branch_missing: 'branchImport.problem.branch_missing',
  mr_not_open: 'branchImport.problem.mr_not_open',
  head_moved: 'branchImport.headMoved',
  already_imported: 'branchImport.alreadyImported',
  not_imported: 'branchImport.notImported',
  not_a_start_step: 'branchImport.notAStartStep',
  no_code_step: 'branchImport.noCodeStep',
  imported_branch: 'branchImport.repoLocked',
  waiver_needs_pm: 'branchImport.waiverNeedsPm',
  waive_reason_required: 'branchImport.waiveReasonRequired',
  // 1.53.0: development phases.
  dev_started: 'errors.phase.dev_started',
  phase_started: 'errors.phase.phase_started',
  phases_started: 'errors.phase.phases_started',
  reason_required: 'errors.phase.reason_required',
  step_passed: 'errors.phase.step_passed',
  flag_required: 'errors.phase.flag_required',
  phase_finished: 'errors.phase.phase_finished',
  phase_item: 'errors.phase.phase_item',
  defect_item: 'errors.phase.defect_item',
  ships_alone_on_shared: 'errors.phase.ships_alone_on_shared',
  // 1.67.0: work across repositories.
  phase_repo_required: 'errors.repos.phase_repo_required',
  repo_not_covered: 'errors.repos.repo_not_covered',
  unknown_repo: 'errors.repos.unknown_repo',
  repos_pending: 'errors.repos.repos_pending',
  // 1.117.11: a file or result reached the draft after the page last showed it.
  draft_changed: 'errors.draftChanged',
  repo_has_mr: 'errors.repos.repo_has_mr',
  code_step_passed: 'errors.repos.code_step_passed',
  // 1.80.0: supervised approvals.
  already_decided: 'toolApprovals.errors.already_decided',
  approval_closed: 'toolApprovals.errors.approval_closed',
  always_not_allowed: 'toolApprovals.errors.always_not_allowed',
  not_parked: 'toolApprovals.errors.not_parked',
  // 1.79.0: the order of work across repositories.
  repo_not_planned: 'errors.repos.repo_not_planned',
  repos_waiting: 'errors.repos.repos_waiting',
  unknown_after: 'errors.repos.unknown_after',
  after_cycle: 'errors.repos.after_cycle',
  repo_changed: 'errors.repos.repo_changed',
  // The phase coordinator (phase A).
  coordinator_not_on: 'coordinator.errors.notOn',
  already_paused: 'coordinator.errors.alreadyPaused',
  not_paused: 'coordinator.errors.notPaused',
  above_department_limit: 'coordinator.errors.aboveDepartment',
  // The phase coordinator (phase B): holds and questions.
  phase_on_hold: 'coordinator.errors.phaseOnHold',
  bad_choice: 'coordinator.errors.badChoice',
  question_closed: 'coordinator.errors.questionClosed',
  question_moot: 'coordinator.errors.questionMoot',
  gate_not_held: 'coordinator.errors.gateNotHeld',
  extra_round_used: 'coordinator.errors.extraRoundUsed',
  planners_only: 'coordinator.errors.plannersOnly',
  replan_limit: 'coordinator.errors.replanLimit',
  already_held: 'coordinator.errors.alreadyHeld',
  not_held: 'coordinator.errors.notHeld',
  phase_not_open: 'coordinator.errors.phaseNotOpen',
  no_pm: 'coordinator.errors.noPm',
  coordinator_stopped: 'coordinator.errors.stopped',
  phase_taken_over: 'coordinator.errors.phaseTakenOver',
  not_taken_over: 'coordinator.errors.notTakenOver',
  not_member: 'coordinator.errors.notMember',
  // Request triage (phase A).
  triage_required: 'inbox.errors.triageRequired',
  no_requester: 'inbox.errors.noRequester',
  defer_date: 'inbox.errors.deferDate',
  other_project: 'inbox.errors.otherProject',
  // Request triage phase C (1.113.0).
  other_inbox: 'inbox.errors.otherInbox',
  duplicate_ids: 'inbox.errors.duplicateIds',
  primary_decided: 'inbox.errors.primaryDecided',
  part_decided: 'inbox.errors.partDecided',
  cross_project: 'inbox.errors.crossProject',
  already_there: 'inbox.errors.alreadyThere',
  not_triager: 'inbox.errors.notTriager',
  no_repeat_step: 'inbox.errors.noRepeatStep',
  no_ai: 'inbox.errors.noAi',
  ai_unavailable: 'inbox.errors.aiUnavailable',
  triage_off: 'inbox.errors.triageOff',
  too_many_views: 'inbox.errors.tooManyViews',
  part_moved: 'inbox.errors.partMoved',
  no_ai_source: 'inbox.errors.noAiSource',
  item_closed: 'inbox.errors.itemClosed',
  thai_id: 'inbox.errors.thaiId',
  project_archived: 'errors.projectArchived',
  shared_space_not_archivable: 'errors.sharedSpaceNotArchivable',
  // 1.94.0: the requester's answer page (questions sent from the requirements workspace).
  ask_closed: 'askPage.errors.closed',
  no_answers: 'askPage.errors.noAnswers',
  // 1.117.7: taking back the latest prompt in the assistant chat.
  nothing_to_undo: 'chat.undo.error.nothingToUndo',
  not_latest: 'chat.undo.error.notLatest',
  not_your_turn: 'chat.undo.error.notYours',
  has_side_effects: 'chat.undo.error.sideEffects',
}

export function errorKey(e: unknown): string {
  const err = e as {
    statusCode?: number
    status?: number
    response?: { status?: number }
    data?: { error?: string; reason?: string }
  }
  const reason = err?.data?.reason
  if (reason && REASONS[reason]) return REASONS[reason]
  const code = err?.data?.error
  if (code && CODES[code]) return CODES[code]
  const status = err?.statusCode ?? err?.status ?? err?.response?.status
  if (status === 403) return 'errors.forbidden'
  if (status === 404) return 'errors.notFound'
  return 'errors.generic'
}

/** Named values an error message needs (the policy tags a workflow lacks), translated with `t`. */
export function errorParams(e: unknown, t: (key: string) => string): Record<string, string> {
  const data = (e as { data?: { missing?: unknown; repos?: unknown; items?: unknown } })?.data
  const missing = data?.missing
  // 1.109.0: the two work items a dependency circle would join (dependency_cycle).
  const items = Array.isArray(data?.items) ? data.items.map(String) : null
  // 1.67.0: the repositories still waiting (repos_pending, repo_not_covered).
  const repos = data?.repos
  return {
    tags: Array.isArray(missing) ? missing.map(m => t(`policyTag.${String(m)}`)).join(', ') : '',
    ...(Array.isArray(repos) ? { repos: repos.map(String).join(', ') } : {}),
    ...(items ? { a: items[0] ?? '', b: items[1] ?? '' } : {}),
  }
}
