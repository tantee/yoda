import { z } from 'zod'
import { ProjectRole } from './projects.js'
import { Attachment, TaskCaptureKind } from './knowledge.js'
import { ActorKind } from './actors.js'
import { KudosInput } from './motivation.js'
import { Proposal } from './proposals.js'
import { TaskRunSummary } from './runners.js'
import { DefectReportView } from './extension.js'
import { StepFilesState } from './agent-tasks.js'
import { RunTests } from './run-tests.js'
import { WaitReason } from './runner-queue.js'
import { TaskViewData, TaskViewKey, TestCaseMark, viewMisfit } from './task-views.js'
import { WorkspaceKind, WorkspaceRef } from './workspace.js'
import { TodoTeamInfo } from './workspace-team.js'

export { ActorKind }

const uuid = z.string().uuid()
const keyRe = /^[a-z0-9-]+$/

export const LocalizedText = z.object({ th: z.string().min(1), en: z.string().min(1) })
export type LocalizedText = z.infer<typeof LocalizedText>

/** Text the workflow editor fills in Thai, English or both (each up to `max` characters). */
const EditorText = (max: number) => z.object({ th: z.string().trim().max(max).default(''), en: z.string().trim().max(max).default('') })
/** Editor text with one language missing falls back to the other; with neither it is nothing. */
function filledText(x: { th: string; en: string }): LocalizedText | null {
  return x.th || x.en ? { th: x.th || x.en, en: x.en || x.th } : null
}

export const TaskType = z.enum(['ai', 'human', 'review', 'approval'])
export type TaskType = z.infer<typeof TaskType>
export const TaskExecutor = z.enum(['ai', 'human'])
export type TaskExecutor = z.infer<typeof TaskExecutor>
// `submitted` is reserved for plan 7 runner results; plan 2 submits resolve immediately.
export const TaskState = z.enum(['proposed', 'open', 'in_progress', 'submitted', 'accepted', 'rejected'])
export type TaskState = z.infer<typeof TaskState>
/** States in which a task is still in play (not yet accepted or rejected). */
export const ACTIVE_TASK_STATES = ['proposed', 'open', 'in_progress', 'submitted'] as const satisfies readonly TaskState[]
export const Priority = z.enum(['low', 'normal', 'high', 'urgent'])
export type Priority = z.infer<typeof Priority>
export const WorkItemState = z.enum(['active', 'done', 'cancelled'])
export type WorkItemState = z.infer<typeof WorkItemState>

/** A calendar date, `YYYY-MM-DD` (a real date: `2026-02-30` is refused). */
export const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
  }, 'invalid date')
export type IsoDate = z.infer<typeof IsoDate>

/**
 * Gates Yoda completes itself: `test-deployment` once the merged change is on the test environment; `infra-change`
 * once an infrastructure change linked to the work item is done (applied and verified, or recorded).
 */
export const TaskGate = z.enum(['test-deployment', 'infra-change'])
export type TaskGate = z.infer<typeof TaskGate>

export const TaskCapability = z.enum(['draft-text', 'analyze-repo', 'code-change', 'run-tests', 'agent'])
export type TaskCapability = z.infer<typeof TaskCapability>

/** Project roles plus REQUESTER: the person who asked for the work. */
export const TemplateRole = z.enum([...ProjectRole.options, 'REQUESTER'])
export type TemplateRole = z.infer<typeof TemplateRole>

/**
 * A condition over facts Yoda knows (workflow library §8.1), never the AI's opinion: the request type it was filed as,
 * its priority, whether it has a linked repository or the project a test environment, whether the requester confirmed
 * a chat summary. An optional step or task is skipped when any of its rules holds as it opens.
 */
export const SkipRule = z.discriminatedUnion('fact', [
  z.object({ fact: z.literal('request-type'), in: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)).min(1).max(20) }),
  z.object({ fact: z.literal('priority'), in: z.array(Priority).min(1) }),
  z.object({ fact: z.literal('no-repository') }),
  z.object({ fact: z.literal('no-test-environment') }),
  z.object({ fact: z.literal('intake-confirmed') }),
])
export type SkipRule = z.infer<typeof SkipRule>
export const SKIP_FACTS = ['request-type', 'priority', 'no-repository', 'no-test-environment', 'intake-confirmed'] as const
export type SkipFact = (typeof SKIP_FACTS)[number]

/** The key outputs a template task may produce (`TemplateTask.produces`). */
export const TaskOutput = z.enum(['requirements', 'design', 'test-cases'])
export type TaskOutput = z.infer<typeof TaskOutput>

export const TemplateTask = z.object({
  key: z.string().regex(keyRe),
  type: TaskType,
  role: TemplateRole,
  title: LocalizedText,
  instructions: LocalizedText,
  dependsOn: z.array(z.string()).default([]),
  /**
   * What this task reads without waiting for it: the keys of tasks of an earlier step, or of another task of its own
   * step, whose latest accepted results it gets as inputs (beside its `dependsOn` ones). A task of the same step may
   * still be running when this one opens: its result shows (and goes to a runner) once accepted (see `taskInputKeys`).
   */
  inputs: z.array(z.string()).max(20).optional(),
  /**
   * The key output this task's result is: the requirements, the design or the test cases. A task with no inputs of
   * its own reads the earlier steps' requirements and design (`taskInputKeys`); test cases are the acceptance checklist
   * of the code change and of the tests that verify it.
   */
  produces: TaskOutput.optional(),
  /**
   * The page this task shows (task views D3): a form made for its kind of work, the text box always one tab away.
   * Absent: inferred from the task's key and type (`inferTaskView`).
   */
  view: TaskViewKey.optional(),
  /**
   * Done-when items the person ticks by hand, shown with the view's own checks (at most ten, 300 characters a
   * language). An item written in one language shows that text in both; an empty item is dropped.
   */
  checklist: z.array(EditorText(300)).max(10).transform((list) => list.map(filledText).filter((x): x is LocalizedText => !!x)).optional(),
  /** A short example of a good result, for the "ตัวอย่างคำตอบที่ดี" card (else the view's default); 2,000 a language. */
  example: EditorText(2000).transform((x) => filledText(x) ?? undefined).optional(),
  /** `false`: no AI briefing for this task (the plain one stays; task views §7.5). */
  briefing: z.literal(false).optional(),
  capability: TaskCapability.optional(),
  /**
   * `capability: "agent"` only: the agent task queued when the step opens (agent tasks §4). `preset` is a built-in
   * preset key (`explore`, `investigate`) or a department preset's key; `goal` is what to ask, with the work item
   * as context. The step task is done when a person keeps the result; it is skipped at once (with a note) when the
   * task needs the code and the project has no linked repository or no runner that takes agent tasks.
   */
  agent: z
    .object({
      preset: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
      goal: LocalizedText,
      web: z.boolean().default(true),
    })
    .optional(),
  /**
   * 1.117.24, a read-only check on a `draft-text` task: the project's own deep AI model does it when one is set and
   * usable, else a runner does the task's `agent` block (its result is kept by itself), else a person. Its result shows
   * on the task at once. It reads the results of every earlier step (`taskInputKeys`).
   */
  runBy: z.literal('deep-or-runner').optional(),
  /**
   * A gate Yoda completes itself (human tasks only): `test-deployment` is accepted by the system once the work
   * item's merged change is deployed to the project's test environment, or at once when the project has none.
   * A person may still complete it by hand (tested elsewhere).
   */
  gate: TaskGate.optional(),
  /** Approval tasks only: refused while a defect found testing this item blocks its release (D9). */
  heldByBlockingDefects: z.boolean().optional(),
  /**
   * Runner-backed steps (a runner capability, or `agent`): the key of a library template (the project's, else the
   * department's) the runner copies into `in/templates/`; the agent fills it, keeping its layout, and hands the filled
   * copy back through `out/`. A key with no live template is ignored.
   */
  fileTemplate: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,39}$/)
    .optional(),
  /**
   * Service level (workflow library §5.4): the assignee should start within `respondMinutes` and finish within
   * `completeHours` of the task opening. Past either, Yoda reminds the assignee and tells the project's PMs once.
   */
  sla: z
    .object({
      respondMinutes: z.number().int().min(1).max(10_080).optional(),
      completeHours: z.number().int().min(1).max(2_160).optional(),
    })
    .refine((v) => v.respondMinutes !== undefined || v.completeHours !== undefined, 'sla needs a limit')
    .optional(),
  /**
   * 1.52: the task designs screens: its page offers "ให้ runner ออกแบบหน้าจอ" (the `ui-mockup` agent preset, started on
   * this task; its screenshots show as a gallery here). To have every run design them, make the task an agent step
   * with `agent.preset: "ui-mockup"` instead.
   */
  uiMockup: z.boolean().optional(),
  /**
   * 1.89.0 (docs/design/requirements-workspace.md): a person's task worked in the requirements workspace: its page
   * offers "เปิดพื้นที่ทำงานข้อกำหนด", and the hand-off submits the SRS made from the agreed version.
   * 1.92.0, `design`: the SA's design workspace. On a staff review or approval task the workspace opens to read and pin
   * comments (the DEV review of the design); on a `draft-text` AI task the AI drafts the design's first version in it.
   */
  workspace: WorkspaceKind.optional(),
  /**
   * 1.94.0: when the task starts, Yoda's AI drafts the requirement in its workspace (the first version after the seed),
   * so the step needs no separate AI draft task; the BA asks the requester from the workspace. Workspace tasks only.
   */
  aiDraft: z.boolean().optional(),
  /** May be skipped by its rules (`skipWhen`, any holds): accepted at once with a note, its dependents go on. */
  optional: z.boolean().optional(),
  skipWhen: z.array(SkipRule).max(5).optional(),
  /**
   * Knowledge capture (1.48): when this task is accepted, Yoda drafts project knowledge of this kind from the step's
   * work (`requirements`, `design`, `tests` on a review, approval or human task); `code` on a code-change task drafts
   * when the item's code merges.
   */
  capture: TaskCaptureKind.optional(),
})
export type TemplateTask = z.infer<typeof TemplateTask>

export const TemplateStep = z.object({
  key: z.string().regex(keyRe),
  name: LocalizedText,
  /** What the requester sees for this step ("ทีมกำลังเตรียมข้อมูล"); the portal's glossary or `name` otherwise. */
  requesterName: LocalizedText.optional(),
  /** Skipped as a whole when one of its rules holds as the item reaches it (never the first or the last step). */
  optional: z.boolean().optional(),
  skipWhen: z.array(SkipRule).max(5).optional(),
  /**
   * Send back (large projects D14): the earlier steps a person working this step may send the item back to, with a
   * reason. When the target step is done the item returns here; approvals in between are done again.
   */
  sendBackTo: z.array(z.string().regex(keyRe)).max(10).optional(),
  /** How often the item may be sent back along one edge before only a PM may do it again (default 3). */
  maxSendBacks: z.number().int().min(1).max(10).optional(),
  /**
   * Development phases (1.53.0): when the item has a confirmed phase plan, this step runs once per phase, each phase
   * as its own work item with its own branch and merge request; the step is done when every phase is. Only a step
   * with a `code-change` task, at most one per workflow.
   */
  repeatPerPhase: z.boolean().optional(),
  tasks: z.array(TemplateTask).min(1),
})
export type TemplateStep = z.infer<typeof TemplateStep>

