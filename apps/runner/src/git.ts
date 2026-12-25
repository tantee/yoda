import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import type { RunnerConfig } from './config.js'
import type { RunCode } from './core.js'
import { IMPORT_BRANCH, type CodeUnread, type GiveBackCategory } from '@yoda/shared'
import { parsePorcelain, type LeftoverChange } from './commit-message.js'

type Repo = RunCode['repos'][number]

/**
 * The branches a runner may create and push: `yoda/<8 hex>-<slug>` (core: runners/merge-requests.ts), and a write
 * agent task's `yoda/agent-<8 hex>-<slug>` (core: agent-tasks/write.ts).
 */
export const RUNNER_BRANCH = /^yoda\/(?:agent-)?[0-9a-f]{8}-[a-z0-9-]{1,60}$/

/**
 * Core 1.47+: a branch imported into the work item (someone started it outside Yoda). The runner takes it from core's
 * pack only when its name is a plain git branch name (`IMPORT_BRANCH`) and not one of Yoda's own, a stream or a release
 * branch (core refuses those at the import, and refuses protected and default branches too).
 */
const NOT_IMPORTABLE = /^(?:yoda|stream|release|releases)\//i

export type PushRefusal = 'default_branch' | 'not_runner_branch' | 'detached_head' | 'head_not_on_branch'

/**
 * Someone else pushed to the branch after the runner fetched it (`expected`; null: it did not exist then) and the
 * remote is at `found` now. Nothing was pushed: the runner asks a person instead of overwriting their work.
 */
export class RemoteMoved extends Error {
  override name = 'RemoteMoved'
  constructor(
    readonly branch: string,
    readonly expected: string | null,
    readonly found: string | null,
  ) {
    super(`the remote branch ${branch} moved since the runner fetched it (${expected?.slice(0, 12) ?? 'absent'} → ${found?.slice(0, 12) ?? 'deleted'})`)
  }
}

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

/**
 * A git command failed (its message has clone credentials removed). `remote`: a command that talked to the code host
 * (clone, fetch, ls-remote, push), with its stderr; only such an error can be the code host's fault (give-backs, M2).
 */
