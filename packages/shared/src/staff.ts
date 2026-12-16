import { z } from 'zod'
import { IsoDate } from './work.js'

/**
 * บุคลากรและสมรรถนะ / Staff & competency, phase 1: the staff directory (docs/design/staff-management-proposal.md
 * §6.1, §7). HR data is personal data: who may see what is decided on the server (§7.1); these are the shapes.
 */

const uuid = z.string().uuid()

/** An employee ID as the organisation writes it: a string (leading zeros kept), letters, digits and `._-`. */
export const EmployeeId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,32}$/, 'employee ID: 1–32 letters, digits, ".", "_" or "-"')
export type EmployeeId = z.infer<typeof EmployeeId>

export const Employment = z.enum(['active', 'left'])
export type Employment = z.infer<typeof Employment>

/** How a staff record arrived: by hand, from a CSV import, or linked from the directory claim. */
export const StaffSource = z.enum(['manual', 'import', 'directory'])
export type StaffSource = z.infer<typeof StaffSource>

/**
 * HR grants (§7.1, D4). `hr_admin` manages the directory, `hr_viewer` reads it. `committee` arrives with career
 * tracks in phase 2. A Yoda administrator holds none of them by being administrator.
 */
export const HrGrantKind = z.enum(['hr_admin', 'hr_viewer', 'committee'])
export type HrGrantKind = z.infer<typeof HrGrantKind>
/** The grants HR admins hand out; `committee` (phase 5) carries a scope: the career-track group it reviews. */
export const HR_GRANTABLE = ['hr_admin', 'hr_viewer', 'committee'] as const satisfies readonly HrGrantKind[]
export const HrGrantable = z.enum(HR_GRANTABLE)
export type HrGrantable = z.infer<typeof HrGrantable>

/** What hr_audit records (§6.1): every write, and every read of another person's HR data. */
export const HrAuditAction = z.enum([
  'view',
  'view_list',
  'export',
  'create',
  'update',
  'link',
  'unlink',
  'line_add',
  'line_end',
  'line_revoke',
  'link_hold',
  'link_reject',
  'claim_links_hold',
  'claim_links_resume',
  'grant',
  'revoke',
  'unit_create',
  'unit_update',
  'import',
  'module',
  // phase 2: the catalogue, the skill registry, cycles and releases (competency.ts)
  'catalogue_create',
  'catalogue_update',
  'catalogue_import',
  'rubric_approve',
  'rubric_retire',
  'policy_create',
  'skill_create',
  'skill_revise',
  'skill_approve',
  'skill_obsolete',
  'skill_cancel',
  'skill_merge',
  'skill_reopen',
  'skill_ai',
  'cycle_create',
  'cycle_update',
  'timeline_publish',
  'release_freeze',
  'ai_settings',
  // phase 3: planning, expectations, goals, IDPs, certifications and the cut-over import (planning.ts)
  'plan_update',
  'plan_submit',
  'plan_approve',
  'plan_return',
  'plan_reset',
  'plan_reopen',
  'expectation_set',
  'goal_set',
  'idp_update',
  'idp_comment',
  'idp_ai',
  'cert_create',
  'cert_verify',
  'cert_reverify',
  'cutover_import',
  // phase 4: portfolios and evidence (portfolio.ts)
  'portfolio_open',
  'portfolio_update',
  'evidence_add',
  'evidence_update',
  'evidence_remove',
  'evidence_link',
  'evidence_unlink',
  'evidence_ai',
  'evidence_purge',
  'evidence_purge_notice',
  'evidence_refused',
  // phase 5: assessment, exams, publication, rollover (assessment.ts)
  'application_submit',
  'application_withdraw',
  'application_review',
  'application_score',
  'exam_group',
  'exam_config',
  'exam_session',
  'exam_assign',
  'exam_score',
  'exam_finalize',
  'result_publish',
  'result_correct',
  'rollover',
])
export type HrAuditAction = z.infer<typeof HrAuditAction>

/** Text fields are short and plain (they go into CSV, never HTML). */
const Name = z.string().trim().min(1).max(200)
const ShortText = z.string().trim().max(200)
const Reason = z.string().trim().max(500)

export const OrgUnit = z.object({
  id: uuid,
  parentId: uuid.nullable(),
  code: z.string(),
  nameTh: z.string(),
  nameEn: z.string(),
  activeTo: IsoDate.nullable(),
})
export type OrgUnit = z.infer<typeof OrgUnit>

export const UnitCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,32}$/, 'unit code: 1–32 letters, digits, ".", "_" or "-"')

export const OrgUnitInput = z.object({
  code: UnitCode,
  nameTh: Name,
  nameEn: ShortText.default(''),
  parentId: uuid.nullable().default(null),
})
export type OrgUnitInput = z.infer<typeof OrgUnitInput>

export const OrgUnitPatch = z.object({
  nameTh: Name.optional(),
  nameEn: ShortText.optional(),
  parentId: uuid.nullable().optional(),
  /** Closing a unit (no longer offered for new records); null reopens it. */
  activeTo: IsoDate.nullable().optional(),
})
export type OrgUnitPatch = z.infer<typeof OrgUnitPatch>

