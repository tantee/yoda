import type { ActionCard, Me } from '@yoda/shared'
import { tool, type ToolSet } from 'ai'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import type { Db, Tx } from '../db/client.js'
import { conversations, projectRepos, projects } from '../db/schema.js'
import { createProposal } from '../proposals/service.js'
import { canSeeProject } from '../work/queries.js'
import { ToolRefusal, type PendingAction } from './tools.js'

/**
 * Which project a chat message is about (project resolution), for the person's own conversations: staff and
 * requesters alike. The secretary matches the person's words against every active project's name, aliases and
 * linked repository paths: directory information only (names), never a project's data, which stays with its
 * members. A person who is not a member can still send a request into a project through the intake (it goes to
 * the PM per the workflow) without being added as a member. Several matches: the person picks with buttons; none:
 * the secretary asks, or offers to propose a new project (an administrator accepts it; nobody else creates one).
 */

type Conn = Db | Tx

export type DirectoryEntry = { id: string; name: string; aliases: string[]; repos: string[]; noAi: boolean }

/**
 * Every active project as directory entries: name, aliases, linked repository paths. Projects marked "do not send
 * to AI" are left out: the assistant never learns even their names or repositories.
 */
export async function projectDirectory(db: Conn): Promise<DirectoryEntry[]> {
  const rows = await db
    .select({ id: projects.id, name: projects.name, aliases: projects.aliases, noAi: projects.noAi })
    .from(projects)
    .where(and(eq(projects.status, 'active'), eq(projects.noAi, false)))
  if (!rows.length) return []
  const repos = await db
    .select({ projectId: projectRepos.projectId, path: projectRepos.pathWithNamespace })
    .from(projectRepos)
    .where(inArray(projectRepos.projectId, rows.map((r) => r.id)))
  const byProject = new Map<string, string[]>()
  for (const r of repos) byProject.set(r.projectId, [...(byProject.get(r.projectId) ?? []), r.path])
  return rows.map((r) => ({ ...r, repos: byProject.get(r.id) ?? [] }))
}

/** The shared space (งานส่วนกลาง) as find_project shows it; null when there is none or it is "do not send to AI". */
async function sharedSpaceEntry(db: Conn): Promise<{ projectId: string; name: string } | null> {
  const [p] = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.kind, 'shared'), eq(projects.status, 'active'), eq(projects.noAi, false)))
  return p ? { projectId: p.id, name: p.name } : null
}

/** A project a request may be filed in by anyone: active and not "do not send to AI". */
export async function requestableProject(db: Conn, projectId: string): Promise<{ id: string; name: string; autonomy: string; aiIntake: boolean | null } | null> {
  const [p] = await db
    .select({ id: projects.id, name: projects.name, autonomy: projects.autonomy, aiIntake: projects.aiIntake })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.status, 'active'), eq(projects.noAi, false)))
  return p ?? null
}

/** Lower case, letters / digits / Thai and `-_.` kept, everything else one space. */
export function normalise(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}\-_.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const ascii = (s: string) => /^[\x20-\x7e]+$/.test(s)