/**
 * A kind of new request the secretary's intake tells apart. Request types are declared by the workflows that serve
 * them (`intake.types`), so a new workflow can add one; the built-in library's are BUILTIN_REQUEST_TYPES.
 */
export const IntakeRequestType = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)
export type IntakeRequestType = z.infer<typeof IntakeRequestType>
export const BUILTIN_REQUEST_TYPES = [
  'bug',
  'small-change',
  'change',
  'feature',
  'data',
  'access',
  'infra',
  'document',
  'research',
  'release',
  'incident',
  'task',
] as const

/**
 * Policy tags (workflow library D5): each names approvals a workflow must keep (POLICY_FLOORS). A request that
 * needs a tag can only go to a workflow that carries it; customization cannot remove a floor.
 */
export const PolicyTag = z.enum(['clinical', 'patient-data', 'production', 'access'])
export type PolicyTag = z.infer<typeof PolicyTag>

/**
 * One piece of information the secretary's intake collects for a request type. `text` is free text, `urgency`
 * one of the priorities (it becomes the work item's priority once the person confirms), `attachments` is
 * satisfied by files the person attached in the chat. `choices` are suggested answers shown as buttons.
 */
export const IntakeField = z.object({
  key: z.string().regex(/^[a-z0-9_]+$/),
  label: LocalizedText,
  kind: z.enum(['text', 'urgency', 'attachments']).default('text'),
  required: z.boolean().default(true),
  choices: z.array(LocalizedText).max(6).default([]),
})
export type IntakeField = z.infer<typeof IntakeField>

/**
 * A template's chat intake: the request types it serves with the fields each needs, and the step (the first)
 * whose tasks the AI may complete from a confirmed summary in `auto-assign` projects.
 */
export const TemplateIntake = z.object({
  step: z.string().regex(keyRe),
  types: z
    .array(z.object({ type: IntakeRequestType, label: LocalizedText, fields: z.array(IntakeField).min(1) }))
    .min(1),
})
export type TemplateIntake = z.infer<typeof TemplateIntake>

export const WorkflowTemplateDef = z.object({
  key: z.string().regex(keyRe),
  name: LocalizedText,
  /** When to use it, in a sentence: shown in the create dialog and given to the AI that suggests a workflow. */
  description: LocalizedText.optional(),
  /**
   * How heavy the workflow is, 1 (a few hours, one approval) to 5 (requirements, design, release): the AI may not
   * apply a lighter workflow than the project default for the request type on its own (D3).
   */
  weight: z.number().int().min(1).max(5).default(3),
  /** The policy floors this workflow keeps (POLICY_FLOORS); validated. */
  policyTags: z.array(PolicyTag).default([]),
  /**
   * D12 (incidents): a request confirmed in the chat starts at once, even in `propose` projects and for requesters,
   * and leaves its first step without a step-advance proposal; the project's PMs are told.
   */
  fastTrack: z.boolean().optional(),
  /** Knowledge capture (1.48): answers to questions, send-backs and PM decisions become ข้อตัดสินใจ drafts (default on). */
  captureDecisions: z.boolean().optional(),
  steps: z.array(TemplateStep).min(1),
  intake: TemplateIntake.optional(),
})
export type WorkflowTemplateDef = z.infer<typeof WorkflowTemplateDef>

/**
 * Where a floor approval may sit (security review of PR #101): never in the first (intake) step, where the AI may
 * complete tasks and nothing has been done yet; never optional or in an optional step; and after every task that
 * changes the system (an AI task other than a text draft, a test deployment): in a later step, or in the same step
 * depending on it (directly or through other tasks).
 */
function floorPlaced(def: WorkflowTemplateDef, stepIndex: number, task: TemplateTask): boolean {
  const step = def.steps[stepIndex]!
  if (stepIndex === 0 || step.optional || task.optional) return false
  const deps = new Map(step.tasks.map((t) => [t.key, t.dependsOn] as const))
  const before = new Set<string>()
  const walk = (k: string) => {
    for (const d of deps.get(k) ?? []) if (!before.has(d)) (before.add(d), walk(d))
  }
  walk(task.key)
  return def.steps.every((s, si) => s.tasks.every((t) => !changesSystem(t) || si < stepIndex || (si === stepIndex && before.has(t.key))))
}

/** A task that changes the system a floor approval must come after: an AI task other than a text draft, a test deployment. */
export function changesSystem(t: TemplateTask): boolean {
  return (t.type === 'ai' && !!t.capability && t.capability !== 'draft-text') || t.gate === 'test-deployment'
}

/** The tasks of `def` that count for `tag`'s floor (each placed where floorPlaced allows); empty when none do. */
export function floorTasks(def: WorkflowTemplateDef, tag: PolicyTag): TemplateTask[] {
  const out: TemplateTask[] = []
  const approvals = (role: string, extra: (t: TemplateTask) => boolean = () => true) =>
    def.steps.flatMap((s, si) => s.tasks.filter((t) => t.type === 'approval' && t.role === role && extra(t) && floorPlaced(def, si, t)))
  const firstStepOwner = () => (def.steps[0]?.tasks ?? []).filter((t) => t.type === 'approval' && t.role === 'OWNER' && !t.optional)
  switch (tag) {
    case 'clinical':
      out.push(...approvals('QC', (t) => t.heldByBlockingDefects === true))
      break
    case 'patient-data':
    case 'access':
      out.push(...firstStepOwner())
      break
    case 'production': {
      const gates = def.steps.flatMap((s) => (s.optional ? [] : s.tasks.filter((t) => t.gate === 'infra-change' && !t.optional)))
      const qc = approvals('QC')
      const pm = approvals('PM')
      if (qc.length && pm.length) out.push(...qc, ...pm)
      out.push(...gates)
      break
    }
  }
  return out
}

/** Keys of the tasks any of `def`'s policy floors rest on: never skipped, never completed by the AI. */
export function floorApprovalKeys(def: WorkflowTemplateDef): Set<string> {
  return new Set(def.policyTags.flatMap((tag) => floorTasks(def, tag).map((t) => t.key)))
}

/** What each policy tag requires of a workflow, in words (the editor and errors) and as a check. */
export const POLICY_FLOORS: Record<PolicyTag, { th: string; en: string; check: (def: WorkflowTemplateDef) => boolean }> = {
  clinical: {
    th: 'ต้องมีการอนุมัติขึ้นระบบโดย QC ที่ถูกระงับเมื่อมีข้อบกพร่องร้ายแรง หลังงานแก้ไขระบบทั้งหมด ไม่อยู่ในขั้นแรก และข้ามไม่ได้',
    en: 'a QC release approval held by blocking defects, after every task that changes the system, outside the first step and never optional',
    check: (def) => floorTasks(def, 'clinical').length > 0,
  },
  'patient-data': {
    th: 'ต้องให้เจ้าของข้อมูล (OWNER) อนุมัติในขั้นแรก ก่อนเริ่มทำงาน',
    en: 'a data owner (OWNER) approval in the first step, before any work',
    check: (def) => floorTasks(def, 'patient-data').length > 0,
  },
  production: {
    th: 'ต้องมีการอนุมัติโดย QC และ PM หลังงานแก้ไขระบบทั้งหมด ไม่อยู่ในขั้นแรก และข้ามไม่ได้ หรือผ่านกฎอนุมัติของการเปลี่ยนแปลงโครงสร้างพื้นฐาน',
    en: 'QC and PM approvals after every task that changes the system, outside the first step and never optional, or the infrastructure change approval rules (an infra-change gate)',
    check: (def) => floorTasks(def, 'production').length > 0,
  },
  access: {
    th: 'ต้องให้เจ้าของระบบ (OWNER) อนุมัติในขั้นแรก',
    en: 'a system owner (OWNER) approval in the first step',
    check: (def) => floorTasks(def, 'access').length > 0,
  },
}

/** Request types that always need a policy tag on the workflow serving them. */
export const REQUEST_TYPE_FLOORS: Record<string, PolicyTag[]> = {
  access: ['access'],
  data: ['patient-data'],
  infra: ['production'],
  release: ['production'],
}

const allTasks = (def: WorkflowTemplateDef) => def.steps.flatMap((s) => s.tasks)

/** The workflow changes code (an AI code change or a test deployment): in clinical projects it needs `clinical`. */
export function changesCode(def: WorkflowTemplateDef): boolean {
  return allTasks(def).some((t) => t.capability === 'code-change' || t.gate === 'test-deployment')
}

/** Policy tags a workflow lacks for `required` (empty: it may serve the request). */
export function missingFloors(def: Pick<WorkflowTemplateDef, 'policyTags'>, required: readonly PolicyTag[]): PolicyTag[] {
  return required.filter((t) => !def.policyTags.includes(t))
}

/** Executor is derived from the task type: only `ai` tasks run on AI. */
export function executorFor(type: TaskType): TaskExecutor {
  return type === 'ai' ? 'ai' : 'human'
}

/**
 * One problem with a workflow definition: a stable `code` (the portal words it, Thai first), where it is (`step`,
 * `task`), the values the words need (`params`) and an English message (logs, seed errors, the API). `error`s refuse
 * publishing; `warning`s are shown only.
 */
export type WorkflowProblem = {
  code: string
  severity: 'error' | 'warning'
  step?: string
  task?: string
  params?: Record<string, string>
  message: string
}

/** The definition as it runs when every optional step and task is skipped (the lightest it can get). */
export function withoutOptional(def: WorkflowTemplateDef): WorkflowTemplateDef {
  const steps = def.steps
    .filter((s) => !s.optional)
    .map((s) => ({ ...s, tasks: s.tasks.filter((t) => !t.optional) }))
    .filter((s) => s.tasks.length > 0)
  return { ...def, steps: steps.length ? steps : def.steps.slice(0, 1).map((s) => ({ ...s, tasks: [] })) }
}

/**
 * The structural checks every workflow passes (built-in or customized): keys, dependencies, task kinds, the policy
 * floors of its tags (also when every optional part is skipped: a skip rule can never drop a floor), the floors of
 * the request types it serves (`requestTypeFloors`, the department's on top of the built-in ones), and its intake.
 */