/** A person as a line names them: the staff record and, when linked, the Yoda account's display name. */
export const StaffRef = z.object({
  staffId: uuid,
  personId: uuid.nullable(),
  name: z.string(),
  employeeId: z.string(),
})
export type StaffRef = z.infer<typeof StaffRef>

export const ReportingLine = z.object({
  id: uuid,
  staff: StaffRef,
  supervisor: StaffRef,
  validFrom: IsoDate,
  validTo: IsoDate.nullable(),
  revokedAt: z.string().nullable(),
  reason: z.string(),
  /** Valid today and not revoked. */
  current: z.boolean(),
})
export type ReportingLine = z.infer<typeof ReportingLine>

export const HrGrant = z.object({
  id: uuid,
  personId: uuid,
  personName: z.string(),
  grant: HrGrantKind,
  scope: z.string().nullable(),
  grantedBy: z.string().nullable(),
  grantedAt: z.string(),
})
export type HrGrant = z.infer<typeof HrGrant>

/**
 * How the linked account got linked (M2): `claim` by the directory's `employee_id` claim at sign-in (shown in the
 * directory, HR admins are told), `hr` by an HR admin (or approved by one), `import` by a CSV username.
 */
export const StaffLinkSource = z.enum(['claim', 'hr', 'import'])
export type StaffLinkSource = z.infer<typeof StaffLinkSource>

/** An account that signed in with this record's employee ID while the record leads people: waits for an HR admin. */
export const PendingLink = z.object({ personId: uuid, name: z.string(), username: z.string() })
export type PendingLink = z.infer<typeof PendingLink>

/** One staff record as an HR reader (or the person, or their supervisor) sees it. */
export const StaffProfile = z.object({
  id: uuid,
  personId: uuid.nullable(),
  /** The Yoda account's display name when linked, else the name the record was created with. */
  name: z.string(),
  /** The Keycloak username when linked. */
  username: z.string().nullable(),
  employeeId: z.string(),
  position: z.string(),
  unit: OrgUnit.nullable(),
  employment: Employment,
  leftOn: IsoDate.nullable(),
  source: StaffSource,
  /** How the linked account got linked (null: unlinked). */
  linkSource: StaffLinkSource.nullable(),
  /** A claim link held for an HR admin's approval (the record has direct reports), else null. */
  pendingLink: PendingLink.nullable(),
  /** The current direct supervisor (today's line), if any. */
  supervisor: StaffRef.nullable(),
  supervisorSince: IsoDate.nullable(),
  /** The person's HR grants (empty when unlinked). */
  grants: z.array(HrGrantKind),
  version: z.number().int(),
})
export type StaffProfile = z.infer<typeof StaffProfile>

export const StaffDetail = StaffProfile.extend({
  /** Every line where the person is the staff member, newest first. */
  lines: z.array(ReportingLine),
})
export type StaffDetail = z.infer<typeof StaffDetail>

export const StaffInput = z.object({
  employeeId: EmployeeId,
  name: Name,
  position: ShortText.default(''),
  unitId: uuid.nullable().default(null),
  /** Link to a signed-in Yoda account (enrolment, D18). */
  personId: uuid.nullable().default(null),
  reason: Reason.default(''),
})
export type StaffInput = z.infer<typeof StaffInput>

export const StaffPatch = z.object({
  /** The version read; a stale one answers 409 version_conflict. */
  version: z.number().int(),
  employeeId: EmployeeId.optional(),
  name: Name.optional(),
  position: ShortText.optional(),
  unitId: uuid.nullable().optional(),
  employment: Employment.optional(),
  leftOn: IsoDate.nullable().optional(),
  personId: uuid.nullable().optional(),
  reason: Reason.default(''),
})
export type StaffPatch = z.infer<typeof StaffPatch>

/** Set (or clear) the direct supervisor from a date: today's line ends the day before (§6.1). */
export const SupervisorChange = z.object({
  supervisorId: uuid.nullable(),
  validFrom: IsoDate,
  reason: Reason.default(''),
})
export type SupervisorChange = z.infer<typeof SupervisorChange>

export const LineRevoke = z.object({ reason: z.string().trim().min(1).max(500) })

/** An HR admin's answer to a held claim link: approve links the account, reject drops the claim. */
export const PendingLinkDecision = z.object({ approve: z.boolean(), version: z.number().int(), reason: Reason.default('') })
export type PendingLinkDecision = z.infer<typeof PendingLinkDecision>

export const GrantInput = z
  .object({
    personId: uuid,
    grant: HrGrantable,
    /** A committee grant's career-track group (career_tracks.group_code): required for `committee`, none otherwise. */
    scope: z.string().trim().min(1).max(64).nullable().default(null),
    reason: Reason.default(''),
  })
  .refine((g) => (g.grant === 'committee') === (g.scope !== null), { message: 'a committee grant needs a track group; other grants take none', path: ['scope'] })
