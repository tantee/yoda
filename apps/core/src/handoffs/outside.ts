import {
  checkResult,
  inferTaskView,
  resultNeedsReason,
  settleProposal,
  templateData,
  VIEW_FIELD_GUIDE,
  YODA_RESULT_SCHEMA,
  type ExpectedResult,
  type Me,
  type OutsideBrief,
  type OutsideBriefInput,
  type OutsideProposalAction,
  type OutsideResultInput,
  type OutsideResultOutcome,
  type ResultCheck,
  type TaskViewData,
  type TaskViewKey,
} from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import { taskDrafts, taskHandoffs, tasks, workItems } from '../db/schema.js'
import { aiTitle } from '../defects/ai-view.js'
import { workItemShortId } from '../gitlab/webhook.js'
import { buildContextPack, PACK_MAX_CHARS, renderContextPack } from '../knowledge/context-pack.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { draftChanged, lockTaskDraft, saveTaskDraft } from '../work/drafts.js'
import { isPmOrLead } from '../work/engine.js'
import { canSeeProject, tasksWithContext } from '../work/queries.js'
import { contractOf, current, lockPlace, markOf, placeOf, type HandoffDeps, type Place } from './service.js'

/**
 * Any task outside Yoda (docs/design/code-agent-handoff.md §14.3-§14.6): the brief to work from, and วางผลงาน, a
 * pasted result read into the person's draft. The person still submits in Yoda; a decision is always theirs (D16).
 */

const viewOfPlace = (p: Place): TaskViewKey | null =>
  p.tt ? inferTaskView({ key: p.tt.key, type: p.tt.type, role: p.tt.role, view: p.tt.view }) : null

async function placeFor(deps: HandoffDeps, me: Me, taskId: string): Promise<Place> {
  const [task] = await deps.db.select().from(tasks).where(eq(tasks.id, taskId))
  if (!task || !(await canSeeProject(deps.db, me, task.projectId))) throw notFound()
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  if (!item) throw notFound()
  return placeOf(deps.db, task, item)
}

/** The empty `yoda-result` block for the task: its form's starting fields (the page's own start) that are kept, or text. */
export function resultTemplate(taskId: string, e: ExpectedResult, view: TaskViewKey | null, seed: TaskViewData | null): string {
  const data = (e.kind === 'form' || e.kind === 'decision') && view && seed?.view === view ? templateData(seed) : null
  const body = { schema: YODA_RESULT_SCHEMA, taskId, kind: e.kind, ...(data ? { data } : {}), text: '', files: [] as string[] }
  return JSON.stringify(body, null, 2)
}

function expectedLines(e: ExpectedResult): string[] {
  const lines = e.checks.map((c) => `- ${c.th} / ${c.en}`)
  for (const o of e.outputs) if (o.kind === 'files') for (const f of o.files) lines.push(`- ไฟล์ / file: ${f.name}`)
  if (e.doneWhen) lines.push('', 'เสร็จเมื่อ / Done when:', '', e.doneWhen)
  return lines
}

/**
 * POST /tasks/:id/outside/brief (§14.5): a Markdown brief to copy or download. A "do not send to AI" project gets a
 * brief for a person only: a banner, no AI instruction, and no knowledge (D18). A sensitive item gets the minimal
 * pack (the report text and attachments stay in Yoda). Never stored.
 */
