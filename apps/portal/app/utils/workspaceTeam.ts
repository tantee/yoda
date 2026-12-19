import type { InjectionKey, Ref } from 'vue'
import { WORKSPACE_PRESENCE_MS, type LiveEvent, type WorkspacePresence, type WorkspacePresenceInput, type WorkspaceTeamPart } from '@yoda/shared'

/**
 * Teammates in a workspace (1.98.0, docs/design/workspace-teammates.md phase 1): the pure parts the page and its
 * components share (colours, who is where, which live events mean "read again", @mentions), and the context the page
 * provides to the screens below it. A screen without the context (the dev mockup) shows no team.
 */

/** Calm colours that read on white and dark (blue, teal, purple, amber, rose, green, indigo, brown). */
const COLOURS = ['#1e63b5', '#00796b', '#7b3fa0', '#b06a00', '#b0305a', '#2e7d32', '#3949ab', '#6d4c41'] as const

/** A person's colour, the same on every page and for everyone (from their id). */
export function teamColour(personId: string | null | undefined): string {
  if (!personId) return '#607d8b'
  let h = 0
  for (let i = 0; i < personId.length; i++) h = (h * 31 + personId.charCodeAt(i)) >>> 0
  return COLOURS[h % COLOURS.length]!
}

/** One or two letters for an avatar ("ภัทรา ใจดี" → "ภใ", "dev" → "D"). */
export function initials(name: string | null | undefined): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return '?'
  const first = [...parts[0]!][0] ?? '?'
  const second = parts.length > 1 ? ([...parts[1]!][0] ?? '') : ''
  return (first + second).toUpperCase()
}

/** The people here now (seen within 30 seconds), the viewer first, then by name. */
export function presentNow(list: readonly WorkspacePresence[], meId: string | null, now = Date.now()): WorkspacePresence[] {
  return list
    .filter((p) => now - new Date(p.at).getTime() <= WORKSPACE_PRESENCE_MS)
    .sort((a, b) => (a.personId === meId ? -1 : b.personId === meId ? 1 : a.name.localeCompare(b.name)))
}

/** Who else has an element open (by element id), for the rings on the story map, the tree and the screens. */
export function othersOn(list: readonly WorkspacePresence[], meId: string | null, now = Date.now()): Map<string, WorkspacePresence[]> {
  const out = new Map<string, WorkspacePresence[]>()
  for (const p of presentNow(list, meId, now)) {
    if (p.personId === meId || !p.elementId) continue
    out.set(p.elementId, [...(out.get(p.elementId) ?? []), p])
  }
  return out
}

/**
 * What a live event means for the workspace page: `presence` (the payload carries who is here), `read` (read the
 * workspace again: a version, an agreement, the team, a lock, a turn), or null (not this workspace). Stored events
 * carry no payload on the stream, only the work item: those of the page's item count.
 */
export function liveAction(e: LiveEvent, ws: { id: string; workItemId: string }): 'presence' | 'read' | 'turn' | null {
  const payloadWs = typeof e.payload?.workspaceId === 'string' ? e.payload.workspaceId : null
  if (e.type === 'workspace.presence') return payloadWs === ws.id ? 'presence' : null
  if (e.type === 'workspace.turn') return payloadWs === ws.id ? 'turn' : null
  if (e.type === 'workspace.screen_lock') return payloadWs === ws.id ? 'read' : null
  // 1.106.0: the team is the task's; its changes (stored on the item) mean read again.
  if (!e.type.startsWith('workspace.') && !e.type.startsWith('task.team')) return null
  return e.workItemId === ws.workItemId ? 'read' : null
}

/** The people a chat message may mention: the owner, the teammates and the role editors, never the writer. */
export function mentionable(part: WorkspaceTeamPart | null | undefined, meId: string | null): { personId: string; name: string }[] {
  if (!part) return []
  const all = [...(part.team.owner ? [part.team.owner] : []), ...part.team.members, ...part.team.byRole]
  const seen = new Set<string>()
  return all.filter((p) => p.personId !== meId && !seen.has(p.personId) && seen.add(p.personId)).map((p) => ({ personId: p.personId, name: p.name }))
}

/** The ids of the people whose "@Name" is still in the text (picked from the list; typing a name alone does nothing). */
export function mentionsIn(text: string, picked: readonly { personId: string; name: string }[]): string[] {
  return [...new Set(picked.filter((p) => p.name && text.includes(`@${p.name}`)).map((p) => p.personId))].slice(0, 8)
}

/**
 * 1.98.1 (review of #193, L2): a hand editor left open in a visible tab with nobody at it stops keeping its screen's
 * lock after this long without input, so the lock runs out (2 minutes) and a teammate may take the screen.
 */
export const HAND_IDLE_MS = 15 * 60_000

/** Whether the hand editor has gone without input long enough to let its lock run out. */
export function handIdle(lastInput: number, now: number): boolean {
  return now - lastInput >= HAND_IDLE_MS
}

export type ScreenLockResult = { ok: true } | { ok: false; holder: string; canTakeOver: boolean }

/** What the workspace page gives the screens below it. */
export type WorkspaceTeamContext = {
  meId: Ref<string | null>
  part: Ref<WorkspaceTeamPart | null>
  present: Ref<WorkspacePresence[]>
  /** Tell the team where the viewer is (merged with what was said before; sent with the next heartbeat at once). */
  report: (p: Partial<WorkspacePresenceInput>) => void
  lockScreen: (screenKey: string, takeOver?: boolean) => Promise<ScreenLockResult>
  unlockScreen: (screenKey: string) => void
}

export const WORKSPACE_TEAM: InjectionKey<WorkspaceTeamContext> = Symbol('workspace-team')
