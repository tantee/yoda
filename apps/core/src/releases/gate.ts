import { ACTIVE_TASK_STATES, floorApprovalKeys, type WorkflowTemplateDef } from '@yoda/shared'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { conflictResolutions, events, tasks, type workItems } from '../db/schema.js'
import { ownerFloorBarred } from '../work/assign.js'
import { importedAuthorsOf, requiredApproval } from '../imports/service.js'

type Conn = Db | Tx
type ItemRow = typeof workItems.$inferSelect

/**
 * The merge gate (security review of PR #113, finding 1): a release merge never stands in for a review nobody did.
 * Yoda may merge an item's merge requests only when every review and approval of its workflow up to and including the
 * code step is done — the current attempt, approved by a person (never the system), the code reviews by someone who is
 * neither the implementer nor the requester, a policy floor by someone its rules allow — no rework of the code is
 * under way, and the code review approved exactly the commits the merge requests are at now.
 *
 * Returns null when nothing is missing, else the first gap: `rework_active`, `review_pending`, `review_missing`,
 * `floor_missing`, `review_stale`, `not_independent`.
 */
export type GateGap = 'rework_active' | 'review_pending' | 'review_missing' | 'floor_missing' | 'review_stale' | 'not_independent'

export type GateFacts = {
  gap: GateGap | null
  /** People who approved the gating reviews and approvals (a release confirmer must be someone else on production). */
  approvers: string[]
  /** People who implemented the code (the confirmer must not be one of them). */
  implementers: string[]
}

const ACTIVE = new Set<string>(ACTIVE_TASK_STATES)

type Applied = { from: string; to: string; by: string }

/**
 * Phase D: the conflict resolutions applied to each merge request (item commit before → after, who confirmed) that
 * changed nothing beyond the conflicted files against git's own merge of the two sides.
 */
async function appliedChains(db: Conn, mrIds: string[]): Promise<Map<string, Applied[]>> {
  const out = new Map<string, Applied[]>()
  if (!mrIds.length) return out
  const rows = await db
    .select({ mrId: conflictResolutions.mergeRequestId, confirmation: conflictResolutions.confirmation })
    .from(conflictResolutions)
    .where(and(inArray(conflictResolutions.mergeRequestId, mrIds), eq(conflictResolutions.state, 'applied')))
  for (const r of rows) {
    const c = r.confirmation
    // Only a resolution limited to the conflicted files (`scoped`) carries the review; anything else needs a new one.
    if (!c?.appliedSha || c.scoped !== true) continue
    out.set(r.mrId, [...(out.get(r.mrId) ?? []), { from: c.itemSha.toLowerCase(), to: c.appliedSha.toLowerCase(), by: c.by }])
  }
  return out
}

/**
 * Does the reviewed commit lead to the merge request's head now, through conflict resolutions Yoda applied (phase D)?
 * Each step must start at the commit the previous one ended on and be confirmed by someone independent of the code
 * and of the review: a resolution is reviewed by its confirmer as the code was by its reviewer. Any other commit on
 * the branch makes the review stale.
 */
export function reaches(reviewed: string | null, head: string, chain: Applied[], independent: (by: string) => boolean): boolean {
  if (!reviewed) return false
  let at = reviewed.toLowerCase()
  const target = head.toLowerCase()
  for (let i = 0; i <= chain.length && at !== target; i++) {
    const step = chain.find((c) => c.from === at && independent(c.by))
    if (!step) return false
    at = step.to
  }
  return at === target
}

