import { z } from 'zod'
import { WorkflowConfidence } from './workflows.js'
import {
  floorApprovalKeys,
  LocalizedText,
  POLICY_FLOORS,
  TemplateStep,
  type TemplateTask,
  type WorkflowTemplateDef,
} from './work.js'

/**
 * Workflow customization phase C (§8.2, §9): the AI suggests skipping an optional step or adding a step from a small
 * library as an item moves on (D10), learning reads only a project's own choices (D13), and reports show how the
 * workflows run.
 *
 * An item's adaptations live on the item, never in its workflow: steps added from the library (each at its place in
 * the workflow, `libraryAnchors`, whatever step the item stood in) and optional steps a person (or, in `auto-assign`, a holding rule) agreed to skip.
 * `adaptDefinition` gives the definition the item runs; floors are never touched (added steps hold no approval and
 * change nothing in the system, and a step a floor approval sits in is never skipped).
 */

const text = (th: string, en: string) => ({ th, en })
type LibTask = Omit<TemplateTask, 'key'> & { slug: string }
const task = (slug: string, type: 'human' | 'review', role: TemplateTask['role'], title: LocalizedText, instructions: LocalizedText, dependsOn: string[] = []): LibTask => ({
  slug,
  type,
  role,
  title,
  instructions,
  dependsOn,
})

/** What the data impact check covers, asked of the deep model and of the runner alike (the runner's goal). */
const DATA_CHECK_GOAL = text(
  [
    'ตรวจผลกระทบของงานนี้ต่อข้อมูลที่มีอยู่แล้ว แบบอ่านอย่างเดียว: ห้ามแก้ไฟล์ ห้ามรัน migration และห้ามเขียนข้อมูลใด ๆ',
    'ใช้รายละเอียดงาน ข้อกำหนด แบบระบบ ผลของขั้นก่อนหน้า และโค้ดจริง (schema, migration, query, รายงาน, API, งานตามเวลา) อ้างหลักฐานทุกข้อ เช่น repo/path:line หรือชื่อเอกสาร',
    'เขียนรายงานตามหัวข้อนี้:',
    '1. สรุปผล: ไม่พบผลกระทบ / มีเรื่องต้องแก้ก่อนทำต่อ / ยังสรุปไม่ได้ พร้อมเหตุผลสั้น ๆ',
    '2. ข้อมูลเดิมที่กระทบ: ตาราง คอลัมน์ ค่า เอกสาร และไฟล์ที่เก็บไว้ เปลี่ยนอย่างไร',
    '3. ข้อมูลเดิมยังถูกต้องหรือไม่หลังเปลี่ยน: ค่าว่าง ค่าเริ่มต้น ค่าซ้ำ ชนิดข้อมูล ความสัมพันธ์ และข้อมูลที่ต้องแปลงย้อนหลัง',
    '4. แผนสำรองและย้อนกลับ: มีแล้วหรือยัง ขาดอะไร และขั้นตอนที่เสนอ',
    '5. รายงาน query หน้าจอ และระบบอื่นที่ใช้ข้อมูลนี้และอาจเสีย',
    '6. สิ่งที่ต้องแก้: เรียงตามความเสี่ยง บอกจุดที่แก้และวิธีตรวจว่าแก้แล้ว',
    'แยกสิ่งที่ตรวจพบจริงออกจากสิ่งที่สันนิษฐาน และบอกสิ่งที่ตรวจไม่ได้ อย่าคัดลอกข้อมูลส่วนบุคคลหรือข้อมูลผู้ป่วยลงในรายงาน',
    'ถ้ามีเรื่องต้องแก้ ไม่มีแผนย้อนกลับ หรือยังสรุปไม่ได้ ให้ตั้ง confidence ในบันทึกท้ายผลเป็น low เพื่อให้คนดูก่อนทำต่อ',
  ].join('\n'),
  [
    'Check the impact of this work on the data that already exists. Read only: change no file, run no migration, write no data.',
    'Use the work item, the requirements, the design, the results of the earlier steps and the real code (schema, migrations, queries, reports, APIs, scheduled jobs). Cite evidence for every point, such as repo/path:line or the document name.',
    'Write the report under these headings:',
    '1. Verdict: no impact found / something must be fixed before going on / cannot tell yet, with a short reason.',
    '2. Existing data affected: tables, columns, values, documents and stored files, and how each changes.',
    '3. Whether existing data stays correct after the change: empty values, defaults, duplicates, types, relations, and data that must be converted.',
    '4. Backup and rollback plan: whether there is one, what is missing, and the steps you propose.',
    '5. Reports, queries, screens and other systems that use this data and may break.',
    '6. What to fix, by risk: where, and how to check that it is fixed.',
    'Keep what you found apart from what you assume, and say what you could not check. Never copy personal or patient data into the report.',
    'If something must be fixed, there is no rollback plan, or you cannot tell yet, set confidence to low in the note at the end, so a person looks before the work goes on.',
  ].join('\n'),
)