export function workflowProblems(
  def: WorkflowTemplateDef,
  requestTypeFloors: Record<string, readonly PolicyTag[]> = REQUEST_TYPE_FLOORS,
): WorkflowProblem[] {
  const out: WorkflowProblem[] = []
  const err = (code: string, message: string, where: { step?: string; task?: string; params?: Record<string, string> } = {}) =>
    out.push({ code, severity: 'error', message, ...where })
  const stepKeys = new Set<string>()
  const taskKeys = new Set<string>()
  def.steps.forEach((step, si) => {
    if (stepKeys.has(step.key)) err('duplicate_step', `duplicate step key: ${step.key}`, { step: step.key })
    stepKeys.add(step.key)
    if (step.skipWhen?.length && !step.optional) err('skip_not_optional', `step ${step.key} has skip rules but is not optional`, { step: step.key })
    if (step.optional && si === 0) err('optional_first_step', `the first step (${step.key}) cannot be optional`, { step: step.key })
    if (step.optional && si === def.steps.length - 1 && si > 0) err('optional_last_step', `the last step (${step.key}) cannot be optional`, { step: step.key })
    const targets = step.sendBackTo ?? []
    if (new Set(targets).size !== targets.length) err('duplicate_send_back', `step ${step.key} names a send-back step twice`, { step: step.key })
    for (const to of targets) {
      const ti = def.steps.findIndex((s) => s.key === to)
      if (ti < 0 || ti >= si) err('send_back_not_earlier', `step ${step.key} may only send back to an earlier step, not ${to}`, { step: step.key, params: { to } })
    }
    if (step.repeatPerPhase) {
      if (si === 0) err('repeat_first_step', `the first step (${step.key}) cannot repeat per phase`, { step: step.key })
      if (!step.tasks.some((t) => t.capability === 'code-change')) err('repeat_needs_code', `step ${step.key} repeats per phase but has no code-change task`, { step: step.key })
      if (def.steps.findIndex((s) => s.repeatPerPhase) !== si) err('repeat_twice', `only one step may repeat per phase (${step.key})`, { step: step.key })
      if (step.optional) err('repeat_optional', `step ${step.key} repeats per phase and cannot be optional`, { step: step.key })
      if (def.key === 'defect') err('repeat_defect', `a defect workflow cannot repeat a step per phase (${step.key})`, { step: step.key })
    }
    const earlierInStep = new Set<string>()
    step.tasks.forEach((task, i) => {
      const at = { step: step.key, task: task.key }
      if (taskKeys.has(task.key)) err('duplicate_task', `duplicate task key: ${task.key}`, at)
      taskKeys.add(task.key)
      for (const dep of task.dependsOn) {
        if (!earlierInStep.has(dep)) {
          err('bad_dependency', `task ${task.key} depends on ${dep}, which is not an earlier task in step ${step.key}`, { ...at, params: { dep } })
        }
      }
      for (const key of task.inputs ?? []) {
        const at2 = { ...at, params: { input: key } }
        const where = def.steps.findIndex((s) => s.tasks.some((t) => t.key === key))
        if (key === task.key) err('input_self', `task ${task.key} cannot read its own result`, at2)
        else if (where < 0 || where > si) err('bad_input', `task ${task.key} reads ${key}, which is not a task of step ${step.key} or an earlier step`, at2)
        else if (task.dependsOn.includes(key)) err('input_duplicate', `task ${task.key} already reads ${key}: it starts after it`, at2)
      }
      if (new Set(task.inputs ?? []).size !== (task.inputs ?? []).length) err('input_duplicate', `task ${task.key} names an input twice`, at)
      if (task.view) {
        const misfit = viewMisfit(task, task.view)
        if (misfit) err(misfit, `task ${task.key} cannot show the ${task.view} view`, { ...at, params: { view: task.view } })
      }
      if ((task.type === 'review' || task.type === 'approval') && task.dependsOn.length === 0 && i > 0) {
        err('review_needs_dependency', `${task.type} task ${task.key} must depend on an earlier task unless it is first in step ${step.key}`, { ...at, params: { type: task.type } })
      }
      if (task.type === 'ai' && !task.capability) err('ai_needs_capability', `ai task ${task.key} must declare a capability`, at)
      if (task.type !== 'ai' && task.capability) err('capability_not_ai', `task ${task.key} must not declare a capability (only ai tasks may)`, at)
      if (task.capability === 'agent' && !task.agent) err('agent_needs_block', `agent task ${task.key} must name its agent preset and goal`, at)
      if (task.runBy && (task.capability !== 'draft-text' || !task.agent || task.workspace)) err('run_by_not_draft', `task ${task.key}: only an ai draft-text task with an agent block may run on the deep model or a runner`, at)
      if (task.agent && task.capability !== 'agent' && !task.runBy) err('agent_block_not_agent', `task ${task.key}: only agent tasks may have an agent block`, at)
      if (task.gate && (task.type !== 'human' || task.role === 'REQUESTER')) err('gate_not_staff_human', `gate task ${task.key} must be a staff human task`, at)
      if (task.sla && task.role === 'REQUESTER') err('requester_no_sla', `task ${task.key}: requester tasks have no SLA`, at)
      if (task.heldByBlockingDefects && task.type !== 'approval') err('held_not_approval', `task ${task.key}: only approval tasks may be held by blocking defects`, at)
      if (task.fileTemplate && (!task.capability || task.capability === 'draft-text')) {
        err('file_template_not_runner', `task ${task.key}: only runner-backed ai tasks (a runner capability or agent) may name a file template`, at)
      }
      if (task.role === 'REQUESTER' && task.type !== 'human' && task.type !== 'approval') {
        err('requester_task_type', `REQUESTER task ${task.key} must be a human or approval task`, at)
      }
      if (task.skipWhen?.length && !task.optional) err('skip_not_optional', `task ${task.key} has skip rules but is not optional`, at)
      if (task.capture === 'code' && task.capability !== 'code-change') err('capture_code_not_code', `task ${task.key}: only a code-change task may capture code knowledge`, at)
      if (task.workspace && (task.role === 'REQUESTER' || (task.type === 'ai' && (task.workspace !== 'design' || task.capability !== 'draft-text')))) {
        err('workspace_not_staff_human', `task ${task.key}: only a staff task may open the workspace (an AI task only to draft the design's first version)`, at)
      }
      if (task.aiDraft && (task.workspace !== 'requirements' || task.type !== 'human')) err('ai_draft_not_workspace', `task ${task.key}: only a staff task in the requirements workspace may be drafted by the AI when it starts`, at)
      if (task.capture && task.capture !== 'code' && task.type === 'ai') err('capture_on_ai', `task ${task.key}: knowledge is captured when people accept work (a review, approval or human task), not on an ai task`, at)
      earlierInStep.add(task.key)
    })
  })
  const lightest = withoutOptional(def)
  for (const tag of new Set(def.policyTags)) {
    if (!POLICY_FLOORS[tag].check(def)) err('policy_floor', `policy ${tag} needs ${POLICY_FLOORS[tag].en}`, { params: { tag } })
    else if (!POLICY_FLOORS[tag].check(lightest)) err('skip_drops_floor', `policy ${tag}: a skip rule could drop ${POLICY_FLOORS[tag].en}`, { params: { tag } })
  }
  for (const t of def.intake?.types ?? []) {
    for (const tag of requestTypeFloors[t.type] ?? []) {
      if (!def.policyTags.includes(tag)) err('request_type_floor', `request type ${t.type} needs policy tag ${tag}`, { params: { type: t.type, tag } })
    }
  }
  if (def.intake) {
    const first = def.steps[0]!
    if (def.intake.step !== first.key) err('intake_not_first', `intake step ${def.intake.step} must be the first step (${first.key})`, { step: def.intake.step, params: { first: first.key } })
    else if (first.tasks.some((t) => t.type === 'ai' || t.role === 'REQUESTER')) {
      err('intake_step_tasks', `intake step ${first.key} may only have staff human, review or approval tasks`, { step: first.key })
    }
    const types = def.intake.types.map((t) => t.type)
    if (new Set(types).size !== types.length) err('duplicate_intake_type', 'duplicate intake request type')
    for (const t of def.intake.types) {
      const keys = t.fields.map((f) => f.key)
      if (new Set(keys).size !== keys.length) err('duplicate_intake_field', `duplicate intake field in ${t.type}`, { params: { type: t.type } })
      if (t.fields.filter((f) => f.kind === 'urgency').length > 1) err('urgency_twice', `more than one urgency field in ${t.type}`, { params: { type: t.type } })
    }
  }
  return out
}

/** Returns a list of problems; empty means the template is valid. */
export function validateTemplate(def: WorkflowTemplateDef): string[] {
  return workflowProblems(def).filter((p) => p.severity === 'error').map((p) => p.message)
}

/**
 * Key outputs of workflow versions from before `produces` (1.48): the built-in task keys that were the requirements,
 * the design and the test cases, so work items that keep such a version (D8) still get the fallback inputs.
 */
const LEGACY_OUTPUTS: Record<string, TaskOutput> = {
  'draft-requirements': 'requirements',
  'clarify-requirements': 'requirements',
  'approve-requirements': 'requirements',
  'draft-design': 'design',
  investigate: 'design',
  'draft-tests': 'test-cases',
}

/** What a task of `def` produces: its `produces`, or (a definition that declares none) its legacy built-in key's. */
export function taskOutput(def: WorkflowTemplateDef, task: TemplateTask): TaskOutput | null {
  if (task.produces) return task.produces
  const declares = def.steps.some((s) => s.tasks.some((t) => t.produces))
  return declares ? null : (LEGACY_OUTPUTS[task.key] ?? null)
}

/**
 * The keys of the tasks whose accepted results `taskKey` (of `stepKey`) reads, in order: its `dependsOn`, then its
 * `inputs`. An AI task with neither (custom workflows, versions from before inputs) falls back to the key outputs of
 * the earlier steps: the requirements and the design, and for a code change the test cases too (the same step's
 * included). Approvals and reviews carry no result of their own, so a key output is read from the task that wrote it.
 * A `runBy` check reads what every earlier step wrote.
 */