export async function outsideBrief(deps: HandoffDeps, me: Me, taskId: string, input: OutsideBriefInput): Promise<OutsideBrief> {
  const p = await placeFor(deps, me, taskId)
  const mark = markOf(p.item, p.task.templateTaskKey)
  if (mark?.mode !== 'outside') throw invalidState('not_outside')
  if (!current(p)) throw invalidState('not_active')
  if (p.task.assigneeId !== me.id && !(await isPmOrLead(deps.db, me, p.item))) throw forbidden()
  const expected = await contractOf(deps.db, p)
  const view = viewOfPlace(p)
  const key = workItemShortId(p.item.id)
  const personOnly = p.noAi
  const sensitive = p.sensitive
  // A sensitive item is named by its neutral title only: the brief leaves Yoda (security review M2).
  const title = aiTitle(p.item, new Set(sensitive ? [p.item.id] : []), expected.language.team === 'th' ? 'th' : 'en')

  let context: string
  if (personOnly) {
    // No AI path at all: the task's own words and the earlier steps' results, as the assignee sees them on the page.
    const [t] = await tasksWithContext(deps.db, eq(tasks.id, p.task.id), [])
    const parts = [`## ${t!.title.th}`, '', t!.instructions.th || '(ไม่มีคำอธิบาย)', '', `งาน / Work item: ${title}`]
    if (p.item.description?.trim() && !sensitive) parts.push('', p.item.description.trim())
    for (const i of t!.inputs) {
      parts.push('', `### จากขั้นก่อน / From an earlier step: ${i.title.th}`, '', sensitive ? '[อยู่ใน Yoda / kept in Yoda: sensitive]' : i.result.text.trim() || '(ว่าง)')
    }
    context = parts.join('\n')
  } else {
    const { pack } = await buildContextPack(deps, p.task.id, { me, maxChars: PACK_MAX_CHARS })
    // A sensitive item's own description stays in Yoda too, whatever was typed into it (M2).
    context = renderContextPack(sensitive ? { ...pack, workItem: { ...pack.workItem, description: '' } } : pack)
  }

  const lang = expected.language.team
  const id = p.task.id
  const url = deps.config.portalUrl.replace(/\/+$/, '') + `/todo/${id}`
  const kind = expected.kind
  const isTextKind = kind === 'text' || kind === 'files'
  // An approval's only field is the reason of the person deciding: the result is text.
  const formView = kind === 'form' ? view : kind === 'decision' && view && view !== 'text' && view !== 'approval' ? view : null
  const handBackFormat = isTextKind
    ? 'This task expects a **text** result. Write the result in Markdown and paste it directly, or put it in the `text` field of the `yoda-result` JSON block below (with its ```yoda-result fence or as plain JSON). No form fields (`data`) are required; plain Markdown is a complete result.'
    : kind === 'form'
      ? `This task expects a **form** result (view \`${view ?? '?'}\`). Paste the filled \`yoda-result\` JSON block below with its \`\`\`yoda-result fence, or the same JSON object alone, or the form fields as JSON with \`view\` or wrapped in \`{ "data": { ... } }\`. Keep \`"schema": "${YODA_RESULT_SCHEMA}"\`, \`"taskId": "${id}"\` and \`"kind": "form"\`, and put the fields inside \`data\`.`
      : `This task expects a **decision** result (kind \`decision\`). Paste the filled \`yoda-result\` JSON block below with its \`\`\`yoda-result fence, or the same JSON object alone${formView ? `, with your explanation in \`text\` and the form fields (view \`${formView}\`) in \`data\`` : ', with your explanation in `text`'}. Keep \`"schema": "${YODA_RESULT_SCHEMA}"\`, \`"taskId": "${id}"\` and \`"kind": "decision"\`. The decision itself (approve or request changes) is always made in Yoda by the person.`
  const templateFormat = isTextKind
    ? `Format: \`kind: "${kind}"\`, with the Markdown result in \`text\`${kind === 'files' ? ' and any file names in `files`' : ''}. Plain Markdown is also accepted, so no form JSON is required; the \`yoda-result\` block below is the copy-paste template.`
    : kind === 'form'
      ? `Format: \`kind: "form"\`, with the form fields inside \`data\` (view \`${view ?? '?'}\`). Fill every required field listed below; keep \`schema\`, \`taskId\` and \`kind\` as shown.`
      : `Format: \`kind: "decision"\`, with your explanation in \`text\`${formView ? ` and the form fields inside \`data\` (view \`${formView}\`)` : ''}. Keep \`schema\`, \`taskId\` and \`kind\` as shown; the decision itself is made in Yoda.`
  const aiFormat = isTextKind
    ? `Reply with one \`\`\`yoda-result fenced JSON block in this exact shape: \`{ "schema": "${YODA_RESULT_SCHEMA}", "taskId": "${id}", "kind": "${kind}", "text": "<the result in Markdown>", "files": [] }\`. A plain Markdown answer is also accepted; put the Markdown in \`text\` when you use the JSON block. No form \`data\` is required.`
    : kind === 'form'
      ? `Reply with one \`\`\`yoda-result fenced JSON block in this exact shape: \`{ "schema": "${YODA_RESULT_SCHEMA}", "taskId": "${id}", "kind": "form", "data": { "view": "${view ?? '?'}", ... }, "text": "<optional notes>", "files": [] }\`. Put the form fields (view \`${view ?? '?'}\`) in \`data\` and include every required field listed above; keep \`schema\`, \`taskId\` and \`kind\` as shown. Return only the block; do not replace the form with plain prose.`
      : `Reply with one \`\`\`yoda-result fenced JSON block in this exact shape: \`{ "schema": "${YODA_RESULT_SCHEMA}", "taskId": "${id}", "kind": "decision"${formView ? `, "data": { "view": "${formView}", ... }` : ''}, "text": "<what you found>", "files": [] }\`. ${formView ? `Put this task's form fields in \`data\` (view \`${formView}\`, as listed above) and ` : ''}put what you found in \`text\`. Do not approve or decide: the person makes the decision in Yoda.`
  const md = [
    `# ${key}: ${title}`,
    '',
    'สรุปงานสำหรับทำนอก Yoda / Brief for working outside Yoda',
    '',
    ...(personOnly
      ? [
          '> **ห้ามส่งข้อความนี้ให้ AI** (โครงการนี้ไม่ใช้ AI) ทำด้วยตัวเองแล้ววางผลงานกลับที่หน้างาน',
          '> **Do not give this text to an AI** (this project does not use AI). Work it yourself and paste the result back on the task page.',
          '',
        ]
      : []),
    ...(sensitive ? ['> งานนี้มีข้อมูลอ่อนไหว รายละเอียดของรายงานและไฟล์แนบอยู่ใน Yoda เท่านั้น / Sensitive: the report and its files stay in Yoda.', ''] : []),
    '## งาน / The task',
    '',
    context.trim(),
    '',
    '## ผลที่ต้องส่ง / Expected result',
    '',
    ...expectedLines(expected),
    '',
    '## วิธีส่งคืน / How to hand it back',
    '',
    `In Yoda, open the task (${url}), press **วางผลงาน** and paste the result. Attach files on the task page. Then check the draft and submit the task.`,
    '',
    handBackFormat,
    '',
    '## แม่แบบผลงาน / Result template',
    '',
    templateFormat,
    '',
    view ? VIEW_FIELD_GUIDE[view] : VIEW_FIELD_GUIDE.text,
    '',
    'Fill this JSON in the `yoda-result` block (the same JSON without the fence is accepted too):',
    '',
    '```yoda-result',
    resultTemplate(id, expected, view, input.seed),
    '```',
    ...(personOnly
      ? []
      : [
          '',
          '## For an AI assistant',
          '',
          aiFormat,
          '',
          `Write people's text in \`${lang}\`; keep code and identifiers as they are. Do not invent facts: leave a field empty and say in \`text\` what you could not do or still need.`,
        ]),
    '',
  ].join('\n')
  return { markdown: md, fileName: `${key}-${p.task.templateTaskKey}-brief.md`.replace(/[^A-Za-z0-9._-]/g, '-'), personOnly, sensitive }
}

