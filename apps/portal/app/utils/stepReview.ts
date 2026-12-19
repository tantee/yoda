import type { Task, WorkItemStep } from '@yoda/shared'

/**
 * 1.102.0, the task page's step review: every step of the work item, with what it holds, so a person can read an earlier
 * step's output beside their own task and step back and forth without leaving it.
 */

export interface ReviewStep {
  key: string
  step: WorkItemStep
  /** 1-based position in the workflow. */
  n: number
  /** The latest attempt of each of the step's tasks, in the order they were made. */
  tasks: Task[]
  /** Earlier attempts (sent back and done again), newest first. */
  earlier: Task[]
  /** Done or current, or holding tasks from an earlier round: there is something to read. */
  reviewable: boolean
}

/** The steps of an item with their tasks: latest attempt per template task, earlier attempts apart. */
export function reviewSteps(steps: WorkItemStep[], tasks: Task[]): ReviewStep[] {
  return steps.map((step, i) => {
    const own = tasks.filter(t => t.stepKey === step.key)
    const latest = new Map<string, Task>()
    for (const t of own) {
      const seen = latest.get(t.templateTaskKey)
      if (!seen || t.attempt > seen.attempt) latest.set(t.templateTaskKey, t)
    }
    const shown = new Set([...latest.values()].map(t => t.id))
    const byCreated = (a: Task, b: Task) => a.createdAt.localeCompare(b.createdAt)
    return {
      key: step.key,
      step,
      n: i + 1,
      tasks: [...latest.values()].sort(byCreated),
      earlier: own.filter(t => !shown.has(t.id)).sort((a, b) => b.attempt - a.attempt || byCreated(b, a)),
      reviewable: step.status !== 'pending' || own.length > 0,
    }
  })
}

/** The reviewable steps before and after `key` (null at either end). */
export function stepNeighbours(list: ReviewStep[], key: string): { prev: ReviewStep | null; next: ReviewStep | null } {
  const i = list.findIndex(s => s.key === key)
  if (i < 0) return { prev: null, next: null }
  const prev = [...list.slice(0, i)].reverse().find(s => s.reviewable) ?? null
  const next = list.slice(i + 1).find(s => s.reviewable) ?? null
  return { prev, next }
}

/** A step key from the page query (`?step=`), kept only when that step can be read. */
export function pickedStep(list: ReviewStep[], q: unknown): string | null {
  const key = Array.isArray(q) ? q[0] : q
  return typeof key === 'string' && list.some(s => s.key === key && s.reviewable) ? key : null
}