export async function mergeGate(db: Conn, item: ItemRow, def: WorkflowTemplateDef, openMrs: { id: string; headSha: string | null }[]): Promise<GateFacts> {
  const codeIdx = def.steps.findIndex((s) => s.tasks.some((t) => t.capability === 'code-change'))
  if (codeIdx < 0) return { gap: null, approvers: [], implementers: [] }
  const codeStep = def.steps[codeIdx]!
  const codeKeys = codeStep.tasks.filter((t) => t.capability === 'code-change').map((t) => t.key)
  const codeReviewKeys = codeStep.tasks.filter((t) => t.type === 'review' && t.dependsOn.some((k) => codeKeys.includes(k))).map((t) => t.key)
  const gating = def.steps.slice(0, codeIdx + 1).flatMap((s) => s.tasks.filter((t) => t.type === 'review' || t.type === 'approval'))
  // 1.47.0: on an item an import moved forward, a required review or approval (not optional, in a step that is not
  // optional) never started is missing unless a PM or an admin waived it (`work_item.approval_waived`); never a floor.
  const required = new Set(def.steps.slice(0, codeIdx + 1).flatMap((s) => s.tasks.filter((t) => requiredApproval(s, t)).map((t) => t.key)))
  const floors = floorApprovalKeys(def)
  const keys = [...new Set([...codeKeys, ...gating.map((t) => t.key)])]

  // The item's own attempts (not superseded, not left behind by a workflow switch); the latest per task.
  // Development phases: a phase item runs only the code step; the reviews and approvals before it are its work item's.
  const own = item.parentId ? codeStep.tasks.map((t) => t.key) : keys
  const parentKeys = item.parentId ? keys.filter((k) => !own.includes(k)) : []
  const pick = (id: string, ks: string[]) => and(eq(tasks.workItemId, id), inArray(tasks.templateTaskKey, ks.length ? ks : ['']), isNull(tasks.supersededAt), isNull(tasks.templateId))
  const rows = await db
    .select({ id: tasks.id, key: tasks.templateTaskKey, attempt: tasks.attempt, state: tasks.state, assigneeId: tasks.assigneeId, result: tasks.result })
    .from(tasks)
    .where(item.parentId ? or(pick(item.id, own), pick(item.parentId, parentKeys)) : pick(item.id, keys))
  const latest = new Map<string, (typeof rows)[number]>()
  for (const r of rows) if ((latest.get(r.key)?.attempt ?? 0) < r.attempt) latest.set(r.key, r)

  const ids = [...latest.values()].map((t) => t.id)
  const evs = ids.length
    ? await db
        .select({ taskId: events.taskId, type: events.type, seq: events.seq, actorId: events.actorId, actorKind: events.actorKind, payload: events.payload })
        .from(events)
        .where(and(inArray(events.taskId, ids), sql`${events.type} in ('task.created', 'task.accepted')`))
    : []
  const lastOf = (taskId: string, type: string) =>
    evs.filter((e) => e.taskId === taskId && e.type === type).sort((a, b) => Number(b.seq) - Number(a.seq))[0] ?? null

  const implementers = codeKeys.map((k) => latest.get(k)?.assigneeId).filter((x): x is string => !!x)
  // 1.47.0: everyone who wrote an imported branch implemented it too (matched by commit email or host login). With
  // writers no person matches, or a list the host cut, the importer counts as one as well: they may be the unknown one.
  const authors = await importedAuthorsOf(db, item.id)
  if (authors) {
    implementers.push(...authors.people.map((p) => p.id))
    if ((authors.unknown.length || !authors.complete) && authors.importedBy) implementers.push(authors.importedBy)
  }
  const waivedAt = new Map<string, number>()
  for (const w of await db
    .select({ seq: events.seq, payload: events.payload })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'work_item.approval_waived')))) {
    const key = (w.payload as { taskKey?: unknown } | null)?.taskKey
    if (typeof key === 'string' && !floors.has(key)) waivedAt.set(key, Math.max(waivedAt.get(key) ?? 0, Number(w.seq)))
  }
  // Only an import moves an item past steps without their tasks (`jumpToStepForImport`): for such an item, a required
  // review or approval it passed was never started and is missing unless waived. Other items reach every step.
  const [jumped] = await db
    .select({ seq: events.seq })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'work_item.step_skipped'), eq(events.reason, 'imported')))
    .limit(1)
  const approvers: string[] = []
  const out = (gap: GateGap | null): GateFacts => ({ gap, approvers: [...new Set(approvers)], implementers: [...new Set(implementers)] })

  // No rework under way: every code task's latest attempt is accepted.
  for (const k of codeKeys) {
    const t = latest.get(k)
    if (!t || t.state !== 'accepted') return out('rework_active')
  }
  const codeAccepted = Math.max(...codeKeys.map((k) => Number(lastOf(latest.get(k)!.id, 'task.accepted')?.seq ?? 0)))

  for (const g of gating) {
    const t = latest.get(g.key)
    const floor = floors.has(g.key)
    if (t && ACTIVE.has(t.state)) return out('review_pending')
    if (!t) {
      // An optional step or task never started (skipped by its rules) is fine; a code review, a floor, or a required
      // approval never started is missing, unless a PM waived the required one.
      if (codeReviewKeys.includes(g.key)) return out('review_missing')
      if (floor) return out('floor_missing')
      if (jumped && required.has(g.key) && !waivedAt.has(g.key)) return out('review_missing')
      continue
    }
    const accepted = lastOf(t.id, 'task.accepted')
    // A required approval whose attempt was stopped (an import passed its step) and then waived: waived, not done.
    const waivedAfter = (waivedAt.get(g.key) ?? 0) > Number(lastOf(t.id, 'task.created')?.seq ?? 0)
    if (t.state !== 'accepted' && waivedAfter && !floor && !codeReviewKeys.includes(g.key)) continue
    if (t.state !== 'accepted' || t.result?.decision !== 'approve' || !accepted || accepted.actorKind !== 'person' || !accepted.actorId) {
      return out(floor ? 'floor_missing' : 'review_missing')
    }
    const by = accepted.actorId
    approvers.push(by)
    if (codeReviewKeys.includes(g.key)) {
      // The review of this code: created after the code's last acceptance, by someone independent, of these commits.
      const created = lastOf(t.id, 'task.created')
      if (!created || Number(created.seq) < codeAccepted) return out('review_stale')
      if (implementers.includes(by) || by === item.requesterId) return out('not_independent')
      const heads = (accepted.payload as { heads?: Record<string, string> } | null)?.heads ?? null
      if (!heads) return out('review_stale')
      const chains = await appliedChains(db, openMrs.filter((m) => m.headSha && heads[m.id] && heads[m.id] !== m.headSha).map((m) => m.id))
      const independent = (by: string) => !implementers.includes(by) && by !== item.requesterId && by !== accepted.actorId
      if (openMrs.some((m) => !m.headSha || !reaches(heads[m.id] ?? null, m.headSha, chains.get(m.id) ?? [], independent))) return out('review_stale')
    }
    if (floor && (ownerFloorBarred(item).includes(by) || implementers.includes(by))) return out('not_independent')
  }
  return out(null)
}
