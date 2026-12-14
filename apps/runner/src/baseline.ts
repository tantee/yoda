import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  AgentBaselineBody,
  canonicalJson,
  droppedPluginPath,
  isSafeRelPath,
  sanitizeMarkdown,
  sanitizePluginJson,
  type BaselineManifest,
  type BuiltinHook,
  type PackBaseline,
} from '@yoda/shared'
import { z } from 'zod'
import type { RunnerConfig } from './config.js'

/**
 * 1.83.0: the agent baseline on the runner (docs/design/runner-agent-baseline.md, section 3).
 *
 * The context pack names the run's baseline revision. The runner keeps each revision it was given in a cache folder
 * next to its work root (never inside it, never in the temp folder: the agent's folders and the temp folder are
 * where runs write). A revision is fetched from core once (`get_agent_baseline`): the manifest's SHA-256 must be the
 * revision and every file's SHA-256 must match the manifest before anything is written. It is laid out as Claude
 * Code reads it, cleaned again (no frontmatter that pre-approves tools, no plugin hooks, MCP servers or settings), and
 * made read-only. An index of the laid-out files and their hashes is checked before every run that uses it: a file
 * that changed means the run goes on without the baseline, and the log says why.
 *
 * Claude Code is pointed at it with `--append-system-prompt-file` (the instructions and the shared memory) and one
 * `--plugin-dir` per plugin (a `yoda-baseline` plugin holds the skills and agents), on top of the 1.80 isolation.
 */

/** How many revisions a runner keeps cached. */
export const KEEP_REVISIONS = 5
const INDEX = '.yoda-baseline.json'
const REV = /^[0-9a-f]{64}$/

export type BaselineRun = {
  revision: string
  dir: string
  /** Claude Code arguments that load it. */
  args: string[]
  hooks: Partial<Record<BuiltinHook, boolean>>
  /** A line for the log and the run's timeline. */
  summary: string
}

const Index = z.object({ revision: z.string().regex(REV), files: z.record(z.string()), hooks: z.record(z.boolean()), args: z.array(z.string()), summary: z.string() })

/** The cache folder: beside the work root (`<workRoot>.agent-baseline`), outside it and the temp folder. */
export const baselineCacheRoot = (cfg: Pick<RunnerConfig, 'workRoot'>) => `${cfg.workRoot.replace(/\/+$/, '')}.agent-baseline`

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/** The files a manifest's entries become in the cache folder (relative path → content), cleaned. */
export function layout(manifest: BaselineManifest, blobs: Map<string, Buffer>, revision: string): { files: Map<string, Buffer>; args: (dir: string) => string[]; summary: string } {
  const files = new Map<string, Buffer>()
  const blob = (h: string) => {
    const b = blobs.get(h)
    if (!b) throw new Error(`baseline file ${h.slice(0, 12)} is missing`)
    return b
  }
  const md = (path: string, b: Buffer) => (/\.md$/i.test(path) ? Buffer.from(sanitizeMarkdown(b.toString('utf8')), 'utf8') : b)
  const put = (path: string, b: Buffer) => {
    if (!isSafeRelPath(path)) throw new Error(`a bad path in the baseline: ${path}`)
    files.set(path, b)
  }
  if (manifest.instructions) put('instructions.md', blob(manifest.instructions.sha256))
  const skills = manifest.entries.filter((e) => e.kind === 'skill')
  const agents = manifest.entries.filter((e) => e.kind === 'agent')
  const plugins = manifest.entries.filter((e) => e.kind === 'plugin')
  if (skills.length || agents.length) {
    put('plugin/.claude-plugin/plugin.json', Buffer.from(JSON.stringify({ name: 'yoda-baseline', version: `0.0.0-${revision.slice(0, 12)}`, description: "Your organisation's skills and agents, from Yoda" }, null, 2)))
    for (const s of skills) for (const f of s.files) put(`plugin/skills/${s.name}/${f.path}`, md(f.path, blob(f.sha256)))
    for (const a of agents) for (const f of a.files) put(`plugin/agents/${f.path.split('/').pop()}`, md(f.path, blob(f.sha256)))
  }
  for (const p of plugins) {
    let hasManifest = false
    for (const f of p.files) {
      if (droppedPluginPath(f.path)) continue
      if (f.path === '.claude-plugin/plugin.json') {
        hasManifest = true
        put(`plugins/${p.name}/${f.path}`, Buffer.from(sanitizePluginJson(blob(f.sha256).toString('utf8'), p.keepLsp)))
      } else put(`plugins/${p.name}/${f.path}`, md(f.path, blob(f.sha256)))
    }
    if (!hasManifest) put(`plugins/${p.name}/.claude-plugin/plugin.json`, Buffer.from(JSON.stringify({ name: p.name })))
  }
  const parts = [
    manifest.instructions ? 'instructions' : null,
    skills.length ? `${skills.length} skill(s)` : null,
    agents.length ? `${agents.length} agent(s)` : null,
    plugins.length ? `${plugins.length} plugin(s): ${plugins.map((p) => p.name).join(', ')}` : null,
    manifest.memory ? `${manifest.memory} memory note(s)` : null,
  ].filter(Boolean)
  const summary = `baseline ${revision.slice(0, 12)} (org r${manifest.org ?? '-'}, project r${manifest.project ?? '-'}): ${parts.join(', ') || 'empty'}`
  return {
    files,
    summary,
    args: (dir) => [
      ...(manifest.instructions ? ['--append-system-prompt-file', join(dir, 'instructions.md')] : []),
      ...(skills.length || agents.length ? ['--plugin-dir', join(dir, 'plugin')] : []),
      ...plugins.map((p) => ['--plugin-dir', join(dir, 'plugins', p.name)]).flat(),
    ],
  }
}

