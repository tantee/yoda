import {
  compareVersions,
  DEFAULT_CONTRACT_GLOBS,
  SURFACE_FILE_READS_PER_DAY,
  SURFACE_FILE_READS_PER_MINUTE,
  SURFACE_FILES_PER_REPO,
  SURFACE_RELEASES,
  SURFACE_RUNNER_FILE_BYTES,
  SURFACE_RUNNER_FILES,
  SURFACE_RUNNER_TOTAL_BYTES,
  type Me,
  type PublishedSurface,
  type RelationKind,
  type SurfaceContractFile,
  type SurfaceContractRepo,
  type SurfaceFile,
  type SurfaceKnowledge,
  type SurfaceRelease,
} from '@yoda/shared'
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { HttpError, notFound } from '../auth/plugin.js'
import { hostForRepo, repoRef, type CodeHostDeps } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { chatRepoReads, knowledgeEntries, people, projectMembers, projectRelations, projectRepos, projects, projectSurfaces, releases } from '../db/schema.js'
import { maskSecrets, secretLikePath } from '../secretary/repo-tools.js'
import { canSeeProject } from '../work/queries.js'
import { publishedPackages } from './service.js'

/**
 * Work across projects phase C (docs/design/2026-12-19-cross-project.md §7.2, §7.3, §8.3; 1.112.0): reading another
 * project's published surface (ส่วนที่เปิดให้โครงการอื่น). People see it on the page (any staff member who may see the
 * project in the directory); A's AI reads it through `project_surface`, and A's runners get its contract files in the
 * pack. What is read:
 *
 * - its published packages and API kinds, release notes of released versions (never planned ones);
 * - contract files (GraphQL, OpenAPI, proto, type declarations, README) by the surface's globs, at the repository's
 *   latest release tag, else its default branch; secret-looking files never, secrets in content masked (the chat
 *   repository tools' rules). A's AI and runners only with an `active` relation (D7);
 * - knowledge entries B shared: `department` with all staff, `related` with the projects of an active relation (and
 *   B's members); "do not send to AI" entries never to an AI.
 *
 * A "do not send to AI" B is shown to people but never to A's AI or runners (§7.3). Every file read is audited
 * (`chat_repo_reads`, with the project it was read for; never the content).
 */

type Conn = Db | Tx
export type SurfaceDeps = Pick<CodeHostDeps, 'db' | 'config' | 'gitlab' | 'settings' | 'outbound' | 'githubApiUrl'>

/** A refusal the person and the model may read. */
export class SurfaceRefusal extends Error {}

export const SURFACE_NO_AI = 'This project does not allow its content to be sent to AI ("do not send to AI"), so I cannot read its published surface. Its people can still be asked (ask_project), and its page shows the surface to people.'

/* ---------- globs ---------- */

/**
 * A contract glob as a regular expression: `**` any folders, `*` and `?` within a name, `{a,b}` alternatives. Linear:
 * no nested quantifiers (a PM writes the globs; paths are short).
 */
export function globRegex(glob: string): RegExp {
  let re = ''
  let i = 0
  let inAlt = false
  while (i < glob.length) {
    const c = glob[i]!
    if (c === '*' && glob[i + 1] === '*') {
      i += 2
      if (glob[i] === '/') {
        i++
        re += '(?:[^/]+/)*'
      } else re += '.*'
      continue
    }
    if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '{' && !inAlt) {
      inAlt = true
      re += '(?:'
    } else if (c === '}' && inAlt) {
      inAlt = false
      re += ')'
    } else if (c === ',' && inAlt) re += '|'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
    i++
  }
  if (inAlt) re += ')'
  return new RegExp(`^${re}$`, 'i')
}

function globsFor(contractGlobs: { repoId: string; globs: string[] }[], repoId: string): RegExp[] {
  const own = contractGlobs.find((g) => g.repoId === repoId)?.globs
  return (own?.length ? own : [...DEFAULT_CONTRACT_GLOBS]).map(globRegex)
}

/** Is `path` a contract file of the repository: matched by its globs, and never a secret-looking file. */
export function isContractPath(globs: RegExp[], path: string): boolean {
  const p = path.replace(/^\/+/, '')
  if (!p || p.includes('..') || secretLikePath(p)) return false
  return globs.some((g) => g.test(p))
}

