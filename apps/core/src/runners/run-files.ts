import { randomUUID } from 'node:crypto'
import {
  ARTIFACT_CONTENT_TYPES,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_MAX_FILES,
  artifactFormatOf,
  type AttachArtifactInput,
  evidenceContentType,
  redactLog,
  type ReadAttachmentInput,
  type StepFile,
  type StepFileLeftOut,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { inlineArtifactFonts } from '@yoda/artifact-templates'
import { invalidState } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { attachments, defectReports, projects, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { extractText } from '../attachments/extract.js'
import { sanitizeFileName } from '../attachments/service.js'
import type { Storage } from '../storage/s3.js'
import { recordEvent, runWork } from '../work/context.js'
import { asOwner, nowOf, requireLiveRun, workable, type RunnerCtx, type RunnerDeps } from './claims.js'
import { aiFileBytes, aiFileText, stepFilesOfTask, type StepFileEntry, type StepFiles } from './step-files.js'
import { lockLiveRun } from './work.js'

type FileDeps = RunnerDeps & { storage: Storage }

/** What the runner sees of a step file (no storage key). */
export const publicFile = (f: StepFileEntry): StepFile => ({ id: f.id, path: f.path, kind: f.kind, label: f.label, contentType: f.contentType, sizeBytes: f.sizeBytes })

/** The files of a live workflow task run's step (none when a person chose to run it text only). */
export async function taskRunFiles(deps: RunnerDeps, rc: RunnerCtx, runId: string): Promise<StepFiles> {
  const run = await requireLiveRun(deps.db, rc, runId, nowOf(deps))
  return stepFilesOfTask(deps.db, run.taskId)
}

/** For `get_context_pack`: the step's files and what was left out, as the runner sees them. */
export async function packFiles(deps: RunnerDeps, rc: RunnerCtx, runId: string): Promise<{ files: StepFile[]; filesLeftOut: StepFileLeftOut[] }> {
  const { files, leftOut } = await taskRunFiles(deps, rc, runId)
  return { files: files.map(publicFile), filesLeftOut: leftOut }
}

/** The `read_attachment` answer for one step file: its text (a log redacted), and with `binary` its bytes as base64. */
export async function stepFileAnswer(
  deps: { db: RunnerDeps['db']; storage: Storage },
  file: StepFileEntry,
  binary: boolean | undefined,
): Promise<{ fileName: string; contentType: string; sizeBytes: number; text: string | null; contentBase64?: string }> {
  const text = await aiFileText(deps.db, deps.storage, file)
  const out = { fileName: file.path, contentType: file.contentType, sizeBytes: file.sizeBytes, text }
  if (!binary) return out
  if (file.sizeBytes > ARTIFACT_MAX_BYTES) throw invalidState('artifact_too_large')
  const bytes = await aiFileBytes(deps.storage, file)
  return { ...out, sizeBytes: bytes.length, contentBase64: bytes.toString('base64') }
}

/** `read_attachment` on a workflow task run: one of its step's files (409 `not_an_input` otherwise). */
export async function readTaskRunFile(deps: FileDeps, rc: RunnerCtx, input: ReadAttachmentInput) {
  const { files } = await taskRunFiles(deps, rc, input.runId)
  const file = files.find((f) => f.id === input.attachmentId)
  if (!file) throw invalidState('not_an_input')
  return stepFileAnswer(deps, file, input.binary)
}

/** Does the run's step name a library template (so it hands a file back through `out/`)? */
async function stepHasTemplate(tx: Tx, task: typeof tasks.$inferSelect): Promise<boolean> {
  const [row] = await tx
    .select({ definition: workflowTemplates.definition })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(eq(workItems.id, task.workItemId))
  const def = row?.definition as WorkflowTemplateDef | undefined
  return !!def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)?.fileTemplate
}

/**
 * `attach_artifact` on a workflow task run (runner-step-files §3): a step that names a template hands the filled copy
 * back through `out/`. Stored on the task with the run's id: it becomes the task's result file when the run's result
 * is accepted, and is removed when the run ends otherwise (`dropRunFiles`). At most 10 files, 20 MB each.
 */
export async function attachTaskRunFile(deps: FileDeps, rc: RunnerCtx, input: AttachArtifactInput): Promise<{ attachmentId: string }> {
  if ((input.content === undefined) === (input.contentBase64 === undefined)) throw invalidState('artifact_invalid')
  if (input.evidence) return attachEvidence(deps, rc, input)
  let bytes = input.content !== undefined ? Buffer.from(input.content, 'utf8') : Buffer.from(input.contentBase64!, 'base64')
  const fileName = sanitizeFileName(input.fileName)
  const format = input.format ?? artifactFormatOf(fileName)
  if (!format || !bytes.length) throw invalidState('artifact_invalid')
  if (format === 'html') bytes = Buffer.from(inlineArtifactFonts(bytes.toString('utf8')), 'utf8')
  if (bytes.length > ARTIFACT_MAX_BYTES) throw invalidState('artifact_too_large')
  const now = nowOf(deps)
  const contentType = ARTIFACT_CONTENT_TYPES[format]
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { run, task, item } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    if (!(await stepHasTemplate(ctx.tx, task))) throw invalidState('no_artifact_output')
    const [count] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(attachments).where(eq(attachments.runId, run.id))
    if ((count?.n ?? 0) >= ARTIFACT_MAX_FILES) throw invalidState('artifact_limit')
    const storageKey = `projects/${task.projectId}/runs/${run.id}/${randomUUID()}/${fileName}`
    const text = await extractText(bytes, contentType, fileName).catch(() => null)
    await deps.storage.put(storageKey, bytes, contentType)
    let id: string
    try {
      const [row] = await ctx.tx
        .insert(attachments)
        .values({
          projectId: task.projectId,
          workItemId: task.workItemId,
          taskId: task.id,
          runId: run.id,
          storageKey,
          fileName,
          contentType,
          sizeBytes: bytes.length,
          noAi: false,
          extractedText: text,
          uploadedBy: rc.owner.id,
          format,
          title: (input.title?.trim() || fileName).slice(0, 200),
        })
        .returning({ id: attachments.id })
      id = row!.id
    } catch (err) {
      await deps.storage.remove(storageKey).catch(() => undefined)
      throw err
    }
    await recordEvent(ctx, { type: 'run.file', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { runId: run.id, attachmentId: id, format, sizeBytes: bytes.length } })
    return { attachmentId: id }
  })
}

