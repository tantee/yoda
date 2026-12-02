import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import type { RunnerConfig } from './config.js'
import type { RunCode } from './core.js'

type Repo = RunCode['repos'][number]

/**
 * The branches a runner may create and push: `yoda/<8 hex>-<slug>` (core: runners/merge-requests.ts), and a write
 * agent task's `yoda/agent-<8 hex>-<slug>` (core: agent-tasks/write.ts).
 */
export const RUNNER_BRANCH = /^yoda\/(?:agent-)?[0-9a-f]{8}-[a-z0-9-]{1,60}$/

export type PushRefusal = 'default_branch' | 'not_runner_branch' | 'detached_head' | 'head_not_on_branch'

/** The runner refused to create or push a branch. Nothing was sent to the remote. */
export class PushRefused extends Error {
  override name = 'PushRefused'
  constructor(
    readonly reason: PushRefusal,
    detail?: string,
  ) {
    super(detail ? `push refused (${reason}): ${detail}` : `push refused (${reason})`)
  }
}

/** Strips `user:password@` from URLs, so git errors and `config show` never carry clone credentials. */
export const scrub = (s: string) => s.replace(/(\/\/)[^/@\s]+@/g, '$1***@')

/** A git command failed (its message has clone credentials removed). */
export class GitError extends Error {
  override name = 'GitError'
}

/**
 * This machine cannot work the run (no clone configured, a clone or fetch failed, a worktree is in the way, the
 * executor is not installed): not the task's fault, so the run is released without a strike. `fatal` means no
 * run can succeed until someone fixes the runner (the loop exits).
 */
export class EnvironmentError extends Error {
  override name = 'EnvironmentError'
  constructor(
    message: string,
    readonly fatal = false,
  ) {
    super(message)
  }
}

/**
 * Settings every git command of the runner runs with, whatever a repository's config says: no fsmonitor command, no
 * hooks. Together with an explicit `--git-dir` (worktree commands, `inWorktree`) nothing an agent can write in a
 * worktree makes the runner's own git run a command.
 */
export const SAFE_GIT_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']

/** Variables a local git command needs (identity, locale, paths, the operator's config files); never credentials, tokens or agent sockets. */
const LOCAL_GIT_ENV = /^(PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|SystemRoot|XDG_CONFIG_HOME|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)|GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM))$/

/** The environment of a git command that talks to no remote: the few variables it needs, no secrets. */
export function localGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && LOCAL_GIT_ENV.test(k)) out[k] = v
  out.GIT_TERMINAL_PROMPT = '0'
  return out
}

/** The environment of clone, fetch and push: the runner's, for git's credentials, without its core token and config. */
export function remoteGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0' }
  delete out.YODA_RUNNER_TOKEN
  delete out.YODA_RUNNER_CONFIG
  return out
}

/**
 * Runs git. Only commands that talk to the remote (`remote: true`: clone, fetch, push) get the runner's environment,
 * with the push credentials (`YODA_GIT_*` and its askpass, a credential helper, the SSH agent); the rest run with
 * `localGitEnv`.
 */
function git(cwd: string, args: string[], opts: { remote?: boolean } = {}): Promise<string> {
  const env = opts.remote ? remoteGitEnv() : localGitEnv()
  return new Promise((resolve, reject) => {
    execFile('git', [...SAFE_GIT_CONFIG, ...args], { cwd, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const name = args.find((a) => !a.startsWith('-') && !a.includes('=') && !a.startsWith('/')) ?? args[0]
      if (err) reject(new GitError(scrub(`git ${name} failed: ${String(stderr).trim() || err.message}`)))
      else resolve(String(stdout).trim())
    })
  })
}

const safeSegment = (s: string) => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'

/** `group/sub/repo` → `group-sub-repo`. */
const repoSlug = (path: string) => path.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'repo'

function checkRunnerBranch(branch: string, defaultBranch: string | null): void {
  if (branch === defaultBranch) throw new PushRefused('default_branch', branch)
  if (!RUNNER_BRANCH.test(branch)) throw new PushRefused('not_runner_branch', branch)
}

/**
 * The config key a repo is found under: `<host>/<path>` (`gitlab.example.org/team/app`) first, so two GitLabs with
 * the same path stay apart, then the bare `<path>` that configs before 1.9 use.
 */
export function repoSource(cfg: RunnerConfig, repo: Pick<Repo, 'path' | 'host'>): { key: string; source: RunnerConfig['repos'][string] } | undefined {
  const keys = repo.host ? [`${repo.host}/${repo.path}`, repo.path] : [repo.path]
  for (const key of keys) if (Object.hasOwn(cfg.repos, key)) return { key, source: cfg.repos[key]! }
  return undefined
}

