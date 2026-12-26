import type { QueueItem, WaitReason } from '@yoda/shared'

type T = (key: string, params?: Record<string, unknown>) => string

/** One wait reason in words (runner queue, 1.40): `runnerQueue.reason.<code>` with its runner, repo, tool or version. */
export function waitReasonText(r: WaitReason, t: T, now: Date = new Date()): string {
  const params = {
    /** D8 `waiting_for_home_runner`: minutes left in the runner's window (at least 1). */
    minutes: r.until ? Math.max(1, Math.ceil((new Date(r.until).getTime() - now.getTime()) / 60_000)) : 0,
    runner: r.runner ?? '',
    repo: r.repo ?? '',
    tool: r.tool ?? '',
    version: r.version ?? '',
    capability: r.capability ? t(`runners.capability.${r.capability}`) : '',
  }
  return t(`runnerQueue.reason.${r.code}`, params)
}

/** Reasons about one runner keep its name in front ("mac: …"); the rest stand alone. */
export function waitReasonLine(r: WaitReason, t: T): string {
  const text = waitReasonText(r, t)
  return r.runner && r.code !== 'ready' ? `${r.runner}: ${text}` : text
}

/** The one-line summary of why an item waits: its first reason, plus "and n more" for further runners. */
export function waitSummary(item: Pick<QueueItem, 'reasons' | 'state'>, t: T): string {
  if (item.state === 'running') return t('runnerQueue.running')
  const [first, ...rest] = item.reasons
  if (!first) return ''
  return rest.length ? `${waitReasonLine(first, t)} ${t('runnerQueue.more', { n: rest.length })}` : waitReasonLine(first, t)
}

/** How long ago, compactly: minutes, hours, days. */
export function ageText(iso: string, now: Date, t: T): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000))
  if (minutes < 60) return t('runnerQueue.age.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return t('runnerQueue.age.hours', { n: hours, m: minutes % 60 })
  return t('runnerQueue.age.days', { n: Math.floor(hours / 24) })
}

/**
 * The "turn it on" link for a missing capability (1.41.1): the runner's edit dialog with that capability pointed at,
 * when the viewer may edit the runner (its owner or an admin). Null for other reasons and other runners.
 */
export function capabilityFix(r: WaitReason, editable: ReadonlySet<string>): { to: string; runner: string; capability: string } | null {
  if (r.code !== 'runner_no_capability' || !r.runnerId || !r.capability || !editable.has(r.runnerId)) return null
  return { to: `/runners?edit=${encodeURIComponent(r.runnerId)}&cap=${encodeURIComponent(r.capability)}`, runner: r.runner ?? '', capability: r.capability }
}

/**
 * How close a runner with this reason is to taking the task (lower: closer), for the one reason a task card shows
 * (1.99.0): time cures the first group, a click in the portal the next, a change on the runner machine the next.
 */
const CLOSENESS: Partial<Record<WaitReason['code'], number>> = {
  ready: 0,
  waiting_for_home_runner: 1,
  runner_busy: 1,
  runner_outside_hours: 1,
  runner_not_polled: 1,
  runner_paused: 2,
  runner_on_demand: 2,
  runner_personal: 2,
  runner_no_capability: 2,
  runner_tool: 3,
  runner_version: 3,
  runner_repo: 3,
  runner_no_write: 3,
  runner_owner_cannot_write: 4,
  runner_wrote_code: 4,
  runner_not_member: 5,
}

/** The reason of the runner closest to taking the task (the first among equals, as the queue lists them). */
export function closestReason(reasons: WaitReason[]): WaitReason | null {
  let best: WaitReason | null = null
  for (const r of reasons) if (!best || (CLOSENESS[r.code] ?? 9) < (CLOSENESS[best.code] ?? 9)) best = r
  return best
}

/** The tool tags the runner detects and enables with `yoda-runner tools enable <tag>` (runner 1.99+). */
const DETECTED_TOOLS = ['browser', 'office', 'python', 'node']

export type WaitFix = { text: string; command: string | null }

/** What to do about one reason: the words, and the command to run on the runner machine when there is one. */
export function waitFix(r: WaitReason, t: T, taskId: string): WaitFix | null {
  const k = (key: string, params: Record<string, unknown> = {}) => t(`agentTasks.wait.fix.${key}`, params)
  switch (r.code) {
    case 'runner_tool':
      if (r.tool && DETECTED_TOOLS.includes(r.tool)) return { text: k(`tool.${r.tool}`), command: `yoda-runner tools enable ${r.tool}` }
      return { text: k('toolOther', { tool: r.tool ?? '' }), command: `"agentTools": { "${r.tool ?? ''}": ["Bash(<command>:*)"] }` }
    case 'runner_version':
    case 'runner_not_polled':
      return { text: k('upgrade'), command: 'yoda-runner upgrade' }
    case 'runner_repo':
      return { text: k('repo', { repo: r.repo ?? '' }), command: 'yoda-runner setup' }
    case 'runner_on_demand':
      return { text: k('onDemand'), command: `yoda-runner work ${taskId}` }
    case 'no_runner_online':
      return { text: k('start'), command: 'yoda-runner service start' }
    case 'no_runner':
    case 'runner_no_write':
    case 'runner_owner_cannot_write':
    case 'runner_not_member':
    case 'runner_paused':
    case 'all_paused':
    case 'runner_no_capability':
    case 'runner_personal':
      return { text: k(r.code, { capability: r.capability ? t(`runners.capability.${r.capability}`) : '' }), command: null }
    // The limits of the project and its phase (1.128.1).
    case 'ai_budget':
    case 'minutes_budget':
    case 'ai_gave_up':
    case 'phase_on_hold':
    case 'phase_taken_over':
      return { text: k(r.code), command: null }
    default:
      return null
  }
}

export type WaitAdvice = { why: string; fix: WaitFix | null; more: number }

/**
 * Why a queued runner task waits, for its card (1.99.0): nothing when some runner may take it; one line when every
 * online runner lacks the same tool tag or version ("no runner has the browser tool (the UI mockup needs it)"); else
 * the closest runner's reason with how many more wait for other reasons. With what to do about it.
 */
export function waitAdvice(reasons: WaitReason[] | undefined, t: T, task: { id: string; title: string }): WaitAdvice | null {
  if (!reasons?.length || reasons.some(r => r.code === 'ready')) return null
  const [first] = reasons as [WaitReason, ...WaitReason[]]
  const runners = reasons.filter(r => r.runner).length
  if (first.code === 'runner_tool' && reasons.every(r => r.code === 'runner_tool' && r.tool === first.tool)) {
    return { why: t('agentTasks.wait.noTool', { tool: first.tool ?? '', task: task.title, n: runners }), fix: waitFix(first, t, task.id), more: 0 }
  }
  if (first.code === 'runner_version' && reasons.every(r => r.code === 'runner_version' && r.version === first.version)) {
    return { why: t('agentTasks.wait.allOld', { version: first.version ?? '', n: runners }), fix: waitFix(first, t, task.id), more: 0 }
  }
  const closest = closestReason(reasons)!
  return { why: waitReasonLine(closest, t), fix: waitFix(closest, t, task.id), more: reasons.length - 1 }
}