/**
 * Steps the AI may add: people's tasks and reviews, and (1.117.24) the data impact check, which the deep AI model or a
 * runner does read-only. Nothing that changes the system or counts for a floor. In the order they run in a workflow
 * (`libraryAnchors`): two added at the same place keep this order.
 */
export const STEP_LIBRARY: { key: string; name: LocalizedText; description: LocalizedText; tasks: LibTask[] }[] = [
  {
    key: 'data-check',
    name: text('ตรวจผลกระทบต่อข้อมูล', 'Data impact check'),
    description: text('เมื่องานเปลี่ยนโครงสร้างหรือค่าของข้อมูลที่มีอยู่', 'When the work changes the structure or values of existing data'),
    tasks: [
      {
        slug: 'check',
        type: 'ai',
        role: 'QC',
        title: text('ตรวจผลกระทบต่อข้อมูล', 'Check the data impact'),
        instructions: text(
          'ตรวจว่าข้อมูลเดิมยังถูกต้อง มีแผนสำรองและย้อนกลับ และรายงานที่ใช้ข้อมูลนี้ไม่เสีย พร้อมบอกสิ่งที่ต้องแก้',
          'Check that existing data stays right, there is a backup and rollback plan, and reports using it still work; say what to fix',
        ),
        dependsOn: [],
        checklist: [
          text('ระบุข้อมูลเดิมที่กระทบ (ตาราง คอลัมน์ ค่า เอกสาร ไฟล์)', 'Names the existing data affected (tables, columns, values, documents, files)'),
          text('บอกว่าข้อมูลเดิมยังถูกต้องหรือไม่หลังเปลี่ยน', 'Says whether existing data stays correct after the change'),
          text('มีแผนสำรองและย้อนกลับ', 'Covers the backup and rollback plan'),
          text('บอกรายงาน query และหน้าจอที่อาจเสีย และสิ่งที่ต้องแก้', 'Names the reports, queries and screens that may break, and what to fix'),
        ],
        capability: 'draft-text',
        runBy: 'deep-or-runner',
        agent: { preset: 'explore', goal: DATA_CHECK_GOAL, web: false },
      },
    ],
  },
  {
    key: 'security-review',
    name: text('ตรวจความปลอดภัย', 'Security review'),
    description: text(
      'เมื่องานแตะการเข้าสู่ระบบ สิทธิ์ ข้อมูลส่วนบุคคล หรือการเชื่อมต่อภายนอก',
      'When the work touches sign-in, permissions, personal data or outside connections',
    ),
    tasks: [
      task('check', 'review', 'SA', text('ตรวจด้านความปลอดภัย', 'Review security'), text(
        'ตรวจการยืนยันตัวตน สิทธิ์ การเก็บและส่งข้อมูล และช่องโหว่ที่พบบ่อย บันทึกสิ่งที่ต้องแก้',
        'Check authentication, permissions, how data is stored and sent, and common vulnerabilities; note what to fix',
      )),
    ],
  },
  {
    key: 'requester-preview',
    name: text('ให้ผู้ขอทดลองก่อน', 'Requester preview'),
    description: text('เมื่อความต้องการยังไม่ชัดและควรให้ผู้ขอลองดูก่อนทำต่อ', 'When the need is unclear and the requester should try it before more work'),
    tasks: [
      task('try', 'human', 'REQUESTER', text('ทดลองและแจ้งผล', 'Try it and tell the team'), text(
        'ลองใช้สิ่งที่ทีมเตรียมไว้ แล้วบอกว่าตรงกับที่ต้องการหรือไม่',
        'Try what the team prepared and say whether it is what you need',
      )),
    ],
  },
  {
    key: 'documentation',
    name: text('จัดทำคู่มือ', 'Documentation'),
    description: text('เมื่อผู้ใช้ต้องมีคู่มือหรือขั้นตอนการใช้งานใหม่', 'When users need a guide or new instructions'),
    tasks: [
      task('write', 'human', 'BA', text('เขียนคู่มือการใช้งาน', 'Write the user guide'), text(
        'เขียนหรือปรับคู่มือและขั้นตอนที่ผู้ใช้ต้องรู้',
        'Write or update the guide and the steps users need to know',
      )),
    ],
  },
]
export const LIBRARY_STEP_KEYS = STEP_LIBRARY.map((s) => s.key) as [string, ...string[]]
export const LibraryStepKey = z.enum(LIBRARY_STEP_KEYS)

