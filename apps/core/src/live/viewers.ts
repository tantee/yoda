/**
 * Who has the portal open (1.41): live streams (`/stream`) per person in this process, and since when a person has
 * had none. A secretary turn asked from the portal is stopped once its asker has been gone for a while (no one would
 * see the reply being worked on, and the work costs AI budget).
 */
const open = new Map<string, number>()
const goneSince = new Map<string, number>()

export function viewerOpened(personId: string): void {
  open.set(personId, (open.get(personId) ?? 0) + 1)
  goneSince.delete(personId)
}

export function viewerClosed(personId: string): void {
  const n = (open.get(personId) ?? 1) - 1
  if (n > 0) return void open.set(personId, n)
  open.delete(personId)
  goneSince.set(personId, Date.now())
}

/** How long `personId` has had no live stream open (0 while one is open; `since` for someone never seen). */
export function viewerAwayMs(personId: string, since: number, now = Date.now()): number {
  if (open.has(personId)) return 0
  return now - Math.max(since, goneSince.get(personId) ?? since)
}
