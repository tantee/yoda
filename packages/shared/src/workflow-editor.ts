import { z } from 'zod'
import { ProjectRole } from './projects.js'
import {
  LocalizedText,
  POLICY_FLOORS,
  PolicyTag,
  REQUEST_TYPE_FLOORS,
  withoutOptional,
  WorkflowTemplateDef,
  workflowProblems,
  type WorkflowProblem,
} from './work.js'

/**
 * Workflow customization, phase B (docs/design/workflow-customization-proposal.md §6): department and project
 * workflows cloned from a built-in (or started blank), edited as a draft, checked, published as immutable versions,
 * imported and exported as JSON. Built-in workflows ship with Yoda and are never edited.
 */

/** Who owns a workflow: Yoda (built-in), the department (admins edit), or one project (its PMs and admins edit). */
export const WorkflowScope = z.enum(['builtin', 'department', 'project'])
export type WorkflowScope = z.infer<typeof WorkflowScope>

/**
 * Department and project workflows live in their own namespace: their keys start with `x-` (CUSTOM_KEY_PREFIX) and
 * built-in keys never do, so a release can always install a new built-in workflow (no custom key can take it first).
 * Keys are unique across every scope (a project's workflow never shadows another's key).
 */
export const CUSTOM_KEY_PREFIX = 'x-'
export const WorkflowKey = z.string().regex(/^x-[a-z0-9][a-z0-9-]{1,37}$/, 'a custom workflow key starts with x-')
export type WorkflowKey = z.infer<typeof WorkflowKey>

export const WorkflowBasedOn = z.object({ key: z.string(), version: z.number().int().min(1) })
export type WorkflowBasedOn = z.infer<typeof WorkflowBasedOn>

/**
 * The department's workflow policy (D5, admins only): extra floors per request type, on top of the built-in ones
 * (which can never be removed), and built-in workflows the department does not use (hidden from every project).
 */
export const WorkflowPolicy = z.object({
  requestTypeFloors: z.record(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), z.array(PolicyTag).max(4)).default({}),
  hidden: z.array(z.string()).max(50).default([]),
})
export type WorkflowPolicy = z.infer<typeof WorkflowPolicy>

/** The floors every request type needs: the built-in ones and the department's, merged (never fewer). */
export function effectiveTypeFloors(policy: WorkflowPolicy | null | undefined): Record<string, PolicyTag[]> {
  const out: Record<string, PolicyTag[]> = {}
  for (const [type, tags] of Object.entries(REQUEST_TYPE_FLOORS)) out[type] = [...tags]
  for (const [type, tags] of Object.entries(policy?.requestTypeFloors ?? {})) out[type] = [...new Set([...(out[type] ?? []), ...tags])].sort()
  return out
}

/** What the checks of a customized workflow know about where it lives. */
export type WorkflowCheckContext = {
  /** Policy tags the workflow may not drop: those of the workflow it was cloned from, and of its published version. */
  lockedTags: readonly PolicyTag[]
  /** Request type floors in force (effectiveTypeFloors). */
  requestTypeFloors?: Record<string, readonly PolicyTag[]>
  /** Agent preset keys usable in the scope; null skips the check. */
  presets?: readonly string[] | null
  /** Presets that exist but a workflow step may not start (write presets, `refresh`, custom ones not open to workflows). */
  notStartablePresets?: readonly string[] | null
  /** File template keys usable in the scope; null skips the check. */
  fileTemplates?: readonly string[] | null
  /** Roles someone in the project holds (project workflows); null skips the warning. */
  staffedRoles?: readonly string[] | null
}

/**
 * Every check of a customized workflow (§6.4): the structural ones (workflowProblems) and, for workflows people edit,
 * floors present (locked tags kept), nothing closes silently (the last step keeps a requester or PM approval, also
 * when every optional part is skipped), presets and file templates that exist, and roles nobody holds (a warning).
 */