function kindOf(path: string): SurfaceContractFile['kind'] {
  const l = path.toLowerCase()
  if (/\.(graphqls?|gql)$/.test(l) || l.endsWith('schema.json')) return 'graphql'
  if (/(^|\/)(openapi|swagger)\.(ya?ml|json)$/.test(l)) return 'openapi'
  if (l.endsWith('.proto')) return 'proto'
  if (l.endsWith('.d.ts')) return 'types'
  if (/(^|\/)readme(\.md)?$/.test(l)) return 'readme'
  return 'other'
}

/**
 * Free text (a README, or a file only the PM's own globs name) reaches an AI or a runner only when B's PM listed the
 * repository's contract files themselves (review M3): by default anyone who pushes to B's branch writes it, and it is
 * where instructions aimed at another team's AI would hide. Schemas, OpenAPI, proto and type declarations always do.
 */
export function forMachines(contractGlobs: { repoId: string; globs: string[] }[], repoId: string, path: string): boolean {
  const kind = kindOf(path)
  if (kind !== 'readme' && kind !== 'other') return true
  return !!contractGlobs.find((g) => g.repoId === repoId)?.globs.length
}

const machineList = (repos: SurfaceContractRepo[], contractGlobs: { repoId: string; globs: string[] }[]): SurfaceContractRepo[] =>
  repos.map((r) => ({ ...r, files: r.files.filter((f) => forMachines(contractGlobs, r.repoId, f.path)) })).filter((r) => r.files.length || r.ref)

/* ---------- who reads ---------- */

type ProjectRow = { id: string; name: string; description: string; noAi: boolean; status: string; kind: string }

/** B as the reader may see it in the directory (listed, or unlisted and a member, or an admin); else 404. */
async function providerFor(db: Conn, me: Me, projectId: string): Promise<ProjectRow & { unlisted: boolean; contractGlobs: { repoId: string; globs: string[] }[] }> {
  if (!me.isStaff) throw notFound()
  const [p] = await db
    .select({ id: projects.id, name: projects.name, description: projects.description, noAi: projects.noAi, status: projects.status, kind: projects.kind })
    .from(projects)
    .where(eq(projects.id, projectId))
  if (!p || p.status !== 'active' || p.kind !== 'project') throw notFound()
  const [s] = await db.select({ unlisted: projectSurfaces.unlisted, contractGlobs: projectSurfaces.contractGlobs }).from(projectSurfaces).where(eq(projectSurfaces.projectId, projectId))
  if (s?.unlisted && !me.isAdmin && !(await canSeeProject(db, me, projectId))) throw notFound()
  return { ...p, unlisted: s?.unlisted ?? false, contractGlobs: s?.contractGlobs ?? [] }
}

export type LiveRelation = { id: string; kind: RelationKind; otherId: string; otherName: string; direction: 'uses' | 'usedBy' | 'related' }

/** Active relations between B and the projects in `fromIds` (or every project `me` is a member of). */
export async function liveRelations(db: Conn, providerId: string, fromIds: string[]): Promise<LiveRelation[]> {
  if (!fromIds.length) return []
  const rows = await db
    .select({ id: projectRelations.id, kind: projectRelations.kind, consumer: projectRelations.consumerProjectId, provider: projectRelations.providerProjectId })
    .from(projectRelations)
    .where(
      and(
        eq(projectRelations.state, 'active'),
        or(
          and(eq(projectRelations.providerProjectId, providerId), inArray(projectRelations.consumerProjectId, fromIds)),
          and(eq(projectRelations.consumerProjectId, providerId), inArray(projectRelations.providerProjectId, fromIds)),
        ),
      ),
    )
  if (!rows.length) return []
  const others = rows.map((r) => (r.consumer === providerId ? r.provider : r.consumer))
  const names = new Map((await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, others))).map((p) => [p.id, p.name]))
  return rows.map((r) => {
    const otherId = r.consumer === providerId ? r.provider : r.consumer
    // The reader's project uses B (B is the provider), B uses it, or they are only related.
    const direction = r.kind === 'related' ? 'related' : r.provider === providerId ? 'uses' : 'usedBy'
    return { id: r.id, kind: r.kind as RelationKind, otherId, otherName: names.get(otherId) ?? '', direction }
  })
}