/** Checks a body from core: the revision is the manifest's hash and every file's content matches its hash. */
export function verifyBody(body: AgentBaselineBody): Map<string, Buffer> {
  // (Core may have published between the pack and the fetch: the revision fetched is used, once checked.)
  const actual = sha256(canonicalJson(body.manifest))
  if (actual !== body.revision) throw new Error(`the baseline's manifest does not match its revision (${body.revision.slice(0, 12)})`)
  const want = [...body.manifest.entries.flatMap((e) => e.files), ...(body.manifest.instructions ? [body.manifest.instructions] : [])]
  const blobs = new Map<string, Buffer>()
  for (const f of want) {
    const b64 = body.blobs[f.sha256]
    if (b64 === undefined) throw new Error(`the baseline file ${f.path} is missing`)
    const b = Buffer.from(b64, 'base64')
    if (b.length !== f.size || sha256(b) !== f.sha256) throw new Error(`the baseline file ${f.path} does not match its hash`)
    blobs.set(f.sha256, b)
  }
  return blobs
}

/** Checks a cached revision's laid-out files against its index; returns the run's view of it, or why not. */
export function checkCached(root: string, revision: string): BaselineRun | { why: string } {
  const dir = join(root, revision)
  let idx: z.infer<typeof Index>
  try {
    idx = Index.parse(JSON.parse(readFileSync(join(dir, INDEX), 'utf8')))
  } catch {
    return { why: 'not cached' }
  }
  if (idx.revision !== revision) return { why: 'its index names another revision' }
  for (const [path, hash] of Object.entries(idx.files)) {
    let b: Buffer
    try {
      b = readFileSync(join(dir, path))
    } catch {
      return { why: `${path} is gone` }
    }
    if (sha256(b) !== hash) return { why: `${path} changed since it was cached` }
  }
  // Nothing more than what the index lists (a file added to a plugin folder would be loaded too).
  const count = (d: string): number => readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(join(d, e.name)) : e.name === INDEX && d === dir ? 0 : 1), 0)
  if (count(dir) !== Object.keys(idx.files).length) return { why: 'a file was added since it was cached' }
  return { revision, dir, args: idx.args, hooks: idx.hooks as Partial<Record<BuiltinHook, boolean>>, summary: idx.summary }
}

async function makeReadOnly(dir: string): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) await makeReadOnly(p)
    else await chmod(p, 0o400)
  }
  await chmod(dir, 0o500)
}

async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined)
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) await makeWritable(join(dir, e.name))
}