export function checkWorkflow(def: WorkflowTemplateDef, ctx: WorkflowCheckContext): WorkflowProblem[] {
  const out = workflowProblems(def, ctx.requestTypeFloors ?? REQUEST_TYPE_FLOORS)
  for (const tag of ctx.lockedTags) {
    if (!def.policyTags.includes(tag)) {
      out.push({ code: 'locked_tag_removed', severity: 'error', params: { tag }, message: `policy ${tag} is locked (${POLICY_FLOORS[tag].en}) and cannot be removed` })
    }
  }
  const closes = (d: WorkflowTemplateDef) => {
    const last = d.steps[d.steps.length - 1]
    return !!last && last.tasks.some((t) => t.type === 'approval' && (t.role === 'REQUESTER' || t.role === 'PM'))
  }
  const last = def.steps[def.steps.length - 1]
  if (!closes(def) || !closes(withoutOptional(def))) {
    out.push({ code: 'no_requester_close', severity: 'error', step: last?.key, message: 'the last step needs a requester or PM approval that is not optional, so nothing closes silently' })
  }
  const roles = new Set<string>()
  for (const step of def.steps) {
    for (const t of step.tasks) {
      const at = { step: step.key, task: t.key }
      if (t.role !== 'REQUESTER') roles.add(t.role)
      if (t.agent && ctx.notStartablePresets?.includes(t.agent.preset)) {
        out.push({ code: 'preset_not_workflow', severity: 'error', ...at, params: { preset: t.agent.preset }, message: `task ${t.key}: agent preset ${t.agent.preset} cannot be started by a workflow step` })
      } else if (ctx.presets && t.agent && !ctx.presets.includes(t.agent.preset)) {
        out.push({ code: 'unknown_preset', severity: 'error', ...at, params: { preset: t.agent.preset }, message: `task ${t.key}: no agent preset ${t.agent.preset} here` })
      }
      // A code change that reads nothing writes code blind: no requirements, no design, no test cases.
      if (t.capability === 'code-change' && !t.dependsOn.length && !t.inputs?.length) {
        out.push({ code: 'code_without_inputs', severity: 'warning', ...at, message: `code task ${t.key} reads no earlier results: give it the requirements, design and test cases as inputs` })
      }
      if (ctx.fileTemplates && t.fileTemplate && !ctx.fileTemplates.includes(t.fileTemplate)) {
        out.push({ code: 'unknown_file_template', severity: 'error', ...at, params: { template: t.fileTemplate }, message: `task ${t.key}: no file template ${t.fileTemplate} here` })
      }
    }
  }
  if (ctx.staffedRoles) {
    for (const role of [...roles].sort()) {
      if (!ctx.staffedRoles.includes(role)) out.push({ code: 'role_unstaffed', severity: 'warning', params: { role }, message: `nobody in the project holds the role ${role}` })
    }
  }
  return out
}

export const WorkflowProblemView = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  step: z.string().optional(),
  task: z.string().optional(),
  params: z.record(z.string()).optional(),
  message: z.string(),
})
export type WorkflowProblemView = z.infer<typeof WorkflowProblemView>

/** One change between two versions of a workflow (the "the original has a new version" notice, publish review). */
export const WorkflowChange = z.object({
  kind: z.enum(['meta', 'step_added', 'step_removed', 'step_changed', 'step_moved', 'task_added', 'task_removed', 'task_changed']),
  step: z.string().optional(),
  task: z.string().optional(),
  name: LocalizedText.optional(),
})
export type WorkflowChange = z.infer<typeof WorkflowChange>

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** What changed from `a` to `b`, step by step and task by task (keys identify them). */
export function diffWorkflows(a: WorkflowTemplateDef, b: WorkflowTemplateDef): WorkflowChange[] {
  const out: WorkflowChange[] = []
  const meta = (d: WorkflowTemplateDef) => ({ name: d.name, description: d.description, weight: d.weight, policyTags: d.policyTags, fastTrack: d.fastTrack, captureDecisions: d.captureDecisions, intake: d.intake })
  if (!same(meta(a), meta(b))) out.push({ kind: 'meta' })
  const aSteps = new Map(a.steps.map((s, i) => [s.key, { s, i }]))
  const bSteps = new Map(b.steps.map((s, i) => [s.key, { s, i }]))
  const aKeys = a.steps.map((s) => s.key).filter((k) => bSteps.has(k))
  const bKeys = b.steps.map((s) => s.key).filter((k) => aSteps.has(k))
  for (const s of b.steps) {
    const old = aSteps.get(s.key)
    if (!old) {
      out.push({ kind: 'step_added', step: s.key, name: s.name })
      continue
    }
    const { tasks: ta, ...ra } = old.s
    const { tasks: tb, ...rb } = s
    if (!same(ra, rb)) out.push({ kind: 'step_changed', step: s.key, name: s.name })
    if (aKeys.indexOf(s.key) !== bKeys.indexOf(s.key)) out.push({ kind: 'step_moved', step: s.key, name: s.name })
    const tA = new Map(ta.map((t) => [t.key, t]))
    const tB = new Map(tb.map((t) => [t.key, t]))
    for (const t of tb) {
      const o = tA.get(t.key)
      if (!o) out.push({ kind: 'task_added', step: s.key, task: t.key, name: t.title })
      else if (!same(o, t)) out.push({ kind: 'task_changed', step: s.key, task: t.key, name: t.title })
    }
    for (const t of ta) if (!tB.has(t.key)) out.push({ kind: 'task_removed', step: s.key, task: t.key, name: t.title })
  }
  for (const s of a.steps) if (!bSteps.has(s.key)) out.push({ kind: 'step_removed', step: s.key, name: s.name })
  return out
}

