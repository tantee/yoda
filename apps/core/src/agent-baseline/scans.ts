import { BASELINE_LIMITS, BaselineName, screenText, type Me, type ReportSetupScanInput, type ScanItem, type SetupScan } from '@yoda/shared'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { projects, runners, setupScans } from '../db/schema.js'
import { createEntry } from '../knowledge/service.js'
import type { WorkCtx } from '../work/context.js'
import type { RunnerCtx } from '../runners/claims.js'
import { importFromGit, itemFromUpload } from './service.js'
import { sha256, type SourceDeps } from './source.js'

/** Text cut to at most `max` UTF-8 bytes, never inside a character. */
function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text
  let out = ''
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > max) break
    out += ch
  }
  return out.trimEnd()
}

/**
 * 1.83.0: importing from a runner's machine (design 2.2, D6). An admin asks a runner to list what its host's Claude
 * Code has; the runner answers only when its config allows it (`allowSetupScan`). The list holds names, sources,
 * sizes and advice: never a secret, a token or an env value. The admin picks; core fetches the picks with a public
 * source itself, and asks the runner to upload the picked text (instructions, local skills, memory files), which is
 * filtered again here. Text becomes org items; memory files become drafts a person confirms.
 */

type ScanRow = typeof setupScans.$inferSelect
const OPEN = ['requested', 'listed', 'fetching'] as const

const toScan = (r: ScanRow, runnerName: string): SetupScan => ({
  id: r.id,
  runnerId: r.runnerId,
  runnerName,
  state: r.state as SetupScan['state'],
  items: r.items,
  picks: r.picks,
  memoryProjectId: r.memoryProjectId,
  error: r.error,
  result: r.result ?? null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
})

export async function listScans(db: Db, me: Me): Promise<SetupScan[]> {
  if (!me.isAdmin) throw forbidden()
  const rows = await db.select({ s: setupScans, name: runners.name }).from(setupScans).innerJoin(runners, eq(runners.id, setupScans.runnerId)).orderBy(desc(setupScans.createdAt)).limit(20)
  return rows.map((r) => toScan(r.s, r.name))
}

export async function getScan(db: Db | Tx, me: Me, id: string): Promise<SetupScan> {
  if (!me.isAdmin) throw forbidden()
  const [r] = await db.select({ s: setupScans, name: runners.name }).from(setupScans).innerJoin(runners, eq(runners.id, setupScans.runnerId)).where(eq(setupScans.id, id))
  if (!r) throw notFound()
  return toScan(r.s, r.name)
}

/** สแกน: asks a runner for its list (an open scan of the same runner is returned instead of a second one). */
export async function requestScan(tx: Tx, me: Me, runnerId: string): Promise<SetupScan> {
  if (!me.isAdmin) throw forbidden()
  const [runner] = await tx.select({ id: runners.id, name: runners.name, revokedAt: runners.revokedAt }).from(runners).where(eq(runners.id, runnerId))
  if (!runner || runner.revokedAt) throw notFound()
  const [open] = await tx.select().from(setupScans).where(and(eq(setupScans.runnerId, runnerId), inArray(setupScans.state, [...OPEN]))).orderBy(desc(setupScans.createdAt)).limit(1)
  if (open) return toScan(open, runner.name)
  const [row] = await tx.insert(setupScans).values({ runnerId, requestedBy: me.id }).returning()
  return toScan(row!, runner.name)
}

/** `setup_scan_poll`: the oldest scan waiting for this runner: list (requested) or upload the picks (fetching). */
export async function pollScan(db: Db, rc: RunnerCtx): Promise<{ scan: { id: string; phase: 'list' | 'fetch'; picks: string[] } | null }> {
  const [row] = await db.select().from(setupScans).where(and(eq(setupScans.runnerId, rc.runner.id), inArray(setupScans.state, ['requested', 'fetching']))).orderBy(asc(setupScans.createdAt)).limit(1)
  if (!row) return { scan: null }
  const uploads = row.items.filter((i) => row.picks.includes(i.key) && i.uploadable && !i.git).map((i) => i.key)
  return { scan: { id: row.id, phase: row.state === 'requested' ? 'list' : 'fetch', picks: row.state === 'requested' ? [] : uploads } }
}

