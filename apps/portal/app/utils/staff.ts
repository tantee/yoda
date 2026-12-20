import type { HrAuditAction, StaffImportResult, StaffProfile } from '@yoda/shared'
import { errorKey } from '~/utils/errors'

/**
 * บุคลากร (staff directory, phase 1): pure helpers for the pages. Who may see what is decided by the server
 * (docs/design/staff-management-proposal.md §7.1); these only shape what it returned.
 */

export type EmploymentFilter = 'active' | 'left' | 'all'

const collator = new Intl.Collator('th')

/** The directory as listed: by name (Thai order), filtered by unit and employment, searched by name, ID, username or position. */
export function staffRows(list: StaffProfile[], q: string, unitId: string | null, employment: EmploymentFilter): StaffProfile[] {
  const needle = q.trim().toLowerCase()
  return list
    .filter(p => employment === 'all' || p.employment === employment)
    .filter(p => !unitId || p.unit?.id === unitId)
    .filter(p => !needle || [p.name, p.employeeId, p.username ?? '', p.position].some(s => s.toLowerCase().includes(needle)))
    .sort((a, b) => collator.compare(a.name, b.name))
}

/** Server reasons of the HR routes, each with its own message. */
const HR_REASONS: Record<string, string> = {
  employee_id_taken: 'staff.err.employeeIdTaken',
  person_linked: 'staff.err.personLinked',
  line_overlap: 'staff.err.lineOverlap',
  line_cycle: 'staff.err.lineCycle',
  line_self: 'staff.err.lineSelf',
  supervisor_left: 'staff.err.supervisorLeft',
  staff_left: 'staff.err.staffLeft',
  left_on_required: 'staff.err.leftOnRequired',
  unit_cycle: 'staff.err.unitCycle',
  unit_code_taken: 'staff.err.unitCodeTaken',
  unknown_unit: 'staff.err.unknownUnit',
  revoked: 'staff.err.revoked',
  no_pending_link: 'staff.err.noPendingLink',
  record_linked: 'staff.err.recordLinked',
  // phase 2: catalogue, skills, cycles, HR AI
  window_closed: 'staff.err.windowClosed',
  own_draft: 'staff.err.ownDraft',
  no_draft: 'staff.err.noDraft',
  skill_closed: 'staff.err.skillClosed',
  no_change: 'staff.err.noChange',
  merge_target: 'staff.err.mergeTarget',
  bad_ai_receipt: 'staff.err.badAiReceipt',
  unknown_competency: 'staff.err.unknownCompetency',
  code_taken: 'staff.err.codeTaken',
  rubric_not_draft: 'staff.err.rubricNotDraft',
  rubric_not_approved: 'staff.err.rubricNotApproved',
  unknown_policy: 'staff.err.unknownPolicy',
  unknown_rubric: 'staff.err.unknownRubric',
  certification_before_assessment: 'staff.err.certBeforeAssessment',
  bad_move: 'staff.err.badMove',
  reason_required: 'staff.err.reasonRequired',
  cycle_closed: 'staff.err.cycleClosed',
  cycle_archived: 'staff.err.cycleClosed',
  cycle_not_published: 'staff.err.cycleNotPublished',
  already_frozen: 'staff.err.alreadyFrozen',
  hr_ai_off: 'staff.skills.aiBlock.off',
  hr_ai_not_configured: 'staff.skills.aiBlock.not_configured',
  hr_ai_self_hosted_only: 'staff.skills.aiBlock.self_hosted_only',
  hr_ai_public_host: 'staff.skills.aiBlock.public_host',
  hr_ai_cloud_model: 'staff.skills.aiBlock.cloud_model',
  cancel_not_own: 'staff.err.cancelNotOwn',
  not_cancelled: 'staff.err.notCancelled',
  // phase 3: team plans, expectations, IDPs, certifications
  plan_incomplete: 'staff.err.planIncomplete',
  plan_submitted: 'staff.err.planSubmitted',
  plan_approved: 'staff.err.planApproved',
  plan_not_submitted: 'staff.err.planNotSubmitted',
  plan_not_approved: 'staff.err.planNotApproved',
  no_team: 'staff.err.noTeam',
  not_in_team: 'staff.err.notInTeam',
  skill_not_approved: 'staff.err.skillNotApproved',
  skill_not_linked: 'staff.err.skillNotLinked',
  above_track_max: 'staff.err.aboveTrackMax',
  no_supervisor: 'staff.err.noSupervisor',
  already_verified: 'staff.err.alreadyVerified',
  bad_dates: 'staff.err.badDates',
  reason_too_short: 'staff.err.reasonTooShort',
  recorded_by_person: 'staff.err.recordedByPerson',
  not_needed: 'staff.err.reverifyNotNeeded',
  // phase 4: portfolios and evidence
  cutoff_passed: 'staff.err.cutoffPassed',
  portfolio_closed: 'staff.err.portfolioClosed',
  not_in_checklist: 'staff.err.notInChecklist',
  not_suggested: 'staff.err.notSuggested',
  already_added: 'staff.err.alreadyAdded',
  file_no_ai: 'staff.portfolio.aiBlock.file_no_ai',
  portfolio_no_ai: 'staff.portfolio.aiBlock.portfolio_no_ai',
  project_no_ai: 'staff.portfolio.aiBlock.project_no_ai',
  not_readable: 'staff.portfolio.aiBlock.not_readable',
  removed: 'staff.portfolio.aiBlock.removed',
  purged: 'staff.portfolio.purged',
  not_visible: 'staff.portfolio.notVisible',
  // phase 5: assessment, exams, publication, rollover
  already_submitted: 'staff.err.alreadySubmitted',
  already_reviewed: 'staff.err.alreadyReviewed',
  not_awaiting_supervisor: 'staff.err.notAwaitingSupervisor',
  not_in_committee_review: 'staff.err.notInCommitteeReview',
  manual_scores_pending: 'staff.err.manualScoresPending',
  weights_not_100: 'staff.err.weightsNot100',
  no_pass_rule: 'staff.err.noPassRule',
  meeting_not_held: 'staff.err.meetingNotHeld',
  meeting_of_another_cycle: 'staff.err.meetingOfAnotherCycle',
  meeting_before_applications: 'staff.err.meetingBeforeApplications',
  too_many_decimals: 'staff.err.tooManyDecimals',
  not_publishable: 'staff.err.notPublishable',
  unpublished_applications: 'staff.err.unpublishedApplications',
  already_rolled_over: 'staff.err.alreadyRolledOver',
  exam_closed: 'staff.err.examClosed',
  scores_missing: 'staff.err.scoresMissing',
  unknown_track_group: 'staff.err.unknownTrackGroup',
  not_document_passed: 'staff.err.notDocumentPassed',
  above_max_score: 'staff.err.aboveMaxScore',
  not_a_later_cycle: 'staff.err.notALaterCycle',
}
const HR_CODES: Record<string, string> = {
  version_conflict: 'staff.err.versionConflict',
  last_admin: 'staff.err.lastHrAdmin',
  not_staff: 'staff.err.notStaff',
  self_grant: 'staff.err.selfGrant',
  bootstrap_hr_admin_only: 'staff.err.bootstrapOnly',
  command_mismatch: 'staff.err.commandMismatch',
  import_refused: 'staff.err.importRefused',
  self_certification: 'staff.err.selfCertification',
  four_eyes: 'staff.err.fourEyes',
  self_link: 'staff.err.selfLink',
  own_application: 'staff.err.ownApplication',
}