/** A workflow in the list: where it lives, what is published, whether a draft waits, and what `me` may do. */
export const WorkflowEntry = z.object({
  key: z.string(),
  scope: WorkflowScope,
  projectId: z.string().uuid().nullable(),
  projectName: z.string().nullable(),
  name: LocalizedText,
  description: LocalizedText.nullable(),
  /** The latest published version; null while a new workflow has only its draft. */
  version: z.number().int().nullable(),
  policyTags: z.array(PolicyTag),
  requestTypes: z.array(z.string()),
  stepCount: z.number().int(),
  hasDraft: z.boolean(),
  archived: z.boolean(),
  /** Built-in only: the department hides it from every project. */
  hidden: z.boolean(),
  basedOn: WorkflowBasedOn.nullable(),
  /** The workflow it was cloned from has a newer version than `basedOn` (§6.2 "ต้นฉบับมีรุ่นใหม่"). */
  baseUpdate: z.number().int().nullable(),
  /** Open work items on this workflow (any version). */
  openItems: z.number().int(),
  canEdit: z.boolean(),
  updatedAt: z.string(),
})
export type WorkflowEntry = z.infer<typeof WorkflowEntry>

export const WorkflowList = z.object({
  workflows: z.array(WorkflowEntry),
  /** May `me` create department workflows (admins) / project workflows in the listed project (its PMs, admins). */
  canEditDepartment: z.boolean(),
  canEditProject: z.boolean(),
})
export type WorkflowList = z.infer<typeof WorkflowList>

export const WorkflowVersionInfo = z.object({
  version: z.number().int(),
  createdAt: z.string(),
  createdByName: z.string().nullable(),
  openItems: z.number().int(),
})
export type WorkflowVersionInfo = z.infer<typeof WorkflowVersionInfo>

/** `GET /workflows/:key`: the entry, its published definition, its draft (with its problems) and its versions. */
export const WorkflowDetail = z.object({
  entry: WorkflowEntry,
  published: WorkflowTemplateDef.nullable(),
  draft: z
    .object({
      definition: WorkflowTemplateDef,
      baseVersion: z.number().int().nullable(),
      updatedAt: z.string(),
      updatedByName: z.string().nullable(),
    })
    .nullable(),
  problems: z.array(WorkflowProblemView),
  lockedTags: z.array(PolicyTag),
  versions: z.array(WorkflowVersionInfo),
  /** What the editor's pickers offer here: agent presets and file templates usable in the scope (key and Thai name). */
  presets: z.array(z.object({ key: z.string(), name: LocalizedText })),
  fileTemplates: z.array(z.object({ key: z.string(), name: z.string() })),
})
export type WorkflowDetail = z.infer<typeof WorkflowDetail>

/** `POST /workflows/:key/clone`: a copy in the department or a project, with a new key and name. */
export const WorkflowClone = z.object({
  scope: z.enum(['department', 'project']),
  projectId: z.string().uuid().optional(),
  key: WorkflowKey,
  name: LocalizedText,
})
export type WorkflowClone = z.infer<typeof WorkflowClone>

/** `POST /workflows`: a new workflow from a two-step starter (intake, then close). */
export const WorkflowCreate = WorkflowClone
export type WorkflowCreate = z.infer<typeof WorkflowCreate>

/** `PUT /workflows/:key/draft`: the whole definition (its key is the workflow's; a different one is refused). */
export const WorkflowDraftSave = z.object({ definition: z.unknown() })
export type WorkflowDraftSave = z.infer<typeof WorkflowDraftSave>

export const WorkflowDraftResult = z.object({ problems: z.array(WorkflowProblemView) })
export type WorkflowDraftResult = z.infer<typeof WorkflowDraftResult>

/** The export file (§6.7): the same JSON as the built-in templates plus scope, basedOn and policy tags. */
export const WORKFLOW_EXPORT_FORMAT = 'yoda-workflow'
export const WorkflowExport = z.object({
  format: z.literal(WORKFLOW_EXPORT_FORMAT),
  formatVersion: z.literal(1),
  scope: WorkflowScope,
  basedOn: WorkflowBasedOn.nullable(),
  policyTags: z.array(PolicyTag),
  definition: z.unknown(),
})
export type WorkflowExport = z.infer<typeof WorkflowExport>