/**
 * POST /tasks/:id/outside/result (§14.3, §14.6, D17): read a pasted result against the expected result. Blocking
 * problems: nothing is kept. Warnings: kept only with a reason, which goes on the timeline. A result kept goes into the
 * assignee's draft (the form shows it); the task is submitted in Yoda as usual.
 */
export async function pasteResult(deps: HandoffDeps, me: Me, taskId: string, input: OutsideResultInput): Promise<OutsideResultOutcome> {
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    const mark = markOf(p.item, p.task.templateTaskKey)
    if (mark?.mode !== 'outside') throw invalidState('not_outside')
    if (!current(p)) throw invalidState('not_active')
    if (p.task.assigneeId !== me.id) throw forbidden()
    const expected = await contractOf(ctx.tx, p)
    const check = checkResult(expected, input.bundle, { taskId: p.task.id, view: viewOfPlace(p) })
    const reason = input.reason?.trim() || null
    const needsReason = resultNeedsReason(check, reason)
    if (!check.ok || needsReason) return { ...check, applied: false, needsReason }
    return applyOutsideResult(ctx, p, expected, check, { me, reason, channel: 'paste' })
  })
}

/**
 * POST /tasks/:id/outside/proposal (1.117.11): what the person does with a result an AI posted through their link. `id`
 * is the one the page showed; when a newer one took its place the answer is 409 `draft_changed` and the page reloads.
 */
