import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { startGitBroker, type GitBroker } from './git-broker.js'
import { claudeAutoModeSupport } from './executors/claude.js'
import { classifyGitRemote, giveBackOfErrno, redactGiveBack, type GiveBackCategory, type GiveBackCause, ARTIFACT_MAX_BYTES, ARTIFACT_MAX_FILES, artifactFormatOf, artifactMaxFiles, artifactNotes, codeUnreadOf, evidenceContentType, evidenceUrlProblem, redactLog, splitAgentResult, splitDigest, type AgentResult, type PackSession, type RecordConventionInput, type SessionDigest, type RunnerCapability, type RunnerPartialCode, type RunTests, type RunUsage, type StepFile, UI_MOCKUP_CAPTURE_MINUTES } from '@yoda/shared'
import { withMcpConfigFile, type RunnerConfig } from './config.js'
import { McpToolError, type CoreClient, type RunCode } from './core.js'
import type { Executor, ExecutorInput, ExecutorResult } from './executors/index.js'
import { changedFiles, CodeUnreadable, commitLeftovers, EnvironmentError, remoteGitFailure, extractAtRef, fileAtRef, defaultBranchCommit, filesAtRef, treeAtRef, filesWithMarkers, finishMerge, hasNewCommits, headCommit, mergeBaseOf, mergeFolder, prepareMerge, prepareReadOnly, prepareWorkspace, startMerge, type MergeStart, pushBranch, refreshKeptWorkspace, RemoteMoved, releaseWorktree, resolutionDelta, reuseWorkspace, scrub, type Workspace } from './git.js'
import { dropKept, keepSession, markIdle, takeKept } from './kept.js'
import { backoffMs, isTransient, retryTransient, sleepFor, type Sleep } from './net.js'
import { loadRunState, removeRunState, saveRunState } from './runstate.js'
import { buildAgentPrompt, buildPrompt, followUpPrompt, type UpstreamCheckout, type AgentRepoDir } from './prompt.js'
import { contractFiles, detectCodegen, type Codegen } from './codegen.js'
import { writeXpContracts } from './xp-contracts.js'
import { SessionSink, type SinkOptions } from './session.js'
import { loadDevProfile, settingsProfile, touchesUi, type LoadedProfile } from './devprofile.js'
import { CHECK_ENV_NOTE, committedEnvNote, maskedEnvLikelyCause, swapInEnvFiles, vaultRoot, type EnvSwap } from './env-vault.js'
import { CODE_GIT_RULES, codeBashDenials, codeBuildRules, policyNote, type BuildHeld } from './build-tools.js'
import { agentChecksNote, bakeChecks, checkCommands, checkHome, fetchPaths, imageFor, inferChecks, installCheckTool, type CheckTool } from './check-tool.js'
import { ensureImage } from './sandbox-image.js'
import { advertisedTools, prepareToolSandbox, splitToolRules, type ToolSandbox } from './tool-sandbox.js'
import { childEnv } from './executors/types.js'
import { issueRefOf, leftoverCommitMessage, type LeftoverChange } from './commit-message.js'
import { checksSummary, planChecks, retryPrompt, runChecks, type Check, type ChecksPlan } from './verify.js'
import { SUPERVISOR_SERVER, agentTempDirs, committedEnv, incomingLinksOut, packageCaches, startSupervisor, type Escalate, type Supervisor } from './supervisor.js'
import { readSavings, saverForRun, tokenSaverFor, type TokenSaver } from './token-saver.js'
import { prepareBaseline, type BaselineRun } from './baseline.js'
import { APPROVAL_POLL_MS, approvalBinding, denialMessage, describeDecision } from './approvals.js'
import type { McpServerEntry } from './config.js'
import { resolutionNotes, resolveChecks } from './resolve.js'
import { captureMockups, captureNote, keepMockup, revisionPrompt, takeMockup, unpackPrototype, type MockupCapture, type RunContainer } from './mockup.js'

export type WorkDeps = {
  cfg: RunnerConfig
  core: CoreClient
  executor: Executor
  log?: (line: string) => void
  /** Aborted when the runner stops: the executor is aborted and the run released (`failed: false`), or kept. */
  signal?: AbortSignal
  /** Options for sending the agent's steps to core (tests inject `fetch`); `false` sends none. */
  session?: Partial<SinkOptions> | false
  /**
   * On a stop after the agent ran, keep the run for this runner (core holds it) instead of releasing it, so the
   * runner continues it after its restart (the service loop sets this; `work <id>` does not).
   */
  holdOnStop?: boolean
  /** Waits between retries (tests replace it). */
  sleep?: Sleep
  /** Runs the UI mockup renderer's container commands (tests pass a fake engine). */
  container?: RunContainer
}

/** A task to claim, or a run the loop already claimed. `capability` (from the task list) is a fallback for the pack's. */
export type WorkTarget =
  | { taskId: string; capability?: RunnerCapability }
  /**
   * `leaseExpiresAt` (from the claim) sets the heartbeat interval; `holdUntil` bounds retries. `resume`: a run core
   * held for this runner, continued after a restart from its worktree and agent session (see runstate.ts).
   */
  | { runId: string; alreadyClaimed: true; capability?: RunnerCapability; leaseExpiresAt?: string; holdUntil?: string; resume?: boolean }

export type WorkResult =
  | { status: 'submitted'; runId: string; outcome: string; mrUrl: string | null }
  /** The agent asked a person, or core ended the run meanwhile (`run_not_active`): nothing pushed or released. */
  | { status: 'parked'; runId: string }
  | { status: 'failed'; runId: string; error: string }
  /**
   * This machine could not work the run (see `EnvironmentError`): released with `failed: false` (reason
   * `runner_environment: …`), so it is no strike. `fatal`: no run can succeed here until the runner is fixed.
   */
  | { status: 'environment'; runId: string; error: string; fatal: boolean; retryAt?: string }
  /** The task was cancelled, reassigned, superseded or done meanwhile: released with `failed: false`. */
  | { status: 'unavailable'; runId: string }
  /** The runner stopped: released with `failed: false`, or `kept` for this runner to continue after a restart. */
  | { status: 'stopped'; runId: string; kept?: boolean }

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
/** 1.70.0: added when a run on a branch that already had commits made none: its merge request is unchanged. */
export const noNewCommitsNote = (sha: string) =>
  `ไม่มี commit ใหม่ในรอบนี้: branch และ merge request ยังอยู่ที่ ${sha.slice(0, 12)} เหมือนเดิม / No new commits in this run: the branch and its merge request are unchanged (still at ${sha.slice(0, 12)}).`
export const NO_CODE_CHANGES = 'ไม่มีการเปลี่ยนแปลงโค้ด: agent ไม่ได้ commit จึงไม่มี merge request / No code changes: the agent made no commits, so no merge request was opened.'
/** Capabilities whose result is a merge request; the others submit their summary only. */
const CODE_CAPABILITIES: RunnerCapability[] = ['code-change']

const runNotActive = (err: unknown) => err instanceof McpToolError && err.code === 'invalid_state' && err.reason === 'run_not_active'
const taskUnavailable = (err: unknown) => err instanceof McpToolError && err.code === 'invalid_state' && err.reason === 'task_unavailable'
/** Core's `check_push` refusals (1.47.0): the branch was unlinked, the repo left the agent-write list, the task went away. */
const pushRefusedByCore = (err: unknown) =>
  err instanceof McpToolError && err.code === 'invalid_state' && ['branch_unlinked', 'import_not_writable', 'task_unavailable'].includes(err.reason ?? '')

/**
 * The give-back category of a run's failure, or null when it is the run's own failure (a strike). Security review of
 * 1.81.0 (M2): an `EnvironmentError` (this machine's) with the category the runner read from a structured field, or
 * else the category of a failed remote git command read from git's own stderr lines (`classifyGitRemote`). Any other
 * error, whatever its text says (a file named `error: 503.txt`), is the run's.
 */
export function giveBackCategoryOf(err: unknown): GiveBackCategory | null {
  const remote = remoteGitFailure(err)
  const fromGit = remote?.remote ? classifyGitRemote(remote.remote.stderr) : 'other'
  if (err instanceof EnvironmentError) return err.category ?? fromGit
  return fromGit === 'other' ? null : fromGit
}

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

/** A step file's path from core made safe under `in/`: a name, or `templates/<name>`; null for anything else. */
export function safeStepPath(path: string): string | null {
  const parts = path.split('/')
  if (parts.length === 1) return safeName(parts[0]!) === 'templates' ? null : safeName(parts[0]!)
  if (parts.length === 2 && parts[0] === 'templates') return `templates/${safeName(parts[1]!)}`
  return null
}

/**
 * Copies a step's files (core 1.30+, `files` of the context pack) into `inDir`, templates under `templates/`, with
 * `read_attachment` (binary). A file that cannot be fetched is skipped and named. Returns the files written.
 */
