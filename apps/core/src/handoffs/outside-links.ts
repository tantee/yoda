import {
  checkResult,
  inferTaskView,
  MAX_UPLOAD_BYTES,
  OUTSIDE_LINK_MAX_FILES,
  OUTSIDE_LINK_MAX_TOTAL_BYTES,
  OUTSIDE_LINK_TOKEN_RE,
  OUTSIDE_LINK_TTL_HOURS,
  UPLOAD_ALLOWED_TYPES,
  type Me,
  type OutsideLinkIssued,
  type OutsideLinkStatus,
  type OutsideResultInput,
  type OutsideResultOutcome,
  type OutsideView,
  type TaskViewKey,
} from '@yoda/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { UploadFile } from '../attachments/upload.js'
import { storeUpload } from '../attachments/upload.js'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, outsideLinks, people, tasks, workItems } from '../db/schema.js'
import { meFromPerson } from '../runners/records.js'
import type { Storage } from '../storage/s3.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { addTaskDraftFile, draftFilesOf } from '../work/drafts.js'
import { isPmOrLead, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { applyOutsideResult } from './outside.js'
import {
  contractOf,
  current,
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
 * expires after 24 hours, can be revoked/regenerated, adds only to that person's draft, and never submits or approves.
 */

export type OutsideLinkDeps = HandoffDeps & { storage: Pick<Storage, 'put' | 'remove'> }
type LinkRow = typeof outsideLinks.$inferSelect
type PersonRow = typeof people.$inferSelect
type LinkContext = { link: LinkRow; p: Place; person: PersonRow }

const HOUR = 3_600_000
const nowOf = (deps: { now?: () => Date }) => deps.now?.() ?? new Date()
const hashOf = (token: string): string | null => (OUTSIDE_LINK_TOKEN_RE.test(token) ? outsideLinkTokenHash(token) : null)

const viewOf = (p: Place): TaskViewKey | null =>
  p.tt ? inferTaskView({ key: p.tt.key, type: p.tt.type, role: p.tt.role, view: p.tt.view }) : null

const isCodeTask = (p: Place) => p.tt?.capability === 'code-change'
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
  if (isCodeTask(p)) return null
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
  const { row, expected } = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    if (markOf(p.item, p.task.templateTaskKey)?.mode !== 'outside') throw invalidState('not_outside')
    if (!current(p)) throw invalidState('not_active')
    if (p.task.assigneeId !== me.id) throw forbidden()
    if (isCodeTask(p)) throw invalidState('not_code')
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
    return { row: created!, expected: contract }
  })
  const base = `${deps.config.portalUrl.replace(/\/+$/, '')}/api/outside/handback/${token}`
  return {
    link: outsideLinkViewOf(row, now),
    token,
    url: base,
    instruction: linkInstruction({ url: base, expiresAt, kind: expected.kind }),
  }
}