export type GrantInput = z.infer<typeof GrantInput>

/** A signed-in staff member with no staff record yet (enrolment, D18). */
export const UnlinkedPerson = z.object({ personId: uuid, name: z.string(), username: z.string(), lastSeenAt: z.string() })
export type UnlinkedPerson = z.infer<typeof UnlinkedPerson>

export const HrAuditEntry = z.object({
  id: uuid,
  actorName: z.string().nullable(),
  subjectName: z.string().nullable(),
  /** A list read or export names its records in one row: how many. */
  subjectCount: z.number().int(),
  action: HrAuditAction,
  objectKind: z.string(),
  reason: z.string(),
  before: z.record(z.string(), z.unknown()).nullable(),
  after: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
})
export type HrAuditEntry = z.infer<typeof HrAuditEntry>

/** The person's own view of who read or changed their HR data (§7.2): no before/after values of other records. */
export const MyHrAuditEntry = z.object({
  id: uuid,
  actorName: z.string().nullable(),
  action: HrAuditAction,
  createdAt: z.string(),
})
export type MyHrAuditEntry = z.infer<typeof MyHrAuditEntry>

/**
 * GET /hr/me: what the shell needs (the menu) and the person's own record. `module` false: the module is off and
 * nothing else is set. `enrolled` false: the not-enrolled notice, with the HR admins to ask.
 */
export const HrMe = z.object({
  module: z.boolean(),
  enrolled: z.boolean(),
  profile: StaffProfile.nullable(),
  grants: z.array(HrGrantKind),
  /** Has at least one direct report today (ทีมของฉัน). */
  isSupervisor: z.boolean(),
  /** The HR admins' names, for the not-enrolled notice. */
  hrAdmins: z.array(z.string()),
  /** The career-track groups the person sits on the committee for (phase 5). */
  committeeGroups: z.array(z.string()).optional(),
})
export type HrMe = z.infer<typeof HrMe>

export const TeamMember = z.object({
  staffId: uuid,
  personId: uuid.nullable(),
  name: z.string(),
  employeeId: z.string(),
  position: z.string(),
  unit: z.string().nullable(),
  since: IsoDate,
})
export type TeamMember = z.infer<typeof TeamMember>

export const StaffModule = z.object({ enabled: z.boolean() })
export type StaffModule = z.infer<typeof StaffModule>

/**
 * GET /admin/staff-module (Yoda admins): the switch, and what the grants bootstrap needs (D4). While no HR admin is
 * active a Yoda admin may name the first one (themselves included); after that only HR admins grant.
 */
export const StaffModuleState = StaffModule.extend({
  hrAdminExists: z.boolean(),
  /** Realm problems the built-in Keycloak's last sync saw (`unmanaged_attributes_editable`, …). */
  keycloakWarnings: z.array(z.string()),
})
export type StaffModuleState = z.infer<typeof StaffModuleState>

/** The CSV columns, in order (import and export use the same file). */
export const STAFF_CSV_COLUMNS = [
  'employee_id',
  'display_name',
  'username',
  'position',
  'unit_code',
  'unit_name',
  'supervisor_employee_id',
  'supervisor_from',
  'employment',
  'left_on',
] as const
export type StaffCsvColumn = (typeof STAFF_CSV_COLUMNS)[number]

/** Most rows one import takes. */
export const STAFF_IMPORT_MAX_ROWS = 5000

export const StaffImportRequest = z.object({
  csv: z.string().max(2_000_000),
  /** true: check only, write nothing (the dialog's first step). */
  dryRun: z.boolean(),
  /** Repeating an applied import with the same id returns its first result (double submit). */
  commandId: uuid.optional(),
})
export type StaffImportRequest = z.infer<typeof StaffImportRequest>

export const StaffImportOutcome = z.enum(['create', 'update', 'unchanged', 'error'])
export type StaffImportOutcome = z.infer<typeof StaffImportOutcome>

export const StaffImportRow = z.object({
  /** The line in the file (the header is line 1). */
  line: z.number().int(),
  employeeId: z.string(),
  outcome: StaffImportOutcome,
  /** What changes, as `field: before → after` (Thai or English is the portal's job; these are field keys). */
  changes: z.array(z.object({ field: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
  /** Error codes (`duplicate`, `bad_employee_id`, `unknown_supervisor`, …) with the row's values they name. */
  errors: z.array(z.object({ code: z.string(), value: z.string().optional() })),
})
export type StaffImportRow = z.infer<typeof StaffImportRow>

export const StaffImportResult = z.object({
  dryRun: z.boolean(),
  applied: z.boolean(),
  counts: z.object({ create: z.number(), update: z.number(), unchanged: z.number(), error: z.number(), newUnits: z.number() }),
  /** Unit codes the import creates. */
  newUnits: z.array(z.string()),
  rows: z.array(StaffImportRow),
  /** A file-level problem (`empty`, `bad_header`, `too_many_rows`), else null. */
  fileError: z.string().nullable(),
})
export type StaffImportResult = z.infer<typeof StaffImportResult>