export async function decideProposal(deps: HandoffDeps, me: Me, taskId: string, input: OutsideProposalAction): Promise<{ applied: boolean; needsReason: boolean }> {
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const p = await lockPlace(ctx.tx, taskId)
    if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
    if (markOf(p.item, p.task.templateTaskKey)?.mode !== 'outside') throw invalidState('not_outside')
    if (!current(p)) throw invalidState('not_active')
    if (p.task.assigneeId !== me.id) throw forbidden()
    const draft = await lockTaskDraft(ctx.tx, taskId, me.id)
    const mine = and(eq(taskDrafts.taskId, taskId), eq(taskDrafts.personId, me.id))
    if (input.action === 'restore') {
      if (!draft?.previous) throw invalidState('draft_changed')
      await saveTaskDraft(ctx.tx, me, taskId, { data: draft.previous.data, text: draft.previous.text, checks: draft.previous.checks }, { replace: 'restore' })
      return { applied: true, needsReason: false }
    }
    if (!draft?.proposal || draft.proposal.id !== input.id) throw draftChanged()
    if (input.action === 'dismiss') {
      await ctx.tx.update(taskDrafts).set({ proposal: null }).where(mine)
      return { applied: false, needsReason: false }
    }
    const { needsReason, linkId, ...result } = settleProposal(draft.proposal)
    const reason = input.reason?.trim() || null
    if (needsReason && !reason) return { applied: false, needsReason: true }
    await applyOutsideResult(ctx, p, await contractOf(ctx.tx, p), { ...result, ok: true, blocking: [] }, { me, reason, channel: 'link', linkId })
    await ctx.tx.update(taskDrafts).set({ proposal: null }).where(mine)
    return { applied: true, needsReason: false }
  })
}

/**
 * Puts a checked result in the assignee's draft and records the hand-off and its event. Shared by the panel's paste
 * (`channel: 'paste'`) and a link's result the person chose to use (`channel: 'link'`): neither submits the task.
 */
export async function applyOutsideResult(
  ctx: WorkCtx,
  p: Place,
  expected: ExpectedResult,
  check: ResultCheck,
  o: { me: Me; reason: string | null; channel: 'paste' | 'link'; linkId?: string },
): Promise<OutsideResultOutcome> {
  const [prev] = await ctx.tx
    .select({ checks: taskDrafts.checks })
    .from(taskDrafts)
    .where(and(eq(taskDrafts.taskId, p.task.id), eq(taskDrafts.personId, o.me.id)))
  const saved = await saveTaskDraft(ctx.tx, o.me, p.task.id, { data: check.data, text: check.text, checks: prev?.checks ?? [] }, { replace: 'result' })
  const now = new Date()
  await ctx.tx.insert(taskHandoffs).values({
    taskId: p.task.id,
    workItemId: p.item.id,
    projectId: p.task.projectId,
    personId: o.me.id,
    kind: expected.kind,
    channel: o.channel === 'link' ? 'link' : 'brief',
    state: 'handed_back',
    contract: expected,
    bundle: { summary: check.text.slice(0, 20000), checks: [] },
    handedBackAt: now,
    createdBy: o.me.id,
  })
  await recordEvent(ctx, {
    type: 'task.outside_result',
    projectId: p.task.projectId,
    workItemId: p.item.id,
    taskId: p.task.id,
    reason: o.reason,
    payload: {
      channel: o.channel,
      kind: expected.kind,
      warnings: check.warnings.map((w) => w.key),
      notes: check.notes.map((n) => n.key),
      // Names stay out of the project's timeline until the person submits.
      fileCount: check.files.length,
      ...(o.linkId ? { linkId: o.linkId } : {}),
    },
  })
  return { ...check, data: saved.draft?.data ?? check.data, applied: true, needsReason: false }
}