/** The step an addition puts in the item (`added-<library>`, task keys `added-<library>-<slug>`). */
export function libraryStep(key: string): TemplateStep | null {
  const lib = STEP_LIBRARY.find((s) => s.key === key)
  if (!lib) return null
  const prefix = `added-${lib.key}`
  return TemplateStep.parse({
    key: prefix,
    name: lib.name,
    tasks: lib.tasks.map(({ slug, ...t }) => ({ ...t, key: `${prefix}-${slug}`, dependsOn: t.dependsOn.map((d) => `${prefix}-${d}`) })),
  })
}

/**
 * A task of `def` by step and key, also when the step was added to the item from the library (its keys are fixed:
 * `added-<library>`), so a reader holding only the workflow version still finds it.
 */
export function findTemplateTask(def: WorkflowTemplateDef | undefined, stepKey: string, taskKey: string): TemplateTask | undefined {
  const own = def?.steps.find((s) => s.key === stepKey)?.tasks.find((x) => x.key === taskKey)
  if (own || !stepKey.startsWith('added-')) return own
  return libraryStep(stepKey.slice('added-'.length))?.tasks.find((x) => x.key === taskKey)
}

export const ItemAdaptations = z.object({
  /**
   * Steps added from the library. Where each runs is worked out from the workflow (`adaptDefinition`); `after` only
   * records the step before it when it was added. Before 1.117.26 `after` was the step the item stood in and placed
   * the step: `reorderAdaptations` finds and corrects those items. `late` is set only there: the item was already past
   * the step's place and had not done it, so it runs after this workflow step instead of being passed by.
   */
  added: z.array(z.object({ after: z.string(), library: LibraryStepKey, step: TemplateStep, late: z.string().optional() })).max(10).default([]),
  /** Optional steps a PM agreed to skip (the engine skips each as the item reaches it). */
  skipped: z.array(z.string()).max(20).default([]),
  /**
   * Optional steps auto-assign agreed to skip without a person: skipped only if the step's skip rule still holds and
   * the project's calibration does not hold auto-apply when the item reaches it (facts may change meanwhile).
   */
  autoSkipped: z.array(z.string()).max(20).default([]),
})
export type ItemAdaptations = z.infer<typeof ItemAdaptations>
export const NO_ADAPTATIONS: ItemAdaptations = { added: [], skipped: [], autoSkipped: [] }

/** Steps already agreed to be skipped, by a PM or by auto-assign. */
export const skipAgreed = (a: ItemAdaptations): string[] => [...a.skipped, ...a.autoSkipped]

const ADDED_KEYS = new Map(STEP_LIBRARY.map((s, i) => [`added-${s.key}`, i]))
/** The steps of the workflow itself, without the ones added to the item. */
const ownSteps = (def: WorkflowTemplateDef) => def.steps.filter((s) => !ADDED_KEYS.has(s.key))

const DESIGN_KEY = /^(ba|sa|design|analysis|analyze|requirements?)$/
const DEV_KEY = /^(dev|develop|development|build|code|coding|implement|implementation)$/
const TEST_KEY = /^(qc|qa|test|tests|testing|verify|verification|uat|check|confirm)$/
const TEST_TASK = /(^|-)(verify|uat|retest)(-|$)/
const RELEASE_KEY = /^(release|deploy|deployment|rollout|go-live)$/

