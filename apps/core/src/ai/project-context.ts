import { liveWorkflows } from '../workflow/catalog.js'
import { infraSummary } from '../infra/ai.js'
import { ProjectTriage, aiIntakeOn, isExtensionOnlyTemplate, runnableDevProfile, type WorkflowTemplateDef } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import {
  codeHostConnections,
  knowledgeEntries,
  people,
  projectMembers,
  projectRepos,
  projects,
  runners,
  workflowTemplates,
} from '../db/schema.js'
import { notGitLabDraft } from '../knowledge/service.js'

type Conn = Db | Tx

/**
 * What Yoda already knows about a project, for every AI prompt that works on it (secretary, intake, drafter,
 * runner): the linked repositories, who is on the team and who approves what, how knowledge is kept, the
 * project's mode and whether a runner can reach the code. Built so the AI looks these up instead of asking the
 * person (the owner's report: "write knowledge from the repos" came back with questions about repo addresses,
 * verifiers, the note format and token permissions, all things Yoda knows).
 *
 * Never built for a project marked "do not send to AI" (null). Knowledge titles listed here pass the same
 * filters as the context pack (no noAi entry, attachment or project, no unreviewed GitLab / GitHub draft).
 */
export type ProjectContext = {
  name: string
  autonomy: string
  aiIntake: boolean
  /** Request triage (1.90.0): requests wait in the project's request inbox until triaged. */
  triage: ProjectTriage
  repos: {
    path: string
    webUrl: string
    host: string | null
    defaultBranch: string | null
    connection: { name: string; type: string; enabled: boolean; lastTestOk: boolean | null } | null
    /** 1.67.0: the repository's role in the project (a person's words), and its codegen command when set. */
    role?: string | null
    codegen?: string | null
  }[]
  /** Staff only (`withPeople`): names and roles. */
  members: { name: string; roles: string[] }[] | null
  /** Approval / review / verify tasks of the templates that apply, with the project role that does each. */
  approvals: { template: string; tasks: { title: string; role: string; type: string }[] }[]
  runners: { name: string; capabilities: string[]; paused: boolean; mode: string; lastSeenAt: Date | null }[] | null
  /** Current project-level knowledge titles (newest first), so a new note does not repeat one. */
  knowledge: { title: string; type: string; verified: boolean }[]
  /** The infrastructure summary (infra assets §5.1); null when none is recorded. */
  infra?: string | null
  warnings: string[]
}

const KNOWLEDGE_TITLES = 20
/** Runner capabilities that read or change a repository. */
const REPO_CAPABILITIES = ['analyze-repo', 'code-change']

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Loads the context of `projectId`. `templateKeys`: the templates whose approvers to list (a work item's own
 * template); every template a person may create work with when omitted. `withPeople`: include member names and
 * runner names (staff audiences only; never for a requester or a requester-visible thread).
 */
