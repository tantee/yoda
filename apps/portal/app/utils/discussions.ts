import type { Discussion, DiscussionResponse, Priority } from '@yoda/shared'

const RANK: Record<Priority, number> = { urgent: 0, high: 1, normal: 2, low: 3 }
const time = (d: Discussion) => new Date(d.createdAt).getTime()

/** A sorted copy: priority (urgent first, oldest first within a priority), newest first, or by project name. */
export function sortDiscussions(list: Discussion[], by: 'priority' | 'created' | 'project'): Discussion[] {
  const oldestFirst = (a: Discussion, b: Discussion) => time(a) - time(b)
  const copy = [...list]
  if (by === 'created') return copy.sort((a, b) => time(b) - time(a))
  if (by === 'project') {
    return copy.sort((a, b) => {
      if (!a.projectName !== !b.projectName) return a.projectName ? -1 : 1
      return (a.projectName ?? '').localeCompare(b.projectName ?? '') || oldestFirst(a, b)
    })
  }
  return copy.sort((a, b) => RANK[a.priority] - RANK[b.priority] || oldestFirst(a, b))
}

export interface OptionShare {
  key: string
  title: string
  pros: string
  cons: string
  votes: number
  /** Share of all votes, 0-100 (rounded); 0 when nobody voted. */
  percent: number
  recommended: boolean
  mine: boolean
  decided: boolean
  /** An option the AI brief added (1.62); people's options are kept as they wrote them. */
  byAi: boolean
  /** Deciding on it needs a detail (1.128.4). */
  needsDetail: boolean
}

/** The brief's options with their vote bars: count, share of the votes, and the recommended / my / decided marks. */
export function voteShares(d: Discussion): { options: OptionShare[]; total: number } {
  const options = d.brief?.options ?? []
  const total = options.reduce((sum, o) => sum + (d.voteCounts[o.key] ?? 0), 0)
  return {
    total,
    options: options.map((o) => {
      const votes = d.voteCounts[o.key] ?? 0
      return {
        key: o.key,
        title: o.title,
        pros: o.pros,
        cons: o.cons,
        votes,
        percent: total ? Math.round((votes / total) * 100) : 0,
        recommended: d.brief?.recommendedKey === o.key,
        mine: d.myVote === o.key,
        decided: d.decidedOptionKey === o.key,
        /** Written by the AI brief, next to the options people wrote (1.62). */
        byAi: o.by === 'ai',
        needsDetail: o.needsDetail === true,
      }
    }),
  }
}

/** Who currently votes for each option: each person's latest vote counts (responses come oldest first). */
export function votersByOption(responses: readonly DiscussionResponse[]): Record<string, string[]> {
  const latest = new Map<string, { name: string; key: string }>()
  for (const r of responses) {
    if (r.kind !== 'vote' || !r.optionKey) continue
    latest.delete(r.authorId)
    latest.set(r.authorId, { name: r.authorName, key: r.optionKey })
  }
  const out: Record<string, string[]> = {}
  for (const { name, key } of latest.values()) (out[key] ??= []).push(name)
  return out
}

const FAIL_REASONS = ['ai_stopped', 'no_ai', 'budget_exceeded', 'ai_unavailable', 'ai_failed']

/**
 * What an admin sees under a failed AI brief (1.54.1): the AI failure log's class as a short label key
 * (`aiErrors.class.*`) and a link to the log entry. Null fields where the brief has none (older rows, person briefs).
 */
export function briefFailDetail(brief: { failClass?: string | null; failureId?: string | null } | null | undefined): { classKey: string | null; logUrl: string | null } {
  const cls = brief?.failClass
  return {
    classKey: cls && /^[a-z_]{1,40}$/.test(cls) ? `aiErrors.class.${cls}` : null,
    logUrl: brief?.failureId ? `/admin/ai-errors?id=${encodeURIComponent(brief.failureId)}` : null,
  }
}
export function briefFailKey(reason: string | null): string {
  return `discussions.failReason.${reason && FAIL_REASONS.includes(reason) ? reason : 'ai_failed'}`
}

/** The raise_discussion proposal payload, defensively typed (it is data from the server). */
export function raisePayload(payload: Record<string, unknown>): { question: string; details: string; options: { key: string; title: string; needsDetail: boolean }[] } {
  const options = Array.isArray(payload.options) ? payload.options : []
  return {
    question: typeof payload.question === 'string' ? payload.question : '',
    details: typeof payload.details === 'string' ? payload.details : '',
    options: options
      .filter((o): o is { key: string; title: string } => !!o && typeof o === 'object' && typeof (o as { title?: unknown }).title === 'string')
      .map(o => ({ key: String(o.key), title: o.title, needsDetail: (o as { needsDetail?: unknown }).needsDetail === true })),
  }
}
