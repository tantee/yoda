import { randomUUID } from 'node:crypto'
import {
  checkResult,
  inferTaskView,
  MAX_UPLOAD_BYTES,
  OUTSIDE_LINK_MAX_FILES,
  OUTSIDE_LINK_MAX_TOTAL_BYTES,
  OUTSIDE_LINK_TOKEN_RE,
  OUTSIDE_LINK_TTL_HOURS,
  resultNeedsReason,
  UPLOAD_ALLOWED_TYPES,
  type Me,
  type OutsideLinkIssued,
  type OutsideLinkStatus,
  type OutsideLinkResultInput,
  type OutsideResultOutcome,
  type OutsideView,
  type TaskViewKey,
} from '@yoda/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { UploadFile } from '../attachments/upload.js'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { type attachments, outsideLinks, people, taskDrafts, tasks, workItems } from '../db/schema.js'
import { meFromPerson } from '../runners/records.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { isPmOrLead, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { insertDraftFile, storeThenWrite, type DraftFileDeps } from './draft-files.js'
import {
  contractOf,
  current,
  isCode,
  lockPlace,
  markOf,
  outsideLinkViewOf,
  outsideView,
  placeOf,
  type HandoffDeps,
  type Place,
} from './service.js'
import { newOutsideLinkToken, outsideLinkTokenHash } from './tokens.js'

/**
 * Temporary hand-back links for non-code work outside Yoda (1.117.11, docs/design/code-agent-handoff.md §14.3-§14.7):
 * the assignee of a task marked ทำนอก Yoda gets a URL + bearer token (`yoda_ob_…`) their AI assistant can POST a
 * result bundle and result files to. Only the token's SHA-256 is stored; it is scoped to one task, person and project,
 * expires after 24 hours, can be revoked/regenerated, only proposes a result and adds files to that person's draft, and
 * never submits or approves.
 */

type LinkRow = typeof outsideLinks.$inferSelect
type PersonRow = typeof people.$inferSelect
export type LinkContext = { link: LinkRow; p: Place; person: PersonRow }

const HOUR = 3_600_000
const nowOf = (deps: { now?: () => Date }) => deps.now?.() ?? new Date()
const hashOf = (token: string): string | null => (OUTSIDE_LINK_TOKEN_RE.test(token) ? outsideLinkTokenHash(token) : null)

const viewOf = (p: Place): TaskViewKey | null =>
  p.tt ? inferTaskView({ key: p.tt.key, type: p.tt.type, role: p.tt.role, view: p.tt.view }) : null

const dead = (row: LinkRow, now: Date) => !!row.revokedAt || row.expiresAt <= now

/** Does the link still hold its task: marked outside, its assignee, current, non-code, not no-AI/archived, staff member. */
async function stillHolds(tx: Tx | Db, row: LinkRow): Promise<{ p: Place; person: PersonRow } | null> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId))
  if (!task) return null
  const [person] = await tx.select().from(people).where(eq(people.id, row.personId))
  if (!person || !meFromPerson(person).isStaff || person.accountDisabledAt) return null
  const [item] = await tx.select().from(workItems).where(eq(workItems.id, task.workItemId))
  if (!item) return null
  const p = await placeOf(tx, task, item)
  if (markOf(item, task.templateTaskKey)?.mode !== 'outside') return null
  if (!current(p)) return null
  if (p.task.assigneeId !== row.personId) return null
  if (isCode(p)) return null
  if (p.noAi || p.archived) return null
  if (p.task.projectId !== row.projectId) return null
  if (!(await canSeeProject(tx, meFromPerson(person), p.task.projectId))) return null
  if (!(await memberRoles(tx, p.task.projectId, row.personId))) return null
  return { p, person }
}