export function hrErrorKey(e: unknown): string {
  const data = (e as { data?: { error?: string; reason?: string } })?.data
  // 1.105.0 re-review 2, N1: an administrator set this sign-in within 7 days.
  if (data?.reason === 'credential_cooling') return 'staff.err.credentialCooling'
  if (data?.error && HR_CODES[data.error]) return HR_CODES[data.error]!
  if (data?.reason && HR_REASONS[data.reason]) return HR_REASONS[data.reason]!
  return errorKey(e)
}

/** The i18n key of an audit action ("ดูข้อมูล", "ส่งออก", ...). */
export const auditActionKey = (a: HrAuditAction): string => `staff.audit.action.${a}`

/** Whether a dry run may be applied: a readable file with no error row and something to write. */
export function importApplicable(r: StaffImportResult | null): boolean {
  return !!r && r.dryRun && !r.fileError && r.counts.error === 0 && r.counts.create + r.counts.update > 0
}

/** The rows a dry run shows first: errors, then the changes; unchanged rows are only counted. */
export function importRowsToShow(r: StaffImportResult): StaffImportResult['rows'] {
  const rank = { error: 0, create: 1, update: 2, unchanged: 3 } as const
  return r.rows.filter(x => x.outcome !== 'unchanged').sort((a, b) => rank[a.outcome] - rank[b.outcome] || a.line - b.line)
}

/** A file name with today's date, e.g. staff-directory-2026-12-11.csv. */
export const datedFileName = (base: string, ext: string, today: string): string => `${base}-${today}.${ext}`
