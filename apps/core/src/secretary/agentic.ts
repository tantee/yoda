import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import {
  CHAT_AGENT_DEFAULTS,
  ChatAgentSettings,
  effectiveChatAgent,
  ProjectChatAgent,
  type ChatPlanItem,
  type ChatProgress,
  type ChatStep,
  type ChatStopReason,
  type ChatTrace,
  type ReasoningLevel,
} from '@yoda/shared'
import { HARD_STOP_GRACE_MS, type ChatEvent, type ChatLimitReason } from '../ai/gateway.js'
import { EXPIRE_IN_SECONDS } from '../jobs/queue.js'
import type { Db, Tx } from '../db/client.js'
import { departmentSettings, projects } from '../db/schema.js'
import type { LiveBus } from '../live/bus.js'

/**
 * The secretary's agentic loop (1.41.0): the plan tool, the rules that tell the model how to work, the limits a
 * reply runs under, and the progress tracker that turns the gateway's stream into the "กำลังคิด / ขั้นตอน" panel
 * (a live-only `chat.progress` event to the asker) and the trace kept on the reply.
 */

/**
 * Time kept free of the job queue's limit (`EXPIRE_IN_SECONDS`) for loading the history before the model runs and
 * posting the reply after it; with the gateway's hard stop, a reply never outlives its job.
 */
export const JOB_MARGIN_MS = 90_000

/**
 * Seconds a reply's model run may take: what is left of its own limit (`leftMs`), and never so much that the run
 * plus the gateway's hard stop and the margin would pass the job's 10 minutes (`jobElapsedMs` already used).
 */
export function runSeconds(leftMs: number, jobElapsedMs: number): number {
  const jobLeft = EXPIRE_IN_SECONDS * 1000 - JOB_MARGIN_MS - HARD_STOP_GRACE_MS - jobElapsedMs
  return Math.max(1, Math.floor(Math.min(leftMs, jobLeft) / 1000))
}

/** Live progress is sent at most this often while text streams (plan and step changes go at once). */
export const PROGRESS_THROTTLE_MS = 300
/** Reasoning kept: the live panel shows the tail, the trace (own conversations only) the head. */
export const REASONING_LIVE_CHARS = 1200
export const REASONING_TRACE_CHARS = 2000
export const PLAN_MAX_ITEMS = 8
export const STEPS_KEPT = 60

