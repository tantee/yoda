import { ARTIFACT_MAX_BYTES, type ArtifactTemplateInput, type AttachArtifactInput, type ReadAttachmentInput, type RunRef } from '@yoda/shared'
import type { ArtifactTemplate } from '@yoda/artifact-templates'
import { invalidState } from '../auth/plugin.js'
import { asOwner, nowOf, type RunnerCtx, type RunnerDeps } from '../runners/claims.js'
import type { Storage } from '../storage/s3.js'
import { runWork } from '../work/context.js'
import { inputFiles, meetingText, storeArtifact, templateFor } from './artifacts.js'
import { liveAgentRun, lockLiveAgentRun, runViewers } from './runs.js'

type ArtifactDeps = RunnerDeps & { storage: Storage }

/** A base64 string's decoded size, without decoding it. */
const base64Bytes = (b64: string) => Math.floor((b64.replace(/[^A-Za-z0-9+/]/g, '').length * 3) / 4)

/**
 * `attach_artifact` (§7): a file the run hands back, as text or base64, stored as a draft on the task's anchor.
 * Only while the run is live and its task running and handing back files. Returns `{ attachmentId }`.
 */
export async function agentAttachArtifact(deps: ArtifactDeps, rc: RunnerCtx, input: AttachArtifactInput): Promise<{ attachmentId: string }> {
  if ((input.content === undefined) === (input.contentBase64 === undefined)) throw invalidState('artifact_invalid')
  if (input.contentBase64 !== undefined && base64Bytes(input.contentBase64) > ARTIFACT_MAX_BYTES) throw invalidState('artifact_too_large')
  const bytes = input.content !== undefined ? Buffer.from(input.content, 'utf8') : Buffer.from(input.contentBase64!, 'base64')
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { task } = await lockLiveAgentRun(ctx.tx, rc, input.runId, now)
    if (task.state !== 'running') throw invalidState('task_unavailable')
    const attachmentId = await storeArtifact(ctx, deps.storage, task, {
      fileName: input.fileName,
      title: input.title,
      format: input.format,
      bytes,
      previewOf: input.previewOf,
      uploadedBy: rc.owner.id,
    })
    return { attachmentId }
  })
}

/** `read_meeting` (§7): the task's meeting, as the starter and the runner's owner may both see it. */
export async function agentReadMeeting(deps: RunnerDeps, rc: RunnerCtx, input: RunRef): Promise<{ text: string }> {
  const { task } = await liveAgentRun(deps, rc, input.runId)
  if (!task.agendaId) throw invalidState('no_meeting')
  const text = await meetingText(deps.db, await runViewers(deps.db, task, rc.owner), task.agendaId, task.projectId)
  if (text === null) throw invalidState('no_meeting')
  return { text }
}

/**
 * `read_attachment` (§7): one of the task's input files: its extracted text, and with `binary` the file itself as
 * base64 (the runner copies it into `in/` for office and data tools).
 */
export async function agentReadAttachment(
  deps: ArtifactDeps,
  rc: RunnerCtx,
  input: ReadAttachmentInput,
): Promise<{ fileName: string; contentType: string; sizeBytes: number; text: string | null; contentBase64?: string }> {
  const { task } = await liveAgentRun(deps, rc, input.runId)
  const file = (await inputFiles(deps.db, task)).find((f) => f.id === input.attachmentId)
  if (!file) throw invalidState('not_an_input')
  const out = { fileName: file.fileName, contentType: file.contentType, sizeBytes: file.sizeBytes, text: file.extractedText }
  if (!input.binary) return out
  if (file.sizeBytes > ARTIFACT_MAX_BYTES) throw invalidState('artifact_too_large')
  const chunks: Buffer[] = []
  for await (const c of await deps.storage.get(file.storageKey)) chunks.push(Buffer.from(c as Uint8Array))
  return { ...out, contentBase64: Buffer.concat(chunks).toString('base64') }
}

/** `get_artifact_template` (§7, §9): the Yoda style guide and starting files for a format (default: the task's). */
export async function agentArtifactTemplate(deps: RunnerDeps, rc: RunnerCtx, input: ArtifactTemplateInput): Promise<ArtifactTemplate> {
  const { task } = await liveAgentRun(deps, rc, input.runId)
  return templateFor(task, input.format, input.kind)
}
