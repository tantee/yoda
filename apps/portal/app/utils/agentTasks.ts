import { runnerPartialCode, type AgentArtifact, type AgentTask } from '@yoda/shared'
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

/** A code of ours (`some_reason`), as opposed to words a runner wrote. */
const CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/

/** A stored reason (failed, expired, cancelled) in words. A runner's own words show as they are; a code without a text gets a plain sentence, the code after it. */
export function agentReasonText(reason: string | null, t: T, te: Te): string {
  if (!reason) return ''
  if (te(`agentTasks.reason.${reason}`)) return t(`agentTasks.reason.${reason}`)
  return CODE.test(reason) ? t('agentTasks.unknownReason', { code: reason }) : reason
}

/** The person who asked, a PM or an admin may cancel a live task and keep or discard a result (the server checks too). */
export function canDecideAgentTask(task: Pick<AgentTask, 'createdById'>, me: { id: string; isAdmin?: boolean } | null | undefined, canManage: boolean): boolean {
  return !!me && (canManage || !!me.isAdmin || task.createdById === me.id)
}

/**
 * May this person grant repo write to agent tasks of the project (phase 5): a DEV or PM of it, or an admin (who counts
 * as PM). The server decides; this only words the dialog and shows the approve buttons.
 */
export function canGrantAgentWrite(
  project: { members: { personId: string; roles: string[] }[] } | null | undefined,
  me: { id: string; isAdmin?: boolean } | null | undefined,
): boolean {
  if (!me) return false
  if (me.isAdmin) return true
  const roles = project?.members.find(m => m.personId === me.id)?.roles ?? []
  return roles.includes('DEV') || roles.includes('PM')
}

export const isLiveAgentTask = (task: Pick<AgentTask, 'state'>) => task.state === 'queued' || task.state === 'running'

/** The tasks to show: all of the work item's, or only those for one of its tasks. */
export function agentTasksFor(tasks: AgentTask[], taskId?: string | null): AgentTask[] {
  return taskId ? tasks.filter(x => x.taskId === taskId) : tasks
}

/** The files of a task to list: originals only; a PDF render of one is reached through it (`previewId`). */
export function listedArtifacts(all: AgentArtifact[]): AgentArtifact[] {
  const previews = new Set(all.map(a => a.previewId).filter(Boolean))
  return all.filter(a => !previews.has(a.id))
}

/** The PDF preview of an artifact, if the runner made one. */
export function artifactPreview(all: AgentArtifact[], a: AgentArtifact | null): AgentArtifact | null {
  return a?.previewId ? all.find(x => x.id === a.previewId) ?? null : null
}

/** A file size in words (KB under 1 MB, else MB with one decimal). */
export const fileSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

/** The i18n key wording a runner's own partial code (1.62, or a pre-1.62 runner's English sentence); null for an agent's text. */
export function partialCodeKey(partial: string | null | undefined): string | null {
  const code = runnerPartialCode(partial)
  return code ? `agentTasks.card.partialCode.${code}` : null
}