export function taskInputKeys(def: WorkflowTemplateDef | null | undefined, stepKey: string, taskKey: string): string[] {
  if (!def) return []
  const si = def.steps.findIndex((s) => s.key === stepKey)
  const task = def.steps[si]?.tasks.find((t) => t.key === taskKey)
  if (!task) return []
  const own = [...new Set([...task.dependsOn, ...(task.inputs ?? [])])]
  if (task.runBy) {
    // A check of the whole work so far: everything the earlier steps wrote (approvals and reviews carry no result).
    const earlier = def.steps.slice(0, si).flatMap((s) => s.tasks.filter((t) => (t.type === 'ai' || t.type === 'human') && !t.gate).map((t) => t.key))
    return [...new Set([...own, ...earlier])]
  }
  if (own.length || task.type !== 'ai') return own
  const wanted = new Set<TaskOutput>(['requirements', 'design', ...(task.capability === 'code-change' ? (['test-cases'] as const) : [])])
  const out: string[] = []
  def.steps.forEach((s, i) => {
    if (i > si) return
    for (const t of s.tasks) {
      if (t.key === task.key || t.type === 'approval' || t.type === 'review') continue
      const o = taskOutput(def, t)
      if (o && wanted.has(o) && (i < si || o === 'test-cases')) out.push(t.key)
    }
  })
  return out
}

export const WorkflowTemplateSummary = z.object({
  key: z.string(),
  version: z.number().int(),
  name: LocalizedText,
  description: LocalizedText.nullable().default(null),
  weight: z.number().int().default(3),
  policyTags: z.array(PolicyTag).default([]),
  /** The request types this workflow serves in the chat intake. */
  requestTypes: z.array(z.string()).default([]),
  fastTrack: z.boolean().default(false),
  /** Built-in, the department's or the project's own (workflow customization §6.1). */
  scope: z.enum(['builtin', 'department', 'project']).default('builtin'),
  steps: z.array(z.object({ key: z.string(), name: LocalizedText })),
})
export type WorkflowTemplateSummary = z.infer<typeof WorkflowTemplateSummary>


export const TaskResult = z.object({
  text: z.string().max(50000).default(''),
  decision: z.enum(['approve', 'changes']).optional(),
  /** Attachments of the task's project, linked to the task on submit. */
  attachmentIds: z.array(uuid).max(20).default([]),
  /** AI drafts: the drafter's own confidence note (missing note = high, nothing missing). */
  confidence: z.enum(['high', 'low']).optional(),
  missing: z.array(z.string()).optional(),
  /** A runner's code result: its own check of the tests (D12) and the evidence it attached (D13). */
  tests: RunTests.optional(),
  /**
   * A testing task's checklist (verify, UAT): one row per test case of its test-case input (`TC-1`, …), as the person
   * marked it. The same rows are in `text` as a table, so the result reads the same wherever it shows.
   */
  cases: z.array(TestCaseMark).max(200).optional(),
  /**
   * The task view's fields (task views D1): what the person filled in the view's form. `text` is always written from
   * it (plus the person's own text), so readers of `text` are unchanged. Absent for text-only results.
   */
  data: TaskViewData.optional(),
  /** 1.89.0: the requirements workspace version the result was made from (set by the hand-off only, never a client). */
  workspace: WorkspaceRef.optional(),
  /**
   * 1.117.41: what the design review settled (docs/design/design-review-qa.md), as Markdown, on the decision of a design
   * approval. Written by core only, never a client; later tasks of the work item read it as an input.
   */
  agreements: z.string().optional(),
})
export type TaskResult = z.infer<typeof TaskResult>

/** POST /tasks/:id/submit: a result, and the language the view's fields are written in as text (default Thai). */
export const TaskSubmit = TaskResult.omit({ workspace: true, agreements: true }).extend({
  lang: z.enum(['th', 'en']).optional(),
  /** With an approval: ทำได้ดี for the people whose work it approves (requester: ขอบคุณทีม). Never stored in the result. */
  kudos: KudosInput.optional(),
  /**
   * With `changes` on a review or approval: the earlier step to send the work item back to (one of the task's
   * `sendBack.options`), or null to redo the work in this step. Absent: `sendBack.auto` decides. Never stored in the result.
   */
  sendBackToStep: z.string().max(100).nullable().optional(),
})
export type TaskSubmit = z.infer<typeof TaskSubmit>

export const Task = z.object({
  id: uuid,
  workItemId: uuid,
  projectId: uuid,
  stepKey: z.string(),
  templateTaskKey: z.string(),
  attempt: z.number().int().min(1),
  type: TaskType,
  role: TemplateRole,
  executor: TaskExecutor,
  title: LocalizedText,
  instructions: LocalizedText,
  feedback: z.string().nullable(),
  state: TaskState,
  assigneeId: uuid.nullable(),
  assigneeName: z.string().nullable(),
  proposedAssigneeId: uuid.nullable(),
  proposedAssigneeName: z.string().nullable(),
  result: TaskResult.nullable(),
  /** 'drafting' while an AI draft is pending, 'failed' (see aiFailReason) when it needs a person; null otherwise. */
  aiStatus: z.enum(['drafting', 'failed']).nullable(),
  aiFailReason: z.string().nullable(),
  /** 1.117.24: a check the AI or a runner does by itself (`TemplateTask.runBy`) that a person does instead, and why (an `events.reason` key). */
  byHandReason: z.string().optional(),
  /**
   * D12: when the runner's checks failed (`aiFailReason: tests_failing`), what they found and the runner's result text,
   * so a DEV or PM can decide (accept anyway with a reason, send it to the AI again, or take it over).
   */
  aiFailTests: z.object({ tests: RunTests, text: z.string() }).nullable().default(null),
  /** The template task's capability (AI tasks only; null for people's tasks). */
  capability: TaskCapability.nullable(),
  /** The page the task shows (task views D3: the template's `view`, else inferred). Absent from older responses. */
  view: TaskViewKey.default('text'),
  /** The template's hand-ticked done-when items. */
  checklist: z.array(LocalizedText).default([]),
  /** The template's example of a good result, null for the view's default. */
  example: LocalizedText.nullable().default(null),
  /**
   * ส่งมอบ / ตรวจรับ (phase C): what the item was agreed to deliver, composed by the server from the requirements'
   * stories as plain text (never the form's fields), so a requester's view can tick each. Acceptance tasks only.
   */
  delivery: z.object({ items: z.array(z.string()), outOfScope: z.array(z.string()) }).nullable().optional(),
  /** The template task's gate (Yoda completes it itself); null for ordinary tasks. Absent from older responses. */
  gate: TaskGate.nullable().optional(),
  /** 1.52: the template task offers "ให้ runner ออกแบบหน้าจอ" (`TemplateTask.uiMockup`). Staff views only. */
  uiMockup: z.boolean().optional(),
  /**
   * 1.89.0: the task is worked in the requirements workspace (`TemplateTask.workspace`). Staff views only. 1.90.3: also
   * when the workspace was turned on for this task of an item on an older workflow version (`POST
   * /tasks/:id/workspace/enable`).
   */
  workspace: WorkspaceKind.optional(),
  /**
   * 1.90.3, task detail (staff only): this AI draft seeds the workspace of a person's task of its step that depends on it
   * (ร่างข้อกำหนด → ทำข้อกำหนดให้ชัดเจน); its page links to the workspace (`POST /tasks/:id/workspace` opens it).
   */
  draftWorkspace: WorkspaceKind.optional(),
  /**
   * 1.95.1, task detail (staff only): the workspace this task may turn on (`POST /tasks/:id/workspace/enable`): the
   * requirements workspace on an item from before 1.89.0, the design workspace on one from before 1.92.0 (the SA step's
   * design draft, review or approval). Absent when it is on already or the task cannot turn it on now.
   */
  enableWorkspace: WorkspaceKind.optional(),
  /** Work item detail and task detail (staff only): the task's latest runner run, null when none. Absent elsewhere. */
  run: TaskRunSummary.nullable().optional(),
  /** Alongside `run` (staff only): the task waits on a runner's question (an undecided parked discussion). */
  parked: z.boolean().optional(),
  /**
   * 1.82.0 (task detail, staff only): what the parked task waits on, so the page shows it with a way to answer: the
   * runner's question (a discussion), or a command approval the agent stopped the round for. Null when not parked.
   */
  parkedOn: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('question'), discussionId: z.string().uuid(), question: z.string() }),
      z.object({ kind: z.literal('approval'), approvalId: z.string().uuid(), command: z.string() }),
    ])
    .nullable()
    .optional(),
  /**
   * Alongside `run` (staff only, 1.47.2): why the task waits for a runner, as the runner queue decides it (the
   * task's own reason first, else one per online runner). Absent when it does not wait or no runner is involved.
   */
  waitReasons: z.array(WaitReason).optional(),
  /** Alongside `run` (staff only, runner-backed tasks): its files for the runner's `in/`, and the old-runner warning. */
  stepFiles: StepFilesState.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Task = z.infer<typeof Task>

export const TaskInput = z.object({
  templateTaskKey: z.string(),
  /** The key output this input is (its task's `produces`): test cases show as a checklist on a testing task. */
  kind: TaskOutput.nullable().default(null),
  title: LocalizedText,
  executor: TaskExecutor,
  /** The viewer did this input's task: an approval's ทำได้ดี never goes to its giver (the portal offers it only for others' work). */
  byViewer: z.boolean().default(false),
  result: TaskResult,
  attachments: z.array(Attachment),
})
export type TaskInput = z.infer<typeof TaskInput>

/** A send-back target of the item's current step, with how often that edge was used and its limit. */
export const SendBackOption = z.object({
  key: z.string(),
  name: LocalizedText,
  used: z.number().int(),
  max: z.number().int(),
})
export type SendBackOption = z.infer<typeof SendBackOption>

/** Where asking for changes on an open review or approval may send its work item, and where it goes when nothing is chosen. */
export const TaskSendBack = z.object({
  options: z.array(SendBackOption),
  /** The step's first task goes back to this step by itself; null: the work is redone in the task's own step. */
  auto: z.string().nullable(),
})
export type TaskSendBack = z.infer<typeof TaskSendBack>

export const TaskWithContext = Task.extend({
  workItemTitle: z.string(),
  workItemPriority: Priority,
  projectName: z.string(),
  inputs: z.array(TaskInput),
  attachments: z.array(Attachment),
  /**
   * The viewer sees this task only as its requester (a requester, or staff outside the project): the portal
   * shows the trimmed requester view (no project / work item links, uploads go to their own conversation).
   */
  viewerIsRequester: z.boolean(),
  /** Task detail, an open review or approval whose step may send the item back. Absent otherwise. */
  sendBack: TaskSendBack.optional(),
})
export type TaskWithContext = z.infer<typeof TaskWithContext>

export const TaskAssign = z.object({ personId: uuid })
export type TaskAssign = z.infer<typeof TaskAssign>

/** The default `maxSendBacks` of a step (large projects D14). */
export const DEFAULT_MAX_SEND_BACKS = 3

/**
 * POST /work-items/:id/send-back (D14): send the item from its current step back to one of the step's `sendBackTo`
 * steps, with a reason (the question for that step). `redoBetween`: the steps in between are done again too.
 */
