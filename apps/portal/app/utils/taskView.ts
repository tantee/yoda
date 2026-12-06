import {
  emptyViewData,
  type BriefingDiagram,
  type BriefingSource,
  questionsFromText,
  viewChecks,
  viewHasForm,
  type LocalizedText,
  type QuestionsData,
  type RequirementsData,
  type TaskInput,
  type TaskViewData,
  type TaskViewKey,
  type TaskWithContext,
  type VerifyData,
} from '@yoda/shared'
import { checklistCases } from '~/utils/testCases'

/**
 * Task views phase A (docs/design/task-views-proposal.md): the pure decisions behind the task page's frame: which
 * form a task shows, the data it starts from, its done-when items, the one next action and the plain briefing.
 */

type ViewTask = Pick<TaskWithContext, 'view' | 'type' | 'inputs' | 'checklist'>

/** The questions a ถาม-ตอบ task asks: an input's open questions (a requirements form), else those in the inputs' text. */
export function questionsOf(inputs: readonly TaskInput[]): string[] {
  for (const i of inputs) {
    const data = i.result.data
    if (data?.view === 'requirements' && data.openQuestions.some(q => q.trim())) return data.openQuestions.filter(q => q.trim())
  }
  for (const i of [...inputs].reverse()) {
    const found = questionsFromText(i.result.text)
    if (found.length) return found
  }
  return []
}

/**
 * The form the task shows, or null for the text box: the view must have a form in this version, a ถาม-ตอบ task needs
 * questions to answer and a testing task needs test cases to check.
 */
export function formViewOf(task: ViewTask, requester: boolean): TaskViewKey | null {
  // A person's task whose own view has no form yet (deploy, text…) still checks the test cases it is handed.
  if (!viewHasForm(task.view)) return task.type === 'human' && checklistCases(task.inputs, requester).length ? 'verify' : null
  if (task.view === 'questions' && !questionsOf(task.inputs).length) return null
  if (task.view === 'verify' && !checklistCases(task.inputs, requester).length) return null
  // An approval also needs a decision task (a template may name it on a person's task only by mistake).
  if (task.view === 'approval' && task.type !== 'review' && task.type !== 'approval') return null
  return task.view
}

const story = (n: number) => ({ id: `US-${n}`, role: '', want: '', so: '', ac: [{ id: `AC-${n}.1`, text: '' }, { id: `AC-${n}.2`, text: '' }] })

/** The data a form starts from: the earlier result's fields when there are some, else what the inputs give. */
export function initialViewData(task: ViewTask, requester: boolean): TaskViewData | null {
  const view = formViewOf(task, requester)
  if (!view) return null
  switch (view) {
    case 'requirements': {
      const earlier = task.inputs.map(i => i.result.data).find((d): d is RequirementsData => d?.view === 'requirements')
      return earlier ? structuredClone(earlier) : { ...(emptyViewData('requirements') as RequirementsData), stories: [story(1)] }
    }
    case 'questions':
      return { view, version: 1, answers: questionsOf(task.inputs).map(question => ({ question, answer: '', teamDecides: false })) }
    case 'verify':
      return { view, version: 1, cases: checklistCases(task.inputs, requester).map(c => ({ id: c.id, title: c.title, status: 'not-run', note: '' })) }
    default:
      return emptyViewData(view)
  }
}

/**
 * A saved draft over the fresh start: the draft wins, but a list the inputs decide (questions, test cases) follows the
 * inputs, keeping what was filled for the items still there.
 */
export function mergeDraft(fresh: TaskViewData | null, draft: TaskViewData | null | undefined): TaskViewData | null {
  if (!fresh) return null
  if (!draft || draft.view !== fresh.view) return fresh
  if (fresh.view === 'questions') {
    const saved = (draft as QuestionsData).answers
    return { ...fresh, answers: fresh.answers.map(a => saved.find(s => s.question === a.question) ?? a) }
  }
  if (fresh.view === 'verify') {
    const saved = (draft as VerifyData).cases
    return { ...fresh, cases: fresh.cases.map(c => saved.find(s => s.id === c.id) ?? c) }
  }
  return draft
}

/** One done-when item: checked by the form (`auto`) or ticked by hand (`index` into the template's checklist). */
export type CheckItem = { key: string; label: string; done: boolean; auto: boolean; index?: number }

export function checkItems(task: Pick<TaskWithContext, 'checklist'>, data: TaskViewData | null, ticked: readonly number[], locale: string): CheckItem[] {
  const lang = locale === 'en' ? 'en' : 'th'
  return [
    ...viewChecks(data).map(c => ({ key: `view.${c.key}`, label: c.label[lang], done: c.done, auto: true })),
    ...task.checklist.map((l: LocalizedText, index) => ({ key: `tpl.${index}`, label: l[lang], done: ticked.includes(index), auto: false, index })),
  ]
}

