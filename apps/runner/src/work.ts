import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { ARTIFACT_MAX_BYTES, ARTIFACT_MAX_FILES, artifactFormatOf, artifactNotes, splitAgentResult, type AgentResult, type RunnerCapability, type RunUsage } from '@yoda/shared'
import { withMcpConfigFile, type RunnerConfig } from './config.js'
import { McpToolError, type CoreClient, type RunCode } from './core.js'
import type { Executor, ExecutorResult } from './executors/index.js'
import { commitLeftovers, EnvironmentError, hasNewCommits, prepareWorkspace, pushBranch, scrub, type Workspace } from './git.js'
import { buildAgentPrompt, buildPrompt } from './prompt.js'
import { SessionSink, type SinkOptions } from './session.js'

export type WorkDeps = {
  cfg: RunnerConfig
  core: CoreClient
  executor: Executor
  log?: (line: string) => void
  /** Aborted when the runner stops: the executor is aborted and the run released (`failed: false`). */
  signal?: AbortSignal
  /** Options for sending the agent's steps to core (tests inject `fetch`); `false` sends none. */
  session?: Partial<SinkOptions> | false
}

/** A task to claim, or a run the loop already claimed. `capability` (from the task list) is a fallback for the pack's. */
export type WorkTarget =
  | { taskId: string; capability?: RunnerCapability }
  /** `leaseExpiresAt` (from the claim) sets the heartbeat interval. */
  | { runId: string; alreadyClaimed: true; capability?: RunnerCapability; leaseExpiresAt?: string }

export type WorkResult =
  | { status: 'submitted'; runId: string; outcome: string; mrUrl: string | null }
  /** The agent asked a person, or core ended the run meanwhile (`run_not_active`): nothing pushed or released. */
  | { status: 'parked'; runId: string }
  | { status: 'failed'; runId: string; error: string }
  /**
   * This machine could not work the run (see `EnvironmentError`): released with `failed: false` (reason
   * `runner_environment: …`), so it is no strike. `fatal`: no run can succeed here until the runner is fixed.
   */
  | { status: 'environment'; runId: string; error: string; fatal: boolean }
  /** The task was cancelled, reassigned, superseded or done meanwhile: released with `failed: false`. */
  | { status: 'unavailable'; runId: string }
  /** The runner stopped: released with `failed: false`. */
  | { status: 'stopped'; runId: string }

/** The longest time between heartbeats. */
export const HEARTBEAT_MS = 60_000
const HEARTBEAT_MIN_MS = 5_000

/** Heartbeat every 60 s, or a third of the lease when that is shorter (never under 5 s). */
export function heartbeatInterval(leaseExpiresAt: string | undefined, now = Date.now()): number {
  const left = leaseExpiresAt ? Date.parse(leaseExpiresAt) - now : Number.NaN
  if (!(left > 0)) return HEARTBEAT_MS
  return Math.max(HEARTBEAT_MIN_MS, Math.min(HEARTBEAT_MS, Math.floor(left / 3)))
}
/** Added to a code run's result when the agent made no commits: nothing was pushed and no merge request opened. */
export const NO_CODE_CHANGES = 'ไม่มีการเปลี่ยนแปลงโค้ด: agent ไม่ได้ commit จึงไม่มี merge request / No code changes: the agent made no commits, so no merge request was opened.'
const LEFTOVERS_MESSAGE = 'yoda: uncommitted changes from agent run'
/** Capabilities whose result is a merge request; the others submit their summary only. */
const CODE_CAPABILITIES: RunnerCapability[] = ['code-change']

const runNotActive = (err: unknown) => err instanceof McpToolError && err.code === 'invalid_state' && err.reason === 'run_not_active'
const taskUnavailable = (err: unknown) => err instanceof McpToolError && err.code === 'invalid_state' && err.reason === 'task_unavailable'

/** An error for `release_task`: one line, no clone credentials or runner token, at most 500 chars. */
export function shortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const text = scrub(raw)
    .replace(/yoda_rt_[A-Za-z0-9_-]+/g, 'yoda_rt_…')
    .replace(/\s+/g, ' ')
    .trim()
  return (text || 'runner error').slice(0, 500)
}