/** The active ordinary projects `me` is a member of (the projects they read or ask from). */
export async function myProjects(db: Conn, me: Me): Promise<{ id: string; name: string; noAi: boolean }[]> {
  return db
    .select({ id: projects.id, name: projects.name, noAi: projects.noAi })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(eq(projectMembers.personId, me.id), eq(projects.status, 'active'), eq(projects.kind, 'project')))
    .orderBy(projects.name)
}

/* ---------- the parts ---------- */

/** Released versions of B, newest first, with notes in the reader's language (Thai first; English for the AI). */
async function releaseNotes(db: Conn, projectId: string, lang: 'th' | 'en'): Promise<SurfaceRelease[]> {
  const rows = await db
    .select({ version: releases.version, releasedAt: releases.releasedAt, th: releases.changelogTh, en: releases.changelogEn })
    .from(releases)
    .where(and(eq(releases.projectId, projectId), eq(releases.state, 'released')))
    .orderBy(desc(releases.releasedAt))
    .limit(SURFACE_RELEASES * 3)
  return rows
    .sort((a, b) => compareVersions(b.version, a.version))
    .slice(0, SURFACE_RELEASES)
    .map((r) => ({ version: r.version, releasedAt: r.releasedAt?.toISOString() ?? null, notes: (lang === 'en' ? r.en || r.th : r.th || r.en).slice(0, 8000) }))
}

/** Each repository's ref for contract files: the tag of B's latest release that tagged it, else its default branch. */
async function contractRefs(db: Conn, projectId: string): Promise<Map<string, { ref: string | null; refKind: 'tag' | 'branch' }>> {
  const repos = await db.select({ id: projectRepos.id, defaultBranch: projectRepos.defaultBranch }).from(projectRepos).where(eq(projectRepos.projectId, projectId))
  const released = await db
    .select({ version: releases.version, tags: releases.tags })
    .from(releases)
    .where(and(eq(releases.projectId, projectId), eq(releases.state, 'released')))
  released.sort((a, b) => compareVersions(b.version, a.version))
  const out = new Map<string, { ref: string | null; refKind: 'tag' | 'branch' }>()
  for (const r of repos) {
    const tag = released.flatMap((x) => x.tags).find((t) => t.repoId === r.id && t.tag)?.tag ?? null
    out.set(r.id, tag ? { ref: tag, refKind: 'tag' } : { ref: r.defaultBranch, refKind: 'branch' })
  }
  return out
}

/** B's contract files per repository, from what the last look at its repositories found (by the surface's globs). */
async function contractList(db: Conn, projectId: string, contractGlobs: { repoId: string; globs: string[] }[]): Promise<SurfaceContractRepo[]> {
  const [s] = await db.select({ detected: projectSurfaces.detected }).from(projectSurfaces).where(eq(projectSurfaces.projectId, projectId))
  const refs = await contractRefs(db, projectId)
  const repos = await db.select({ id: projectRepos.id, path: projectRepos.pathWithNamespace }).from(projectRepos).where(eq(projectRepos.projectId, projectId))
  const detected = new Map((s?.detected ?? []).map((d) => [d.repoId, d]))
  const out: SurfaceContractRepo[] = []
  for (const r of repos) {
    const d = detected.get(r.id)
    const globs = globsFor(contractGlobs, r.id)
    const files = (d?.files ?? []).filter((p) => isContractPath(globs, p))
    const ref = refs.get(r.id) ?? { ref: null, refKind: 'branch' as const }
    out.push({
      repoId: r.id,
      repoPath: r.path,
      ref: ref.ref,
      refKind: ref.refKind,
      files: [...new Set(files)].sort().slice(0, SURFACE_FILES_PER_REPO).map((path) => ({ path, kind: kindOf(path) })),
      partial: !d || !!d.problem || files.length > SURFACE_FILES_PER_REPO,
    })
  }
  return out.filter((r) => r.files.length || r.ref)
}