const isDesign = (s: TemplateStep) =>
  DESIGN_KEY.test(s.key) ||
  s.tasks.some((t) => !!t.workspace || t.produces === 'design' || t.produces === 'requirements' || t.view === 'design' || t.view === 'requirements')
const isCode = (s: TemplateStep) => s.tasks.some((t) => t.capability === 'code-change')
const isTest = (s: TemplateStep) =>
  TEST_KEY.test(s.key) || s.tasks.some((t) => t.view === 'verify' || t.gate === 'test-deployment' || t.capability === 'run-tests' || TEST_TASK.test(t.key))
/** A production deployment. An infrastructure change made through its gate is that workflow's work, not its release. */
const isRelease = (s: TemplateStep) =>
  !isCode(s) && !s.tasks.some((t) => t.gate === 'infra-change') && (RELEASE_KEY.test(s.key) || s.tasks.some((t) => t.view === 'deploy' || t.key === 'deploy-production'))

/**
 * The workflow step each library step runs after, read from what the steps do (their tasks, views and usual keys), so
 * it holds for any workflow:
 *
 * - `data-check`: the last design or requirements step before the development step, else the step just before it.
 * - `security-review`: the development step (the one that changes code; in a workflow without code, the last step before
 *   testing, the release or the closing step).
 * - `requester-preview`, then `documentation`: the last test step before the release or the closing step; without a
 *   test step, the last step before the release or the closing step.
 *
 * The last step always stays last. Null for a workflow of one step: nothing can be added to it.
 */
export function libraryAnchors(def: WorkflowTemplateDef): Record<string, string> | null {
  const steps = ownSteps(def)
  const last = steps.length - 1
  if (last < 1) return null
  const find = (from: number, to: number, is: (s: TemplateStep) => boolean) => steps.findIndex((s, i) => i >= from && i < to && is(s))
  const findLast = (from: number, to: number, is: (s: TemplateStep) => boolean) => steps.findLastIndex((s, i) => i >= from && i < to && is(s))
  let dev = findLast(0, last, isCode)
  if (dev < 0) dev = find(0, last, (s) => DEV_KEY.test(s.key))
  const releaseAt = find(Math.max(1, dev + 1), last, isRelease)
  const end = releaseAt < 0 ? last : releaseAt
  if (dev < 0) {
    const test = find(1, end, isTest)
    dev = (test < 0 ? end : test) - 1
  }
  const design = findLast(0, dev, isDesign)
  const test = findLast(dev + 1, end, isTest)
  const key = (i: number) => steps[i]!.key
  const tested = key(test < 0 ? end - 1 : test)
  return {
    'data-check': key(design < 0 ? Math.max(0, dev - 1) : design),
    'security-review': key(dev),
    'requester-preview': tested,
    documentation: tested,
  }
}

/**
 * The definition an item runs: its workflow version with the steps added to it, each at its place (`libraryAnchors`). An
 * added step runs as the library has it now, not as it was stored (1.117.24: a data impact check added earlier is automatic too).
 */
export function adaptDefinition(def: WorkflowTemplateDef, a: ItemAdaptations | null | undefined): WorkflowTemplateDef {
  const anchors = a?.added.length ? libraryAnchors(def) : null
  if (!a || !anchors) return def
  const have = new Set(def.steps.map((s) => s.key))
  const extra = new Map<string, TemplateStep[]>()
  const added = [...a.added].sort((x, y) => LIBRARY_STEP_KEYS.indexOf(x.library) - LIBRARY_STEP_KEYS.indexOf(y.library))
  const lastKey = def.steps.at(-1)!.key
  for (const add of added) {
    if (have.has(add.step.key)) continue
    have.add(add.step.key)
    const at = add.late && add.late !== lastKey && def.steps.some((s) => s.key === add.late) ? add.late : anchors[add.library]!
    extra.set(at, [...(extra.get(at) ?? []), libraryStep(add.library) ?? add.step])
  }
  return { ...def, steps: def.steps.flatMap((s) => [s, ...(extra.get(s.key) ?? [])]) }
}