/** Revokes a row (and records the audit event) inside the caller's transaction; no token in the payload. */
async function endLink(ctx: WorkCtx, row: LinkRow, reason: string, by: string | null, at: Date): Promise<void> {
  await ctx.tx
    .update(outsideLinks)
    .set({ revokedAt: at, revokedBy: by, revokeReason: reason, updatedAt: sql`now()` })
    .where(eq(outsideLinks.id, row.id))
  await recordEvent(ctx, {
    type: 'task.outside_link_revoked',
    projectId: row.projectId,
    workItemId: row.workItemId,
    taskId: row.taskId,
    payload: { linkId: row.id, reason },
  })
}

/**
 * Resolves a live token to its link and task, or null (generic 401 for the caller). A link whose task no longer holds
 * it is revoked lazily and returns null; expired or already revoked tokens return null without touching the task.
 */
export async function authenticateOutsideLink(deps: HandoffDeps, token: string): Promise<LinkContext | null> {
  const hash = hashOf(token)
  if (!hash) return null
  const now = nowOf(deps)
  const [row] = await deps.db.select().from(outsideLinks).where(eq(outsideLinks.tokenHash, hash))
  if (!row || dead(row, now)) return null
  const holds = await stillHolds(deps.db, row)
  if (holds) return { link: row, ...holds }
  await runWork(deps, { id: row.personId, kind: 'person' }, async (ctx) => {
    const [locked] = await ctx.tx.select().from(outsideLinks).where(eq(outsideLinks.id, row.id)).for('update')
    if (locked && !locked.revokedAt) {
      const still = await stillHolds(ctx.tx, locked)
      if (!still) await endLink(ctx, locked, 'task_unavailable', null, now)
    }
  })
  return null
}

/** POST /tasks/:id/outside/link (staff): the assignee of a non-code outside task creates/regenerates a link. */
export async function issueOutsideLink(deps: HandoffDeps, me: Me, taskId: string): Promise<OutsideLinkIssued> {
  const now = nowOf(deps)
  const { token, hash } = newOutsideLinkToken()
  const expiresAt = new Date(now.getTime() + OUTSIDE_LINK_TTL_HOURS * HOUR)
  const row = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    if (markOf(p.item, p.task.templateTaskKey)?.mode !== 'outside') throw invalidState('not_outside')
    if (!current(p)) throw invalidState('not_active')
    if (p.task.assigneeId !== me.id) throw forbidden()
    if (isCode(p)) throw invalidState('not_code')
    if (p.noAi) throw invalidState('no_ai')
    if (p.archived) throw invalidState('project_archived')
    // One live link per task: rotate any old one (expired rows included, so the unique live index holds).
    const live = await ctx.tx
      .select()
      .from(outsideLinks)
      .where(and(eq(outsideLinks.taskId, p.task.id), isNull(outsideLinks.revokedAt)))
      .for('update')
    for (const old of live) await endLink(ctx, old, old.expiresAt <= now ? 'expired' : 'rotated', me.id, now)
    const contract = await contractOf(ctx.tx, p)
    const [created] = await ctx.tx
      .insert(outsideLinks)
      .values({
        taskId: p.task.id,
        workItemId: p.item.id,
        projectId: p.task.projectId,
        personId: me.id,
        tokenHash: hash,
        expiresAt,
        createdBy: me.id,
      })
      .returning()
    await recordEvent(ctx, {
      type: 'task.outside_link_created',
      projectId: p.task.projectId,
      workItemId: p.item.id,
      taskId: p.task.id,
      payload: { linkId: created!.id, expiresAt: expiresAt.toISOString(), kind: contract.kind },
    })
    return created!
  })
  const url = `${deps.config.portalUrl.replace(/\/+$/, '')}/api/outside/handback`
  return {
    link: outsideLinkViewOf(row, now),
    token,
    url,
    tokenUrl: `${url}/${token}`,
    instruction: linkInstruction({ url, token, expiresAt }),
  }
}