/** Writes a checked revision into the cache (a temp name first, renamed when complete). */
export async function writeRevision(root: string, body: AgentBaselineBody, blobs: Map<string, Buffer>): Promise<BaselineRun> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)
  const final = join(root, body.revision)
  const tmp = join(root, `.tmp-${randomBytes(6).toString('hex')}`)
  const { files, args, summary } = layout(body.manifest, blobs, body.revision)
  try {
    const index: Record<string, string> = {}
    for (const [path, content] of files) {
      const p = join(tmp, path)
      await mkdir(dirname(p), { recursive: true, mode: 0o700 })
      await writeFile(p, content, { mode: 0o600 })
      index[path] = sha256(content)
    }
    await mkdir(tmp, { recursive: true, mode: 0o700 })
    const runArgs = args(final)
    await writeFile(join(tmp, INDEX), JSON.stringify({ revision: body.revision, files: index, hooks: body.manifest.hooks, args: runArgs, summary }), { mode: 0o600 })
    await makeReadOnly(tmp)
    if (existsSync(final)) {
      // Another run cached it meanwhile, or a damaged copy is there: a good one is kept, a bad one replaced.
      const ok = checkCached(root, body.revision)
      if ('revision' in ok) {
        await makeWritable(tmp)
        await rm(tmp, { recursive: true, force: true })
        return ok
      }
      await makeWritable(final)
      await rm(final, { recursive: true, force: true })
    }
    await chmod(tmp, 0o700)
    await rename(tmp, final)
    await chmod(final, 0o500)
  } catch (err) {
    await makeWritable(tmp)
    await rm(tmp, { recursive: true, force: true })
    throw err
  }
  const out = checkCached(root, body.revision)
  if (!('revision' in out)) throw new Error(`the cached baseline could not be read back: ${out.why}`)
  return out
}

/** Keeps the newest `keep` revisions (by when they were cached) and the one in use. */
export async function pruneCache(root: string, inUse: string, keep = KEEP_REVISIONS): Promise<void> {
  let names: string[]
  try {
    names = (await readdir(root)).filter((n) => REV.test(n) || n.startsWith('.tmp-'))
  } catch {
    return
  }
  const aged = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(root, n)).catch(() => null))?.mtimeMs ?? 0 })))
  const revs = aged.filter((a) => REV.test(a.n)).sort((a, b) => b.t - a.t)
  const drop = [...revs.slice(keep).filter((a) => a.n !== inUse), ...aged.filter((a) => a.n.startsWith('.tmp-') && Date.now() - a.t > 3600_000)]
  for (const d of drop) {
    await makeWritable(join(root, d.n))
    await rm(join(root, d.n), { recursive: true, force: true })
  }
}

export type BaselineFetcher = (runId: string) => Promise<AgentBaselineBody | { revision: null }>

/**
 * The run's baseline, ready for Claude Code: from the cache when the pack's revision is there and unchanged, else
 * fetched from core, checked and cached. Null (with the reason logged) when the run has none or it cannot be used:
 * the run then goes on as before 1.83, never with a baseline that failed a check.
 */
export async function prepareBaseline(
  cfg: Pick<RunnerConfig, 'workRoot' | 'agentBaseline' | 'agentSettings' | 'executor'>,
  pack: { baseline?: PackBaseline | null },
  runId: string,
  fetchBody: BaselineFetcher,
  log: (line: string) => void,
): Promise<BaselineRun | null> {
  if (!cfg.agentBaseline || cfg.executor !== 'claude' || (cfg.agentSettings ?? 'isolated') !== 'isolated' || !pack.baseline) return null
  const root = baselineCacheRoot(cfg)
  try {
    const cached = checkCached(root, pack.baseline.revision)
    if ('revision' in cached) {
      log(`run ${runId}: ${cached.summary} (cached)`)
      return cached
    }
    if (cached.why !== 'not cached') log(`run ${runId}: the cached baseline ${pack.baseline.revision.slice(0, 12)} is not used: ${cached.why}; fetching it again`)
    const body = await fetchBody(runId)
    if (body.revision === null) return null
    const parsed = AgentBaselineBody.parse(body)
    const again = checkCached(root, parsed.revision)
    const run = 'revision' in again ? again : await writeRevision(root, parsed, verifyBody(parsed))
    await pruneCache(root, run.revision).catch(() => undefined)
    log(`run ${runId}: ${run.summary}`)
    return run
  } catch (err) {
    log(`run ${runId}: the agent baseline is not used: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** Whether a folder may hold the cache (for doctor): it must not be inside the work root or the temp folder. */
export function cacheRootProblem(root: string, workRoot: string, tmp: string): string | null {
  const inside = (p: string, r: string) => p === r || p.startsWith(r.endsWith('/') ? r : r + '/')
  if (inside(root, workRoot)) return `${root} is inside the work root`
  if (inside(root, tmp)) return `${root} is inside the temp folder`
  try {
    if (existsSync(root) && (statSync(root).mode & 0o022) !== 0) return `${root} is writable by others`
  } catch {
    return null
  }
  return null
}
