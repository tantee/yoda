import { z } from 'zod'

const uuid = z.string().uuid()
const Localized = z.object({ th: z.string(), en: z.string() })

/**
 * Agent tasks (docs/design/agent-tasks-proposal.md): a free-form request for a runner agent, with a goal, the
 * inputs it may read, what it hands back and what it may do. Phase 1: read-only, report out, anchored on a work
 * item (optionally one of its tasks), started by staff.
 */
export const AgentTaskState = z.enum(['queued', 'running', 'submitted', 'accepted', 'discarded', 'cancelled', 'failed', 'expired'])
export type AgentTaskState = z.infer<typeof AgentTaskState>
/** States in which the task still waits for, or is worked by, a runner. */
export const LIVE_AGENT_TASK_STATES = ['queued', 'running'] as const satisfies readonly AgentTaskState[]

export const AgentPresetKey = z.enum(['explore', 'investigate', 'custom', 'refresh'])
export type AgentPresetKey = z.infer<typeof AgentPresetKey>

/**
 * What the task hands back: a report (always), a proposed patch (never pushed) and, for `refresh`, knowledge
 * (new draft versions of the entries it reviews, through `write_knowledge`).
 */
export const AgentOutput = z.enum(['report', 'patch', 'knowledge'])
export type AgentOutput = z.infer<typeof AgentOutput>

/** Presets staff start by hand; `refresh` is started by the knowledge-refresh schedule (D7). */
export const STAFF_AGENT_PRESETS = ['explore', 'investigate', 'custom'] as const satisfies readonly AgentPresetKey[]
/** At most this many entries are given to refresh runs per project per day (D7). */
export const KNOWLEDGE_REFRESH_DAILY_MAX = 10
/** A project's monthly runner-minute budget to start with (D10), and the share at which its owners are warned. */
export const RUNNER_MINUTES_BUDGET_DEFAULT = 600
export const RUNNER_MINUTES_WARN_RATIO = 0.8

/** The longest a task may run (D11: hard ceiling 2 h). */
export const AGENT_MAX_TIMEOUT_MINUTES = 120
export const AGENT_MIN_TIMEOUT_MINUTES = 5
/** The highest cost cap a task may carry (D11). */
export const AGENT_MAX_COST_USD = 10
/** Failed or expired runs after which an agent task fails (as for workflow AI tasks). */
export const AGENT_RUN_STRIKES = 3
/** A queued task no runner took is given up after this long (D13). */
export const AGENT_QUEUE_DAYS = 7

export type AgentPreset = {
  key: AgentPresetKey
  title: { th: string; en: string }
  description: { th: string; en: string }
  /** How to work and what a good result looks like (English: it goes to the agent). */
  instructions: string
  outputs: AgentOutput[]
  /** May the agent run commands (tests, scripts) from the runner's allowed list. */
  exec: boolean
  timeoutMinutes: number
  maxCostUsd: number
}