export const WorkItemSendBack = z.object({
  toStep: z.string().min(1),
  reason: z.string().trim().min(1).max(4000),
  redoBetween: z.boolean().default(false),
})
export type WorkItemSendBack = z.infer<typeof WorkItemSendBack>

/** An item that was sent back and returns to `from` once `to` is done. */
export const SendBackState = z.object({
  from: z.string(),
  to: z.string(),
  reason: z.string(),
  byId: uuid.nullable(),
  at: z.string(),
  redoBetween: z.boolean(),
})
export type SendBackState = z.infer<typeof SendBackState>

/** POST /tasks/:id/override-failing-tests (D12): a DEV or PM accepts a runner's result although its tests fail. */
export const TaskTestsOverride = z.object({ reason: z.string().trim().min(1).max(2000) })
export type TaskTestsOverride = z.infer<typeof TaskTestsOverride>

/** POST /work-items/:id/reopen: send the item back to an earlier step of its template. */
export const WorkItemReopen = z.object({ stepKey: z.string().min(1) })
export type WorkItemReopen = z.infer<typeof WorkItemReopen>

export const WorkItemCreate = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(''),
  templateKey: z.string(),
  priority: Priority.default('normal'),
  ownerId: uuid.optional(),
  requesterId: uuid.optional(),
  /** The workflow suggestion shown in the create dialog (POST /projects/:id/workflow-suggestion): records the choice. */
  suggestionId: uuid.optional(),
})
export type WorkItemCreate = z.infer<typeof WorkItemCreate>

