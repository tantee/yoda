import { randomUUID } from 'node:crypto'
import { artifactTemplate, inlineArtifactFonts, type ArtifactTemplate } from '@yoda/artifact-templates'
import {
  ARTIFACT_CONTENT_TYPES,
  ARTIFACT_MAX_BYTES,
  artifactMaxFiles,
  AgentArtifact,
  artifactFormatOf,
  type ArtifactFormat,
  type DiscussionBrief,
  type Me,
} from '@yoda/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { withoutWithheldFiles } from '../defects/ai-view.js'
import { invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendaItems, agendas, attachments, discussionResponses, discussions, people, projectMembers, projects } from '../db/schema.js'
import { extractText } from '../attachments/extract.js'
import { sanitizeFileName } from '../attachments/service.js'
import { visibleTo } from '../discussions/queries.js'
import type { Storage } from '../storage/s3.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import type { AgentTaskRow } from './service.js'

type Conn = Db | Tx

/** Pictures, archives and video carry no searchable text. */
const BINARY_FORMATS: ReadonlySet<ArtifactFormat> = new Set(['png', 'zip', 'webm'])
const TEXT_FORMATS: ReadonlySet<ArtifactFormat> = new Set(['md', 'html', 'svg', 'mermaid', 'csv'])

/** Searchable text of an artifact: text formats as they are (HTML without its tags and fonts), PDF and docx extracted. */
async function artifactText(format: ArtifactFormat, buf: Buffer, contentType: string, fileName: string): Promise<string | null> {
  if (BINARY_FORMATS.has(format)) return null
  if (!TEXT_FORMATS.has(format)) return extractText(buf, contentType, fileName)
  let text = new TextDecoder('utf-8').decode(buf).replace(/^﻿/, '')
  if (format === 'html' || format === 'svg') {
    text = text
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n\n')
  }
  const t = text.replace(/\u0000/g, '').trim()
  return t ? t.slice(0, 500_000) : null
}

export type ArtifactInput = {
  fileName: string
  title?: string
  format?: ArtifactFormat
  bytes: Buffer
  /** The file name of an earlier artifact of the task this one is a PDF render of. */
  previewOf?: string
  /** Who it is recorded as uploaded by: the runner's owner, or for a light run the task's starter. */
  uploadedBy: string
}

/**
 * Stores a file an agent task hands back (§7 `attach_artifact`) as a draft attachment of its project (and work
 * item): the task must hand back files, the file at most 20 MB and at most 10 per task; an HTML file gets the Yoda
 * fonts embedded. A `previewOf` PDF becomes the preview of that earlier file. The bytes are written first and
 * removed when the row cannot be inserted. Call with the task locked; returns the new attachment's id.
 */
export async function storeArtifact(ctx: WorkCtx, storage: Storage, task: AgentTaskRow, input: ArtifactInput): Promise<string> {
  const { tx } = ctx
  if (!task.outputs.includes('artifact')) throw invalidState('no_artifact_output')
  const fileName = sanitizeFileName(input.fileName)
  const format = input.format ?? artifactFormatOf(fileName)
  if (!format) throw invalidState('artifact_invalid')
  if (!input.bytes.length) throw invalidState('artifact_invalid')
  let bytes = input.bytes
  if (format === 'html') bytes = Buffer.from(inlineArtifactFonts(bytes.toString('utf8')), 'utf8')
  if (bytes.length > ARTIFACT_MAX_BYTES) throw invalidState('artifact_too_large')
  const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(attachments).where(eq(attachments.agentTaskId, task.id))
  if ((count?.n ?? 0) >= artifactMaxFiles(task.presetKey)) throw invalidState('artifact_limit')
  const contentType = ARTIFACT_CONTENT_TYPES[format]
  const storageKey = `projects/${task.projectId}/agent/${task.id}/${randomUUID()}/${fileName}`
  const text = await artifactText(format, bytes, contentType, fileName)
  const title = (input.title?.trim() || fileName).slice(0, 200)
  await storage.put(storageKey, bytes, contentType)
  let id: string
  try {
    const [row] = await tx
      .insert(attachments)
      .values({
        projectId: task.projectId,
        workItemId: task.workItemId,
        storageKey,
        fileName,
        contentType,
        sizeBytes: bytes.length,
        noAi: false,
        extractedText: text,
        uploadedBy: input.uploadedBy,
        agentTaskId: task.id,
        draft: true,
        format,
        title,
      })
      .returning({ id: attachments.id })
    id = row!.id
  } catch (err) {
    await storage.remove(storageKey).catch(() => {})
    throw err
  }
  if (input.previewOf && format === 'pdf') {
    const of = sanitizeFileName(input.previewOf)
    await tx
      .update(attachments)
      .set({ previewAttachmentId: id })
      .where(and(eq(attachments.agentTaskId, task.id), eq(attachments.fileName, of), sql`${attachments.id} <> ${id}`))
  }
  await recordEvent(ctx, {
    type: 'agent_task.artifact',
    projectId: task.projectId,
    workItemId: task.workItemId,
    taskId: null,
    payload: { agentTaskId: task.id, attachmentId: id, format, sizeBytes: bytes.length, ...(input.previewOf && format === 'pdf' ? { previewOf: input.previewOf } : {}) },
  })
  return id
}

