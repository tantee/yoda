import type { BoardColumn, ClosedState } from '@yoda/shared'

/** The board's status filter: open items (the default), one closed state, or everything. */
export const BOARD_STATES = ['open', 'done', 'cancelled', 'all'] as const
export type BoardState = (typeof BOARD_STATES)[number]

/** The closed columns a filter shows, after the steps. */
export const closedStates = (state: BoardState): ClosedState[] => (state === 'all' ? ['done', 'cancelled'] : state === 'open' ? [] : [state])

export const boardCount = (columns: BoardColumn[]): number => columns.reduce((n, c) => n + c.items.length, 0)

/** The columns with only the items of one person (null: everyone). Every column stays, so the board does not shift under the reader. */
export function filterBoard(columns: BoardColumn[], owner: string | null): BoardColumn[] {
  return owner === null ? columns : columns.map((c) => ({ ...c, items: c.items.filter((i) => i.ownerId === owner) }))
}

export type BoardOwner = { id: string; name: string }
export const openOwners = (columns: BoardColumn[]): BoardOwner[] => columns.flatMap((c) => c.items.map((i) => ({ id: i.ownerId, name: i.ownerName })))

/** The people to choose from, once each and by name, without the reader (the `mine` choice). */
export function ownerChoices(owners: BoardOwner[], meId: string | undefined, locale: string): BoardOwner[] {
  return [...new Map(owners.map((o) => [o.id, o])).values()].filter((o) => o.id !== meId).sort((a, b) => a.name.localeCompare(b.name, locale))
}
