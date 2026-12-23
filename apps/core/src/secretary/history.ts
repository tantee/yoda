/**
 * Which earlier messages of a conversation go to the model with a new question (1.47.1). Before, the last 30
 * messages went as they were: a long new request carried unrelated topics, stale cards and repeated retries with
 * it. Now the open turn and the last few messages always go; older ones only when they are about the same thing
 * (character-trigram overlap with the question, which works for Thai without word breaks) and recent enough, or
 * clearly about the same thing whatever their age. What is dropped is covered by the rolling summary.
 */

/** Messages before the open turn that always go (about four question-and-answer turns). */
export const HISTORY_RECENT_MESSAGES = 8
/** Older messages go only when this recent (hours), unless they are clearly about the same thing. */
export const HISTORY_MAX_AGE_HOURS = 24
/** Overlap with the question for an older message to count as related, and as clearly related (any age). */
export const HISTORY_RELATED = 0.1
export const HISTORY_CLEARLY_RELATED = 0.3
/** A long question sharing less than this with everything before it starts a new topic. */
export const NEW_TOPIC_OVERLAP = 0.06
export const NEW_TOPIC_MIN_CHARS = 80

export type HistoryRow = {
  id: string
  authorKind: 'person' | 'ai' | string
  text: string
  createdAt: Date
  actions?: unknown
}

export type HistoryStats = {
  /** Messages looked at, sent, and dropped (by reason). */
  candidates: number
  sent: number
  dropped: number
  retries: number
  stale: number
  unrelated: number
  cards: number
  /** The question starts a new topic: only the open turn (and the summary) went. */
  newTopic: boolean
  /** Characters of history sent (set by the caller once the messages are built). */
  chars: number
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')

/** The character trigrams of a text (letters and digits only, any script). */
export function trigrams(s: string): Set<string> {
  const t = [...normalize(s)]
  const out = new Set<string>()
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3).join(''))
  return out
}

/** Set cosine of two trigram sets: 0 (nothing shared) to 1 (the same). */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let n = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const x of small) if (large.has(x)) n++
  return n / Math.sqrt(a.size * b.size)
}

/** An AI message whose cards asked for a choice or an answer (a project pick, intake questions): stale later on. */
function hasPromptCard(actions: unknown): boolean {
  if (!Array.isArray(actions)) return false
  return actions.some((a) => {
    const type = (a as { type?: unknown } | null)?.type
    return type === 'choice' || (typeof type === 'string' && type.startsWith('intake'))
  })
}

/**
 * Picks the rows (oldest first) to send. `turnStart`: the index of the open turn's first row (the person messages
 * after the last reply; in team threads the trigger's own index), always kept with everything after it. `keepFrom`: the
 * first message of an open chat intake: everything since is one request being told, so all of it goes (1.117.2; before,
 * a long answer looked like a new topic and the assistant asked again what the person had already said).
 */
export function selectHistory(
  rows: HistoryRow[],
  opts: { turnStart: number; triggerId: string; question: string; now?: Date; team?: boolean; keepFrom?: number },
): { rows: HistoryRow[]; stats: HistoryStats } {
  const now = (opts.now ?? new Date()).getTime()
  const stats: HistoryStats = { candidates: rows.length, sent: 0, dropped: 0, retries: 0, stale: 0, unrelated: 0, cards: 0, newTopic: false, chars: 0 }
  const q = trigrams(opts.question)
  const keep = new Array<boolean>(rows.length).fill(false)
  const turnStart = Math.max(0, Math.min(opts.turnStart, rows.length))
  const always = Math.max(0, Math.min(opts.keepFrom ?? turnStart, turnStart))
  for (let i = always; i < rows.length; i++) keep[i] = true

  // A person message sent again later (a retry after a failure, a double send) goes once, at its last place.
  const seen = new Set<string>()
  const retry = new Array<boolean>(rows.length).fill(false)
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!
    if (r.authorKind !== 'person') continue
    const key = normalize(r.text)
    if (!key) continue
    if (seen.has(key) && r.id !== opts.triggerId) retry[i] = true
    seen.add(key)
  }

  const recentFrom = Math.max(0, turnStart - HISTORY_RECENT_MESSAGES)
  const scores = rows.map((r) => overlap(q, trigrams(r.text)))
  // A long question unlike everything before it: a new topic (own conversations only; a team thread is one topic).
  const before = rows.slice(0, turnStart)
  if (!opts.team && always === turnStart && before.length && [...normalize(opts.question)].length >= NEW_TOPIC_MIN_CHARS && before.every((_, i) => scores[i]! < NEW_TOPIC_OVERLAP)) {
    stats.newTopic = true
  }
  const reason = new Array<'retries' | 'stale' | 'unrelated' | 'cards' | null>(rows.length).fill(null)
  for (let i = 0; i < always; i++) {
    const r = rows[i]!
    if (stats.newTopic) reason[i] = 'unrelated'
    else if (retry[i]) reason[i] = 'retries'
    else if (i >= recentFrom) keep[i] = true
    else if (r.authorKind === 'ai' && hasPromptCard(r.actions)) reason[i] = 'cards'
    else {
      const fresh = now - r.createdAt.getTime() <= HISTORY_MAX_AGE_HOURS * 3_600_000
      const score = scores[i]!
      if (score >= HISTORY_CLEARLY_RELATED || (fresh && score >= HISTORY_RELATED)) keep[i] = true
      else reason[i] = fresh ? 'unrelated' : 'stale'
    }
  }
  // A kept older question keeps its answer (the AI message right after it), and a kept answer its question.
  if (!stats.newTopic) {
    for (let i = 0; i < recentFrom; i++) {
      if (!keep[i]) continue
      const r = rows[i]!
      if (r.authorKind === 'person' && rows[i + 1]?.authorKind === 'ai' && (reason[i + 1] === 'unrelated' || reason[i + 1] === 'stale')) keep[i + 1] = true
      if (r.authorKind === 'ai' && rows[i - 1]?.authorKind === 'person' && (reason[i - 1] === 'unrelated' || reason[i - 1] === 'stale')) keep[i - 1] = true
    }
  }
  for (let i = 0; i < rows.length; i++) if (!keep[i] && reason[i]) stats[reason[i]!]++
  const out = rows.filter((_, i) => keep[i])
  stats.sent = out.length
  stats.dropped = rows.length - out.length
  return { rows: out, stats }
}
