import { ContextPack, LATE_APPROVAL_HOURS, withoutTranslatedMark, type DevProfile, type Me, type PackEntry } from '@yoda/shared'
import { originalsForModel } from '../ai/language.js'
import { phaseInputs } from '../work/phases.js'
import { and, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import { AiRefused, type AiGateway } from '../ai/gateway.js'
import type { Db } from '../db/client.js'
import { attachments, knowledgeEntries, projects, tasks, toolApprovals, workflowTemplates, workItems } from '../db/schema.js'
import { tasksWithContext } from '../work/queries.js'
import { SHARED_FROM_NOTE, searchKnowledge } from './search.js'
import { notGitLabDraft } from './service.js'
import { dueExpr, pendingVersion } from './due.js'
import { aiTitle, sensitiveDefectIds } from '../defects/ai-view.js'
import { projectContextBlock } from '../ai/project-context.js'

export const PACK_MAX_CHARS = 60_000
const PROGRESS_LIMIT = 10
const RELATED_LIMIT = 8
const ENTRY_LIMIT = 50
const MARKER = '…[truncated]'

/**
 * Pack building is a system action, not a user's. Search takes a `Me` only to decide visibility; an admin-like
 * identity skips the per-user filter, and the project filter still scopes it to the task's project plus
 * department entries (the same set the pack reads directly). Chosen over a second search function so
 * ranking, `forAi` filtering and embedding stay in one place.
 */
export const SYSTEM_ME: Me = { id: '00000000-0000-0000-0000-000000000000', username: 'system', displayName: 'system', email: null, isAdmin: true, isStaff: true }

/** SQL conditions that keep anything flagged "do not send to AI" out of a prompt (built on use: knowledge/service may
 * still be loading when this module is first imported through the runner modules). */
export const sendable = (): SQL[] => [
  notGitLabDraft(),
  sql`not ${pendingVersion()}`,
  sql`not ${knowledgeEntries.noAi}`,
  sql`not exists (select 1 from attachments a where a.id = ${knowledgeEntries.attachmentId} and a.no_ai)`,
  sql`not exists (select 1 from projects p where p.id = ${knowledgeEntries.projectId} and p.no_ai)`,
]

type Row = typeof knowledgeEntries.$inferSelect

/**
 * A decision record's standing in its title (1.58), so an AI citing it knows a later decision replaced it or that it
 * is an open question, not a decision.
 */
export function decisionTitle(r: { title: string; type: string; decisionState?: string | null }): string {
  if (r.type !== 'decision') return r.title
  if (r.decisionState === 'superseded') return `[แทนที่แล้ว / superseded] ${r.title}`
  if (r.decisionState === 'open') return `[ยังไม่ได้ตัดสินใจ / not decided] ${r.title}`
  return r.title
}

const toPackEntry = (r: Pick<Row, 'id' | 'title' | 'body' | 'status' | 'type'> & { due?: PackEntry['due']; decisionState?: string | null }): PackEntry => ({
  id: r.id,
  title: decisionTitle(r),
  text: r.body,
  status: r.status as PackEntry['status'],
  type: r.type as PackEntry['type'],
  due: r.due ?? null,
})

/** Current entries of a type: work item first, then project, then department, newest first inside each. */
export async function currentEntries(
  db: Db,
  w: { workItemId: string; projectId: string },
  type: Row['type'],
  o: { confirmedOnly?: boolean; department?: boolean; workItemOnly?: boolean; limit?: number },
): Promise<PackEntry[]> {
  const scopes: (SQL | undefined)[] = [eq(knowledgeEntries.workItemId, w.workItemId)]
  if (!o.workItemOnly) {
    scopes.push(and(eq(knowledgeEntries.projectId, w.projectId), isNull(knowledgeEntries.workItemId)))
    if (o.department) scopes.push(isNull(knowledgeEntries.projectId))
  }
  const conds = [
    eq(knowledgeEntries.type, type),
    isNull(knowledgeEntries.supersededAt),
    or(...scopes),
    ...(o.confirmedOnly ? [eq(knowledgeEntries.status, 'confirmed')] : []),
    ...sendable(),
  ]
  const rank = sql`case when ${knowledgeEntries.workItemId} is not null then 0 when ${knowledgeEntries.projectId} is not null then 1 else 2 end`
  const q = db
    .select({ ...getTableColumns(knowledgeEntries), due: dueExpr() })
    .from(knowledgeEntries)
    .where(and(...conds))
    .orderBy(rank, desc(knowledgeEntries.createdAt), desc(knowledgeEntries.id))
  return (o.limit ? await q.limit(o.limit) : await q).map(toPackEntry)
}

/**
 * Everything an AI session needs for one task. Throws `AiRefused('no_ai')` for a noAi project. Content flagged
 * noAi (entry, its attachment, or the whole project) and noAi attachments' extracted text never appear. The
 * result renders to at most `maxChars` (when the fixed task / work item / project header fits).
 */
export async function buildContextPack(
  deps: { db: Db; ai?: Pick<AiGateway, 'embed'> | null },
  taskId: string,
  /** `me`: whose visibility the related-knowledge search uses (a runner's owner); the system by default. */
  opts: { maxChars?: number; me?: Me } = {},
): Promise<{ pack: ContextPack; overBudget: boolean }> {
  const { db } = deps
  const [t] = await tasksWithContext(db, eq(tasks.id, taskId), [])
  if (!t) throw new Error(`task ${taskId} not found`)
  const [project] = await db.select().from(projects).where(eq(projects.id, t.projectId))
  const [item] = await db.select().from(workItems).where(eq(workItems.id, t.workItemId))
  if (!project || !item) throw new Error(`task ${taskId} has no project or work item`)
  if (project.noAi) throw new AiRefused('no_ai')

  // Inputs: dependency results plus extracted text of their attachments, unless flagged noAi.
  // A sensitive defect: the earlier steps' notes and files may repeat the report's data (security re-review N4).
  const withheld = (await sensitiveDefectIds(db, [t.workItemId])).has(t.workItemId)
  const allowedFiles = withheld ? [] : t.inputs.flatMap((i) => i.attachments).filter((a) => !a.noAi && a.hasText)
  const texts = allowedFiles.length
    ? await db
        .select({ id: attachments.id, text: attachments.extractedText })
        .from(attachments)
        .where(and(inArray(attachments.id, allowedFiles.map((a) => a.id)), eq(attachments.noAi, false)))
    : []
  const textOf = new Map(texts.map((x) => [x.id, x.text ?? '']))
  // 1.84.0: a result core translated is read in the original it kept for that exact text (an AI-to-AI hand-off stays
  // in the working language); any other text, an edited one too, as shown (security review of PR #166, finding 1).
  const resultTexts = await originalsForModel(db, t.projectId, t.inputs.map((i) => i.result.text))
  const inputs = t.inputs.map((i, n) => {
    if (withheld) return { title: oneLine(i.title.en), text: '[withheld: sensitive defect report]', kind: i.kind }
    const parts = [resultTexts[n]!.trim()]
    for (const a of i.attachments) {
      const text = a.noAi ? '' : textOf.get(a.id)?.trim()
      if (text) parts.push(`File ${oneLine(a.fileName)}:\n${text}`)
    }
    return { title: oneLine(i.title.en), text: parts.filter(Boolean).join('\n\n'), kind: i.kind }
  })
  // Development phases: a phase item also gets its work item's approved design, its own scope and the earlier phases.
  if (!withheld) inputs.push(...(await phaseInputs(db, item)).map((x) => ({ title: oneLine(x.title), text: x.text, kind: x.kind })))

  const scope = { workItemId: t.workItemId, projectId: t.projectId }
  // What Yoda knows about the project (repos, team, approvals, knowledge model), so the AI does not ask for it.
  const template = await db.select({ key: workflowTemplates.key }).from(workflowTemplates).where(eq(workflowTemplates.id, item.templateId))
  const projectContext = (await projectContextBlock(db, project.id, { templateKeys: template.map((x) => x.key), withPeople: true })) ?? ''
  const [documents, decisions, progress, memory] = await Promise.all([
    currentEntries(db, scope, 'document', { confirmedOnly: true, limit: ENTRY_LIMIT }),
    currentEntries(db, scope, 'decision', { confirmedOnly: true, department: true, limit: ENTRY_LIMIT }),
    currentEntries(db, scope, 'progress', { workItemOnly: true, limit: PROGRESS_LIMIT }),
    currentEntries(db, scope, 'memory', { workItemOnly: true }),
  ])

  // A sensitive defect: AI sees the neutral title (its description is already the withheld marker).
  const title = aiTitle(item, await sensitiveDefectIds(db, [item.id]), 'en')
  const included = new Set([...documents, ...decisions, ...progress, ...memory].map((e) => e.id))
  const hits = await searchKnowledge(
    db,
    opts.me ?? SYSTEM_ME,
    { query: `${title} ${t.title.en}`, projectId: t.projectId, limit: RELATED_LIMIT, forAi: true },
    deps.ai,
  )
  // Another project's shared entry (re-review N1 of PR #222): its title says so.
  const related = hits
    .filter((h) => !included.has(h.id))
    .map((h) => {
      const e = toPackEntry(h)
      return h.sharedFrom ? { ...e, title: `[${SHARED_FROM_NOTE}] ${e.title}` } : e
    })
  const lists = [documents, decisions, progress, memory, related]
  const originals = await originalsForModel(db, t.projectId, lists.flat().map((e) => e.text))
  const [docs, decs, prog, mem, rel] = (() => {
    let n = 0
    return lists.map((l) => l.map((e) => ({ ...e, text: originals[n++]! })))
  })()

  const pack = ContextPack.parse({
    task: { id: t.id, title: t.title, instructions: t.instructions, feedback: t.feedback, stepKey: t.stepKey, attempt: t.attempt, approvalAnswers: await lateApprovalAnswers(db, t.id) },
    workItem: { id: item.id, title, description: item.description, priority: item.priority },
    project: { id: project.id, name: project.name, description: project.description, context: projectContext },
    inputs,
    documents: docs,
    decisions: decs,
    progress: prog,
    memory: mem,
    related: rel,
  })
  return fit(pack, opts.maxChars ?? PACK_MAX_CHARS)
}

/** Shortens `text` by exactly `by` characters, the last ones being the marker. */
function shorten(text: string, by: number): string {
  return text.slice(0, Math.max(0, text.length - by - MARKER.length)) + MARKER
}

/** Collapses newlines so a value is safe inside a heading or bold span. */
const oneLine = (s: string) => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()

/**
 * Stored text inside a `~~~text` fence, so it can never pose as a heading of the pack. Every `~` followed by
 * another gets a backslash, so no run of tildes in the text can close the fence.
 */
/**
 * A fenced block of stored text, as shown. 1.84.0: a translation's mark stays in it; the AI gateway gives the model the
 * original core kept for that exact text in its place (`withOriginals`), and drops every other mark.
 */
export const fence = (text: string) => `~~~text\n${text.replace(/~(?=~)/g, '~\\')}\n~~~`

const blockOf = (e: PackEntry) => `### ${draft(e)}${oneLine(e.title)}\n\n${fence(e.text.trimEnd())}`
/** Characters one entry adds to the rendered document (block plus its line break). */
const entryCost = (e: PackEntry) => blockOf(e).length + 1
/** Extra characters a section heading adds when its list is non-empty. */
const headingCost = (h: string) => `## ${h}`.length + 3

/**
 * Drops `related`, then `progress`, then truncates documents, then the remaining optional lists, then the project
 * context, and inputs last.
 * The overage is tracked arithmetically (each removal subtracts its rendered length) so cost is near-linear;
 * a real render confirms after each pass. `overBudget` is true when nothing more can go and it still exceeds.
 */
function fit(pack: ContextPack, maxChars: number): { pack: ContextPack; overBudget: boolean } {
  const real = () => renderContextPack(pack).length - maxChars
  for (let pass = 0; pass < 4; pass++) {
    let o = real()
    if (o <= 0) return { pack, overBudget: false }
    const dropLast = (list: PackEntry[], heading: string) => {
      while (list.length && o > 0) {
        o -= entryCost(list.pop()!)
        if (!list.length) o -= headingCost(heading)
      }
    }
    dropLast(pack.related, 'Related knowledge')
    dropLast(pack.progress, 'Recent progress')
    // Truncate document texts, largest first, by exactly what is missing.
    for (const d of [...pack.documents].sort((x, y) => y.text.length - x.text.length)) {
      if (o <= 0) break
      const cut = Math.min(o, d.text.length)
      if (d.text.length > MARKER.length && cut > 0) {
        d.text = shorten(d.text, cut)
        o -= cut
      }
    }
    dropLast(pack.memory, 'Working memory')
    dropLast(pack.decisions, 'Decisions')
    dropLast(pack.documents, 'Confirmed documents')
    // The project context (repos, team, approvals) before the inputs: the tools can still look it up.
    if (o > 0 && pack.project.context.length > MARKER.length) {
      const cut = Math.min(o, pack.project.context.length)
      pack.project.context = shorten(pack.project.context, cut)
      o -= cut
    }
    // Inputs last, from the final one backwards, cutting exactly the overage.
    for (const i of [...pack.inputs].reverse()) {
      if (o <= 0) break
      const cut = Math.min(o, i.text.length)
      if (i.text.length > MARKER.length && cut > 0) {
        i.text = shorten(i.text, cut)
        o -= cut
      }
    }
  }
  return { pack, overBudget: real() > 0 }
}

const draft = (e: PackEntry) => (e.status === 'draft' ? '[UNVERIFIED DRAFT] ' : e.due ? '[MAY BE OUT OF DATE] ' : '')

function section(heading: string, entries: PackEntry[]): string[] {
  if (!entries.length) return []
  return [`## ${heading}`, '', ...entries.map(blockOf), '']
}

/** Repositories and the branch a runner works on (see runners/work.ts). */
export type RunCode = {
  repos: {
    repoId: string
    path: string
    webUrl: string
    defaultBranch: string | null
    /**
     * D3 (core 1.45): the branch to start from and merge into when it is not the default branch: the item's stream
     * branch (`stream/<key>`) in stream mode. Absent or null: the default branch.
     */
    baseBranch?: string | null
    issueIid: number | null
    issueUrl: string | null
    /** The repo's GitLab host (`gitlab.example.org`, a non-default port kept): runner configs key clones by `<host>/<path>`. */
    host: string | null
    /** The code host connection's slug. */
    connection: string | null
    /** D11: the repo's dev profile from the project settings (the runner prefers a `.yoda/dev.yml` in the repo). */
    devProfile?: DevProfile | null
    /** 1.67.0: the repository's role in the project (project settings), or null. */
    role?: string | null
    /**
     * 1.67.0: whether this item still needs work in the repository (no merge request yet, not marked "no change");
     * the repositories come in the order of work, the next one to work first. Absent from older cores.
     */
    pending?: boolean
    /** 1.67.0: the plan's word on it: `change`, `no_change` (with `scopeReason`) or null (not decided). */
    scope?: 'change' | 'no_change' | null
    scopeReason?: string | null
  }[]
  /**
   * 1.67.0: work in other repositories this run builds on (an earlier phase's merge request, or this item's merge
   * request in another repository), to check out read-only beside the worktree at `ref`.
   */
  upstream?: {
    repoId: string
    path: string
    webUrl: string
    defaultBranch: string | null
    host: string | null
    connection: string | null
    ref: string
    state: 'opened' | 'merged'
    mrUrl: string
    from: string
  }[]
  branch: string
  /**
   * 1.122.2, agent tasks: the item's open merge requests the runner checks out at their head commits (detached) instead
   * of the default branch. `required`: the task reviews them and ends when one cannot be read; `missing`: the ones core
   * could not find the commit of, and why (`CodeUnread`).
   */
  review?: {
    required: boolean
    merges: { repoId: string; iid: number; url: string; sourceBranch: string; targetBranch: string | null; headSha: string }[]
    missing: { iid: number | null; why: string }[]
  }
  /**
   * 1.47.0: the branch is one imported into the work item (someone started it outside Yoda): `branch` is its name, its
   * repo is `repoId` (the runner works that repo), and the runner pushes to it only after checking nobody else pushed
   * since it fetched. Absent: Yoda's own `yoda/…` branch.
   */
  imported?: { repoId: string; branch: string } | null
  /** §4.4: the feature flag the item's change hides behind (set by a person on the item), or absent. */
  featureFlag?: string | null
  /**
   * D12/D13 (core 1.42): whether an admin allows checks outside a sandbox container, and the hosts besides loopback a
   * dev profile's app address may use for screenshots (the project's test environment).
   */
  checks?: { allowUnsandboxed: boolean; previewHosts: string[] }
  /** 1.82.0: the project's `runnerAutoMode`: the agent runs in Claude Code auto mode where the runner supports it. */
  autoMode?: boolean
  /**
   * 1.112.0 (work across projects phase C, §7.1, D7): the contract files of projects this project uses (an active
   * relation), read through their code host connections; the runner writes them read-only beside the worktree.
   */
  contracts?: { projectId: string; projectName: string; relation: string; repos: { repoPath: string; ref: string; files: { path: string; content: string }[]; missing: string[] }[] }[]
}

/** The `# Code` section of a runner's pack: where to work and which issue the merge request closes. */
export function renderCode(code: RunCode): string {
  const base = code.repos.find((r) => r.baseBranch)?.baseBranch ?? null
  const lines = [
    '# Code',
    '',
    `Branch: \`${code.branch}\` (core opens the merge request; never push the default branch${base ? ` or \`${base}\`` : ''})`,
    ...(code.imported
      ? [
          'This branch was started outside Yoda and imported into this work item: its commits are already there. Read them (`git log`, the summary under "What the imported branch already does") and continue the work on top; never rewrite or drop them. If someone else pushes to it while you work, the runner stops and asks a person before pushing.',
        ]
      : []),
    ...(base ? [`Base: \`${base}\`: this work item's stream works on its own branch; start from it and merge into it.`] : []),
    ...(code.featureFlag ? [`Feature flag: \`${code.featureFlag}\`. Put the new behaviour behind this flag, off by default, so the change can merge before it is released.`] : []),
    '',
  ]
  // 1.67.0: the planned set (what planning said this change needs); two or more is work across repositories.
  const planned = code.repos.filter((r) => r.scope === 'change')
  const across = planned.length >= 2
  for (const r of code.repos) {
    const state = !planned.length
      ? ''
      : r.scope === 'change'
        ? r.pending ? ' (planned: needs this change)' : ' (planned: done, it has a merge request)'
        : r.scope === 'no_change' ? ` (not part of this change: ${oneLine(r.scopeReason ?? '')})` : ' (not part of this change)'
    lines.push(`- ${oneLine(r.path)} (${r.webUrl}), default branch ${r.defaultBranch ?? 'none'}${r.baseBranch ? `, base branch ${r.baseBranch}` : ''}${state}`)
    if (r.role) lines.push(`  Role: ${oneLine(r.role)}`)
    if (r.issueUrl) lines.push(`  Issue #${r.issueIid}: ${r.issueUrl}`)
  }
  if (!code.repos.length) lines.push('No repository is linked to this work item.')
  if (planned.length === 1 && code.repos.length > 1) {
    lines.push('', `Planning decided this change needs only ${oneLine(planned[0]!.path)}: work there. Change another repository only if the code proves it must, and say why in your summary.`)
  }
  if (across) {
    const next = code.repos.find((r) => r.pending)
    lines.push(
      '',
      'This work item spans several repositories (the planned ones above). One run works one repository, in the order above; each gets its own merge request, and the item is done only when every planned repository has one.',
      next
        ? `This run works ${oneLine(next.path)}. If, after reading the code, it truly needs no change, change nothing and put one line in your summary: "YODA-NO-CHANGE: <why>" (shown to the team).`
        : 'Every repository already has its merge request or needs no change.',
      // 1.80.0: a later round (sent back, a failed check) visits each repository again, in the same order.
      'In a later round (the item came back with feedback), a repository that already has its merge request is worked again in its turn: push what the feedback needs to the same branch; if the feedback does not concern it, change nothing and say so in your summary.',
    )
  }
  if (code.upstream?.length) {
    lines.push('', '## Upstream changes this work builds on', '')
    for (const u of code.upstream) {
      lines.push(`- ${oneLine(u.path)} at \`${u.ref}\` (${u.state === 'merged' ? 'merged' : 'merge request open'}: ${u.mrUrl}), from ${oneLine(u.from)}`)
    }
    lines.push(
      'The runner checks these out read-only beside your worktree. Build on them: when this repository generates code from another repository\'s contract (for example GraphQL types from a backend schema), point the generator at the upstream checkout\'s schema file and run the repository\'s own codegen command. If the codegen can only read the schema from a running server or a URL and no schema file exists upstream, do not skip it: say exactly what is missing.',
    )
  }
  return lines.join('\n') + '\n'
}