/**
 * Who a light run's file is recorded as uploaded by: the task's starter, else the project's creator, else one of its
 * PMs, else an admin (a workflow step's task has no starter). Null only in an empty installation.
 */
export async function artifactOwner(tx: Conn, task: Pick<AgentTaskRow, 'createdBy' | 'projectId'>): Promise<string | null> {
  if (task.createdBy) return task.createdBy
  const [p] = await tx.select({ createdBy: projects.createdBy }).from(projects).where(eq(projects.id, task.projectId))
  if (p?.createdBy) return p.createdBy
  const [pm] = await tx
    .select({ id: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, task.projectId), sql`'PM' = any(${projectMembers.roles})`))
    .limit(1)
  if (pm) return pm.id
  const [admin] = await tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true)).limit(1)
  return admin?.id ?? null
}

/** A kept result: its files are no longer drafts (they show among the anchor's files). */
export async function keepArtifacts(tx: Tx, taskId: string): Promise<void> {
  await tx.update(attachments).set({ draft: false }).where(and(eq(attachments.agentTaskId, taskId), eq(attachments.draft, true)))
}

/** A discarded result: its draft files go. Returns their storage keys, to remove once the transaction commits. */
export async function dropArtifacts(tx: Tx, taskId: string): Promise<string[]> {
  const rows = await tx
    .delete(attachments)
    .where(and(eq(attachments.agentTaskId, taskId), eq(attachments.draft, true)))
    .returning({ key: attachments.storageKey })
  return rows.map((r) => r.key)
}

/** Removes stored objects, best effort (a leftover object is only space). */
export async function removeObjects(storage: Storage, keys: string[]): Promise<void> {
  for (const key of keys) await storage.remove(key).catch((err: unknown) => console.warn(`agent artifacts: could not remove ${key}`, err))
}

/** Each task's files, oldest first. */
export async function artifactsOf(db: Conn, taskIds: string[]): Promise<Map<string, AgentArtifact[]>> {
  const out = new Map<string, AgentArtifact[]>()
  if (!taskIds.length) return out
  const rows = await db
    .select()
    .from(attachments)
    .where(inArray(attachments.agentTaskId, taskIds))
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
  for (const r of rows) {
    const list = out.get(r.agentTaskId!) ?? []
    list.push(
      AgentArtifact.parse({
        id: r.id,
        title: r.title ?? r.fileName,
        fileName: r.fileName,
        format: r.format ?? artifactFormatOf(r.fileName) ?? 'md',
        contentType: r.contentType,
        sizeBytes: r.sizeBytes,
        draft: r.draft,
        previewId: r.previewAttachmentId,
        createdAt: r.createdAt.toISOString(),
      }),
    )
    out.set(r.agentTaskId!, list)
  }
  return out
}

/** The input files a task reads (still there, not "do not send to AI", not text only), in the order given. */
export async function inputFiles(db: Conn, task: Pick<AgentTaskRow, 'projectId' | 'attachmentIds' | 'textOnly'>) {
  // A person chose to run it without its files (runner-step-files §4).
  if (!task.attachmentIds.length || task.textOnly) return []
  // Each file's own defect report decides too (a sensitive defect's files, a production one's Tester files).
  const rows = await withoutWithheldFiles(
    db,
    await db
      .select()
      .from(attachments)
      .where(and(inArray(attachments.id, task.attachmentIds), eq(attachments.projectId, task.projectId), eq(attachments.noAi, false), isNull(attachments.purgedAt))),
  )
  const byId = new Map(rows.map((r) => [r.id, r]))
  return task.attachmentIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
}

/** The `get_artifact_template` answer for a task: its format and the preset's kind unless asked otherwise. */
export function templateFor(task: Pick<AgentTaskRow, 'presetKey' | 'artifactFormat'>, format?: ArtifactFormat, kind?: string): ArtifactTemplate {
  const presetKind = ['agenda', 'minutes', 'deck', 'report'].includes(task.presetKey) ? task.presetKey : null
  const f = format ?? (task.artifactFormat as ArtifactFormat | null) ?? 'md'
  // Screenshots, the prototype zip and the video come from HTML pages: the HTML style guide applies.
  return artifactTemplate(BINARY_FORMATS.has(f) ? 'html' : (f as Exclude<ArtifactFormat, 'png' | 'zip' | 'webm'>), kind ?? presetKind)
}