/** The local clone for a repo: the configured clonePath, or `<workRoot>/clones/<path>`, cloned on first use. */
async function ensureClone(cfg: RunnerConfig, repo: Pick<Repo, 'path' | 'host'>): Promise<string> {
  const path = repo.path
  const found = repoSource(cfg, repo)
  const source = found?.source
  if (!source) throw new EnvironmentError(`no local clone configured for ${repo.host ? `${repo.host}/${path}` : path} (add it to "repos" in the runner config)`)
  if ('clonePath' in source) {
    if (!existsSync(source.clonePath)) throw new EnvironmentError(`clonePath for ${path} does not exist: ${source.clonePath}`)
    return source.clonePath
  }
  const segments = path.split('/')
  if (!segments.every(safeSegment)) throw new EnvironmentError(`unsafe repo path: ${path}`)
  const dir = join(cfg.workRoot, 'clones', ...segments)
  if (!existsSync(join(dir, '.git'))) {
    await mkdir(dirname(dir), { recursive: true })
    await git(dirname(dir), ['clone', '--quiet', '--', source.cloneUrl, dir], { remote: true })
  }
  return dir
}

/**
 * A worktree of a run. `gitDir` is its git dir inside the clone (`<clone>/.git/worktrees/<name>`), found by the
 * runner from the clone, never from the worktree's `.git` file, which the agent could rewrite.
 */
export type Workspace = { dir: string; gitDir: string; cleanup(): Promise<void> }

/** Worktree dirs of runs this process is working now; any other worktree under workRoot is left over. */
const activeWorktrees = new Set<string>()

const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}
const isInside = (root: string, p: string) => {
  const rel = relative(real(root), real(p))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** `git worktree list --porcelain`: each worktree's path and branch (null when detached); the main one first. */
async function worktrees(clone: string): Promise<{ path: string; branch: string | null }[]> {
  const out = await git(clone, ['worktree', 'list', '--porcelain'])
  return out
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split('\n')
      const path = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length)
      const branch = lines.find((l) => l.startsWith('branch '))?.slice('branch '.length) ?? null
      return path ? { path, branch } : null
    })
    .filter((w): w is { path: string; branch: string | null } => w !== null)
}

/** The git dir the clone keeps for the worktree at `dir` (`<common dir>/worktrees/<name>`), or null. */
async function worktreeGitDir(clone: string, dir: string): Promise<string | null> {
  const out = await git(clone, ['rev-parse', '--git-common-dir'])
  const root = join(isAbsolute(out) ? out : join(clone, out), 'worktrees')
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const back = (await readFile(join(root, name, 'gitdir'), 'utf8').catch(() => '')).trim()
    if (back && real(dirname(back)) === real(dir)) return join(root, name)
  }
  return null
}

/**
 * Puts the worktree's `.git` back as git made it (a file `gitdir: <gitDir>`), whatever the agent did to it: rewritten
 * to point elsewhere, replaced by a folder or a link. The runner's own git uses `--git-dir` anyway (`inWorktree`).
 */
export async function restoreDotGit(ws: Pick<Workspace, 'dir' | 'gitDir'>): Promise<boolean> {
  const dotGit = join(ws.dir, '.git')
  const st = await lstat(dotGit).catch(() => null)
  if (st?.isFile()) {
    const text = (await readFile(dotGit, 'utf8').catch(() => '')).trim()
    if (text.startsWith('gitdir: ') && real(text.slice('gitdir: '.length).trim()) === real(ws.gitDir)) return false
  }
  await rm(dotGit, { recursive: true, force: true })
  await writeFile(dotGit, `gitdir: ${ws.gitDir}\n`)
  return true
}

/**
 * Runs the runner's git in a worktree the agent worked in: `.git` restored first, then git with the runner-owned git
 * dir and work tree named explicitly (repository discovery never reads the worktree's `.git`), the safe settings and
 * no secrets in its environment unless it talks to the remote.
 */
async function inWorktree(ws: Pick<Workspace, 'dir' | 'gitDir'>, args: string[], opts: { remote?: boolean } = {}): Promise<string> {
  await restoreDotGit(ws)
  return git(ws.dir, ['--git-dir', ws.gitDir, '--work-tree', ws.dir, ...args], opts)
}