/**
 * 1.82.0: what a person answered after the agent stopped waiting for its approvals (late answers of the last two days;
 * an approval already used by a later call is left out). The resumed round reads them first.
 */
async function lateApprovalAnswers(db: Db, taskId: string): Promise<string[]> {
  const rows = await db
    .select({ normalized: toolApprovals.normalized, status: toolApprovals.status, note: toolApprovals.note, usedById: toolApprovals.usedById })
    .from(toolApprovals)
    .where(and(eq(toolApprovals.taskId, taskId), isNotNull(toolApprovals.lateAt), gt(toolApprovals.lateAt, sql`now() - make_interval(hours => ${LATE_APPROVAL_HOURS})`)))
    .orderBy(desc(toolApprovals.lateAt))
    .limit(10)
  return rows
    .filter((r) => !(r.status === 'approved' && r.usedById))
    .map((r) =>
      r.status === 'approved'
        ? `Approved by a person: \`${r.normalized.slice(0, 300)}\`. Run it again exactly as before: it runs now.${r.note ? ` Their note: ${r.note.slice(0, 300)}` : ''}`
        : `Refused by a person: \`${r.normalized.slice(0, 300)}\`. Carry on without it, another way.${r.note ? ` Their note: ${r.note.slice(0, 300)}` : ''}`,
    )
}

