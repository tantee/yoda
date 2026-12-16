import { srsChecks, srsMarkdown, toRequirementsData, unknownIdsIn, WorkspaceModel, type Me, type WorkspaceDocument } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { HttpError, invalidState } from '../auth/plugin.js'
import { workItems } from '../db/schema.js'
import { errorSummary } from '../ai/gateway.js'
import { projectLanguages, toTeamLanguage } from '../ai/language.js'
import { modelForAi, type TurnDeps } from './turn.js'
import { recordEvent, runWork } from '../work/context.js'
import { submitTask } from '../work/engine.js'
import { aiBlocked, canEditWorkspace, lockWorkspace, versionOf, visibleWorkspace } from './service.js'

/**
 * The SRS from a workspace version (1.89.0, §9): the sections, tables and diagrams by template from the model (no AI
 * needed, so a "no AI" project still gets the whole document), and a short introduction the AI may write (D12). The
 * hand-off submits it as the task's result, with today's requirements form as data so later steps read it unchanged.
 */

/** Longest introduction the AI may write (characters). */
const INTRO_MAX = 1500

const IntroOutput = z.object({ intro: z.string().trim().max(3000) })

async function introOf(deps: TurnDeps, me: Me, projectId: string, workItemId: string, title: string, model: WorkspaceModel): Promise<string | null> {
  try {
    const { object } = await deps.ai.generateObject({
      job: 'draft',
      billing: { projectId },
      workItemId,
      feature: 'workspace-document',
      system:
        'Write the introduction of a software requirements specification: one or two short paragraphs (purpose, background, who it is for), in English, from the requirement model only. Do not add, change or number any requirement; do not mention element ids. Answer as JSON {"intro": "…"}.',
      prompt: `Work item: ${title}\n\nThe agreed requirement (JSON):\n\n${JSON.stringify(modelForAi(model))}`,
      schema: IntroOutput,
      maxOutputTokens: 1500,
    })
    const intro = object.intro.trim()
    // §9.1: the prose may not add a requirement: one that names an id the model does not have is left out.
    if (!intro || unknownIdsIn(intro, model).length) return null
    const langs = await projectLanguages(deps.db, deps.config, projectId)
    return (await toTeamLanguage(deps, { projectId, feature: 'workspace-document', keepOriginal: false, actor: `person:${me.id}`, languages: langs, text: intro })).slice(0, INTRO_MAX)
  } catch (err) {
    console.warn(`workspace document: no AI introduction (${errorSummary(err)})`)
    return null
  }
}

/** `POST /workspaces/:id/document`: the SRS of version `n` and the checks before handing it in (a preview). */
export async function workspaceDocument(deps: TurnDeps, me: Me, id: string, input: { n: number; intro: boolean }): Promise<WorkspaceDocument> {
  const ws = await visibleWorkspace(deps.db, me, id)
  const v = await versionOf(deps.db, ws.id, input.n)
  const model = WorkspaceModel.parse(v.model)
  const [item] = await deps.db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, ws.workItemId))
  const langs = await projectLanguages(deps.db, deps.config, ws.projectId)
  const withAi = input.intro && (await canEditWorkspace(deps.db, me, ws)) && !(await aiBlocked(deps.db, ws, deps.ai))
  const intro = withAi ? await introOf(deps, me, ws.projectId, ws.workItemId, item?.title ?? '', model) : null
  return {
    n: input.n,
    markdown: srsMarkdown(model, { lang: langs.team, title: item?.title ?? '', versionN: input.n, agreedAt: v.agreedAt?.toISOString() ?? null, intro }),
    checks: srsChecks(model, !!v.agreedAt),
    aiIntro: !!intro,
  }
}

export const HandOffInput = z.object({ n: z.number().int().min(1), intro: z.string().trim().max(INTRO_MAX).nullable().optional() })

/**
 * `POST /workspaces/:id/handoff`: hands the SRS of agreed version `n` in as the result of the workspace's task (its
 * assignee only, as any submit). The text is built here from the version, never taken from the browser; only the
 * introduction the preview showed comes along, and only when it names no id the model lacks.
 */
export async function handOff(deps: TurnDeps, me: Me, id: string, input: z.infer<typeof HandOffInput>): Promise<{ taskId: string }> {
  const ws = await visibleWorkspace(deps.db, me, id)
  const v = await versionOf(deps.db, ws.id, input.n)
  if (!v.agreedAt) throw invalidState('not_agreed')
  if (!ws.taskId) throw invalidState('no_task')
  const model = WorkspaceModel.parse(v.model)
  const [item] = await deps.db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, ws.workItemId))
  const langs = await projectLanguages(deps.db, deps.config, ws.projectId)
  const intro = input.intro && !unknownIdsIn(input.intro, model).length ? input.intro : null
  const text = srsMarkdown(model, { lang: langs.team, title: item?.title ?? '', versionN: input.n, agreedAt: v.agreedAt.toISOString(), intro })
  const taskId = ws.taskId
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const locked = await lockWorkspace(ctx.tx, ws.id)
    if (locked.taskId !== taskId) throw new HttpError(409, { error: 'invalid_state', reason: 'task_changed' })
    await submitTask(ctx, me, taskId, { text, attachmentIds: [], data: toRequirementsData(model), workspace: { workspaceId: ws.id, versionN: input.n } }, undefined, langs.team)
    await recordEvent(ctx, { type: 'workspace.handed_off', projectId: ws.projectId, workItemId: ws.workItemId, taskId, payload: { workspaceId: ws.id, n: input.n } })
  })
  return { taskId }
}