/** `needle` inside `hay` as a whole word (ASCII names), or anywhere (Thai has no spaces between words). */
function contains(hay: string, needle: string): boolean {
  if (needle.length < 2) return false
  if (!ascii(needle)) return needle.length >= 3 && hay.includes(needle)
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`, 'u').test(hay)
}

const STOP = new Set(['the', 'and', 'for', 'app', 'api', 'web', 'system', 'project', 'service', 'frontend', 'backend', 'portal', 'ระบบ', 'โครงการ'])

export type ProjectMatch = { entry: DirectoryEntry; score: number; matchedOn: 'name' | 'alias' | 'repository'; matched: string }

/**
 * Directory entries the words may name, best first (at most `limit`). A name or alias in the words scores above a
 * repository path; the words being (part of) a name scores lower; shared rare words score least.
 */
export function matchProjects(dir: DirectoryEntry[], words: string, limit = 5): ProjectMatch[] {
  const q = normalise(words)
  if (!q) return []
  const qTokens = new Set(q.split(' ').filter((t) => t.length >= 3 && !STOP.has(t)))
  const out: ProjectMatch[] = []
  for (const entry of dir) {
    let best: ProjectMatch | null = null
    const consider = (raw: string, matchedOn: ProjectMatch['matchedOn'], weight: number) => {
      const c = normalise(raw)
      if (!c) return
      let score = 0
      if (c === q) score = 100
      else if (contains(q, c)) score = 85
      else if (q.length >= 3 && contains(c, q)) score = 60
      else {
        const shared = c.split(' ').filter((t) => qTokens.has(t)).length
        if (shared) score = 30 + 10 * Math.min(shared, 3)
      }
      score -= weight
      if (score > 0 && (!best || score > best.score)) best = { entry, score, matchedOn, matched: raw }
    }
    consider(entry.name, 'name', 0)
    for (const a of entry.aliases) consider(a, 'alias', 0)
    for (const r of entry.repos) {
      consider(r, 'repository', 5)
      // The repository's own name (`group/his-backend` → `his-backend`) and its words.
      const tail = r.split('/').pop() ?? ''
      if (tail) consider(tail, 'repository', 10)
    }
    if (best) out.push(best)
  }
  return out.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name)).slice(0, limit)
}

/**
 * Whether `name` equals or closely matches any project's name or alias (every project, "do not send to AI" and
 * archived ones included), except `exceptId`; returns the matching name. Close: the same once case, spacing and
 * `-_.` are ignored ("HIS-Mobile" = "his mobile" = "HISMobile").
 */
export async function nameTaken(db: Conn, name: string, exceptId: string | null = null): Promise<string | null> {
  const compact = (s: string) => normalise(s).replace(/[\s\-_.]+/g, '')
  const want = compact(name)
  if (!want) return null
  const rows = await db.select({ id: projects.id, name: projects.name, aliases: projects.aliases }).from(projects)
  for (const r of rows) {
    if (r.id === exceptId) continue
    for (const n of [r.name, ...r.aliases]) {
      if (compact(n) === want) return n
    }
  }
  return null
}

/** The label of the "none of these" button. */
export const OTHER_PROJECT = { th: 'ไม่ใช่ทั้งหมดนี้', en: 'None of these' }

export type ProjectToolsCtx = {
  conversationId: string
  /** The person writes Thai: button labels in Thai. */
  thai: boolean
}

/** find_project, ask_project_choice, set_focus_project and propose_new_project for the person's own conversation. */
export function projectTools(db: Db, me: Me, pending: PendingAction[], ctx: ProjectToolsCtx): ToolSet {
  let asked = false
  let proposed = false
  return {
    find_project: tool({
      description:
        "Find which project (system) the person means, from the words they use: a system name, an alias or abbreviation, a repository name. Matches every active project (directory information only). Use it whenever a message is about a system and it is not clear which project; also for projects the person is not a member of. Then: one clear match, use it; several, ask_project_choice; none, ask the person (or offer propose_new_project if it is truly new).",
      inputSchema: z.object({ words: z.string().trim().min(1).max(300) }),
      execute: async ({ words }) => {
        const hits = matchProjects(await projectDirectory(db), words)
        const out = []
        for (const h of hits) {
          const member = me.isStaff && (await canSeeProject(db, me, h.entry.id))
          out.push({
            projectId: h.entry.id,
            name: h.entry.name,
            matchedOn: h.matchedOn,
            // Requesters never see repository paths.
            ...(me.isStaff || h.matchedOn !== 'repository' ? { matched: h.matched } : {}),
            confidence: h.score >= 80 ? 'high' : h.score >= 55 ? 'medium' : 'low',
            ...(me.isStaff ? { member } : {}),
          })
        }
        // The shared space (งานส่วนกลาง) takes work that belongs to no project; offered when nothing fits.
        const shared = await sharedSpaceEntry(db)
        const top = out.filter((m) => m.projectId !== shared?.projectId)
        return {
          matches: out,
          ...(shared ? { sharedSpace: shared } : {}),
          note: top.length
            ? 'Directory information only. A person who is not a member can still send a request to the project (intake); its data stays with its members. Never tell them to ask to be added as a member to send a request.'
            : shared
              ? `No project matched. Ask which project it is; if the work belongs to no project (a general task, data or a report, research, a document or meeting, an access request), offer the shared space "${shared.name}" (Shared work), or a new project if it is truly a new system.`
              : 'No project matched. Ask which project it is (or whether it is a new system).',
        }
      },
    }),

    ask_project_choice: tool({
      description:
        'Ask the person which project they mean, with one button per project (2 to 6, from find_project) and a "none of these" button. Each button sends the project name as their message. Write the question in your reply text. At most once per reply.',
      inputSchema: z.object({ projectIds: z.array(z.string().uuid()).min(2).max(6) }),
      execute: async ({ projectIds }) => {
        if (asked) throw new ToolRefusal('Only one choice per reply. Wait for the answer.')
        const rows = await db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(and(inArray(projects.id, projectIds), eq(projects.status, 'active'), eq(projects.noAi, false)))
        if (rows.length < 2) throw new ToolRefusal('Give at least two existing projects (from find_project).')
        asked = true
        const names = [...new Set(projectIds.flatMap((id) => rows.filter((r) => r.id === id).map((r) => r.name.slice(0, 80))))]
        const card: ActionCard = { type: 'choice', purpose: 'project', choices: [...names, ctx.thai ? OTHER_PROJECT.th : OTHER_PROJECT.en] }
        pending.push(async () => card)
        return { status: 'prepared', note: 'The buttons are attached to your reply. Ask the question in one short sentence; the person\'s next message is their answer.' }
      },
    }),

    set_focus_project: tool({
      description:
        'Remember the project this conversation is about (shown to the person; your next answers start from it). Use it once the project is clear. null clears it.',
      inputSchema: z.object({ projectId: z.string().uuid().nullable() }),
      execute: async ({ projectId }) => {
        if (projectId) {
          const [p] = await db
            .select({ id: projects.id, name: projects.name })
            .from(projects)
            .where(and(eq(projects.id, projectId), eq(projects.status, 'active'), eq(projects.noAi, false)))
          if (!p) throw new ToolRefusal('No such active project.')
        }
        pending.push(async (wctx) => {
          await wctx.tx
            .update(conversations)
            .set({ focusProjectId: projectId })
            .where(and(eq(conversations.id, ctx.conversationId), eq(conversations.ownerId, me.id)))
          return null
        })
        return { status: 'prepared', note: 'The focus project is saved with your reply.' }
      },
    }),

    propose_new_project: tool({
      description:
        'Propose a new project when the person asks about a system no project covers and they agree it should be one. Creates a proposal an administrator accepts (or declines); nothing is created until then. Ask the person first.',
      inputSchema: z.object({
        name: z.string().trim().min(2).max(200),
        description: z.string().trim().max(2000).default(''),
        why: z.string().trim().min(1).max(500),
      }),
      execute: async (input) => {
        if (proposed) throw new ToolRefusal('One new project proposal per reply.')
        const taken = matchProjects(await projectDirectory(db), input.name, 1)[0]
        if (taken && taken.score >= 85) throw new ToolRefusal(`A project with that name already exists: ${taken.entry.name}. Use it instead.`)
        // A "do not send to AI" project is not in the directory: its name is still taken, without naming it.
        if (await nameTaken(db, input.name)) throw new ToolRefusal('A project with that name already exists. Ask the person which project they mean.')
        proposed = true
        pending.push(async (wctx) => {
          const proposalId = await createProposal(wctx, {
            projectId: null,
            workItemId: null,
            kind: 'create_project',
            summary: input.name,
            reason: input.why,
            payload: { name: input.name, description: input.description },
            onBehalfOf: me.id,
          })
          return { type: 'proposal', proposalId }
        })
        return { status: 'prepared', note: 'A new project proposal card is attached to your reply; an administrator decides it.' }
      },
    }),
  }
}

/** For the system prompt of the person's own conversation. */
export const PROJECT_RULES = [
  '',
  'Projects: when a message is about a system or project and it is not certain which one (it is not the focus project and not one of their projects by name), call find_project with the words the person used (system name, abbreviation, repository name). One clear match: use it (intake_update projectId for a request; set_focus_project once it is clear). Several: ask_project_choice. None: ask which project or system it is; if it is truly a new system, offer to propose a new project (propose_new_project, after they agree).',
  'The shared space "งานส่วนกลาง" (Shared work; find_project returns it as sharedSpace) takes work that belongs to no project: a general task, data or a report, research, a document or meeting, an access request. When no project fits, offer it next to "a new project" (in Thai: "งานส่วนกลาง"); with the person\'s agreement start the intake there (intake_update projectId). Never put work of a known system there. Code changes need a project with its repository: for those, find the project or offer a new one.',
  'A person who is not a member of a project can still send a request to it: start the intake with that project; it goes to the project\'s PM. Never tell anyone they must be added as a member to make a request. A project\'s data (status, knowledge, code) stays with its members: if a non-member asks for it, say so in one sentence and offer to send a request instead.',
]
