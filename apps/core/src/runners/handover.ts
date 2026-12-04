import { and, desc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { agentRuns, events, knowledgeEntries, runners } from '../db/schema.js'
import { fence } from '../knowledge/context-pack.js'

/** At most this many earlier runs, progress notes per run, and entries are listed; the section at most this long. */
const RUNS = 3
const NOTES = 5
const ENTRIES = 30
export const HANDOVER_MAX_CHARS = 8_000

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * "# Previous attempts" for a run's context pack (runner network resilience, item 3): when earlier runs of the same
 * task ended without a result (failed, expired after the hold, released, parked), the new run gets what they did,
 * so it continues instead of starting from zero and does not repeat side effects: each run's end and reason (a
 * failed run's reason is the runner's summary), its progress notes, and the knowledge entries the task already
 * wrote (with how to update them rather than post them again). For code runs, the worktree already starts from the
 * branch an earlier run pushed. Empty when there is no earlier run. `taskId` is the workflow task or the agent
 * task (`kind`); `sourceRef` is what its entries carry (the same id).
 */
export async function previousAttempts(
  db: Db,
  ref: { kind: 'task' | 'agent'; taskId: string; currentRunId: string; code: boolean; digest?: string | null },
): Promise<string> {
  const byTask = ref.kind === 'task' ? eq(agentRuns.taskId, ref.taskId) : eq(agentRuns.agentTaskId, ref.taskId)
  const runs = await db
    .select({ id: agentRuns.id, state: agentRuns.state, endedAt: agentRuns.endedAt, error: agentRuns.error, runner: runners.name })
    .from(agentRuns)
    .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
    .where(and(byTask, ne(agentRuns.id, ref.currentRunId), notInArray(agentRuns.state, ['running', 'succeeded'])))
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(RUNS)
  // D8: the digest of the task's agent session held elsewhere (or dropped) carries over even to a new attempt.
  if (!runs.length) return ref.digest ? digestOnly(ref.digest, ref.code) : ''
  const ids = runs.map((r) => r.id)
  const ends = await db
    .select({ runId: sql<string>`${events.payload}->>'runId'`, reason: events.reason, note: sql<string | null>`${events.payload}->>'note'`, type: events.type })
    .from(events)
    .where(and(inArray(events.type, ['run.failed', 'run.expired', 'run.released', 'run.parked', 'run.progress']), inArray(sql`${events.payload}->>'runId'`, ids)))
    .orderBy(events.seq)
  const entries = await db
    .select({ id: knowledgeEntries.id, type: knowledgeEntries.type, title: knowledgeEntries.title, status: knowledgeEntries.status })
    .from(knowledgeEntries)
    .where(
      and(
        eq(knowledgeEntries.sourceKind, 'ai'),
        eq(knowledgeEntries.sourceRef, ref.taskId),
        isNull(knowledgeEntries.supersededAt),
        isNull(knowledgeEntries.supersedesId),
        ne(knowledgeEntries.type, 'progress'),
      ),
    )
    .orderBy(knowledgeEntries.createdAt)
    .limit(ENTRIES)

  const lines = [
    '# Previous attempts',
    '',
    'Earlier runs of this same task ended before handing back a result. Continue from where they left off: do not',
    'redo work they finished, and do not repeat their side effects.',
    '',
  ]
  for (const r of runs) {
    const end = ends.find((e) => e.runId === r.id && e.type !== 'run.progress')
    const why = oneLine([r.error, end?.note, end?.reason].find((x) => x && x.trim()) ?? '')
    lines.push(`## Run on ${oneLine(r.runner)}: ${r.state}${r.endedAt ? ` at ${r.endedAt.toISOString()}` : ''}`, '')
    if (why) lines.push(`Why it ended: ${why.slice(0, 600)}`, '')
    const notes = ends.filter((e) => e.runId === r.id && e.type === 'run.progress' && e.note).slice(-NOTES)
    if (notes.length) lines.push('Its progress notes (oldest first):', '', fence(notes.map((n) => `- ${oneLine(n.note!)}`).join('\n')), '')
  }
  if (ref.digest) lines.push(...digestLines(ref.digest))
  if (entries.length) {
    lines.push(
      '## Knowledge this task already wrote',
      '',
      'These entries exist. Do not post them again: writing the same type and title updates your own draft, and',
      '`supersedes` proposes a new version of a confirmed one.',
      '',
      ...entries.map((e) => `- ${e.type} \`${e.id}\` ${e.status === 'draft' ? '[draft] ' : ''}${oneLine(e.title).slice(0, 200)}`),
      '',
    )
  }
  if (ref.code) {
    lines.push(
      '## Code',
      '',
      'If an earlier run pushed the work branch, your worktree already starts from it: check `git log` for the commits',
      'it made before changing anything.',
      '',
    )
  }
  const text = lines.join('\n')
  return text.length > HANDOVER_MAX_CHARS ? `${text.slice(0, HANDOVER_MAX_CHARS - 2)}…\n` : text
}

function digestLines(digest: string): string[] {
  return [
    '## Where the last agent session left off',
    '',
    'An earlier session on this task (on another runner, or one that was cleaned up) summed up its work:',
    '',
    fence(digest),
    '',
  ]
}

/** No earlier run of this attempt, only the digest of the task's earlier session (D8). */
function digestOnly(digest: string, code: boolean): string {
  const lines = ['# Previous attempts', '', ...digestLines(digest)]
  if (code) lines.push('## Code', '', 'Your worktree starts from the work branch the earlier session pushed: check `git log` before changing anything.', '')
  const text = lines.join('\n')
  return text.length > HANDOVER_MAX_CHARS ? `${text.slice(0, HANDOVER_MAX_CHARS - 2)}…\n` : text
}