/**
 * Knowledge B shared that the reader may read: `department` for all staff; `related` for B's members, admins and the
 * projects of an active relation (`related`: whether there is one). Confirmed, current entries only. `forAi`: never a
 * "do not send to AI" entry.
 */
async function sharedKnowledge(db: Conn, projectId: string, v: { related: boolean; forAi: boolean; limit?: number }): Promise<SurfaceKnowledge[]> {
  const rows = await db
    .select({ id: knowledgeEntries.id, title: knowledgeEntries.title, type: knowledgeEntries.type, body: knowledgeEntries.body, share: knowledgeEntries.share, createdAt: knowledgeEntries.createdAt })
    .from(knowledgeEntries)
    .where(
      and(
        eq(knowledgeEntries.projectId, projectId),
        eq(knowledgeEntries.scope, 'project'),
        isNull(knowledgeEntries.supersededAt),
        eq(knowledgeEntries.status, 'confirmed'),
        v.related ? ne(knowledgeEntries.share, 'none') : eq(knowledgeEntries.share, 'department'),
        v.forAi ? eq(knowledgeEntries.noAi, false) : undefined,
        v.forAi ? sql`not exists (select 1 from attachments a where a.id = ${knowledgeEntries.attachmentId} and a.no_ai)` : undefined,
      ),
    )
    .orderBy(desc(knowledgeEntries.createdAt))
    .limit(v.limit ?? 50)
  return rows.map((r) => ({ id: r.id, title: r.title, type: r.type, body: r.body.slice(0, 20_000), share: r.share as SurfaceKnowledge['share'], updatedAt: r.createdAt.toISOString() }))
}

/* ---------- people: the page ---------- */

/** `GET /projects/:id/published`: B's published surface for a person (§7.2: A's people). */
export async function publishedSurface(db: Conn, me: Me, projectId: string): Promise<PublishedSurface> {
  const p = await providerFor(db, me, projectId)
  const mine = await myProjects(db, me)
  const member = mine.some((m) => m.id === projectId)
  const relations = await liveRelations(
    db,
    projectId,
    mine.filter((m) => m.id !== projectId).map((m) => m.id),
  )
  const [s] = await db.select().from(projectSurfaces).where(eq(projectSurfaces.projectId, projectId))
  const contactIds = s?.defaultContacts ?? []
  const contacts = contactIds.length ? await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, contactIds)) : []
  return {
    project: { id: p.id, name: p.name, description: p.description },
    noAi: p.noAi,
    member,
    relations: relations.map((r) => ({ id: r.id, kind: r.kind, project: { id: r.otherId, name: r.otherName }, direction: r.direction })),
    packages: publishedPackages(s ?? null).map((x) => ({ ecosystem: x.ecosystem, name: x.name, version: x.version })),
    apiKinds: [...new Set((s?.detected ?? []).flatMap((r) => r.apiKinds))].sort(),
    contracts: await contractList(db, projectId, p.contractGlobs),
    releases: await releaseNotes(db, projectId, 'th'),
    knowledge: await sharedKnowledge(db, projectId, { related: member || me.isAdmin || relations.length > 0, forAi: false }),
    contacts: contacts.map((c) => ({ id: c.id, name: c.name })),
    askFrom: mine.filter((m) => m.id !== projectId).map((m) => ({ id: m.id, name: m.name })),
  }
}

/* ---------- reading one contract file ---------- */

async function audit(db: Conn, row: { personId: string | null; projectId: string; readerProjectId: string | null; repoId: string | null; tool: string; path: string; bytes?: number; outcome: string; redactions?: number; conversationId?: string | null; reserved?: string }): Promise<void> {
  try {
    // A read that reserved its row (a person's surface read, counted toward the limit before it ran) fills it in.
    if (row.reserved) {
      await db
        .update(chatRepoReads)
        .set({ repoId: row.repoId, path: row.path, bytes: row.bytes ?? 0, outcome: row.outcome, redactions: row.redactions ?? 0 })
        .where(eq(chatRepoReads.id, row.reserved))
      return
    }
    await db.insert(chatRepoReads).values({
      personId: row.personId,
      projectId: row.projectId,
      readerProjectId: row.readerProjectId,
      repoId: row.repoId,
      conversationId: row.conversationId ?? null,
      tool: row.tool,
      path: row.path,
      bytes: row.bytes ?? 0,
      outcome: row.outcome,
      redactions: row.redactions ?? 0,
    })
  } catch (err) {
    console.warn(`surface read audit failed: ${(err as Error).name}`)
  }
}