export const WorkItem = z.object({
  id: uuid,
  projectId: uuid,
  title: z.string(),
  description: z.string(),
  templateKey: z.string(),
  templateVersion: z.number().int(),
  currentStepKey: z.string().nullable(),
  priority: Priority,
  /** Optional target date (`YYYY-MM-DD`, Asia/Bangkok), set by the PM or owner; overdue once it has passed. */
  targetDate: IsoDate.nullable(),
  ownerId: uuid,
  ownerName: z.string(),
  requesterId: uuid.nullable(),
  requesterName: z.string().nullable(),
  state: WorkItemState,
  /**
   * Active, every task of the current step accepted, a next step exists and no step_advance proposal is
   * pending (e.g. the PM rejected it): a PM may advance it with POST /work-items/:id/advance.
   */
  awaitingAdvance: z.boolean(),
  /** Open or scheduled discussions linked to this item (they block its step from advancing). */
  openDiscussions: z.number().int(),
  /** Sent back (D14): it returns to `from` once `to` is done; null otherwise. */
  sendBack: SendBackState.nullable().default(null),
  /** Large projects D1: the stream (สายงาน) the item belongs to; null: "ทั่วไป / General". */
  streamId: uuid.nullable().default(null),
  streamName: z.string().nullable().default(null),
  /** §4.4: the feature flag the new behaviour hides behind (the dev prompt says so); null when none. */
  featureFlag: z.string().nullable().default(null),
  /** D7: the change breaks compatibility (the release suggests a major version). */
  breaking: z.boolean().default(false),
  /** Development phases (1.53.0): the work item this one is a phase of; null for an ordinary item. */
  parentId: uuid.nullable().default(null),
  /** The item's own steps in order, when steps were added to it (else its workflow version's). */
  adaptedSteps: z.array(z.object({ key: z.string(), name: LocalizedText })).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type WorkItem = z.infer<typeof WorkItem>

/** A feature flag name as code uses it (`booking.weekend-clinics`, `NEW_CALENDAR`). */
export const FEATURE_FLAG = /^[A-Za-z][A-Za-z0-9._:-]{0,79}$/

/** PATCH /work-items/:id (the PM or the owner). `targetDate: null` clears it. */
export const WorkItemPatch = z
  .object({
    targetDate: IsoDate.nullable().optional(),
    /** D1: move the item into a stream of its project, or out (null). PM or a stream lead. */
    streamId: uuid.nullable().optional(),
    featureFlag: z.string().regex(FEATURE_FLAG).nullable().optional(),
    breaking: z.boolean().optional(),
  })
  .strict()
export type WorkItemPatch = z.infer<typeof WorkItemPatch>

/** A workflow step as shown on a work item: done, the current one, or still to come. */
export const WorkItemStep = z.object({
  key: z.string(),
  name: LocalizedText,
  status: z.enum(['done', 'current', 'pending']),
  /** The step's requester wording from its workflow, when it has one. */
  requesterName: LocalizedText.optional(),
})
export type WorkItemStep = z.infer<typeof WorkItemStep>

/** To-do context: a work item named by a task or decision on the page, with its step track. */
export const TodoWorkItem = z.object({
  id: uuid,
  title: z.string(),
  projectId: uuid,
  projectName: z.string(),
  priority: Priority,
  targetDate: IsoDate.nullable(),
  steps: z.array(WorkItemStep),
  /** 1.102.0: the item's stream (สายงาน, large projects D1); null: none. */
  streamName: z.string().nullable().default(null),
  /** 1.102.0: a phase item's place in the work it is a phase of (development phases, 1.53.0); null otherwise. */
  phase: z.object({ parentId: uuid, parentTitle: z.string(), position: z.number().int(), total: z.number().int() }).nullable().default(null),
})
export type TodoWorkItem = z.infer<typeof TodoWorkItem>

export const Todo = z.object({
  tasks: z.array(TaskWithContext),
  confirmations: z.array(TaskWithContext),
  proposals: z.array(Proposal),
  /** Work items (where the caller decides, as for confirmations) whose finished step waits to be advanced. */
  awaitingAdvance: z.array(WorkItem),
  /**
   * Context for the rows above, by work item id: only items of projects the caller sees as staff (never the
   * items of tasks shown in the requester view).
   */
  workItems: z.record(z.string(), TodoWorkItem).default({}),
  /** Names of the projects the rows above belong to (projects the caller sees), by id. */
  projectNames: z.record(z.string(), z.string()).default({}),
  /** 1.106.0: live tasks the caller is a teammate on ("ทำร่วมกับคนอื่น"), and what is new on each (by task id). */
  withOthers: z.array(TaskWithContext).default([]),
  team: z.record(z.string(), TodoTeamInfo).default({}),
})
export type Todo = z.infer<typeof Todo>

export const EventType = z.enum([
  'work_item.created', 'work_item.step_advanced', 'work_item.done', 'work_item.cancelled',
  /** A PM sent the item back to an earlier step (payload `{ from, to }`). */
  'work_item.reopened',
  /**
   * D14: a person sent the item back from its step to an earlier one (payload `{ from, to, count, redoBetween }`, the
   * reason as the event reason), and it returned to the step that sent it (payload `{ from, to }`).
   */
  'work_item.sent_back', 'work_item.returned',
  /**
   * Development phases (1.53.0, payload `{ phases, branchMode, … }`): the AI proposed a phase plan, a person (or the AI in
   * an auto-assign project) confirmed it, a person changed it (payload `{ ops }`, the reason as the event reason), ran
   * the step as one phase, a phase started (its own work item, payload `{ phaseId, childId, position }`), finished,
   * was put on hold (its parent went back to an earlier step), resumed, or was cancelled (the reason as event reason);
   * a cancelled phase's open merge request was closed (payload `{ phaseId, childId, mrIid, repoPath }`; before 1.110.0).
   */
  'work_item.phase_plan_proposed', 'work_item.phase_plan_confirmed', 'work_item.phases_changed', 'work_item.phase_plan_single',
  'work_item.phase_started', 'work_item.phase_done', 'work_item.phase_held', 'work_item.phase_resumed', 'work_item.phase_cancelled',
  'work_item.phase_mr_closed',
  /**
   * 1.110.0, a cancelled work item or phase cleaned up on its code host (recorded on the work item, the reason
   * `work_item_cancelled` or `phase_cancelled`): an open merge request it opened was closed (payload `{ mergeRequestId,
   * repoId, repoPath, mrIid, url, childId? }`), or could not be (`mr_close_failed`, the host's refusal code in
   * `payload.error`); a branch Yoda created was deleted (payload `{ repoId, repoPath, branch, sha, childId? }`), or kept
   * (`branch_kept`, why in `payload.why`: `not_created_by_yoda`, `imported`, `moved`, `protected`, `default_branch`,
   * `in_use`, `refused`; `moved` with the commit Yoda pushed and the one found). Only merge requests Yoda opened are
   * closed: another one linked to the item is left open (`mr_left_open`, why in `payload.why`: `not_opened_by_yoda`,
   * `imported`). `cleanup_abandoned`: a host could not be reached for `payload.days` days, nothing more is tried.
   */
  'work_item.mr_closed', 'work_item.mr_close_failed', 'work_item.branch_deleted', 'work_item.branch_kept',
  'work_item.mr_left_open', 'work_item.cleanup_abandoned',
  /**
   * Work across repositories (1.67.0): a repository's scope was decided (payload `{ repoId, path, scope, via }`, the
   * reason as the event reason: why it needs no change); the phases finished without a merge request in a repository
   * the work needs, so a phase was added for it (payload `{ phaseId, repoId, path, title }`); a runner's run did one
   * repository and the code task stays open for the next (payload `{ runId, worked, pending }`).
   */
  'work_item.repo_scope', 'work_item.phase_added_for_repo', 'code.repos_pending', 'work_item.repos_planned', 'work_item.repos_plan_failed', 'work_item.repos_replan',
  /**
   * 1.70.0: the AI was asked which repositories the change needs before a code run (reason and payload `{ trigger }`:
   * `step`, `code_task` or `sweep`); a code task already accepted got another attempt for repositories put in the plan
   * afterwards (reason `person` | `plan`, payload `{ repos, previousTaskId }`).
   */
  'work_item.repos_deciding', 'work_item.code_reopened_for_repos',
  /**
   * 1.79.0 (docs/design/repo-order-and-mr-watch.md): the next repository's work waits for earlier ones that are not
   * ready (payload `{ repoId, path, on: [{ repoId, path, readiness }] }`); a PM let it go on although one is not ready
   * (payload `{ repoId, path }`, the reason as the event reason) or took that back; the coordinator asked a person about
   * a merge request it may not fix by itself (reason `fixes_exhausted` | `conflict`, payload `{ mergeRequestId, path,
   * mrIid }`).
   */
  'work_item.repos_waiting', 'work_item.repo_proceed', 'work_item.repo_proceed_cleared', 'code.mr_needs_person',
  /**
   * 1.80.0 (docs/design/runner-supervised-approvals.md): a code run's agent asked to run something the runner's policy
   * does not decide (payload `{ approvalId, runId, tool, command, why, aiRisk? }`); it was decided (payload `{ approvalId,
   * runId, tool, command, status, decidedBy, scope?, aiRisk? }`, the note as the event reason); the runner's own policy's
   * decisions in a run, once at its end (payload `{ runId, allowed, denied, decisions }`); a person approved a command for
   * the project's agents for good, or took that back (payload `{ allowanceId, tool, command, repoId }`).
   */
  'code.tool_approval_requested', 'code.tool_approval_decided', 'code.tool_decisions', 'project.command_allowed', 'project.command_allowance_revoked',
  /**
   * The phase coordinator (phase A, docs/design/phase-coordinator-proposal.md): a person paused it on the item (the
   * reason as the event reason) or resumed it; a PM or admin changed a project's coordinator settings (payload
   * `{ before, after }`).
   */
  'work_item.coordinator_paused', 'work_item.coordinator_resumed', 'work_item.coordinator_answered', 'work_item.coordinator_acted', 'work_item.coordinator_asked', 'work_item.coordinator_answered', 'project.coordinator_changed',
  'work_item.coordinator_review_started', 'work_item.coordinator_review_done', 'work_item.coordinator_review_skipped', 'work_item.coordinator_review_gate',
  /** D12: a DEV or PM accepted a runner's result whose tests fail (payload `{ runId }`, the reason as the event reason). */
  'task.tests_overridden',
  /**
   * The item moved to another workflow (workflow library D9; payload `{ from, fromName, to, toName, toVersion, step,
   * carried }`, the reason as the event reason).
   */
  'work_item.workflow_switched',
  'work_item.fast_tracked',
  /** An optional step was skipped by its rule (payload `{ step, rule }`; workflow customization §8.1). */
  'work_item.step_skipped',
  /** A step from the library was added to the item (§8.2, payload `{ step, library, after, suggestionId }`; `after`: the step before it). */
  'work_item.step_added',
  /**
   * 1.117.26: steps added before they had a fixed place were put in order (payload `{ from, to, steps }`: the step the
   * item was at, the one it goes on at, and every step in the new order).
   */
  'work_item.steps_reordered',
  /** A person moved the open item to a newer version of its workflow (D8; payload `{ key, from, to }`). */
  'work_item.version_moved',
  /**
   * The item moved from the shared space (งานส่วนกลาง) to a project, with its history (1.43.0; payload `{ fromProjectId,
   * fromName, toProjectId, toName, ownerFrom?, ownerTo?, newProject? }`, the reason as the event reason).
   */
  'work_item.moved',
  /** A task passed its service level (payload `{ kind: 'respond' | 'complete' }`). */
  'task.sla_breached',
  'task.created', 'task.proposed', 'task.assigned', 'task.unassigned', 'task.started', 'task.accepted', 'task.rejected',
  'ai.drafted', 'ai.failed', 'ai.retried', 'ai.budget_warning', 'ai.budget_exceeded',
  'knowledge.created', 'knowledge.updated', 'knowledge.confirmed',
  /** A person or a refresh run found the entry still correct (payload `{ entryId, title, commit?, note? }`). */
  'knowledge.checked',
  /** 1.118.0: a draft or proposal was dropped, and an entry no longer true was taken out of use or brought back. */
  'knowledge.discarded', 'knowledge.retired', 'knowledge.restored',
  /** 1.122.0: files were screened (payload `{ files: [{ id, name, state, reason, entryId? }], model }`), or a person decided on one. */
  'knowledge.screened',
  'proposal.created', 'proposal.accepted', 'proposal.rejected', 'proposal.superseded', 'work_item.priority_changed',
  /** The PM or owner set or cleared the target date (payload `{ from, to }`, `YYYY-MM-DD` or null). */
  'work_item.target_date_changed',
  /** The AI completed the intake step from a summary the requester confirmed in the chat (`auto-assign` projects). */
  'work_item.intake_by_ai',
  'code.issue_synced', 'code.issue_sync_failed', 'code.mr_opened', 'code.mr_merged', 'code.mr_closed',
  /** An MR whose source project is not its target (a fork): not recorded or linked (payload `{ repoId, mrIid, sourceProjectId }`). */
  'code.mr_fork_ignored', 'code.pipeline', 'code.note',
  /**
   * D10: a member sent review comments to the AI (payload `{ count }`, the new code task); a failed pipeline started an
   * automatic fix (payload `{ mergeRequestId, mrIid, pipelineId, jobs }`) or was not fixed (reason `daily_limit`).
   */
  'code.review_comments_sent', 'code.auto_fix', 'code.auto_fix_skipped',
  'run.claimed', 'run.progress', 'run.succeeded', 'run.failed', 'run.expired', 'run.parked', 'run.released', 'code.mr_requested',
  /** 1.82.0: the agent pushed its task branch through the runner (payload `{ runId, repoId, branch, sha, before, forced }`). */
  'code.agent_pushed',
  /** The weekly AI summary was written (payload `{ week, entryId, version }`) or skipped (`reason`, payload `{ week }`). */
  'status.weekly_summary', 'status.weekly_summary_skipped',
  /** Live-only (never stored in `events`): how a weekly summary run ended (payload `WeeklySummaryOutcome`). */
  'status.weekly_summary_outcome',
  'discussion.raised', 'discussion.brief_ready', 'discussion.brief_failed', 'discussion.scheduled', 'discussion.decided', 'discussion.withdrawn',
  /** Live-only (never stored in `events`): someone gave an opinion or voted on a discussion. */
  'discussion.responded',
  /** Live-only (never stored in `events`): an agenda item of the topic or its deck changed (1.58). */
  'discussion.agenda_item',
  /** Live-only (never stored in `events`): a runner's heartbeat on a task (throttled), so open pages refresh the run. */
  'run.heartbeat',
  /**
   * Live-only (never stored in `events`): new session steps of a run (payload `RunSessionLive`). Not sent on
   * `/stream`: only to `/runs/:id/session/stream`, which a page opens while it shows that run's session.
   */
  'run.session',
  /** Live-only (never stored in `events`), to the asker only: the secretary's progress on a reply (payload `ChatProgress`). */
  'chat.progress',
  /** Live-only (never stored in `events`): an agentic step's progress (payload `StepProgress`, 1.63.0). */
  'ai_step.progress',
  /**
   * 1.89.0, the requirements workspace: opened on a task (payload `{ workspaceId, taskId }`); a version was made
   * (payload `{ workspaceId, n, source, summary }`, never the model); a version was agreed (payload `{ workspaceId, n }`);
   * the SRS was handed in from a version (payload `{ workspaceId, n }`).
   */
  'workspace.opened', 'workspace.version_created', 'workspace.agreed', 'workspace.handed_off', 'workspace.task_changed', 'workspace.versions_pruned',
  /** 1.90.3: the workspace turned on for a person's task of an item on an older workflow version (payload `{ workspaceId, taskId, stepKey, templateTaskKey }`). */
  'workspace.enabled',
  /**
   * 1.93.0, the requirements workspace phase 2: alternatives (payload `{ workspaceId, alternativeId, … }`); a screen round
   * was made (payload `{ workspaceId, screenKey, round, source }`, never the page); a pin was added (payload
   * `{ workspaceId, pinId, authorKind }`, never its text); a runner polish round was asked for (payload
   * `{ workspaceId, agentTaskId, screens }`).
   *
   * 1.92.0, the design workspace: a pin added or resolved (payload `{ workspaceId, pinId, elementId, kind }`); a
   * requirement gap sent back to the BA (payload `{ workspaceId, elementId, toStep, requirementsId }`); a design moved
   * onto a newer agreed requirement version (payload `{ workspaceId, from, to, n }`).
   */
  'workspace.alternative_created', 'workspace.alternative_adopted', 'workspace.alternative_parked', 'workspace.screen_created', 'workspace.pin_added', 'workspace.polish_requested',
  'workspace.pinned', 'workspace.pin_resolved', 'workspace.sent_back', 'workspace.rebased',
  /**
   * 1.94.0, the BA step as one workspace: the AI's first draft when the step started (payload `{ workspaceId, n }`, n
   * null when it changed nothing or failed with `reason`); questions sent to the requester (payload `{ workspaceId,
   * askId, questions }`, the ids); the requester answered (payload `{ workspaceId, askId, answered, n }`); an ask closed
   * unanswered when the BA handed off or asked again (payload `{ workspaceId, askId }`).
   */
  'workspace.drafted', 'workspace.draft_started', 'workspace.asked', 'workspace.ask_answered', 'workspace.ask_closed',
  /**
   * 1.117.21, several screens sketched in a row (after the first draft, or asked for by an editor): started (payload `{
   * workspaceId, n, screens, personId }`, the version they are drawn from and the screens' ids) and ended (payload `{
   * workspaceId, n, made, missing, reason }`, the ids left without a picture and why).
   */
  'workspace.sketches_started', 'workspace.sketches_ended',
  /**
   * 1.98.0, teammates (payload `{ workspaceId, personId }`): added, kept (a previous owner kept with no end), removed,
   * left; the owner changed (payload `{ workspaceId, from, to, kept }`); a screen in the hand editor taken over (payload
   * `{ workspaceId, screenKey, from }`); the running AI turn stopped (payload `{ workspaceId, personId }`).
   */
  'workspace.member_added', 'workspace.member_kept', 'workspace.member_removed', 'workspace.member_left', 'workspace.owner_changed', 'workspace.screen_taken_over', 'workspace.turn_stopped',
  /**
   * 1.117.7: a person took back their latest chat prompt in the workspace (payload `{ workspaceId, messageId }`); the
   * reply and the version only that turn made are rolled back as a new version (or refused when something else moved).
   */
  'workspace.turn_undone',
  /** 1.117.7: a person took back their latest prompt in a project/work_item chat thread (payload `{ conversationId, messageId }`). */
  'chat.exchange_undone',
  /**
   * 1.106.0, teammates on any task (payload `{ personId, workspaceIds }`; the task is the event's): added, kept (a
   * previous owner kept with no end), the part given to them changed, removed, left; the task's owner changed (payload
   * `{ from, to, kept, workspaceIds }`). The `workspace.member_*` and `workspace.owner_changed` events of 1.98.0 stay
   * as history.
   */
  'task.teammate_added', 'task.teammate_kept', 'task.teammate_noted', 'task.teammate_removed', 'task.teammate_left', 'task.team_owner_changed',
  /**
   * 1.98.0, live-only (never stored in `events`): who is in a workspace (payload `{ workspaceId, present }`); a screen lock
   * taken or let go (payload `{ workspaceId }`); an AI turn started or ended (payload `{ workspaceId, state, personId }`).
   */
  'workspace.presence', 'workspace.screen_lock', 'workspace.turn',
  /**
   * Agent tasks (payload `{ agentTaskId, … }`): created by a person, cancelled, a run's result submitted, kept or
   * discarded by a person, failed (three failed runs, or the timeout) or expired (no runner took it).
   */
  'agent_task.created', 'agent_task.cancelled', 'agent_task.submitted', 'agent_task.accepted', 'agent_task.discarded',
  'agent_task.failed', 'agent_task.expired',
  /**
   * Phase 3: the secretary proposed a task (a card; payload `{ agentTaskId, why }`), a person confirmed or declined
   * it, a workflow step skipped its agent task (no repository or agent runner), a department or project preset was
   * saved or archived (payload `{ presetId, key, version }`).
   */
  'agent_task.proposed', 'agent_task.confirmed', 'agent_task.declined', 'agent_task.skipped', 'agent_task.rerouted',
  'agent_preset.saved', 'agent_preset.archived',
  'agent_task.artifact',
  'agent_task.shared',
  'agent_task.share_withdrawn',
  /**
   * 1.52 (UI mockup): a reviewer commented on one of a task's files (payload `{ agentTaskId, attachmentId }`); a
   * submitted round went back to its runner with the comments (`{ agentTaskId, revisionId, comments }`); a kept
   * mockup was saved to knowledge as the screen spec (`{ agentTaskId, entryId }`).
   */
  'agent_task.commented', 'agent_task.revised', 'agent_task.spec_saved',
  /**
   * Phase 5 (repo write): a write task was asked for (payload `{ agentTaskId, repoId, branch, needsApproval }`), a DEV
   * or PM approved or declined the write, the task opened its merge request, core refused a write (an MR or a pushed
   * branch from a task without write on that repo), the runner pushed the task's branch (with the commit, recorded
   * before the merge request is opened), and the PM changed which repos agent tasks may write.
   */
  'agent_task.write_requested', 'agent_task.write_approved', 'agent_task.write_declined', 'agent_task.merge_request',
  'agent_task.write_refused', 'agent_task.pushed', 'project.agent_write_changed', 'project.infra_policy_changed',
  /** 1.108.0: a PM or an admin changed the unit that owns the project (payload `{ from, to }`, unit ids or null). */
  'project.owner_unit_changed',
  /** 1.117.x: a PM or an admin archived the project or restored it (the reason as the event reason; payload `{ reason }`). */
  'project.archived', 'project.restored',
  /**
   * Project bots (1.72.0): a PM or admin changed the bot's settings (payload `{ before, after }`, never a credential),
   * its LINE OA credentials (payload `{ secret, token }`: set / cleared / kept), or a LINE group was bound or unbound
   * (payload `{ groupId, via }`: `command`, `code`, `portal`, `left`).
   */
  'project.bot_changed', 'project.bot_oa_changed', 'project.bot_group_bound', 'project.bot_group_unbound',
  /**
   * 1.48.0, a runner's result applied to its work item ("ใช้ผลนี้กับงาน"): the AI drafted it, an `auto-assign` project
   * scheduled it (payload `applyAt`) and someone cancelled that (the undo), a person discarded the draft, it was applied
   * (payload `{ runId, auto, actions }`), or a scheduled apply could not land (reason).
   */
  'agent_task.apply_drafted', 'agent_task.apply_scheduled', 'agent_task.apply_cancelled', 'agent_task.apply_discarded',
  'agent_task.applied', 'agent_task.apply_failed',
  /** Live-only (never stored in `events`): a message was posted in `conversationId`. */
  'message.created',
  /** Live-only (never stored in `events`): a notification was created for `personId`. */
  'notification.created',
  /** Yoda Reporter: a defect report was filed; a defect file was removed by a person or purged by retention. */
  'defect.reported', 'attachment.removed', 'attachment.purged',
  /** Test environments: a defect was filed while testing this item (payload `{ defectWorkItemId, blocking }`). */
  'defect.found',
  /**
   * Infra changes (infra assets §6.9, phase C): asked for, planned (with the plan hash), approved (who, which plan
   * hash), rejected, applied, verified, rolled back, failed, cancelled; a plan refused for touching assets outside its
   * scope; and an emergency change people recorded afterwards (D12).
   */
  'infra.change.requested', 'infra.change.planned', 'infra.change.approved', 'infra.change.rejected', 'infra.change.applied',
  'infra.change.verified', 'infra.change.rolled_back', 'infra.change.failed', 'infra.change.cancelled', 'infra.change.refused', 'infra.change.dry_run', 'infra.change.merged_unapproved', 'infra.change.signed', 'infra.change.urgent', 'infra.change.reviewed', 'infra.prod.readiness_checked', 'infra.gate.token_created', 'infra.gate.checked',
  'infra.emergency.recorded', 'infra.emergency.reviewed',
  /**
   * Runner step files (1.30): a project template was saved or archived (payload `{ templateId, key, version }`); a
   * person chose to run a step without its files (`task.text_only`, payload `{ agentTaskId? }`); a runner handed back
   * a file of a workflow step (payload `{ runId, attachmentId }`).
   */
  'file_template.saved', 'file_template.archived', 'task.text_only', 'run.file', 'attachment.no_ai',
  /**
   * Large projects phase C: streams (created, changed, its branch created; an item moved in or out), branch health
   * (a person updated an item branch from its target, payload `{ mergeRequestId, conflicts? }`), and releases: every
   * person's action and every host action Yoda took for them (payload `{ releaseId, … }`; D6 "audited").
   */
  'stream.created', 'stream.updated', 'stream.branch_created', 'work_item.stream_changed', 'work_item.flags_changed',
  'code.branch_updated', 'code.branch_update_failed',
  // Security review of #113: a release merge never stands in for a code review; a review still open at that merge is
  // recorded and stays open (payload `{ releaseId, mergeRequestId }`).
  'code.review_missing',
  'release.created', 'release.updated', 'release.item_added', 'release.item_removed', 'release.item_held', 'release.item_unheld',
  'release.frozen', 'release.plan_confirmed', 'release.merged', 'release.merge_stopped', 'release.merge_done',
  'release.tagged', 'release.tag_recorded', 'release.released',
  // Large projects phase D: assisted conflict resolution (§4.6, D5 as the owner changed it) and the release train.
  'conflict.resolution_requested', 'conflict.resolution_proposed', 'conflict.checks_requested', 'conflict.resolution_confirmed',
  'conflict.resolution_applied', 'conflict.resolution_apply_stopped', 'conflict.resolution_rejected', 'conflict.resolution_manual',
  'conflict.resolution_failed',
  'release.train_created', 'release.train_updated', 'release.train_opened', 'release.item_carried_over', 'release.train_departing',
  /**
   * 1.47.0: a branch or merge request made outside Yoda was imported into the item (payload `{ repoId, path, branch,
   * headSha, mergeRequestId?, author, startStep? }`), or unlinked from it (nothing changes on the host); a runner
   * stopped before its push because someone else pushed to the branch meanwhile (`code.push_held`). A PM or an admin
   * started an import after a required review or approval, with a reason (`work_item.approval_waived`, one per task:
   * payload `{ taskKey, step, note }`): the merge gate counts it as waived, never as done.
   */
  'code.branch_imported', 'code.branch_unlinked', 'code.push_held', 'work_item.approval_waived',
  /**
   * 1.85.0 work outside Yoda (docs/design/code-agent-handoff.md): a task was marked to be done outside (payload
   * `{ mode, assigneeId, templateTaskKey }`) or given back (`{ mode, toAi }`); a handoff's life (payload `{ handoffId,
   * personId?, agentKind? }`): issued (a one-time code), started (the code redeemed), progress from the agent
   * (`{ note }`), repos_pending at hand-back, handed back, released by the developer, revoked (reason), expired.
   */
  'task.outside_marked', 'task.outside_cleared',
  'handoff.issued', 'handoff.started', 'handoff.progress', 'handoff.repos_pending', 'handoff.handed_back', 'handoff.released', 'handoff.revoked', 'handoff.expired', 'handoff.asked', 'task.outside_result',
  /** 1.117.11: a temporary hand-back link for an AI assistant (created/revoked; never the token). */
  'task.outside_link_created', 'task.outside_link_revoked', 'task.outside_upload', 'task.outside_proposed',
  /**
   * Request triage (1.90.0, docs/design/request-triage.md): a request was filed (payload `{ requestId, number, source }`),
   * edited (`{ requestId, fields }`), changed state (`{ requestId, from, to }`, the reason to the requester as the event
   * reason), the team asked its requester (`request.asked`) or they answered (`request.answered`), it was converted to
   * work (`{ requestId, workItemId, mode }`, on the work item too), and the work item's intake step counted as done by the
   * triage (`work_item.intake_by_triage`, payload `{ requestId, triagedBy }`). Phase B (1.111.0): the AI suggested its
   * category, labels, impact and urgency (`request.suggested`, `{ requestId, links }`), a person joined it from the chat
   * (`request.joined`, `{ requestId, personId }`), a possible duplicate was dismissed (`request.link_dismissed`), and a
   * project label was added or changed (`request.label_changed`, `{ labelId }`). Phase C (1.113.0): requests merged into
   * one (`request.merged`, on the primary, `{ requestId, merged }`) and a merge undone (`request.unmerged`, `{ requestId,
   * from }`), a request split (`request.split`, `{ requestId, into }`) and the split undone (`request.unsplit`), moved
   * to another project's inbox (`request.moved`, `{ requestId, from, to }`, on both), a triager assigned
   * (`request.assigned`, `{ requestId, triagerId }`), and a co-requester's word on the work they follow
   * (`work_item.requester_feedback`, the text as the reason).
   */
  'request.filed', 'request.edited', 'request.state_changed', 'request.asked', 'request.answered', 'request.converted', 'request.suggested', 'request.joined', 'request.link_dismissed', 'request.label_changed', 'work_item.intake_by_triage',
  'request.merged', 'request.unmerged', 'request.split', 'request.unsplit', 'request.moved', 'request.assigned', 'work_item.requester_feedback',
  /**
   * Work across projects phase A (1.104.0, docs/design/2026-12-19-cross-project.md §11): a relation's life, recorded on
   * both projects' timelines (payload `{ relationId, kind, consumerProjectId, providerProjectId, otherProjectId }`;
   * the reason as the event reason): Yoda suggested it from the repositories, the consumer's PM dismissed it or
   * declared it (`proposed`, or `activated` at once for a library open to consumers), the provider's PM accepted
   * (`activated`) or declined it, either side ended it, the provider's PM changed its contacts. `surface.updated`: a
   * PM changed what the project publishes or its directory settings (payload `{ fields }`).
   */
  'relation.suggested', 'relation.dismissed', 'relation.proposed', 'relation.activated', 'xp_request.sent', 'dependency.created', 'dependency.met', 'dependency.blocked', 'dependency.dropped', 'dependency.resumed', 'dependency.late', 'relation.declined', 'relation.ended', 'relation.contacts_changed',
  'surface.updated',
  /**
   * Phase C (1.112.0, §7.1): a question from another project, on both projects' timelines (payload `{ questionId,
   * fromProjectId, toProjectId }`): asked, answered (`savedEntryId` when kept as shared knowledge), converted to a
   * request (`requestId`), withdrawn by the asking side. `knowledge.shared`: a PM changed who outside the project may
   * read an entry (payload `{ entryId, share }`).
   */
  'xp_question.asked', 'xp_question.answered', 'xp_question.converted', 'xp_question.withdrawn', 'knowledge.shared',
  /** The project's bulletin board: a member posted an update, or it was deleted (payload `{ bulletinId }`, never its text). */
  'bulletin.posted', 'bulletin.deleted',
  /**
   * Live-only (never stored in `events`): a post was edited, pinned or acknowledged by someone, to the project's staff;
   * and `bulletin.acknowledged`, to the person who acknowledged it only (their count and bell in other windows).
   */
  'bulletin.changed', 'bulletin.acknowledged',
])
export type EventType = z.infer<typeof EventType>

/**
 * Key timeline events (proposal §6.9 "เหตุการณ์สำคัญ"): state changes and step moves of the item, decisions,
 * merge requests opened or merged, and tasks accepted or rejected. `GET /work-items/:id/events?kind=key`.
 */
export const KEY_EVENT_TYPES = [
  'work_item.created', 'work_item.step_advanced', 'work_item.done', 'work_item.cancelled', 'work_item.reopened',
  'work_item.sent_back', 'work_item.returned', 'task.tests_overridden',
  'work_item.workflow_switched', 'work_item.fast_tracked', 'work_item.step_skipped', 'work_item.step_added', 'work_item.steps_reordered', 'work_item.version_moved', 'work_item.priority_changed', 'work_item.target_date_changed', 'work_item.intake_by_ai',
  'work_item.moved',
  'work_item.phase_plan_confirmed', 'work_item.phases_changed', 'work_item.phase_plan_single', 'work_item.phase_done', 'work_item.phase_held', 'work_item.phase_cancelled', 'work_item.phase_mr_closed',
  'work_item.mr_closed', 'work_item.branch_deleted', 'work_item.branch_kept', 'work_item.mr_left_open', 'work_item.cleanup_abandoned',
  'work_item.repo_scope', 'work_item.phase_added_for_repo', 'work_item.repos_planned', 'work_item.repos_plan_failed', 'work_item.repos_replan',
  'work_item.code_reopened_for_repos',
  'work_item.coordinator_paused', 'work_item.coordinator_resumed',
  'proposal.accepted', 'proposal.rejected', 'discussion.decided',
  'code.mr_opened', 'code.mr_merged', 'code.branch_imported', 'code.branch_unlinked', 'work_item.approval_waived',
  'task.accepted', 'task.rejected',
] as const satisfies readonly EventType[]

export const EventEntry = z.object({
  id: uuid,
  type: EventType,
  actorKind: ActorKind,
  actorId: uuid.nullable(),
  actorName: z.string().nullable(),
  taskId: uuid.nullable(),
  reason: z.string().nullable(),
  payload: z.record(z.unknown()),
  createdAt: z.string(),
})
export type EventEntry = z.infer<typeof EventEntry>

/**
 * `GET /work-items/:id/events` (staff who see the item): `before` = a seq cursor, `limit` 1..100 (default 30),
 * `kind` all (default) or key events only.
 */
export const WorkItemEventsQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  /** `key`: only `KEY_EVENT_TYPES`. */
  kind: z.enum(['all', 'key']).default('all'),
})
export type WorkItemEventsQuery = z.infer<typeof WorkItemEventsQuery>

