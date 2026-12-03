import { randomUUID } from 'node:crypto'
import {
  ARTIFACT_CONTENT_TYPES,
  FILE_TEMPLATE_MAX_BYTES,
  FileTemplateInput,
  FileTemplateView,
  artifactFormatOf,
  type FileTemplateList,
  type Me,
} from '@yoda/shared'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { fileTemplates, people } from '../db/schema.js'
import { sanitizeFileName } from '../attachments/service.js'
import { canManageProject, lockProject } from '../projects/access.js'
import type { Storage } from '../storage/s3.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'

type Conn = Db | Tx
type Row = typeof fileTemplates.$inferSelect
export type FileTemplateDeps = WorkDeps & { storage: Storage }

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

/** An uploaded template file: its name and bytes. */
export type TemplateUpload = { name: string; buf: Buffer }

function view(r: Row, updatedByName: string | null): FileTemplateView {
  return FileTemplateView.parse({
    id: r.id,
    key: r.key,
    scope: r.projectId ? 'project' : 'department',
    projectId: r.projectId,
    name: r.name,
    description: r.description,
    fileName: r.fileName,
    format: r.format,
    contentType: r.contentType,
    sizeBytes: r.sizeBytes,
    version: r.version,
    noAi: r.noAi,
    updatedByName,
    updatedAt: r.updatedAt.toISOString(),
  })
}

/** Department templates: admins. Project templates: the project's PMs and admins. */
async function mayEdit(db: Conn, me: Me, projectId: string | null): Promise<boolean> {
  if (!me.isStaff) return false
  return projectId ? canManageProject(db, me, projectId) : me.isAdmin
}

async function requireEditor(db: Conn, me: Me, projectId: string | null): Promise<void> {
  if (!me.isStaff) throw forbidden()
  if (projectId && !(await canSeeProject(db, me, projectId))) throw notFound()
  if (!(await mayEdit(db, me, projectId))) throw forbidden()
}

async function listRows(db: Conn, where: ReturnType<typeof and>): Promise<FileTemplateView[]> {
  const rows = await db
    .select({ t: fileTemplates, by: people.displayName })
    .from(fileTemplates)
    .leftJoin(people, eq(people.id, fileTemplates.updatedBy))
    .where(and(isNull(fileTemplates.archivedAt), where))
    .orderBy(sql`${fileTemplates.projectId} is null`, asc(fileTemplates.key))
  return rows.map((r) => view(r.t, r.by))
}

/**
 * `GET /admin/file-templates` (staff: department templates; `canEdit` for admins) and `GET /projects/:id/file-templates`
 * (members: the project's own templates, then the department's it may use; `canEdit` for its PMs and admins).
 */
export async function listFileTemplates(db: Conn, me: Me, projectId: string | null): Promise<FileTemplateList> {
  if (!me.isStaff) throw forbidden()
  if (projectId && !(await canSeeProject(db, me, projectId))) throw notFound()
  const templates = await listRows(db, projectId ? sql`(${fileTemplates.projectId} is null or ${fileTemplates.projectId} = ${projectId})` : isNull(fileTemplates.projectId))
  return { templates, canEdit: await mayEdit(db, me, projectId) }
}

/** The format and content type of an upload; 422 `template_format` for a file an agent cannot hand back. */
function formatOf(fileName: string): { format: string; contentType: string } {
  const format = artifactFormatOf(fileName)
  if (!format) throw unprocessable('template_format')
  return { format, contentType: ARTIFACT_CONTENT_TYPES[format] }
}

/**
 * Adds a template (`id` null, a file required) or edits one: its name and description, and with a file its file
 * (`version` + 1). A live key is unique in its scope (409 `duplicate_key`); the key of an existing template does not
 * change. The new object is written first and the old one removed once the row is saved.
 */