export async function loadProjectContext(
  db: Conn,
  projectId: string,
  opts: { templateKeys?: string[]; withPeople: boolean },
): Promise<ProjectContext | null> {
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId))
  if (!p || p.noAi) return null

  const [repoRows, memberRows, templateRows, knowledgeRows, runnerRows] = await Promise.all([
    db
      .select({
        path: projectRepos.pathWithNamespace,
        webUrl: projectRepos.webUrl,
        defaultBranch: projectRepos.defaultBranch,
        role: projectRepos.role,
        devProfile: projectRepos.devProfile,
        connectionName: codeHostConnections.name,
        connectionType: codeHostConnections.type,
        enabled: codeHostConnections.enabled,
        lastTestOk: codeHostConnections.lastTestOk,
      })
      .from(projectRepos)
      .leftJoin(codeHostConnections, eq(codeHostConnections.id, projectRepos.connectionId))
      .where(eq(projectRepos.projectId, projectId))
      .orderBy(asc(projectRepos.pathWithNamespace), asc(projectRepos.id)),
    db
      .select({ name: people.displayName, roles: projectMembers.roles })
      .from(projectMembers)
      .innerJoin(people, eq(people.id, projectMembers.personId))
      .where(eq(projectMembers.projectId, projectId))
      .orderBy(asc(people.displayName), asc(people.id)),
    // A work item's own workflow (archived or not), else the workflows the project offers (workflow customization §6.1).
    opts.templateKeys
      ? db
          .select({ key: workflowTemplates.key, definition: workflowTemplates.definition })
          .from(workflowTemplates)
          .where(inArray(workflowTemplates.key, opts.templateKeys.length ? opts.templateKeys : ['']))
          .orderBy(asc(workflowTemplates.key), desc(workflowTemplates.version))
      : liveWorkflows(db, projectId).then((ws) => ws.map((w) => ({ key: w.key, definition: w.def as unknown }))),
    db
      .select({ title: knowledgeEntries.title, type: knowledgeEntries.type, status: knowledgeEntries.status })
      .from(knowledgeEntries)
      .where(
        and(
          eq(knowledgeEntries.projectId, projectId),
          isNull(knowledgeEntries.workItemId),
          isNull(knowledgeEntries.supersededAt),
          inArray(knowledgeEntries.type, ['fact', 'document', 'decision']),
          notGitLabDraft(),
          sql`not ${knowledgeEntries.noAi}`,
          sql`not exists (select 1 from attachments a where a.id = ${knowledgeEntries.attachmentId} and a.no_ai)`,
        ),
      )
      .orderBy(desc(knowledgeEntries.createdAt), desc(knowledgeEntries.id))
      .limit(KNOWLEDGE_TITLES),
    // Runners that may take this project's AI tasks: not revoked, and the owner sees the project (an admin, or a
    // member), the same rule the claim queue applies.
    db
      .select({ name: runners.name, capabilities: runners.capabilities, paused: runners.paused, mode: runners.mode, lastSeenAt: runners.lastSeenAt })
      .from(runners)
      .innerJoin(people, eq(people.id, runners.ownerId))
      .where(
        and(
          isNull(runners.revokedAt),
          or(
            eq(people.isAdmin, true),
            sql`exists (select 1 from ${projectMembers} pm where pm.project_id = ${projectId} and pm.person_id = ${runners.ownerId})`,
          ),
        ),
      )
      .orderBy(asc(runners.name), asc(runners.id)),
  ])

  const seen = new Set<string>()
  const approvals: ProjectContext['approvals'] = []
  for (const t of templateRows) {
    if (seen.has(t.key) || isExtensionOnlyTemplate(t.key)) continue
    seen.add(t.key)
    const def = t.definition as WorkflowTemplateDef
    const tasks = def.steps.flatMap((s) =>
      s.tasks
        .filter((x) => x.type === 'approval' || x.type === 'review' || x.key.startsWith('verify'))
        .map((x) => ({ title: x.title.en, role: x.role, type: x.type })),
    )
    if (tasks.length) approvals.push({ template: def.name.en, tasks })
  }

  const repos = repoRows.map((r) => ({
    path: r.path,
    webUrl: r.webUrl,
    host: hostOf(r.webUrl),
    defaultBranch: r.defaultBranch,
    connection: r.connectionName ? { name: r.connectionName, type: r.connectionType!, enabled: r.enabled!, lastTestOk: r.lastTestOk } : null,
    role: r.role ?? null,
    codegen: runnableDevProfile(r.devProfile)?.codegen ?? null,
  }))
  const repoRunners = runnerRows.filter((r) => r.capabilities.some((c) => REPO_CAPABILITIES.includes(c)))

  const warnings: string[] = []
  for (const r of repos) {
    if (!r.connection) warnings.push(`Repository ${r.path} has no code host connection.`)
    else if (!r.connection.enabled) warnings.push(`The code host connection "${r.connection.name}" (used by ${r.path}) is turned off.`)
    else if (r.connection.lastTestOk === false) warnings.push(`The code host connection "${r.connection.name}" (used by ${r.path}) failed its last test.`)
  }
  // Roles the workflow needs for approvals that nobody on the team holds: the PM decides who does them.
  const held = new Set(memberRows.flatMap((m) => m.roles))
  const unheld = [...new Set(approvals.flatMap((a) => a.tasks.map((t) => t.role)))].filter((r) => r !== 'REQUESTER' && !held.has(r))
  if (unheld.length) warnings.push(`No member holds the ${unheld.join(', ')} role${unheld.length > 1 ? 's' : ''} the workflow uses for approvals; a PM decides who does those steps.`)
  if (repos.length && !repoRunners.length) {
    warnings.push('No runner can work on this project\'s repositories yet, so AI steps that read or change code wait until an administrator sets one up.')
  } else if (repos.length && repoRunners.every((r) => r.paused)) {
    warnings.push('Every runner that can work on this project\'s repositories is paused.')
  }

  return {
    name: p.name,
    autonomy: p.autonomy,
    aiIntake: aiIntakeOn(p),
    triage: ProjectTriage.parse(p.triage ?? {}),
    repos,
    members: opts.withPeople ? memberRows.map((m) => ({ name: m.name, roles: m.roles })) : null,
    approvals,
    runners: opts.withPeople ? repoRunners : null,
    knowledge: knowledgeRows.map((k) => ({ title: k.title, type: k.type, verified: k.status === 'confirmed' })),
    infra: await infraSummary(db, projectId),
    warnings,
  }
}

