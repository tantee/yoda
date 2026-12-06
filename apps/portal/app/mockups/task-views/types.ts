import type { Priority } from '@yoda/shared'
import type { StepStatus } from '~/utils/steps'

/** Sample data shapes for the task view mockups (docs/design/task-views-proposal.md). Nothing here is an API. */

export type MockFact = { text: string; source: string }
export type MockLink = { icon: string; label: string; meta: string }

export type MockBriefing = {
  /** `ai`: the AI-prepared briefing; `plain`: built without AI from the template and the inputs (noAi, sensitive). */
  mode: 'ai' | 'plain'
  what: string
  why: string
  doneWhen: string
  /** How to do it, in order. */
  how: string[]
  facts: MockFact[]
  links: MockLink[]
  /** The line under the title: sources and when it was prepared. */
  meta: string
}

export type MockCheck = { label: string; done: boolean; /** Ticked by the form itself (not by hand). */ auto?: boolean }

export type MockHint = { title: string; example: string; tips: string[]; learn: string }

export type MockTask = {
  title: string
  state: 'open' | 'in_progress' | 'accepted'
  type: 'human' | 'review' | 'approval'
  priority: Priority
  workItem: string
  project: string
  due: string
  assignee: string
  steps: { key: string; name: string; status: StepStatus }[]
  next: string
  briefing: MockBriefing
  checklist: MockCheck[]
  hint?: MockHint
  /** Questions the "ถาม AI" panel offers for this task. */
  askAi: string[]
  /** One sample exchange in the "ถาม AI" panel: the question, the answer and where the answer came from. */
  askSample: { q: string; a: string; src: string }
  /** The view's name in the workflow editor's "มุมมองงาน" list. */
  viewName: string
}
