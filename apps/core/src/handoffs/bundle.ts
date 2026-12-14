import { renderDigest, runnableDevProfile, skippedCheckLine, type ExpectedResult, type HandoffBundle, type HandoffFile, type HandoffRepo } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { AiRefused } from '../ai/gateway.js'
import { invalidState, notFound } from '../auth/plugin.js'
import { tasks, workItems, workSessions } from '../db/schema.js'
import { aiTitle, sensitiveDefectIds } from '../defects/ai-view.js'
import { workItemShortId } from '../gitlab/webhook.js'
import { buildContextPack, PACK_MAX_CHARS, renderContextPack, type RunCode } from '../knowledge/context-pack.js'
import { runCode } from '../runners/work.js'
import { coreUrlOf, leftOutChecks, type HandoffCtx, type HandoffDeps } from './service.js'

/** The agent's first message: the same for every task, so nothing a requester wrote reaches a command line. */
export const HANDOFF_PROMPT = 'Read AGENTS.md, then the files in .yoda/. Then plan the work with me before you change code.'

const NO_RUN = '00000000-0000-0000-0000-000000000000'

/** A plain https clone URL from the repository's web address (the developer's own git credentials answer it). */
function cloneUrlOf(webUrl: string): string | null {
  try {
    const u = new URL(webUrl)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    u.username = ''
    u.password = ''
    return `${u.toString().replace(/\/+$/, '')}.git`
  } catch {
    return null
  }
}

/** The folder name of a repository's worktree in the work folder: the last part of its path. */
export function repoFolder(path: string, taken: Set<string>): string {
  const base = (path.split('/').pop() ?? 'repo').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'repo'
  let name = base
  for (let i = 2; taken.has(name) || name === '.yoda'; i++) name = `${base}-${i}`
  taken.add(name)
  return name
}

function expectedText(e: ExpectedResult, repos: HandoffRepo[], folders: Map<string, string>): string {
  const lines = ['# Expected result / ผลที่ต้องส่ง', '']
  for (const o of e.outputs) {
    if (o.kind !== 'repos') continue
    lines.push('Per repository (in this order):', '')
    for (const r of repos) {
      const want = r.planned ? 'a pushed branch with the change, or `YODA-NO-CHANGE: <reason>`' : 'not in the plan: change it only if the task needs it'
      lines.push(`- \`${folders.get(r.repoId)}/\` (${r.path}): ${want}`)
    }
    lines.push('')
  }
  lines.push('Yoda checks at hand-back:', '')
  for (const c of e.checks) lines.push(`- ${c.en} / ${c.th}`)
  if (e.doneWhen) lines.push('', 'Done when:', '', e.doneWhen)
  lines.push('', `People read Yoda in \`${e.language.team}\`; work, code and commit messages in \`${e.language.work}\`.`)
  return lines.join('\n') + '\n'
}

function reposText(code: RunCode, repos: HandoffRepo[], folders: Map<string, string>): string {
  const lines = ['# Repositories', '', `Branch in every repository: \`${code.branch}\` (never push the default branch).`, '']
  for (const r of repos) {
    lines.push(`## ${r.path} → \`${folders.get(r.repoId)}/\``, '')
    lines.push(`- In the plan: ${r.planned ? 'yes' : 'no'}${r.scopeReason ? ` (${r.scopeReason})` : ''}`)
    if (r.role) lines.push(`- Role: ${r.role}`)
    lines.push(`- Starts from: \`${r.baseBranch ?? r.defaultBranch ?? '(the default branch)'}\``)
    const profile = runnableDevProfile(r.devProfile) ?? {}
    const cmds = Object.entries(profile).filter(([, v]) => typeof v === 'string')
    if (cmds.length) {
      lines.push('- Dev profile (run these before handing back):')
      for (const [k, v] of cmds) lines.push(`  - ${k}: \`${v as string}\``)
    }
    for (const command of r.devProfileLeftOut ?? []) lines.push(`- ${skippedCheckLine(command)}`)
    lines.push('')
  }
  if (code.upstream?.length) {
    lines.push('## Upstream work this builds on (read only)', '')
    for (const u of code.upstream) lines.push(`- ${u.path} at \`${u.ref}\` (${u.state}): ${u.mrUrl}`)
    lines.push('')
  }
  return lines.join('\n')
}

function agentsText(b: { title: string; key: string; branch: string; folders: string[]; teamLang: string; workLang: string }): string {
  return `# Yoda task ${b.key}: ${b.title}

You are working a Yoda task in the developer's own code agent. The developer supervises you; Yoda tracks the work.

## Read first

- \`.yoda/CONTEXT.md\`: the task, the work item, requirements, design, review feedback and project knowledge.
- \`.yoda/ROUNDS.md\`: what earlier rounds did, tried and left open. Do not redo finished work.
- \`.yoda/REPOS.md\`: the repositories, their order (contract first), and each one's dev profile commands.
- \`.yoda/EXPECTED.md\`: what you must hand back.

## Work

- Repositories: ${b.folders.map((f) => `\`${f}/\``).join(', ')}. Each is a git worktree on \`${b.branch}\`.
- Commit on \`${b.branch}\` only. Never push another branch, never force-push.
- Work, reason and write commits in ${b.workLang}. Anything people read in Yoda (progress notes, questions, the
  summary) in ${b.teamLang} if you can; Yoda translates otherwise.
- Run the dev profile's checks before you hand back.
- The \`yoda\` MCP server is connected for this task only:
  - \`post_progress\` when you finish a meaningful part;
  - \`ask_human\` for what only the team can answer (requirements, a design choice); ask the developer directly
    for anything else;
  - \`write_knowledge\` for a fact the next person needs (a draft a person confirms);
  - \`get_handoff\` to re-read the task, the answers to your questions and new review comments;
  - \`draft_hand_back\` with your summary and what you decided, tried and left open, when you are done.
- Never put secrets, passwords, tokens or patient data in Yoda or in commits.

## Hand back

The developer runs \`yoda-runner hand-back\` in this folder. It runs the checks, pushes each branch and submits.
End your summary with \`YODA-NO-CHANGE: <reason>\` for a repository in the plan that needed no change.
`
}