/** The limits for a reply: the department's, lowered by the project's (when the thread or focus has one). */
export async function chatAgentLimits(db: Db | Tx, projectId: string | null): Promise<ChatAgentSettings> {
  const [d] = await db.select({ chatAgent: departmentSettings.chatAgent }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  const dept = ChatAgentSettings.safeParse(d?.chatAgent).data ?? CHAT_AGENT_DEFAULTS
  if (!projectId) return dept
  const [p] = await db.select({ chatAgent: projects.chatAgent }).from(projects).where(eq(projects.id, projectId))
  return effectiveChatAgent(dept, ProjectChatAgent.safeParse(p?.chatAgent ?? {}).data ?? null)
}

/** How the model works through a non-trivial question (added to the system prompt). */
export function agentRules(limits: ChatAgentSettings, opts: { runner: boolean }): string[] {
  const minutes = Math.max(1, Math.round(limits.maxSeconds / 60))
  return [
    'How you work:',
    '- A simple question (a greeting, one lookup, a quick fact): answer at once, without a plan.',
    `- A non-trivial question (several lookups, comparing sources, how code works): first call update_plan with 2-${PLAN_MAX_ITEMS - 2} short items in the person's language, the last one a self-check of the answer. Then work through them with your tools, marking items in_progress and done with update_plan as you go; change the plan when what you find changes the approach.`,
    '- Read each tool result before relying on it. When a call fails or finds nothing, adjust (another query, another file) instead of repeating it.',
    `- You have at most ${limits.maxSteps} tool steps and about ${minutes} minute${minutes === 1 ? '' : 's'} for this reply.`,
    opts.runner
      ? '- When the work clearly needs more than that (exploring a whole repository, running code or tests, building a document or other artifact), do not spend your steps on it: hand it to a runner with propose_agent_task and say so in your answer.'
      : '',
    '- Before you answer, check: does it answer what was asked, and does it name its sources (knowledge entries by title, files by repository path, web pages by URL)? Say plainly what you could not find.',
  ].filter(Boolean)
}

/** Added to the system prompt for the last step when a limit is reached: tools are off, answer with what you have. */
export function wrapUpNote(reason: ChatLimitReason): string {
  const why = {
    step_limit: 'the tool step limit',
    time_limit: 'the time limit',
    token_limit: 'the token limit',
    budget_limit: 'the AI budget',
  }[reason]
  return [
    `LIMIT REACHED (${why}): you cannot call any more tools for this reply.`,
    "Answer now with what you have found, in the person's language: give the partial answer, say clearly that it is incomplete and why, list what is still left to check,",
    'and, when the rest needs exploring a whole repository or running code, suggest asking a runner (the person can ask you to start one).',
  ].join(' ')
}

/**
 * The answer when a run ended without the model's text (a limit, the hard stop, a failed wrap-up step): what is
 * left, from the plan. `generic` (threads a requester reads): the count only, never the plan's text.
 */
export function fallbackAnswer(plan: ChatPlanItem[], reason: ChatStopReason, thai: boolean, generic = false): string {
  const open = plan.filter((p) => p.status !== 'done' && p.status !== 'skipped')
  const why = thai
    ? { answered: 'เกิดข้อผิดพลาดก่อนตอบ', step_limit: 'ใช้ขั้นตอนครบตามที่กำหนด', time_limit: 'ใช้เวลาครบตามที่กำหนด', token_limit: 'ใช้โทเคนครบตามที่กำหนด', budget_limit: 'งบ AI ไม่พอ', timeout: 'ใช้เวลานานเกินไปจึงหยุด' }[reason]
    : { answered: 'an error came before the answer', step_limit: 'the step limit was reached', time_limit: 'the time limit was reached', token_limit: 'the token limit was reached', budget_limit: 'the AI budget ran out', timeout: 'it took too long and was stopped' }[reason]
  const head = thai ? `ยังตอบไม่เสร็จ (${why})` : `I could not finish this answer (${why}).`
  if (!open.length) return thai ? `${head} ลองถามใหม่ให้แคบลง หรือขอให้ runner ช่วย` : `${head} Try a narrower question, or ask a runner.`
  if (generic) return thai ? `${head} ยังเหลืออีก ${open.length} ขั้น ลองถามใหม่ให้แคบลง` : `${head} ${open.length} step(s) are still left. Try a narrower question.`
  const left = open.map((p) => `- ${p.text}`)
  return thai ? `${head} สิ่งที่ยังเหลือ:\n${left.join('\n')}` : `${head} Still left:\n${left.join('\n')}`
}

/** Under an answer that is incomplete (cut at the output limit, or the run stopped before its final answer), 1.47.1. */
export function truncatedNote(thai: boolean): string {
  return thai
    ? '_(คำตอบนี้ยังไม่ครบ: ถูกตัดเพราะยาวเกินขีดจำกัด ขอให้ "ตอบต่อ" หรือถามทีละส่วนได้)_'
    : '_(This answer is incomplete: it hit the output limit. Ask me to continue, or ask one part at a time.)_'
}

/** A plan as threads a requester reads keep it: its shape and states, not its text ("ขั้นที่ 1"). */
export function genericPlan(plan: ChatPlanItem[]): ChatPlanItem[] {
  return plan.map((p, i) => ({ text: `ขั้นที่ ${i + 1}`, status: p.status }))
}

/** The plan tool: the model's todo list for this reply (shown in the panel; changes nothing). */
export function planTool(onPlan: (items: ChatPlanItem[]) => void): ToolSet {
  return {
    update_plan: tool({
      description:
        "Set or update your plan for this reply: the whole list each time, 2-6 short items in the person's language, each pending, in_progress, done or skipped. The person sees it as your progress. Use it only for non-trivial questions.",
      inputSchema: z.object({
        items: z
          .array(z.object({ text: z.string().trim().min(1).max(200), status: z.enum(['pending', 'in_progress', 'done', 'skipped']) }))
          .min(1)
          .max(PLAN_MAX_ITEMS),
      }),
      execute: async ({ items }) => {
        onPlan(items)
        return { ok: true }
      },
    }),
  }
}

const str = (v: unknown, n = 80): string => {
  if (typeof v !== 'string') return ''
  const t = v.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const hostOf = (url: unknown): string => {
  try {
    return new URL(String(url)).host
  } catch {
    return ''
  }
}

/** Tool families: the portal's icon, and the label without arguments (requester-visible threads). */
const KINDS: Record<string, { kind: string; generic: string }> = {
  search_knowledge: { kind: 'knowledge', generic: 'ค้นในคลังความรู้' },
  project_context: { kind: 'project', generic: 'ดูข้อมูลโครงการ' },
  infra_status: { kind: 'infra', generic: 'ดูโครงสร้างพื้นฐาน' },
  // Server operations (1.101.0).
  find_servers: { kind: 'infra', generic: 'ค้นหาเครื่องเซิร์ฟเวอร์' },
  server_profile: { kind: 'infra', generic: 'อ่านข้อมูลเครื่อง' },
  gather_server_facts: { kind: 'infra', generic: 'สำรวจเครื่อง (อ่านอย่างเดียว)' },
  // Server operations phase 2 (1.103.0).
  offer_server_look: { kind: 'infra', generic: 'เตรียมให้ AI ดูเครื่อง' },
  propose_server_plan: { kind: 'propose', generic: 'เตรียมแผนงานบนเครื่อง' },
  get_run_log: { kind: 'infra', generic: 'อ่านบันทึกการรัน' },
  server_history: { kind: 'infra', generic: 'ดูประวัติการรันของเครื่อง' },
  propose_server_note: { kind: 'note', generic: 'เตรียมบันทึกของเครื่อง' },
  my_todo: { kind: 'work', generic: 'ดูงานที่ต้องทำ' },
  project_status: { kind: 'project', generic: 'ดูสถานะโครงการ' },
  work_item: { kind: 'work', generic: 'อ่านรายละเอียดงาน' },
  propose_work_item: { kind: 'propose', generic: 'เตรียมงานใหม่' },
  propose_priority: { kind: 'propose', generic: 'เตรียมเปลี่ยนความสำคัญ' },
  raise_discussion: { kind: 'propose', generic: 'เตรียมเปิดการหารือ' },
  propose_agent_task: { kind: 'runner', generic: 'ส่งงานให้ runner' },
  save_note: { kind: 'note', generic: 'บันทึกโน้ต' },
  my_requests: { kind: 'work', generic: 'ดูคำขอ' },
  request_status: { kind: 'work', generic: 'ดูสถานะคำขอ' },
  list_files: { kind: 'code', generic: 'ดูรายการไฟล์' },
  read_file: { kind: 'code', generic: 'อ่านไฟล์' },
  search_code: { kind: 'code', generic: 'ค้นโค้ด' },
  web_search: { kind: 'web', generic: 'ค้นเว็บ' },
  fetch_url: { kind: 'web', generic: 'อ่านหน้าเว็บ' },
  find_project: { kind: 'project', generic: 'ค้นหาโครงการ' },
  find_projects: { kind: 'project', generic: 'ค้นทำเนียบโครงการ' },
  propose_xp_request: { kind: 'propose', generic: 'เตรียมคำขอถึงโครงการอื่น' },
  project_surface: { kind: 'project', generic: 'อ่านสิ่งที่โครงการอื่นเปิดให้' },
  ask_project: { kind: 'propose', generic: 'เตรียมคำถามถึงโครงการอื่น' },
  ask_project_choice: { kind: 'project', generic: 'ถามว่าเป็นโครงการไหน' },
  set_focus_project: { kind: 'project', generic: 'ตั้งโครงการของแชต' },
  propose_new_project: { kind: 'propose', generic: 'เตรียมโครงการใหม่' },
  // Personal calendar (1.71.0): set_away saves an away day at once, without a confirmation card.
  set_away: { kind: 'calendar', generic: 'บันทึกช่วงไม่อยู่' },
  intake_update: { kind: 'intake', generic: 'บันทึกรายละเอียดคำขอ' },
  ask_intake_question: { kind: 'intake', generic: 'ถามรายละเอียดเพิ่ม' },
  intake_summary: { kind: 'intake', generic: 'สรุปคำขอ' },
  cancel_intake: { kind: 'intake', generic: 'ยกเลิกคำขอ' },
  // Agentic steps (1.63.0).
  past_decisions: { kind: 'knowledge', generic: 'ดูการตัดสินใจที่ผ่านมา' },
  related_items: { kind: 'work', generic: 'ค้นงานที่เกี่ยวข้อง' },
  read_item: { kind: 'work', generic: 'อ่านงานที่เกี่ยวข้อง' },
  // The requirements workspace (1.89.0).
  read_model: { kind: 'workspace', generic: 'อ่านข้อกำหนดฉบับปัจจุบัน' },
  apply_ops: { kind: 'workspace', generic: 'ปรับข้อกำหนด' },
  add_question: { kind: 'workspace', generic: 'ตั้งคำถามค้าง' },
  related_discussions: { kind: 'discussion', generic: 'ค้นประเด็นหารือที่เกี่ยวข้อง' },
  ask_runner: { kind: 'runner', generic: 'ขอให้ runner ช่วย' },
  ask_question: { kind: 'question', generic: 'ตั้งคำถาม' },
  submit_result: { kind: 'check', generic: 'ส่งร่างให้ตรวจ' },
}

/**
 * A short Thai label for a tool step ("ค้นโค้ด his-ui: PhysicalExam", "อ่านไฟล์ src/app.ts"). `generic`: no
 * arguments (threads a requester reads).
 */
export function stepLabel(name: string, input: unknown, generic = false): { kind: string; label: string } {
  const k = KINDS[name] ?? { kind: 'tool', generic: 'ใช้เครื่องมือ' }
  if (generic) return { kind: k.kind, label: k.generic }
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const repo = str(i.repo, 40)
  const at = (p: unknown) => [repo, str(p, 100)].filter(Boolean).join('/')
  const label = (() => {
    switch (name) {
      case 'search_knowledge':
        return `ค้น knowledge: ${str(i.query)}`
      case 'read_file': {
        const range = typeof i.startLine === 'number' ? ` (บรรทัด ${i.startLine}${typeof i.endLine === 'number' ? `-${i.endLine}` : ''})` : ''
        return `อ่านไฟล์ ${at(i.path)}${range}`
      }
      case 'list_files':
        return `ดูรายการไฟล์ ${at(i.path) || '/'}`
      case 'search_code':
        return `ค้นโค้ด${repo ? ` ${repo}` : ''}: ${str(i.query)}`
      case 'web_search':
        return `ค้นเว็บ: ${str(i.query)}`
      case 'fetch_url':
        return `อ่านหน้าเว็บ ${hostOf(i.url)}`
      case 'find_project':
        return `ค้นหาโครงการ: ${str(i.query ?? i.name)}`
      case 'find_projects':
        return `ค้นทำเนียบโครงการ: ${str(i.query)}`
      case 'propose_xp_request':
        return `เตรียมคำขอถึงโครงการอื่น: ${str(i.title, 60)}`
      case 'project_surface':
        return typeof i.path === 'string' && i.path ? `อ่านไฟล์สัญญาของโครงการอื่น: ${at(i.path)}` : 'อ่านสิ่งที่โครงการอื่นเปิดให้'
      case 'ask_project':
        return `เตรียมคำถามถึงโครงการอื่น: ${str(i.question, 60)}`
      case 'propose_agent_task':
        return `ส่งงานให้ runner: ${str(i.goal, 60)}`
      case 'past_decisions':
        return `ดูการตัดสินใจที่ผ่านมา: ${str(i.query)}`
      case 'related_items':
        return `ค้นงานที่เกี่ยวข้อง: ${str(i.query)}`
      case 'related_discussions':
        return `ค้นประเด็นหารือ: ${str(i.query)}`
      case 'ask_runner':
        return `ขอให้ runner ช่วย: ${str(i.goal, 60)}`
      case 'ask_question':
        return `ตั้งคำถาม: ${str(i.question, 60)}`
      case 'add_question':
        return `ตั้งคำถามค้าง: ${str(i.question, 60)}`
      case 'apply_ops': {
        const n = Array.isArray(i.ops) ? i.ops.length : 0
        return `ปรับข้อกำหนด ${n} จุด`
      }
      default:
        return k.generic
    }
  })()
  return { kind: k.kind, label: label.replace(/:\s*$/, '') }
}

/** "พบ 5 รายการ" after a step whose output is a list. */
function resultNote(output: unknown): string {
  const list = Array.isArray(output) ? output : output && typeof output === 'object' && Array.isArray((output as { results?: unknown }).results) ? (output as { results: unknown[] }).results : null
  return list ? ` · พบ ${list.length}` : ''
}

/**
 * Follows one reply's run: the plan, the tool steps, the reasoning summary and the answer as it streams. Sends the
 * state to the asker as `chat.progress` (throttled while text streams) and gives the trace kept on the reply.
 */
export class ProgressTracker {
  plan: ChatPlanItem[] = []
  steps: (ChatStep & { id: string })[] = []
  reasoning = ''
  text = ''
  phase: ChatProgress['phase'] = 'thinking'
  readonly startedAt = new Date()
  private timer: ReturnType<typeof setTimeout> | null = null
  private sentAt = 0
  private listeners: ((p: ChatProgress) => void)[] = []

  constructor(
    private opts: {
      bus: Pick<LiveBus, 'publish'>
      personId: string
      conversationId: string
      triggerId: string
      /** Threads a requester reads: steps without arguments, no reasoning, and the kept plan without its text. */
      generic: boolean
    },
  ) {}

  /** Another listener for every snapshot (the LINE / Telegram status message). */
  listen(fn: (p: ChatProgress) => void): void {
    this.listeners.push(fn)
  }

  setPlan(items: ChatPlanItem[]): void {
    this.plan = items.slice(0, PLAN_MAX_ITEMS).map((p) => ({ text: p.text.slice(0, 200), status: p.status }))
    this.send(true)
  }

  onEvent(e: ChatEvent): void {
    switch (e.type) {
      case 'step-start':
        // The answer is the last step's text: a step that goes on to call tools was thinking aloud.
        this.text = ''
        break
      case 'text':
        this.text += e.delta
        this.phase = 'answering'
        this.send(false)
        break
      case 'reasoning':
        if (this.opts.generic) break
        this.reasoning += e.delta
        this.send(false)
        break
      case 'tool-call': {
        this.phase = 'working'
        this.text = ''
        if (e.name === 'update_plan') break
        const { kind, label } = stepLabel(e.name, e.input, this.opts.generic)
        this.steps.push({ id: e.id, kind, label, status: 'running' })
        if (this.steps.length > STEPS_KEPT) this.steps.shift()
        this.send(true)
        break
      }
      case 'tool-result': {
        const s = this.steps.find((x) => x.id === e.id)
        if (!s) break
        s.status = e.ok ? 'done' : 'failed'
        if (e.ok && !this.opts.generic) s.label = `${s.label}${resultNote(e.output)}`.slice(0, 200)
        this.send(true)
        break
      }
      case 'step-end':
      case 'limit':
        break
    }
  }

  snapshot(): ChatProgress {
    return {
      conversationId: this.opts.conversationId,
      triggerId: this.opts.triggerId,
      phase: this.phase,
      plan: this.plan,
      steps: this.steps.map(({ id: _id, ...s }) => s),
      reasoning: this.reasoning ? this.reasoning.slice(-REASONING_LIVE_CHARS) : null,
      text: this.text,
      startedAt: this.startedAt.toISOString(),
    }
  }

  /** The run ended (answered or failed): one last event so the panel closes. */
  done(): void {
    this.phase = 'done'
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.publish()
  }

  /** The trace kept on the reply; the reasoning summary only where the asker alone reads it (`keepReasoning`). */
  trace(stats: ChatTrace['stats'], keepReasoning: boolean): ChatTrace {
    return {
      // Threads a requester reads keep no plan text (the model writes it from internal context).
      plan: this.opts.generic ? genericPlan(this.plan) : this.plan,
      steps: this.steps.map(({ id: _id, ...s }) => ({ ...s, status: s.status === 'running' ? 'failed' : s.status })),
      reasoning: keepReasoning && this.reasoning.trim() ? this.reasoning.trim().slice(0, REASONING_TRACE_CHARS) : null,
      stats,
    }
  }

  private send(now: boolean): void {
    const wait = PROGRESS_THROTTLE_MS - (Date.now() - this.sentAt)
    if (now || wait <= 0) {
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
      this.publish()
      return
    }
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.publish()
    }, wait)
    this.timer.unref?.()
  }

  private publish(): void {
    this.sentAt = Date.now()
    const payload = this.snapshot()
    // To the asker only: other readers of a team thread see the reply when it is posted.
    this.opts.bus.publish({
      type: 'chat.progress',
      projectId: null,
      workItemId: null,
      taskId: null,
      conversationId: null,
      personId: this.opts.personId,
      payload: payload as unknown as Record<string, unknown>,
    })
    for (const fn of this.listeners) {
      try {
        fn(payload)
      } catch {
        // best effort
      }
    }
  }
}

export type { ReasoningLevel }