/**
 * D13: evidence of a code run (screenshots, a short video, the test summary): stored on the task with the run's id and
 * `role: evidence`, so it stays with the task whether or not the result is accepted (a run that submits ends
 * `succeeded`). At most 10 per run, 20 MB each, only the evidence types.
 */
async function attachEvidence(deps: FileDeps, rc: RunnerCtx, input: AttachArtifactInput): Promise<{ attachmentId: string }> {
  const raw = input.content !== undefined ? Buffer.from(input.content, 'utf8') : Buffer.from(input.contentBase64!, 'base64')
  const fileName = sanitizeFileName(input.fileName)
  const contentType = evidenceContentType(fileName)
  if (!contentType || !raw.length) throw invalidState('artifact_invalid')
  // A text or log file (check output, a test log) is stored redacted: tokens, keys, passwords, cookie and query
  // values, Thai ID and HN numbers. The runner scrubs too; core does not rely on it.
  const bytes = contentType === 'text/plain' ? Buffer.from(redactLog(raw.toString('utf8')), 'utf8') : raw
  if (bytes.length > ARTIFACT_MAX_BYTES) throw invalidState('artifact_too_large')
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { run, task, item } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    const [count] = await ctx.tx
      .select({ n: sql<number>`count(*)::int` })
      .from(attachments)
      .where(and(eq(attachments.runId, run.id), eq(attachments.role, 'evidence')))
    if ((count?.n ?? 0) >= ARTIFACT_MAX_FILES) throw invalidState('artifact_limit')
    // Evidence of a "do not send to AI" project, or of a sensitive defect, is never given to AI.
    const [project] = await ctx.tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, task.projectId))
    const [sensitive] = task.workItemId
      ? await ctx.tx
          .select({ id: defectReports.workItemId })
          .from(defectReports)
          .where(and(eq(defectReports.workItemId, task.workItemId), eq(defectReports.sensitive, true)))
          .limit(1)
      : []
    const noAi = !!project?.noAi || !!sensitive
    const storageKey = `projects/${task.projectId}/runs/${run.id}/${randomUUID()}/${fileName}`
    await deps.storage.put(storageKey, bytes, contentType)
    let id: string
    try {
      const [row] = await ctx.tx
        .insert(attachments)
        .values({
          projectId: task.projectId,
          workItemId: task.workItemId,
          taskId: task.id,
          runId: run.id,
          storageKey,
          fileName,
          contentType,
          sizeBytes: bytes.length,
          noAi,
          extractedText: contentType === 'text/plain' ? bytes.toString('utf8').slice(0, 100_000) : null,
          uploadedBy: rc.owner.id,
          role: 'evidence',
          title: (input.title?.trim() || fileName).slice(0, 200),
        })
        .returning({ id: attachments.id })
      id = row!.id
    } catch (err) {
      await deps.storage.remove(storageKey).catch(() => undefined)
      throw err
    }
    await recordEvent(ctx, { type: 'run.file', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { runId: run.id, attachmentId: id, evidence: true, sizeBytes: bytes.length } })
    return { attachmentId: id }
  })
}