/** The step before `key` in `def`: what an addition records as its `after`. */
export function stepBefore(def: WorkflowTemplateDef, key: string): string {
  return def.steps[def.steps.findIndex((s) => s.key === key) - 1]?.key ?? ''
}

/**
 * Corrects an item whose steps were added before 1.117.26, right after the step it stood in at the time. Null when the
 * steps already run in the order `adaptDefinition` gives (always so after a correction and for steps added since).
 *
 * `resume` is the step the item goes on at: the first one, in the corrected order, that it had not been through. A step
 * it was at that now runs later comes in its turn, so nothing unfinished is passed by; steps it had been through stay
 * done. An added step it had not reached whose place is already behind it runs after the step it is at (`late`).
 */
export function reorderAdaptations(def: WorkflowTemplateDef, a: ItemAdaptations, currentStep: string | null): { adaptations: ItemAdaptations; resume: string; steps: string[] } | null {
  const anchors = a.added.length ? libraryAnchors(def) : null
  if (!anchors || !currentStep) return null
  const was = def.steps.map((s) => s.key)
  for (const add of a.added) {
    const at = was.indexOf(add.after)
    if (was.includes(add.step.key) || at < 0 || at === was.length - 1) continue
    was.splice(at + 1, 0, add.step.key)
  }
  const keysOf = (x: ItemAdaptations) => adaptDefinition(def, x).steps.map((s) => s.key)
  const now = keysOf(a)
  if (now.length === was.length && now.every((k, i) => k === was[i])) return null
  const at = was.indexOf(currentStep)
  if (at < 0) return null
  const passed = new Set(was.slice(0, at))
  const reached = def.steps.findLastIndex((s) => s.key === currentStep || passed.has(s.key))
  const index = (key: string) => def.steps.findIndex((s) => s.key === key)
  const placed: ItemAdaptations = {
    ...a,
    added: a.added.map((x) => (!x.late && !passed.has(x.step.key) && index(anchors[x.library]!) < reached ? { ...x, late: def.steps[reached]!.key } : x)),
  }
  const fixed = adaptDefinition(def, placed)
  const steps = fixed.steps.map((s) => s.key)
  return {
    adaptations: {
      ...placed,
      added: placed.added.map((x) => ({ ...x, after: stepBefore(fixed, x.step.key) })).sort((x, y) => steps.indexOf(x.step.key) - steps.indexOf(y.step.key)),
    },
    resume: steps.find((k) => !passed.has(k))!,
    steps,
  }
}

/**
 * Optional steps after `currentStep` an AI suggestion may skip: optional, and holding no task a policy floor rests
 * on; the last step never.
 */
export function skippableSteps(def: WorkflowTemplateDef, currentStep: string): string[] {
  const i = def.steps.findIndex((s) => s.key === currentStep)
  if (i < 0) return []
  const floors = floorApprovalKeys(def)
  return def.steps
    .slice(i + 1, -1)
    .filter((s) => s.optional && !s.tasks.some((t) => floors.has(t.key)))
    .map((s) => s.key)
}

/**
 * Library steps an item standing in `currentStep` may get now (`def`: the definition it runs): not added yet, once the
 * item has reached the step it runs after, and while its place is still ahead. So a data check is offered from the
 * design step until development, a security review from development until testing, a requester preview and
 * documentation from testing until the release.
 */
export function addableSteps(def: WorkflowTemplateDef, currentStep: string): string[] {
  const i = def.steps.findIndex((s) => s.key === currentStep)
  const anchors = libraryAnchors(def)
  if (i < 0 || !anchors) return []
  return LIBRARY_STEP_KEYS.filter((k, order) => {
    if (def.steps.some((s) => s.key === `added-${k}`)) return false
    const anchor = def.steps.findIndex((s) => s.key === anchors[k])
    let place = anchor + 1
    while ((ADDED_KEYS.get(def.steps[place]?.key ?? '') ?? Infinity) < order) place++
    return i >= anchor && i < place
  })
}

