import {
  EmployeeId,
  IsoDate,
  STAFF_CSV_COLUMNS,
  STAFF_IMPORT_MAX_ROWS,
  UnitCode,
  type StaffCsvColumn,
  type StaffImportResult,
  type StaffImportRow,
  type Me,
  type StaffProfile,
} from '@yoda/shared'
import { createHash } from 'node:crypto'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { HttpError } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { hrAudit, hrGrants, orgUnits, people, reportingLines, staffProfiles } from '../db/schema.js'
import { toCsv } from '../timesheet/export.js'
import type { WorkCtx } from '../work/context.js'
import { audit, auditFields, auditReads, certifiedPairs, linkSet, lockDirectory, onLeaving, profilesOut, setSupervisor, today } from './service.js'

/**
 * The directory as CSV (§11 phase 1): one file format for export and import, so HR can export, edit in a
 * spreadsheet and import again. The import checks first (dry-run) and writes all rows or none. An empty cell leaves
 * the field as it is; a new record needs `employee_id` and `display_name`.
 */

// ---- parsing ----

/** RFC 4180 rows (quoted cells, doubled quotes, CRLF or LF); a leading BOM is dropped. */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += c
    } else if (c === '"' && cell === '') quoted = true
    else if (c === ',') {
      row.push(cell)
      cell = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += c
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

/** Export protects formula-like cells with a leading `'`; the import takes it off again. */
const unprotect = (v: string) => (/^'[\s 　]*[=+\-@＝＋－＠\t\r]/.test(v) ? v.slice(1) : v).trim()

// ---- export ----

export function exportCsv(rows: StaffProfile[]): string {
  return toCsv({
    header: [...STAFF_CSV_COLUMNS],
    rows: rows.map((p) => [
      p.employeeId,
      p.name,
      p.username ?? '',
      p.position,
      p.unit?.code ?? '',
      p.unit?.nameTh ?? '',
      p.supervisor?.employeeId ?? '',
      p.supervisorSince ?? '',
      p.employment,
      p.leftOn ?? '',
    ]),
  })
}

// ---- import ----

type Parsed = { line: number; v: Partial<Record<StaffCsvColumn, string>> }
type Plan = {
  result: StaffImportResult
  /** Rows to write, in file order (errors excluded). */
  writes: { row: Parsed; existingId: string | null; personId: string | null | undefined; supervisor: string | null | undefined }[]
  units: { code: string; nameTh: string }[]
  /** Existing records whose current values the result shows (a dry run's read, audited). */
  shown: { id: string; personId: string | null; displayName: string }[]
}

const emptyResult = (dryRun: boolean, fileError: string | null): StaffImportResult => ({
  dryRun,
  applied: false,
  counts: { create: 0, update: 0, unchanged: 0, error: 0, newUnits: 0 },
  newUnits: [],
  rows: [],
  fileError,
})

/** Checks a file against the directory as it is now; writes nothing. */
async function plan(tx: Tx, csv: string, dryRun: boolean, actorId: string): Promise<Plan> {
  const table = parseCsv(csv)
  if (!table.length) return { result: emptyResult(dryRun, 'empty'), writes: [], units: [], shown: [] }
  const header = table[0]!.map((h) => h.trim().toLowerCase())
  const known = new Set<string>(STAFF_CSV_COLUMNS)
  if (!header.includes('employee_id') || header.some((h) => !known.has(h)) || new Set(header).size !== header.length) {
    return { result: emptyResult(dryRun, 'bad_header'), writes: [], units: [], shown: [] }
  }
  if (table.length - 1 > STAFF_IMPORT_MAX_ROWS) return { result: emptyResult(dryRun, 'too_many_rows'), writes: [], units: [], shown: [] }
  const parsed: Parsed[] = table.slice(1).map((cells, i) => ({
    line: i + 2,
    v: Object.fromEntries(header.map((h, j) => [h, unprotect(cells[j] ?? '')]).filter(([, x]) => x !== '')) as Parsed['v'],
  }))

  const existing = await tx.select().from(staffProfiles)
  const byEmp = new Map(existing.map((p) => [p.employeeId, p]))
  const outs = new Map((await profilesOut(tx, existing)).map((p) => [p.id, p]))
  const units = await tx.select().from(orgUnits)
  const unitByCode = new Map(units.map((u) => [u.code, u]))
  const usernames = [...new Set(parsed.map((p) => p.v.username).filter((x): x is string => !!x))]
  const accounts = usernames.length ? await tx.select().from(people).where(inArray(people.username, usernames)) : []
  const accountByName = new Map(accounts.map((a) => [a.username, a]))
  const fileEmp = new Map<string, number>()
  for (const p of parsed) if (p.v.employee_id) fileEmp.set(p.v.employee_id, (fileEmp.get(p.v.employee_id) ?? 0) + 1)
  const newUnits = new Map<string, string>()
  const linkedInFile = new Map<string, string>()
  const result = emptyResult(dryRun, null)
  const date = today()
  type Checked = { p: Parsed; emp: string; cur: (typeof existing)[number] | null; errors: StaffImportRow['errors']; changes: StaffImportRow['changes']; personId: string | null | undefined; supervisor: string | null | undefined }
  const checked: Checked[] = []
  // Every (account, record) pair a row would link, checked for certifications in one query (G2).
  const certified = await certifiedPairs(
    tx,
    parsed.flatMap((p) => {
      const acc = p.v.username ? accountByName.get(p.v.username) : undefined
      const cur = byEmp.get(p.v.employee_id ?? '')
      return acc && cur && cur.personId !== acc.id ? [{ personId: acc.id, staffId: cur.id }] : []
    }),
  )

  for (const p of parsed) {
    const v = p.v
    const emp = v.employee_id ?? ''
    const errors: StaffImportRow['errors'] = []
    const changes: StaffImportRow['changes'] = []
    if (!EmployeeId.safeParse(emp).success) errors.push({ code: 'bad_employee_id', value: emp })
    if ((fileEmp.get(emp) ?? 0) > 1) errors.push({ code: 'duplicate', value: emp })
    const cur = byEmp.get(emp) ?? null
    const out = cur ? outs.get(cur.id)! : null
    if (!cur && !v.display_name) errors.push({ code: 'name_required' })
    if (v.display_name && v.display_name.length > 200) errors.push({ code: 'too_long', value: 'display_name' })
    if (v.position && v.position.length > 200) errors.push({ code: 'too_long', value: 'position' })

    // The Yoda account to link (by username); one account, one record.
    let personId: string | null | undefined
    if (v.username) {
      const acc = accountByName.get(v.username)
      if (!acc) errors.push({ code: 'unknown_username', value: v.username })
      else if (!(acc.isAdmin || (acc.staffOverride ?? acc.lastSeenStaff))) errors.push({ code: 'not_staff', value: v.username })
      else {
        const holder = existing.find((x) => x.personId === acc.id)
        const fileHolder = linkedInFile.get(acc.id)
        if ((holder && holder.employeeId !== emp) || (fileHolder && fileHolder !== emp)) errors.push({ code: 'username_taken', value: v.username })
        else if (cur?.personId && cur.personId !== acc.id) errors.push({ code: 'record_linked', value: v.username })
        // Nobody links a record to themselves; a record with their certification is linked by hand, with a reason (G1).
        else if (cur?.personId !== acc.id && acc.id === actorId) errors.push({ code: 'self_link', value: v.username })
        else if (cur && cur.personId !== acc.id && certified.has(`${acc.id}:${cur.id}`)) errors.push({ code: 'recorded_by_person', value: v.username })
        else {
          linkedInFile.set(acc.id, emp)
          if (cur?.personId !== acc.id) {
            personId = acc.id
            changes.push({ field: 'username', before: out?.username ?? null, after: v.username })
          }
        }
      }
    }

    // Unit by code; a new code with a name makes a new unit.
    let unitCode: string | undefined
    if (v.unit_code) {
      if (!UnitCode.safeParse(v.unit_code).success) errors.push({ code: 'bad_unit_code', value: v.unit_code })
      else if (!unitByCode.has(v.unit_code)) {
        const name = v.unit_name ?? newUnits.get(v.unit_code)
        if (!name) errors.push({ code: 'unknown_unit', value: v.unit_code })
        else if (newUnits.has(v.unit_code) && v.unit_name && newUnits.get(v.unit_code) !== v.unit_name) errors.push({ code: 'unit_name_differs', value: v.unit_code })
        else {
          newUnits.set(v.unit_code, name)
          unitCode = v.unit_code
        }
      } else unitCode = v.unit_code
      if (unitCode && unitCode !== out?.unit?.code) changes.push({ field: 'unit', before: out?.unit?.code ?? null, after: unitCode })
    }

    // The export shows a linked account's own name; that name read back is no change.
    if (v.display_name && v.display_name !== cur?.displayName && v.display_name !== out?.name) changes.push({ field: 'name', before: cur?.displayName ?? null, after: v.display_name })
    if (v.position && v.position !== cur?.position) changes.push({ field: 'position', before: cur?.position || null, after: v.position })

    const employment = v.employment ?? (cur ? undefined : 'active')
    if (employment && employment !== 'active' && employment !== 'left') errors.push({ code: 'bad_employment', value: employment })
    if (v.left_on && !IsoDate.safeParse(v.left_on).success) errors.push({ code: 'bad_date', value: v.left_on })
    if (employment === 'left' && !v.left_on && !cur?.leftOn) errors.push({ code: 'left_on_required' })
    if (employment === 'active' && v.left_on) errors.push({ code: 'left_on_not_left' })
    if (cur && v.employment && v.employment !== cur.employment) changes.push({ field: 'employment', before: cur.employment, after: v.employment })
    if (v.left_on && v.left_on !== cur?.leftOn) changes.push({ field: 'left_on', before: cur?.leftOn ?? null, after: v.left_on })

    // Supervisor by employee ID (in the directory or in this file), from a date.
    let supervisor: string | null | undefined
    if (v.supervisor_from && !IsoDate.safeParse(v.supervisor_from).success) errors.push({ code: 'bad_date', value: v.supervisor_from })
    if (v.supervisor_from && !v.supervisor_employee_id) errors.push({ code: 'supervisor_required' })
    if (v.supervisor_employee_id) {
      const s = v.supervisor_employee_id
      if (s === emp) errors.push({ code: 'self_supervisor', value: s })
      else if (!byEmp.has(s) && !fileEmp.has(s)) errors.push({ code: 'unknown_supervisor', value: s })
      else if (out?.supervisor?.employeeId !== s) {
        supervisor = s
        changes.push({ field: 'supervisor', before: out?.supervisor?.employeeId ?? null, after: `${s} (${v.supervisor_from ?? date})` })
      }
    }

    if (supervisor) {
      const sup = byEmp.get(supervisor)
      const supLeaves = parsed.find((x) => x.v.employee_id === supervisor)?.v.employment
      if ((supLeaves ?? sup?.employment) === 'left') errors.push({ code: 'supervisor_left', value: supervisor })
    }
    checked.push({ p, emp, cur, errors, changes, personId, supervisor })
  }

  // The reporting-line checks setSupervisor makes on apply, made here so the dry run shows them (L7): a line that
  // starts after the new one (line_overlap), and a chain that comes back to the row (line_cycle), on the new line's
  // date, with the file's own supervisor changes over the directory's lines.
  const lines = await tx
    .select({ staffId: reportingLines.staffId, supervisorId: reportingLines.supervisorId, validFrom: reportingLines.validFrom, validTo: reportingLines.validTo })
    .from(reportingLines)
    .where(isNull(reportingLines.revokedAt))
  const empById = new Map(existing.map((x) => [x.id, x.employeeId]))
  const fileSup = new Map<string, { sup: string; from: string }>()
  for (const c of checked) if (c.supervisor && !c.errors.length) fileSup.set(c.emp, { sup: c.supervisor, from: c.p.v.supervisor_from ?? date })
  const supOn = (emp: string, on: string): string | null => {
    const f = fileSup.get(emp)
    if (f && f.from <= on) return f.sup
    const id = byEmp.get(emp)?.id
    const l = id ? lines.find((x) => x.staffId === id && x.validFrom <= on && (x.validTo === null || x.validTo >= on)) : undefined
    return l ? (empById.get(l.supervisorId) ?? null) : null
  }
  for (const c of checked) {
    if (!c.supervisor) continue
    const from = c.p.v.supervisor_from ?? date
    if (c.cur && lines.some((l) => l.staffId === c.cur!.id && l.validFrom > from)) c.errors.push({ code: 'line_overlap', value: from })
    // Only a chain back to this row is this row's cycle (another loop is reported on its own rows).
    const seen = new Set<string>()
    for (let at: string | null = c.supervisor; at && !seen.has(at); at = supOn(at, from)) {
      if (at === c.emp) {
        c.errors.push({ code: 'line_cycle', value: c.supervisor })
        break
      }
      seen.add(at)
    }
  }

  // Leaving revokes HR roles; the last active HR admin cannot leave (N1): name another directory admin first.
  const admins = new Set(
    (await tx.select({ personId: hrGrants.personId }).from(hrGrants).where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))).map((g) => g.personId),
  )
  for (const c of checked) {
    if (c.errors.length || !c.cur?.personId || c.cur.employment === 'left' || c.p.v.employment !== 'left' || !admins.has(c.cur.personId)) continue
    if (admins.size === 1) c.errors.push({ code: 'last_hr_admin' })
    else admins.delete(c.cur.personId)
  }

  const writes: Plan['writes'] = []
  const shown: Plan['shown'] = []
  for (const { p, emp, cur, errors, changes, personId, supervisor } of checked) {
    const outcome: StaffImportRow['outcome'] = errors.length ? 'error' : !cur ? 'create' : changes.length ? 'update' : 'unchanged'
    result.counts[outcome]++
    result.rows.push({ line: p.line, employeeId: emp, outcome, changes: outcome === 'create' ? changes.filter((c) => c.field !== 'name') : changes, errors })
    if (outcome === 'create' || outcome === 'update') writes.push({ row: p, existingId: cur?.id ?? null, personId, supervisor })
    if (cur && changes.length) shown.push({ id: cur.id, personId: cur.personId, displayName: cur.displayName })
  }
  // Units only count when a row that is written needs them.
  const used = new Set(writes.map((w) => w.row.v.unit_code).filter((c): c is string => !!c && newUnits.has(c)))
  result.newUnits = [...used].sort()
  result.counts.newUnits = used.size
  return { result, writes, units: [...used].map((code) => ({ code, nameTh: newUnits.get(code)! })), shown }
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/**
 * Dry-run or apply. Apply refuses a file with any error row (nothing written) and otherwise writes every row in one
 * transaction, each change audited, plus one `import` row that keeps the result under the command id with who sent
 * it and the file's SHA-256: a repeat by the same person with the same file returns it; anything else under that id
 * is refused (409 command_mismatch, L3). A dry run's result shows records' current values: that read is audited (L2).
 */
export async function importCsv(ctx: WorkCtx, me: Me, csv: string, dryRun: boolean, commandId?: string): Promise<StaffImportResult> {
  const tx: Tx = ctx.tx
  const actorId = me.id
  const csvSha256 = sha256(csv)
  if (!dryRun) {
    await lockDirectory(tx)
    if (commandId) {
      const [done] = await tx.select({ actorId: hrAudit.actorId, after: hrAudit.after }).from(hrAudit).where(eq(hrAudit.commandId, commandId))
      if (done) {
        if (done.actorId !== actorId || done.after?.csvSha256 !== csvSha256 || !('result' in done.after)) throw new HttpError(409, { error: 'command_mismatch' })
        return done.after.result as StaffImportResult
      }
    }
  }
  const { result, writes, units, shown } = await plan(tx, csv, dryRun, actorId)
  if (dryRun) {
    if (shown.length) await auditReads(tx, { me }, 'view_list', shown, 'import', { dryRun: true, csvSha256 })
    return result
  }
  if (result.fileError || result.counts.error > 0) return result

  for (const u of units) {
    const [row] = await tx.insert(orgUnits).values({ code: u.code, nameTh: u.nameTh }).returning()
    await audit(tx, { actorId, action: 'unit_create', objectKind: 'unit', objectId: row!.id, reason: 'csv import', after: { code: u.code, nameTh: u.nameTh } })
  }
  const unitIds = new Map((await tx.select({ id: orgUnits.id, code: orgUnits.code }).from(orgUnits)).map((u) => [u.code, u.id]))
  const date = today()
  // Records first (supervisors may be new rows of this file), then the lines.
  const ids = new Map<string, string>()
  for (const w of writes) {
    const v = w.row.v
    const set = {
      ...(v.display_name !== undefined && { displayName: v.display_name }),
      ...(v.position !== undefined && { position: v.position }),
      ...(v.unit_code !== undefined && { orgUnitId: unitIds.get(v.unit_code)! }),
      ...(v.employment !== undefined && { employment: v.employment }),
      ...(v.left_on !== undefined ? { leftOn: v.left_on } : v.employment === 'active' ? { leftOn: null } : {}),
      ...(w.personId !== undefined && linkSet(w.personId, 'import')),
    }
    if (w.existingId) {
      const [before] = await tx.select().from(staffProfiles).where(eq(staffProfiles.id, w.existingId))
      const [after] = await tx
        .update(staffProfiles)
        .set({ ...set, version: sql`${staffProfiles.version} + 1`, updatedAt: sql`now()` })
        .where(eq(staffProfiles.id, w.existingId))
        .returning()
      ids.set(after!.employeeId, after!.id)
      await audit(tx, { actorId, action: 'import', objectKind: 'staff', objectId: after!.id, subjectStaffId: after!.id, subjectPersonId: after!.personId, subjectName: after!.displayName, reason: 'csv import', before: auditFields(before!), after: auditFields(after!) })
      if (after!.employment === 'left' && before!.employment !== 'left' && after!.leftOn) await onLeaving(ctx, actorId, after!, after!.leftOn, 'csv import')
    } else {
      const [row] = await tx
        .insert(staffProfiles)
        .values({ employeeId: v.employee_id!, displayName: v.display_name!, position: v.position ?? '', orgUnitId: v.unit_code ? unitIds.get(v.unit_code)! : null, employment: v.employment ?? 'active', leftOn: v.left_on ?? null, ...linkSet(w.personId ?? null, 'import'), source: 'import', createdBy: actorId })
        .returning()
      ids.set(row!.employeeId, row!.id)
      await audit(tx, { actorId, action: 'import', objectKind: 'staff', objectId: row!.id, subjectStaffId: row!.id, subjectPersonId: row!.personId, subjectName: row!.displayName, reason: 'csv import', after: auditFields(row!) })
    }
  }
  const all = await tx.select().from(staffProfiles)
  const byEmp = new Map(all.map((p) => [p.employeeId, p]))
  for (const w of writes) {
    if (!w.supervisor) continue
    const staff = byEmp.get(w.row.v.employee_id!)!
    await setSupervisor(tx, actorId, staff, byEmp.get(w.supervisor)!.id, w.row.v.supervisor_from ?? date, 'csv import')
  }
  const applied: StaffImportResult = { ...result, applied: true }
  await audit(tx, { actorId, action: 'import', objectKind: 'file', reason: 'csv import', after: { result: applied, csvSha256 }, commandId: commandId ?? null })
  return applied
}
