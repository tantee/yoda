import type { AgentApplySummary, AgentTask, ApplyAction } from '@yoda/shared'

/**
 * "ใช้ผลนี้กับงาน" is offered on a result of a work item's agent task (not a workflow step's own, which keeping
 * completes), submitted or kept, not yet applied or about to be applied.
 */
export function canOfferApply(task: Pick<AgentTask, 'workItemId' | 'origin' | 'state' | 'result'> & { apply?: AgentApplySummary | null }): boolean {
  if (!task.workItemId || task.origin === 'workflow' || !task.result) return false
  if (task.state !== 'submitted' && task.state !== 'accepted') return false
  return task.apply?.state !== 'applied' && task.apply?.state !== 'scheduled'
}

/** An action as the dialog edits it: kept or left out. */
export type EditableAction = ApplyAction & { include: boolean }

/**
 * The actions to send: those kept, trimmed. A send-back goes alone with answers and follow-ups (never with results),
 * as the server requires.
 */
export function actionsToSend(list: EditableAction[]): ApplyAction[] {
  const kept = list.filter(a => a.include)
  const sendBack = kept.some(a => a.kind === 'send_back')
  return kept
    .filter(a => !(sendBack && a.kind === 'task_result'))
    .map(({ include: _include, ...a }) => {
      if (a.kind === 'task_result') return { ...a, text: a.text.trim() }
      if (a.kind === 'answer') return { ...a, text: a.text.trim() }
      if (a.kind === 'send_back') return { ...a, reason: a.reason.trim() }
      return { ...a, title: a.title.trim() }
    })
    .filter(a => (a.kind === 'task_result' || a.kind === 'answer' ? a.text.length > 0 : a.kind === 'send_back' ? a.reason.length > 0 : a.title.length > 0))
}