/** Built-in presets (§3). Free-form (`custom`) is always offered next to them. */
export const AGENT_PRESETS: Record<AgentPresetKey, AgentPreset> = {
  explore: {
    key: 'explore',
    title: { th: 'สำรวจโค้ด', en: 'Explore code' },
    description: {
      th: 'ตอบคำถามว่าโค้ดทำงานอย่างไร อยู่ตรงไหน และถ้าแก้จะกระทบอะไร พร้อมหลักฐานไฟล์และบรรทัด',
      en: 'Answer how something works, where it lives and what a change would affect, with file and line evidence.',
    },
    instructions: [
      'Explore the repositories to answer the goal. Read code, configuration, migrations and git history as needed.',
      'Answer the question directly first, then explain. Cite evidence as `repo/path:line` for every claim about the code.',
      'For impact questions, list each place that would be affected and why. Say what you could not determine.',
    ].join('\n'),
    outputs: ['report'],
    exec: false,
    timeoutMinutes: 20,
    maxCostUsd: 1,
  },
  investigate: {
    key: 'investigate',
    title: { th: 'ตรวจหาสาเหตุปัญหา', en: 'Investigate a bug' },
    description: {
      th: 'หาสาเหตุของปัญหาจากโค้ด ล็อก และผลทดสอบ แล้วเสนอวิธีแก้เป็นแพตช์ (ไม่แก้โค้ดจริง)',
      en: 'Find the root cause from the code, logs and tests, and propose a fix as a patch (no code is changed).',
    },
    instructions: [
      'Investigate the problem described in the goal and the work item. Reproduce it where you can (run the tests or a small script if commands are allowed), read the code paths involved and the logs or error text given.',
      'Report: what happens, the root cause with evidence (`repo/path:line`), how sure you are, and a proposed fix.',
      'Give the proposed fix as a unified diff in one ```diff fenced block under a "Proposed patch" heading. Do not change any file: the patch is only shown to people.',
    ].join('\n'),
    outputs: ['report', 'patch'],
    exec: true,
    timeoutMinutes: 45,
    maxCostUsd: 3,
  },
  custom: {
    key: 'custom',
    title: { th: 'งานอื่น ๆ (เขียนเอง)', en: 'Other (free-form)' },
    description: {
      th: 'เขียนเป้าหมายเอง runner ทำงานแบบอ่านอย่างเดียวและส่งรายงานกลับ',
      en: 'Write your own goal; the runner works read-only and reports back.',
    },
    instructions: 'Work towards the goal as stated. Report what you found or produced, with evidence, and what is left open.',
    outputs: ['report'],
    exec: false,
    timeoutMinutes: 30,
    maxCostUsd: 2,
  },
  refresh: {
    key: 'refresh',
    title: { th: 'ทบทวนความรู้', en: 'Refresh knowledge' },
    description: {
      th: 'ตรวจความรู้ที่ถึงรอบทบทวนกับโค้ดและแหล่งที่อ้างถึง แล้วเสนอฉบับใหม่ให้คนยืนยัน (เริ่มตามตารางเวลา)',
      en: 'Check knowledge due for review against the code and its sources, and propose new versions for people to confirm (started on a schedule).',
    },
    instructions: [
      'Review each knowledge entry listed by `list_stale_knowledge` for this run, one by one.',
      'Check every claim against the repositories (and the web pages it cites, when the web is allowed). Do not trust the entry: verify it.',
      'If the entry is still correct, call `mark_knowledge_checked` with the commit you checked against and a one-line note.',
      'If anything is wrong or missing, call `write_knowledge` with `supersedes` set to the entry id: the full corrected text (not a diff), the same type, and `sources` for what you relied on (`{repo, path, commit}` or `{url}`). People confirm it before it replaces the old version.',
      'If you cannot tell, leave the entry alone and say why in the report.',
      'Report one line per entry: checked, new version proposed, or left open, with the reason.',
    ].join('\n'),
    outputs: ['report', 'knowledge'],
    exec: false,
    timeoutMinutes: 30,
    maxCostUsd: 2,
  },
}

/** `POST /work-items/:id/agent-tasks`: staff of the project, on an active work item that is not no-AI. */
export const AgentTaskCreate = z.object({
  presetKey: z.enum(STAFF_AGENT_PRESETS).default('custom'),
  goal: z.string().trim().min(3).max(4000),
  /** One of the work item's tasks, to show the result on. */
  taskId: uuid.optional(),
  /** Repositories linked to the project to read; default: the work item's, else every repo of the project. */
  repoIds: z.array(uuid).max(10).optional(),
  /** Run commands from the runner's allowed list; default: the preset's. */
  exec: z.boolean().optional(),
  timeoutMinutes: z.number().int().min(AGENT_MIN_TIMEOUT_MINUTES).max(AGENT_MAX_TIMEOUT_MINUTES).optional(),
  /** May the agent search the web and read pages through core (D6); default on. The project and department switches still apply. */
  web: z.boolean().optional(),
})
export type AgentTaskCreate = z.input<typeof AgentTaskCreate>

export const AgentConfidence = z.enum(['high', 'medium', 'low'])
export type AgentConfidence = z.infer<typeof AgentConfidence>

export const AgentEvidence = z.object({
  /** `repo/path:line`, a commit, or a short reference. */
  ref: z.string().trim().min(1).max(300),
  note: z.string().max(500).default(''),
})
export type AgentEvidence = z.infer<typeof AgentEvidence>

/** What a run hands back (§2.3, phase 1 subset). Every part is shown to people as a draft. */
export const AgentResult = z.object({
  summary: z.string().trim().min(1).max(2000),
  report: z.string().max(50000),
  confidence: AgentConfidence.default('medium'),
  evidence: z.array(AgentEvidence).max(30).default([]),
  patch: z.string().max(50000).nullable().default(null),
  /** Set when the run stopped before it was done (timeout, cap, blocked). */
  partial: z.string().max(500).nullable().default(null),
})
export type AgentResult = z.infer<typeof AgentResult>

