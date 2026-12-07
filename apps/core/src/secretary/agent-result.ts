import { runnerPartialCode, type ActionCard, type RunnerPartialCode } from '@yoda/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { OWN_KINDS } from '../chat/audience.js'
import { postMessage, visibleConversation } from '../chat/service.js'
import { agentTasks, conversations, messages, projects } from '../db/schema.js'
import type { JobRun } from '../jobs/queue.js'
import { personAsMe } from '../proposals/service.js'
import { runWork } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

/**
 * `chat-agent-result` job (id = agent task): a runner agent task the secretary (or the person) started from a chat
 * conversation has finished, failed or expired. Its result summary is posted back into that conversation as an
 * assistant message with the task's card (so the secretary remembers it in later turns), and, in the person's own
 * conversation, sent to their LINE / Telegram chat. Idempotent: one such message per task. Nothing is posted when
 * the person can no longer see the conversation; a "do not send to AI" project's result is not quoted (card only).
 */

export type AgentResultDeps = Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config' | 'storage'>

const SUMMARY_CHARS = 1500
const thai = (s: string) => /[฀-๿]/.test(s)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** The runner's partial codes (1.62) in the chat's language; an agent's own reason as it is. */
const PARTIAL_WORDING: Record<RunnerPartialCode, { th: string; en: string }> = {
  no_screen: { th: 'ไม่มีหน้าจอที่แสดงผลได้ ดูรายงาน', en: 'No screen was rendered; see the report' },
  no_file: { th: 'ไม่มีไฟล์ที่ส่งกลับมา', en: 'No file was handed back' },
  no_change: { th: 'ไม่มีไฟล์ที่เปลี่ยน จึงไม่ได้เปิด merge request', en: 'No file was changed, so no merge request was opened' },
}
function partialWording(partial: string, th: boolean): string {
  const code = runnerPartialCode(partial)
  return code ? PARTIAL_WORDING[code][th ? 'th' : 'en'] : partial
}

/** The text of the message: the goal, then the summary (or why it stopped), in the goal's language. */
export function agentResultText(t: { goal: string; state: string; reason: string | null; summary: string | null; partial: string | null; quote: boolean }): string {
  const th = thai(t.goal)
  const goal = clip(t.goal.replace(/\s+/g, ' ').trim(), 160)
  if (t.state === 'submitted') {
    const head = th ? `ผลจาก runner: ${goal}` : `Runner result: ${goal}`
    if (!t.quote || !t.summary) return `${head}\n\n${th ? 'ดูผลในการ์ดด้านล่าง' : 'See the card below for the result.'}`
    const partial = t.partial ? `\n\n${th ? 'หมายเหตุ: ทำได้ไม่ครบ' : 'Note: partial result'} (${clip(partialWording(t.partial, th), 200)})` : ''
    return `${head}\n\n${clip(t.summary.trim(), SUMMARY_CHARS)}${partial}\n\n${th ? 'รายงานเต็มและหลักฐานอยู่ในการ์ด เก็บหรือทิ้งผลได้ที่การ์ด' : 'The full report and evidence are on the card, where the result can be kept or discarded.'}`
  }
  const why = t.reason ?? t.state
  return th ? `runner ทำงานไม่สำเร็จ (${why}): ${goal}\nถามใหม่หรือเริ่มงานใหม่ได้จากการ์ด` : `The runner could not finish (${why}): ${goal}\nAsk again, or start it again from the card.`
}

export async function postAgentResult(deps: AgentResultDeps, run: JobRun): Promise<string | null> {
  const { db } = deps
  const [t] = await db
    .select({
      id: agentTasks.id,
      goal: agentTasks.goal,
      state: agentTasks.state,
      reason: agentTasks.reason,
      result: agentTasks.result,
      createdBy: agentTasks.createdBy,
      conversationId: agentTasks.conversationId,
      projectId: agentTasks.projectId,
      noAi: projects.noAi,
    })
    .from(agentTasks)
    .innerJoin(projects, eq(projects.id, agentTasks.projectId))
    .where(eq(agentTasks.id, run.id))
  if (!t?.conversationId || !t.createdBy) return null
  if (t.state !== 'submitted' && t.state !== 'failed' && t.state !== 'expired') return null
  const me = await personAsMe(db, t.createdBy)
  const conversation = me ? await visibleConversation(db, me, t.conversationId) : null
  if (!me || !conversation) return null
  // The person may have left the project (or lost staff access) since asking: then nothing of it goes into their
  // chat or to their LINE / Telegram.
  if (!me.isStaff || !(await canSeeProject(db, me, t.projectId))) return null
  const card: ActionCard = { type: 'agent_task', agentTaskId: t.id }
  const text = agentResultText({
    goal: t.goal,
    state: t.state,
    reason: t.reason,
    summary: t.result?.summary ?? null,
    partial: t.result?.partial ?? null,
    quote: !t.noAi,
  })
  const posted = await runWork(deps, { id: null, kind: 'ai' }, async (ctx) => {
    await ctx.tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, t.conversationId!)).for('update')
    // The secretary's own reply carrying the card has a replyToId; the result message has none.
    const [done] = await ctx.tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, t.conversationId!),
          eq(messages.authorKind, 'ai'),
          isNull(messages.replyToId),
          sql`${messages.actions} @> ${JSON.stringify([card])}::jsonb`,
        ),
      )
      .limit(1)
    if (done) return null
    return postMessage(ctx, { conversationId: t.conversationId!, authorKind: 'ai', authorId: null, text, actions: [card] })
  })
  // The person's own conversation: they also hear it on LINE / Telegram (project threads have their notifications).
  if (posted && (OWN_KINDS as readonly string[]).includes(conversation.kind)) {
    const { pushToChannels } = await import('../channel-chat/service.js')
    await pushToChannels(deps, me.id, posted)
  }
  return posted
}