/** The copyable instruction for the AI assistant (contains the token only in the response shown once). */
export function linkInstruction(o: { url: string; token: string; expiresAt: Date }): string {
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024))
  return [
    'Hand the finished work back to Yoda for this task. You cannot submit, approve, decide or read the task.',
    '',
    `Send this header with every request: Authorization: Bearer ${o.token}`,
    '',
    `1. Upload result files, if any (at most ${OUTSIDE_LINK_MAX_FILES} files and ${mb(OUTSIDE_LINK_MAX_TOTAL_BYTES)} MB in total), one per request, as multipart/form-data field "file" to: POST ${o.url}/files`,
    `   Each file must be one of: ${UPLOAD_ALLOWED_TYPES.join(', ')}; at most ${mb(MAX_UPLOAD_BYTES)} MB each.`,
    `2. Post the result as JSON to: POST ${o.url}`,
    '   Body: {"bundle": "<the completed yoda-result JSON, or Markdown with one ```yoda-result fenced JSON block>"}',
    '   "bundle" is a string of at most 200000 characters and must be for this task (taskId inside it).',
    '   If the answer has "blocking" problems nothing was kept: fix them and post again. "warnings" are shown to the person, who must give a reason to use the result as it is ("needsReason": true); fix them if you can. "notes" need nothing from you.',
    '   The result waits for the person, who reviews it, chooses to use it, and submits the task in Yoda.',
    `3. GET ${o.url} to check status and expiry; the answer has no task data.`,
    '',
    `The token expires at ${o.expiresAt.toISOString()}, and the person can revoke or replace it at any time. Keep it secret.`,
  ].join('\n')
}

/** POST /tasks/:id/outside/link/revoke (staff): the assignee, a planner or an admin ends the live link. */
export async function revokeOutsideLink(deps: HandoffDeps, me: Me, taskId: string): Promise<OutsideView> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    if (p.task.assigneeId !== me.id && !me.isAdmin && !(await isPmOrLead(ctx.tx, me, p.item))) throw forbidden()
    const live = await ctx.tx
      .select()
      .from(outsideLinks)
      .where(and(eq(outsideLinks.taskId, p.task.id), isNull(outsideLinks.revokedAt)))
      .for('update')
    if (!live.length) throw invalidState('not_live')
    for (const row of live) await endLink(ctx, row, p.task.assigneeId === me.id ? 'by_person' : 'by_planner', me.id, new Date())
  })
  return outsideView(deps, me, taskId)
}

/** GET /outside/handback: status and limits only, never task data. */
export function outsideLinkStatus({ link }: LinkContext): OutsideLinkStatus {
  return {
    active: true,
    expiresAt: link.expiresAt.toISOString(),
    resultPostedAt: link.resultPostedAt?.toISOString() ?? null,
    fileCount: link.uploadCount,
    maxFiles: OUTSIDE_LINK_MAX_FILES,
    maxFileBytes: MAX_UPLOAD_BYTES,
    maxTotalBytes: OUTSIDE_LINK_MAX_TOTAL_BYTES,
    allowedTypes: [...UPLOAD_ALLOWED_TYPES],
  }
}

/**
 * POST /outside/handback: the AI's result bundle, checked exactly like a paste (taskId-bound) and kept beside the
 * assignee's draft as a proposal. Nothing the person typed changes, and warnings are left for them to accept (D17): they
 * use or dismiss it in the panel (`decideProposal`). A newer result replaces a waiting one. Null: token not usable.
 */