/**
 * One contract file of B at its surface ref, secrets masked; refused unless the path matches B's contract globs and is
 * not secret-looking. `maxBytes` caps what is read from the host.
 */
async function readContract(
  deps: SurfaceDeps,
  p: { id: string; contractGlobs: { repoId: string; globs: string[] }[] },
  repoId: string,
  path: string,
  who: { personId: string | null; readerProjectId: string | null; tool: string; conversationId?: string | null; reserved?: string },
  maxBytes = 256 * 1024,
): Promise<SurfaceFile> {
  const file = path.trim().replace(/^\/+/, '')
  const [repo] = await deps.db.select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, p.id)))
  if (!repo) throw new SurfaceRefusal('No such repository in that project.')
  const base = { ...who, projectId: p.id, repoId: repo.id, path: file.slice(0, 400) }
  if (!isContractPath(globsFor(p.contractGlobs, repo.id), file)) {
    await audit(deps.db, { ...base, outcome: 'refused' })
    throw new SurfaceRefusal('That file is not part of what the project publishes (its contract files), so it cannot be read from here.')
  }
  const ref = (await contractRefs(deps.db, p.id)).get(repo.id)?.ref ?? null
  if (!ref) throw new SurfaceRefusal('The repository is empty (no default branch).')
  const host = await hostForRepo({ ...deps, gitlab: deps.gitlab ?? null }, repo)
  if (!host) throw new SurfaceRefusal('The connection to that repository is not set up, so it cannot be read now.')
  let text: string
  try {
    text = await host.readFile(repoRef(repo), file, ref, maxBytes + 1)
  } catch (err) {
    if (err instanceof HostError) {
      await audit(deps.db, { ...base, outcome: err.code === 'not_found' ? 'not_found' : 'failed' })
      if (err.code === 'not_found') throw new SurfaceRefusal('That file is not in the repository at the published version.')
      if (err.code === 'bad_request') throw new SurfaceRefusal('The repository host refused that file (it may be too large).')
      throw new SurfaceRefusal('The repository host could not be reached; try again later.')
    }
    throw err
  }
  if (text.includes('\u0000')) {
    await audit(deps.db, { ...base, outcome: 'refused' })
    throw new SurfaceRefusal('That is a binary file; it cannot be read as text.')
  }
  const truncated = text.length > maxBytes
  const masked = maskSecrets(truncated ? text.slice(0, maxBytes) : text)
  await audit(deps.db, { ...base, bytes: Buffer.byteLength(masked.text), outcome: 'ok', redactions: masked.redactions })
  return { repoPath: repo.pathWithNamespace, path: file, ref, content: masked.text, truncated, masked: masked.redactions }
}