/**
 * Makes room for a worktree on `branch`: a worktree on it under workRoot that no run of this process is using
 * was left by a killed run, and is removed. On it anywhere else (the main checkout, a worktree of the person's
 * own), or in use by a run of this process, is an `EnvironmentError`.
 */
async function freeBranch(cfg: RunnerConfig, clone: string, branch: string): Promise<void> {
  const ref = `refs/heads/${branch}`
  const list = await worktrees(clone)
  for (const [i, w] of list.entries()) {
    if (w.branch !== ref) continue
    if (i === 0 || !isInside(cfg.workRoot, w.path)) {
      throw new EnvironmentError(
        `branch ${branch} is checked out at ${w.path}, outside the runner's workRoot; switch that checkout to another branch or remove the worktree`,
      )
    }
    if ([...activeWorktrees].some((d) => real(d) === real(w.path))) {
      throw new EnvironmentError(`branch ${branch} is in use by another run of this runner`)
    }
    await git(clone, ['worktree', 'remove', '--force', w.path]).catch(() => undefined)
    await rm(w.path, { recursive: true, force: true }).catch(() => undefined)
    const parent = dirname(w.path)
    if (isInside(cfg.workRoot, parent) && (await readdir(parent).catch(() => ['?'])).length === 0) await rmdir(parent).catch(() => undefined)
  }
  await git(clone, ['worktree', 'prune'])
}

/**
 * Fetches origin in the repo's clone and adds a worktree at `<workRoot>/<runId>/<repo-slug>` on `branch`, reset
 * to `origin/<branch>` when origin already has it (an earlier run pushed it), else to `origin/<defaultBranch>`.
 * With `detach` (runs that push nothing) the worktree is a detached HEAD at `origin/<defaultBranch>` instead.
 * A worktree a killed run left on the branch is removed first. `cleanup` removes the worktree, its dir and the
 * local branch; it never throws. Failures of this machine (clone, fetch, worktree) are `EnvironmentError`s.
 */
export async function prepareWorkspace(
  cfg: RunnerConfig,
  repo: Repo,
  branch: string,
  opts: { runId?: string; detach?: boolean } = {},
): Promise<Workspace> {
  if (!repo.defaultBranch) throw new Error(`${repo.path} has no default branch`)
  checkRunnerBranch(branch, repo.defaultBranch)
  const runId = opts.runId ?? randomUUID()
  if (!/^[A-Za-z0-9-]+$/.test(runId)) throw new Error('invalid run id')
  const detach = opts.detach ?? false
  const env = <T>(p: Promise<T>) =>
    p.catch((err: unknown) => {
      throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err))
    })
  const clone = await env(ensureClone(cfg, repo))
  await env(git(clone, ['fetch', '--quiet', '--prune', 'origin'], { remote: true }))
  await env(git(clone, ['worktree', 'prune']))
  const defaultBase = `refs/remotes/origin/${repo.defaultBranch}`
  await git(clone, ['rev-parse', '--verify', '--quiet', `${defaultBase}^{commit}`]).catch(() => {
    throw new EnvironmentError(`origin/${repo.defaultBranch} not found in ${repo.path}`)
  })
  // A previous run of this work item may have pushed the branch (then failed before its MR, or was parked):
  // continue from it, so new commits fast-forward and the push succeeds.
  const remoteBranch = `refs/remotes/origin/${branch}`
  const continued =
    !detach &&
    (await git(clone, ['rev-parse', '--verify', '--quiet', `${remoteBranch}^{commit}`]).then(
      () => true,
      () => false,
    ))
  const base = continued ? remoteBranch : defaultBase
  if (!detach) await env(freeBranch(cfg, clone, branch))

  const runDir = join(cfg.workRoot, runId)
  const dir = join(runDir, repoSlug(repo.path))
  let added = false
  let gitDir = ''
  const cleanup = async () => {
    activeWorktrees.delete(dir)
    if (added && gitDir) await restoreDotGit({ dir, gitDir }).catch(() => undefined)
    if (added) await git(clone, ['worktree', 'remove', '--force', dir]).catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    if (existsSync(runDir) && (await readdir(runDir).catch(() => ['?'])).length === 0) await rmdir(runDir).catch(() => undefined)
    await git(clone, ['worktree', 'prune']).catch(() => undefined)
    if (added && !detach) await git(clone, ['branch', '-D', branch]).catch(() => undefined)
    added = false
  }
  try {
    await mkdir(runDir, { recursive: true })
    const args = detach ? ['--detach', dir, defaultBase] : ['--no-track', '-B', branch, dir, base]
    await git(clone, ['worktree', 'add', '--quiet', ...args])
    added = true
    activeWorktrees.add(dir)
    gitDir = (await worktreeGitDir(clone, dir)) ?? ''
    if (!gitDir) throw new EnvironmentError(`the git dir of the worktree ${dir} was not found in the clone`)
  } catch (err) {
    await cleanup()
    throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err))
  }
  return { dir, gitDir, cleanup }
}

