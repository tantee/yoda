import {
  adaptDefinition,
  BoardColumn,
  libraryStep,
  type BoardItem,
  type ItemAdaptations,
  type LocalizedText,
  type Priority,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { HEALTH_RULES } from './health.js'

/** An active work item as the board reads it. */
export type BoardRow = {
  id: string
  templateId: string
  adaptations: ItemAdaptations
  title: string
  priority: string
  targetDate: string | null
  currentStepKey: string | null
  ownerId: string
  ownerName: string
  overdue: boolean
  idleDays: number
  waitsAssign: boolean
  waitsStep: boolean
  waitsPm: boolean
}

type Step = { key: string; name: LocalizedText }

/** The column of items whose step is in no known workflow. Its name is shown as it is, like any step's. */
const NO_STEP: LocalizedText = { th: 'ไม่ระบุขั้นตอน', en: 'No step' }

export const priorityRank = (p: string) => ({ urgent: 0, high: 1, normal: 2, low: 3 })[p as Priority] ?? 4
const FAR = '9999-12-31'

const plain = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
/** Two workflows' steps are one column when they share the key and a name; the same key alone may mean other work. */
const sameStep = (a: Step, b: Step) =>
  a.key === b.key && (plain(a.name.th) === plain(b.name.th) || plain(a.name.en) === plain(b.name.en))

/**
 * Adds a workflow's steps to the columns, keeping its order: a step not there yet goes just before the workflow's next
 * step that is, or last when none follows.
 */
function mergeSteps(columns: Step[], steps: Step[]): void {
  let from = 0
  steps.forEach((step, i) => {
    const at = columns.findIndex((c) => sameStep(c, step))
    if (at >= 0) {
      from = Math.max(from, at + 1)
      return
    }
    const next = columns.findIndex((c, x) => x >= from && steps.slice(i + 1).some((s) => sameStep(c, s)))
    const to = next < 0 ? columns.length : next
    columns.splice(to, 0, { key: step.key, name: step.name })
    from = to + 1
  })
}

/** The item's current step, or null when it has none or no workflow knows it. */
function stepOf(row: BoardRow, steps: Step[]): Step | null {
  const key = row.currentStepKey
  if (key === null) return null
  // An added step whose anchor is gone from the workflow is not in the adapted definition, but its name is known.
  return steps.find((s) => s.key === key) ?? (key.startsWith('added-') ? libraryStep(key.slice('added-'.length)) : null)
}

/**
 * The project board: every given item in exactly one column, none left out. The columns are the steps of the workflows
 * the items run (with the steps added to each item), in workflow order; items with no known step come last, in a column
 * of their own. In a column: most urgent first, then earliest due.
 */
export function buildBoard(rows: BoardRow[], definitions: Map<string, WorkflowTemplateDef>): BoardColumn[] {
  const stepsOf = (r: BoardRow, a: ItemAdaptations | null): Step[] => {
    const def = definitions.get(r.templateId)
    return def ? adaptDefinition(def, a).steps : []
  }
  const placed = rows.map((row) => {
    const steps = stepsOf(row, row.adaptations)
    return { row, steps, step: stepOf(row, steps) }
  })

  const columns: Step[] = []
  // The workflows themselves first, in the order of their first item, so the board is stable; then what items added.
  const seen = new Set<string>()
  for (const { row } of placed) {
    if (seen.has(row.templateId)) continue
    seen.add(row.templateId)
    mergeSteps(columns, stepsOf(row, null))
  }
  for (const { row, steps, step } of placed) {
    if (row.adaptations.added.length) mergeSteps(columns, steps)
    if (step) mergeSteps(columns, [step])
  }

  const cards = new Map<Step | null, BoardItem[]>()
  const sorted = [...placed].sort(
    ({ row: a }, { row: b }) =>
      priorityRank(a.priority) - priorityRank(b.priority) ||
      (a.targetDate ?? FAR).localeCompare(b.targetDate ?? FAR),
  )
  for (const { row, step } of sorted) {
    const column = step ? (columns.find((c) => sameStep(c, step)) ?? null) : null
    const card: BoardItem = {
      id: row.id,
      title: row.title,
      priority: row.priority as Priority,
      targetDate: row.targetDate,
      overdue: row.overdue,
      ownerId: row.ownerId,
      ownerName: row.ownerName,
      stuckDays: row.idleDays >= HEALTH_RULES.stuckDays ? row.idleDays : null,
      waiting: [...(row.waitsAssign ? ['assign' as const] : []), ...(row.waitsStep ? ['step' as const] : []), ...(row.waitsPm ? ['pm' as const] : [])],
    }
    cards.set(column, [...(cards.get(column) ?? []), card])
  }
  const board = columns.map((c) => BoardColumn.parse({ stepKey: c.key, stepName: c.name, items: cards.get(c) ?? [] }))
  const lost = cards.get(null)
  if (lost) board.push(BoardColumn.parse({ stepKey: null, stepName: NO_STEP, items: lost }))
  return board
}