export class GitError extends Error {
  override name = 'GitError'
  constructor(
    message: string,
    readonly remote: { stderr: string } | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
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
    /** 1.81.0: what kind of failure, when the runner knows it from a structured field (an exit, an errno). */
    readonly category: GiveBackCategory | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** 1.122.2: the code a review is about cannot be read here (the commit is gone, no access): the review ends, saying so. */
export class CodeUnreadable extends Error {
  override name = 'CodeUnreadable'
  constructor(
    readonly why: CodeUnread,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** The failed remote git command behind an error (itself or one it wraps), or null. */
export function remoteGitFailure(err: unknown): GitError | null {
  for (let e: unknown = err, i = 0; e instanceof Error && i < 8; e = e.cause, i++) if (e instanceof GitError && e.remote) return e
  return null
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

/** `git config --list -z` output: `key\nvalue` entries (a key alone for a value-less boolean), NUL-separated. */
export function parseConfigList(out: string): [string, string][] {
  return out
    .split('\0')
    .filter(Boolean)
    .map((e) => {
      const nl = e.indexOf('\n')
      return nl < 0 ? ([e, 'true'] as [string, string]) : ([e.slice(0, nl), e.slice(nl + 1)] as [string, string])
    })
}

/** `git config --list --show-scope -z` output: `scope\0key\nvalue` entries, NUL-separated. */
export function parseScopedConfigList(out: string): [scope: string, key: string, value: string][] {
  const parts = out.split('\0')
  const entries: [string, string, string][] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [scope, entry] = [parts[i]!, parts[i + 1]!]
    if (!scope || !entry) continue
    const [kv] = parseConfigList(entry)
    if (kv) entries.push([scope, ...kv])
  }
  return entries
}

/**
 * Scopes git reads outside any repository that are the machine's or the operator's, not a repository's: `system`,
 * `global`, and the files git reads besides them with scope `unknown` (Apple's git: the Xcode / Command Line Tools
 * `gitconfig` with `credential.helper=osxkeychain`; Git for Windows: the program-data config). Never `local`,
 * `worktree` (a repository's, which a task can edit) or `command` (`GIT_CONFIG_*`, added from the environment).
 */
const UNTRUSTED_SCOPES = new Set(['local', 'worktree', 'command'])

/** The trusted entries of `git config --list --show-scope -z` output (no `local`, `worktree` or `command` scope). */
export function machineConfig(scopedList: string): [string, string][] {
  return parseScopedConfigList(scopedList)
    .filter(([scope]) => !UNTRUSTED_SCOPES.has(scope))
    .map(([, k, v]) => [k, v])
}

/** Reads the config git sees outside any repository, in an empty scratch dir (no repository found above it either). */
async function readMachineGitConfig(): Promise<[string, string][]> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-gitcfg-'))
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    new Promise<string>((resolve, reject) => {
      const env = { ...localGitEnv(), GIT_CEILING_DIRECTORIES: dirname(dir), ...extra }
      execFile('git', args, { cwd: dir, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
    })
  try {
    try {
      return machineConfig(await run(['config', '--list', '--includes', '--show-scope', '-z']))
    } catch {
      // A git before 2.26 (no --show-scope), or a system file git cannot parse (git then fails every command): the
      // system and global files on their own, the global one without the system one, so it is not lost with it.
      const system = process.env.GIT_CONFIG_NOSYSTEM ? '' : await run(['config', '--system', '--list', '--includes', '-z']).catch(() => '')
      const global = await run(['config', '--global', '--list', '--includes', '-z'], { GIT_CONFIG_NOSYSTEM: '1' }).catch(() => '')
      return [...parseConfigList(system), ...parseConfigList(global)]
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

let trusted: Promise<[string, string][]> | undefined

/**
 * The operator's git config (what git reads outside a repository: the system and global files, the extra files of
 * Apple's git and Git for Windows; includes resolved) as this runner process first saw it, before any agent ran.
 * Credentialed commands use this copy instead of the files: a task that runs commands runs them as the runner's user
 * and could rewrite `~/.gitconfig` (a credential helper, `core.sshCommand`, `url.<x>.insteadOf`) to get the runner's
 * credentials on its next push.
 */
export function trustedGitConfig(): Promise<[string, string][]> {
  trusted ??= readMachineGitConfig().then((all) => all.filter(([k]) => !/^include(if)?\./i.test(k)))
  return trusted
}

/** Forgets the copy of the operator's git config (tests; a new process reads it again anyway). */
export function resetTrustedGitConfig(): void {
  trusted = undefined
}

/** A git error that means the server asked for credentials and git had none to give (prompts are off). */
const NO_CREDENTIALS = /could not read (Username|Password)|terminal prompts disabled|Authentication failed|HTTP Basic: Access denied|returned error: 401/i

const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return null
  }
}

/** Whether the config has a credential helper git would ask for `url` (`credential.helper` or `credential.<url>.helper`). */
export function hasCredentialHelper(config: [string, string][], url: string): boolean {
  const host = hostOf(url)
  return config.some(([k, v]) => {
    const m = /^credential\.(?:(.+)\.)?helper$/i.exec(k)
    if (!m || !v.trim()) return false
    return !m[1] || url.startsWith(m[1]) || (host !== null && hostOf(m[1]) === host)
  })
}

/**
 * What to do when a credentialed git command over HTTPS failed for want of credentials, or null when the error is
 * another one (or the URL is not HTTP). Docs: operations.md, "Runner git credentials".
 */
export function credentialHint(message: string, url: string, config: [string, string][], env: NodeJS.ProcessEnv = process.env): string | null {
  if (!NO_CREDENTIALS.test(message) || !/^https?:\/\//i.test(url)) return null
  const host = hostOf(url) ?? url
  const restart = 'then restart the runner (it reads its git setup once, at start)'
  if (hasCredentialHelper(config, url) || env.GIT_ASKPASS || env.YODA_GIT_PASSWORD) {
    return `git has no stored credentials for ${host} that it accepts: sign in once as the runner's user (git ls-remote ${scrub(url)}) or renew the token in the credential helper, ${restart}`
  }
  return `no git credentials for ${host}: configure a credential helper as the runner's user (git config --global credential.helper osxkeychain on macOS, manager on Windows, store or libsecret on Linux, then sign in once with git ls-remote ${scrub(url)}), or set YODA_GIT_USERNAME / YODA_GIT_PASSWORD with an askpass (server image), ${restart}`
}

/** `err` with `credentialHint` appended to its message when it applies (same class, so callers treat it the same). */
async function withCredentialHint(err: unknown, url: string): Promise<unknown> {
  if (!(err instanceof Error)) return err
  const hint = credentialHint(err.message, url, await trustedGitConfig())
  if (!hint) return err
  return err instanceof EnvironmentError ? new EnvironmentError(`${err.message} (${hint})`, err.fatal, err.category, { cause: err }) : new GitError(`${err.message} (${hint})`, err instanceof GitError ? err.remote : null, { cause: err })
}

/**
 * The environment of a credentialed git command (clone, fetch, push): `remoteGitEnv`, git's own config files ignored
 * (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`) and the copy `trustedGitConfig` made passed as `GIT_CONFIG_*`
 * instead (after the operator's own `GIT_CONFIG_*`, which come from the runner's environment). The repository's own
 * config is never read: these commands run in a scratch git dir the runner makes (`withScratchGitDir`).
 */
export function credentialedGitEnv(config: [string, string][], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = remoteGitEnv(env)
  const pairs: [string, string][] = [...config]
  const n = Number(env.GIT_CONFIG_COUNT ?? 0)
  for (let i = 0; i < n; i++) {
    const k = env[`GIT_CONFIG_KEY_${i}`]
    if (k) pairs.push([k, env[`GIT_CONFIG_VALUE_${i}`] ?? ''])
  }
  for (const k of Object.keys(out)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) delete out[k]
  out.GIT_CONFIG_NOSYSTEM = '1'
  out.GIT_CONFIG_GLOBAL = '/dev/null'
  out.GIT_CONFIG_COUNT = String(pairs.length)
  pairs.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k
    out[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return out
}

/**
 * Runs git. Only credentialed commands (`remote: true`: clone, fetch, push) get the runner's environment, with the
 * push credentials (`YODA_GIT_*` and its askpass, the SSH agent), and the operator's git config as first seen
 * (`credentialedGitEnv`); the rest run with `localGitEnv`.
 */
async function git(cwd: string, args: string[], opts: { remote?: boolean; input?: string; okExit?: number[] } = {}): Promise<string> {
  const env = opts.remote ? credentialedGitEnv(await trustedGitConfig()) : localGitEnv()
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...SAFE_GIT_CONFIG, ...args], { cwd, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const name = args.find((a) => !a.startsWith('-') && !a.includes('=') && !a.startsWith('/')) ?? args[0]
      if (err && typeof err.code === 'number' && opts.okExit?.includes(err.code)) resolve(String(stdout).trim())
      else if (err) reject(new GitError(scrub(`git ${name} failed: ${String(stderr).trim() || err.message}`), opts.remote ? { stderr: scrub(String(stderr)) } : null))
      else resolve(String(stdout).trim())
    })
    if (opts.input !== undefined) child.stdin?.end(opts.input)
  })
}

/** The clone's common git dir (`<clone>/.git` for a normal clone), absolute. */
async function commonDir(clone: string): Promise<string> {
  const out = await git(clone, ['rev-parse', '--git-common-dir'])
  return isAbsolute(out) ? out : join(clone, out)
}

/**
 * Runs `fn` with a scratch bare repository that borrows the clone's objects (`objects/info/alternates`) and has only
 * the config `git init` writes. Credentialed commands run there, so nothing in the clone's config (which a task that
 * runs commands can edit: `core.sshCommand`, `credential.helper`, `url.<x>.insteadOf`, `http.proxy`, `remote.*.url`
 * or `pushurl`, `include.path`) is read by a git command holding the runner's credentials.
 */
async function withScratchGitDir<T>(clone: string, fn: (gitDir: string, cwd: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'yoda-runner-git-'))
  try {
    const gitDir = join(base, 'repo.git')
    await git(base, ['init', '--quiet', '--bare', '--template=', gitDir])
    await mkdir(join(gitDir, 'objects', 'info'), { recursive: true })
    await writeFile(join(gitDir, 'objects', 'info', 'alternates'), `${join(await commonDir(clone), 'objects')}\n`)
    return await fn(gitDir, base)
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** The origin URL a repo's clone was first seen with in this process (clonePath repos). */
const originUrls = new Map<string, string>()

/**
 * The URL the runner fetches from and pushes to, never read from the clone while a task may have changed it: the
 * runner config's `cloneUrl`, or for a `clonePath` the clone's `remote.origin.url` as this process first read it.
 */
async function originUrl(cfg: RunnerConfig, repo: Pick<Repo, 'path' | 'host'>, clone: string): Promise<string> {
  const source = repoSource(cfg, repo)?.source
  if (source && 'cloneUrl' in source) return source.cloneUrl
  const key = real(clone)
  const known = originUrls.get(key)
  if (known) return known
  const url = await git(clone, ['config', '--local', '--get', 'remote.origin.url']).catch(() => '')
  if (!url) throw new EnvironmentError(`the clone of ${repo.path} has no origin remote`)
  originUrls.set(key, url)
  return url
}

/**
 * Fetches the origin's branches into the clone's `refs/remotes/origin/*`: the network fetch runs in a scratch git dir
 * (with the clone's remote-tracking branches as a start, so only new objects come), then that scratch dir pushes them
 * into the clone, with no credentials.
 */
async function fetchOrigin(clone: string, url: string): Promise<void> {
  await withScratchGitDir(clone, async (gitDir, cwd) => {
    const refs = await git(clone, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes/origin/'])
    const known = refs
      .split('\n')
      .map((l) => l.split(' '))
      .filter(([sha, ref]) => sha && ref && ref !== 'refs/remotes/origin/HEAD')
      .map(([sha, ref]) => [sha!, ref!.slice('refs/remotes/origin/'.length)] as const)
    const tracked = known.map(([, b]) => b)
    const lines = known.map(([sha, b]) => `create refs/heads/${b} ${sha}`)
    if (lines.length) await git(cwd, ['--git-dir', gitDir, 'update-ref', '--stdin'], { input: `${lines.join('\n')}\n` })
    await git(cwd, ['--git-dir', gitDir, 'fetch', '--quiet', '--prune', '--no-tags', '--', url, '+refs/heads/*:refs/heads/*'], { remote: true })
    // Into the clone from the scratch side (whose config is git's own), so no `url.<x>.insteadOf` of the clone applies.
    await git(cwd, ['--git-dir', gitDir, 'push', '--quiet', '--no-verify', '--', await commonDir(clone), '+refs/heads/*:refs/remotes/origin/*'])
    // Branches deleted on the origin (`--prune` would also take `origin/HEAD`, a symref, and is refused).
    const kept = new Set((await git(cwd, ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'])).split('\n').filter(Boolean))
    const gone = tracked.filter((b) => !kept.has(b)).map((b) => `delete refs/remotes/origin/${b}`)
    if (gone.length) await git(clone, ['update-ref', '--stdin'], { input: `${gone.join('\n')}\n` })
  })
}

const safeSegment = (s: string) => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..'

/** Folders of a run directory that are not worktrees: the step files (`in`, `out`) and a scratch dir. */
const RESERVED_RUN_FOLDERS = new Set(['in', 'out', 'scratch'])

/**
 * `group/sub/repo` → `group-sub-repo`. A slug that would take a run folder's name (`in`, `out`, `scratch`, in any
 * case: file systems may ignore it) gets `-repo` added, so a repository never shares a folder with the step files.
 */
export const repoSlug = (path: string) => {
  const slug = path.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'repo'
  return RESERVED_RUN_FOLDERS.has(slug.toLowerCase()) ? `${slug}-repo` : slug
}

function checkRunnerBranch(branch: string, defaultBranch: string | null, imported = false): void {
  if (branch === defaultBranch) throw new PushRefused('default_branch', branch)
  if (imported) {
    if (!IMPORT_BRANCH.test(branch) || NOT_IMPORTABLE.test(branch)) throw new PushRefused('not_runner_branch', branch)
    return
  }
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
    await git(dirname(dir), ['clone', '--quiet', '--', source.cloneUrl, dir], { remote: true }).catch(async (err: unknown) => {
      throw await withCredentialHint(err, source.cloneUrl)
    })
  }
  return dir
}

/**
 * A worktree of a run. `gitDir` is its git dir inside the clone (`<clone>/.git/worktrees/<name>`), found by the
 * runner from the clone, never from the worktree's `.git` file, which the agent could rewrite.
 */
export type Workspace = {
  dir: string
  gitDir: string
  /** The repo's clone and the URL the runner pushes to (`originUrl`), never the clone's `origin` as it is now. */
  clone: string
  remoteUrl: string
  /**
   * 1.47.0: the branch's commit on origin when the runner last fetched it (null: origin did not have it). Before a
   * push the runner checks origin is still there, so it never pushes over someone else's push.
   */
  fetchedHead?: string | null
  cleanup(): Promise<void>
}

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
async function inWorktree(ws: Pick<Workspace, 'dir' | 'gitDir'>, args: string[], opts: { remote?: boolean; okExit?: number[] } = {}): Promise<string> {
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
  opts: { runId?: string; detach?: boolean; base?: string; imported?: boolean } = {},
): Promise<Workspace> {
  if (!repo.defaultBranch) throw new Error(`${repo.path} has no default branch`)
  checkRunnerBranch(branch, repo.defaultBranch, opts.imported)
  const runId = opts.runId ?? randomUUID()
  if (!/^[A-Za-z0-9-]+$/.test(runId)) throw new Error('invalid run id')
  const detach = opts.detach ?? false
  const env = <T>(p: Promise<T>) =>
    p.catch((err: unknown) => {
      throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err), false, null, { cause: err })
    })
  const clone = await env(ensureClone(cfg, repo))
  const url = await env(originUrl(cfg, repo, clone))
  await env(
    fetchOrigin(clone, url).catch(async (err: unknown) => {
      throw await withCredentialHint(err, url)
    }),
  )
  await env(git(clone, ['worktree', 'prune']))
  const defaultBase = `refs/remotes/origin/${repo.defaultBranch}`
  await git(clone, ['rev-parse', '--verify', '--quiet', `${defaultBase}^{commit}`]).catch(() => {
    throw new EnvironmentError(`origin/${repo.defaultBranch} not found in ${repo.path}`)
  })
  // A previous run of this work item may have pushed the branch (then failed before its MR, or was parked):
  // continue from it, so new commits fast-forward and the push succeeds.
  const remoteBranch = `refs/remotes/origin/${branch}`
  const fetchedHead = await git(clone, ['rev-parse', '--verify', '--quiet', `${remoteBranch}^{commit}`]).then(
    (sha) => sha || null,
    () => null,
  )
  const continued = !detach && fetchedHead !== null
  // A conflict resolution (phase D) starts from the item branch it resolves, not the default branch.
  const from = opts.base ? `refs/remotes/origin/${opts.base}` : defaultBase
  if (opts.base) {
    await git(clone, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`]).catch(() => {
      throw new EnvironmentError(`origin/${opts.base} not found in ${repo.path}`)
    })
  }
  const base = continued ? remoteBranch : from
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
    throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err), false, null, { cause: err })
  }
  return { dir, gitDir, clone, remoteUrl: url, fetchedHead: detach ? null : fetchedHead, cleanup }
}

/** A detached worktree of `clone` at `commit`, in `<workRoot>/<runId>/<folder>`; its `cleanup` never throws. */
async function addDetached(cfg: RunnerConfig, o: { clone: string; url: string; runId: string; folder: string; commit: string }): Promise<Workspace> {
  const { clone, url } = o
  const runDir = join(cfg.workRoot, o.runId)
  const dir = join(runDir, o.folder)
  let added = false
  let gitDir = ''
  const cleanup = async () => {
    activeWorktrees.delete(dir)
    if (added && gitDir) await restoreDotGit({ dir, gitDir }).catch(() => undefined)
    if (added) await git(clone, ['worktree', 'remove', '--force', dir]).catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    if (existsSync(runDir) && (await readdir(runDir).catch(() => ['?'])).length === 0) await rmdir(runDir).catch(() => undefined)
    await git(clone, ['worktree', 'prune']).catch(() => undefined)
    added = false
  }
  try {
    await mkdir(runDir, { recursive: true })
    await git(clone, ['worktree', 'add', '--quiet', '--detach', dir, o.commit])
    added = true
    activeWorktrees.add(dir)
    gitDir = (await worktreeGitDir(clone, dir)) ?? ''
    if (!gitDir) throw new EnvironmentError(`the git dir of the worktree ${dir} was not found in the clone`)
  } catch (err) {
    await cleanup()
    throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err), false, null, { cause: err })
  }
  return { dir, gitDir, clone, remoteUrl: url, fetchedHead: null, cleanup }
}

/**
 * 1.67.0: a read-only (detached) worktree of another repository at `ref` (an earlier phase's merge request branch, or
 * its default branch once merged), at `<workRoot>/<runId>/<repo-slug>` beside the run's own worktree. When origin has
 * no such branch (deleted after the merge) it falls back to the default branch, and says so (`fellBack`). Failures of
 * this machine (the repo is not set up on this runner, clone, fetch) are `EnvironmentError`s.
 */
export async function prepareReadOnly(cfg: RunnerConfig, repo: Repo, ref: string, opts: { runId: string }): Promise<Workspace & { at: string; fellBack: boolean }> {
  if (!repo.defaultBranch) throw new EnvironmentError(`${repo.path} has no default branch`)
  if (!/^[A-Za-z0-9-]+$/.test(opts.runId)) throw new Error('invalid run id')
  const env = <T>(p: Promise<T>) =>
    p.catch((err: unknown) => {
      throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err), false, null, { cause: err })
    })
  const clone = await env(ensureClone(cfg, repo))
  const url = await env(originUrl(cfg, repo, clone))
  await env(
    fetchOrigin(clone, url).catch(async (err: unknown) => {
      throw await withCredentialHint(err, url)
    }),
  )
  await env(git(clone, ['worktree', 'prune']))
  const has = async (r: string) => !!(await git(clone, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${r}^{commit}`]).catch(() => ''))
  const fellBack = !(await has(ref))
  const at = fellBack ? repo.defaultBranch : ref
  if (fellBack && !(await has(at))) throw new EnvironmentError(`origin/${at} not found in ${repo.path}`)
  const ws = await addDetached(cfg, { clone, url, runId: opts.runId, folder: repoSlug(repo.path), commit: `refs/remotes/origin/${at}` })
  return { ...ws, at, fellBack }
}

/** A merge request to check out: `headSha` is the commit core pinned for the run. */
export type MergeAt = { iid: number; targetBranch: string | null; headSha: string }

/** The folder of a merge request's checkout: the repository's own for its first, `<repo>-mr-<n>` for another. */
export const mergeFolder = (path: string, iid: number, first: boolean) => (first ? repoSlug(path) : `${repoSlug(path)}-mr-${iid}`)

/** Where a merge request's branch left its target (what a review diffs from), or null when that cannot be told here. */
export async function mergeBaseOf(clone: string, m: MergeAt): Promise<string | null> {
  if (!m.targetBranch) return null
  const base = await git(clone, ['merge-base', m.headSha, `refs/remotes/origin/${m.targetBranch}`]).catch(() => '')
  return /^[0-9a-f]{40,64}$/.test(base) ? base : null
}

/**
 * 1.122.2: a detached, read-only worktree at a merge request's head commit, with the target branch in the same clone.
 * The commit comes with the branches; one no branch holds any more is asked for by the host's own ref of the merge
 * request (`refs/merge-requests/<n>/head` on GitLab, `refs/pull/<n>/head` on GitHub), with the same credentials and in
 * the same scratch dir. `CodeUnreadable` when the commit cannot be had; this machine's own failures are
 * `EnvironmentError`s.
 */
export async function prepareMerge(cfg: RunnerConfig, repo: Repo, m: MergeAt, opts: { runId: string; folder: string }): Promise<Workspace & { base: string | null }> {
  if (!/^[A-Za-z0-9-]+$/.test(opts.runId)) throw new Error('invalid run id')
  if (!/^[0-9a-f]{40,64}$/.test(m.headSha)) throw new CodeUnreadable('code_unreadable', `!${m.iid} of ${repo.path} has no commit`)
  const env = <T>(p: Promise<T>) =>
    p.catch((err: unknown) => {
      throw err instanceof EnvironmentError ? err : new EnvironmentError(err instanceof Error ? err.message : String(err), false, null, { cause: err })
    })
  const clone = await env(ensureClone(cfg, repo))
  const url = await env(originUrl(cfg, repo, clone))
  await env(
    fetchOrigin(clone, url).catch(async (err: unknown) => {
      throw await withCredentialHint(err, url)
    }),
  )
  await env(git(clone, ['worktree', 'prune']))
  const has = () => git(clone, ['cat-file', '-e', `${m.headSha}^{commit}`]).then(() => true, () => false)
  const kept = `refs/yoda-runner/mr-${opts.runId}-${m.iid}`
  let fetched = false
  if (!(await has())) {
    await withScratchGitDir(clone, async (gitDir, cwd) => {
      for (const ref of [`refs/merge-requests/${m.iid}/head`, `refs/pull/${m.iid}/head`]) {
        const got = await git(cwd, ['--git-dir', gitDir, 'fetch', '--quiet', '--no-tags', '--', url, `+${ref}:refs/heads/mr`], { remote: true }).then(() => true, () => false)
        if (!got) continue
        await git(cwd, ['--git-dir', gitDir, 'push', '--quiet', '--no-verify', '--', await commonDir(clone), `+refs/heads/mr:${kept}`])
        fetched = true
        return
      }
    })
    if (!(await has())) {
      if (fetched) await git(clone, ['update-ref', '-d', kept]).catch(() => undefined)
      throw new CodeUnreadable('code_gone', `commit ${m.headSha.slice(0, 12)} of !${m.iid} is not in ${repo.path} any more`)
    }
  }
  try {
    const ws = await addDetached(cfg, { clone, url, runId: opts.runId, folder: opts.folder, commit: m.headSha })
    return { ...ws, base: await mergeBaseOf(clone, m) }
  } finally {
    // The worktree's HEAD holds the commit now.
    if (fetched) await git(clone, ['update-ref', '-d', kept]).catch(() => undefined)
  }
}

/**
 * The worktree a run of this runner left at `<workRoot>/<runId>/<repo-slug>` (it was stopped while held, or the
 * runner restarted), to continue it as it is: no fetch, no reset, uncommitted changes kept. Null when it is gone
 * (or is not a worktree of the repo's clone). `cleanup` is `prepareWorkspace`'s.
 */
export async function reuseWorkspace(cfg: RunnerConfig, repo: Repo, branch: string, opts: { runId: string; detach?: boolean; folder?: string }): Promise<Workspace | null> {
  if (!/^[A-Za-z0-9-]+$/.test(opts.runId)) throw new Error('invalid run id')
  const runDir = join(cfg.workRoot, opts.runId)
  const dir = join(runDir, opts.folder ?? repoSlug(repo.path))
  if (!existsSync(join(dir, '.git'))) return null
  const clone = await ensureClone(cfg, repo).catch(() => null)
  if (!clone) return null
  const listed = await worktrees(clone).catch(() => [])
  if (!listed.some((w) => real(w.path) === real(dir))) return null
  // From the clone, never from the worktree's `.git` (the agent of the earlier attempt could have rewritten it).
  const gitDir = await worktreeGitDir(clone, dir).catch(() => null)
  if (!gitDir) return null
  const remoteUrl = await originUrl(cfg, repo, clone).catch(() => null)
  if (!remoteUrl) return null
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
  // What the clone last fetched of the branch (the run was prepared, or its kept worktree refreshed, from it).
  const fetchedHead = detach ? null : await git(clone, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(() => null)
  return { dir, gitDir, clone, remoteUrl, fetchedHead: fetchedHead || null, cleanup }
}

/**
 * D8: a kept worktree that a follow-up continues. Fetches origin, then brings the worktree to what origin has on
 * `branch` when someone pushed on top of the runner's last push (fast-forward) or rewrote the branch (reset). Work of
 * this session not pushed yet (a parked run) is left as it is. Returns a note for the agent, or null when nothing
 * changed. A failed fetch is an `EnvironmentError`.
 */
export async function refreshKeptWorkspace(ws: Workspace, branch: string): Promise<string | null> {
  // What the clone had of the branch before this fetch: a later origin that contains it was pushed on top, not rewritten.
  const before = await git(ws.clone, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(() => null)
  await fetchOrigin(ws.clone, ws.remoteUrl).catch(async (err: unknown) => {
    const e = await withCredentialHint(err, ws.remoteUrl)
    throw e instanceof EnvironmentError ? e : new EnvironmentError(e instanceof Error ? e.message : String(e), false, null, { cause: e })
  })
  const remote = await git(ws.clone, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(() => null)
  ws.fetchedHead = remote || null
  if (!remote) return null
  const local = await inWorktree(ws, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (local === remote) return null
  const ancestor = (a: string, b: string) => inWorktree(ws, ['merge-base', '--is-ancestor', a, b]).then(
    () => true,
    () => false,
  )
  if (await ancestor(remote, local)) return null
  if (await ancestor(local, remote)) {
    const n = await inWorktree(ws, ['rev-list', '--count', `${local}..${remote}`]).catch(() => '?')
    await inWorktree(ws, ['merge', '--ff-only', '--quiet', remote]).catch(() => inWorktree(ws, ['reset', '--hard', '--quiet', remote]))
    return `Someone pushed ${n} commit(s) on top of your last push to ${branch}; your worktree now has them (\`git log ${local.slice(0, 12)}..HEAD\`). Read them before you change anything.`
  }
  // 1.47.0: the runner held back its push because someone pushed on top meanwhile (both sides have new commits): their
  // commits are merged into the worktree (a merge commit, never a rebase), so nobody's work is dropped.
  if (before && (await ancestor(before, remote))) {
    const n = await inWorktree(ws, ['rev-list', '--count', `${local}..${remote}`]).catch(() => '?')
    await commitLeftovers(ws, LEFTOVERS_BEFORE_MERGE)
    try {
      await inWorktree(ws, ['merge', '--no-ff', '--no-edit', '--quiet', remote])
      return `Someone pushed ${n} commit(s) to ${branch} while you worked; they are merged into your worktree now (\`git log --merges -1\`). Your own commits are kept. Read theirs before you change anything.`
    } catch {
      await inWorktree(ws, ['merge', '--abort']).catch(() => undefined)
      return `Someone pushed ${n} commit(s) to ${branch} while you worked, and they conflict with yours. Your worktree still has only your commits: run \`git merge origin/${branch}\`, resolve the conflicts, commit, and continue.`
    }
  }
  await inWorktree(ws, ['reset', '--hard', '--quiet', remote])
  return `The branch ${branch} was rewritten on the server since your last push (your last commit was ${local.slice(0, 12)}); your worktree now matches the server. Check \`git log\` before you change anything.`
}

const LEFTOVERS_BEFORE_MERGE = 'Work in progress (kept by the Yoda runner before merging the branch)'

/**
 * D9: removes a kept worktree (`dir` under workRoot, of the clone at `clone`) and its local branch. Never one a run
 * of this process is using. Never throws.
 */
export async function removeKeptWorktree(cfg: RunnerConfig, k: { clone: string; dir: string; branch: string }): Promise<void> {
  if (!isInside(cfg.workRoot, k.dir) || [...activeWorktrees].some((d) => real(d) === real(k.dir))) return
  const gitDir = existsSync(k.clone) ? await worktreeGitDir(k.clone, k.dir).catch(() => null) : null
  if (gitDir) await restoreDotGit({ dir: k.dir, gitDir }).catch(() => undefined)
  if (existsSync(k.clone)) await git(k.clone, ['worktree', 'remove', '--force', k.dir]).catch(() => undefined)
  await rm(k.dir, { recursive: true, force: true }).catch(() => undefined)
  const parent = dirname(k.dir)
  if (isInside(cfg.workRoot, parent) && (await readdir(parent).catch(() => ['?'])).length === 0) await rmdir(parent).catch(() => undefined)
  if (!existsSync(k.clone)) return
  await git(k.clone, ['worktree', 'prune']).catch(() => undefined)
  const inUse = (await worktrees(k.clone).catch(() => [])).some((w) => w.branch === `refs/heads/${k.branch}`)
  if (!inUse) await git(k.clone, ['branch', '-D', k.branch]).catch(() => undefined)
}

/** Is the worktree at `dir` in use by a run of this process? */
export const worktreeInUse = (dir: string) => [...activeWorktrees].some((d) => real(d) === real(dir))

/** Forgets a worktree of this process without removing it (a run kept for its runner to continue later). */
export function releaseWorktree(ws: Workspace): void {
  activeWorktrees.delete(ws.dir)
}

/**
 * Pushes `branch` to origin as `refs/heads/<branch>` (an explicit refspec, so push config cannot redirect it).
 * Refused, before anything is sent, for the default branch, a non-runner branch, a detached HEAD, or a HEAD
 * that is on another branch.
 */
export async function pushBranch(
  ws: Pick<Workspace, 'dir' | 'gitDir' | 'clone' | 'remoteUrl'>,
  branch: string,
  defaultBranch: string,
  opts: {
    imported?: boolean
    /**
     * 1.47.0: the commit origin had when the runner fetched (null: no branch then). Given, the runner reads origin first
     * and throws `RemoteMoved` (nothing pushed) when it is somewhere else now. Never a force push either way.
     */
    expect?: string | null
  } = {},
): Promise<void> {
  checkRunnerBranch(branch, defaultBranch, opts.imported)
  const head = await inWorktree(ws, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => null)
  if (head === null) throw new PushRefused('detached_head')
  if (head !== `refs/heads/${branch}`) throw new PushRefused('head_not_on_branch', head)
  const sha = await inWorktree(ws, ['rev-parse', '--verify', 'HEAD^{commit}'])
  let lease: string | null = null
  if (opts.expect !== undefined) {
    const found = await remoteHead(ws, branch)
    if (found === sha) return
    if ((found ?? null) !== (opts.expect ?? null)) throw new RemoteMoved(branch, opts.expect, found)
    // 1.82.0: the agent may rebase or amend its own branch: the push replaces what the runner last saw there, and
    // only that (`--force-with-lease`), never someone else's push since.
    lease = opts.expect ?? ''
  }
  await pushCommit(ws, branch, sha, lease)
}

/** Pushes `sha` to the branch from a scratch git dir with the runner's credentials; `lease`: what the remote must hold ('' none). */
async function pushCommit(ws: Pick<Workspace, 'clone' | 'remoteUrl'>, branch: string, sha: string, lease: string | null): Promise<void> {
  // From a scratch git dir to the runner's own URL: the clone's config (which a task's commands could edit) is not read.
  const args = ['push', '--quiet', '--no-verify', ...(lease === null ? [] : [`--force-with-lease=refs/heads/${branch}:${lease}`]), '--', ws.remoteUrl, `${sha}:refs/heads/${branch}`]
  await withScratchGitDir(ws.clone, (gitDir, cwd) => git(cwd, ['--git-dir', gitDir, ...args], { remote: true })).catch(async (err: unknown) => {
    throw await withCredentialHint(err, ws.remoteUrl)
  })
}

/** 1.82.0: the agent's `git fetch` / `git pull`: the runner fetches the origin's branches into the clone, with its credentials. */
export async function agentFetch(ws: Pick<Workspace, 'clone' | 'remoteUrl'>): Promise<void> {
  await fetchOrigin(ws.clone, ws.remoteUrl).catch(async (err: unknown) => {
    throw await withCredentialHint(err, ws.remoteUrl)
  })
}

/** Why the runner did not push the agent's branch (the agent reads it). */
export class AgentPushRefused extends Error {}

/**
 * 1.82.0: the agent's `git push` of its own task branch, by the runner with its own credentials (the agent never sees
 * a token). Only the run's branch, only from HEAD on that branch; a fast-forward, or with `lease` the remote must
 * still be at `expect` (default: the clone's origin/<branch>, what the agent last fetched). Updates the clone's
 * origin/<branch> and `ws.fetchedHead`, so the runner's own push at the end builds on it.
 */
export async function agentPush(
  ws: Workspace,
  branch: string,
  defaultBranch: string,
  opts: { imported?: boolean; lease: boolean; expect?: string | null },
): Promise<{ sha: string; before: string | null; forced: boolean }> {
  checkRunnerBranch(branch, defaultBranch, opts.imported)
  const head = await inWorktree(ws, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => null)
  if (head !== `refs/heads/${branch}`) throw new AgentPushRefused(`HEAD is not on ${branch}${head ? ` (${head})` : ' (detached: finish the rebase or merge first)'}`)
  const sha = await inWorktree(ws, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const before = await remoteHead(ws, branch)
  if (before === sha) return { sha, before, forced: false }
  let lease: string
  let forced = false
  if (opts.lease) {
    const expect = opts.expect !== undefined ? opts.expect : await git(ws.clone, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).catch(() => null)
    if ((expect || null) !== before) throw new AgentPushRefused(`the remote's ${branch} is at ${before?.slice(0, 12) ?? 'nothing'}, not ${expect ? expect.slice(0, 12) : 'nothing'} (stale info): git fetch, then look at what is there`)
    lease = before ?? ''
    forced = before !== null && !(await isAncestor(ws, before, sha))
    // Security re-review of PR #163, A5: a forced update drops only the runner's (and its agents') own commits. One a
    // person pushed to the branch stays: the agent rebases onto it instead.
    if (forced && before) {
      const me = (/<([^>]*)>/.exec(await git(ws.clone, ['var', 'GIT_COMMITTER_IDENT']).catch(() => ''))?.[1] ?? '').trim().toLowerCase()
      // (Re-review 2, L1: the author too: a person's change re-committed by the runner's identity is still theirs.)
      const dropped = (await git(ws.clone, ['log', '--format=%ce%n%ae', `${sha}..${before}`]).catch(() => null))?.split('\n').map((l) => l.trim().toLowerCase()).filter(Boolean)
      if (!dropped) throw new AgentPushRefused(`the commits the push would drop from ${branch} could not be read: git pull --rebase origin ${branch}, then push`)
      const others = [...new Set(dropped.filter((e) => !me || e !== me))]
      if (others.length) throw new AgentPushRefused(`the push would drop commits on ${branch} by ${others.slice(0, 3).join(', ')}: a person's commits stay. Rebase onto them (git pull --rebase origin ${branch}), then push`)
    }
  } else {
    if (before !== null && !(await isAncestor(ws, before, sha))) throw new AgentPushRefused(`the remote's ${branch} (${before.slice(0, 12)}) is not in your history: git pull (or rebase), or push with --force-with-lease`)
    lease = before ?? ''
  }
  await pushCommit(ws, branch, sha, lease)
  await git(ws.clone, ['update-ref', `refs/remotes/origin/${branch}`, sha])
  ws.fetchedHead = sha
  return { sha, before, forced }
}

/** Is `a` an ancestor of `b` (fetching the origin first when `a` is not in the clone)? */
async function isAncestor(ws: Pick<Workspace, 'clone' | 'remoteUrl'>, a: string, b: string): Promise<boolean> {
  const present = () => git(ws.clone, ['cat-file', '-e', `${a}^{commit}`]).then(() => true, () => false)
  if (!(await present())) await fetchOrigin(ws.clone, ws.remoteUrl).catch(() => undefined)
  if (!(await present())) return false
  return git(ws.clone, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false)
}

/** The commit `refs/heads/<branch>` is at on the runner's remote now (`git ls-remote`), or null when it has no such branch. */
export async function remoteHead(ws: Pick<Workspace, 'clone' | 'remoteUrl'>, branch: string): Promise<string | null> {
  const out = await withScratchGitDir(ws.clone, (gitDir, cwd) => git(cwd, ['--git-dir', gitDir, 'ls-remote', '--heads', '--', ws.remoteUrl, `refs/heads/${branch}`], { remote: true })).catch(
    async (err: unknown) => {
      throw await withCredentialHint(err, ws.remoteUrl)
    },
  )
  const line = out.split('\n').find((l) => l.endsWith(`\trefs/heads/${branch}`))
  return line ? line.split('\t')[0]!.trim() : null
}

/**
 * 1.79.1: the default branch's commit as the remote has it now, present in the clone (fetched when it is not), for
 * everything a run reads from the default branch: the dev profile, the checks and the dependency fetch. The clone's
 * `origin/<default>` is a local ref an earlier run could have moved (security re-review L2). `verified: false` (the
 * remote could not be asked, or its commit could not be fetched) falls back to that ref with the reason; callers that
 * use the network (the dependency fetch) need a verified commit.
 */
export async function defaultBranchCommit(
  ws: Workspace,
  branch: string,
): Promise<{ ref: string; verified: true } | { ref: string; verified: false; why: string }> {
  const fallback = `origin/${branch}`
  let sha: string | null
  try {
    sha = await remoteHead(ws, branch)
  } catch (err) {
    return { ref: fallback, verified: false, why: `could not ask the remote for ${branch}: ${scrub(err instanceof Error ? err.message : String(err))}` }
  }
  if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) return { ref: fallback, verified: false, why: `the remote has no branch ${branch}` }
  const present = () => git(ws.clone, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false)
  if (!(await present())) {
    await fetchOrigin(ws.clone, ws.remoteUrl).catch(() => undefined)
    if (!(await present())) return { ref: fallback, verified: false, why: `the remote's ${branch} (${sha.slice(0, 12)}) is not in the clone and could not be fetched` }
  }
  return { ref: sha, verified: true }
}

/* ------------------------------------------------ conflict resolution (phase D, runner 1.46) */

export type MergeStart = { itemSha: string; targetSha: string | null; conflicted: string[] }

const unmerged = async (ws: Pick<Workspace, 'dir' | 'gitDir'>) =>
  (await inWorktree(ws, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)

const mergeHead = (ws: Pick<Workspace, 'dir' | 'gitDir'>) =>
  inWorktree(ws, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).then(
    (x) => x || null,
    () => null,
  )

/**
 * Merges `origin/<target>` into the worktree's branch without committing (a merge commit later, never a rebase) and
 * returns the commits and the files git left conflicted. A merge driver configured in the clone is refused: it would
 * run a command a task could have written there. A worktree already mid-merge (a run continued after a restart) is
 * read as it is.
 */
export async function startMerge(ws: Pick<Workspace, 'dir' | 'gitDir'>, target: string): Promise<MergeStart> {
  const drivers = await inWorktree(ws, ['config', '--get-regexp', '^merge\\..*\\.driver$']).catch(() => '')
  if (drivers.trim()) throw new EnvironmentError('the clone configures a git merge driver; the runner does not run it')
  const itemSha = await inWorktree(ws, ['rev-parse', 'HEAD'])
  const already = await mergeHead(ws)
  if (already) return { itemSha, targetSha: already, conflicted: await unmerged(ws) }
  const targetSha = await inWorktree(ws, ['rev-parse', '--verify', `refs/remotes/origin/${target}^{commit}`])
  try {
    await inWorktree(ws, ['merge', '--no-commit', '--no-ff', '--quiet', '--no-edit', targetSha])
  } catch {
    // Conflicts end `git merge` with an error; what is unmerged says which files.
  }
  if (!(await mergeHead(ws))) {
    // Nothing to merge (already up to date) or the merge could not start.
    const ahead = Number(await inWorktree(ws, ['rev-list', '--count', `HEAD..${targetSha}`]))
    if (ahead > 0) throw new GitError(`git merge of origin/${target} could not start`)
  }
  return { itemSha, targetSha, conflicted: await unmerged(ws) }
}

/** Characters of the resolution delta's diff sent to core; past it the delta is `truncated` (a person cannot confirm). */
export const DELTA_MAX_CHARS = 100_000

export type ResolutionDelta = { files: string[]; diff: string; truncated: boolean }

/**
 * The resolution delta (phase D): what the resolution at `head` changes against git's own merge of `itemSha` and
 * `targetSha`, conflict markers and all (`git merge-tree --write-tree`, git 2.38+). A clean resolution touches only the
 * files git left conflicted; anything else is a change a reviewer has not seen. Null when git cannot say (too old).
 */
export async function resolutionDelta(ws: Pick<Workspace, 'dir' | 'gitDir'>, itemSha: string, targetSha: string, head: string): Promise<ResolutionDelta | null> {
  const drivers = await inWorktree(ws, ['config', '--get-regexp', '^merge\\..*\\.driver$']).catch(() => '')
  if (drivers.trim()) throw new EnvironmentError('the clone configures a git merge driver; the runner does not run it')
  let out: string
  try {
    // Exit 1: the merge has conflicts (the tree holds them, with markers); that is the expected case.
    out = await inWorktree(ws, ['merge-tree', '--write-tree', '--no-messages', itemSha, targetSha], { okExit: [1] })
  } catch {
    return null
  }
  const tree = out.split('\n')[0]?.trim() ?? ''
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree)) return null
  // No rename detection and no quoted paths: core reads each file by its `diff --git a/<path> b/<path>` header.
  const opts = ['-c', 'core.quotepath=off', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames']
  const names = await inWorktree(ws, [...opts, '--name-only', '-z', tree, head])
  const files = names.split('\0').filter(Boolean)
  const full = files.length ? await inWorktree(ws, [...opts, '--no-color', tree, head]) : ''
  const truncated = full.length > DELTA_MAX_CHARS
  return { files: files.slice(0, 500), diff: truncated ? full.slice(0, DELTA_MAX_CHARS) : full, truncated: truncated || files.length > 500 }
}

const MARKER = /^(<{7}|>{7})( |$)|^={7}$/m

/** Files of `paths` that still hold git conflict markers (a resolution that is not finished). */
export async function filesWithMarkers(dir: string, paths: string[]): Promise<string[]> {
  const left: string[] = []
  for (const p of paths) {
    const text = await readFile(join(dir, p), 'utf8').catch(() => null)
    if (text !== null && MARKER.test(text)) left.push(p)
  }
  return left
}

/**
 * Stages everything and makes the merge commit (or a plain commit when git had nothing to merge). Refused while a file
 * git left conflicted still holds markers or is still unmerged: staging would mark it resolved as it is.
 */
export async function finishMerge(ws: Pick<Workspace, 'dir' | 'gitDir'>, message: string, conflicted: string[]): Promise<void> {
  const marked = await filesWithMarkers(ws.dir, [...new Set([...conflicted, ...(await unmerged(ws))])])
  if (marked.length) throw new GitError(`conflict markers left in ${marked.slice(0, 5).join(', ')}`)
  await inWorktree(ws, ['add', '-A'])
  const left = await unmerged(ws)
  if (left.length) throw new GitError(`files still unmerged: ${left.slice(0, 5).join(', ')}`)
  const merging = !!(await mergeHead(ws))
  if (!merging && !(await inWorktree(ws, ['status', '--porcelain']))) return
  await inWorktree(ws, ['commit', '--quiet', '--no-verify', '-m', message])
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
const LEFTOVER_ENV_OUT = [':(exclude,icase,glob)**/.env', ':(exclude,icase,glob)**/.env.*']
const LEFTOVER_ENV_TEMPLATES = [':(icase,glob)**/.env.example', ':(icase,glob)**/.env.sample']
export async function commitLeftovers(ws: Pick<Workspace, 'dir' | 'gitDir'>, message: string | ((changes: LeftoverChange[]) => string)): Promise<boolean> {
  if (!(await inWorktree(ws, ['status', '--porcelain']))) return false
  // 1.87.0: never a .env file (the run's are masked copies on disk; a real one is never pushed): templates only.
  await inWorktree(ws, ['add', '-A', '--', '.', ...LEFTOVER_ENV_OUT])
  // (One at a time: git refuses a pathspec that matches nothing.)
  for (const t of LEFTOVER_ENV_TEMPLATES) await inWorktree(ws, ['add', '-A', '--', t]).catch(() => undefined)
  if (!(await inWorktree(ws, ['diff', '--cached', '--name-only']))) return false
  // 1.79.0: the message may be made from what is staged (commit-message.ts), after .gitignore applied.
  const text = typeof message === 'string' ? message : message(parsePorcelain(await inWorktree(ws, ['status', '--porcelain', '--untracked-files=no'])))
  await inWorktree(ws, ['commit', '--quiet', '--no-verify', '-m', text])
  return true
}

/** A file's text at `ref` (e.g. `origin/main:.yoda/dev.yml`), or null when it is not there. */
export async function fileAtRef(ws: Pick<Workspace, 'dir' | 'gitDir'>, ref: string, path: string): Promise<string | null> {
  try {
    return await inWorktree(ws, ['show', `${ref}:${path}`])
  } catch {
    return null
  }
}

/** 1.79.0: every file path at `ref` (recursive), at most `max` (`[]` when the ref is missing). */
export async function treeAtRef(ws: Pick<Workspace, 'dir' | 'gitDir'>, ref: string, max = 20_000): Promise<string[]> {
  try {
    const out = await inWorktree(ws, ['ls-tree', '-r', '--name-only', ref])
    return out ? out.split('\n').filter(Boolean).slice(0, max) : []
  } catch {
    return []
  }
}

/**
 * 1.79.0: writes `paths` as they are at `ref` into `dest` (`git archive | tar -x`: binary files and the executable bit
 * kept). Used for a default branch's build files, never the run's branch.
 */
export async function extractAtRef(ws: Pick<Workspace, 'dir' | 'gitDir'>, ref: string, paths: string[], dest: string): Promise<void> {
  if (!paths.length) return
  await restoreDotGit(ws)
  const tar = await new Promise<Buffer>((resolve, reject) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG, '--git-dir', ws.gitDir, 'archive', '--format=tar', ref, '--', ...paths],
      { cwd: ws.dir, env: localGitEnv(), encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new GitError(scrub(`git archive failed: ${String(stderr).trim() || err.message}`))) : resolve(stdout)),
    )
  })
  await mkdir(dest, { recursive: true })
  await new Promise<void>((resolve, reject) => {
    const child = execFile('tar', ['-x', '-f', '-', '-C', dest], { env: localGitEnv() }, (err) => (err ? reject(err) : resolve()))
    child.stdin?.end(tar)
  })
}

/** The names of the files directly in `dir` at `ref` (`''`: the top level; `[]` when the folder or the ref is missing). */
export async function filesAtRef(ws: Pick<Workspace, 'dir' | 'gitDir'>, ref: string, dir: string): Promise<string[]> {
  try {
    const out = await inWorktree(ws, ['ls-tree', '--name-only', ref, ...(dir ? [`${dir.replace(/\/+$/, '')}/`] : [])])
    return out ? out.split('\n').filter(Boolean) : []
  } catch {
    return []
  }
}

/** Files the branch changed against `base` (`base...HEAD`), at most `max`. */
export async function changedFiles(ws: Pick<Workspace, 'dir' | 'gitDir'>, base: string, max = 200): Promise<string[]> {
  try {
    const out = await inWorktree(ws, ['diff', '--name-only', `${base}...HEAD`])
    return out ? out.split('\n').filter(Boolean).slice(0, max) : []
  } catch {
    return []
  }
}
