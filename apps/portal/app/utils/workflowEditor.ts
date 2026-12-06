import { errorKey } from './errors'
import {
  CUSTOM_KEY_PREFIX,
  POLICY_FLOORS,
  viewMisfit,
  type PolicyTag,
  type SkipRule,
  type TemplateStep,
  type TemplateTask,
  type WorkflowProblemView,
  type WorkflowTemplateDef,
} from '@yoda/shared'

/**
 * The workflow editor's pure helpers (workflow customization §6.3): edits keep a definition valid where they can
 * (dependencies follow renamed, moved and removed tasks), and problems are worded per code, Thai first.
 */

export type EditorTranslate = (key: string, params?: Record<string, unknown>) => string

/** A key from words: lower-case latin letters, digits and dashes; `fallback` when the words are Thai only. */
export function slugKey(text: string, fallback = 'item'): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  return /^[a-z]/.test(s) ? s : fallback
}

/** A custom workflow key from `base`: in the custom namespace (`x-`, CUSTOM_KEY_PREFIX), at most 40 characters. */
export function customKey(base: string): string {
  const rest = base.replace(/^x-/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 36).replace(/-+$/, '')
  return `${CUSTOM_KEY_PREFIX}${rest || 'workflow'}`
}

/** A key not yet in `taken`: `base`, `base-2`, `base-3` … */
export function uniqueKey(base: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`
}

export const taskKeys = (def: WorkflowTemplateDef) => def.steps.flatMap(s => s.tasks.map(t => t.key))

export function newStep(def: WorkflowTemplateDef, name: { th: string; en: string }): TemplateStep {
  const key = uniqueKey('step', def.steps.map(s => s.key))
  return {
    key,
    name,
    tasks: [newTask(def, 'human', { th: 'งานใหม่', en: 'New task' })],
  }
}

export function newTask(def: WorkflowTemplateDef, type: TemplateTask['type'], title: { th: string; en: string }, taken: string[] = []): TemplateTask {
  const key = uniqueKey(type === 'approval' ? 'approve' : type === 'review' ? 'review' : type === 'ai' ? 'ai-task' : 'task', [...taskKeys(def), ...taken])
  const task: TemplateTask = { key, type, role: type === 'approval' ? 'PM' : 'DEV', title, instructions: title, dependsOn: [] }
  if (type === 'ai') task.capability = 'draft-text'
  return task
}

/** Changing a task's type drops the fields that type cannot have (validateTemplate's rules). */
export function retype(task: TemplateTask, type: TemplateTask['type']): TemplateTask {
  const t: TemplateTask = { ...task, type }
  if (type !== 'ai') {
    delete t.capability
    delete t.agent
    delete t.fileTemplate
  } else if (!t.capability) t.capability = 'draft-text'
  if (type !== 'human') delete t.gate
  if (type !== 'approval') delete t.heldByBlockingDefects
  if (t.role === 'REQUESTER' && type !== 'human' && type !== 'approval') t.role = 'DEV'
  // A view the new type cannot show goes back to automatic (task views D3).
  if (t.view && viewMisfit(t, t.view)) delete t.view
  return t
}

/** Removes a task; tasks depending on it depend on what it depended on instead (the order is kept). */
export function removeTask(def: WorkflowTemplateDef, stepIndex: number, key: string): void {
  const step = def.steps[stepIndex]
  if (!step) return
  const gone = step.tasks.find(t => t.key === key)
  step.tasks = step.tasks.filter(t => t.key !== key)
  for (const t of step.tasks) {
    if (!t.dependsOn.includes(key)) continue
    t.dependsOn = [...new Set([...t.dependsOn.filter(d => d !== key), ...(gone?.dependsOn ?? [])])]
  }
  pruneInputs(def)
}

/**
 * Drops the inputs (`inputs`) that no longer name a task of the same or an earlier step, or that name the task itself
 * or one it already starts after (after a task or step is removed or moved); an empty list goes.
 */
export function pruneInputs(def: WorkflowTemplateDef): void {
  const seen = new Set<string>()
  for (const s of def.steps) {
    for (const t of s.tasks) seen.add(t.key)
    for (const t of s.tasks) {
      if (!t.inputs) continue
      const keep = [...new Set(t.inputs.filter(k => seen.has(k) && k !== t.key && !t.dependsOn.includes(k)))]
      if (keep.length) t.inputs = keep
      else delete t.inputs
    }
  }
}

/** Moves a task up or down within its step; a dependency that would point forward is dropped. */
export function moveTask(def: WorkflowTemplateDef, stepIndex: number, index: number, by: -1 | 1): void {
  const step = def.steps[stepIndex]
  const to = index + by
  if (!step || to < 0 || to >= step.tasks.length) return
  const [t] = step.tasks.splice(index, 1)
  step.tasks.splice(to, 0, t!)
  const seen = new Set<string>()
  for (const x of step.tasks) {
    x.dependsOn = x.dependsOn.filter(d => seen.has(d))
    seen.add(x.key)
  }
}

export function moveStep(def: WorkflowTemplateDef, index: number, by: -1 | 1): void {
  const to = index + by
  if (to < 0 || to >= def.steps.length) return
  const [s] = def.steps.splice(index, 1)
  def.steps.splice(to, 0, s!)
  if (def.intake) def.intake.step = def.steps[0]!.key
  pruneInputs(def)
}

/** Renames a task key everywhere it is named (dependencies, inputs). */
export function renameTask(def: WorkflowTemplateDef, from: string, to: string): void {
  for (const s of def.steps) {
    for (const t of s.tasks) {
      if (t.key === from) t.key = to
      t.dependsOn = t.dependsOn.map(d => (d === from ? to : d))
      if (t.inputs) t.inputs = t.inputs.map(d => (d === from ? to : d))
    }
  }
}

/**
 * Tasks a policy floor rests on (shown locked 🔒): removing one would break a floor of a tag the workflow carries.
 */
export function floorTaskKeys(def: WorkflowTemplateDef): Set<string> {
  const out = new Set<string>()
  for (const tag of def.policyTags as PolicyTag[]) {
    if (!POLICY_FLOORS[tag].check(def)) continue
    def.steps.forEach((s, si) => {
      for (const t of s.tasks) {
        // A JSON round-trip, not structuredClone: the editor passes its reactive (Proxy) copy, which cannot be cloned.
        const without = JSON.parse(JSON.stringify(def)) as WorkflowTemplateDef
        without.steps[si]!.tasks = without.steps[si]!.tasks.filter(x => x.key !== t.key)
        if (!POLICY_FLOORS[tag].check(without)) out.add(t.key)
      }
    })
  }
  return out
}

/**
 * Groups a step's tasks into rows that run side by side (ทำพร้อมกัน): a task with no dependency starts with the
 * step; one that depends on others starts after the last of them.
 */
export function parallelRows(step: TemplateStep): TemplateTask[][] {
  const level = new Map<string, number>()
  const rows: TemplateTask[][] = []
  for (const t of step.tasks) {
    const l = t.dependsOn.length ? Math.max(...t.dependsOn.map(d => (level.get(d) ?? 0) + 1)) : 0
    level.set(t.key, l)
    ;(rows[l] ??= []).push(t)
  }
  return rows.filter(Boolean)
}

export function problemsAt(problems: WorkflowProblemView[], step?: string, task?: string): WorkflowProblemView[] {
  return problems.filter(p => (task ? p.task === task : step ? p.step === step && !p.task : !p.step && !p.task))
}

/** A problem in words: the editor's wording for its code (Thai first), else the server's English. */
export function problemText(p: WorkflowProblemView, t: EditorTranslate): string {
  const key = `workflowEditor.problem.${p.code}`
  const params: Record<string, string> = { ...(p.params ?? {}), task: p.task ?? '', step: p.step ?? '' }
  if (params.tag) params.tag = t(`policyTag.${params.tag}`)
  const text = t(key, params)
  return text === key ? p.message : text
}

export function ruleText(rule: SkipRule, t: EditorTranslate): string {
  switch (rule.fact) {
    case 'request-type':
      return t('workflowEditor.rule.requestTypeIs', { types: rule.in.map(x => t(`requestType.${x}`)).join(', ') })
    case 'priority':
      return t('workflowEditor.rule.priorityIs', { values: rule.in.map(x => t(`priority.${x}`)).join(', ') })
    default:
      return t(`workflowEditor.rule.${rule.fact}`)
  }
}

/** The kinds of task the editor offers, with the icon of each (the proposal's legend). */
export const TASK_ICONS: Record<TemplateTask['type'], string> = {
  human: 'mdi-account-outline',
  review: 'mdi-eye-outline',
  approval: 'mdi-check-decagram-outline',
  ai: 'mdi-robot-outline',
}

export function taskIcon(t: TemplateTask): string {
  if (t.gate) return 'mdi-cog-outline'
  if (t.capability === 'agent') return 'mdi-wrench-outline'
  return TASK_ICONS[t.type]
}

/** Runner-backed tasks may name a file template (a runner capability or an agent). */
export const runnerBacked = (t: TemplateTask) => t.type === 'ai' && !!t.capability && t.capability !== 'draft-text'

const WORKFLOW_REASONS = [
  'duplicate_key', 'workflow_problems', 'invalid_definition', 'invalid_file', 'draft_stale', 'not_published', 'clone_scope',
  'key_mismatch', 'no_base_update', 'extension_only_template', 'unknown_workflow', 'project_required',
]

/** An editor request's failure in words: the workflow reasons, with the first problems; else the shared wording. */
export function workflowErrorText(e: unknown, t: EditorTranslate): string {
  const data = (e as { data?: { reason?: string; problems?: WorkflowProblemView[] } })?.data
  const reason = data?.reason
  if (reason && WORKFLOW_REASONS.includes(reason)) {
    const head = t(`workflowEditor.error.${reason}`)
    const problems = (data?.problems ?? []).slice(0, 3).map(p => problemText(p, t))
    return problems.length ? `${head}: ${problems.join(' · ')}` : head
  }
  return t(errorKey(e))
}