export async function copyStepFiles(
  core: Pick<CoreClient, 'readAttachment'>,
  runId: string,
  inDir: string,
  files: StepFile[],
  call: <T>(fn: () => Promise<T>) => Promise<T>,
  log: (line: string) => void,
): Promise<{ written: StepFile[]; failed: string[] }> {
  const written: StepFile[] = []
  const failed: string[] = []
  for (const f of files) {
    const path = safeStepPath(f.path)
    if (!path) {
      failed.push(f.path)
      continue
    }
    await mkdir(join(inDir, path.includes('/') ? 'templates' : ''), { recursive: true })
    try {
      const file = await call(() => core.readAttachment({ runId, attachmentId: f.id, binary: true }))
      if (file.contentBase64 === undefined) throw new Error('no content')
      await writeFile(join(inDir, path), Buffer.from(file.contentBase64, 'base64'))
      written.push({ ...f, path })
    } catch (err) {
      if (err instanceof Stop) throw err
      failed.push(f.path)
      log(`run ${runId}: could not copy ${f.path}: ${shortError(err)}`)
    }
  }
  return { written, failed }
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
/** Is `path` (resolved) inside `dir` (resolved), and `dir` itself no link? */
async function realPathInside(dir: string, path: string): Promise<boolean> {
  try {
    if (!(await lstat(dir)).isDirectory()) return false
    const [d, p] = await Promise.all([realpath(dir), realpath(path)])
    return p.startsWith(d + sep)
  } catch {
    return false
  }
}

export async function uploadOutFiles(
  core: Pick<CoreClient, 'attachArtifact'>,
  runId: string,
  runDir: string,
  report: string,
  log: (line: string) => void,
  /** A UI mockup (1.52): more files, and the titles the runner gave the files it captured. */
  opts: { maxFiles?: number; titles?: Record<string, string> } = {},
): Promise<{ attached: string[]; skipped: string[] }> {
  const outDir = join(runDir, 'out')
  const maxFiles = opts.maxFiles ?? ARTIFACT_MAX_FILES
  const notes = new Map(artifactNotes(report).map((n) => [n.file.replace(/^\.?\/?out\//, '').replace(/^\.\//, ''), n]))
  for (const [file, title] of Object.entries(opts.titles ?? {})) if (!notes.has(file)) notes.set(file, { file, title })
  const files = (await listFiles(outDir)).filter((f) => artifactFormatOf(f))
  const skipped = (await listFiles(outDir)).filter((f) => !artifactFormatOf(f)).map((f) => `${f} (unknown format)`)
  // Originals first, PDF renders after.
  files.sort((a, b) => Number(!!notes.get(a)?.previewOf) - Number(!!notes.get(b)?.previewOf) || a.localeCompare(b))
  const attached: string[] = []
  for (const f of files) {
    if (attached.length >= maxFiles) {
      skipped.push(`${f} (over ${maxFiles} files)`)
      continue
    }
    const path = join(outDir, f)
    // 1.99.0: a sandboxed tool (tool-sandbox.ts) writes in out/ too, and can make links: plain files only, under a
    // real out/ (a link is never followed out of the run folder).
    const st = await lstat(path).catch(() => null)
    if (!st?.isFile() || !(await realPathInside(outDir, path))) {
      skipped.push(`${f} (not a plain file)`)
      continue
    }
    const size = st.size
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
export function pickRepo(code: RunCode): { repo: RunCode['repos'][number] | undefined; note: string | null } {
  // Core 1.47+: an imported branch lives in one repo; that is the one to work.
  const found = code.imported ? code.repos.find((r) => r.repoId === code.imported!.repoId) : undefined
  // Core 1.67+: once the imported repository has its merge request, the ones still waiting come first.
  const imported = found && (found.pending !== false || !code.repos.some((r) => r.pending)) ? found : undefined
  // Core 1.67+: the repositories still waiting for the change come first (in the order of work); work the first.
  const repo = imported ?? code.repos.find((r) => r.pending && r.defaultBranch) ?? code.repos.find((r) => r.defaultBranch) ?? code.repos[0]
  const others = code.repos.filter((r) => r !== repo).map((r) => r.path)
  const waiting = code.repos.filter((r) => r !== repo && r.pending).map((r) => r.path)
  const note =
    repo && others.length
      ? waiting.length
        ? `Note: this run worked ${repo.path}; the next run works ${waiting.join(', ')} (one repository per run, in order).`
        : `Note: this runner works one repository per run; it worked ${repo.path} only (also linked: ${others.join(', ')}).`
      : null
  // D3 (core 1.45): a stream-mode item starts from, checks new commits against and never pushes its stream branch;
  // from here on that branch stands where the default branch does. The runner branch pattern still refuses any push
  // to a branch that is not the runner's own (the default branch included).
  return { repo: repo?.baseBranch ? { ...repo, defaultBranch: repo.baseBranch } : repo, note }
}

class Stop extends Error {
  constructor(readonly result: WorkResult) {
    super(result.status)
  }
}

/** Added to a code run's result when the runner's checks still fail (D12): the task waits for a person. */
export const TESTS_FAILING =
  'การตรวจของ runner ไม่ผ่าน (เทสต์/lint/typecheck): งานนี้รอคนตัดสิน ส่งต่อทั้งที่ไม่ผ่านได้โดยระบุเหตุผล หรือส่งให้ AI แก้อีกครั้ง / The runner\'s checks fail: a person decides (continue with a reason, or send it to the AI again).'

/** Usage of two agent sessions of one run, added up (a field missing on either side is dropped). */
function addUsage(a: RunUsage | undefined, b: RunUsage | undefined): RunUsage | undefined {
  if (!a || !b) return a ?? b
  const sum = (x?: number, y?: number) => (x === undefined || y === undefined ? undefined : x + y)
  return { model: b.model ?? a.model, inputTokens: sum(a.inputTokens, b.inputTokens), outputTokens: sum(a.outputTokens, b.outputTokens), costUsd: sum(a.costUsd, b.costUsd) }
}

/** The "Evidence" section of a code run's merge request (D13): the checks, and where the files are. */
export function evidenceSection(tests: RunTests): string {
  const head = tests.status === 'passing' ? '✅ checks pass' : tests.status === 'failing' ? '❌ checks fail (draft: a person decides)' : 'checks not run by the runner'
  const rows = tests.checks.map((c) => `| ${c.name} | \`${c.command.replace(/[|`]/g, ' ')}\` | ${c.ok ? 'pass' : 'fail'} |`)
  return [
    '## Evidence',
    '',
    `${head}${tests.retries ? `, after ${tests.retries} fix round(s)` : ''} · dev profile: ${tests.profile}`,
    ...(rows.length ? ['', '| check | command | result |', '|---|---|---|', ...rows] : []),
    ...(tests.evidence.length ? ['', `Files (${tests.evidence.length}) are on the work item in Yoda: ${tests.evidence.join(', ')}`] : []),
  ].join('\n')
}

/**
 * Attaches a code run's evidence (D13): the files in `dir` of an evidence type (screenshots, videos, text), at most 10,
 * 20 MB each, through `attach_artifact` with `evidence`. Returns the names attached; a failure is logged and skipped.
 */
export async function uploadEvidence(core: Pick<CoreClient, 'attachArtifact'>, runId: string, dir: string, log: (line: string) => void): Promise<string[]> {
  const files = (await listFiles(dir)).filter((f) => evidenceContentType(f)).sort()
  const attached: string[] = []
  for (const f of files) {
    if (attached.length >= ARTIFACT_MAX_FILES) break
    const path = join(dir, f)
    const size = (await stat(path)).size
    if (!size || size > ARTIFACT_MAX_BYTES) continue
    try {
      const bytes = await readFile(path)
      // Text and logs go redacted (tokens, keys, passwords, IDs); core redacts again.
      const content = evidenceContentType(f) === 'text/plain' ? Buffer.from(redactLog(bytes.toString('utf8')), 'utf8') : bytes
      await core.attachArtifact({ runId, fileName: basename(f), title: `หลักฐาน: ${basename(f)}`, contentBase64: content.toString('base64'), evidence: true })
      attached.push(basename(f))
    } catch (err) {
      log(`run ${runId}: could not attach evidence ${f}: ${shortError(err)}`)
    }
  }
  return attached
}

/** The message that continues an interrupted agent session (`--resume`). */
export const RESUME_PROMPT =
  'Your session was interrupted (a network or API error, or the runner restarted) and is now resumed in the same ' +
  'directory. Continue the task from where you left off. Check what you already did before repeating anything: ' +
  'files and commits in this directory, and the knowledge entries and progress notes you already posted (writing ' +
  'the same knowledge title again updates your draft; do not post duplicates). Then finish as the original ' +
  'instructions say.'

/** A hold this much longer than the lease means core waits for this runner (core 1.22+ with `holdHours` > 0). */
const HOLD_MARGIN_MS = 60_000

/**
 * Works one task end to end: claim (unless already claimed), heartbeats (see `heartbeatInterval`), context pack,
 * a worktree for the run's repo, the executor, then push + MR (code changes with new commits) and
 * `submit_result`. A parked or ended run stops with nothing pushed; a task no longer available, a stop and a
 * failure of this machine (`EnvironmentError`, e.g. the executor is not installed) are released `failed: false`;
 * a failure of the agent's work (executor not ok, push refused) is released `failed: true` (a strike).
 *
 * Network resilience: a call to core that fails on the network is retried with backoff until the run's hold
 * passes (see net.ts); an agent session that stopped on a network or API error is resumed (`--resume`, up to
 * `agentResumes` times) once core answers again. With `holdOnStop` and a hold from core, a stop keeps the run (its
 * worktree and session, `<runId>.run.json`) for this runner to continue after a restart (`resume`), instead of
 * releasing it. The worktree is otherwise always removed and the heartbeat stopped. A claim refusal is thrown.
 */
export async function workTask(deps: WorkDeps, target: WorkTarget): Promise<WorkResult> {
  const { cfg, core, executor } = deps
  const log = deps.log ?? (() => undefined)
  const sleep = deps.sleep ?? sleepFor
  const claimed =
    'runId' in target
      ? { runId: target.runId, leaseExpiresAt: target.leaseExpiresAt, holdUntil: target.holdUntil }
      : await core.claimTask({ taskId: target.taskId, files: true })
  const { runId } = claimed
  const resuming = 'runId' in target && !!target.resume
  log(`run ${runId}: ${resuming ? 'continuing after a restart' : 'claimed'}`)

  /** Until when core keeps the run for this runner (its hold, else its lease): retries stop there. */
  let liveUntil = Date.parse(claimed.holdUntil ?? claimed.leaseExpiresAt ?? '') || Date.now() + HEARTBEAT_MS * 5
  let held = !!claimed.holdUntil && !!claimed.leaseExpiresAt && Date.parse(claimed.holdUntil) - Date.parse(claimed.leaseExpiresAt) > HOLD_MARGIN_MS
  const noteLease = (r: { leaseExpiresAt: string; holdUntil?: string }) => {
    liveUntil = Date.parse(r.holdUntil ?? r.leaseExpiresAt) || liveUntil
    held = !!r.holdUntil && Date.parse(r.holdUntil) - Date.parse(r.leaseExpiresAt) > HOLD_MARGIN_MS
  }
  const until = new Date(0)
  const untilText = () => (until.setTime(liveUntil), until.toISOString())

  const ended = new AbortController()
  const signal = deps.signal ? AbortSignal.any([deps.signal, ended.signal]) : ended.signal
  let offline = false
  const wentOffline = (err: unknown) => {
    if (offline) return
    offline = true
    log(`run ${runId}: cannot reach core (${shortError(err)}); core keeps the run until ${untilText()}, retrying`)
  }
  const backOnline = () => {
    if (!offline) return
    offline = false
    log(`run ${runId}: core is reachable again`)
  }
  const heartbeat = setInterval(() => {
    core
      .heartbeat({ runId })
      .then((r) => {
        noteLease(r)
        backOnline()
      })
      .catch((err: unknown) => {
        if (runNotActive(err)) {
          log(`run ${runId}: no longer active in core (parked, expired or the task is no longer available); stopping`)
          ended.abort()
        } else if (isTransient(err)) {
          wentOffline(err)
        } else {
          log(`run ${runId}: heartbeat failed: ${shortError(err)}`)
        }
      })
  }, heartbeatInterval(claimed.leaseExpiresAt))

  // The agent's steps for the task page; sending never fails or holds up the run (see SessionSink).
  const session = deps.session === false ? null : new SessionSink({ coreUrl: cfg.coreUrl, token: cfg.token, runId, log, ...deps.session })
  /** A core call, retried on the network until the run's hold passes (net.ts). */
  const retry = <T>(fn: () => Promise<T>) =>
    retryTransient(fn, { until: () => liveUntil, signal: deps.signal, sleep, onRetry: wentOffline, onRecovered: backOnline })

  let workspace: Workspace | undefined
  let scratch: string | undefined
  /** A workflow step's in/ (its files) and out/ (a filled template), beside the worktree. */
  let stepIn: string | undefined
  /** 1.112.0: other projects' contract files for this run. */
  let xpDir: string | undefined
  let stepOut: string | undefined
  /** A code run's evidence folder (D13), beside the worktree. */
  let evidenceDir: string | undefined
  /** An agent task's worktrees (one per repository) and its run folder. */
  const agentSpaces: { key: string; ws: Workspace }[] = []
  let agentRunDir: string | undefined
  /** A UI mockup's run folder kept for a revision round (1.52). */
  let keptMockDir: string | undefined
  let lockKey = ''
  /** Kept for this runner to continue after a restart: nothing is removed. */
  let kept = false
  /**
   * D8: the agent session the run works in (the run id, or a kept session it continues), the run folder its worktree
   * is in, the code run's session from core, and whether the worktree and session are kept for a follow-up.
   */
  let agentSession = runId
  let worktreeKey = runId
  let packSession: PackSession | undefined
  let continued: string | null = null
  let keepForFollowUp = false
  let keptBranch = ''
  /** 1.79.0: the agent's `yoda-check` for this run (removed when the run ends, with its home and log). */
  let checkTool: CheckTool | null = null
  /** 1.99.0: an agent task's sandboxed tool tags (`yoda-check run`, tool-sandbox.ts). */
  let toolSandbox: ToolSandbox | null = null
  /** 1.80.0: the run's supervisor (a code run's permission prompts), its MCP server, and when the agent's time ends. */
  let supervisor: Supervisor | null = null
  /**
   * The owner's decision on the re-review of PR #170 (R1, R2): every .env file of the run's folders is its masked copy
   * for the whole run (env-vault.ts); the real ones are put back in \`finally\`, on exit, or at the next start.
   */
  let envSwap: EnvSwap | null = null
  const maskEnvFiles = (groups: { dir: string; values?: readonly { name: string; value: string }[] }[]) => {
    const swap = swapInEnvFiles({ dirs: groups, root: vaultRoot(cfg.workRoot), runId })
    if (swap.masked.length) log(`run ${runId}: ${swap.masked.length} .env file(s) masked for the run; the real ones wait in the runner's vault until it ends`)
    if (swap.tracked.length) log(`run ${runId}: .env file(s) git tracks are masked too, hidden from git until the run ends (git that could print them from the history asks a person): ${swap.tracked.map((p) => relative(cfg.workRoot, p)).join(', ')}`)
    return swap
  }
  /**
   * Re-review 3 of PR #170, L1: a repository of the run that commits a .env file (index or history) gets a note on the
   * task page, once a run: masking does not hide values git holds, and \`yoda-check run\`'s git rule is only a speed bump.
   */
  let committedNoted = false
  const noteCommittedEnv = async (dirs: readonly string[]) => {
    if (committedNoted) return
    const found = [...new Set(dirs.flatMap((d) => {
      const c = committedEnv(d)
      return typeof c === 'string' ? [] : c.map((p) => (dirs.length > 1 ? relative(cfg.workRoot, join(d, p)) : p))
    }))]
    if (!found.length) return
    committedNoted = true
    log(`run ${runId}: the repository commits .env file(s) (${found.join(', ')}): the task page says to rotate and remove them`)
    await onRun(() => core.postProgress({ runId, note: committedEnvNote(found) })).catch((err: unknown) => {
      if (err instanceof Stop) throw err
    })
  }
  /** 1.82.0: the agent's fetch, pull and push of its task branch, by the runner (git-broker.ts). */
  let gitBroker: GitBroker | null = null
  /** 1.82.0: Claude Code auto mode for this run: asked for and possible (`ok`), or why not; then whether it took. */
  let autoMode: { ok: boolean; why: string } | null = null
  let autoActive: { active: boolean; why?: string } | null = null
  /** 1.81.0: the run's token saver (pinned when the runner started) and the file of its savings. */
  let saver: TokenSaver | null = null
  /** 1.83.0: the run's agent baseline, once the context pack named it. */
  let baseline: BaselineRun | null = null
  let saverDb: string | null = null
  let mcpExtra: Record<string, McpServerEntry> = {}
  /** 1.80.0: the check image of a code run (by its toolchain), what its engine needs, and why it could not be had. */
  let checkImage: string | null = null
  let engineEnv: Record<string, string> = {}
  let imageCleanup: (() => Promise<void>) | null = null
  let sandboxNote: string | null = null
  let agentUntil = 0
  let decisionsReported = false
  /** 1.82.0: approvals of this run nobody answered in time (the agent may then stop for one: `await_approval`). */
  let expiredApprovals = 0
  /** Core 1.47+: the run works on a branch imported into the work item (not a `yoda/…` one). */
  let isImported = false
  /** Gives the run back. Every failure is logged here with its reason (the same text core records). */
  const release = async (failed: boolean, reason: string, cause?: GiveBackCause): Promise<string | undefined> => {
    if (failed) log(`run ${runId}: failed: ${reason}`)
    try {
      const out = await retry(() => core.releaseTask({ runId, failed, reason, ...(cause ? { cause } : {}) }))
      return out.retryAt
    } catch (err) {
      if (!runNotActive(err)) log(`run ${runId}: release failed: ${shortError(err)}`)
      return undefined
    }
  }
  const stopped = (): WorkResult => ({ status: 'stopped', runId })
  /**
   * The runner is stopping after the agent ran. With a hold from core (and `holdOnStop`, the service loop), the run
   * is kept: core waits for this runner, which continues it after its restart; otherwise it is released.
   */
  const stopping = async (): Promise<WorkResult> => {
    if (deps.holdOnStop && held && Date.now() < liveUntil) {
      kept = true
      log(`run ${runId}: stopped; core keeps the run for this runner until ${untilText()}, and it continues after a restart`)
      return { status: 'stopped', runId, kept: true }
    }
    await release(false, 'runner_stopped')
    return stopped()
  }
  /** The run cannot be continued here (worktree or session gone): released without a strike, with a handover. */
  const lost = async (why: string): Promise<WorkResult> => {
    log(`run ${runId}: cannot continue it here (${why}); released, the next run gets its progress`)
    await release(false, `runner_lost_state: ${why}`)
    return { status: 'unavailable', runId }
  }
  /**
   * A core call on the run (retried on the network). `run_not_active`: the run was parked or ended, stop without a
   * release. `task_unavailable`: the task was cancelled, reassigned or done meanwhile, give the run back without a
   * strike.
   */
  const onRun = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await retry(fn)
    } catch (err) {
      if (runNotActive(err)) throw new Stop({ status: 'parked', runId })
      if (taskUnavailable(err)) {
        await release(false, 'task_unavailable')
        throw new Stop({ status: 'unavailable', runId })
      }
      throw err
    }
  }
  /**
   * Waits until core answers (a heartbeat, which also revives the run if core held it): true when it did; false when
   * the run ended, the runner stopped, or the hold passed.
   */
  const waitForCore = async (): Promise<boolean> => {
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        noteLease(await core.heartbeat({ runId }))
        backOnline()
        return true
      } catch (err) {
        if (runNotActive(err)) {
          ended.abort()
          return false
        }
        if (!isTransient(err)) return false
        wentOffline(err)
        if (Date.now() + backoffMs(attempt) > liveUntil) return false
        await sleep(backoffMs(attempt), signal)
      }
    }
    return false
  }
  /**
   * 1.80.0: what the supervisor's policy does not decide goes to core (a standing approval, Yoda's AI, a person), and
   * the agent waits for the answer: at most `approvalWaitMinutes`, never past its own time (a minute is kept for it to
   * carry on). The answer must be for this exact call (its binding); a timeout is a refusal with the reason.
   */
  const askCore = async (repoId: string | undefined, req: Parameters<Escalate>[0], local: Parameters<Escalate>[1]): Promise<Awaited<ReturnType<Escalate>>> => {
    const tool = req.tool_name
    // (1.87.0: Monitor runs a shell command too.)
    const text = escalatedText(req)
    if ('deny' in text) return { behavior: 'deny', message: text.deny }
    const command = text.command
    const purpose = typeof req.input.description === 'string' ? req.input.description.slice(0, 500) : undefined
    // Security review L4: without Claude Code's id, a fresh key (one approval answers one call, never a later same one).
    const requestKey = (req.tool_use_id ?? `call:${randomUUID()}`).slice(0, 200)
    // The cwd is always the worktree (L3): the policy allows a `cd` only before reads it judges itself (1.95.2, never sent
    // here), and Claude Code returns there after each
    // command (CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR); a command line with a cd in it is shown to the decider whole.
    const binding = approvalBinding({ runId, tool, command, cwd: '.' })
    const deadline = Math.min(agentUntil - 60_000, Date.now() + cfg.approvalWaitMinutes * 60_000)
    let st = await retry(() => core.requestToolApproval({ runId, requestKey, ...(repoId ? { repoId } : {}), tool, command, normalized: local.normalized, cwd: '.', ...(purpose ? { purpose } : {}), why: local.why, ...(local.outside?.length ? { outside: local.outside } : {}), ...(local.linksOut ? { linksOut: true } : {}), ...(local.worktree && local.readRoots ? { worktree: local.worktree, readRoots: local.readRoots.slice(0, 60) } : {}), ...(local.envFree ? { envFree: true as const } : {}), ...(saver ? { tokenSavers: [{ name: saver.name, path: saver.path }] } : {}), waitSeconds: Math.max(0, Math.round((deadline - Date.now()) / 1000)) }))
    if (st.binding !== binding) return { behavior: 'deny', message: 'Not run: the approval core returned is for another call.' }
    if (st.status === 'pending') log(`run ${runId}: waiting for an approval of ${local.normalized.slice(0, 120)} (${local.why})`)
    while (st.status === 'pending') {
      if (Date.now() >= deadline || signal.aborted) {
        const id = st.approvalId
        st = await retry(() => core.toolApprovalStatus({ runId, approvalId: id, expire: true }))
        break
      }
      await sleep(Math.min(APPROVAL_POLL_MS, Math.max(1000, deadline - Date.now())), signal).catch(() => undefined)
      const id = st.approvalId
      st = await retry(() => core.toolApprovalStatus({ runId, approvalId: id }))
    }
    if (st.binding !== binding) return { behavior: 'deny', message: 'Not run: the approval core returned is for another call.' }
    if (st.status === 'expired') expiredApprovals++
    log(`run ${runId}: ${describeDecision(st)} for ${local.normalized.slice(0, 120)}`)
    return st.status === 'approved' ? { behavior: 'allow', updatedInput: req.input } : { behavior: 'deny', message: denialMessage(st) }
  }
  /** Approvals the agent waits for now: that time is not idle (`idleMinutes`). */
  let approvalsWaiting = 0
  const escalateToCore = (repoId: string | undefined): Escalate => async (req, local) => {
    approvalsWaiting++
    try {
      return await askCore(repoId, req, local)
    } finally {
      approvalsWaiting--
    }
  }
  /** The runner's own decisions of the run, once, to core (the task records every decision). An older core: skipped. */
  const reportDecisions = async () => {
    // 1.82.0: asked-for auto mode is reported even with no decisions (the timeline says why it was not used).
    const auto = autoActive ?? (autoMode ? { active: false, ...(autoMode.why ? { why: autoMode.why } : {}) } : null)
    if (!supervisor || decisionsReported || (!supervisor.local.size && !auto)) return
    decisionsReported = true
    const decisions = [...supervisor.local.values()].slice(0, 200)
    const saved = saver && saverDb && supervisor.rewritten() ? readSavings(saver, saverDb) : null
    if (saved) log(`run ${runId}: ${saved.name} saved ~${saved.savedTokens} tokens over ${saved.commands} command(s)`)
    await retry(() => core.reportToolDecisions({ runId, decisions, ...(saved ? { tokenSaver: saved } : {}), ...(auto ? { autoMode: auto } : {}) })).catch((err: unknown) => log(`run ${runId}: could not report the supervisor's decisions: ${shortError(err)}`))
  }
  /** A local protection failure has no pending question. Send only its path-free reason to Core. */
  const failExecutor = async (result: ExecutorResult): Promise<WorkResult> => {
    if (ended.signal.aborted) return { status: 'parked', runId }
    if (deps.signal?.aborted) return await stopping()
    await reportDecisions()
    const error = shortError(result.protectionFailure || result.summary || 'executor failed')
    await release(true, error)
    return { status: 'failed', runId, error }
  }
  /**
   * Runs the agent; when its session stops on a network or API error, waits for core and resumes the session (up
   * to `agentResumes` times). Time spent waiting does not count toward `timeoutMs`.
   */
  const runAgent = async (input: Omit<ExecutorInput, 'mcpConfigPath' | 'session' | 'onSession'>, resumeFirst: boolean, followUp?: string): Promise<ExecutorResult> => {
    let resume = resumeFirst
    let budget = input.timeoutMs
    for (let resumes = 0; ; resumes++) {
      await saveRunState(cfg, { runId, sessionStarted: true, ...(agentSession !== runId ? { sessionId: agentSession } : {}), ...(worktreeKey !== runId ? { worktreeKey } : {}) })
      const started = Date.now()
      // A follow-up (the runner's failed checks, D12) continues the session with its own message, once.
      const prompt = resume ? (resumes === 0 && followUp ? followUp : RESUME_PROMPT) : input.prompt
      agentUntil = started + Math.max(60_000, budget)
      const result = await withMcpConfigFile(
        cfg,
        (mcpConfigPath) => executor.run({ ...input, onSession: session?.push, prompt, timeoutMs: Math.max(60_000, budget), idleMs: cfg.idleMinutes * 60_000, waiting: () => approvalsWaiting > 0, mcpConfigPath, session: { id: agentSession, resume }, ...(baseline ? { baseline: { args: baseline.args, dir: baseline.dir } } : {}) }),
        mcpExtra,
      )
      budget -= Date.now() - started
      if (!result.retryable || signal.aborted || resumes >= cfg.agentResumes) return result
      log(`run ${runId}: the agent stopped on a network or API error (${shortError(result.summary)}); resuming it when the network is back (${resumes + 1}/${cfg.agentResumes})`)
      if (!(await waitForCore())) return result
      // The API may still be down while core answers: give it a moment, longer each time.
      await sleep(backoffMs(resumes + 2), signal)
      if (signal.aborted) return result
      resume = true
    }
  }

  try {
    const state = resuming ? await loadRunState(cfg, runId) : null
    if (resuming && !state) return await lost('no local state for the run')
    if (state?.sessionId) agentSession = state.sessionId
    if (state?.worktreeKey) worktreeKey = state.worktreeKey
    // A run continued after a restart: core held it; the heartbeat revives it before anything else.
    if (resuming && !(await waitForCore())) {
      if (ended.signal.aborted) return { status: 'parked', runId }
      return await lost('core could not be reached before the hold passed')
    }
    const pack = await onRun(() => core.getContextPack({ runId }))
    // 1.83.0: the agent baseline (baseline.ts): checked and cached; null when there is none or it cannot be used.
    baseline = await prepareBaseline(cfg, pack, runId, (id) => onRun(() => core.getAgentBaseline({ runId: id })), log)
    if ((pack.capability ?? target.capability) === 'agent') {
      // An agent task: read-only worktrees of every repository, the agent profile, a report back. Nothing is pushed.
      const agent = pack.agent ?? { presetKey: 'custom', outputs: ['report'], exec: false, web: false, maxCostUsd: 2, artifactFormat: null, needs: [] as string[], inputs: [] as { id: string; fileName: string }[], agendaId: null, write: null, files: undefined as StepFile[] | undefined }
      // A UI mockup revision (1.52): continue the earlier round's folder and agent session when this runner kept them.
      const mockup = 'mockup' in agent ? (agent.mockup ?? null) : null
      const keptMock = !resuming && mockup?.revisionOf ? await takeMockup(cfg, mockup.revisionOf) : null
      if (keptMock) {
        worktreeKey = keptMock.runKey
        agentSession = keptMock.sessionId
        log(`run ${runId}: continuing the kept mockup session of round ${mockup!.round - 1}`)
      }
      const runDir = join(cfg.workRoot, worktreeKey)
      agentRunDir = runDir
      // A write task (phase 5): this runner must have opted in; its one repository gets a worktree on the task's branch.
      const write = agent.write ?? null
      if (write && !cfg.agentWrite) throw new EnvironmentError('this runner does not take write tasks (agentWrite is off in its config)')
      // A conflict resolution (phase D): the write branch starts from the item branch, and the target is merged in.
      const resolve = 'resolve' in agent ? (agent.resolve ?? null) : null
      if (resolve && !write) throw new Error('a conflict resolution without its branch')
      const repoDirs: AgentRepoDir[] = []
      // 1.122.2: the item's open merge requests (core 1.122.2+): each is checked out at its head commit instead of the
      // default branch. A task that reviews them ends when one cannot be read: a report on other code is no review.
      const review = write ? null : (pack.code.review ?? null)
      if (review?.required && (review.missing.length || !review.merges.length)) {
        const m = review.missing[0]
        throw new CodeUnreadable(codeUnreadOf(m?.why) ?? (m ? 'code_unreadable' : 'no_mr'), m?.iid ? `core could not read !${m.iid}` : 'no open merge request to read')
      }
      let writable: { repo: RunCode['repos'][number]; ws: Workspace; dir: string } | undefined
      for (const r of pack.code.repos) {
        const merges = review?.merges.filter((m) => m.repoId === r.repoId) ?? []
        let read = 0
        for (const [i, m] of merges.entries()) {
          const folder = mergeFolder(r.path, m.iid, i === 0)
          try {
            const ws = resuming
              ? await reuseWorkspace(cfg, r, pack.code.branch, { runId: worktreeKey, detach: true, folder })
              : await withRepoLock(r.path, () => prepareMerge(cfg, r, m, { runId: worktreeKey, folder }))
            // (A merge request the run went on without had no folder before the restart either.)
            if (!ws && !review!.required) continue
            if (!ws) return await lost(`the worktree of !${m.iid} of ${r.path} is gone`)
            agentSpaces.push({ key: r.path, ws })
            const base = 'base' in ws ? (ws as { base: string | null }).base : await mergeBaseOf(ws.clone, m)
            repoDirs.push({ path: r.path, dir: relative(runDir, ws.dir), merge: { iid: m.iid, headSha: m.headSha, base } })
            if (i === 0) read++
          } catch (err) {
            if (review!.required) throw err instanceof CodeUnreadable ? err : new CodeUnreadable(giveBackCategoryOf(err) === 'git_auth' ? 'code_no_access' : 'code_unreadable', `!${m.iid} of ${r.path}: ${shortError(err)}`, { cause: err })
            // An access or network failure of this machine is told as for any repository.
            if (!(err instanceof CodeUnreadable)) throw err
            log(`run ${runId}: ${err.message}; reading the default branch of ${r.path} instead`)
          }
        }
        if (read || !r.defaultBranch) continue
        const own = !!write && r.repoId === write.repoId
        const branch = own ? write!.branch : pack.code.branch
        const ws = resuming
          ? await reuseWorkspace(cfg, r, branch, { runId: worktreeKey, detach: !own })
          : await withRepoLock(r.path, () => prepareWorkspace(cfg, r, branch, { runId: worktreeKey, detach: !own, ...(own && resolve ? { base: resolve.itemBranch } : {}) }))
        if (!ws) return await lost(`the worktree of ${r.path} is gone`)
        agentSpaces.push({ key: r.path, ws })
        repoDirs.push({ path: r.path, dir: relative(runDir, ws.dir) })
        if (own) writable = { repo: r, ws, dir: relative(runDir, ws.dir) }
      }
      if (write && !writable) throw new Error(`the repository to change (${write.path}) has no default branch`)
      await mkdir(runDir, { recursive: true }).catch((err: unknown) => {
        throw new EnvironmentError(`cannot create ${runDir}: ${err instanceof Error ? err.message : String(err)}`, false, giveBackOfErrno((err as NodeJS.ErrnoException | null)?.code))
      })
      envSwap = maskEnvFiles(agentSpaces.map(({ key, ws }) => ({ dir: ws.dir, values: pack.code.repos.find((r) => r.path === key)?.devProfile?.checkEnv ?? [] })))
      await noteCommittedEnv(agentSpaces.map(({ ws }) => ws.dir))
      if (deps.signal?.aborted) {
        await release(false, 'runner_stopped')
        return stopped()
      }
      let merge: MergeStart | null = null
      if (resolve && writable) {
        if (resolve.checksOnly) {
          // After a person's edit: the checks at the branch head, nothing else (no merge, no agent, no push).
          const head = await headCommit(writable.ws)
          const c = await resolveChecks(cfg, pack.code, writable.repo, writable.ws, { runId, signal, base: `origin/${resolve.itemBranch}` })
          log(`run ${runId}: checks on ${write!.branch} at ${head.slice(0, 12)}: ${c.tests.status}${c.why ? ` (${c.why})` : ''}`)
          // The delta again: a person's edit may reach beyond the conflicted files.
          const delta = resolve.itemSha && resolve.targetSha ? await resolutionDelta(writable.ws, resolve.itemSha, resolve.targetSha, head) : null
          await session?.close()
          const text = `Checks on \`${write!.branch}\` at ${head.slice(0, 12)}: ${c.tests.status}${c.why ? ` (${c.why})` : ''}.`
          const structured: AgentResult = { ...splitAgentResult(text, { withPatch: false }), resolution: { headSha: head, itemSha: null, targetSha: null, conflicted: [], notes: [], checks: c.tests, sandbox: c.sandbox, checksOnly: true, delta } }
          const { outcome } = await onRun(() => core.submitResult({ runId, text, agent: structured }))
          return { status: 'submitted', runId, outcome, mrUrl: null }
        }
        merge = await startMerge(writable.ws, resolve.targetBranch)
        log(`run ${runId}: merged origin/${resolve.targetBranch} into ${write!.branch}: ${merge.conflicted.length} conflicted file(s)`)
      }
      const withPatch = agent.outputs.includes('patch')
      const knowledge = agent.outputs.includes('knowledge')
      const withFiles = agent.outputs.includes('artifact')
      // Input files (and a template, under in/templates/) go to in/ (binary, for office and data tools); the agent
      // writes files to hand back in out/. Core 1.30+ lists them labelled (`files`); older cores list `inputs`.
      let inputs: string[] = []
      if (agent.files) {
        if (agent.files.length) {
          const { written } = await copyStepFiles(core, runId, join(runDir, 'in'), agent.files, onRun, log)
          inputs = written.map((f) => f.path)
        }
      } else if ((agent.inputs ?? []).length) {
        await mkdir(join(runDir, 'in'), { recursive: true })
        for (const f of agent.inputs) {
          const file = await onRun(() => core.readAttachment({ runId, attachmentId: f.id, binary: true }))
          if (file.contentBase64 !== undefined) {
            await writeFile(join(runDir, 'in', safeName(file.fileName)), Buffer.from(file.contentBase64, 'base64'))
            inputs.push(safeName(file.fileName))
          }
        }
      }
      if (withFiles) await mkdir(join(runDir, 'out'), { recursive: true })
      if (mockup) await mkdir(join(runDir, 'mock'), { recursive: true })
      // A revision this runner did not keep starts a fresh session: the earlier round's prototype (in in/) is unpacked
      // into mock/ first, safely (the agent cannot run unzip), so the agent changes those pages instead of starting over.
      const unpacked = mockup?.revisionOf && !keptMock ? await unpackPrototype(join(runDir, 'in'), inputs, join(runDir, 'mock'), (m) => log(`run ${runId}: ${m}`)) : false
      // 1.99.0 (security review of PR #194, B1): a sandboxed tag's commands run in the checks' container
      // (`yoda-check run`); a tag's host commands, set by hand, only when the task may run commands (agentExec).
      const split = splitToolRules(agent.needs ?? [], cfg.agentTools, agent.exec)
      const toolRules = [...split.host]
      if (split.heldBack.length) log(`run ${runId}: the host commands of ${split.heldBack.join(', ')} are not allowed: this task may not run commands (the project's agentExec)`)
      if (split.sandboxed.length) {
        // 1.99.1 (N3, N4): only where the agent gets yoda-check and the gate (not reported elsewhere: advertisedTools).
        if (!advertisedTools({ ...cfg, agentTools: Object.fromEntries(split.sandboxed.map((t) => [t, cfg.agentTools[t]!])) }).length)
          throw new EnvironmentError(`the tool tag(s) ${split.sandboxed.join(', ')} run sandboxed only with the runner's own agent settings (agentSettings "isolated" for Claude Code)`)
        toolSandbox = await prepareToolSandbox(cfg, {
          runId,
          runDir,
          tags: split.sandboxed,
          readOnly: agentSpaces.map(({ ws }) => ws.dir),
          ...(deps.container ? { run: deps.container } : {}),
          ...(process.getuid ? { uid: process.getuid(), gid: process.getgid?.() } : {}),
          log: (m) => log(`run ${runId}: ${m}`),
        })
        toolRules.push('Bash(yoda-check run:*)')
        log(`run ${runId}: ${split.sandboxed.join(', ')} in the sandbox (${toolSandbox.image}): yoda-check run ${toolSandbox.commands.join(' | ')}`)
      }
      const agentInput = {
          dir: runDir,
          prompt: buildAgentPrompt(pack, runId, {
            exec: agent.exec,
            web: agent.web,
            withPatch,
            knowledge,
            repoDirs,
            files: withFiles ? (agent.artifactFormat ?? 'md') : null,
            inputs,
            meeting: !!agent.agendaId,
            write: write && writable ? { path: write.path, dir: writable.dir, branch: write.branch } : null,
            resolve: resolve && merge ? { itemBranch: resolve.itemBranch, targetBranch: resolve.targetBranch, conflicted: merge.conflicted } : null,
            ...(mockup ? { mockup: true } : {}),
            ...(unpacked ? { mockupUnpacked: true } : {}),
            ...(toolSandbox ? { sandboxTools: toolSandbox.commands } : {}),
          }),
          timeoutMs: cfg.maxTurnsMinutes * 60_000,
          signal,
          agent: {
            exec: agent.exec,
            web: agent.web,
            knowledge,
            files: withFiles || inputs.length > 0 || !!agent.agendaId,
            toolRules,
            ...(toolSandbox ? { pathDirs: [toolSandbox.tool.bin], gate: toolSandbox.gate } : {}),
            write: writable?.dir ?? null,
            infraChange: agent.presetKey === 'infra-change',
            ...(mockup ? { mockup: true } : {}),
            repoDirs: repoDirs.map((r) => r.dir),
          },
        }
      // A kept mockup session continues with the reviewers' comments (the goal of this round, in the pack).
      const followUp = keptMock && !state?.sessionStarted ? revisionPrompt(pack.text) : undefined
      let result: ExecutorResult = await runAgent(agentInput, !!state?.sessionStarted || !!keptMock, followUp)
      if (keptMock && result.sessionLost && !state?.sessionStarted) {
        // The agent's session file is gone: a fresh session in the same folder (mock/ is still there).
        log(`run ${runId}: the kept mockup session is gone; starting a fresh session in its folder`)
        agentSession = runId
        result = await runAgent(agentInput, false)
      }
      await session?.close()
      // The sandbox's containers stop before the runner reads what the agent left (out/, mock/).
      await toolSandbox?.cleanup()
      toolSandbox = null
      if (result.notStarted) throw new EnvironmentError(result.summary, true, 'agent_missing')
      if (result.sessionLost) return await lost('the agent session is gone')
      if (ended.signal.aborted) {
        log(`run ${runId}: no longer active in core (cancelled or expired); stopping`)
        return { status: 'parked', runId }
      }
      if (result.protectionFailure || !result.ok) return await failExecutor(result)
      let report = result.summary.trim() || 'Done.'
      const usage: RunUsage | undefined = result.usage
      const structured: AgentResult = splitAgentResult(report, { withPatch })
      let capture: MockupCapture | null = null
      if (mockup) {
        // Render mock/ headless in the sandbox: screenshots, the video and the prototype zip go to out/.
        await onRun(() => core.postProgress({ runId, note: 'กำลังเรนเดอร์หน้าจอ (rendering the screens)' })).catch(() => undefined)
        capture = await captureMockups(cfg, runDir, { runId, timeoutMs: UI_MOCKUP_CAPTURE_MINUTES * 60_000, signal, ...(deps.container ? { run: deps.container } : {}), ...(process.getuid ? { uid: process.getuid(), gid: process.getgid?.() } : {}) })
        log(`run ${runId}: mockup captured ${capture.files.length} file(s)${capture.problems.length ? `; ${capture.problems.length} problem(s)` : ''}`)
        const note = captureNote(capture)
        if (note) {
          report += note
          structured.report = [...(structured.report + note)].slice(0, 50000).join('')
        }
        if (!capture.files.some((f) => f.endsWith('.png'))) structured.partial = structured.partial ?? 'no_screen' satisfies RunnerPartialCode
      }
      if (withFiles) {
        const { attached, skipped } = await onRun(() =>
          uploadOutFiles(core, runId, runDir, report, log, { maxFiles: artifactMaxFiles(agent.presetKey), ...(capture ? { titles: capture.titles } : {}) }),
        )
        if (skipped.length) {
          const note = `\n\nFiles not attached: ${skipped.join('; ')}`
          report += note
          structured.report = [...(structured.report + note)].slice(0, 50000).join('')
        }
        if (!attached.length) structured.partial = structured.partial ?? 'no_file' satisfies RunnerPartialCode
      }
      // A write task: commit what the agent changed, push the task's branch, open the merge request through core.
      let mrUrl: string | null = null
      let pushed: string | undefined
      if (write && writable && resolve && merge) {
        // A conflict resolution: every conflict resolved (no markers left), the merge committed, the checks run in the
        // sandbox at that commit; then the push, the resolution MR (into the item branch) and the report.
        const { ws } = writable
        const left = await filesWithMarkers(ws.dir, merge.conflicted)
        if (left.length) {
          const error = `conflict markers left in ${left.slice(0, 5).join(', ')}`
          await release(true, error)
          return { status: 'failed', runId, error }
        }
        await finishMerge(ws, `Merge ${resolve.targetBranch} into ${resolve.itemBranch} (conflicts resolved by a Yoda agent)`, merge.conflicted)
        const c = await resolveChecks(cfg, pack.code, writable.repo, ws, { runId, signal, base: `origin/${resolve.itemBranch}` })
        log(`run ${runId}: resolution checks ${c.tests.status}${c.why ? ` (${c.why})` : ''}`)
        const headSha = await headCommit(ws)
        structured.resolution = {
          headSha,
          itemSha: merge.itemSha,
          targetSha: merge.targetSha,
          conflicted: merge.conflicted.slice(0, 500),
          notes: resolutionNotes(structured.report, merge.conflicted).slice(0, 200),
          checks: c.tests,
          sandbox: c.sandbox,
          checksOnly: false,
          delta: merge.targetSha ? await resolutionDelta(ws, merge.itemSha, merge.targetSha, headSha) : null,
        }
        if (c.tests.status !== 'passing') {
          const note = `\n\nChecks: ${c.tests.status}${c.why ? ` (${c.why})` : ''}.`
          structured.report = [...(structured.report + note)].slice(0, 50000).join('')
        }
      }
      if (write && writable) {
        const { repo, ws } = writable
        await commitLeftovers(ws, `yoda: ${[...structured.summary.replace(/\s+/g, ' ')].slice(0, 66).join('')}`)
        if (await hasNewCommits(ws, `origin/${resolve ? resolve.itemBranch : repo.defaultBranch}`)) {
          await withRepoLock(repo.path, () => pushBranch(ws, write.branch, repo.defaultBranch!))
          pushed = write.branch
          const commit = await headCommit(ws)
          log(`run ${runId}: pushed ${write.branch} at ${commit.slice(0, 12)}`)
          const mr = await onRun(() =>
            core.openMergeRequest({
              runId,
              repoId: repo.repoId,
              sourceBranch: write.branch,
              commit,
              title: [...structured.summary.split('\n')[0]!].slice(0, 200).join('') || write.branch,
              description: [...structured.report].slice(0, 20000).join(''),
            }),
          )
          mrUrl = mr.url
          log(`run ${runId}: merge request ${mr.url}`)
          const note = `\n\nMerge request: ${mr.url}`
          report += note
          structured.report = [...(structured.report + note)].slice(0, 50000).join('')
        } else {
          structured.partial = structured.partial ?? 'no_change' satisfies RunnerPartialCode
        }
      }
      const { outcome } = await onRun(() =>
        core.submitResult({ runId, text: report.slice(0, 50000), agent: structured, ...(usage ? { usage } : {}), ...(pushed ? { branch: pushed } : {}) }),
      )
      log(`run ${runId}: report submitted (${outcome})`)
      if (mockup) {
        // Keep the folder (mock/) and the agent session: a revision round ("แก้ตามคอมเมนต์") continues here.
        await keepMockup(cfg, { taskId: mockup.taskId, runKey: worktreeKey, sessionId: agentSession }).catch((err: unknown) => log(`run ${runId}: could not keep the mockup: ${shortError(err)}`))
        keptMockDir = runDir
      }
      return { status: 'submitted', runId, outcome, mrUrl }
    }
    const { repo, note } = pickRepo(pack.code)
    // The pack's capability is core's word for it; without one (an older core), a run with a repo is code.
    const capability = pack.capability ?? target.capability
    const code = capability ? (CODE_CAPABILITIES as string[]).includes(capability) : !!repo
    let dir: string
    packSession = code ? pack.session : undefined
    /** D8: what changed on the branch since the kept session last pushed (for the follow-up prompt). */
    let followNote: string | null = null
    if (repo) {
      lockKey = repo.path
      const branch = pack.code.branch
      keptBranch = branch
      isImported = !!pack.code.imported && pack.code.imported.branch === branch && pack.code.imported.repoId === repo.repoId
      let ws: Workspace | null = null
      if (resuming) {
        ws = await reuseWorkspace(cfg, repo, branch, { runId: worktreeKey, detach: !code })
        if (!ws) return await lost('the worktree is gone')
      } else if (packSession?.resume && cfg.keepWorktreesGb > 0) {
        // A follow-up on a session this runner kept: its worktree, brought up to date, and its agent session.
        const k = await takeKept(cfg, packSession.id)
        if (k) continued = k.sessionId
        const reused = k && k.repoPath === repo.path ? await reuseWorkspace(cfg, repo, branch, { runId: k.runKey }) : null
        if (reused) {
          try {
            followNote = await withRepoLock(lockKey, () => refreshKeptWorkspace(reused, branch))
            ws = reused
            agentSession = k!.sessionId
            worktreeKey = k!.runKey
            log(`run ${runId}: continuing the kept session ${agentSession}${followNote ? ' (the branch changed since its last push)' : ''}`)
          } catch (err) {
            log(`run ${runId}: cannot continue the kept worktree (${shortError(err)}); starting fresh`)
            await withRepoLock(lockKey, () => reused.cleanup())
          }
        } else if (k) {
          await dropKept(cfg, k)
        }
        if (!ws) log(`run ${runId}: the kept session ${packSession.id} is not here any more; starting a fresh session`)
      }
      // Runs that push nothing work on a detached HEAD, so they never hold the work item's branch.
      ws ??= await withRepoLock(lockKey, () => prepareWorkspace(cfg, repo, branch, { runId, detach: !code, imported: isImported }))
      workspace = ws
      dir = ws.dir
    } else if (code) {
      throw new Error('no repository is linked to this work item')
    } else {
      scratch = join(cfg.workRoot, runId, 'scratch')
      await mkdir(scratch, { recursive: true }).catch((err: unknown) => {
        throw new EnvironmentError(`cannot create ${scratch}: ${err instanceof Error ? err.message : String(err)}`, false, giveBackOfErrno((err as NodeJS.ErrnoException | null)?.code))
      })
      dir = scratch
    }

    if (deps.signal?.aborted) {
      await release(false, 'runner_stopped')
      return stopped()
    }

    // The step's real files (core 1.30+): in/ next to the worktree, never inside it, so nothing is committed; a
    // template's filled copy goes to out/ beside it and is handed back.
    let stepFiles: { written: StepFile[]; failed: string[] } = { written: [], failed: [] }
    const extraDirs: { path: string; writable: boolean }[] = []
    // 1.95.2: the round's other checkouts (upstream repositories): the agent may cd into one to read it.
    const checkouts: string[] = []
    if (pack.files.length) {
      stepIn = join(cfg.workRoot, runId, 'in')
      stepFiles = await copyStepFiles(core, runId, stepIn, pack.files, onRun, log)
      if (stepFiles.written.length) extraDirs.push({ path: stepIn, writable: false })
      log(`run ${runId}: copied ${stepFiles.written.length} file(s) into in/`)
    }
    if (stepFiles.written.some((f) => f.kind === 'template')) {
      stepOut = join(cfg.workRoot, runId, 'out')
      await mkdir(stepOut, { recursive: true })
      extraDirs.push({ path: stepOut, writable: true })
    }
    // A code change (D11–D13): the repo's dev profile (from the default branch, never the worktree), and an evidence
    // folder beside the worktree that the agent may write.
    let dev: LoadedProfile | null = null
    let checksPlan: ChecksPlan = { mode: 'off', why: 'not a code change' }
    /** 1.67.0: the upstream checkouts (and the ones this runner could not make), and this repository's codegen. */
    const upstream: UpstreamCheckout[] = []
    const upstreamMissing: { path: string; ref: string; mrUrl: string; why: string }[] = []
    let codegen: Codegen | null = null
    /** 1.70.0: what a code run's agent may run besides allowedTools: git to commit, the repository's build and tests. */
    let codeAllow: string[] = []
    /** 1.70.0: where the branch was before the agent ran (a run that adds nothing leaves it there). */
    let startHead: string | null = null
    /** 1.70.0: the repository has build commands the agent was not allowed (codeBuildTools, the admin's sandbox rule). */
    let buildHeld: BuildHeld = null
    if (code && repo && workspace) {
      // 1.79.1: the default branch at the commit the remote reports, once, for the dev profile, the codegen and build
      // rules, the checks and the dependency fetch (the clone's `origin/<default>` only when the remote cannot be asked).
      const branchName = repo.defaultBranch
      const defaultAt = branchName
        ? await withRepoLock(lockKey, () => defaultBranchCommit(workspace!, branchName))
        : { ref: `origin/${branchName}`, verified: false as const, why: 'the repository has no default branch' }
      // Security review L1/L2 (1.79.1): without the remote's commit, nothing is taken from the default branch (the clone's
      // ref is one an earlier run could have moved): not its dev profile (the project's settings only, so the checks
      // after the run, the url and the UI paths are not the branch's), no build rules, no codegen, no yoda-check.
      if (!defaultAt.verified) log(`run ${runId}: the default branch's commit could not be confirmed with the remote, so this run uses the project's dev profile settings only and the agent gets no build commands or yoda-check (${shortError(defaultAt.why)})`)
      dev = defaultAt.verified
        ? await loadDevProfile(workspace, defaultAt.ref, repo.devProfile)
        : settingsProfile(repo.devProfile)
      if (dev.problem) log(`run ${runId}: dev profile: ${dev.problem}`)
      // D13: screenshots only on a loopback or the project's preview address, never production: another url is dropped.
      const url = dev.profile?.url
      if (dev.profile && url && evidenceUrlProblem(url, pack.code.checks?.previewHosts ?? [])) {
        log(`run ${runId}: dev profile url ignored (only localhost or the project's test environment): ${scrub(url)}`)
        const { url: _dropped, ...rest } = dev.profile
        dev = { ...dev, profile: rest }
      }
      checksPlan = await planChecks(cfg, pack.code.checks?.allowUnsandboxed ?? false)
      // 1.67.0: the work in other repositories this change builds on, read-only beside the worktree, and how this
      // repository regenerates code from it (codegen), learnt from the repository and recorded as a convention.
      if (pack.code.upstream?.length) {
        for (const u of pack.code.upstream) {
          const r = { repoId: u.repoId, path: u.path, webUrl: u.webUrl, defaultBranch: u.defaultBranch, host: u.host ?? null, connection: u.connection ?? null, issueIid: null, issueUrl: null }
          try {
            const ws = await withRepoLock(u.path, () => prepareReadOnly(cfg, r, u.ref, { runId }))
            agentSpaces.push({ key: u.path, ws })
            extraDirs.push({ path: ws.dir, writable: false })
            checkouts.push(ws.dir)
            upstream.push({ path: u.path, dir: relative(dir, ws.dir), at: ws.at, fellBack: ws.fellBack, from: u.from, mrUrl: u.mrUrl, contracts: await contractFiles(ws.dir) })
            log(`run ${runId}: upstream ${u.path} at ${ws.at}${ws.fellBack ? ` (${u.ref} is gone; its default branch instead)` : ''}`)
          } catch (err) {
            upstreamMissing.push({ path: u.path, ref: u.ref, mrUrl: u.mrUrl, why: shortError(err) })
            log(`run ${runId}: cannot check out upstream ${u.path} (${shortError(err)})`)
          }
        }
      }
      // 1.112.0: the contract files of projects this project uses (core read them; never their repositories).
      if (pack.code.contracts?.length) {
        xpDir = join(cfg.workRoot, runId, 'xp-contracts')
        try {
          for (const c of await writeXpContracts(xpDir, pack.code.contracts)) {
            if (c.files.length) {
              upstream.push({ path: c.label, dir: relative(dir, c.dir), at: c.ref, fellBack: false, from: c.from, mrUrl: '', contracts: c.files.slice(0, 12), foreign: true })
              log(`run ${runId}: ${c.files.length} contract file(s) of ${c.label} at ${c.ref}`)
            }
            if (c.missing.length) upstreamMissing.push({ path: c.label, ref: c.ref, mrUrl: '', why: `${c.missing.length} contract file(s) not sent (limits or unreadable): ${c.missing.slice(0, 5).join(', ')}` })
          }
          extraDirs.push({ path: xpDir, writable: false })
        } catch (err) {
          log(`run ${runId}: cannot write other projects' contract files (${shortError(err)})`)
        }
      }
      // Before anything of the run's runs (codegen, the checks, the agent): its .env files masked, the project's
      // environment for checks (Yoda's settings only) written over the worktree's.
      envSwap = maskEnvFiles([{ dir, values: repo.devProfile?.checkEnv ?? [] }, ...agentSpaces.map(({ ws }) => ({ dir: ws.dir }))])
      await noteCommittedEnv([dir])
      // From the default branch, as the dev profile (security review L3): not the run's (imported or AI) branch.
      const atDefault = defaultAt.ref
      const at = workspace
      codegen = !defaultAt.verified ? null : await detectCodegen({ list: () => filesAtRef(at, atDefault, ''), read: (path) => fileAtRef(at, atDefault, path) }, dev.profile ?? repo.devProfile ?? null).catch(() => null)
      if (codegen && codegen.source !== 'profile' && upstream.length) {
        // Structured fields only: core checks them and writes the note (security re-review N1).
        const { command, by, configs } = codegen
        await onRun(() => core.recordConvention({ runId, repoId: repo.repoId, command, by, configs: configs as RecordConventionInput['configs'] })).catch((err: unknown) => {
          if (err instanceof Stop) throw err
          log(`run ${runId}: could not record the codegen convention: ${shortError(err)}`)
        })
      }
      // The agent's own builds run its code on this machine: the owner's `on`, or (auto) a runner whose checks already
      // run on this machine (`verifySandbox: "none"`) where the admin allows that (security review M2).
      const buildRules = !defaultAt.verified ? [] : codeBuildRules(dev.profile, await filesAtRef(at, atDefault, '').catch(() => []))
      const buildOn = cfg.codeBuildTools === 'on' || (cfg.codeBuildTools === 'auto' && cfg.verifySandbox === 'none' && (pack.code.checks?.allowUnsandboxed ?? false))
      buildHeld = buildOn || !buildRules.length ? null : cfg.codeBuildTools === 'off' ? 'off' : cfg.verifySandbox === 'none' ? 'admin' : 'sandbox'
      codeAllow = [...CODE_GIT_RULES, ...(buildOn ? buildRules : [])]
      if (buildOn && buildRules.length) log(`run ${runId}: the agent may build and test with ${buildRules.length} command rule(s) of this repository`)
      // 1.79.0: the repository's checks for the agent, where the runner's own checks run (its sandbox container by
      // default): `yoda-check test` (check-tool.ts). Commands from the dev profile or the default branch's build files.
      // Its own sandbox plan: the agent's checks do not need the runner's checks after the run (`verify`) to be on.
      const toolPlan = cfg.codeBuildTools === 'off' || !defaultAt.verified ? null : await planChecks({ ...cfg, verify: true }, pack.code.checks?.allowUnsandboxed ?? false)
      // 1.80.0: the check image follows the repository's build (a JDK for Maven or Gradle, Node for a package.json, …),
      // pinned by digest, and is pulled now, before the agent needs it (sandbox-image.ts).
      const topFiles = defaultAt.verified ? await filesAtRef(at, atDefault, '').catch(() => [] as string[]) : []
      checkImage = imageFor(cfg, inferChecks(topFiles).toolchain)
      const containerEngine = toolPlan?.mode === 'container' ? toolPlan.engine : checksPlan.mode === 'container' ? checksPlan.engine : null
      if (containerEngine && cfg.pullCheckImage) {
        const ready = await ensureImage(containerEngine, checkImage, childEnv(process.env))
        if (ready.ok) {
          engineEnv = ready.env
          imageCleanup = ready.cleanup
          if (ready.pulled) log(`run ${runId}: pulled the check image ${checkImage}${ready.env.DOCKER_CONFIG ? ' (without credentials: the engine\'s credential helper failed)' : ''}`)
        } else {
          sandboxNote = `ตรวจโค้ดใน sandbox ไม่ได้: ${ready.why} / The sandbox checks could not run: ${ready.why}. This is the runner's setup; the agent's code was not checked here.`
          log(`run ${runId}: no sandbox checks: ${ready.why}`)
        }
      }
      if (toolPlan && toolPlan.mode !== 'off' && !sandboxNote) {
        const found = checkCommands(dev.profile, topFiles)
        // Security review M2: the dependencies come from the default branch's build files (never the agent's), fetched
        // in a folder of their own; the agent's checks run without the network.
        let fetch: { dir: string; command: string; home: string } | null = null
        if (toolPlan.mode === 'container' && found.fetch && (cfg.verifyInstallNetwork ?? true)) {
          const fetchDir = join(cfg.workRoot, runId, 'check-fetch')
          // Its own home, never mounted where the agent's code runs (security re-review B1).
          const fetchHome = join(cfg.workRoot, runId, 'fetch-home')
          // The default branch as the remote has it now (security re-review L2), its build files read at that commit only.
          const sha = defaultAt.ref
          const paths = fetchPaths(await treeAtRef(at, sha))
          if (!paths.length) log(`run ${runId}: no dependency fetch: no build files of ${found.toolchain ?? 'this build'} at ${sha.slice(0, 12)}`)
          if (paths.length) {
            fetch = await extractAtRef(at, sha, paths, fetchDir).then(
              async () => {
                await mkdir(fetchHome, { recursive: true })
                return { dir: fetchDir, command: found.fetch!, home: fetchHome }
              },
              (err: unknown) => {
                log(`run ${runId}: could not read the default branch's build files for the dependency fetch: ${shortError(err)}`)
                return null
              },
            )
          }
        }
        const baked = bakeChecks({
          commands: found.commands,
          plan: toolPlan,
          sandbox: cfg,
          image: imageFor(cfg, found.toolchain),
          engineEnv,
          dir,
          gitDirs: [join(workspace.clone, '.git'), workspace.gitDir],
          home: await checkHome(cfg.workRoot, runId),
          runKey: runId.slice(0, 8),
          fetch,
          ...(process.getuid ? { uid: process.getuid(), gid: process.getgid?.() } : {}),
          // 1.82.0: the round's other checkouts and the package caches, read-only, for the agent's own commands.
          runReadOnly: [...extraDirs.filter((d) => !d.writable).map((d) => d.path), ...packageCaches(process.env.HOME || homedir()).filter((p) => existsSync(p))],
          // Security review of PR #170, B1: the folders whose .env files the sandbox hides from the agent's commands and
          // whose values no check's output shows.
          envScan: [dir, ...extraDirs.filter((d) => !d.writable).map((d) => d.path)],
        })
        checkTool = await installCheckTool(baked, {
          log: join(cfg.workRoot, runId, 'agent-checks.log'),
          timeoutMs: Math.max(60_000, cfg.verifyTimeoutMinutes * 60_000),
          where: toolPlan.mode,
          engine: toolPlan.mode === 'container' ? toolPlan.engine : null,
          runKey: runId.slice(0, 8),
        })
        if (checkTool) {
          codeAllow.push('Bash(yoda-check:*)')
          log(`run ${runId}: the agent may run ${checkTool.names.join(', ')} with yoda-check (${toolPlan.mode}${found.inferred ? ', inferred from the build files' : ''})`)
        }
      }
      // (Not when resuming after a restart: the agent may have committed before it.)
      startHead = resuming ? null : await headCommit(workspace).catch(() => null)
      evidenceDir = join(cfg.workRoot, runId, 'evidence')
      await mkdir(evidenceDir, { recursive: true })
      extraDirs.push({ path: evidenceDir, writable: true })
      // 1.80.0: the supervisor of the agent's permission prompts (1.117.0: Codex and OpenCode too, through the runner's gate).
      if (cfg.supervise && cfg.executor !== 'fake') {
        // 1.81.0: the token saver pinned when the runner started (token-saver.ts), if its file is still the one it was.
        // 1.83.0: the org baseline may switch Yoda's token-saver hook off.
        saver = baseline?.hooks['token-saver'] === false ? null : saverForRun(tokenSaverFor(cfg), cfg, log)
        if (saver) {
          // (The run's own folder: a kept worktree's follow-up has none of its own yet.)
          await mkdir(join(cfg.workRoot, runId), { recursive: true })
          saverDb = join(cfg.workRoot, runId, 'token-saver.db')
          log(`run ${runId}: the agent's git and reads go through ${saver.name} ${saver.version} (${saver.path})`)
        }
        const agentHome = process.env.HOME || homedir()
        // 1.82.0: and Claude Code's folder of the run's background tasks (read only: the agent polls its build's output).
        // 1.82.0: and the package caches a build reads (read only), with ~ and $HOME read as the agent's home.
        const roots = [dir, ...extraDirs.map((d) => d.path), ...agentTempDirs(dir), ...packageCaches(agentHome)]
        // 1.82.0: the agent fetches, pulls and pushes its own task branch, through the runner (its credentials).
        if (repo.defaultBranch && pack.code.branch !== repo.defaultBranch) {
          const ws = workspace
          const branch = pack.code.branch
          gitBroker = await startGitBroker({
            ws,
            branch,
            defaultBranch: repo.defaultBranch,
            imported: isImported,
            lock: (fn) => withRepoLock(lockKey, fn),
            // 1.110.0: before every push (not only to an imported branch): a stopped run pushes nothing more.
            beforePush: () => core.checkPush({ runId, repoId: repo.repoId, branch }).then(() => undefined),
            pushed: (p) => core.recordAgentPush({ runId, repoId: repo.repoId, branch, ...p }).then(() => undefined),
            // (A pull may rebase: HEAD's own commits are replayed too.)
            incomingLinks: (rev) => incomingLinksOut(dir, roots, [rev], { both: true }).links,
            log: (line) => log(`run ${runId}: ${line}`),
          })
        }
        // 1.82.0: Claude Code auto mode (the runner's `autoMode`, the project's `runnerAutoMode`): only with the runner's
        // own settings (the gate is their one hook), and only where the CLI takes it.
        // (Claude Code's own mode: Codex and OpenCode have no auto mode; the gate decides every call as without it.)
        if (cfg.executor === 'claude' && cfg.autoMode !== 'off' && pack.code.autoMode !== false) {
          autoMode = (cfg.agentSettings ?? 'isolated') !== 'isolated' ? { ok: false, why: 'the runner loads its user\'s own Claude Code settings (agentSettings)' } : claudeAutoModeSupport()
          if (!autoMode.ok) log(`run ${runId}: Claude Code auto mode not used: ${autoMode.why}`)
        }
        supervisor = await startSupervisor(
          {
            worktree: dir,
            roots,
            home: agentHome,
            runId,
            ...(checkouts.length ? { checkouts } : {}),
            writable: [dir, ...extraDirs.filter((d) => d.writable).map((d) => d.path)],
            bashDenials: codeBashDenials(cfg.disallowedTools, { push: !!gitBroker }),
            ...(gitBroker && repo.defaultBranch ? { gitBroker: { branch: pack.code.branch, defaultBranch: repo.defaultBranch } } : {}),
            ...(saver ? { tokenSavers: [{ name: saver.name, path: saver.path }] } : {}),
            // Security review of PR #163, B4: only a real sandbox (a container) takes the agent's own commands.
            ...(checkTool?.run && checkTool.where === 'container' ? { sandboxRun: true } : {}),
            // 1.87.0: a bare `pnpm install --frozen-lockfile` / `npm ci` runs as the install check.
            ...(checkTool?.names.includes('install') ? { installCheck: true } : {}),
            // The run's .env files on disk are masked copies (env-vault.ts): not counted as real ones (envFree).
            ...(envSwap?.masked.length ? { maskedEnv: envSwap.masked } : {}),
            vault: vaultRoot(cfg.workRoot),
          },
          escalateToCore(repo.repoId),
          log,
          saver ? { name: saver.name, path: saver.path } : null,
          { auto: !!autoMode?.ok },
        )
        mcpExtra = { [SUPERVISOR_SERVER]: supervisor.server }
      }
      if (checksPlan.mode === 'off' && cfg.verify) log(`run ${runId}: checks skipped: ${checksPlan.why}`)
    }
    const prompt = buildPrompt(
      pack,
      runId,
      {
        files: stepFiles.written,
        leftOut: [...pack.filesLeftOut, ...stepFiles.failed.map((f) => ({ fileName: f, why: 'copy_failed' as const }))],
        inPrefix: stepIn ? `${relative(dir, stepIn)}/` : 'in/',
        outPrefix: stepOut ? `${relative(dir, stepOut)}/` : 'out/',
      },
      dev && evidenceDir ? { profile: dev.profile, source: dev.source, evidencePrefix: `${relative(dir, evidenceDir)}/`, verified: checksPlan.mode !== 'off' && !!dev.profile?.test } : undefined,
      code && (upstream.length || upstreamMissing.length || (codegen && pack.code.repos.length > 1)) ? { upstream, missing: upstreamMissing, codegen } : undefined,
      code && repo ? { issueRef: issueRefOf(repo), checks: checkTool ? { names: checkTool.names, where: checkTool.where, run: checkTool.run && checkTool.where === 'container' } : null, supervised: !!supervisor, ...(gitBroker && repo.defaultBranch ? { push: { defaultBranch: repo.defaultBranch } } : {}) } : undefined,
    )

    // Again just before the agent: the setup above (the remote's default branch, the checks) takes time a stop can arrive in.
    if (deps.signal?.aborted) {
      await release(false, 'runner_stopped')
      return stopped()
    }

    const agentInput = {
      dir,
      prompt,
      timeoutMs: cfg.maxTurnsMinutes * 60_000,
      signal,
      ...(extraDirs.length ? { extraDirs } : {}),
      ...(codeAllow.length ? { code: { allow: codeAllow, ...(checkTool ? { pathDirs: [checkTool.bin] } : {}), ...(supervisor ? { supervisor: { tool: supervisor.tool, server: SUPERVISOR_SERVER, socket: supervisor.socket, ...(supervisor.hook ? { hook: supervisor.hook } : {}) } } : {}), ...(supervisor && saver && saverDb ? { tokenSaver: { name: saver.name, path: saver.path, db: saverDb, ...(supervisor.hook ? { hook: supervisor.hook } : {}) } } : {}), ...(gitBroker && repo?.defaultBranch ? { gitBroker: { socket: gitBroker.socket, branch: pack.code.branch, defaultBranch: repo.defaultBranch } } : {}), ...(supervisor?.autoHook ? { autoMode: { hook: supervisor.autoHook } } : {}) } } : {}),
    }
    /** 1.79.0: the runner's fallback commit of what the agent left uncommitted, described from the change itself. */
    const leftoverMessage = (changes: LeftoverChange[]) => leftoverCommitMessage(changes, { issueRef: issueRefOf(repo), summary: result.summary })
    /** 1.70.0: what the permission policy refused the agent in this run, and whether the runner committed for it. */
    const denied = new Set<string>()
    let leftovers = false
    const following = !resuming && agentSession !== runId
    let result: ExecutorResult = await runAgent(agentInput, following || !!state?.sessionStarted, following ? followUpPrompt(prompt, followNote) : undefined)
    if (following && result.sessionLost) {
      // The kept session's file is gone (cleaned up, another Claude Code): the same worktree, a fresh session.
      log(`run ${runId}: the kept agent session ${agentSession} is gone; starting a fresh session in its worktree`)
      agentSession = runId
      result = await runAgent(agentInput, false)
    }
    await session?.close()
    // 1.82.0: did the session run in auto mode? The model, the plan or an admin's setting can turn it off (it then
    // starts in another mode, and Yoda's AI and people decide as before).
    if (autoMode?.ok && result.permissionMode) {
      autoActive = result.permissionMode === 'auto' ? { active: true } : { active: false, why: `the session started in ${result.permissionMode} mode (the model, the plan or an admin's setting)` }
      if (!autoActive.active) log(`run ${runId}: Claude Code auto mode not used: ${autoActive.why}`)
    }
    for (const d of result.denied ?? []) denied.add(d)
    if (result.notStarted) throw new EnvironmentError(result.summary, true, 'agent_missing')
    if (result.sessionLost) return await lost('the agent session is gone')
    /** D8: the agent's digest, taken out of its final message (the last one it wrote). */
    let digest: SessionDigest | null = null
    const takeDigest = () => {
      const split = splitDigest(result.summary)
      if (split.digest) digest = split.digest
      result = { ...result, summary: split.text }
    }
    takeDigest()
    if (result.protectionFailure) return await failExecutor(result)
    if (ended.signal.aborted || result.needsHuman) {
      if (!ended.signal.aborted) await reportDecisions()
      // 1.82.0: the agent stopped for an approval nobody answered in time but did not park the run itself: park it on
      // that approval, so the task page asks a person (never "waiting" without a question). Already parked: nothing.
      if (!ended.signal.aborted && expiredApprovals) {
        await retry(() => core.awaitApproval({ runId, why: result.summary.slice(0, 500) })).then(
          (a) => log(`run ${runId}: parked on the approval ${a.approvalId} nobody answered in time`),
          (err: unknown) => {
            if (!runNotActive(err)) log(`run ${runId}: could not park the run on its approval: ${shortError(err)}`)
          },
        )
      }
      log(`run ${runId}: waiting for a person`)
      // D8: the answer comes back to this runner, which continues the same session in the same worktree.
      if (result.needsHuman && packSession && workspace && cfg.keepWorktreesGb > 0) keepForFollowUp = true
      return { status: 'parked', runId }
    }
    if (!result.ok) return await failExecutor(result)
    // The agent may have asked a person without the marker: core parked the run, so nothing is pushed.
    await onRun(() => core.heartbeat({ runId })).then(noteLease, (err: unknown) => {
      if (err instanceof Stop) throw err
      log(`run ${runId}: heartbeat failed: ${shortError(err)}`)
    })

    // D12: the runner checks the tests itself; failures go back to the agent in the same session, a few times.
    let tests: RunTests | undefined
    if (dev && repo && workspace) {
      const base = `origin/${repo.defaultBranch}`
      let checks: Check[] = []
      let retries = 0
      const plan = checksPlan
      const verify = plan.mode !== 'off' && !!dev.profile?.test && !(plan.mode === 'container' && sandboxNote)
      if (plan.mode !== 'off' && verify) {
        for (;;) {
          if (await commitLeftovers(workspace, leftoverMessage)) leftovers = true
          checks = await runChecks(dir, dev.profile!, {
            timeoutMs: cfg.verifyTimeoutMinutes * 60_000,
            signal,
            files: await changedFiles(workspace, base),
            plan,
            sandbox: cfg,
            ...(checkImage ? { image: checkImage } : {}),
            engineEnv,
            gitDirs: [join(workspace.clone, '.git'), workspace.gitDir],
            name: runId.slice(0, 8),
          })
          const failed = checks.filter((c) => !c.ok)
          log(`run ${runId}: checks ${failed.length ? `failed (${failed.map((c) => c.name).join(', ')})` : 'passed'}`)
          if (!failed.length || retries >= cfg.verifyRetries || signal.aborted) break
          retries++
          await onRun(() => core.postProgress({ runId, note: `การตรวจของ runner ไม่ผ่าน (${failed.map((c) => c.name).join(', ')}): ให้ agent แก้ รอบที่ ${retries}/${cfg.verifyRetries} / Runner checks failed; the agent fixes them (${retries}/${cfg.verifyRetries})` })).catch((err: unknown) => {
            if (err instanceof Stop) throw err
          })
          const again = await runAgent(agentInput, true, retryPrompt(checks, retries, cfg.verifyRetries))
          for (const d of again.denied ?? []) denied.add(d)
          // A failed watch makes even the earlier work unsafe to push or submit.
          if (again.protectionFailure) return await failExecutor(again)
          if (again.sessionLost || !again.ok || again.needsHuman) {
            // The agent could not continue: the last checks stand.
            log(`run ${runId}: the agent could not continue to fix the checks (${shortError(again.summary)})`)
            break
          }
          result = { ...again, usage: addUsage(result.usage, again.usage) }
          takeDigest()
        }
      }
      await writeFile(join(evidenceDir!, 'runner-checks.txt'), verify ? checksSummary(checks) : `The runner did not run the checks: ${plan.mode === 'off' ? plan.why : sandboxNote ?? 'the dev profile has no test command'}.\n`).catch(() => undefined)
      const ui = !!dev.profile?.ui?.length && touchesUi(dev.profile, await changedFiles(workspace, base))
      const evidence = await onRun(() => uploadEvidence(core, runId, evidenceDir!, log))
      tests = {
        status: !verify ? 'not_run' : checks.every((c) => c.ok) ? 'passing' : 'failing',
        profile: dev.source,
        checks,
        retries,
        evidence,
      }
      if (ui && !evidence.some((f) => /\.(png|jpe?g|webp|webm|mp4)$/i.test(f))) log(`run ${runId}: a UI change without screenshots`)
      // 1.87.0: a failed check whose output points at a masked .env file: the task page says where a value goes.
      const swapped = envSwap
      if (tests.status === 'failing' && swapped?.masked.length && checks.some((c) => !c.ok && maskedEnvLikelyCause(c.output, swapped.names))) {
        log(`run ${runId}: a failed check may need a value in the environment for checks`)
        await onRun(() => core.postProgress({ runId, note: CHECK_ENV_NOTE })).catch((err: unknown) => {
          if (err instanceof Stop) throw err
        })
      }
    }

    await reportDecisions()
    let mrUrl: string | null = null
    let noNewCommits: string | null = null
    if (code && repo && workspace) {
      const ws = workspace
      const base = `origin/${repo.defaultBranch}`
      if (await commitLeftovers(ws, leftoverMessage)) leftovers = true
      // 1.70.0: a branch that already had commits (an earlier run's merge request) and got none in this run: nothing new
      // is pushed, and the result says so instead of reading as if the merge request had this run's work.
      const head = await headCommit(ws).catch(() => null)
      if (startHead && head === startHead && (await hasNewCommits(ws, base))) noNewCommits = head
      if (await hasNewCommits(ws, base)) {
        // A push that fails on the network is retried like a core call (pushing the same commits again is harmless).
        // 1.47.0: never over someone else's push: when origin moved since the fetch, a person decides (nothing pushed).
        // 1.110.0: no branch on the server when the run fetched (and none pushed by the agent since): this push creates it.
        const creates = !isImported && ws.fetchedHead === null
        try {
          await retry(() =>
            withRepoLock(lockKey, async () => {
              // 1.47.0: right before each push to an imported branch, core confirms the run may still push it (still
              // live, the branch still imported into the item, the repo still on the project's agent-write list).
              // 1.110.0: and to its own branch: a run stopped because its work item was cancelled pushes nothing more
              // (core deletes the branch Yoda made).
              await core.checkPush({ runId, repoId: repo.repoId, branch: pack.code.branch })
              await pushBranch(ws, pack.code.branch, repo.defaultBranch!, { imported: isImported, expect: ws.fetchedHead ?? null })
            }),
          )
        } catch (err) {
          if (runNotActive(err)) throw new Stop({ status: 'parked', runId })
          if (pushRefusedByCore(err)) {
            const reason = (err as McpToolError).reason ?? 'push_refused'
            log(`run ${runId}: core refused the push of ${pack.code.branch} (${reason}); nothing pushed`)
            await release(false, `push_refused: ${reason}`)
            return { status: 'unavailable', runId }
          }
          if (!(err instanceof RemoteMoved)) throw err
          log(`run ${runId}: ${err.message}; nothing pushed, asking a person`)
          const local = (await headCommit(ws).catch(() => '?')).slice(0, 12)
          // Kept (a session this runner continues): the answer resumes in this worktree. Not kept: the commits go with it.
          const keep = !!packSession && cfg.keepWorktreesGb > 0
          await onRun(() =>
            core.askHuman({
              runId,
              question: `มีคนอื่น push ขึ้น branch ${err.branch} ระหว่างที่ AI ทำงาน: จะให้ทำอย่างไรต่อ / Someone else pushed to ${err.branch} while the AI worked: how should it continue?`,
              details: [
                `The runner fetched ${err.branch} at ${err.expected?.slice(0, 12) ?? '(no branch yet)'}; it is at ${err.found?.slice(0, 12) ?? '(deleted)'} on the server now.`,
                keep
                  ? `The AI's commits are kept on this runner (local ${local}) and were not pushed: Yoda never overwrites someone else's push.`
                  : `The AI's commits (local ${local}) were not pushed: Yoda never overwrites someone else's push. This runner does not keep worktrees, so the next run starts again from the branch on the server.`,
                keep ? 'Answer to let the AI bring their commits in and continue on top, or take the task over.' : 'Answer to let the AI start again on top of their commits, or take the task over.',
              ].join('\n'),
              options: ['รวมงานของเขาแล้วทำต่อ / Bring their commits in and continue', 'หยุด ให้คนทำต่อ / Stop; a person takes over'],
              pushHeld: { branch: err.branch, expected: err.expected, found: err.found },
            }),
          )
          // The answer comes back to this runner, which continues the same session in the same worktree.
          if (keep) keepForFollowUp = true
          return { status: 'parked', runId }
        }
        log(`run ${runId}: pushed ${pack.code.branch}`)
        const evidenceText = tests ? evidenceSection(tests) : ''
        // 1.110.0: the commit pushed, and whether the push made the branch (core records Yoda's branches with it).
        const pushedCommit = await headCommit(ws).catch(() => null)
        const mr = await onRun(() =>
          core.openMergeRequest({
            runId,
            repoId: repo.repoId,
            sourceBranch: pack.code.branch,
            ...(pushedCommit && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(pushedCommit) ? { commit: pushedCommit, created: creates } : {}),
            title: mrTitle(pack.text, result.summary),
            description: `${result.summary.slice(0, 20000 - evidenceText.length - 2)}${evidenceText ? `\n\n${evidenceText}` : ''}`,
            // D12: failing checks open a draft, which does not complete the task.
            ...(tests?.status === 'failing' ? { draft: true } : {}),
          }),
        )
        mrUrl = mr.url
        log(`run ${runId}: merge request ${mr.url}`)
      }
    }

    // A filled template comes back through out/ (attach_artifact): it becomes the task's result file.
    let filesNote: string | null = null
    if (stepOut) {
      const { attached, skipped } = await onRun(() => uploadOutFiles(core, runId, join(cfg.workRoot, runId), result.summary, log))
      if (!attached.length) filesNote = 'No filled template was handed back (nothing usable in out/).'
      else if (skipped.length) filesNote = `Files not attached: ${skipped.join('; ')}`
    }
    // A code step whose agent changed nothing is done all the same: say so, so nobody waits for a merge request.
    const noChanges = code && !mrUrl ? NO_CODE_CHANGES : null
    const failing = tests?.status === 'failing' ? TESTS_FAILING : null
    const unchanged = code && mrUrl && noNewCommits ? noNewCommitsNote(noNewCommits) : null
    const policy = code ? policyNote([...denied], leftovers, buildHeld) : null
    const agentChecks = checkTool ? await agentChecksNote(checkTool.log) : null
    if (denied.size) log(`run ${runId}: the tool policy refused the agent ${denied.size} call(s): ${[...denied].slice(0, 5).join('; ')}`)
    const text = [result.summary.trim() || 'Done.', mrUrl ? `Merge request: ${mrUrl}` : null, noChanges, unchanged, failing, agentChecks, sandboxNote, policy, filesNote, note].filter(Boolean).join('\n\n')
    const usage: RunUsage | undefined = result.usage
    // D8/D9: the worktree and session stay for a follow-up; core is told which session and gets the digest.
    keepForFollowUp = !!packSession && !!workspace && cfg.keepWorktreesGb > 0
    const sessionReport = packSession ? { session: { id: agentSession, kept: keepForFollowUp, ...(digest ? { digest } : {}) } } : {}
    const { outcome } = await onRun(() =>
      core.submitResult({ runId, text: text.slice(0, 50000), ...(usage ? { usage } : {}), ...(tests ? { tests } : {}), ...sessionReport, ...(code && repo ? { repoId: repo.repoId } : {}) }),
    )
    log(`run ${runId}: submitted (${outcome})${noChanges ? ', no code changes' : ''}${failing ? ', checks failing: waits for a person' : ''}`)
    return { status: 'submitted', runId, outcome, mrUrl }
  } catch (err) {
    if (err instanceof Stop) {
      log(`run ${runId}: run no longer active in core; stopping`)
      return err.result
    }
    const error = shortError(err)
    // 1.122.2: the code to review cannot be read: core ends the task with this reason, and the step says so.
    if (err instanceof CodeUnreadable) {
      await release(true, `${err.why}: ${error}`.slice(0, 500))
      return { status: 'failed', runId, error }
    }
    // 1.81.0: a failed remote git command of the code host's (its 5xx, the network, the runner's access) is this
    // machine's, not the agent's: released without a strike, with its cause, like an `EnvironmentError`. Security
    // review of 1.81.0 (M2): the category comes from structured fields only (the remote command's own stderr lines,
    // an errno, an executor that did not start), never from text the agent's files can put in a message.
    const category = giveBackCategoryOf(err)
    if (category) {
      log(`run ${runId}: this runner cannot work it: ${error}`)
      const cause: GiveBackCause = { category, message: redactGiveBack(error), at: new Date().toISOString() }
      const retryAt = await release(false, `runner_environment: ${error}`.slice(0, 500), cause)
      if (retryAt) log(`run ${runId}: core retries it after ${retryAt}`)
      return { status: 'environment', runId, error, fatal: err instanceof EnvironmentError && err.fatal, ...(retryAt ? { retryAt } : {}) }
    }
    await release(true, error)
    return { status: 'failed', runId, error }
  } finally {
    clearInterval(heartbeat)
    await session?.close(0)
    await checkTool?.cleanup().catch(() => undefined)
    await toolSandbox?.cleanup().catch(() => undefined)
    // The real .env files back (before a kept worktree is recorded or a worktree removed).
    for (const p of envSwap?.restore() ?? []) log(`run ${runId}: could not put back the real .env file ${p}; the runner tries again at its next start`)
    await supervisor?.close().catch(() => undefined)
    await gitBroker?.close().catch(() => undefined)
    await imageCleanup?.().catch(() => undefined)
    if (kept) {
      // Left for this runner to continue after its restart: worktrees, session and `<runId>.run.json` stay.
      if (workspace) releaseWorktree(workspace)
      for (const { ws } of agentSpaces) releaseWorktree(ws)
    } else {
      await removeRunState(cfg, runId)
      // Before the worktree: its cleanup removes the run folder only when it is empty.
      for (const d of [stepIn, stepOut, evidenceDir, xpDir]) if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined)
      for (const d of [join(cfg.workRoot, runId, 'check-home'), join(cfg.workRoot, runId, 'check-fetch'), join(cfg.workRoot, runId, 'fetch-home'), join(cfg.workRoot, runId, 'agent-checks.log'), join(cfg.workRoot, runId, 'agent-checks.log.pids'), join(cfg.workRoot, runId, 'agent-tools.log'), join(cfg.workRoot, runId, 'agent-tools.log.pids')]) await rm(d, { recursive: true, force: true }).catch(() => undefined)
      if (workspace && keepForFollowUp) {
        // D9: left for a follow-up (the sweep removes it when core says the work is done, or for the disk cap).
        const ws = workspace
        releaseWorktree(ws)
        await keepSession(cfg, { sessionId: agentSession, runKey: worktreeKey, repoPath: lockKey, dir: ws.dir, clone: ws.clone, branch: keptBranch }).catch(
          (err: unknown) => log(`run ${runId}: could not record the kept worktree: ${shortError(err)}`),
        )
      } else if (workspace) {
        const ws = workspace
        await withRepoLock(lockKey, () => ws.cleanup())
      }
      if (scratch) await rm(join(cfg.workRoot, runId), { recursive: true, force: true }).catch(() => undefined)
      for (const { key, ws } of agentSpaces) await withRepoLock(key, () => ws.cleanup())
      if (agentRunDir && agentRunDir !== keptMockDir) await rm(agentRunDir, { recursive: true, force: true }).catch(() => undefined)
    }
    if (continued) markIdle(continued)
    // A session core thinks this runner holds, which it did not keep: core stops waiting for this runner.
    const notKept = [continued, packSession && !keepForFollowUp ? agentSession : null].filter((id): id is string => !!id && !(keepForFollowUp && id === agentSession))
    if (!kept && notKept.length) await core.keptSessions({ kept: [], dropped: [...new Set(notKept)] }).catch(() => undefined)
  }
}

/** Security review of PR #170, B3: the longest call sent to core (its schema's limit). */
export const MAX_ESCALATED = 8000

/**
 * B3: the text of a call core decides: a shell command as written (Bash, Monitor), any other call as its JSON. Never
 * cut: core's checks, Yoda's AI and the person on the task page judge the whole call the approval binds, so a longer
 * one is refused here (it is not sent, and not run).
 */
export function escalatedText(req: { tool_name: string; input: Record<string, unknown> }): { command: string } | { deny: string } {
  const tool = req.tool_name
  const command = tool === 'Bash' || tool === 'Monitor' ? String(req.input.command ?? '') : JSON.stringify({ tool, input: req.input })
  if (command.length > MAX_ESCALATED) return { deny: `Not run: this call is ${command.length} characters, and a call longer than ${MAX_ESCALATED} cannot be shown whole to whoever decides it. Split it into shorter calls (long text goes into a file with the Write tool, inside the worktree).` }
  return { command }
}