const oneLine = (s: string) => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()

const MODE: Record<string, string> = {
  propose: 'propose (the AI proposes assignments and step changes; a person confirms each)',
  'auto-assign': 'auto (the AI assigns and advances work itself within guard rails)',
}

/** How knowledge is kept in Yoda: the same for every project, so the AI never asks for a format or a location. */
export const KNOWLEDGE_MODEL = [
  'Knowledge in Yoda: entries with a title and a Markdown body, one topic per entry.',
  'Types: fact, decision, document, progress (work notes), memory (an AI session\'s working notes).',
  'Scope: department-wide, project (the project\'s Knowledge page) or work item (shown on the work item page).',
  'AI-written entries are posted as unverified drafts; any project member (or an administrator) verifies an entry in Yoda, and a person\'s edit also verifies it. Unverified entries are labelled as such wherever they appear.',
  'Entries and files marked "do not send to AI" are never shown to the AI.',
]

/** The compact block for a prompt. Stored names and titles are flattened to one line each. */
export function renderProjectContext(c: ProjectContext): string {
  const autoIntake = c.aiIntake && (!c.triage.enabled || c.triage.autoAccept)
  const lines = [
    `Project "${oneLine(c.name)}" uses mode ${MODE[c.autonomy] ?? c.autonomy}. AI intake ${autoIntake ? 'on (eligible requests may start automatically)' : 'off'}.`,
  ]
  if (c.triage.enabled) {
    lines.push('Request triage is on. Ordinary requests wait in the request inbox (คำขอ) for the PM to accept them.')
    if (c.triage.autoAccept) lines.push('PM and admin confirmations can start work immediately.')
    lines.push(c.triage.incidentsAtOnce ? 'Confirmed incidents can start immediately and notify PMs.' : 'Incidents also wait in the inbox.')
  }
  if (c.repos.length) {
    lines.push(`Linked repositories (${c.repos.length}):`)
    for (const r of c.repos) {
      const conn = r.connection
        ? `connection "${oneLine(r.connection.name)}" (${r.connection.type}${!r.connection.enabled ? ', turned off' : r.connection.lastTestOk === false ? ', last test failed' : ''})`
        : 'no connection'
      lines.push(`- ${oneLine(r.path)}: ${r.webUrl}, host ${r.host ?? '?'}, default branch ${r.defaultBranch ?? 'none (empty repository)'}, ${conn}`)
      if (r.role) lines.push(`  Role: ${oneLine(r.role)}`)
      if (r.codegen) lines.push(`  Codegen (from another repository's contract): \`${oneLine(r.codegen)}\``)
    }
    if (c.repos.length > 1) {
      lines.push('A change may span several of these repositories: each one it needs gets its own merge request, in dependency order (a repository that consumes another\'s contract, such as GraphQL types generated from a backend schema, comes after it).')
    }
  } else {
    lines.push('No repositories are linked to this project.')
  }
  if (c.runners) {
    const usable = c.runners.filter((r) => !r.paused)
    lines.push(
      usable.length
        ? `Runners that can read and change these repositories: ${usable.map((r) => `${oneLine(r.name)} (${r.capabilities.join(', ')}; ${r.mode})`).join('; ')}. Runner access to the code is set up by administrators.`
        : 'No runner can work on this project\'s repositories right now (an administrator sets runners up).',
    )
  }
  if (c.members) {
    lines.push(c.members.length ? `Members: ${c.members.map((m) => `${oneLine(m.name)} (${m.roles.join(', ')})`).join('; ')}.` : 'The project has no members yet.')
  }
  if (c.approvals.length) {
    lines.push('Who approves, reviews and verifies (by project role; REQUESTER is the person who asked):')
    for (const a of c.approvals) lines.push(`- ${oneLine(a.template)}: ${a.tasks.map((t) => `${oneLine(t.title)} → ${t.role}`).join('; ')}`)
  }
  lines.push(...KNOWLEDGE_MODEL)
  if (c.knowledge.length) {
    lines.push(`Existing project knowledge (newest first): ${c.knowledge.map((k) => `"${oneLine(k.title)}" (${k.type}${k.verified ? '' : ', unverified'})`).join('; ')}.`)
  } else {
    lines.push('The project has no knowledge entries yet.')
  }
  if (c.infra) lines.push(c.infra)
  if (c.warnings.length) {
    lines.push('Setup warnings (for an administrator; mention once if the request depends on it, never ask the person about access, tokens or tools):')
    for (const w of c.warnings) lines.push(`- ${w}`)
  }
  return lines.join('\n')
}

