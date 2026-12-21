import { z } from 'zod'

const uuid = z.string().uuid()

/**
 * 1.108.0, the project's owning unit: each project names the unit (`org_units`, the department/unit tree HR admins
 * keep) that owns it. On creation it is the creator's staff unit; a PM of the project or an admin changes it. A
 * closed unit stays on the projects that name it (for history) but is not offered for new choices.
 */
export const UnitRef = z.object({
  id: uuid,
  code: z.string(),
  nameTh: z.string(),
  nameEn: z.string(),
  /** The unit is closed (`active_to` set): shown for history, never offered for a new choice. */
  closed: z.boolean(),
})
export type UnitRef = z.infer<typeof UnitRef>

/** A unit in the picker and the filter: its place in the tree. */
export const OrgUnitOption = UnitRef.extend({ parentId: uuid.nullable() })
export type OrgUnitOption = z.infer<typeof OrgUnitOption>

/**
 * Why the unit list is what it is (1.113.4): `module_off` = the staff module is off (no unit is read), `no_units` = it
 * is on but HR keeps no unit yet, `ready` = units are listed. The portal shows the filter either way, with a hint
 * that says what to do while there is nothing to pick. An older core leaves it out (read as `ready`).
 */
export const OrgUnitState = z.enum(['ready', 'module_off', 'no_units'])
export type OrgUnitState = z.infer<typeof OrgUnitState>

/** `GET /org-units` (staff): every unit, and the reader's own staff unit (null without one). */
export const OrgUnitList = z.object({
  units: z.array(OrgUnitOption),
  mine: uuid.nullable(),
  state: OrgUnitState.default('ready'),
  /**
   * 1.113.6: the reader may add a unit from the owning-unit picker (`POST /org-units`): an admin or an HR admin, with
   * the staff module on. Others are told who can (`hrAdmins`, the names every staff member already sees on /hr/me).
   */
  canAdd: z.boolean().default(false),
  hrAdmins: z.array(z.string()).default([]),
})
export type OrgUnitList = z.infer<typeof OrgUnitList>

/**
 * `POST /org-units/backfill` (admin, 1.113.4): fills the owning unit of every project without one whose PMs all have an
 * active staff record in the same open unit (what the 0116 upgrade did once). `filled` projects got a unit (each
 * recorded on its timeline); `left` still have none (PMs in different units, a PM without a record, no PM).
 */
export const OwnerUnitBackfill = z.object({ filled: z.number().int(), left: z.number().int() })
export type OwnerUnitBackfill = z.infer<typeof OwnerUnitBackfill>

/** `?unit=<id>` on the project list, the directory, the to-do list and the request inbox: that unit and its sub-units. */
export const UnitFilterQuery = z.object({ unit: uuid.optional() })

/**
 * A unit and every unit under it (walking `parentId` down the tree). A cycle (which the HR routes refuse) cannot loop;
 * an unknown root gives an empty set, so a filter on it shows nothing.
 */
export function unitSubtree(units: readonly { id: string; parentId: string | null }[], rootId: string): Set<string> {
  if (!units.some((u) => u.id === rootId)) return new Set()
  const children = childrenOf(units)
  const out = new Set<string>([rootId])
  const queue = [rootId]
  // An index instead of shift(): linear in the number of units.
  for (let i = 0; i < queue.length; i++) {
    for (const c of children.get(queue[i]!) ?? []) {
      if (out.has(c.id)) continue
      out.add(c.id)
      queue.push(c.id)
    }
  }
  return out
}

/** Each parent's children (pushed in place: linear, not a copy per child). */
function childrenOf<T extends { id: string; parentId: string | null }>(units: readonly T[], parentOf: (u: T) => string | null = (u) => u.parentId): Map<string | null, T[]> {
  const children = new Map<string | null, T[]>()
  for (const u of units) {
    const p = parentOf(u)
    const list = children.get(p)
    if (list) list.push(u)
    else children.set(p, [u])
  }
  return children
}

/**
 * Units in tree order (each parent before its children, siblings by code) with their depth, for an indented list.
 * Iterative (an explicit stack), so a deep chain of units cannot overflow the call stack.
 */
export function unitTreeOrder<T extends { id: string; parentId: string | null; code: string }>(units: readonly T[]): { unit: T; depth: number }[] {
  const ids = new Set(units.map((u) => u.id))
  const children = childrenOf(units, (u) => (u.parentId && ids.has(u.parentId) && u.parentId !== u.id ? u.parentId : null))
  for (const list of children.values()) list.sort((a, b) => a.code.localeCompare(b.code))
  const out: { unit: T; depth: number }[] = []
  const seen = new Set<string>()
  // Pushed in reverse so the first sibling comes off the stack first.
  const stack: { unit: T; depth: number }[] = [...(children.get(null) ?? [])].reverse().map((unit) => ({ unit, depth: 0 }))
  while (stack.length) {
    const next = stack.pop()!
    if (seen.has(next.unit.id)) continue
    seen.add(next.unit.id)
    out.push(next)
    for (const c of [...(children.get(next.unit.id) ?? [])].reverse()) stack.push({ unit: c, depth: next.depth + 1 })
  }
  // Units only reachable through a cycle: listed last, at the top level.
  for (const u of units) if (!seen.has(u.id)) out.push({ unit: u, depth: 0 })
  return out
}

/** The unit's name in the language (English falls back to the Thai name). */
export function unitName(u: Pick<UnitRef, 'nameTh' | 'nameEn'>, locale: string): string {
  return locale.startsWith('en') && u.nameEn ? u.nameEn : u.nameTh
}
