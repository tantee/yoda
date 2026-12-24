import {
  plainModel,
  WorkspaceModel,
  type DesignReviewResponse,
  type Me,
  type PresentationAi,
  type PresentationSource,
  type TaskWithContext,
  type WorkspaceDocScreen,
} from '@yoda/shared'
import { and, desc, eq } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { notFound } from '../auth/plugin.js'
import { projectLanguages } from '../ai/language.js'
import { designReviews, projects, tasks, workItems, workspaceAlternatives, workspaces } from '../db/schema.js'
import { readDesignReview } from '../work/design-review.js'
import { getTask } from '../work/queries.js'
import { designScreens, documentPages, plainScreenDoc, plainView, previewDocScreen, taskDocScreen } from '../workspace/screens.js'
import { aiBlocked, versionOf, visibleWorkspace, type WorkspaceRow } from '../workspace/service.js'

/**
 * What a presentation is made from, read with the reader's own rights (docs/design/presentation-export.md §3): a
 * workspace version as its page shows it, or a task as its page shows it. A requester gets what their plain view and
 * their task page hold, never more. Files attached to a task are not read: a presentation carries no screenshot of a
 * real system.
 */

export type PresentationDeps = Pick<AppDeps, 'db' | 'config' | 'storage' | 'ai' | 'jobs' | 'bus'>
export type PresentationOf = { kind: 'workspace'; id: string; n: number } | { kind: 'task'; id: string }
/** Which of the existing screen routes serves the pictures. */
export type ScreensVia = { via: 'workspace'; id: string } | { via: 'task' } | { via: 'plain' }

export type LoadedSource = { source: PresentationSource; screens: ScreensVia | null; ai: PresentationAi; versionLabel: string; projectId: string; workItemId: string }

const LABEL = {
  th: {
    requirements: 'ข้อกำหนด', design: 'การออกแบบ', version: (n: number) => `ฉบับ ${n}`, alt: (s: string) => `ทางเลือก ${s}`, saved: (s: string) => `บันทึกเมื่อ ${s}`,
    status: 'สถานะ', agreed: 'ยืนยันแล้ว', draft: 'ร่าง ยังไม่ยืนยัน', made: (s: string) => `จัดทำสไลด์เมื่อ ${s}`, task: 'งานที่รอพิจารณา',
    state: { proposed: 'รอมอบหมาย', open: 'รอพิจารณา', in_progress: 'กำลังพิจารณา', submitted: 'ส่งแล้ว', accepted: 'เสร็จแล้ว', rejected: 'ขอให้แก้' },
  },
  en: {
    requirements: 'Requirements', design: 'Design', version: (n: number) => `version ${n}`, alt: (s: string) => `alternative ${s}`, saved: (s: string) => `saved ${s}`,
    status: 'Status', agreed: 'Agreed', draft: 'Draft, not agreed yet', made: (s: string) => `Slides made ${s}`, task: 'For decision',
    state: { proposed: 'To be assigned', open: 'Waiting for a decision', in_progress: 'Being considered', submitted: 'Handed in', accepted: 'Done', rejected: 'Changes asked' },
  },
} as const