const fence = (s: string) => {
  const ticks = '`'.repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  return `${ticks}text\n${s}\n${ticks}`
}

/**
 * A meeting as an agent reads it (§7 `read_meeting`): the agenda's title and time, then each discussion every
 * viewer may see (never one of a "do not send to AI" project): question, details, brief (context, options,
 * recommendation), responses and the decision when recorded; with no viewer, as the project. Null when the agenda is gone.
 */
export async function meetingText(db: Conn, viewers: Me[], agendaId: string, projectId?: string): Promise<string | null> {
  const [agenda] = await db.select().from(agendas).where(eq(agendas.id, agendaId))
  if (!agenda) return null
  const rows = await db
    .select({ d: discussions, projectName: projects.name, item: agendaItems })
    .from(agendaItems)
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .leftJoin(projects, eq(projects.id, discussions.projectId))
    .where(
      and(
        eq(agendaItems.agendaId, agendaId),
        sql`coalesce(${projects.noAi}, false) = false`,
        ...viewers.map((v) => visibleTo(v)),
        // Nobody to read it for (a workflow or schedule task): as the project, its own and department discussions.
        !viewers.length && projectId ? sql`(${discussions.projectId} is null or ${discussions.projectId} = ${projectId})` : undefined,
      ),
    )
    .orderBy(asc(agendaItems.position), asc(agendaItems.id))
  const ids = rows.map((r) => r.d.id)
  const responses = ids.length
    ? await db
        .select({ discussionId: discussionResponses.discussionId, kind: discussionResponses.kind, optionKey: discussionResponses.optionKey, text: discussionResponses.text, name: people.displayName })
        .from(discussionResponses)
        .innerJoin(people, eq(people.id, discussionResponses.authorId))
        .where(inArray(discussionResponses.discussionId, ids))
        .orderBy(asc(discussionResponses.createdAt))
    : []
  const when = agenda.meetingAt.toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' })
  const lines = [`# Meeting: ${agenda.title.replace(/\s+/g, ' ')}`, '', `When: ${when} (Asia/Bangkok). Items: ${rows.length}.`, '']
  rows.forEach(({ d, projectName, item }, n) => {
    lines.push(`## ${n + 1}. ${d.question.replace(/\s+/g, ' ')}`, '')
    lines.push(`- discussionId: \`${d.id}\` · project: ${projectName ?? 'department'} · priority: ${d.priority} · state: ${d.state} · time: ${item.minutesAllowed} min`, '')
    if (item.decisionNeeded.trim()) lines.push(`- Decision asked: ${item.decisionNeeded.replace(/\s+/g, ' ')}`, '')
    if (d.details.trim()) lines.push(fence([...d.details].slice(0, 4000).join('')), '')
    const brief = d.brief as DiscussionBrief | null
    if (brief?.status === 'ready') {
      if (brief.context.trim()) lines.push('Brief:', '', fence([...brief.context].slice(0, 4000).join('')), '')
      for (const o of brief.options) lines.push(`- Option \`${o.key}\`: ${o.title}${o.pros ? ` (pros: ${o.pros.replace(/\s+/g, ' ')})` : ''}${o.cons ? ` (cons: ${o.cons.replace(/\s+/g, ' ')})` : ''}`)
      if (brief.recommendation.trim()) lines.push(`- Recommendation: ${brief.recommendation.replace(/\s+/g, ' ')}`)
      lines.push('')
    }
    const said = responses.filter((r) => r.discussionId === d.id)
    if (said.length) {
      lines.push('Responses:', '')
      for (const r of said) lines.push(`- ${r.name} (${r.kind}${r.optionKey ? ` ${r.optionKey}` : ''}): ${[...r.text.replace(/\s+/g, ' ')].slice(0, 600).join('')}`)
      lines.push('')
    }
    lines.push(d.decision ? `Decision (recorded): ${d.decision.replace(/\s+/g, ' ')}` : 'Decision: not recorded yet.', '')
  })
  if (!rows.length) lines.push('No discussion of this agenda is visible to this task.', '')
  return lines.join('\n')
}

/** The discussions of a meeting that are still undecided (the ones minutes may propose decisions for, D14). */
export async function undecidedOfMeeting(db: Conn, agendaId: string): Promise<Map<string, { projectId: string | null; workItemId: string | null; question: string }>> {
  const rows = await db
    .select({ id: discussions.id, projectId: discussions.projectId, workItemId: discussions.workItemId, question: discussions.question })
    .from(agendaItems)
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .where(and(eq(agendaItems.agendaId, agendaId), inArray(discussions.state, ['open', 'scheduled'])))
  return new Map(rows.map((r) => [r.id, r]))
}