/** The copyable instruction for the AI assistant (contains the token only in the response shown once). */
export function linkInstruction(o: { url: string; expiresAt: Date; kind: string }): string {
  const mb = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))
  return [
    'Hand the finished work back to Yoda for this task. You cannot submit, approve, decide or read the task.',
    '',
    `1. Post the result as JSON to: POST ${o.url}`,
    '   Body: {"bundle": "<the completed yoda-result JSON, or Markdown with one ```yoda-result fenced JSON block>", "reason": "<only if Yoda asks for a reason>"}',
    `   "bundle" is a string of at most 200000 characters and must be for this task (taskId inside it). The result goes into the person's draft; they review and submit it in Yoda.`,
    `2. Upload result files (optional, at most ${OUTSIDE_LINK_MAX_FILES} files and ${Math.round(OUTSIDE_LINK_MAX_TOTAL_BYTES / (1024 * 1024))} MB in total) as multipart/form-data field "file" to: POST ${o.url}/files`,
    `   Each file must be one of: ${UPLOAD_ALLOWED_TYPES.join(', ')}; at most ${mb} MB each.`,
    '3. GET the same URL to check status and expiry; the response has no task data.',
    '',
    `This link expires at ${o.expiresAt.toISOString()} and can be revoked or regenerated by the person at any time. Do not share it. Results are recorded as channel "link" (files as "upload").`,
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

/** GET /outside/handback/:token: status and limits only, never task data. Null when the token is not usable. */
export async function outsideLinkStatus(deps: HandoffDeps, token: string): Promise<OutsideLinkStatus | null> {
  const ctx = await authenticateOutsideLink(deps, token)
  if (!ctx) return null
  const { link } = ctx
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
 * POST /outside/handback/:token: the AI's result bundle, checked exactly like a paste (taskId-bound) and put in the
 * assignee's draft. Null when the token is not usable (401); the task is never submitted or decided here.
 */
export async function postOutsideLinkResult(deps: HandoffDeps, token: string, input: OutsideResultInput): Promise<OutsideResultOutcome | null> {
  const hash = hashOf(token)
  if (!hash) return null
  const now = nowOf(deps)
  const [found] = await deps.db.select().from(outsideLinks).where(eq(outsideLinks.tokenHash, hash))
  if (!found || dead(found, now)) return null
  return runWork(deps, { id: found.personId, kind: 'ai' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, found.taskId)
    const [link] = await ctx.tx.select().from(outsideLinks).where(eq(outsideLinks.id, found.id)).for('update')
    if (!link || dead(link, now)) return null
    const holds = await stillHolds(ctx.tx, link)
    if (!holds || holds.p.task.id !== p.task.id) {
      await endLink(ctx, link, 'task_unavailable', null, now)
      return null
    }
    const me = meFromPerson(holds.person)
    const expected = await contractOf(ctx.tx, holds.p)
    const check = checkResult(expected, input.bundle, { taskId: holds.p.task.id, view: viewOf(holds.p) })
    const reason = input.reason?.trim() || null
    const needsReason = check.ok && check.warnings.length > 0 && !reason
    if (!check.ok || needsReason) {
      await ctx.tx
        .update(outsideLinks)
        .set({ lastUsedAt: now, updatedAt: sql`now()` })
        .where(eq(outsideLinks.id, link.id))
      return { ...check, applied: false, needsReason }
    }
    const outcome = await applyOutsideResult(ctx, holds.p, expected, check, { me, reason, channel: 'link', linkId: link.id })
    await ctx.tx
      .update(outsideLinks)
      .set({ lastUsedAt: now, resultPostedAt: now, updatedAt: sql`now()` })
      .where(eq(outsideLinks.id, link.id))
    return outcome
  })
}

/**
 * Uploads one result file through the link: stored as that person's task attachment and added to their draft.
 * Null when the token is not usable (401). Enforces expiry/revocation, the allowed types (by the route's readUpload),
 * the per-file limit (multipart plugin), and the link's file-count/total-bytes limits.
 */
export async function storeOutsideLinkFile(
  deps: OutsideLinkDeps,
  token: string,
  file: UploadFile,
): Promise<{ row: typeof attachments.$inferSelect; text: string | null; link: LinkRow; taskId: string; projectId: string; workItemId: string; draftFiles: Awaited<ReturnType<typeof draftFilesOf>> } | null> {
  const hash = hashOf(token)
  if (!hash) return null
  const now = nowOf(deps)
  const [found] = await deps.db.select().from(outsideLinks).where(eq(outsideLinks.tokenHash, hash))
  if (!found || dead(found, now)) return null
  let savedKey: string | null = null
  try {
    const out = await runWork(deps, { id: found.personId, kind: 'ai' }, async (ctx) => {
      const p = await lockPlace(ctx.tx, found.taskId)
      const [link] = await ctx.tx.select().from(outsideLinks).where(eq(outsideLinks.id, found.id)).for('update')
      if (!link || dead(link, now)) return null
      const holds = await stillHolds(ctx.tx, link)
      if (!holds || holds.p.task.id !== p.task.id) {
        await endLink(ctx, link, 'task_unavailable', null, now)
        return null
      }
      if (link.uploadCount >= OUTSIDE_LINK_MAX_FILES) throw invalidState('too_many_files')
      if (link.uploadBytes + file.buf.length > OUTSIDE_LINK_MAX_TOTAL_BYTES) throw invalidState('link_size_limit')
      const stored = await storeUpload(ctx.tx, deps.storage, `projects/${holds.p.task.projectId}`, file, {
        projectId: holds.p.task.projectId,
        workItemId: holds.p.task.workItemId,
        taskId: holds.p.task.id,
        noAi: false,
        uploadedBy: link.personId,
      })
      savedKey = stored.row.storageKey
      await addTaskDraftFile(ctx.tx, holds.p.task.id, link.personId, stored.row.id)
      await ctx.tx
        .update(outsideLinks)
        .set({
          uploadCount: link.uploadCount + 1,
          uploadBytes: link.uploadBytes + file.buf.length,
          lastUsedAt: now,
          updatedAt: sql`now()`,
        })
        .where(eq(outsideLinks.id, link.id))
      await recordEvent(ctx, {
        type: 'task.outside_upload',
        projectId: holds.p.task.projectId,
        workItemId: holds.p.task.workItemId,
        taskId: holds.p.task.id,
        payload: {
          channel: 'upload',
          linkId: link.id,
          attachmentId: stored.row.id,
          fileName: stored.row.fileName,
          contentType: stored.row.contentType,
          sizeBytes: stored.row.sizeBytes,
          noAi: stored.row.noAi,
        },
      })
      return {
        row: stored.row,
        text: stored.text,
        link,
        taskId: holds.p.task.id,
        projectId: holds.p.task.projectId,
        workItemId: holds.p.task.workItemId,
        draftFiles: await draftFilesOf(ctx.tx, holds.p.task.id, link.personId),
      }
    })
    return out
  } catch (err) {
    if (savedKey) await deps.storage.remove(savedKey).catch(() => {})
    throw err
  }
}