/** What a key output input is, after its heading: the test cases are the acceptance checklist (runner D1). */
const INPUT_LABEL: Record<string, string> = {
  requirements: ' (requirements)',
  design: ' (design)',
  'test-cases': ' (test cases: the acceptance checklist)',
}

/**
 * Markdown for the prompt. Sections: task, work item, project, inputs, documents, decisions, progress, memory,
 * related. Stored text (descriptions, feedback, inputs, knowledge) is fenced; `code` appends a `# Code` section.
 */
export function renderContextPack(pack: ContextPack, code?: RunCode): string {
  const { task, workItem, project } = pack
  const lines = [
    '# Task',
    '',
    `**${oneLine(task.title.en)}** / ${oneLine(task.title.th)}`,
    `Step: ${task.stepKey}, attempt ${task.attempt}`,
    '',
    task.instructions.en,
    '',
    task.instructions.th,
    '',
  ]
  if (task.feedback) lines.push('## Changes requested', '', fence(task.feedback), '')
  // 1.82.0: what a person answered to the commands that waited for approval after the agent stopped waiting.
  if (task.approvalAnswers?.length) lines.push('## Answers to your command approvals', '', fence(task.approvalAnswers.join('\n')), '')
  lines.push('# Work item', '', `**${oneLine(workItem.title)}** (priority: ${workItem.priority})`, '', workItem.description ? fence(workItem.description) : '', '')
  lines.push('# Project', '', `**${oneLine(project.name)}**`, '', project.description, '')
  if (project.context) lines.push('## What Yoda knows about this project (look here before asking)', '', project.context, '')
  if (pack.inputs.length) {
    lines.push('## Inputs from previous steps', '')
    for (const i of pack.inputs) lines.push(`### ${oneLine(i.title)}${INPUT_LABEL[i.kind ?? ''] ?? ''}`, '', fence(i.text.trimEnd()), '')
  }
  lines.push(
    ...section('Confirmed documents', pack.documents),
    ...section('Decisions', pack.decisions),
    ...section('Recent progress', pack.progress),
    ...section('Working memory', pack.memory),
    ...section('Related knowledge', pack.related),
  )
  // The pack's stored texts were read in their kept originals (buildContextPack); a runner gets no mark at all.
  const md = withoutTranslatedMark(lines.join('\n')).trimEnd() + '\n'
  return code ? `${md}\n${renderCode(code)}` : md
}
