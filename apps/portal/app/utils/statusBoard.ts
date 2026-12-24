import type { BoardColumn } from '@yoda/shared'

export const boardCount = (columns: BoardColumn[]): number => columns.reduce((n, c) => n + c.items.length, 0)

/**
 * The columns with only the items of `owner`: a person's id, `mine` (the reader) or `all`. Every column stays, so the
 * board does not shift under the reader.
 */
export function filterBoard(columns: BoardColumn[], owner: string, meId: string | undefined): BoardColumn[] {
  if (owner === 'all') return columns
  const id = owner === 'mine' ? meId : owner
  return columns.map((c) => ({ ...c, items: c.items.filter((i) => i.ownerId === id) }))
}

/** The other people who own an item on the board, by name (the reader is the `mine` choice). */
export function boardOwners(columns: BoardColumn[], meId: string | undefined, locale: string): { id: string; name: string }[] {
  const names = new Map(columns.flatMap((c) => c.items.map((i) => [i.ownerId, i.ownerName] as const)))
  return [...names]
    .filter(([id]) => id !== meId)
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name, locale))
}