/**
 * The one next action (proposal §3.1), as an i18n key and its values: the first unmet item, else "send" (or decide),
 * else "start" for a task not started. Done tasks have none.
 */
export function nextAction(
  task: Pick<TaskWithContext, 'state' | 'type'>,
  items: readonly CheckItem[],
  opts: { assignee: boolean; requester: boolean },
): { key: string; params?: Record<string, string> } | null {
  if (task.state !== 'open' && task.state !== 'in_progress') return null
  if (!opts.assignee) return { key: 'taskView.next.notYours' }
  const decides = task.type === 'review' || task.type === 'approval'
  const who = opts.requester ? 'requester' : 'staff'
  const todo = items.find(i => !i.done)
  if (todo) return { key: `taskView.next.${who}.finish`, params: { item: todo.label } }
  if (decides) return { key: `taskView.next.${who}.decide` }
  return { key: `taskView.next.${who}.send` }
}

/** The plain briefing (§5.5): built from the template and the inputs, without AI. */
export type PlainBriefing = { what: string; why: string; doneWhen: string[]; how: string[]; sources: { key: string; title: string; kind: string | null }[] }

/** The first paragraph of the work item's description: why the work exists. */
export function firstParagraph(text: string | null | undefined, max = 400): string {
  const para = (text ?? '').trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  return para.length > max ? `${para.slice(0, max - 1)}…` : para
}

export function plainBriefing(
  task: Pick<TaskWithContext, 'instructions' | 'inputs'>,
  opts: { description?: string | null; items: readonly CheckItem[]; how: string[]; locale: string },
): PlainBriefing {
  const lang = opts.locale === 'en' ? 'en' : 'th'
  return {
    what: task.instructions[lang],
    why: firstParagraph(opts.description),
    doneWhen: opts.items.map(i => i.label),
    how: opts.how,
    sources: task.inputs.map(i => ({ key: i.templateTaskKey, title: i.title[lang], kind: i.kind ?? null })),
  }
}

/** The anchor of an input card, for the briefing's links. */
export const inputAnchor = (key: string) => `input-${key}`

/** Where a briefing source opens (phase B): an input's card, the work item, a knowledge entry, or the inputs. */
export function sourceLink(s: Pick<BriefingSource, 'kind' | 'key' | 'entryId'> & { department?: boolean }, ctx: { workItemId: string; projectId: string }): { to?: string; href?: string } {
  switch (s.kind) {
    case 'input':
      return s.key ? { href: `#${inputAnchor(s.key)}` } : { href: '#task-inputs' }
    case 'request':
      return { to: `/work-items/${ctx.workItemId}` }
    case 'knowledge':
      if (!s.entryId) return {}
      // A department entry belongs to no project: it opens in the shared space's knowledge tab.
      return s.department ? { to: `/shared?tab=knowledge&entry=${s.entryId}` } : { to: `/projects/${ctx.projectId}/knowledge/${s.entryId}` }
    case 'attachment':
      return { href: '#task-inputs' }
    default:
      return { href: '#task-instructions' }
  }
}

/** The icon of a briefing source. */
export const SOURCE_ICONS: Record<BriefingSource['kind'], string> = {
  request: 'mdi-message-text-outline',
  feedback: 'mdi-undo-variant',
  input: 'mdi-file-document-outline',
  attachment: 'mdi-paperclip',
  knowledge: 'mdi-book-open-variant',
}

/**
 * A small diagram laid out in columns (phase B, D8): each node one column right of its furthest parent, so a flow
 * reads left to right; a cycle stops at the node count. Positions are in grid cells.
 */
export function diagramLayout(d: BriefingDiagram): { nodes: (BriefingDiagram['nodes'][number] & { col: number; row: number })[]; cols: number; rows: number } {
  const level = new Map(d.nodes.map(n => [n.id, 0]))
  for (let pass = 0; pass < d.nodes.length; pass++) {
    let moved = false
    for (const e of d.edges) {
      const want = (level.get(e.from) ?? 0) + 1
      if (want < d.nodes.length && want > (level.get(e.to) ?? 0)) {
        level.set(e.to, want)
        moved = true
      }
    }
    if (!moved) break
  }
  const rowsUsed = new Map<number, number>()
  const nodes = d.nodes.map((n) => {
    const col = level.get(n.id) ?? 0
    const row = rowsUsed.get(col) ?? 0
    rowsUsed.set(col, row + 1)
    return { ...n, col, row }
  })
  return { nodes, cols: Math.max(...nodes.map(n => n.col)) + 1, rows: Math.max(...rowsUsed.values()) }
}