const nameFrom = (s: string) => {
  const n = s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64)
  return BaselineName.safeParse(n).success ? n : 'imported'
}

/** The first `name:` / `description:` of a Markdown file's frontmatter, and its text without the frontmatter. */
function splitFrontmatter(text: string): { name: string | null; description: string | null; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text)
  if (!m) return { name: null, description: null, body: text }
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(m[1]!)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? null
  return { name: field('name'), description: field('description'), body: text.slice(m[0].length) }
}

/** `report_setup_scan`: the runner's list (phase list), its uploads (phase fetch), or its refusal. */
export async function reportScan(ctx: WorkCtx, rc: RunnerCtx, input: ReportSetupScanInput): Promise<{ state: string }> {
  const { tx } = ctx
  const [row] = await tx.select().from(setupScans).where(and(eq(setupScans.id, input.scanId), eq(setupScans.runnerId, rc.runner.id))).for('update')
  if (!row) throw notFound()
  const done = (set: Partial<typeof setupScans.$inferInsert>) => tx.update(setupScans).set({ ...set, updatedAt: new Date() }).where(eq(setupScans.id, row.id))
  if (input.refused) {
    await done({ state: 'refused', error: 'allowSetupScan is off on this runner' })
    return { state: 'refused' }
  }
  if (input.error) {
    await done({ state: 'failed', error: input.error.slice(0, 500) })
    return { state: 'failed' }
  }
  if (row.state === 'requested') {
    // Advice the runner gave is kept, but nothing that needs a credential is ever pickable (D4).
    // Security review of PR #164 (M5): what the admin is shown as an item's source is core's own word for where core
    // would fetch it from, never the runner's free text.
    const items: ScanItem[] = (input.items ?? []).map((i) =>
      i.advice === 'credential'
        ? { ...i, uploadable: false, git: null, fileHashes: [] }
        : i.git
          ? { ...i, uploadable: false, fileHashes: [], source: `github:${i.git.repo}${i.git.path ? `/${i.git.path}` : ''}${i.git.commit ? `@${i.git.commit.slice(0, 12)}` : ''}` }
          : i,
    )
    await done({ state: 'listed', items })
    return { state: 'listed' }
  }
  if (row.state !== 'fetching') throw invalidState('scan_not_waiting')
  const result = { items: row.result?.items ?? 0, memoryDrafts: 0, refused: [...(row.result?.refused ?? [])] }
  const byKey = new Map(row.items.map((i) => [i.key, i]))
  const me: Me = { ...rc.owner, isAdmin: true, isStaff: true }
  for (const up of input.uploads ?? []) {
    const item = byKey.get(up.key)
    if (!item || !row.picks.includes(up.key) || !item.uploadable) continue
    // Security review of PR #164 (M5): only the files the runner listed, byte for byte (their SHA-256 in phase 1).
    const listed = new Set(item.fileHashes.map((h) => `${h.path}\0${h.sha256}`))
    const unlisted = up.files.filter((f) => !listed.has(`${f.path}\0${sha256(f.text)}`))
    if (unlisted.length) {
      result.refused.push({ key: up.key, why: `not the files listed: ${unlisted.slice(0, 3).map((f) => f.path).join(', ')}` })
      continue
    }
    const blocked = up.files.flatMap((f) => screenText(f.text).blocked.map((b) => `${f.path}: ${b.label} (line ${b.line})`))
    if (blocked.length) {
      result.refused.push({ key: up.key, why: blocked.slice(0, 5).join('; ') })
      continue
    }
    try {
      if (item.kind === 'memory') {
        for (const f of up.files) {
          const fm = splitFrontmatter(f.text)
          const body = cutBytes(fm.body.trim(), BASELINE_LIMITS.memoryEntryBytes)
          if (!body) continue
          // One note the memory gate refuses (memory-gate.ts) does not take the others with it.
          const saved = await ctx.tx.transaction(async (sp) => createEntry({ ...ctx, tx: sp }, null, {
            scope: row.memoryProjectId ? 'project' : 'department',
            ...(row.memoryProjectId ? { projectId: row.memoryProjectId } : {}),
            type: 'memory',
            title: (fm.description ?? fm.name ?? f.path.replace(/\.md$/i, '')).slice(0, 200),
            body,
            noAi: false,
            status: 'draft',
            sourceKind: 'upload',
            sourceRef: `scan:${row.id}`,
          })).then(() => true, (err: unknown) => {
            result.refused.push({ key: `${up.key}/${f.path}`, why: err instanceof Error ? err.message.slice(0, 200) : 'not saved' })
            return false
          })
          if (saved) result.memoryDrafts++
        }
      } else if (item.kind === 'instructions' || item.kind === 'skill' || item.kind === 'agent') {
        const files = up.files.map((f) => ({ path: f.path, content: Buffer.from(f.text, 'utf8') }))
        const main = up.files.find((f) => f.path === 'SKILL.md') ?? up.files[0]
        const fm = main ? splitFrontmatter(main.text) : { name: null, description: null, body: '' }
        await itemFromUpload(tx, me, {
          kind: item.kind,
          name: nameFrom(item.kind === 'instructions' ? `imported-${item.name}` : (fm.name ?? item.name)),
          description: (fm.description ?? item.description).slice(0, 1000),
          files: item.kind === 'instructions' ? files.map((f) => ({ ...f, path: 'CLAUDE.md' })).slice(0, 1) : files,
          source: { type: 'runner', runnerId: rc.runner.id, scanId: row.id },
        })
        result.items++
      }
    } catch (err) {
      result.refused.push({ key: up.key, why: err instanceof Error ? err.message.slice(0, 200) : 'not saved' })
    }
  }
  await done({ state: 'done', result })
  return { state: 'done' }
}