/** Whether an adaptation keeps every floor the item's workflow carries (it always should; checked anyway). */
export function keepsFloors(def: WorkflowTemplateDef, adapted: WorkflowTemplateDef): boolean {
  return def.policyTags.every((t) => !POLICY_FLOORS[t].check(def) || POLICY_FLOORS[t].check(adapted))
}

export const StepSuggestionAction = z.enum(['skip', 'add'])
export type StepSuggestionAction = z.infer<typeof StepSuggestionAction>
/**
 * `applied`: in effect without a person (an addition, or in `auto-assign` a skip whose rule holds); `proposed`: a
 * proposal waits for the PM; `accepted` / `rejected` by the PM; `superseded`: the item moved on first.
 */
export const StepSuggestionOutcome = z.enum(['applied', 'proposed', 'accepted', 'rejected', 'superseded'])
/** How the engine passed a step an AI suggestion skipped: a PM accepted it, or auto-assign applied it. */
export const SuggestedSkipBy = z.enum(['pm', 'auto-assign'])
export type SuggestedSkipBy = z.infer<typeof SuggestedSkipBy>
export type StepSuggestionOutcome = z.infer<typeof StepSuggestionOutcome>

export const StepSuggestionView = z.object({
  id: z.string().uuid(),
  workItemId: z.string().uuid(),
  stepKey: z.string(),
  action: StepSuggestionAction,
  target: z.string(),
  targetName: LocalizedText,
  reason: LocalizedText,
  confidence: WorkflowConfidence,
  outcome: StepSuggestionOutcome,
  createdAt: z.string(),
})
export type StepSuggestionView = z.infer<typeof StepSuggestionView>

/** §9.2: auto-apply falls back to proposals while a project's `high` picks are corrected more than this. */
export const CALIBRATION = { windowDays: 30, minDecided: 10, maxCorrectedRate: 0.1 } as const

export const CalibrationState = z.object({
  /** True while auto-apply waits for a person (the rate is over the threshold). */
  held: z.boolean(),
  decided: z.number().int(),
  corrected: z.number().int(),
  rate: z.number().nullable(),
  windowDays: z.number().int(),
})
export type CalibrationState = z.infer<typeof CalibrationState>

const Durations = z.object({ count: z.number().int(), medianHours: z.number().nullable(), p90Hours: z.number().nullable() })
export type Durations = z.infer<typeof Durations>

/** `GET /workflows/report` (ภาพรวมขั้นตอนงาน, §9.3). */
export const WorkflowReport = z.object({
  days: z.number().int(),
  projectId: z.string().uuid().nullable(),
  workflows: z.array(
    z.object({
      key: z.string(),
      name: LocalizedText,
      started: z.number().int(),
      done: z.number().int(),
      cycle: Durations,
      steps: z.array(z.object({ key: z.string(), name: LocalizedText, durations: Durations, skipped: z.number().int(), passed: z.number().int() })),
      picks: z.object({ suggested: z.number().int(), decided: z.number().int(), corrected: z.number().int() }),
      switchedAway: z.number().int(),
      slaBreaches: z.number().int(),
    }),
  ),
  /** AI picks per project (only projects `me` may see). */
  projects: z.array(z.object({ projectId: z.string().uuid(), name: z.string(), decided: z.number().int(), corrected: z.number().int(), calibration: CalibrationState })),
  stepSuggestions: z.object({ skip: z.record(z.number().int()), add: z.record(z.number().int()) }),
  /** Offered workflows with no item in the period. */
  unused: z.array(z.object({ key: z.string(), name: LocalizedText })),
  /** Steps skipped by every item that reached them (at least 3): candidates for editing. */
  alwaysSkipped: z.array(z.object({ key: z.string(), step: z.string(), name: LocalizedText, count: z.number().int() })),
})
export type WorkflowReport = z.infer<typeof WorkflowReport>

/** Median and 90th percentile of `hours` (nearest rank); null for none. */
export function durations(hours: number[]): Durations {
  if (!hours.length) return { count: 0, medianHours: null, p90Hours: null }
  const s = [...hours].sort((a, b) => a - b)
  const rank = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!
  const round = (n: number) => Math.round(n * 10) / 10
  return { count: s.length, medianHours: round(rank(0.5)), p90Hours: round(rank(0.9)) }
}
