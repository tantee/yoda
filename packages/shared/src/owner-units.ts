import { z } from 'zod'

const uuid = z.string().uuid()

/**
 * 1.110.0, the project's owning unit: each project names the unit (`org_units`, the department/unit tree HR admins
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

/** `GET /org-units` (staff): every unit, and the reader's own staff unit (null without one). */
export const OrgUnitList = z.object({ units: z.array(OrgUnitOption), mine: uuid.nullable() })
export type OrgUnitList = z.infer<typeof OrgUnitList>

/** `?unit=<id>` on the project list, the directory, the to-do list and the request inbox: that unit and its sub-units. */
export const UnitFilterQuery = z.object({ unit: uuid.optional() })

/**
 * A unit and every unit under it (walking `parentId` down the tree). A cycle (which the HR routes refuse) cannot loop;
 * an unknown root gives an empty set, so a filter on it shows nothing.
 */
export function unitSubtree(units: readonly { id: string; parentId: string | null }[], rootId: string): Set<string> {
  if (!units.some((u) => u.id === rootId)) return new Set()
  const children = new Map<string, string[]>()
  for (const u of units) if (u.parentId) children.set(u.parentId, [...(children.get(u.parentId) ?? []), u.id])
  const out = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length) {
    for (const c of children.get(queue.shift()!) ?? []) {
      if (out.has(c)) continue
      out.add(c)
      queue.push(c)
    }
  }
  return out
}

/** Units in tree order (each parent before its children, siblings by code) with their depth, for an indented list. */
export function unitTreeOrder<T extends { id: string; parentId: string | null; code: string }>(units: readonly T[]): { unit: T; depth: number }[] {
  const ids = new Set(units.map((u) => u.id))
  const children = new Map<string | null, T[]>()
  for (const u of units) {
    const parent = u.parentId && ids.has(u.parentId) && u.parentId !== u.id ? u.parentId : null
    children.set(parent, [...(children.get(parent) ?? []), u])
  }
  for (const list of children.values()) list.sort((a, b) => a.code.localeCompare(b.code))
  const out: { unit: T; depth: number }[] = []
  const seen = new Set<string>()
  const walk = (parent: string | null, depth: number) => {
    for (const u of children.get(parent) ?? []) {
      if (seen.has(u.id)) continue
      seen.add(u.id)
      out.push({ unit: u, depth })
      walk(u.id, depth + 1)
    }
  }
  walk(null, 0)
  // Units only reachable through a cycle: listed last, at the top level.
  for (const u of units) if (!seen.has(u.id)) out.push({ unit: u, depth: 0 })
  return out
}

/** The unit's name in the language (English falls back to the Thai name). */
export function unitName(u: Pick<UnitRef, 'nameTh' | 'nameEn'>, locale: string): string {
  return locale.startsWith('en') && u.nameEn ? u.nameEn : u.nameTh
}
