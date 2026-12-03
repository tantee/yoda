import { changesCode, missingFloors, POLICY_FLOORS, REQUEST_TYPE_FLOORS, type PolicyTag, type WorkflowTemplateDef } from '@yoda/shared'

/**
 * Policy floors (workflow library D5, §10): which policy tags a request needs is decided by code from the request
 * itself (its type, its words and the project), never by the AI. A workflow that lacks a needed tag cannot be used
 * for the request, whoever chooses it; customization cannot remove a floor (validateTemplate checks the tags).
 */

/** Words that name patient-identifying data (Thai and English). */
const PATIENT_DATA = /(\bHN\b|เลขประจำตัวผู้ป่วย|เลขบัตรประชาชน|เลขบัตรประจำตัวประชาชน|ชื่อผู้ป่วย|ข้อมูลผู้ป่วย|ประวัติผู้ป่วย|ผลแล็บ|ผลตรวจ|การวินิจฉัย|เวชระเบียน|รายชื่อผู้ป่วย|patient|diagnos|\bICD\b|medical record)/i
/**
 * Phrases that ask for data to leave the system (an extract, an export, a list): requests, not a bug in a report
 * screen ("รายงานผู้ป่วยแสดงผลผิด" is not one).
 */
const DATA_ASK = /(ขอข้อมูล|ดึงข้อมูล|ขอรายชื่อ|ขอรายงาน|ส่งออกข้อมูล|ขอไฟล์|ขอ\s*excel|export (the |a |all )?(data|list|records)|extract|data request|pull (the )?data|list of patients)/i
/** A change to production itself: deploying, releasing, going live. */
const PRODUCTION_CHANGE = /(ขึ้นระบบจริง|นำขึ้น(ระบบ)?จริง|deploy (to |on )?prod|release to prod|go[- ]live|production deploy)/i
/** Administrator-level access. */
const ADMIN_ACCESS = /(สิทธิ์ผู้ดูแล|ผู้ดูแลระบบ|admin(istrator)? (access|rights|role)|superuser|\broot\b)/i
const ACCESS_ASK = /(ขอสิทธิ์|สิทธิ์การใช้งาน|บัญชีผู้ใช้|access|account|permission)/i

export type FloorInput = {
  /** The intake request type, when one is known. */
  type?: string | null
  /** The request's words (title, description, answers). */
  text: string
  /** Read the request's words for signals (off for trusted sources that only carry a type: Yoda Tester, issue import). */
  signals?: boolean
}

/**
 * Policy tags the request needs, whatever workflow serves it (the project's `clinical` is checked per workflow).
 * `typeFloors`: the floors per request type in force (the department's on top of the built-in ones, ProjectWorkflows).
 */
export function requiredTags(input: FloorInput, typeFloors: Record<string, readonly PolicyTag[]> = REQUEST_TYPE_FLOORS): PolicyTag[] {
  const out = new Set<PolicyTag>(input.type ? (typeFloors[input.type] ?? []) : [])
  if (input.signals !== false) {
    const text = input.text
    if (PATIENT_DATA.test(text) && DATA_ASK.test(text)) out.add('patient-data')
    if (PRODUCTION_CHANGE.test(text)) out.add('production')
    if (ADMIN_ACCESS.test(text) && ACCESS_ASK.test(text)) out.add('access')
  }
  return [...out].sort()
}

/** Tags `def` lacks for a request needing `required`, in a project that is (or is not) clinical. */
export function floorGaps(def: WorkflowTemplateDef, required: readonly PolicyTag[], clinical: boolean): PolicyTag[] {
  const need = new Set(required)
  if (clinical && changesCode(def)) need.add('clinical')
  // Run-time check, not only the tag: a version whose approvals no longer hold the floor where it must (the
  // definition is checked again here, whatever was published) never serves a request needing it.
  return [...new Set([...missingFloors(def, [...need].sort()), ...[...need].filter((t) => !POLICY_FLOORS[t].check(def))])].sort()
}

/** Thai names of the tags, for refusals and proposals. */
export const POLICY_TAG_TH: Record<PolicyTag, string> = {
  clinical: 'ระบบที่ใช้ดูแลผู้ป่วย',
  'patient-data': 'ข้อมูลผู้ป่วย',
  production: 'ระบบจริง',
  access: 'สิทธิ์การใช้งาน',
}