/**
 * GET /handoff/bundle: the work folder's files for a handoff (code-agent-handoff §4.2): the context pack as the
 * developer sees it (the same code as a runner's), earlier rounds, the repositories and the expected result. 409
 * `no_ai` for a project marked "do not send to AI" (the handoff is refused before this; checked again here).
 */
export async function handoffBundle(deps: HandoffDeps, hc: HandoffCtx): Promise<HandoffBundle> {
  const { handoff: h, me } = hc
  const db = deps.db
  const [task] = await db.select().from(tasks).where(eq(tasks.id, h.taskId))
  const [item] = task ? await db.select().from(workItems).where(eq(workItems.id, task.workItemId)) : []
  if (!task || !item) throw notFound()
  const code = await runCode(db, item, { taskId: task.id })
  let context: string
  try {
    const { pack } = await buildContextPack(deps, task.id, { me, maxChars: PACK_MAX_CHARS })
    context = renderContextPack(pack, code)
  } catch (err) {
    if (err instanceof AiRefused && err.reason === 'no_ai') throw invalidState('no_ai')
    throw err
  }
  const [ws] = await db
    .select({ digest: workSessions.digest })
    .from(workSessions)
    .where(and(eq(workSessions.workItemId, item.id), eq(workSessions.templateTaskKey, task.templateTaskKey)))
  const sensitiveIds = await sensitiveDefectIds(db, [item.id])
  const sensitive = sensitiveIds.size > 0
  // What an agent reads never names a sensitive item by its own words (security review M2; refused today anyway).
  const title = aiTitle(item, sensitiveIds, 'en')
  const digest = !sensitive && ws?.digest ? renderDigest(ws.digest) : ''
  const anyPlanned = code.repos.some((r) => r.scope === 'change')
  // The pack's profiles are already the runnable part (F1); what was left out is read from the stored profiles (G1).
  const leftOut = await leftOutChecks(db, code.repos.map((r) => r.repoId))
  const listed: Omit<HandoffRepo, 'folder'>[] = code.repos
    .filter((r) => r.scope !== 'no_change')
    .map((r) => ({
      repoId: r.repoId,
      path: r.path,
      webUrl: r.webUrl,
      cloneUrl: cloneUrlOf(r.webUrl),
      defaultBranch: r.defaultBranch,
      baseBranch: r.baseBranch ?? null,
      planned: anyPlanned ? r.scope === 'change' : !!r.defaultBranch,
      role: r.role ?? null,
      scopeReason: r.scopeReason ?? null,
      // F1: commands the 1.85.0 rule refuses are left out (the project's dev profile page asks for a fix).
      devProfile: runnableDevProfile(r.devProfile) as Record<string, unknown> | null,
      devProfileLeftOut: leftOut.get(r.repoId) ?? [],
    }))
  const taken = new Set<string>()
  const repos: HandoffRepo[] = listed.map((r) => ({ ...r, folder: repoFolder(r.path, taken) }))
  const folders = new Map(repos.map((r) => [r.repoId, r.folder]))
  const key = workItemShortId(item.id)
  const contract = h.contract
  const rounds = [
    '# Earlier rounds',
    '',
    `This is attempt ${task.attempt} of the task. ${task.feedback ? 'It was sent back with this feedback:' : ''}`,
    '',
    ...(task.feedback ? ['```text', task.feedback.slice(0, 8000), '```', ''] : []),
    ...(digest ? ['## Where the last session left off', '', '```text', digest, '```', ''] : ['No digest of an earlier session.', '']),
  ].join('\n')
  const files: HandoffFile[] = [
    { path: 'AGENTS.md', content: agentsText({ title, key, branch: code.branch, folders: repos.map((r) => folders.get(r.repoId)!), teamLang: contract.language.team, workLang: contract.language.work }) },
    { path: 'CLAUDE.md', content: '@AGENTS.md\n' },
    { path: '.yoda/CONTEXT.md', content: context },
    { path: '.yoda/ROUNDS.md', content: rounds },
    { path: '.yoda/REPOS.md', content: reposText(code, repos, folders) },
    { path: '.yoda/EXPECTED.md', content: expectedText(contract, repos, folders) },
    {
      path: '.yoda/HANDBACK.md',
      content:
        '<!-- The summary `yoda-runner hand-back` submits. Write it here, or let the agent fill it with draft_hand_back. -->\n\n## What changed and why\n\n\n## How it was tested\n\n\n## What is left\n\n',
    },
  ]
  return {
    handoffId: h.id,
    taskId: task.id,
    workItemId: item.id,
    workItemKey: key,
    title,
    kind: 'code',
    branch: code.branch,
    repos,
    files,
    // A constant first prompt (security review L7): the title stays in the files, never on a command line.
    prompt: HANDOFF_PROMPT,
    expected: contract,
    portalUrl: deps.config.portalUrl.replace(/\/+$/, ''),
    mcpUrl: `${coreUrlOf(deps.config)}/mcp`,
    idleExpiresAt: h.idleExpiresAt?.toISOString() ?? '',
    absoluteExpiresAt: h.absoluteExpiresAt?.toISOString() ?? '',
  }
}