// Git operations on one clone (fetch, worktree add / remove, push) run one at a time.
const repoLocks = new Map<string, Promise<unknown>>()
function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const settled = next.catch(() => undefined)
  repoLocks.set(key, settled)
  void settled.then(() => {
    if (repoLocks.get(key) === settled) repoLocks.delete(key)
  })
  return next
}

/** A file name safe to write in `in/`: no path, no control characters (Thai is kept). */
export function safeName(name: string): string {
  const base = basename(name.replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120)
  return base || 'file'
}

/** Files under `dir` (two levels deep, no hidden ones), as paths relative to it, sorted. */
async function listFiles(dir: string, depth = 2): Promise<string[]> {
  const out: string[] = []
  const walk = async (rel: string, level: number) => {
    const entries = await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const p = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory() && level < depth) await walk(p, level + 1)
      else if (e.isFile()) out.push(p)
    }
  }
  await walk('', 0)
  return out.sort()
}

/**
 * Hands back the files the agent wrote in `out/` (core 1.24+, `attach_artifact`): known formats only, at most
 * `ARTIFACT_MAX_FILES` and 20 MB each, originals before their PDF renders (so `previewOf` finds them), titled from the
 * result note's `artifacts`. Returns what was attached and what was skipped (for the report).
 */
