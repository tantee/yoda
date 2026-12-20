import { unitName, unitTreeOrder, type OrgUnitOption, type UnitRef } from '@yoda/shared'

/**
 * 1.108.0, the project's owning unit in the portal: the chip's text, the picker's and the filter's options (the unit
 * tree, indented), and the filter each person last chose per page, kept on this browser.
 */

/** Pages with a unit filter: the project list, the directory and the to-do list (its request inbox card too). */
export type UnitFilterPage = 'projects' | 'directory' | 'todo'

/** The storage key of a person's last unit filter on a page (one browser may be shared by several people). */
export const unitFilterKey = (page: UnitFilterPage, personId: string) => `yoda.unitFilter.${page}.${personId}`

/** The stored filter when it still names a unit; null otherwise (cleared, or the unit was deleted). */
export function storedUnitFilter(raw: string | null, units: readonly { id: string }[]): string | null {
  return raw && units.some(u => u.id === raw) ? raw : null
}

/** The chip's text: the unit's name in the language, and "(closed)" for a closed one. */
export function unitLabel(u: UnitRef, locale: string, closedWord: string): string {
  return u.closed ? `${unitName(u, locale)} (${closedWord})` : unitName(u, locale)
}

export type UnitOption = { value: string; title: string; depth: number; closed: boolean; code: string }

/**
 * Options in tree order. `openOnly` (the owner picker) leaves closed units out, apart from `keep` (the project's
 * current unit, still shown for what it is); the filter lists every unit.
 */
export function unitOptions(units: readonly OrgUnitOption[], locale: string, opts: { openOnly?: boolean; keep?: string | null } = {}): UnitOption[] {
  return unitTreeOrder(units)
    .filter(({ unit }) => !opts.openOnly || !unit.closed || unit.id === opts.keep)
    .map(({ unit, depth }) => ({ value: unit.id, title: unitName(unit, locale), depth, closed: unit.closed, code: unit.code }))
}