export async function postOutsideLinkResult(deps: HandoffDeps, token: string, input: OutsideLinkResultInput): Promise<OutsideResultOutcome | null> {
  return withLiveLink(deps, token, async (ctx, { link, p, person }) => {
    const now = nowOf(deps)
    const expected = await contractOf(ctx.tx, p)
    const check = checkResult(expected, input.bundle, { taskId: p.task.id, view: viewOf(p) })
    await ctx.tx
      .update(outsideLinks)
      .set({ lastUsedAt: now, ...(check.ok ? { resultPostedAt: now } : {}), updatedAt: sql`now()` })
      .where(eq(outsideLinks.id, link.id))
    if (!check.ok) return { ...check, applied: false, needsReason: false, proposed: false }
    const { data, text, files, warnings, notes } = check
    const proposal = { id: randomUUID(), postedAt: now.toISOString(), linkId: link.id, data, text, files, warnings, notes }
    await ctx.tx
      .insert(taskDrafts)
      .values({ taskId: p.task.id, personId: person.id, proposal })
      .onConflictDoUpdate({ target: [taskDrafts.taskId, taskDrafts.personId], set: { proposal } })
    await recordEvent(ctx, {
      type: 'task.outside_proposed',
      projectId: p.task.projectId,
      workItemId: p.task.workItemId,
      taskId: p.task.id,
      payload: { channel: 'link', linkId: link.id, kind: expected.kind, warnings: warnings.map((w) => w.key), fileCount: files.length },
    })
    return { ...check, applied: false, needsReason: resultNeedsReason(check), proposed: true }
  })
}

/** Locks the task and its live link, checks the link still holds, and runs `fn`; null (a generic 401) when it does not. */
async function withLiveLink<T>(deps: HandoffDeps, token: string, fn: (ctx: WorkCtx, held: LinkContext) => Promise<T>): Promise<T | null> {
  const hash = hashOf(token)
  if (!hash) return null
  const [found] = await deps.db.select().from(outsideLinks).where(eq(outsideLinks.tokenHash, hash))
  if (!found || dead(found, nowOf(deps))) return null
  return runWork(deps, { id: found.personId, kind: 'ai' }, (ctx) => heldLink(deps, ctx, found, (held) => fn(ctx, held)))
}

async function heldLink<T>(deps: HandoffDeps, ctx: WorkCtx, found: LinkRow, fn: (held: LinkContext) => Promise<T>): Promise<T | null> {
  await lockPlace(ctx.tx, found.taskId)
  const now = nowOf(deps)
  const [link] = await ctx.tx.select().from(outsideLinks).where(eq(outsideLinks.id, found.id)).for('update')
  if (!link || dead(link, now)) return null
  const holds = await stillHolds(ctx.tx, link)
  if (!holds) {
    await endLink(ctx, link, 'task_unavailable', null, now)
    return null
  }
  return fn({ link, ...holds })
}

/** The link's own limits: 20 files and 100 MB in total. */
function requireRoom(link: LinkRow, bytes: number): void {
  if (link.uploadCount >= OUTSIDE_LINK_MAX_FILES) throw invalidState('too_many_files')
  if (link.uploadBytes + bytes > OUTSIDE_LINK_MAX_TOTAL_BYTES) throw invalidState('link_size_limit')
}

/**
 * One result file through the link, into that person's draft (`draft-files.ts`). `held` is the link the route already
 * authenticated: its limits are checked before the file is parsed, then again under the lock, where the link must still
 * be live. Null when it no longer is (401).
 */
export async function storeOutsideLinkFile(deps: DraftFileDeps, held: LinkContext, file: UploadFile): Promise<typeof attachments.$inferSelect | null> {
  requireRoom(held.link, file.buf.length)
  return storeThenWrite(deps, { projectId: held.link.projectId, personId: held.link.personId, actor: 'ai', file }, (ctx, stored) =>
    heldLink(deps, ctx, held.link, async ({ link, p }) => {
      requireRoom(link, stored.sizeBytes)
      const row = await insertDraftFile(ctx, p, link.personId, stored, { keepFromAi: false, linkId: link.id })
      await ctx.tx
        .update(outsideLinks)
        .set({ uploadCount: link.uploadCount + 1, uploadBytes: link.uploadBytes + stored.sizeBytes, lastUsedAt: nowOf(deps), updatedAt: sql`now()` })
        .where(eq(outsideLinks.id, link.id))
      return row
    }),
  )
}
