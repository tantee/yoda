import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@yoda/shared'
import { z } from 'zod'
import type { RunnerConfig } from './config.js'
import type { CoreClient } from './core.js'
import { removeKeptWorktree, worktreeInUse } from './git.js'

/**
 * D8/D9: the agent sessions this runner keeps for follow-ups: each one's worktree (left where its run made it,
 * `<workRoot>/<runKey>/<repo-slug>`) and Claude session, listed in `<workRoot>/kept-sessions.json`. A follow-up whose
 * context pack says `resume` takes its entry back; the sweep drops what core says is done (the item closed, its merge
 * request merged or closed, idle for 7 days) and the oldest beyond `keepWorktreesGb`.
 */
export const KeptSession = z.object({
  sessionId: SessionId,
  /** The run folder the worktree is in (the run that made it). */
  runKey: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  repoPath: z.string(),
  dir: z.string(),
  clone: z.string(),
  branch: z.string(),
  keptAt: z.string(),
})
export type KeptSession = z.infer<typeof KeptSession>

const Index = z.object({ sessions: z.array(KeptSession).default([]) })

export const keptIndexPath = (cfg: Pick<RunnerConfig, 'workRoot'>) => join(cfg.workRoot, 'kept-sessions.json')

/** Sessions a run of this process is using: the sweep leaves them alone. */
const busy = new Set<string>()
export const markBusy = (id: string) => void busy.add(id)
export const markIdle = (id: string) => void busy.delete(id)

/** Index writes of this process, one at a time. */
let chain: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn)
  chain = next.catch(() => undefined)
  return next
}

async function load(cfg: Pick<RunnerConfig, 'workRoot'>): Promise<KeptSession[]> {
  try {
    const parsed = Index.safeParse(JSON.parse(await readFile(keptIndexPath(cfg), 'utf8')))
    return parsed.success ? parsed.data.sessions : []
  } catch {
    return []
  }
}

async function save(cfg: Pick<RunnerConfig, 'workRoot'>, sessions: KeptSession[]): Promise<void> {
  await mkdir(cfg.workRoot, { recursive: true })
  const path = keptIndexPath(cfg)
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ sessions }, null, 1), { mode: 0o600 })
  await rename(tmp, path)
}

export const listKept = (cfg: Pick<RunnerConfig, 'workRoot'>) => load(cfg)

/** Records a kept session (replacing an entry with the same id). */
export function keepSession(cfg: Pick<RunnerConfig, 'workRoot'>, s: Omit<KeptSession, 'keptAt'>): Promise<void> {
  return serial(async () => {
    const list = (await load(cfg)).filter((k) => k.sessionId !== s.sessionId)
    list.push({ ...s, keptAt: new Date().toISOString() })
    await save(cfg, list)
  })
}

/** Takes a kept session out of the index to continue it (marked busy); null when this runner does not keep it. */
export function takeKept(cfg: Pick<RunnerConfig, 'workRoot'>, sessionId: string): Promise<KeptSession | null> {
  return serial(async () => {
    const list = await load(cfg)
    const found = list.find((k) => k.sessionId === sessionId) ?? null
    if (!found) return null
    markBusy(sessionId)
    await save(cfg, list.filter((k) => k.sessionId !== sessionId))
    return found
  })
}

/** Where Claude Code keeps its sessions (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
}

/** Removes the Claude session files of `sessionId` (`projects/<any>/<id>.jsonl` and its folder). */
export async function removeClaudeSession(sessionId: string, root = claudeProjectsDir()): Promise<void> {
  if (!SessionId.safeParse(sessionId).success) return
  for (const project of await readdir(root).catch(() => [] as string[])) {
    await rm(join(root, project, `${sessionId}.jsonl`), { force: true }).catch(() => undefined)
    await rm(join(root, project, sessionId), { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Drops one kept session: its worktree, local branch and Claude session. */
export async function dropKept(cfg: RunnerConfig, k: KeptSession, opts: { claudeRoot?: string } = {}): Promise<void> {
  await removeKeptWorktree(cfg, k)
  await removeClaudeSession(k.sessionId, opts.claudeRoot)
}

/** Disk use of a folder in bytes (`du -sk`); 0 when it cannot be read. */
export function diskUse(dir: string): Promise<number> {
  return new Promise((resolve) => {
    if (!existsSync(dir)) return resolve(0)
    execFile('du', ['-sk', dir], { timeout: 120_000 }, (err, stdout) => {
      const kb = Number(String(stdout).trim().split(/\s+/)[0])
      resolve(err || !Number.isFinite(kb) ? 0 : kb * 1024)
    })
  })
}

export type SweepDeps = {
  cfg: RunnerConfig
  core: Pick<CoreClient, 'keptSessions'>
  log?: (line: string) => void
  /** Disk use of a worktree (tests inject one). */
  size?: (dir: string) => Promise<number>
  claudeRoot?: string
}

/**
 * D9 housekeeping (the service loop runs it every 30 minutes): forgets entries whose worktree is gone, keeps the newest
 * within `keepWorktreesGb` (dropping the oldest beyond it), then asks core which of the rest to drop and drops those.
 * Sessions in use are never touched. Returns the ids dropped.
 */
export async function sweepKept(deps: SweepDeps): Promise<string[]> {
  const { cfg } = deps
  const log = deps.log ?? (() => undefined)
  const size = deps.size ?? diskUse
  const all = await serial(() => load(cfg))
  if (!all.length) return []
  const present = all.filter((k) => existsSync(k.dir))
  const idle = present.filter((k) => !busy.has(k.sessionId) && !worktreeInUse(k.dir))
  // Newest first: the oldest go over the cap first.
  const byAge = [...idle].sort((a, b) => b.keptAt.localeCompare(a.keptAt))
  const cap = cfg.keepWorktreesGb * 1024 ** 3
  const overCap: KeptSession[] = []
  let used = 0
  for (const k of byAge) {
    used += await size(k.dir)
    if (used > cap) overCap.push(k)
  }
  const capIds = new Set(overCap.map((k) => k.sessionId))
  const remaining = idle.filter((k) => !capIds.has(k.sessionId))
  const gone = all.filter((k) => !existsSync(k.dir)).map((k) => k.sessionId)
  let drop: string[] = []
  try {
    ;({ drop } = await deps.core.keptSessions({ kept: remaining.map((k) => k.sessionId), dropped: [...capIds, ...gone] }))
  } catch (err) {
    log(`yoda-runner: kept sessions not checked with core (${err instanceof Error ? err.message : String(err)})`)
  }
  const dropIds = new Set([...capIds, ...drop])
  const toDrop = idle.filter((k) => dropIds.has(k.sessionId))
  for (const k of toDrop) {
    await dropKept(cfg, k, { claudeRoot: deps.claudeRoot })
    log(`yoda-runner: dropped the kept worktree of session ${k.sessionId} (${capIds.has(k.sessionId) ? 'disk cap' : 'done'})`)
  }
  const removed = new Set([...toDrop.map((k) => k.sessionId), ...gone])
  if (removed.size) await serial(async () => save(cfg, (await load(cfg)).filter((k) => !removed.has(k.sessionId))))
  return [...dropIds]
}