export async function saveFileTemplate(
  deps: FileTemplateDeps,
  me: Me,
  projectId: string | null,
  id: string | null,
  input: FileTemplateInput,
  file: TemplateUpload | null,
): Promise<FileTemplateView> {
  const body = FileTemplateInput.parse(input)
  await requireEditor(deps.db, me, projectId)
  if (!id && !file) throw unprocessable('template_file_required')
  if (file && (!file.buf.length || file.buf.length > FILE_TEMPLATE_MAX_BYTES)) throw unprocessable(file.buf.length ? 'template_too_large' : 'template_empty')
  const fileName = file ? sanitizeFileName(file.name) : null
  const typed = fileName ? formatOf(fileName) : null
  const storageKey = fileName ? `${projectId ? `projects/${projectId}` : 'department'}/templates/${randomUUID()}/${fileName}` : null
  if (file && storageKey && typed) await deps.storage.put(storageKey, file.buf, typed.contentType)
  let oldKey: string | null = null
  try {
    const row = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      if (projectId) await lockProject(tx, projectId, 'share')
      const scope = projectId ? eq(fileTemplates.projectId, projectId) : isNull(fileTemplates.projectId)
      let saved: Row
      if (id) {
        const [cur] = await tx.select().from(fileTemplates).where(and(eq(fileTemplates.id, id), scope)).for('update')
        if (!cur || cur.archivedAt) throw notFound()
        if (cur.key !== body.key) throw unprocessable('key_fixed')
        const fileSet = file && fileName && typed && storageKey ? { storageKey, fileName, format: typed.format, contentType: typed.contentType, sizeBytes: file.buf.length, version: cur.version + 1 } : {}
        ;[saved] = (await tx
          .update(fileTemplates)
          .set({ name: body.name, description: body.description, noAi: body.noAi, ...fileSet, updatedBy: me.id, updatedAt: sql`now()` })
          .where(eq(fileTemplates.id, id))
          .returning()) as [Row]
        if (file) oldKey = cur.storageKey
      } else {
        const [clash] = await tx.select({ id: fileTemplates.id }).from(fileTemplates).where(and(scope, eq(fileTemplates.key, body.key), isNull(fileTemplates.archivedAt)))
        if (clash) throw new HttpError(409, { error: 'invalid_state', reason: 'duplicate_key' })
        ;[saved] = (await tx
          .insert(fileTemplates)
          .values({
            projectId,
            key: body.key,
            name: body.name,
            description: body.description,
            noAi: body.noAi,
            storageKey: storageKey!,
            fileName: fileName!,
            format: typed!.format,
            contentType: typed!.contentType,
            sizeBytes: file!.buf.length,
            createdBy: me.id,
            updatedBy: me.id,
          })
          .returning()) as [Row]
      }
      if (projectId) {
        await recordEvent(ctx, {
          type: 'file_template.saved',
          projectId,
          workItemId: null,
          taskId: null,
          payload: { templateId: saved.id, key: saved.key, version: saved.version },
        })
      }
      return saved
    })
    if (oldKey) await deps.storage.remove(oldKey).catch(() => undefined)
    return view(row, me.displayName)
  } catch (err) {
    if (storageKey) await deps.storage.remove(storageKey).catch(() => undefined)
    throw err
  }
}

/** Archives a template: no longer offered or copied to new runs; its object is kept for runs already listed. */
export async function archiveFileTemplate(deps: WorkDeps, me: Me, projectId: string | null, id: string): Promise<void> {
  await requireEditor(deps.db, me, projectId)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const [row] = await ctx.tx
      .update(fileTemplates)
      .set({ archivedAt: sql`now()`, updatedBy: me.id, updatedAt: sql`now()` })
      .where(and(eq(fileTemplates.id, id), isNull(fileTemplates.archivedAt), projectId ? eq(fileTemplates.projectId, projectId) : isNull(fileTemplates.projectId)))
      .returning()
    if (!row) throw notFound()
    if (projectId) {
      await recordEvent(ctx, { type: 'file_template.archived', projectId, workItemId: null, taskId: null, payload: { templateId: row.id, key: row.key } })
    }
  })
}

/** A template's row for a download: staff who see its project (any staff for a department template). */
export async function templateForDownload(db: Conn, me: Me, id: string): Promise<Row> {
  if (!me.isStaff) throw forbidden()
  const [row] = await db.select().from(fileTemplates).where(eq(fileTemplates.id, id))
  if (!row || (row.projectId && !(await canSeeProject(db, me, row.projectId)))) throw notFound()
  return row
}