/** `GET /projects/:id/published/file`: a person reads one of B's contract files (rendered on the surface page). */
export async function surfaceFile(deps: SurfaceDeps, me: Me, projectId: string, repoId: string, path: string): Promise<SurfaceFile> {
  const p = await providerFor(deps.db, me, projectId)
  // Every read is a call on B's code host connection (review L1): a person reads at most so many a minute and a day.
  // The count and the read's own audit row are taken under one lock per person (re-review nit of PR #222), so parallel
  // requests never pass the limit; the row is filled in when the read ends.
  const reserved = await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`surface_file:${me.id}`}))`)
    const [counts] = await tx
      .select({
        minute: sql<number>`count(*) filter (where ${chatRepoReads.createdAt} > now() - interval '1 minute')::int`,
        day: sql<number>`count(*)::int`,
      })
      .from(chatRepoReads)
      .where(and(eq(chatRepoReads.personId, me.id), eq(chatRepoReads.tool, 'surface_file'), sql`${chatRepoReads.createdAt} > now() - interval '1 day'`))
    if ((counts?.minute ?? 0) >= SURFACE_FILE_READS_PER_MINUTE || (counts?.day ?? 0) >= SURFACE_FILE_READS_PER_DAY) return null
    const [row] = await tx
      .insert(chatRepoReads)
      .values({ personId: me.id, projectId: p.id, readerProjectId: null, tool: 'surface_file', path: path.trim().slice(0, 400), outcome: 'reserved' })
      .returning({ id: chatRepoReads.id })
    return row!.id
  })
  if (!reserved) throw new HttpError(429, { error: 'rate_limited', reason: 'surface_reads' })
  try {
    return await readContract(deps, p, repoId, path, { personId: me.id, readerProjectId: null, tool: 'surface_file', reserved })
  } catch (err) {
    if (err instanceof SurfaceRefusal) throw new HttpError(422, { error: 'invalid_state', reason: 'surface_refused', detail: err.message })
    throw err
  }
}

/* ---------- the AI ---------- */

/**
 * B's surface for A's AI (`project_surface`, §7.2 the AI column). `from`: the projects it reads for (the thread's
 * project, or every project of the person). Refused for a "do not send to AI" B; contract files and `related`
 * knowledge need an active relation with one of `from`; no "do not send to AI" entry.
 */
export async function surfaceForAi(db: Conn, me: Me, projectId: string, from: string[]): Promise<{ provider: ProjectRow; relations: LiveRelation[]; surface: Omit<PublishedSurface, 'askFrom' | 'contacts' | 'member'> & { contacts: string[] } }> {
  const p = await providerFor(db, me, projectId)
  if (p.noAi) throw new SurfaceRefusal(SURFACE_NO_AI)
  const relations = await liveRelations(
    db,
    projectId,
    from.filter((id) => id !== projectId),
  )
  const member = from.includes(projectId)
  const [s] = await db.select().from(projectSurfaces).where(eq(projectSurfaces.projectId, projectId))
  const contactIds = s?.defaultContacts ?? []
  const contacts = contactIds.length ? await db.select({ name: people.displayName }).from(people).where(inArray(people.id, contactIds)) : []
  return {
    provider: p,
    relations,
    surface: {
      project: { id: p.id, name: p.name, description: p.description },
      noAi: false,
      relations: relations.map((r) => ({ id: r.id, kind: r.kind, project: { id: r.otherId, name: r.otherName }, direction: r.direction })),
      packages: publishedPackages(s ?? null).map((x) => ({ ecosystem: x.ecosystem, name: x.name, version: x.version })),
      apiKinds: [...new Set((s?.detected ?? []).flatMap((r) => r.apiKinds))].sort(),
      contracts: relations.length || member ? machineList(await contractList(db, projectId, p.contractGlobs), p.contractGlobs) : [],
      releases: await releaseNotes(db, projectId, 'en'),
      knowledge: await sharedKnowledge(db, projectId, { related: relations.length > 0 || member, forAi: true, limit: 30 }),
      contacts: contacts.map((c) => c.name),
    },
  }
}

/** One contract file for A's AI: needs an active relation with one of `from` (D7); B never "do not send to AI". */
export async function surfaceFileForAi(
  deps: SurfaceDeps,
  me: Me,
  projectId: string,
  from: string[],
  v: { repo?: string; path: string; conversationId: string | null },
): Promise<SurfaceFile & { readFor: string | null }> {
  const p = await providerFor(deps.db, me, projectId)
  if (p.noAi) throw new SurfaceRefusal(SURFACE_NO_AI)
  const relations = await liveRelations(
    deps.db,
    projectId,
    from.filter((id) => id !== projectId),
  )
  if (!relations.length) {
    throw new SurfaceRefusal('Contract files of another project are open to the AI only with an active relation (ความเชื่อมโยง) between the projects. A PM links them on the relations tab; until then the person can read them on the project page.')
  }
  const repos = await deps.db.select({ id: projectRepos.id, path: projectRepos.pathWithNamespace }).from(projectRepos).where(eq(projectRepos.projectId, projectId))
  const asked = v.repo?.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
  const repo = asked ? repos.find((r) => r.path.toLowerCase() === asked || r.path.toLowerCase().split('/').pop() === asked.split('/').pop()) : repos.length === 1 ? repos[0] : undefined
  if (!repo) throw new SurfaceRefusal(repos.length ? `Say which repository: ${repos.map((r) => r.path).join(', ')}.` : 'That project has no linked repository.')
  if (!forMachines(p.contractGlobs, repo.id, v.path.trim().replace(/^\/+/, ''))) {
    throw new SurfaceRefusal('That file is free text the project did not list for other teams\' assistants (only its schemas and API definitions are). The person can read it on the project page.')
  }
  return {
    ...(await readContract(deps, p, repo.id, v.path, { personId: me.id, readerProjectId: relations[0]!.otherId, tool: 'project_surface', conversationId: v.conversationId }, 64 * 1024)),
    readFor: relations[0]!.otherName,
  }
}

/* ---------- runners (§7.1: the contract checkout) ---------- */

export type RunnerContracts = {
  projectId: string
  projectName: string
  relation: RelationKind
  repos: { repoPath: string; ref: string; files: { path: string; content: string }[]; missing: string[] }[]
}

/**
 * The contract files of every project A's work uses (an active `uses_library` or `calls_api` relation, A the
 * consumer), read through B's code host connection for A's runner (§7.1, D7). Never a "do not send to AI" B (nor for a
 * "do not send to AI" A, whose work no runner AI takes). Bounded: files, bytes a file and bytes in all; a file that
 * cannot be read is named as missing. Audited per file, with A as the reader.
 */
export async function contractsForRunner(deps: SurfaceDeps, consumerProjectId: string, opts: { signal?: AbortSignal; deadlineMs?: number } = {}): Promise<RunnerContracts[]> {
  const db = deps.db
  const rels = await db
    .select({ provider: projectRelations.providerProjectId, kind: projectRelations.kind })
    .from(projectRelations)
    .innerJoin(projects, eq(projects.id, projectRelations.providerProjectId))
    .where(
      and(
        eq(projectRelations.consumerProjectId, consumerProjectId),
        eq(projectRelations.state, 'active'),
        inArray(projectRelations.kind, ['uses_library', 'calls_api']),
        eq(projects.noAi, false),
        eq(projects.status, 'active'),
      ),
    )
  if (!rels.length) return []
  const deadline = Date.now() + (opts.deadlineMs ?? 20_000)
  let files = 0
  let bytes = 0
  const out: RunnerContracts[] = []
  for (const r of rels) {
    const [p] = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.id, r.provider))
    const [s] = await db.select({ contractGlobs: projectSurfaces.contractGlobs }).from(projectSurfaces).where(eq(projectSurfaces.projectId, r.provider))
    if (!p) continue
    const provider = { id: p.id, contractGlobs: s?.contractGlobs ?? [] }
    const list = machineList(await contractList(db, p.id, provider.contractGlobs), provider.contractGlobs)
    const repos: RunnerContracts['repos'] = []
    for (const repo of list) {
      if (!repo.ref) continue
      const got: { path: string; content: string }[] = []
      const missing: string[] = []
      for (const f of repo.files) {
        if (files >= SURFACE_RUNNER_FILES || bytes >= SURFACE_RUNNER_TOTAL_BYTES || Date.now() > deadline || opts.signal?.aborted) {
          missing.push(f.path)
          continue
        }
        try {
          const read = await readContract(deps, provider, repo.repoId, f.path, { personId: null, readerProjectId: consumerProjectId, tool: 'surface_runner' }, Math.min(SURFACE_RUNNER_FILE_BYTES, SURFACE_RUNNER_TOTAL_BYTES - bytes))
          if (read.truncated) {
            missing.push(f.path)
            continue
          }
          files++
          bytes += read.content.length
          got.push({ path: f.path, content: read.content })
        } catch (err) {
          if (!(err instanceof SurfaceRefusal)) console.warn(`runner contract read failed: ${(err as Error).name}`)
          missing.push(f.path)
        }
      }
      if (got.length || missing.length) repos.push({ repoPath: repo.repoPath, ref: repo.ref, files: got, missing })
    }
    if (repos.length) out.push({ projectId: p.id, projectName: p.name, relation: r.kind as RelationKind, repos })
  }
  return out
}