/** The latest run of an agent task, as staff see it. */
export const AgentTaskRun = z.object({
  state: z.enum(['running', 'succeeded', 'failed', 'expired', 'parked', 'released']),
  runnerName: z.string(),
  startedAt: z.string(),
  heartbeatAt: z.string(),
  endedAt: z.string().nullable(),
  /** The latest progress note of the run. */
  progress: z.string().nullable(),
  error: z.string().nullable(),
})
export type AgentTaskRun = z.infer<typeof AgentTaskRun>

export const AgentTask = z.object({
  id: uuid,
  projectId: uuid,
  workItemId: uuid.nullable(),
  taskId: uuid.nullable(),
  presetKey: AgentPresetKey,
  goal: z.string(),
  repos: z.array(z.object({ id: uuid, path: z.string() })),
  outputs: z.array(AgentOutput),
  exec: z.boolean(),
  web: z.boolean().default(false),
  timeoutMinutes: z.number().int(),
  maxCostUsd: z.number(),
  state: AgentTaskState,
  /** Null for a task the knowledge-refresh schedule started. */
  createdById: uuid.nullable(),
  createdByName: z.string(),
  /** The knowledge entries a `refresh` task reviews. */
  knowledgeIds: z.array(uuid).default([]),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Why the task failed, expired or was cancelled (a reason code or a short runner error). */
  reason: z.string().nullable(),
  result: AgentResult.nullable(),
  run: AgentTaskRun.nullable(),
  /** Runner minutes spent on this task (all runs, rounded up). */
  minutes: z.number().int(),
  costUsd: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type AgentTask = z.infer<typeof AgentTask>

/** `GET /work-items/:id/agent-tasks`: newest first, with the project's runner minutes this month and the runners that can take work. */
export const AgentTaskList = z.object({
  tasks: z.array(AgentTask),
  monthMinutes: z.number().int(),
  /** The project's monthly runner-minute budget (D10); null = no limit. */
  monthBudget: z.number().int().nullable().default(null),
  /** Runners with the `agent` capability, not paused or revoked, seen in the last 10 minutes. */
  runnersOnline: z.number().int(),
})
export type AgentTaskList = z.infer<typeof AgentTaskList>

export const AgentPresetView = z.object({
  key: AgentPresetKey,
  title: Localized,
  description: Localized,
  outputs: z.array(AgentOutput),
  exec: z.boolean(),
  timeoutMinutes: z.number().int(),
  maxCostUsd: z.number(),
})
export type AgentPresetView = z.infer<typeof AgentPresetView>

const META_RE = /<!--\s*yoda-result\s*([\s\S]*?)-->/g
const DIFF_RE = /```(?:diff|patch)\s*\n([\s\S]*?)```/g

/** The first paragraph of a report (headings skipped), at most 600 characters. */
function firstParagraph(text: string): string {
  const para = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#+\s.*$/gm, '').trim())
    .find((p) => p.length > 0)
  return [...(para ?? '')].slice(0, 600).join('').trim()
}

/**
 * Splits an agent's final message into an `AgentResult`: the last `<!--yoda-result {json}-->` note gives the
 * summary, confidence and evidence (any part may be missing or malformed); the rest is the report; the last
 * ```diff block is the patch when `withPatch`. Never throws.
 */
export function splitAgentResult(message: string, opts: { withPatch?: boolean } = {}): AgentResult {
  let meta: Record<string, unknown> = {}
  const notes = [...message.matchAll(META_RE)]
  const last = notes.at(-1)
  if (last) {
    try {
      const v = JSON.parse(last[1]!.trim()) as unknown
      if (v && typeof v === 'object' && !Array.isArray(v)) meta = v as Record<string, unknown>
    } catch {
      meta = {}
    }
  }
  const report = message.replace(META_RE, '').trim()
  const diffs = opts.withPatch ? [...report.matchAll(DIFF_RE)] : []
  const patch = diffs.at(-1)?.[1]?.trim() || null
  const evidence = Array.isArray(meta.evidence)
    ? meta.evidence.flatMap((e) => {
        const p = AgentEvidence.safeParse(e)
        return p.success ? [p.data] : []
      }).slice(0, 30)
    : []
  const confidence = AgentConfidence.safeParse(meta.confidence)
  const summaryRaw = typeof meta.summary === 'string' && meta.summary.trim() ? meta.summary.trim() : firstParagraph(report)
  return AgentResult.parse({
    summary: [...(summaryRaw || 'Done.')].slice(0, 2000).join(''),
    report: [...report].slice(0, 50000).join(''),
    confidence: confidence.success ? confidence.data : 'medium',
    evidence,
    patch: patch ? [...patch].slice(0, 50000).join('') : null,
    partial: typeof meta.partial === 'string' && meta.partial.trim() ? meta.partial.trim().slice(0, 500) : null,
  })
}
