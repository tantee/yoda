import type { AgentTask } from '@yoda/shared'
import { errorKey } from './errors'

type T = (key: string, values?: Record<string, unknown>) => string
type Te = (key: string) => boolean

/** The reason code of an API error (`{ error, reason }`), if any. */
export function errorReason(e: unknown): string | null {
  const r = (e as { data?: { reason?: unknown } })?.data?.reason
  return typeof r === 'string' && r ? r : null
}

/** An agent-task error in words: its reason when known (`agentTasks.reason.*`), else the generic error text. */
export function agentErrorText(e: unknown, t: T, te: Te): string {
  const r = errorReason(e)
  return r && te(`agentTasks.reason.${r}`) ? t(`agentTasks.reason.${r}`) : t(errorKey(e))
}

/** A stored reason (failed, expired, cancelled) in words; unknown codes and runner errors show as they are. */
export function agentReasonText(reason: string | null, t: T, te: Te): string {
  if (!reason) return ''
  return te(`agentTasks.reason.${reason}`) ? t(`agentTasks.reason.${reason}`) : reason
}

/** The person who asked, a PM or an admin may cancel a live task and keep or discard a result (the server checks too). */
export function canDecideAgentTask(task: Pick<AgentTask, 'createdById'>, me: { id: string; isAdmin?: boolean } | null | undefined, canManage: boolean): boolean {
  return !!me && (canManage || !!me.isAdmin || task.createdById === me.id)
}

export const isLiveAgentTask = (task: Pick<AgentTask, 'state'>) => task.state === 'queued' || task.state === 'running'

/** The tasks to show: all of the work item's, or only those for one of its tasks. */
export function agentTasksFor(tasks: AgentTask[], taskId?: string | null): AgentTask[] {
  return taskId ? tasks.filter(x => x.taskId === taskId) : tasks
}
