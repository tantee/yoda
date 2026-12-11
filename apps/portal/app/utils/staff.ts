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
}
const HR_CODES: Record<string, string> = {
  version_conflict: 'staff.err.versionConflict',
  last_admin: 'staff.err.lastHrAdmin',
  not_staff: 'staff.err.notStaff',
  self_grant: 'staff.err.selfGrant',
  bootstrap_hr_admin_only: 'staff.err.bootstrapOnly',
  command_mismatch: 'staff.err.commandMismatch',
}

export function hrErrorKey(e: unknown): string {
  const data = (e as { data?: { error?: string; reason?: string } })?.data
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