/** The block for one project, or null (unknown or "do not send to AI" project). */
export async function projectContextBlock(db: Conn, projectId: string, opts: { templateKeys?: string[]; withPeople: boolean }): Promise<string | null> {
  const c = await loadProjectContext(db, projectId, opts)
  return c ? renderProjectContext(c) : null
}

/**
 * How to treat what Yoda knows: shared by every prompt that may ask a person something. Keep in step with the
 * eval in test/project-context.test.ts (the owner's "write knowledge from the repos" case).
 */
export const LOOKUP_FIRST_RULES = [
  'Look things up before asking. The project context and your tools already answer: which repositories are linked (address, host, owner group, default branch, connection), who is on the team and their roles, who approves, reviews and verifies (the workflow), how knowledge is stored, typed and verified in Yoda, the project mode, and which runners can read the code. Never ask the person for any of these.',
  'That includes the history of the work: earlier issues and merge requests (their numbers, branches and what they changed, e.g. an earlier change to the same page or feature), earlier work items, decisions and knowledge entries. Search for them with your tools (work items, knowledge, repository and merge-request search) and cite what you find; never list them as open questions or ask the team for them.',
  'Ask only what Yoda cannot know: the person\'s intent, business rules, priorities between options, or facts that exist only in their head or documents they have not shared.',
  'Where a sensible default exists, state it as an assumption the person can change instead of asking: for example the level of detail (enough for a new team member to find their way), the deadline (none unless the urgency says otherwise), the output (knowledge entries in Yoda, one topic each, posted unverified for the team to verify), and the scope (all linked repositories).',
  'Never ask about access, tokens, permissions, credentials, which tool or runner reads the code, or other setup: that is an administrator\'s concern. If the context shows a setup warning that blocks the work, mention it once as a note for an administrator.',
]