/**
 * The worktree a run of this runner left at `<workRoot>/<runId>/<repo-slug>` (it was stopped while held, or the
 * runner restarted), to continue it as it is: no fetch, no reset, uncommitted changes kept. Null when it is gone
 * (or is not a worktree of the repo's clone). `cleanup` is `prepareWorkspace`'s.
 */
export async function reuseWorkspace(cfg: RunnerConfig, repo: Repo, branch: string, opts: { runId: string; detach?: boolean }): Promise<Workspace | null> {
  if (!/^[A-Za-z0-9-]+$/.test(opts.runId)) throw new Error('invalid run id')
  const runDir = join(cfg.workRoot, opts.runId)
  const dir = join(runDir, repoSlug(repo.path))
  if (!existsSync(join(dir, '.git'))) return null
  const clone = await ensureClone(cfg, repo).catch(() => null)
  if (!clone) return null
  const listed = await worktrees(clone).catch(() => [])
  if (!listed.some((w) => real(w.path) === real(dir))) return null
  // From the clone, never from the worktree's `.git` (the agent of the earlier attempt could have rewritten it).
  const gitDir = await worktreeGitDir(clone, dir).catch(() => null)
  if (!gitDir) return null
  activeWorktrees.add(dir)
  const detach = opts.detach ?? false
  let added = true
  const cleanup = async () => {
    activeWorktrees.delete(dir)
    if (added && gitDir) await restoreDotGit({ dir, gitDir }).catch(() => undefined)
    if (added) await git(clone, ['worktree', 'remove', '--force', dir]).catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    if (existsSync(runDir) && (await readdir(runDir).catch(() => ['?'])).length === 0) await rmdir(runDir).catch(() => undefined)
    await git(clone, ['worktree', 'prune']).catch(() => undefined)
    if (added && !detach) await git(clone, ['branch', '-D', branch]).catch(() => undefined)
    added = false
  }
  return { dir, gitDir, cleanup }
}

/** Forgets a worktree of this process without removing it (a run kept for its runner to continue later). */
export function releaseWorktree(ws: Workspace): void {
  activeWorktrees.delete(ws.dir)
}

/**
 * Pushes `branch` to origin as `refs/heads/<branch>` (an explicit refspec, so push config cannot redirect it).
 * Refused, before anything is sent, for the default branch, a non-runner branch, a detached HEAD, or a HEAD
 * that is on another branch.
 */
export async function pushBranch(ws: Pick<Workspace, 'dir' | 'gitDir'>, branch: string, defaultBranch: string): Promise<void> {
  checkRunnerBranch(branch, defaultBranch)
  const head = await inWorktree(ws, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => null)
  if (head === null) throw new PushRefused('detached_head')
  if (head !== `refs/heads/${branch}`) throw new PushRefused('head_not_on_branch', head)
  const ref = `refs/heads/${branch}`
  await inWorktree(ws, ['push', '--quiet', '--no-verify', '--set-upstream', 'origin', `${ref}:${ref}`], { remote: true })
}

/** Whether HEAD has commits that `base` (e.g. `origin/main`) does not. */
export async function hasNewCommits(ws: Pick<Workspace, 'dir' | 'gitDir'>, base: string): Promise<boolean> {
  return Number(await inWorktree(ws, ['rev-list', '--count', `${base}..HEAD`])) > 0
}

/** The commit HEAD is on (the one a push sends). */
export async function headCommit(ws: Pick<Workspace, 'dir' | 'gitDir'>): Promise<string> {
  return inWorktree(ws, ['rev-parse', 'HEAD'])
}

/**
 * Commits whatever the agent left uncommitted (`git add -A`, so .gitignore applies) on the current branch.
 * Returns whether it made a commit. The push guard still checks the branch afterwards.
 */
export async function commitLeftovers(ws: Pick<Workspace, 'dir' | 'gitDir'>, message: string): Promise<boolean> {
  if (!(await inWorktree(ws, ['status', '--porcelain']))) return false
  await inWorktree(ws, ['add', '-A'])
  await inWorktree(ws, ['commit', '--quiet', '--no-verify', '-m', message])
  return true
}