const when = (d: Date, lang: 'th' | 'en') => d.toLocaleString(lang === 'th' ? 'th-TH' : 'en-GB', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' })

async function itemOf(deps: PresentationDeps, projectId: string, workItemId: string) {
  const [r] = await deps.db
    .select({ title: workItems.title, description: workItems.description, project: projects.name })
    .from(workItems)
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .where(and(eq(workItems.id, workItemId), eq(workItems.projectId, projectId)))
  if (!r) throw notFound()
  return { ...r, lang: (await projectLanguages(deps.db, deps.config, projectId)).team }
}

async function versionFacts(deps: PresentationDeps, ws: WorkspaceRow, n: number, lang: 'th' | 'en') {
  const L = LABEL[lang]
  const v = await versionOf(deps.db, ws.id, n)
  const [alt] = v.alternativeId ? await deps.db.select({ name: workspaceAlternatives.name }).from(workspaceAlternatives).where(eq(workspaceAlternatives.id, v.alternativeId)) : []
  const label = [`${L[ws.kind === 'design' ? 'design' : 'requirements']} ${L.version(n)}`, ...(alt ? [L.alt(alt.name)] : [])].join(' · ')
  return { v, model: WorkspaceModel.parse(v.model), label, line: `${label} · ${L.saved(when(v.updatedAt, lang))}` }
}

/** The newest review of the design in this workspace, unless it read a later version than the one shown. */
async function reviewOf(deps: PresentationDeps, me: Me, ws: WorkspaceRow, n: number): Promise<DesignReviewResponse | null> {
  if (ws.kind !== 'design') return null
  const [r] = await deps.db.select({ id: tasks.id }).from(designReviews).innerJoin(tasks, eq(tasks.id, designReviews.taskId)).where(eq(tasks.workItemId, ws.workItemId)).orderBy(desc(tasks.createdAt)).limit(1)
  if (!r) return null
  const review = await readDesignReview(deps, me, r.id)
  return review.review && review.designN !== null && review.designN <= n ? review : null
}

const pagesOf = (deps: PresentationDeps, ws: WorkspaceRow, n: number, model: WorkspaceModel) => (ws.kind === 'design' ? designScreens(deps.db, ws, n, model) : documentPages(deps.db, ws, n, model))

async function workspaceSource(deps: PresentationDeps, me: Me, id: string, n: number): Promise<LoadedSource> {
  const ws = await visibleWorkspace(deps.db, me, id)
  const item = await itemOf(deps, ws.projectId, ws.workItemId)
  const L = LABEL[item.lang]
  const { v, model, label, line } = await versionFacts(deps, ws, n, item.lang)
  return {
    source: {
      lang: item.lang,
      title: item.title,
      projectName: item.project,
      facts: [line, `${L.status}: ${v.agreedAt ? L.agreed : L.draft}`, L.made(when(new Date(), item.lang))],
      background: [item.description, v.intro ?? ''],
      model,
      kind: ws.kind === 'design' ? 'design' : 'requirements',
      versionN: n,
      // An alternative becomes the main line first; only that is agreed.
      toAgree: !v.agreedAt && !v.alternativeId,
      pages: await pagesOf(deps, ws, n, model),
      review: await reviewOf(deps, me, ws, n),
      texts: [],
      ask: null,
    },
    screens: { via: 'workspace', id: ws.id },
    ai: ((await aiBlocked(deps.db, ws, deps.ai)) as PresentationAi | null) ?? 'available',
    versionLabel: label,
    projectId: ws.projectId,
    workItemId: ws.workItemId,
  }
}

type Found = { model: WorkspaceModel; kind: 'requirements' | 'design'; n: number; label: string; line: string; pages: { key: string; roundId: string }[]; screens: ScreensVia }

/** The workspace version a staff member's task is about: the one handed in to it, else the one its workspace holds now. */
async function staffVersion(deps: PresentationDeps, me: Me, task: TaskWithContext, lang: 'th' | 'en'): Promise<Found | null> {
  const refs = [...task.inputs.map((i) => i.result.workspace), task.result?.workspace].filter((r): r is NonNullable<typeof r> => !!r)
  const found: { ws: WorkspaceRow; n: number }[] = []
  for (const r of refs) {
    const ws = await visibleWorkspace(deps.db, me, r.workspaceId).catch(() => null)
    if (ws && ws.workItemId === task.workItemId) found.push({ ws, n: r.versionN })
  }
  if (!found.length && task.workspace) {
    const [ws] = await deps.db.select().from(workspaces).where(and(eq(workspaces.workItemId, task.workItemId), eq(workspaces.kind, task.workspace)))
    if (ws) found.push({ ws, n: ws.headN })
  }
  // A design carries the requirement it stands on, so it is the fuller of the two.
  const pick = found.find((f) => f.ws.kind === 'design') ?? found.at(-1)
  if (!pick) return null
  // A version past the workspace's retention: the task's own text is shown instead.
  const f = await versionFacts(deps, pick.ws, pick.n, lang).catch(() => null)
  if (!f) return null
  return { model: f.model, kind: pick.ws.kind === 'design' ? 'design' : 'requirements', n: pick.n, label: f.label, line: f.line, pages: await pagesOf(deps, pick.ws, pick.n, f.model), screens: { via: 'workspace', id: pick.ws.id } }
}

/** What the requester's own page shows of the workspace: the plain lists, and the questions put to them. */
async function requesterVersion(deps: PresentationDeps, me: Me, task: TaskWithContext, lang: 'th' | 'en'): Promise<Found | null> {
  const label = (n: number) => `${LABEL[lang].requirements} ${LABEL[lang].version(n)}`
  const plain = await plainView(deps, me, task.id).catch(() => null)
  if (plain) {
    const asked = new Map(plain.questions.map((q) => [q.id, q]))
    const model = WorkspaceModel.parse({ ...plain.model, questions: [...asked.values()].map((q) => ({ id: q.id, title: { team: q.title, en: null }, to: 'requester', blocks: q.blocks })) })
    return { model, kind: 'requirements', n: plain.versionN, label: label(plain.versionN), line: label(plain.versionN), pages: plain.screens.map((s) => ({ key: s.screenKey, roundId: s.id })), screens: { via: 'plain' } }
  }
  const ref = task.inputs.map((i) => i.result.workspace).find((r) => !!r)
  if (!ref) return null
  const [ws] = await deps.db.select().from(workspaces).where(and(eq(workspaces.id, ref.workspaceId), eq(workspaces.workItemId, task.workItemId), eq(workspaces.kind, 'requirements')))
  if (!ws) return null
  const v = await versionOf(deps.db, ws.id, ref.versionN).catch(() => null)
  if (!v) return null
  return { model: plainModel(WorkspaceModel.parse(v.model)), kind: 'requirements', n: ref.versionN, label: label(ref.versionN), line: label(ref.versionN), pages: ref.screens ?? [], screens: { via: 'task' } }
}

const TEXTS_WITH_MODEL = 2
const TEXTS_ALONE = 5

async function taskSource(deps: PresentationDeps, me: Me, id: string): Promise<LoadedSource> {
  const task = await getTask(deps.db, me, id)
  if (task.type !== 'review' && task.type !== 'approval') throw notFound()
  const own = task.viewerIsRequester
  const item = await itemOf(deps, task.projectId, task.workItemId)
  const L = LABEL[item.lang]
  const found = own ? await requesterVersion(deps, me, task, item.lang) : await staffVersion(deps, me, task, item.lang)
  const read = own ? null : await readDesignReview(deps, me, id)
  const waiting = task.state === 'proposed' || task.state === 'open' || task.state === 'in_progress'
  const title = task.title[item.lang] || task.title.th
  const texts = task.inputs
    .filter((i) => !(found && i.result.workspace) && i.result.text.trim())
    .map((i) => ({ title: i.title[item.lang] || i.title.th, text: i.result.text, data: i.result.data?.view === 'requirements' || i.result.data?.view === 'design' ? i.result.data : null }))
  return {
    source: {
      lang: item.lang,
      title: task.workItemTitle,
      projectName: own ? '' : task.projectName,
      facts: [`${L.task}: ${title}`, ...(found ? [found.line] : []), `${L.status}: ${L.state[task.state]}`, L.made(when(new Date(), item.lang))],
      // The item's description is the team's to edit; a requester's page does not show it.
      background: own ? [] : [item.description],
      model: found?.model ?? null,
      kind: found?.kind ?? 'requirements',
      versionN: found?.n ?? null,
      toAgree: false,
      pages: found?.pages ?? [],
      review: read?.review ? read : null,
      texts: texts.slice(0, found ? TEXTS_WITH_MODEL : TEXTS_ALONE),
      ask: waiting ? { title, type: task.type } : null,
    },
    screens: found?.screens ?? null,
    ai: own ? 'requester' : (((await aiBlocked(deps.db, task, deps.ai)) as PresentationAi | null) ?? 'available'),
    versionLabel: found?.label ?? title,
    projectId: task.projectId,
    workItemId: task.workItemId,
  }
}

/** Reads the source as `me`; 404 when they may not read it (any more). */
export const loadSource = (deps: PresentationDeps, me: Me, of: PresentationOf): Promise<LoadedSource> => (of.kind === 'workspace' ? workspaceSource(deps, me, of.id, of.n) : taskSource(deps, me, of.id))

/** May `me` still read what the presentation was made from. */
export async function requireReadable(deps: PresentationDeps, me: Me, of: PresentationOf): Promise<void> {
  if (of.kind === 'workspace') await visibleWorkspace(deps.db, me, of.id)
  else await getTask(deps.db, me, of.id)
}

/** A mock screen's page, through the route that already guards it for this reader. */
export async function screenPage(deps: PresentationDeps, me: Me, of: PresentationOf, via: ScreensVia, roundId: string): Promise<WorkspaceDocScreen> {
  if (via.via === 'workspace') return previewDocScreen(deps, me, via.id, roundId)
  if (via.via === 'task') return taskDocScreen(deps, me, of.id, roundId)
  const d = await plainScreenDoc(deps, me, of.id, roundId, null)
  return { roundId, screenKey: d.screenKey, doc: d.doc, image: null, state: d.states[0]?.id ?? null }
}

