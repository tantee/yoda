import {
  BASELINE_LIMITS,
  BuiltinHook,
  BUILTIN_HOOKS,
  isReadOnlyContent,
  sanitizeMarkdown,
  sanitizeFile,
  FrontmatterError,
  sanitizePluginJson,
  droppedPluginPath,
  screenText,
  type BaselineFile,
  type BaselineGitImport,
  type BaselineItem,
  type BaselineItemInput,
  type BaselineItemPatch,
  type BaselineKind,
  type BaselineRevision,
  type BaselineScopeView,
  type BaselineSource,
  type Me,
} from '@yoda/shared'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentBaselineBlobs, agentBaselineItems, agentBaselineRevisions, agentBaselineScopes, people, projects, type BaselineSnapshot } from '../db/schema.js'
import { canManageProject } from '../projects/access.js'
import { fetchTree, marketplacePlugin, resolveCommit, sha256, SourceError, type FetchedFile, type SourceDeps } from './source.js'

/**
 * 1.83.0: the agent baseline's items, revisions and switches (docs/design/runner-agent-baseline.md, section 2).
 *
 * Who edits what (D3): an org admin edits the organisation's baseline and is the only one who adds skills, agents and
 * plugins fetched from GitHub or with scripts. A PM edits their project's instructions and text-only skills and
 * agents, and switches org items off for the project.
 */

type Conn = Db | Tx
type ItemRow = typeof agentBaselineItems.$inferSelect

const ORG_HOOK_DEFAULTS: Record<BuiltinHook, boolean> = { 'token-saver': true }

/** Who may edit a scope: an admin for the organisation; a PM (or an admin) for a project. */
export async function assertScopeEditor(db: Conn, me: Me, projectId: string | null): Promise<void> {
  if (!me.isStaff) throw forbidden()
  if (projectId === null) {
    if (!me.isAdmin) throw forbidden()
    return
  }
  const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
  if (!p) throw notFound()
  if (!(await canManageProject(db, me, projectId))) throw forbidden()
}

const scopeIs = (col: typeof agentBaselineItems.projectId | typeof agentBaselineRevisions.projectId | typeof agentBaselineScopes.projectId, projectId: string | null) =>
  projectId === null ? isNull(col) : eq(col, projectId)