/**
 * `POST /workflows/import`: an export file into the department or a project. It always lands as a draft: of the
 * workflow `key` names (when it is already one of the scope's), else of a new workflow with that key.
 */
export const WorkflowImport = z.object({
  scope: z.enum(['department', 'project']),
  projectId: z.string().uuid().optional(),
  key: WorkflowKey,
  file: z.unknown(),
})
export type WorkflowImport = z.infer<typeof WorkflowImport>

/** One open item on an older version and whether it may move to the latest one (§6.5, D8). */
export const WorkflowMoveCandidate = z.object({
  workItemId: z.string().uuid(),
  title: z.string(),
  projectId: z.string().uuid(),
  projectName: z.string(),
  version: z.number().int(),
  stepKey: z.string().nullable(),
  /** Null when safe; else why not (`step_missing`, `task_missing`, `task_changed`, `approval_dropped`, `task_behind`, `floor_behind`). */
  unsafe: z.string().nullable(),
  /** The task (or step) the reason is about. */
  unsafeAt: z.string().nullable(),
})
export type WorkflowMoveCandidate = z.infer<typeof WorkflowMoveCandidate>

export const WorkflowMovePlan = z.object({ toVersion: z.number().int().nullable(), items: z.array(WorkflowMoveCandidate) })
export type WorkflowMovePlan = z.infer<typeof WorkflowMovePlan>

/** `POST /workflows/:key/move`: move these open items (each only when safe) to the latest version. */
export const WorkflowMove = z.object({ workItemIds: z.array(z.string().uuid()).min(1).max(500) })
export type WorkflowMove = z.infer<typeof WorkflowMove>

export const WorkflowMoveResult = z.object({ moved: z.array(z.string().uuid()), refused: z.array(WorkflowMoveCandidate) })
export type WorkflowMoveResult = z.infer<typeof WorkflowMoveResult>

/** `POST /workflows/:key/base`: adopt the original's newer version as the draft, or dismiss the notice. */
export const WorkflowBaseAction = z.object({ action: z.enum(['adopt', 'dismiss']) })
export type WorkflowBaseAction = z.infer<typeof WorkflowBaseAction>

/** `GET /admin/workflow-policy`: the policy, the built-in floors (locked) and the request types workflows serve. */
export const WorkflowPolicyView = z.object({
  policy: WorkflowPolicy,
  builtinFloors: z.record(z.array(PolicyTag)),
  requestTypes: z.array(z.string()),
  builtins: z.array(z.object({ key: z.string(), name: LocalizedText })),
  /** Request types whose own workflows (those serving the type in the chat) all lack a floor the policy needs (a warning). */
  unserved: z.array(z.string()),
})
export type WorkflowPolicyView = z.infer<typeof WorkflowPolicyView>

/** Roles a workflow task may name (the editor's role picker). */
export const WORKFLOW_ROLES = [...ProjectRole.options, 'REQUESTER'] as const

/** The starter of a new workflow: the PM accepts it, then the requester accepts the result. */
export function starterWorkflow(key: string, name: LocalizedText): WorkflowTemplateDef {
  return WorkflowTemplateDef.parse({
    key,
    name,
    weight: 2,
    steps: [
      {
        key: 'intake',
        name: { th: 'รับเรื่อง', en: 'Intake' },
        tasks: [{ key: 'accept', type: 'approval', role: 'PM', title: { th: 'รับเรื่อง', en: 'Accept the request' }, instructions: { th: 'ตรวจว่าคำขอครบถ้วนและรับเรื่อง', en: 'Check the request is complete and accept it' } }],
      },
      {
        key: 'work',
        name: { th: 'ดำเนินการ', en: 'Do the work' },
        tasks: [{ key: 'do', type: 'human', role: 'DEV', title: { th: 'ดำเนินการ', en: 'Do the work' }, instructions: { th: 'ทำงานตามคำขอและแนบผลลัพธ์', en: 'Do the work and attach the result' } }],
      },
      {
        key: 'close',
        name: { th: 'ปิดงาน', en: 'Close' },
        tasks: [{ key: 'requester-accepts', type: 'approval', role: 'REQUESTER', title: { th: 'ผู้ขอรับมอบงาน', en: 'Requester accepts' }, instructions: { th: 'ตรวจผลลัพธ์และยืนยันรับมอบ', en: 'Check the result and accept it' } }],
      },
    ],
  })
}