export async function uploadOutFiles(
  core: Pick<CoreClient, 'attachArtifact'>,
  runId: string,
  runDir: string,
  report: string,
  log: (line: string) => void,
): Promise<{ attached: string[]; skipped: string[] }> {
  const outDir = join(runDir, 'out')
  const notes = new Map(artifactNotes(report).map((n) => [n.file.replace(/^\.?\/?out\//, '').replace(/^\.\//, ''), n]))
  const files = (await listFiles(outDir)).filter((f) => artifactFormatOf(f))
  const skipped = (await listFiles(outDir)).filter((f) => !artifactFormatOf(f)).map((f) => `${f} (unknown format)`)
  // Originals first, PDF renders after.
  files.sort((a, b) => Number(!!notes.get(a)?.previewOf) - Number(!!notes.get(b)?.previewOf) || a.localeCompare(b))
  const attached: string[] = []
  for (const f of files) {
    if (attached.length >= ARTIFACT_MAX_FILES) {
      skipped.push(`${f} (over ${ARTIFACT_MAX_FILES} files)`)
      continue
    }
    const path = join(outDir, f)
    const size = (await stat(path)).size
    if (size > ARTIFACT_MAX_BYTES || size === 0) {
      skipped.push(`${f} (${size === 0 ? 'empty' : 'over 20 MB'})`)
      continue
    }
    const note = notes.get(f)
    const previewOf = note?.previewOf?.replace(/^\.?\/?out\//, '')
    try {
      await core.attachArtifact({
        runId,
        fileName: basename(f),
        title: note?.title,
        contentBase64: (await readFile(path)).toString('base64'),
        ...(previewOf ? { previewOf: basename(previewOf) } : {}),
      })
      attached.push(f)
      log(`run ${runId}: attached ${f}`)
    } catch (err) {
      skipped.push(`${f} (${shortError(err)})`)
      log(`run ${runId}: could not attach ${f}: ${shortError(err)}`)
    }
  }
  return { attached, skipped }
}

/** The work item's title from the context pack (`# Work item` then `**title**`), for the MR title. */
function mrTitle(packText: string, summary: string): string {
  const m = /^# Work item\s*\n+\*\*(.+?)\*\*/m.exec(packText)
  const title = (m?.[1] ?? summary.split('\n')[0] ?? '').trim()
  return (title || 'Yoda runner change').slice(0, 200)
}

/**
 * The repo this run works. The first version works one repo per run: the first with a default branch. The
 * context pack carries no MR state, so "the first without a merged MR" cannot be told apart yet.
 */
function pickRepo(code: RunCode): { repo: RunCode['repos'][number] | undefined; note: string | null } {
  const repo = code.repos.find((r) => r.defaultBranch) ?? code.repos[0]
  const others = code.repos.filter((r) => r !== repo).map((r) => r.path)
  const note = repo && others.length ? `Note: this runner works one repository per run; it worked ${repo.path} only (also linked: ${others.join(', ')}).` : null
  return { repo, note }
}

class Stop extends Error {
  constructor(readonly result: WorkResult) {
    super(result.status)
  }
}

/**
 * Works one task end to end: claim (unless already claimed), heartbeats (see `heartbeatInterval`), context pack,
 * a worktree for the run's repo, the executor, then push + MR (code changes with new commits) and
 * `submit_result`. A parked or ended run stops with nothing pushed; a task no longer available, a stop and a
 * failure of this machine (`EnvironmentError`, e.g. the executor is not installed) are released `failed: false`;
 * a failure of the agent's work (executor not ok, push refused) is released `failed: true` (a strike).
 * The worktree is always removed and the heartbeat stopped. A claim refusal is thrown (`McpToolError`).
 */
export async function workTask(deps: WorkDeps, target: WorkTarget): Promise<WorkResult> {
  const { cfg, core, executor } = deps
  const log = deps.log ?? (() => undefined)
  const claimed = 'runId' in target ? { runId: target.runId, leaseExpiresAt: target.leaseExpiresAt } : await core.claimTask({ taskId: target.taskId })
  const { runId } = claimed
  log(`run ${runId}: claimed`)

  const ended = new AbortController()
  const signal = deps.signal ? AbortSignal.any([deps.signal, ended.signal]) : ended.signal
  const heartbeat = setInterval(() => {
    core.heartbeat({ runId }).catch((err: unknown) => {
      if (runNotActive(err)) {
        log(`run ${runId}: no longer active in core (parked, expired or the task is no longer available); stopping`)
        ended.abort()
      } else {
        log(`run ${runId}: heartbeat failed: ${shortError(err)}`)
      }
    })
  }, heartbeatInterval(claimed.leaseExpiresAt))

  // The agent's steps for the task page; sending never fails or holds up the run (see SessionSink).
  const session = deps.session === false ? null : new SessionSink({ coreUrl: cfg.coreUrl, token: cfg.token, runId, log, ...deps.session })
  let workspace: Workspace | undefined
  let scratch: string | undefined
  /** An agent task's worktrees (one per repository) and its run folder. */
  const agentSpaces: { key: string; ws: Workspace }[] = []
  let agentRunDir: string | undefined
  let lockKey = ''
  /** Gives the run back. Every failure is logged here with its reason (the same text core records). */
  const release = async (failed: boolean, reason: string) => {
    if (failed) log(`run ${runId}: failed: ${reason}`)
    try {
      await core.releaseTask({ runId, failed, reason })
    } catch (err) {
      if (!runNotActive(err)) log(`run ${runId}: release failed: ${shortError(err)}`)
    }
  }
  const stopped = (): WorkResult => ({ status: 'stopped', runId })
  /**
   * A core call on the run. `run_not_active`: the run was parked or ended, stop without a release.
   * `task_unavailable`: the task was cancelled, reassigned or done meanwhile, give the run back without a strike.
   */
  const onRun = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      if (runNotActive(err)) throw new Stop({ status: 'parked', runId })
      if (taskUnavailable(err)) {
        await release(false, 'task_unavailable')
        throw new Stop({ status: 'unavailable', runId })
      }
      throw err
    }
  }

  try {
    const pack = await onRun(() => core.getContextPack({ runId }))
    if ((pack.capability ?? target.capability) === 'agent') {
      // An agent task: read-only worktrees of every repository, the agent profile, a report back. Nothing is pushed.
      const agent = pack.agent ?? { presetKey: 'custom', outputs: ['report'], exec: false, web: false, timeoutMinutes: 30, maxCostUsd: 2, artifactFormat: null, needs: [] as string[], inputs: [] as { id: string; fileName: string }[], agendaId: null }
      const runDir = join(cfg.workRoot, runId)
      agentRunDir = runDir
      const repoDirs: { path: string; dir: string }[] = []
      for (const r of pack.code.repos) {
        if (!r.defaultBranch) continue
        const ws = await withRepoLock(r.path, () => prepareWorkspace(cfg, r, pack.code.branch, { runId, detach: true }))
        agentSpaces.push({ key: r.path, ws })
        repoDirs.push({ path: r.path, dir: relative(runDir, ws.dir) })
      }
      await mkdir(runDir, { recursive: true }).catch((err: unknown) => {
        throw new EnvironmentError(`cannot create ${runDir}: ${err instanceof Error ? err.message : String(err)}`)
      })
      if (deps.signal?.aborted) {
        await release(false, 'runner_stopped')
        return stopped()
      }
      const withPatch = agent.outputs.includes('patch')
      const knowledge = agent.outputs.includes('knowledge')
      const withFiles = agent.outputs.includes('artifact')
      const inputs = agent.inputs ?? []
      // Input files go to in/ (binary, for office and data tools); the agent writes files to hand back in out/.
      if (inputs.length) {
        await mkdir(join(runDir, 'in'), { recursive: true })
        for (const f of inputs) {
          const file = await onRun(() => core.readAttachment({ runId, attachmentId: f.id, binary: true }))
          if (file.contentBase64 !== undefined) await writeFile(join(runDir, 'in', safeName(file.fileName)), Buffer.from(file.contentBase64, 'base64'))
        }
      }
      if (withFiles) await mkdir(join(runDir, 'out'), { recursive: true })
      const toolRules = (agent.needs ?? []).flatMap((t) => cfg.agentTools?.[t] ?? [])
      const result: ExecutorResult = await withMcpConfigFile(cfg, (mcpConfigPath) =>
        executor.run({
          onSession: session?.push,
          dir: runDir,
          prompt: buildAgentPrompt(pack, runId, {
            exec: agent.exec,
            web: agent.web,
            withPatch,
            knowledge,
            repoDirs,
            files: withFiles ? (agent.artifactFormat ?? 'md') : null,
            inputs: inputs.map((f) => safeName(f.fileName)),
            meeting: !!agent.agendaId,
          }),
          mcpConfigPath,
          timeoutMs: Math.min(cfg.maxTurnsMinutes, agent.timeoutMinutes) * 60_000,
          signal,
          agent: { exec: agent.exec, web: agent.web, knowledge, files: withFiles || inputs.length > 0 || !!agent.agendaId, toolRules },
        }),
      )
      await session?.close()
      if (result.notStarted) throw new EnvironmentError(result.summary, true)
      if (ended.signal.aborted) {
        log(`run ${runId}: no longer active in core (cancelled or expired); stopping`)
        return { status: 'parked', runId }
      }
      if (!result.ok) {
        if (deps.signal?.aborted) {
          await release(false, 'runner_stopped')
          return stopped()
        }
        const error = shortError(result.summary || 'executor failed')
        await release(true, error)
        return { status: 'failed', runId, error }
      }
      let report = result.summary.trim() || 'Done.'
      const usage: RunUsage | undefined = result.usage
      const structured: AgentResult = splitAgentResult(report, { withPatch })
      if (withFiles) {
        const { attached, skipped } = await onRun(() => uploadOutFiles(core, runId, runDir, report, log))
        if (skipped.length) {
          const note = `\n\nFiles not attached: ${skipped.join('; ')}`
          report += note
          structured.report = [...(structured.report + note)].slice(0, 50000).join('')
        }
        if (!attached.length) structured.partial = structured.partial ?? 'No file was handed back (nothing usable in out/).'
      }
      const { outcome } = await onRun(() =>
        core.submitResult({ runId, text: report.slice(0, 50000), agent: structured, ...(usage ? { usage } : {}) }),
      )
      log(`run ${runId}: report submitted (${outcome})`)
      return { status: 'submitted', runId, outcome, mrUrl: null }
    }
    const { repo, note } = pickRepo(pack.code)
    // The pack's capability is core's word for it; without one (an older core), a run with a repo is code.
    const capability = pack.capability ?? target.capability
    const code = capability ? (CODE_CAPABILITIES as string[]).includes(capability) : !!repo
    let dir: string
    if (repo) {
      lockKey = repo.path
      // Runs that push nothing work on a detached HEAD, so they never hold the work item's branch.
      workspace = await withRepoLock(lockKey, () => prepareWorkspace(cfg, repo, pack.code.branch, { runId, detach: !code }))
      dir = workspace.dir
    } else if (code) {
      throw new Error('no repository is linked to this work item')
    } else {
      scratch = join(cfg.workRoot, runId, 'scratch')
      await mkdir(scratch, { recursive: true }).catch((err: unknown) => {
        throw new EnvironmentError(`cannot create ${scratch}: ${err instanceof Error ? err.message : String(err)}`)
      })
      dir = scratch
    }

    if (deps.signal?.aborted) {
      await release(false, 'runner_stopped')
      return stopped()
    }

    const result: ExecutorResult = await withMcpConfigFile(cfg, (mcpConfigPath) =>
      executor.run({ dir, prompt: buildPrompt(pack, runId), mcpConfigPath, timeoutMs: cfg.maxTurnsMinutes * 60_000, signal, onSession: session?.push }),
    )
    await session?.close()
    if (result.notStarted) throw new EnvironmentError(result.summary, true)
    if (ended.signal.aborted || result.needsHuman) {
      log(`run ${runId}: waiting for a person`)
      return { status: 'parked', runId }
    }
    if (!result.ok) {
      if (deps.signal?.aborted) {
        await release(false, 'runner_stopped')
        return stopped()
      }
      const error = shortError(result.summary || 'executor failed')
      await release(true, error)
      return { status: 'failed', runId, error }
    }
    // The agent may have asked a person without the marker: core parked the run, so nothing is pushed.
    await onRun(() => core.heartbeat({ runId })).catch((err: unknown) => {
      if (err instanceof Stop) throw err
      log(`run ${runId}: heartbeat failed: ${shortError(err)}`)
    })

    let mrUrl: string | null = null
    if (code && repo && workspace) {
      const ws = workspace
      const base = `origin/${repo.defaultBranch}`
      await commitLeftovers(ws.dir, LEFTOVERS_MESSAGE)
      if (await hasNewCommits(ws.dir, base)) {
        await withRepoLock(lockKey, () => pushBranch(ws.dir, pack.code.branch, repo.defaultBranch!))
        log(`run ${runId}: pushed ${pack.code.branch}`)
        const mr = await onRun(() =>
          core.openMergeRequest({
            runId,
            repoId: repo.repoId,
            sourceBranch: pack.code.branch,
            title: mrTitle(pack.text, result.summary),
            description: result.summary.slice(0, 20000),
          }),
        )
        mrUrl = mr.url
        log(`run ${runId}: merge request ${mr.url}`)
      }
    }

    // A code step whose agent changed nothing is done all the same: say so, so nobody waits for a merge request.
    const noChanges = code && !mrUrl ? NO_CODE_CHANGES : null
    const text = [result.summary.trim() || 'Done.', mrUrl ? `Merge request: ${mrUrl}` : null, noChanges, note].filter(Boolean).join('\n\n')
    const usage: RunUsage | undefined = result.usage
    const { outcome } = await onRun(() => core.submitResult({ runId, text: text.slice(0, 50000), ...(usage ? { usage } : {}) }))
    log(`run ${runId}: submitted (${outcome})${noChanges ? ', no code changes' : ''}`)
    return { status: 'submitted', runId, outcome, mrUrl }
  } catch (err) {
    if (err instanceof Stop) {
      log(`run ${runId}: run no longer active in core; stopping`)
      return err.result
    }
    const error = shortError(err)
    if (err instanceof EnvironmentError) {
      log(`run ${runId}: this runner cannot work it: ${error}`)
      await release(false, `runner_environment: ${error}`.slice(0, 500))
      return { status: 'environment', runId, error, fatal: err.fatal }
    }
    await release(true, error)
    return { status: 'failed', runId, error }
  } finally {
    clearInterval(heartbeat)
    await session?.close(0)
    if (workspace) {
      const ws = workspace
      await withRepoLock(lockKey, () => ws.cleanup())
    }
    if (scratch) await rm(join(cfg.workRoot, runId), { recursive: true, force: true }).catch(() => undefined)
    for (const { key, ws } of agentSpaces) await withRepoLock(key, () => ws.cleanup())
    if (agentRunDir) await rm(agentRunDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
