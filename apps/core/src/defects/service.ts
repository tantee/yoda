import { DEFECT_WITHHELD_DESCRIPTION, severityPriority, type AttachmentRole, type DefectCaptureInfo, type DefectReportCreate, type Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { notFound } from '../auth/plugin.js'
import { attachments, defectReports, projects, workItems } from '../db/schema.js'
import { isBlocking } from '../test-env/defects.js'
import { reportIsProduction } from './production.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { createWorkItem, memberRoles } from '../work/engine.js'

/** A file already put in storage under `projects/<projectId>/defects/…`, about to get its attachment row. */
export type StoredDefectFile = {
  role: AttachmentRole
  storageKey: string
  fileName: string
  contentType: string
  sizeBytes: number
  /** A screenshot or video's place in the report, caption and page (1.38). */
  capture?: DefectCaptureInfo
}

export type DefectMeta = { grantId: string | null; extensionVersion: string | null; idempotencyKey: string | null }

/** The withheld-text marker, Thai first, as every fixed text the portal writes into stored content. */
export const WITHHELD_DESCRIPTION = `${DEFECT_WITHHELD_DESCRIPTION.th}\n${DEFECT_WITHHELD_DESCRIPTION.en}`

/**
 * The captions of a report's captures, in order, one line each (a buffer's parts share one): what each screenshot
 * or video shows, in the tester's words, and the page it was taken on when that is not the report's page.
 */
export function captionLines(r: Pick<DefectReportCreate, 'attachments' | 'page'>): string[] {
  const seen = new Set<number>()
  const lines: string[] = []
  const captures = r.attachments.filter((a) => a.capture).sort((a, b) => a.capture!.index - b.capture!.index)
  for (const a of captures) {
    const c = a.capture!
    if (seen.has(c.index)) continue
    seen.add(c.index)
    const caption = c.caption.replace(/\s+/g, ' ').trim()
    const page = c.page && c.page.url !== r.page.url ? (c.page.title.trim() || c.page.url) : ''
    if (!caption && !page) continue
    lines.push(`${c.index + 1}. ${[caption || '—', page ? `(${page})` : ''].filter(Boolean).join(' ')}`)
  }
  return lines
}

/** The work item description of a report that may go to AI: the tester's text in one readable block. */
export function composeDescription(r: Pick<DefectReportCreate, 'description' | 'steps' | 'expected' | 'actual' | 'page'> & Partial<Pick<DefectReportCreate, 'attachments'>>): string {
  const parts: string[] = []
  if (r.description.trim()) parts.push(r.description.trim())
  if (r.steps.length) parts.push(['ขั้นตอน / Steps', ...r.steps.map((s, i) => `${i + 1}. ${s}`)].join('\n'))
  if (r.expected.trim()) parts.push(`ผลที่คาดไว้ / Expected:\n${r.expected.trim()}`)
  if (r.actual.trim()) parts.push(`ผลที่เกิดขึ้น / Actual:\n${r.actual.trim()}`)
  const captions = captionLines({ attachments: r.attachments ?? [], page: r.page })
  if (captions.length) parts.push(['ภาพและวิดีโอ / Screenshots and videos', ...captions].join('\n'))
  parts.push(`หน้า / Page: ${r.page.url}`)
  return parts.join('\n\n')
}

/**
 * Files a defect report as a work item (Yoda Reporter): the item, its `defect_reports` row and one attachment row per
 * stored file (noAi when the report is sensitive or came from a production site), in the caller's transaction. Only staff members of the project report (admins too need
 * to be members: plan decision 13); anyone else gets 404. A sensitive report (the tester's flag, or a noAi
 * project) keeps its text only in `defect_reports`.
 */
export async function createDefect(
  ctx: WorkCtx,
  me: Me,
  input: DefectReportCreate,
  files: StoredDefectFile[],
  meta: DefectMeta,
): Promise<{ workItemId: string }> {
  const { tx } = ctx
  await lockProject(tx, input.projectId, 'share')
  const [project] = await tx.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, input.projectId))
  if (!project || project.status !== 'active' || !me.isStaff || !(await memberRoles(tx, input.projectId, me.id))) throw notFound()
  const sensitive = input.privacy.textMayContainPatientData || project.noAi
  // Production: the tester's flag or core's own production URL rules (the extension's claim is never enough to clear it).
  const productionSite = await reportIsProduction(tx, input.projectId, me.id, input)

  // The item being tested counts only when it is another work item of this project; otherwise the report is still
  // filed, just not linked (a stale extension rule must not lose the tester's report).
  let testing: string | null = null
  if (input.testingWorkItemId) {
    const [t] = await tx
      .select({ id: workItems.id })
      .from(workItems)
      .where(and(eq(workItems.id, input.testingWorkItemId), eq(workItems.projectId, input.projectId)))
    testing = t?.id ?? null
  }

  const workItemId = await createWorkItem(
    ctx,
    me,
    input.projectId,
    {
      title: input.title,
      description: sensitive ? WITHHELD_DESCRIPTION : composeDescription(input),
      templateKey: input.kind === 'bug_fix_request' ? 'bug-fix' : 'defect',
      priority: severityPriority(input.severity),
      ownerId: me.id,
      requesterId: me.id,
    },
    // Request triage (1.90.0): a Tester defect still starts at once (phase A); it is recorded as a converted request.
    { allowExtensionOnly: true, requestSource: 'tester' },
  )

  await tx.insert(defectReports).values({
    workItemId,
    kind: input.kind,
    severity: input.severity,
    description: input.description,
    steps: input.steps,
    expected: input.expected,
    actual: input.actual,
    pageUrl: input.page.url,
    pageTitle: input.page.title,
    route: input.page.route ?? null,
    build: input.build ?? null,
    backendBuilds: input.backendBuilds,
    client: input.client,
    capturedAt: new Date(input.capturedAt),
    reportedBy: me.id,
    source: 'extension',
    extensionVersion: meta.extensionVersion,
    grantId: meta.grantId,
    productionSite,
    textMayContainPatientData: input.privacy.textMayContainPatientData,
    sensitive,
    idempotencyKey: meta.idempotencyKey,
    testingWorkItemId: testing,
    blocksRelease: input.blocksRelease ?? false,
  })

  // Media and logs may go to AI (owner decision, 1.30) unless the report came from a production site or is sensitive;
  // logs pass the secret redaction before any AI reads them (see `aiFileBytes`). No knowledge entry (the onStored hook
  // is not called).
  const filesNoAi = sensitive || productionSite
  if (files.length) {
    await tx.insert(attachments).values(
      files.map((f) => ({
        projectId: input.projectId,
        workItemId,
        storageKey: f.storageKey,
        fileName: f.fileName,
        contentType: f.contentType,
        sizeBytes: f.sizeBytes,
        noAi: filesNoAi,
        role: f.role,
        capture: f.capture ?? null,
        uploadedBy: me.id,
      })),
    )
  }

  await recordEvent(ctx, {
    type: 'defect.reported',
    projectId: input.projectId,
    workItemId,
    taskId: null,
    payload: {
      source: 'extension',
      extensionVersion: meta.extensionVersion,
      grantId: meta.grantId,
      kind: input.kind,
      severity: input.severity,
      files: files.map((f) => ({ role: f.role, sizeBytes: f.sizeBytes })),
      productionSite,
      aiAllowed: !sensitive,
      ...(testing ? { testingWorkItemId: testing, blocksRelease: input.blocksRelease ?? false } : {}),
    },
  })
  if (testing) {
    await recordEvent(ctx, {
      type: 'defect.found',
      projectId: input.projectId,
      workItemId: testing,
      taskId: null,
      payload: { defectWorkItemId: workItemId, severity: input.severity, blocking: isBlocking(input.severity, input.blocksRelease ?? false) },
    })
  }
  return { workItemId }
}
