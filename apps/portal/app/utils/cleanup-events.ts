import type { EventEntry } from '@yoda/shared'

type T = (key: string, args?: Record<string, unknown>) => string
type Te = (key: string) => boolean

const CLEANUP = new Set(['work_item.mr_closed', 'work_item.mr_close_failed', 'work_item.mr_left_open', 'work_item.branch_deleted', 'work_item.branch_kept'])
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
const short = (sha: unknown) => str(sha)?.slice(0, 12) ?? '?'

/**
 * 1.110.0: what a cancelled work item's clean-up did on the code host, under its timeline entry: the repository and
 * merge request or branch, and for a kept branch (or a merge request the host would not close) why. Null otherwise.
 */
export function cleanupLine(ev: Pick<EventEntry, 'type' | 'payload'>, t: T, te: Te): string | null {
  if (!CLEANUP.has(ev.type)) return null
  const p = ev.payload ?? {}
  const repo = str(p.repoPath) ?? ''
  if (ev.type === 'work_item.mr_closed' || ev.type === 'work_item.mr_close_failed' || ev.type === 'work_item.mr_left_open') {
    const what = typeof p.mrIid === 'number' ? `${repo} #${p.mrIid}` : repo
    if (ev.type === 'work_item.mr_closed') return what
    if (ev.type === 'work_item.mr_left_open') {
      const why = str(p.why) ?? 'unknown'
      return `${what} · ${te(`events.cleanup.why.${why}`) ? t(`events.cleanup.why.${why}`) : why}`
    }
    const code = str(p.error) ?? 'unknown'
    return `${what} · ${te(`events.cleanup.error.${code}`) ? t(`events.cleanup.error.${code}`) : code}`
  }
  const what = `${repo} · ${str(p.branch) ?? ''}`
  if (ev.type === 'work_item.branch_deleted') return what
  const why = str(p.why) ?? 'unknown'
  const reason = te(`events.cleanup.why.${why}`) ? t(`events.cleanup.why.${why}`, { expected: short(p.expected), found: short(p.found), runner: str(p.runner) ?? '?', version: str(p.runnerVersion) ?? '?' }) : why
  return `${what} · ${reason}`
}