/** A timeline event with its position (`seq`, ascending in time), the paging cursor. */
export const SeqEventEntry = EventEntry.extend({ seq: z.number().int() })
export type SeqEventEntry = z.infer<typeof SeqEventEntry>

/** One page of a work item's timeline, newest first; `nextBefore` loads the older page (null at the start). */
export const WorkItemEventsPage = z.object({
  events: z.array(SeqEventEntry),
  nextBefore: z.number().int().nullable(),
})
export type WorkItemEventsPage = z.infer<typeof WorkItemEventsPage>

/** The timeline is not part of the detail: it is paged through `GET /work-items/:id/events`. */
export const WorkItemDetail = WorkItem.extend({
  steps: z.array(WorkItemStep),
  tasks: z.array(Task),
  /** The defect report of a `defect` (or extension-filed) item; null otherwise. */
  defect: DefectReportView.nullable().default(null),
  /** Where the current step may send the item back to (D14), with each edge's use; empty when none. */
  sendBackOptions: z.array(SendBackOption).default([]),
  /** Development phases (1.53.0): the workflow's step that repeats per phase, when it has one (never on a phase item). */
  repeatStepKey: z.string().nullable().default(null),
  /** A phase item: which phase of which work item it is; null otherwise. */
  phase: z
    .object({ id: uuid, parentId: uuid, parentTitle: z.string(), position: z.number().int(), total: z.number().int(), title: z.string(), shipsSeparately: z.boolean(), stepKey: z.string().nullable() })
    .nullable()
    .default(null),
  /**
   * 1.95.1: the item's workspaces, and where its workflow has the design workspace: `workspace` (a step's tasks have it,
   * items started on 1.92.0 or later of New feature and Software change), `enable` (a design step from before 1.92.0:
   * turned on from that step's tasks), `none` (no design step). `designStep` names the step, null with `none`.
   */
  workspaces: z
    .object({
      requirements: uuid.nullable(),
      design: uuid.nullable(),
      designMode: z.enum(['workspace', 'enable', 'none']),
      designStep: z.object({ key: z.string(), name: z.object({ th: z.string(), en: z.string() }), current: z.boolean() }).nullable(),
    })
    .nullable()
    .default(null),
  /** Request triage phase C (1.113.0, §12.3): the people who follow the item besides its requester (merged requests, me too). */
  coRequesters: z.array(z.object({ id: uuid, name: z.string() })).default([]),
})
export type WorkItemDetail = z.infer<typeof WorkItemDetail>