/**
 * The admin's picks: core fetches those with a public source now (pinned to the commit the runner reported, or the
 * ref), and asks the runner to upload the picked text (state `fetching`), or is done.
 */
export async function pickScan(tx: Tx, src: SourceDeps, me: Me, id: string, picks: string[], memoryProjectId: string | null): Promise<SetupScan> {
  if (!me.isAdmin) throw forbidden()
  const [row] = await tx.select().from(setupScans).where(eq(setupScans.id, id)).for('update')
  if (!row) throw notFound()
  if (row.state !== 'listed') throw invalidState('scan_not_listed')
  if (memoryProjectId) {
    const [p] = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, memoryProjectId))
    if (!p) throw notFound()
  }
  const byKey = new Map(row.items.map((i) => [i.key, i]))
  const chosen = picks.map((k) => byKey.get(k)).filter((i): i is ScanItem => !!i && i.advice !== 'credential')
  const result = { items: 0, memoryDrafts: 0, refused: [] as { key: string; why: string }[] }
  for (const i of chosen.filter((x) => x.git && (x.kind === 'skill' || x.kind === 'plugin' || x.kind === 'agent'))) {
    const g = i.git!
    try {
      // A savepoint: one item that cannot be fetched does not undo the others.
      await tx.transaction(async (sp) =>
        importFromGit(sp, src, me, {
          kind: i.kind as 'skill' | 'plugin' | 'agent',
          repo: g.repo,
          ref: g.commit ?? g.ref ?? 'HEAD',
          path: g.path,
          marketplace: g.marketplace,
          name: BaselineName.safeParse(i.name).success ? i.name : undefined,
          disabledParts: [],
          keepLsp: false,
        }),
      )
      result.items++
    } catch (err) {
      result.refused.push({ key: i.key, why: err instanceof Error ? err.message.slice(0, 200) : 'not fetched' })
    }
  }
  const uploads = chosen.filter((i) => i.uploadable && !i.git)
  const [out] = await tx
    .update(setupScans)
    .set({ picks: chosen.map((i) => i.key), memoryProjectId, state: uploads.length ? 'fetching' : 'done', result, updatedAt: new Date() })
    .where(eq(setupScans.id, id))
    .returning()
  const [r] = await tx.select({ name: runners.name }).from(runners).where(eq(runners.id, out!.runnerId))
  return toScan(out!, r?.name ?? '')
}