/** Stores file contents by SHA-256 (once) and returns their records, sorted by path. */
export async function putBlobs(tx: Conn, files: FetchedFile[]): Promise<BaselineFile[]> {
  const out: BaselineFile[] = []
  for (const f of files) {
    const hash = sha256(f.content)
    await tx.insert(agentBaselineBlobs).values({ sha256: hash, content: f.content, size: f.content.length }).onConflictDoNothing()
    out.push({ path: f.path, sha256: hash, size: f.content.length })
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export async function readBlobs(db: Conn, hashes: string[]): Promise<Map<string, Buffer>> {
  const uniq = [...new Set(hashes)]
  if (!uniq.length) return new Map()
  const rows = await db.select({ sha256: agentBaselineBlobs.sha256, content: agentBaselineBlobs.content }).from(agentBaselineBlobs).where(inArray(agentBaselineBlobs.sha256, uniq))
  return new Map(rows.map((r) => [r.sha256, r.content]))
}

const iso = (d: Date) => d.toISOString()
const toItem = (r: ItemRow): BaselineItem => ({
  id: r.id,
  projectId: r.projectId,
  kind: r.kind as BaselineKind,
  name: r.name,
  description: r.description,
  enabled: r.enabled,
  source: r.source,
  files: r.files,
  disabledParts: r.disabledParts,
  keepLsp: r.keepLsp,
  hasScripts: r.hasScripts,
  version: r.version,
  updatedAt: iso(r.updatedAt),
  updatedBy: r.updatedBy,
})

// Security review of PR #164 (M2): a hook or monitor config is code even though it is JSON (they are dropped anyway).
const hasScripts = (files: { path: string }[]) => files.some((f) => !isReadOnlyContent(f.path) || /^(hooks|monitors)\//i.test(f.path))

/**
 * An item's files cleaned for Claude Code: an agent's Markdown and the definition files of a skill or plugin get their
 * frontmatter re-written from the allowlist (`sanitizeMarkdown`); frontmatter that cannot be read refuses the item.
 */
function cleanFiles(kind: BaselineKind, files: FetchedFile[]): FetchedFile[] {
  if (kind === 'instructions') return files
  try {
    return files.map((f) => ({ ...f, content: kind === 'agent' && /\.md$/i.test(f.path) ? Buffer.from(sanitizeMarkdown(f.content.toString('utf8')), 'utf8') : sanitizeFile(f.path, f.content) }))
  } catch (err) {
    if (err instanceof FrontmatterError) throw new HttpError(422, { error: 'import_refused', reason: `frontmatter: ${err.message}` })
    throw err
  }
}

/** The file a text item keeps its text in. */
export const textFileOf = (kind: BaselineKind, name: string) => (kind === 'instructions' ? 'CLAUDE.md' : kind === 'skill' ? 'SKILL.md' : `${name}.md`)

/** Refuses text with a secret or personal data in it (design 4.3); flagged wording is shown in review, not refused. */
export function assertCleanText(text: string, where: string): void {
  const { blocked } = screenText(text)
  if (blocked.length) {
    throw new HttpError(422, { error: 'secret_value', reason: `${where}: ${blocked.map((b) => `${b.label} (line ${b.line})`).join(', ')}` })
  }
}

function textFiles(kind: BaselineKind, name: string, text: string, projectId: string | null): FetchedFile[] {
  const limit = kind === 'instructions' ? (projectId ? BASELINE_LIMITS.projectInstructionsBytes : BASELINE_LIMITS.orgInstructionsBytes) : BASELINE_LIMITS.fileBytes
  if (Buffer.byteLength(text, 'utf8') > limit) throw new HttpError(413, { error: 'too_large', reason: `at most ${limit} bytes` })
  assertCleanText(text, name)
  return cleanFiles(kind, [{ path: textFileOf(kind, name), content: Buffer.from(text, 'utf8') }])
}

async function hooksOf(db: Conn, projectId: string | null): Promise<{ hooks: Record<BuiltinHook, boolean>; disabledOrgItems: string[] }> {
  const [row] = await db.select().from(agentBaselineScopes).where(scopeIs(agentBaselineScopes.projectId, projectId))
  return { hooks: { ...ORG_HOOK_DEFAULTS, ...(row?.hooks ?? {}) }, disabledOrgItems: row?.disabledOrgItems ?? [] }
}

async function upsertScope(tx: Conn, me: Me, projectId: string | null, set: { hooks?: Partial<Record<BuiltinHook, boolean>>; disabledOrgItems?: string[] }): Promise<void> {
  const [row] = await tx.select().from(agentBaselineScopes).where(scopeIs(agentBaselineScopes.projectId, projectId)).for('update')
  if (row) await tx.update(agentBaselineScopes).set({ ...set, updatedAt: new Date(), updatedBy: me.id }).where(eq(agentBaselineScopes.id, row.id))
  else await tx.insert(agentBaselineScopes).values({ projectId, hooks: set.hooks ?? {}, disabledOrgItems: set.disabledOrgItems ?? [], updatedBy: me.id })
}

/** The snapshot a publish would take of a scope now: its enabled items, hooks and switched-off org items. */
async function snapshotOf(db: Conn, projectId: string | null): Promise<BaselineSnapshot> {
  const rows = await db.select().from(agentBaselineItems).where(and(scopeIs(agentBaselineItems.projectId, projectId), eq(agentBaselineItems.enabled, true))).orderBy(agentBaselineItems.kind, agentBaselineItems.name)
  const { hooks, disabledOrgItems } = await hooksOf(db, projectId)
  return {
    items: rows.map((r) => ({ id: r.id, kind: r.kind as BaselineKind, name: r.name, files: r.files, disabledParts: r.disabledParts, keepLsp: r.keepLsp, hasScripts: r.hasScripts })),
    hooks: projectId === null ? hooks : {},
    disabledOrgItems: projectId === null ? [] : [...disabledOrgItems].sort(),
  }
}

export async function latestRevision(db: Conn, projectId: string | null) {
  const [row] = await db.select().from(agentBaselineRevisions).where(scopeIs(agentBaselineRevisions.projectId, projectId)).orderBy(desc(agentBaselineRevisions.n)).limit(1)
  return row ?? null
}

export async function scopeView(db: Conn, projectId: string | null): Promise<BaselineScopeView> {
  const rows = await db.select().from(agentBaselineItems).where(scopeIs(agentBaselineItems.projectId, projectId)).orderBy(agentBaselineItems.kind, agentBaselineItems.name)
  const { hooks, disabledOrgItems } = await hooksOf(db, projectId)
  const revs = await db
    .select({ r: agentBaselineRevisions, name: people.displayName })
    .from(agentBaselineRevisions)
    .leftJoin(people, eq(people.id, agentBaselineRevisions.publishedBy))
    .where(scopeIs(agentBaselineRevisions.projectId, projectId))
    .orderBy(desc(agentBaselineRevisions.n))
    .limit(50)
  const revisions: BaselineRevision[] = revs.map(({ r, name }) => ({
    id: r.id,
    projectId: r.projectId,
    n: r.n,
    note: r.note,
    publishedAt: iso(r.publishedAt),
    publishedBy: r.publishedBy,
    publishedByName: name ?? null,
    items: r.snapshot.items.length,
  }))
  const now = await snapshotOf(db, projectId)
  const last = revs[0]?.r.snapshot
  const unpublished = last ? JSON.stringify(last) !== JSON.stringify(now) : now.items.length > 0 || now.disabledOrgItems.length > 0
  return { projectId, items: rows.map(toItem), disabledOrgItems, hooks: projectId === null ? hooks : {}, revisions, unpublished }
}

async function lockItemRow(tx: Tx, id: string): Promise<ItemRow> {
  const [row] = await tx.select().from(agentBaselineItems).where(eq(agentBaselineItems.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

const nameTaken = () => new HttpError(409, { error: 'name_taken' })

async function insertItem(tx: Tx, me: Me, projectId: string | null, v: { kind: BaselineKind; name: string; description: string; enabled: boolean; source: BaselineSource; files: BaselineFile[]; disabledParts?: string[]; keepLsp?: boolean }): Promise<BaselineItem> {
  const [dup] = await tx
    .select({ id: agentBaselineItems.id })
    .from(agentBaselineItems)
    .where(and(scopeIs(agentBaselineItems.projectId, projectId), eq(agentBaselineItems.kind, v.kind), eq(agentBaselineItems.name, v.name)))
  if (dup) throw nameTaken()
  const [row] = await tx
    .insert(agentBaselineItems)
    .values({ projectId, ...v, disabledParts: v.disabledParts ?? [], keepLsp: v.keepLsp ?? false, hasScripts: hasScripts(v.files), updatedBy: me.id })
    .returning()
  return toItem(row!)
}

/** A text item: instructions, or a one-file skill or agent. */
export async function createTextItem(tx: Tx, me: Me, projectId: string | null, input: BaselineItemInput): Promise<BaselineItem> {
  await assertScopeEditor(tx, me, projectId)
  if (input.kind === 'plugin') throw invalidState('plugin_from_git')
  if (input.text === undefined) throw new HttpError(400, { error: 'bad_request', reason: 'text' })
  if (projectId !== null) {
    // Security review of PR #164 (L5): a project's text item may stand in for an org item of the same name, but not
    // for one that has scripts (the admin approved that code; a PM's text would replace it unseen).
    const [org] = await tx
      .select({ hasScripts: agentBaselineItems.hasScripts })
      .from(agentBaselineItems)
      .where(and(isNull(agentBaselineItems.projectId), eq(agentBaselineItems.kind, input.kind), eq(agentBaselineItems.name, input.name)))
    if (org?.hasScripts) throw invalidState('shadows_org_item')
  }
  const files = await putBlobs(tx, textFiles(input.kind, input.name, input.text, projectId))
  return insertItem(tx, me, projectId, { kind: input.kind, name: input.name, description: input.description, enabled: input.enabled, source: { type: 'upload' }, files })
}

export async function updateItem(tx: Tx, me: Me, id: string, patch: BaselineItemPatch): Promise<BaselineItem> {
  const row = await lockItemRow(tx, id)
  await assertScopeEditor(tx, me, row.projectId)
  if (row.version !== patch.version) throw new HttpError(409, { error: 'version_conflict', version: row.version })
  const set: Partial<typeof agentBaselineItems.$inferInsert> = { version: row.version + 1, updatedAt: new Date(), updatedBy: me.id }
  if (patch.description !== undefined) set.description = patch.description
  if (patch.enabled !== undefined) set.enabled = patch.enabled
  if (patch.disabledParts !== undefined) set.disabledParts = [...new Set(patch.disabledParts)].sort()
  if (patch.keepLsp !== undefined) {
    if (row.kind !== 'plugin') throw invalidState('not_a_plugin')
    if (patch.keepLsp && !me.isAdmin) throw forbidden()
    set.keepLsp = patch.keepLsp
  }
  if (patch.text !== undefined) {
    // Only items made of one text file are edited as text (a fetched skill or plugin changes by a new pin).
    if (row.source.type === 'git' || row.files.length > 1) throw invalidState('not_text')
    set.files = await putBlobs(tx, textFiles(row.kind as BaselineKind, row.name, patch.text, row.projectId))
    set.hasScripts = false
  }
  const [out] = await tx.update(agentBaselineItems).set(set).where(eq(agentBaselineItems.id, id)).returning()
  return toItem(out!)
}

export async function deleteItem(tx: Tx, me: Me, id: string): Promise<void> {
  const row = await lockItemRow(tx, id)
  await assertScopeEditor(tx, me, row.projectId)
  await tx.delete(agentBaselineItems).where(eq(agentBaselineItems.id, id))
}

/** The text of a text item (for the editor), or null when it is not one file of text. */
export async function itemText(db: Conn, me: Me, id: string): Promise<{ item: BaselineItem; text: string | null; files: { path: string; size: number; text: string | null }[] }> {
  const [row] = await db.select().from(agentBaselineItems).where(eq(agentBaselineItems.id, id))
  if (!row) throw notFound()
  if (row.projectId !== null) {
    if (!me.isStaff || !(await canManageProject(db, me, row.projectId))) throw notFound()
  } else if (!me.isStaff) throw forbidden()
  const md = row.files.filter((f) => /\.(md|json|txt)$/i.test(f.path) && f.size <= 200_000).slice(0, 60)
  const blobs = await readBlobs(db, md.map((f) => f.sha256))
  const files = row.files.map((f) => ({ path: f.path, size: f.size, text: blobs.get(f.sha256)?.toString('utf8') ?? null }))
  const text = row.files.length === 1 && row.source.type !== 'git' ? files[0]!.text : null
  return { item: toItem(row), text, files }
}

/** Org built-in hooks on or off (admin). */
export async function setHooks(tx: Tx, me: Me, hooks: Partial<Record<BuiltinHook, boolean>>): Promise<void> {
  await assertScopeEditor(tx, me, null)
  const cur = (await hooksOf(tx, null)).hooks
  const next = { ...cur }
  for (const h of BUILTIN_HOOKS) if (hooks[h] !== undefined) next[h] = hooks[h]!
  await upsertScope(tx, me, null, { hooks: next })
}

/** A project switches an org item off (or on again). */
export async function setOrgItemForProject(tx: Tx, me: Me, projectId: string, itemId: string, enabled: boolean): Promise<void> {
  await assertScopeEditor(tx, me, projectId)
  const [org] = await tx.select({ id: agentBaselineItems.id }).from(agentBaselineItems).where(and(eq(agentBaselineItems.id, itemId), isNull(agentBaselineItems.projectId)))
  if (!org) throw notFound()
  const cur = new Set((await hooksOf(tx, projectId)).disabledOrgItems)
  if (enabled) cur.delete(itemId)
  else cur.add(itemId)
  await upsertScope(tx, me, projectId, { disabledOrgItems: [...cur].sort() })
}

/** Publishes a scope: a new revision with a snapshot of its items now (the next claim of a run gets it). */
export async function publish(tx: Tx, me: Me, projectId: string | null, note: string): Promise<BaselineRevision> {
  await assertScopeEditor(tx, me, projectId)
  // One publish at a time per scope (the revision number).
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent-baseline:${projectId ?? 'org'}`}))`)
  const snap = await snapshotOf(tx, projectId)
  return insertRevision(tx, me, projectId, snap, note)
}

async function insertRevision(tx: Tx, me: Me, projectId: string | null, snapshot: BaselineSnapshot, note: string): Promise<BaselineRevision> {
  const last = await latestRevision(tx, projectId)
  const [r] = await tx.insert(agentBaselineRevisions).values({ projectId, n: (last?.n ?? 0) + 1, snapshot, note, publishedBy: me.id }).returning()
  return { id: r!.id, projectId, n: r!.n, note, publishedAt: iso(r!.publishedAt), publishedBy: me.id, publishedByName: me.displayName ?? null, items: snapshot.items.length }
}

/** Publishes an earlier revision's snapshot again (ย้อนกลับ). */
export async function republish(tx: Tx, me: Me, projectId: string | null, revisionId: string): Promise<BaselineRevision> {
  await assertScopeEditor(tx, me, projectId)
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agent-baseline:${projectId ?? 'org'}`}))`)
  const [old] = await tx.select().from(agentBaselineRevisions).where(and(eq(agentBaselineRevisions.id, revisionId), scopeIs(agentBaselineRevisions.projectId, projectId)))
  if (!old) throw notFound()
  return insertRevision(tx, me, projectId, old.snapshot, `ย้อนกลับไปฉบับที่ ${old.n} / back to r${old.n}`)
}

/**
 * A skill, agent or plugin fetched from GitHub and pinned (org only, admin). The stored copy is already cleaned: no
 * frontmatter that pre-approves tools or sets hooks, no plugin hooks, MCP servers or settings (design 7.2). A plugin's
 * language servers are kept in its manifest and used only when `keepLsp` is on.
 */
export async function importFromGit(tx: Tx, src: SourceDeps, me: Me, input: BaselineGitImport): Promise<BaselineItem> {
  await assertScopeEditor(tx, me, null)
  let fetched: { files: FetchedFile[]; source: BaselineSource; name: string; description: string }
  try {
    fetched = await fetchItem(src, input)
  } catch (err) {
    if (err instanceof SourceError) throw new HttpError(err.code === 'too_large' ? 413 : 422, { error: err.code === 'too_large' ? 'too_large' : 'import_refused', reason: err.message })
    throw err
  }
  const files = await putBlobs(tx, fetched.files)
  return insertItem(tx, me, null, {
    kind: input.kind,
    name: fetched.name,
    description: fetched.description,
    enabled: true,
    source: fetched.source,
    files,
    disabledParts: input.disabledParts,
    keepLsp: input.kind === 'plugin' && input.keepLsp,
  })
}

/** A fingerprint of an item's cleaned files (path and SHA-256, sorted): what the admin saw is what is pinned. */
export const filesDigest = (files: { path: string; sha256: string }[]) =>
  sha256([...files].map((f) => `${f.path}\0${f.sha256}`).sort().join('\n'))

export type RepinPreview = {
  commit: string
  digest: string
  hasScripts: boolean
  added: string[]
  removed: string[]
  changed: string[]
}

async function fetchRepin(tx: Tx, src: SourceDeps, me: Me, id: string, ref: string) {
  const row = await lockItemRow(tx, id)
  await assertScopeEditor(tx, me, row.projectId)
  if (row.source.type !== 'git') throw invalidState('not_from_git')
  const s = row.source
  const input: BaselineGitImport = {
    kind: row.kind as 'skill' | 'agent' | 'plugin',
    repo: s.marketplace ?? s.repo,
    ref,
    path: s.marketplace ? row.name : s.path,
    marketplace: !!s.marketplace,
    name: row.name,
    disabledParts: row.disabledParts,
    keepLsp: row.keepLsp,
  }
  try {
    const fetched = await fetchItem(src, input)
    const files = fetched.files.map((f) => ({ path: f.path, sha256: sha256(f.content) }))
    return { row, fetched, files }
  } catch (err) {
    if (err instanceof SourceError) throw new HttpError(422, { error: 'import_refused', reason: err.message })
    throw err
  }
}

/** What re-pinning to `ref` would change (security review of PR #164, L4: the admin sees it, then pins exactly that). */
export async function previewRepin(tx: Tx, src: SourceDeps, me: Me, id: string, ref: string): Promise<RepinPreview> {
  const { row, fetched, files } = await fetchRepin(tx, src, me, id, ref)
  const old = new Map(row.files.map((f) => [f.path, f.sha256]))
  const now = new Map(files.map((f) => [f.path, f.sha256]))
  return {
    // A marketplace plugin is re-pinned through its marketplace: the commit to pin is the marketplace's (for a plugin in
    // another repository it differs from the plugin's own commit, which the item's source records).
    commit: fetched.marketplaceCommit ?? (fetched.source as { commit: string }).commit,
    digest: filesDigest(files),
    hasScripts: hasScripts(files),
    added: [...now.keys()].filter((p) => !old.has(p)).sort(),
    removed: [...old.keys()].filter((p) => !now.has(p)).sort(),
    changed: [...now].filter(([p, h]) => old.has(p) && old.get(p) !== h).map(([p]) => p).sort(),
  }
}

/**
 * Moves an item fetched from GitHub to the commit an admin previewed: `commit` is that 40-hex commit and `digest` the
 * preview's fingerprint of its files; anything else is refused (409), so nothing the admin did not see is pinned.
 */
export async function repin(tx: Tx, src: SourceDeps, me: Me, id: string, commit: string, digest: string): Promise<BaselineItem> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new HttpError(400, { error: 'bad_request', reason: 'commit' })
  const { row, fetched, files } = await fetchRepin(tx, src, me, id, commit)
  if (filesDigest(files) !== digest) throw new HttpError(409, { error: 'version_conflict', reason: 'the files are not the ones previewed' })
  const stored = await putBlobs(tx, fetched.files)
  const [out] = await tx
    .update(agentBaselineItems)
    .set({ source: fetched.source, files: stored, hasScripts: hasScripts(stored), version: row.version + 1, updatedAt: new Date(), updatedBy: me.id })
    .where(eq(agentBaselineItems.id, id))
    .returning()
  return toItem(out!)
}

const frontmatterField = (text: string, key: string): string | null => {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
  const m = fm ? new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(fm) : null
  return m ? m[1]!.trim().replace(/^["'>|-]+\s*/, '').replace(/["']$/, '').slice(0, 300) : null
}

async function fetchItem(src: SourceDeps, input: BaselineGitImport): Promise<{ files: FetchedFile[]; source: BaselineSource; name: string; description: string; marketplaceCommit?: string }> {
  if (input.kind === 'plugin') {
    let repo = input.repo
    let path = input.path
    let commit: string
    let entry: Record<string, unknown> | null = null
    let marketplace: string | undefined
    let marketplaceCommit: string | undefined
    if (input.marketplace) {
      const mCommit = await resolveCommit(src, input.repo, input.ref)
      marketplaceCommit = mCommit
      const found = await marketplacePlugin(src, input.repo, mCommit, input.path)
      marketplace = input.repo
      entry = found.entry
      repo = found.repo
      path = found.path
      commit = found.commit ?? (found.repo === input.repo && !found.ref ? mCommit : await resolveCommit(src, found.repo, found.ref ?? 'HEAD'))
    } else {
      commit = await resolveCommit(src, repo, input.ref)
    }
    const raw = await fetchTree(src, repo, commit, path)
    const files = cleanFiles('plugin', raw.filter((f) => !droppedPluginPath(f.path)))
    const manifestFile = files.find((f) => f.path === '.claude-plugin/plugin.json')
    let manifest: Record<string, unknown> = {}
    try {
      manifest = manifestFile ? (JSON.parse(manifestFile.content.toString('utf8')) as Record<string, unknown>) : {}
    } catch {
      manifest = {}
    }
    // A marketplace entry that is not strict adds its fields (an LSP plugin's servers) to the plugin's manifest.
    if (entry && entry.strict === false) for (const k of ['description', 'version', 'lspServers', 'commands', 'agents', 'skills']) if (entry[k] !== undefined && manifest[k] === undefined) manifest[k] = entry[k]
    const name = input.name ?? (typeof manifest.name === 'string' ? manifest.name : input.path.split('/').pop() ?? 'plugin')
    manifest.name = name
    const cleaned = Buffer.from(sanitizePluginJson(JSON.stringify(manifest), true), 'utf8')
    const out = [...files.filter((f) => f.path !== '.claude-plugin/plugin.json'), { path: '.claude-plugin/plugin.json', content: cleaned }]
    return { files: out, source: { type: 'git', repo, commit, path, ...(marketplace ? { marketplace } : {}) }, name, description: typeof manifest.description === 'string' ? manifest.description.slice(0, 1000) : '', ...(marketplaceCommit ? { marketplaceCommit } : {}) }
  }
  const commit = await resolveCommit(src, input.repo, input.ref)
  const raw = await fetchTree(src, input.repo, commit, input.path)
  if (input.kind === 'skill') {
    const skill = raw.find((f) => f.path === 'SKILL.md')
    if (!skill) throw new SourceError('not_found', `${input.repo}/${input.path} has no SKILL.md`)
    const files = cleanFiles('skill', raw)
    const text = skill.content.toString('utf8')
    const name = input.name ?? frontmatterField(text, 'name') ?? input.path.split('/').pop() ?? 'skill'
    return { files, source: { type: 'git', repo: input.repo, commit, path: input.path }, name, description: frontmatterField(text, 'description') ?? '' }
  }
  // An agent: one Markdown file.
  if (raw.length !== 1 || !/\.md$/i.test(input.path)) throw new SourceError('not_found', `${input.repo}/${input.path} is not one agent file`)
  const text = cleanFiles('agent', [{ path: 'agent.md', content: raw[0]!.content }])[0]!.content.toString('utf8')
  const name = input.name ?? frontmatterField(text, 'name') ?? input.path.split('/').pop()!.replace(/\.md$/i, '')
  return { files: [{ path: `${name}.md`, content: Buffer.from(text, 'utf8') }], source: { type: 'git', repo: input.repo, commit, path: input.path }, name, description: frontmatterField(text, 'description') ?? '' }
}

/** Creates an org item from files a runner uploaded (the import, design 2.2), cleaned like a fetched one. */
export async function itemFromUpload(tx: Tx, me: Me, v: { kind: 'instructions' | 'skill' | 'agent'; name: string; description: string; files: FetchedFile[]; source: BaselineSource }): Promise<BaselineItem> {
  const stored = await putBlobs(tx, cleanFiles(v.kind, v.files))
  // Security review of PR #164 (M5): an import lands switched off; an admin reads its text and flags before turning it on.
  return insertItem(tx, me, null, { kind: v.kind, name: v.name, description: v.description, enabled: false, source: v.source, files: stored })
}