export const LiveEvent = z.object({
  type: EventType,
  projectId: uuid.nullable(),
  workItemId: uuid.nullable(),
  taskId: uuid.nullable(),
  conversationId: uuid.nullable(),
  /** Set for person-addressed events such as notifications. */
  personId: uuid.nullable(),
  /** Only on live-only events that carry details (e.g. `status.weekly_summary_outcome`). */
  payload: z.record(z.unknown()).optional(),
})
export type LiveEvent = z.infer<typeof LiveEvent>

export const RequestStatus = z.enum(['submitted', 'in_progress', 'waiting_for_you', 'done', 'cancelled'])
export type RequestStatus = z.infer<typeof RequestStatus>

export const MyRequest = z.object({
  workItemId: uuid,
  title: z.string(),
  projectName: z.string(),
  status: RequestStatus,
  currentStepName: LocalizedText.nullable(),
  updatedAt: z.string(),
  /** The step key (the portal's plain-language step wording is keyed by it); null once done or cancelled. */
  currentStepKey: z.string().nullable().default(null),
  /** The template's steps with done / current / pending, for the requester's step track. */
  steps: z.array(WorkItemStep).default([]),
  /** The expected finish date (`YYYY-MM-DD`), when the team set one. */
  targetDate: z.string().nullable().default(null),
  /** The contact person (the item's owner, proposal §8.3 "ผู้ติดต่อ"): display name only, never an id. */
  contactName: z.string().nullable().default(null),
  /**
   * Request triage phase C (1.113.0, §12.3): I follow this work item as a co-requester (my request was merged into it
   * or added to it); the primary requester accepts the delivery (D9), I may tell the team it is not yet what I need.
   */
  coRequester: z.boolean().default(false),
  /** How many other people asked for it too (a count, never their names: D10). */
  coRequesters: z.number().int().default(0),
})
export type MyRequest = z.infer<typeof MyRequest>

/**
 * A request the requester sent through chat that has no work item yet (1.62): its intake proposal waits for a PM
 * (`waiting`, shown as "รอทีมรับเรื่อง"), or a PM declined it (`declined`, kept on the list for 30 days). No link: the
 * request page needs a work item. The PM's own note is never shown.
 */
export const MyPendingRequest = z.object({
  proposalId: uuid,
  title: z.string(),
  /** The project the assistant placed it in, when it did. */
  projectName: z.string().nullable(),
  state: z.enum(['waiting', 'declined']),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
})
export type MyPendingRequest = z.infer<typeof MyPendingRequest>

/**
 * One row of the requester timeline, in plain words and without staff names: the request was received, moved
 * to a step (or back), the team asked a question or handed over the delivery, the requester answered, accepted
 * or asked for changes, the expected date changed, the request ended. `byYou` when the requester did it.
 */
export const RequestEventKind = z.enum([
  'received', 'step', 'reopened', 'question', 'delivery', 'answered', 'accepted', 'changes', 'expected_date', 'done',
  'cancelled', 'shared',
])
export type RequestEventKind = z.infer<typeof RequestEventKind>

export const RequestEvent = z.object({
  kind: RequestEventKind,
  at: z.string(),
  /** `step` / `reopened`: the step moved to. */
  stepKey: z.string().nullable(),
  stepName: LocalizedText.nullable(),
  /** `expected_date`: the new date (`YYYY-MM-DD`) or null when cleared. */
  date: z.string().nullable(),
  byYou: z.boolean(),
})
export type RequestEvent = z.infer<typeof RequestEvent>

/**
 * `GET /me/requests/:id`: the caller's own request (404 for anyone else) with its requester timeline (newest
 * first, at most `REQUEST_TIMELINE_LIMIT` rows) and `delivered`: the result text the requester already sees as
 * the input of their delivery acceptance (the latest accepted attempt of its last dependency), else null.
 */
/**
 * Something staff shared with the requester from a kept runner result (D9): a file (download with
 * `GET /me/requests/:id/shared/:shareId/download`) or a summary in plain words. Never the runner's report itself.
 */
export const RequestShare = z.object({
  id: z.string().uuid(),
  kind: z.enum(['artifact', 'summary']),
  /** The file's title, or null for a summary. */
  title: z.string().nullable(),
  text: z.string().nullable(),
  file: z.object({ fileName: z.string(), contentType: z.string(), sizeBytes: z.number().int() }).nullable(),
  sharedAt: z.string(),
})
export type RequestShare = z.infer<typeof RequestShare>

export const MyRequestDetail = MyRequest.extend({
  timeline: z.array(RequestEvent),
  delivered: z.string().nullable(),
  /** What staff shared from runner results, newest first. */
  shared: z.array(RequestShare).default([]),
})
export type MyRequestDetail = z.infer<typeof MyRequestDetail>
export const REQUEST_TIMELINE_LIMIT = 50
