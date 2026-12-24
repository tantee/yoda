import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, readlinkSync, type Dirent } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import {
  bashRuleMatches,
  controlsShell,
  DYN_QUOTED,
  DYN_UNQUOTED,
  isDynamic,
  newSpecialToken,
  specialWord,
  specialWordAt,
  isTokenSaverName,
  normalizedCommand,
  readCommand,
  readScript,
  renderCommandLine,
  rewriteForTokenSaver,
  unwrapCommand,
  type PinnedTokenSaver,
  type ShellSegment,
} from '@yoda/shared'
import { redactCommand } from './build-tools.js'
import { envFileUnder, envFileUnderAsync, isEnvFileName, isEnvTemplateName, maskedCopyPath, regularFile, writeMaskedCopy } from './env-mask.js'
import { agentEnv } from './executors/types.js'

/**
 * 1.80.0: the supervisor of a code run's agent (docs/design/runner-supervised-approvals.md).
 *
 * Before 1.80 a call Claude Code's rules neither allowed nor denied was refused on the spot ("This command requires
 * approval"): nobody could answer, in headless mode. With the owner's own Claude Code settings leaking in (a hook that
 * rewrote every command to `rtk <cmd>`), that refused even `git status`, so the agent could neither see nor commit its
 * worktree. Now Claude Code asks the runner (`--permission-prompt-tool`), and the runner answers:
 *
 * 1. Its own written policy (`judgeLocally`), for what needs no judgement: reading inside the run's folders (`ls`,
 *    `find`, `grep`, `cat`, …) and git inside the worktree (status, log, diff, show, add, commit, a branch listing),
 *    each judged on what it really runs (`rtk git status` is `git status`), allowed; anything outside the run's
 *    folders, a push, a remote, a git config change or a force, refused with the reason.
 * 2. Everything else goes to core (`escalate`), where a project's standing approval, then Yoda's AI (low-risk calls
 *    only), then a person decides, while the agent waits (within the run's time).
 *
 * Like Orca's supervised workers: a refusal carries its reason and the agent carries on; an approval is for that exact
 * call; only a person makes a standing one.
 */

export type PromptRequest = { tool_name: string; input: Record<string, unknown>; tool_use_id?: string }
export type PromptAnswer = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }
export type LocalVerdict = {
  verdict: 'allow' | 'deny' | 'escalate'
  why: string
  normalized: string
  /**
   * 1.82.0: the command as it runs instead (an allowed call only): a build or test put into the runner's sandbox,
   * `./mvnw -B test 2>&1 | tail -60` → `yoda-check run ./mvnw -B test 2>&1 | tail -60`.
   */
  updated?: string
  /** An escalated command's words that name a place outside the run's folders, links followed (core makes it a hard risk). */
  outside?: string[]
  /** Security review of PR #163, M2: the worktree has (or may have) links out of the run's folders (core is stricter). */
  linksOut?: boolean
  /**
   * 1.87.0: an allowed read of a .env file, put onto its masked copy (env-mask.ts): the copies to write before the call
   * runs (`plain`: a template, copied as it is). `updated` (Bash) or `updatedInput` (Read, Grep) reads the copies.
   */
  masks?: { from: string; to: string; plain?: boolean }[]
  /** 1.87.0: a Read or Grep call as it runs instead (onto a masked copy). */
  updatedInput?: Record<string, unknown>
  /** 1.87.0: an escalated call names, or searches through, a .env file (the PreToolUse hook sends it to the supervisor). */
  envFile?: boolean
  /** 1.87.0: for core, with an escalation: the worktree and the read roots (a command it cannot read goes to the AI). */
  worktree?: string
  readRoots?: string[]
  /** Re-review of PR #170, R5: for core, no .env file in the worktree or the read roots (`envFreeOf`). */
  envFree?: boolean
}

/** A path (or a word holding one) with a `.claude` part, in any case. */
const claudePath = (p: string): boolean => p.toLowerCase().split(/[/=\\]/).includes('.claude')

/** The run's folders: where the agent may read (`roots`) and write (`writable`). The first root is the worktree. */
export type SupervisorScope = {
  worktree: string
  roots: string[]
  writable: string[]
  /**
   * Security re-review N5: symbolic links in the worktree that point out of the run's folders, found when the run
   * starts (`linksOut`). A read checked while a path is a plain file could follow a link that a parallel git call
   * moves or restores into its place; with such links present, the git commands that put files in place are refused.
   */
  linksOut?: string[]
  /**
   * 1.81.0: the token saver the runner pinned (token-saver.ts). `<pinned> <cmd>` is judged as `<cmd>`; any other
   * `rtk` is a program of its own, and allowed calls are put through the pinned one (`startSupervisor`).
   */
  tokenSavers?: PinnedTokenSaver[]
  /**
   * Security review of 1.81.0 (M1): the run's Bash deny rules (the operator's `disallowedTools` and the built-in
   * ones). A call any of them matches is never rewritten through the saver, so Claude Code still denies it.
   */
  bashDenials?: string[]
  /**
   * 1.82.0: `yoda-check run <command>` is on the agent's PATH (the run's checks: in the sandbox container, or on this
   * machine where the runner's checks run there). Builds, tests and the repository's own scripts are then put into it
   * instead of going to a person.
   */
  sandboxRun?: boolean
  /**
   * 1.87.0: `yoda-check install` is on the agent's PATH (the run's checks include install): a bare install of the
   * lockfile's dependencies (`pnpm install --frozen-lockfile`, `npm ci`, `yarn install --immutable`) runs as it.
   */
  installCheck?: boolean
  /**
   * 1.95.2: the round's other checkouts the runner put beside the worktree (an upstream repository, read-only): a
   * `cd` into one of them (or into the worktree), followed only by reads, is judged from there (`judgeAfterCd`).
   */
  checkouts?: string[]
  /** 1.82.0: the home `~` and `$HOME` name for the agent (judged as that folder; unknown without it). */
  home?: string
  /** 1.82.0: the runner's git broker is on: the agent fetches, pulls and pushes its own task branch (`judgeBrokered`). */
  gitBroker?: { branch: string; defaultBranch: string }
  /** 1.84.1: the run's id: Claude Code's folder of the run's background tasks is found by it (`agentTaskDirs`). */
  runId?: string
  /**
   * 1.87.0: the run's private folder (0700) of masked .env copies (env-mask.ts): a read of a .env file reads its copy
   * there. A read root. Without it, a .env file is a person's call, as before.
   */
  maskDir?: string
  /** Re-review of PR #170 (R1, R2): the run's .env files masked on disk for the run (env-vault.ts): no real values. */
  maskedEnv?: string[]
  /**
   * Re-review 3 of PR #170, L3: the runner's vault of real .env files (`<workRoot>.env-vault`). A path that resolves
   * into it, or a command naming it, is refused; text that only mentions the name is not.
   */
  vault?: string
  /**
   * 1.87.0: the agent runs the supervisor's PreToolUse hook (the agent's settings have hooks on), so it never changes
   * Claude Code's own folder (`.claude`), as with the token saver's hook since 1.81.0.
   */
  hooked?: boolean
}

/**
 * 1.82.0: the package caches a build reads (Maven's repository, Gradle's caches, the npm, pnpm and Yarn stores):
 * read-only roots. Only the caches themselves: Maven's settings.xml and Gradle's gradle.properties sit beside them.
 */
export function packageCaches(home: string): string[] {
  return [
    ['.m2', 'repository'],
    ['.gradle', 'caches'],
    ['.gradle', 'wrapper', 'dists'],
    ['.npm', '_cacache'],
    ['Library', 'pnpm', 'store'],
    ['.local', 'share', 'pnpm', 'store'],
    ['.pnpm-store'],
    ['Library', 'Caches', 'Yarn'],
    ['.cache', 'yarn'],
  ].map((p) => join(home, ...p))
}

/**
 * 1.82.0: Claude Code's own folder for the run's background tasks (`/tmp/claude-<uid>/<the worktree, - for each other
 * character>/<session>/tasks/<id>.output`): the agent polls its own build's output there. Read only, like the worktree.
 */
export function agentTempDirs(worktree: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid === null) return []
  const slug = worktree.replace(/[^A-Za-z0-9]/g, '-')
  // (Claude Code shortens a longer name with a hash: such a folder is not found, and its reads go to supervision.)
  if (slug.length > 200) return []
  const bases = [env.CLAUDE_CODE_TMPDIR, '/tmp', tmpdir()].filter((b): b is string => !!b && b.startsWith('/'))
  return [...new Set(bases.map((b) => join(b, `claude-${uid}`, slug)))]
}

/**
 * 1.84.1: Claude Code's folder of this run's background tasks, found by the run's id (the session's id): under
 * `/tmp/claude-<uid>/`, a folder whose name holds the run's id (the agent's working folder, written with dashes), then
 * `<runId>/tasks`. Live, Claude Code named the first folder after a path `agentTempDirs` did not guess. None of the
 * three may be a link (each is checked with lstat), so the root stays where it is named; read only, like the worktree.
 */
export function agentTaskDirs(runId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid === null || !/^[A-Za-z0-9-]{8,}$/.test(runId)) return []
  const realDir = (p: string) => {
    try {
      const st = lstatSync(p)
      return st.isDirectory() && !st.isSymbolicLink()
    } catch {
      return false
    }
  }
  const out = new Set<string>()
  const bases = [env.CLAUDE_CODE_TMPDIR, '/tmp', '/private/tmp', tmpdir()].filter((b): b is string => !!b && b.startsWith('/'))
  for (const b of new Set(bases.map((x) => canon(x)))) {
    const top = join(b, `claude-${uid}`)
    if (!realDir(top)) continue
    let entries: string[]
    try {
      entries = readdirSync(top)
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.includes(runId)) continue
      const tasks = join(top, e, runId, 'tasks')
      if (realDir(join(top, e)) && realDir(join(top, e, runId)) && realDir(tasks)) out.add(tasks)
    }
  }
  return [...out]
}

/** N2: programs whose first word that is not an option is a script or pattern (or, for find, an expression follows). */
const SCRIPT_FIRST = new Set(['sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'grep', 'egrep', 'fgrep', 'rg', 'ugrep', 'ag', 'find', 'jq', 'yq', 'perl', 'python', 'python3', 'node', 'ruby', 'xargs'])

/**
 * Security re-review of PR #169, N2: why a glob's matches (`globbed`, positions in `argv`) are where the shell's
 * order of them could change what the command does, or null. Only file operands after the program's script or
 * pattern, fixed by a literal word, take them.
 */
function globMisplaced(name: string, argv: string[], globbed: Set<number>): string | null {
  if ([...globbed].some((n) => n <= 0)) return 'a glob names the command (the shell may order its matches differently)'
  if (name === '[' || name === '[[' || name === 'test') return `${name} with a word from a glob: its matches could be read as the test's operators`
  if (name === 'find') return 'find with a glob: its matches could be read as a start folder or part of the expression'
  if (!SCRIPT_FIRST.has(name)) return null
  let first = -1
  for (let n = 1; n < argv.length; n++) {
    const a = argv[n]!
    if (globbed.has(n)) break
    if (a === '--') {
      first = n + 1 < argv.length && !globbed.has(n + 1) ? n + 1 : -1
      break
    }
    if (!a.startsWith('-') || a === '-') {
      first = n
      break
    }
  }
  if (first < 0 || [...globbed].some((n) => n <= first)) return `${name} with a glob before its script or pattern: the shell's order of the matches decides which one is read as the script`
  return null
}

/**
 * 1.84.1: an unquoted glob in a command, expanded as bash would against the worktree (`*`, `?`, `[…]`; no globstar:
 * `**` is `*`; names starting with a dot only when the pattern's part does). Only when the part before the first glob
 * names a place inside the run's read roots, and within limits; null otherwise (the command goes to supervision).
 * Each match is then judged as a path like any other word (links followed, credentials kept for a person).
 */
export function expandGlob(pattern: string, worktree: string, roots: string[]): string[] | null {
  const rootsC = [...new Set(roots.map((r) => canon(r)))]
  const parts = pattern.split('/')
  const isGlob = (seg: string) => /(^|[^\\])[*?[]/.test(seg)
  const unescape = (seg: string) => seg.replace(/\\(.)/g, '$1')
  const first = parts.findIndex(isGlob)
  if (first < 0) return [unescape(pattern)]
  const fixed = parts.slice(0, first).map(unescape).join('/')
  const absolute = pattern.startsWith('/')
  const fixedReal = canon(absolute ? fixed || '/' : fixed || '.', worktree)
  if (!inside(fixedReal, rootsC)) return null
  let found: { shown: string; real: string }[] = [{ shown: fixed, real: absolute ? fixed || '/' : join(worktree, fixed) }]
  let visited = 0
  for (let n = first; n < parts.length; n++) {
    const seg = parts[n]!
    const last = n === parts.length - 1
    const next: typeof found = []
    if (seg === '') {
      // A trailing slash: directories only.
      for (const f of found) next.push({ shown: `${f.shown}/`, real: f.real })
      found = next
      continue
    }
    if (!isGlob(seg)) {
      const name = unescape(seg)
      for (const f of found) {
        const real = join(f.real, name)
        try {
          lstatSync(real)
          next.push({ shown: f.shown ? `${f.shown}/${name}` : name, real })
        } catch {
          // not there
        }
      }
      found = next
      continue
    }
    const re = globSegment(seg)
    if (!re) return null
    // Security review of PR #169, S3: bash before 5.2 (macOS's 3.2, Ubuntu up to 22.04) matches `.*` and `.?` against
    // `.` and `..` (no globskipdots); a newer one does not. A segment that could match either is not read.
    if (unescape(seg).startsWith('.') && (re.test('.') || re.test('..'))) return null
    for (const f of found) {
      let entries: Dirent[]
      try {
        entries = readdirSync(f.real, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        if (++visited > 20_000) return null
        if (e.name.startsWith('.') && !unescape(seg).startsWith('.')) continue
        if (!re.test(e.name)) continue
        if (!last && !e.isDirectory() && !e.isSymbolicLink()) continue
        next.push({ shown: f.shown === '' ? e.name : f.shown === '/' ? `/${e.name}` : `${f.shown}/${e.name}`, real: join(f.real, e.name) })
        if (next.length > 500) return null
      }
    }
    found = next
  }
  // N2: the shell (LC_COLLATE=C) orders by UTF-8 bytes, not UTF-16 code units; and a name with a control character
  // (a newline) or outside ASCII is not read at all.
  if (found.some((f) => /[^\x20-\x7e]/.test(f.shown))) return null
  const out = found.map((f) => f.shown).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  // S5: a match that starts with `-` would be read as an option (and the shell's order may differ from this one).
  if (out.some((m) => m.startsWith('-'))) return null
  // S3: no match keeps the word as written for the shell, whose matching may differ (nocaseglob, extglob, an old
  // bash): not read, unless the word is an option's value (`--include=*.java`), which names no file.
  if (!out.length && !pattern.startsWith('-')) return null
  return out
}

/** One part of a glob as a regular expression over a name, or null for a form it does not read. */
function globSegment(seg: string): RegExp | null {
  let re = ''
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!
    if (c === '\\') {
      const d = seg[++i]
      if (d === undefined) return null
      re += d.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '[') {
      let j = i + 1
      if (seg[j] === '!' || seg[j] === '^') j++
      if (seg[j] === ']') j++
      while (j < seg.length && seg[j] !== ']') j++
      if (j >= seg.length) {
        re += '\\['
        continue
      }
      let body = seg.slice(i + 1, j)
      if (body.startsWith('!') || body.startsWith('^')) body = `^${body.slice(1)}`
      if (/\[[:=.]/.test(body)) return null
      re += `[${body.replace(/\\/g, '\\\\')}]`
      i = j
    } else re += c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
  }
  try {
    return new RegExp(`^${re}$`, 's')
  } catch {
    return null
  }
}

/** The scope with its links out found; a walk that did not finish fails closed, as if a link out were there. */
export function withLinksOut(scope: SupervisorScope, maxEntries?: number): SupervisorScope {
  const found = findLinksOut(scope.worktree, scope.roots, maxEntries)
  return { ...scope, linksOut: found.complete ? found.links : [...found.links, '(the worktree is too large to check every link)'] }
}

/**
 * The worktree's links that point out of the run's folders (at most 50; `.git` skipped, up to `maxEntries` walked).
 * Security re-review 2, R3: a walk cut off before its end could miss one, so it says so (`complete: false`), and the
 * supervisor then acts as if there were one.
 */
export function findLinksOut(worktree: string, roots: string[], maxEntries = 200_000): { links: string[]; complete: boolean } {
  const rootsC = [...new Set(roots.map((r) => canon(r)))]
  const out: string[] = []
  const stack = [worktree]
  let seen = 0
  while (stack.length && out.length < 50 && seen < maxEntries) {
    const d = stack.pop()!
    let entries: Dirent[]
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++seen > maxEntries) break
      const p = join(d, e.name)
      if (e.isSymbolicLink()) {
        if (!inside(canon(p), rootsC)) out.push(relative(worktree, p))
      } else if (e.isDirectory() && e.name.toLowerCase() !== '.git') stack.push(p)
    }
  }
  return { links: out, complete: !stack.length && seen <= maxEntries }
}

/** git for the supervisor's own reads of the worktree's history: no hooks, fsmonitor, pager, textconv or system config. */
const READ_GIT = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.pager=cat', 'safe.bareRepository=explicit', 'core.attributesFile=/dev/null'].flatMap((kv) => ['-c', kv])
const readGit = (worktree: string, args: string[]): string | null => {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v
  const r = spawnSync('git', [...READ_GIT, ...args], { cwd: worktree, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15_000 })
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null
}

/** Git commands that print files' contents (from the index, a commit or history). */
const GIT_CONTENT = new Set(['show', 'diff', 'grep', 'blame', 'annotate', 'cat-file', 'archive', 'format-patch', 'whatchanged', 'difftool', 'range-diff', 'fast-export', 'merge-tree', 'unpack-file'])
/**
 * git log's options that print changes (the content of the files a commit touched), or search it (`-S`, `-G`: an
 * oracle on a value). Re-review of PR #170, R4: `-U<n>`/`--unified`, `-W`/`--function-context` and the merge diffs too.
 */
const GIT_LOG_PATCH = /^(-[A-Za-z]*[puLUWSGm].*|-c|--patch.*|--cc|--dd|--word-diff.*|--color-words.*|--full-diff|--binary|--pickaxe.*|--unified.*|--function-context|--inter-hunk-context.*|--ext-diff|--textconv|--diff-merges.*|--remerge-diff|--find-object.*)$/

/** git's options that print names and counts only. */
const GIT_STAT_ONLY = /^(--stat.*|--shortstat|--numstat|--name-only|--name-status|--summary|--dirstat.*|--compact-summary|-s|--no-patch)$/
/**
 * Re-review of PR #170, R4: the options a names-and-counts `git diff`/`show`/`stash show` may have besides them, each
 * known to print no file's contents. Any other option (`-U1`, `-p`, `--word-diff`, one git adds later) prints them.
 */
const GIT_NO_CONTENT = /^(--|--cached|--staged|--no-color|--color(=\w+)?|--no-renames|--find-renames(=\d+%?)?|-M\d*%?|-z|--no-ext-diff|--no-textconv|--relative(=.*)?|--no-relative|--abbrev(=\d+)?|--no-abbrev|--oneline|--quiet|--exit-code|--ignore-submodules(=\w+)?|--diff-filter=[A-Za-z*]+|--format=.*|--pretty(=.*)?|--no-notes|--date=.*)$/

/** Re-review of PR #170, R3: the .env paths in any commit the repository holds (branches, tags, stashes, the reflog), by the refs' state. */
const historyEnv = new Map<string, { key: string; paths: string[] | null }>()
function envInHistory(worktree: string): string[] | null {
  const key = readGit(worktree, ['for-each-ref', '--format=%(objectname)'])
  const head = readGit(worktree, ['rev-parse', '-q', '--verify', 'HEAD']) ?? ''
  if (key === null) return null
  const k = `${key}\n${head}`
  const known = historyEnv.get(worktree)
  if (known && known.key === k) return known.paths
  const refs = key.trim() || head.trim()
  const paths = refs ? envPaths(readGit(worktree, ['log', '--all', '--reflog', '--no-renames', '--format=', '--name-only', '-z', '-m'])) : []
  historyEnv.set(worktree, { key: k, paths })
  return paths
}

/** The .env files (not templates) among git's paths. */
const envPaths = (out: string | null): string[] | null =>
  out === null ? null : out.split('\0').filter((p) => p && isEnvFileName(p.slice(p.lastIndexOf('/') + 1)) && !isEnvTemplateName(p.slice(p.lastIndexOf('/') + 1)))

/** V2: a .env file the repository tracks or once tracked (any git could print it), or null. */
export function gitEnvAnywhere(worktree: string): string | null {
  const found = committedEnv(worktree)
  if (typeof found === 'string') return found
  return found.length ? `the repository holds ${found[0]}, a .env file whose values are never shown` : null
}

/**
 * Re-review 3 of PR #170, L1: the .env paths a repository commits (its index, or any commit it holds), or why they
 * could not be read. Not a git repository: none.
 */
export function committedEnv(worktree: string): string[] | string {
  try {
    lstatSync(join(worktree, '.git'))
  } catch {
    return []
  }
  const tracked = envPaths(readGit(worktree, ['ls-files', '-z', '--cached']))
  if (tracked === null) return 'the runner could not read which files git tracks'
  const history = envInHistory(worktree)
  if (history === null) return "the runner could not read the repository's history"
  return [...new Set([...tracked, ...history])]
}

/**
 * Security review of PR #170, M1: why a git command could print a .env file's contents (from the index, a commit or
 * history) or stage one, or null. `git show :.env`, `HEAD:.env`, a pathspec naming one; with a .env file tracked or
 * staged, any command that prints contents (`show`, `diff`, `grep`, `log -p`); with one in the worktree that git does
 * not ignore, `add -A`/`add .` and `stash -u`, which would stage it. A git that cannot be read counts as a .env there.
 */
export function gitEnvRead(sub: string, rest: string[], worktree: string): string | null {
  // A path in a revision (`HEAD:.env`, `:0:.env`) or a pathspec that names a .env file, or could match one.
  for (const a of rest) {
    const path = a.includes(':') && !a.startsWith('-') ? a.slice(a.lastIndexOf(':') + 1) : a.startsWith('-') ? '' : a
    const base = path.slice(path.lastIndexOf('/') + 1)
    if (base && isEnvFileName(base) && !isEnvTemplateName(base)) return `git ${sub} ${a} names a .env file, whose values are never shown`
    if (a.startsWith(':(') || (base && /[*?[]/.test(base) && globCouldMatchEnv(base))) return `git ${sub} ${a}: a pathspec that could name a .env file`
  }
  const logPatch = sub === 'log' && rest.some((a) => a !== '--' && GIT_LOG_PATCH.test(a))
  const stashShow = sub === 'stash' && rest[0] === 'show'
  // Names and counts only (`--stat`, `--name-only`): no file's contents.
  // Re-review of PR #170, R4: every option is one known to print no contents (`--stat -U1` prints a patch).
  const statOnly = (sub === 'diff' || sub === 'show' || stashShow) && rest.some((a) => GIT_STAT_ONLY.test(a)) && rest.every((a) => !a.startsWith('-') || GIT_STAT_ONLY.test(a) || GIT_NO_CONTENT.test(a))
  // Not a repository (no .git here): git reads nothing.
  const repo = (() => {
    try {
      lstatSync(join(worktree, '.git'))
      return true
    } catch {
      return false
    }
  })()
  if ((GIT_CONTENT.has(sub) || logPatch || stashShow || sub === 'notes') && !statOnly && repo) {
    if (sub === 'grep' && rest.some((a) => a === '--untracked' || a === '--no-index' || a === '--no-exclude-standard')) return `git grep ${rest.find((a) => a.startsWith('--'))} searches files git does not track, .env files among them`
    const tracked = envPaths(readGit(worktree, ['ls-files', '-z', '--cached']))
    const head = envPaths(readGit(worktree, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']) ?? '')
    if (tracked === null) return `git ${sub}: the runner could not read which files git tracks`
    // Re-review of PR #170, R3: a .env in an earlier commit or on another branch (`git log -p`, `git show HEAD~1`,
    // `git diff other`) is printed as well as one in the index or HEAD.
    const history = envInHistory(worktree)
    if (history === null) return `git ${sub}: the runner could not read the repository's history`
    const found = [...tracked, ...(head ?? []), ...history]
    if (found.length) return `git ${sub} can print ${found[0]}, a .env file git tracks or once tracked, whose values are never shown`
  }
  const stages = (sub === 'add' && rest.some((a) => a === '-A' || a === '--all' || a === '.' || a === ':/' || (!a.startsWith('-') && (/[*?[]/.test(a) || isDirIn(worktree, a))))) || (sub === 'stash' && rest.some((a) => /^(-u|--include-untracked|-a|--all|-[A-Za-z]*[ua])$/.test(a)))
  if (repo && stages) {
    const loose = envPaths(readGit(worktree, ['ls-files', '-z', '--others', '--exclude-standard']))
    if (loose === null) return `git ${sub}: the runner could not read which files git would add`
    if (loose.length) return `git ${sub} would stage ${loose[0]}, a .env file git does not ignore: add files by name`
  }
  return null
}
const isDirIn = (worktree: string, p: string): boolean => {
  try {
    return lstatSync(join(worktree, p)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Security re-review of PR #163, A3: the links out of the run's folders that a git command bringing in `revs` could
 * put in the worktree (merge, rebase, cherry-pick, revert, reset, checkout, pull). It reads every link (mode 120000)
 * in each commit's tree, in the commits HEAD..rev brings (with `both`, HEAD...rev: a rebase replays HEAD's own commits
 * too), and on both sides of the commit itself (a revert brings back what it removed). `complete: false`: the history could not
 * be read in time, and the caller acts as if a link out were there.
 */
export function incomingLinksOut(worktree: string, roots: string[], revs: string[], opts: { both?: boolean; index?: boolean } = {}): { links: string[]; complete: boolean } {
  const rootsC = [...new Set(roots.map((r) => canon(r)))]
  const blobs = new Map<string, string>()
  const take = (mode: string, sha: string, path: string) => {
    if (mode === '120000' && /^[0-9a-f]{40,64}$/.test(sha) && !/^0+$/.test(sha)) blobs.set(`${sha}\0${path}`, path)
  }
  const raw = (out: string) => {
    const parts = out.split('\0')
    for (let i = 0; i < parts.length; i++) {
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/.exec(parts[i]!.trim())
      if (!m) continue
      const path = parts[++i] ?? ''
      take(m[1]!, m[3]!, path)
      take(m[2]!, m[4]!, path)
    }
  }
  // Re-review 2 of PR #163, N1: and the index, which `git restore <path>` and `git checkout -- <path>` write from.
  if (opts.index) {
    const staged = readGit(worktree, ['ls-files', '-s', '-z'])
    if (staged === null) return { links: ['(the index could not be read)'], complete: false }
    for (const e of staged.split('\0')) {
      const m = /^(\d{6}) ([0-9a-f]+) \d\t(.*)$/s.exec(e)
      if (m) take(m[1]!, m[2]!, m[3]!)
    }
  }
  for (const rev of revs) {
    const sha = readGit(worktree, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])?.trim()
    // Re-review 3 of PR #163, R1: a word git reads as some other object (a tree, `<commit>:`, or a blob) is not
    // skipped: what it brings is not read here, so it counts as a link out.
    if (!sha && readGit(worktree, ['rev-parse', '--verify', '--quiet', '--end-of-options', rev])?.trim()) return { links: [`(${rev} is not a commit)`], complete: false }
    if (!sha) continue
    const tree = readGit(worktree, ['ls-tree', '-r', '-z', '--full-tree', sha])
    const range = readGit(worktree, ['log', '-z', '--raw', '--no-abbrev', '--no-renames', '--format=', '-m', `HEAD${opts.both ? '...' : '..'}${sha}`])
    const own = readGit(worktree, ['show', '-z', '--raw', '--no-abbrev', '--no-renames', '--format=', '-m', sha])
    if (tree === null || range === null || own === null) return { links: [`(the history of ${rev} could not be read)`], complete: false }
    for (const e of tree.split('\0')) {
      const m = /^(\d{6}) blob ([0-9a-f]+)\t(.*)$/s.exec(e)
      if (m) take(m[1]!, m[2]!, m[3]!)
    }
    raw(range)
    raw(own)
  }
  const out = new Set<string>()
  for (const [key, path] of blobs) {
    if (out.size >= 50) break
    const target = readGit(worktree, ['cat-file', 'blob', key.slice(0, key.indexOf('\0'))])
    if (target === null) return { links: [...out, `(the link ${path} could not be read)`], complete: false }
    const at = target.startsWith('/') ? target : join(worktree, path, '..', target)
    if (!inside(canon(at), rootsC)) out.add(path)
  }
  return { links: [...out], complete: true }
}

/** The commits a git command that moves the tree names: its words that are not options or paths (`a..b` in parts). */
const gitRevWords = (sub: string, rest: string[]): string[] => {
  const words: string[] = []
  for (const a of rest) {
    if (a === '--') break
    // Re-review 2 of PR #163, N1: an option's attached value (`--onto=<rev>`) can name a commit too.
    const w = a.startsWith('-') ? (a.includes('=') ? a.slice(a.indexOf('=') + 1) : '') : a
    if (w) words.push(...w.split(/\.\.\.?/).filter(Boolean))
  }
  // `git rebase` and `git merge` with no commit named take the branch's upstream.
  if (!words.length && (sub === 'rebase' || sub === 'merge')) words.push('@{upstream}')
  return words
}
/** The git commands that bring a commit's files into the worktree (A3). */
const GIT_BRINGS_TREE = new Set(['merge', 'rebase', 'cherry-pick', 'revert', 'reset', 'checkout', 'switch'])
/** The git commands that write files from a commit, the index or a patch into the worktree (re-review 2, N1). */
const GIT_MOVES_TREE = new Set([...GIT_BRINGS_TREE, 'restore', 'pull', 'stash', 'apply', 'am'])
/** The git subcommand of a command, its wrappers and git's own global options off; null when it is not git. */
const gitSub = (argv: string[], pinned: readonly PinnedTokenSaver[]): string | null => {
  const real = unwrapCommand(argv, pinned).argv
  if ((real[0] ?? '').split('/').pop() !== 'git') return null
  let i = 1
  while (i < real.length && real[i]!.startsWith('-')) i++
  return real[i] ?? ''
}

type Verdict = { verdict: 'allow' | 'deny' | 'escalate' | 'sandbox'; why: string }
const allowed = (why: string): Verdict => ({ verdict: 'allow', why })
const refused = (why: string): Verdict => ({ verdict: 'deny', why })
const asked = (why: string): Verdict => ({ verdict: 'escalate', why })

/**
 * The real place a path names, as the kernel finds it: each part in turn, a symbolic link replaced by its target
 * (whether or not the target exists), `..` taken after the link it follows. A path that does not exist resolves the
 * same way (security review B3: a new file is still a place). A link loop resolves to `/`, outside every root.
 */
export const canon = (p: string, from = '/'): string => {
  const parts = (p.startsWith('/') ? p : `${from}/${p}`).split('/')
  let cur = '/'
  let links = 0
  while (parts.length) {
    const name = parts.shift()!
    if (!name || name === '.') continue
    if (name === '..') {
      cur = cur === '/' ? '/' : cur.slice(0, cur.lastIndexOf('/')) || '/'
      continue
    }
    const next = cur === '/' ? `/${name}` : `${cur}/${name}`
    let link: string | null = null
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next)
    } catch {
      /* does not exist: the rest is taken as written */
    }
    if (link !== null) {
      if (++links > 40) return '/'
      parts.unshift(...link.split('/'))
      if (link.startsWith('/')) cur = '/'
      continue
    }
    cur = next
  }
  return cur
}
const inside = (c: string, roots: string[]) => roots.some((r) => c === r || c.startsWith(r === '/' ? '/' : r + sep))
const OUTSIDE = (p: string) => `${p} is outside this run's folders: a code run's agent works only in its worktree and the folders the runner added`

/**
 * A path the agent names, resolved from the worktree: the agent's shell stays there (Claude Code returns to it after
 * each command, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR; 1.95.2: after an allowed `cd`, `judgeAfterCd` passes the
 * folder it moved to as `worktree`), links resolved, existing or not.
 */
function checkPath(arg: string, worktree: string, roots: string[]): Verdict | null {
  if (arg === '' || arg === '-') return null
  // 1.82.0: a value the script computes ($(…), a variable from outside): the place it names is not known.
  if (isDynamic(arg)) return asked(`it names a path the runner's policy cannot know (${shownWord(arg)})`)
  const real = canon(arg, worktree)
  if (!inside(real, roots)) return refused(OUTSIDE(arg))
  // 1.82.0: a credential file inside the run's folders (the worktree's .env or .npmrc) is a person's call.
  return secretPath(arg) || secretPath(real) ? asked(`${arg} may hold credentials`) : null
}

/**
 * 1.82.0: files and folders that hold credentials (the agent never reads them without a person): .env files, npm,
 * PyPI, netrc and git credentials, keys and .ssh, cloud and cluster CLIs' folders, Docker's config, Maven's
 * settings.xml, Gradle's gradle.properties in its home, keychains, and the runner's own config.
 */
const SECRET_PART = /^(\.env(\..*)?|\.npmrc|\.yarnrc(\.yml)?|\.pypirc|\.netrc|_netrc|\.git-credentials|\.ssh|\.aws|\.azure|\.kube|\.gnupg|\.docker|\.terraform\.d|id_(rsa|dsa|ecdsa|ed25519)[^/]*|.*\.(pem|key|p12|pfx|jks|keystore|keychain|keychain-db)|credentials(\.json)?|secrets?\.(ya?ml|json|env)|keychains)$/i
export function secretPath(p: string): boolean {
  const parts = p.split('/')
  // 1.87.0: `.env.example` and `.env.sample` are templates, read as they are (the owner's decision).
  if (parts.some((x) => SECRET_PART.test(x) && !isEnvTemplateName(x))) return true
  const j = parts.join('/').toLowerCase()
  return /(^|\/)\.m2\/settings(-security)?\.xml$|(^|\/)\.gradle\/gradle\.properties$|(^|\/)\.config\/(yoda-runner|gcloud|gh|glab-cli|hub|op|doctl)(\/|$)|(^|\/)\.local\/(share|state)\/opencode(\/|$)|(^|\/)\.codex(\/|$)/.test(j)
}

/** A value an option takes: a count, text it matches or prints (never opened), a path, or an optional value written attached (`--color=never`, `-M50%`). */
type Kind = 'num' | 'text' | 'path' | 'opt'
/**
 * The exact shape of a command the policy allows (security review B3, B5, M1): its boolean options (`flags`, clustered
 * as in `-rn`, and `long`), the options that take a value (attached, `-A3` `--context=3`, or the next word), and its
 * operands. Any other option, an option's value of the wrong kind, or too many operands is not this shape: the call
 * goes to supervision. `never`: options that run a program or write a file, refused outright.
 */
type Spec = {
  flags?: string
  long?: string[]
  values?: Record<string, Kind>
  never?: { short?: string; long?: RegExp }
  /** `-20` for `head -n 20`. */
  dashNumber?: boolean
  /** The first operand is a pattern (grep's), unless one of these options gave it. */
  pattern?: string[]
  /** Operands: paths (each checked) or text (`echo`'s words). */
  operands?: 'path' | 'text'
  max?: number
}
const NUM = /^\+?\d+[kKmMgGbBcw]?$/

const SPECS: Record<string, Spec> = {
  ls: { flags: 'aAlh1rtSdFpicunogsmkT', long: ['--all', '--almost-all', '--human-readable', '--directory', '--classify', '--inode', '--size', '--reverse'], values: { '--color': 'opt', '--sort': 'text', '--time-style': 'text' } },
  cat: { flags: 'nbsvetTE' },
  // 1.84.1: pgrep lists processes by name or command line (pkill, its sibling, is not here; -F reads a file).
  // Security review of PR #169, S6: not -a or -l (they print every process's command line, tokens included).
  pgrep: { flags: 'fxinoqvc', operands: 'text', max: 1 },
  head: { flags: 'qv', values: { '-n': 'num', '-c': 'num', '--lines': 'num', '--bytes': 'num' }, dashNumber: true },
  // 1.87.0: -f / -F follow a file (what Monitor runs): reading only.
  tail: { flags: 'qvrfF', values: { '-n': 'num', '-c': 'num', '--lines': 'num', '--bytes': 'num' }, dashNumber: true },
  wc: { flags: 'lwcmL', long: ['--lines', '--words', '--bytes', '--chars'] },
  grep: {
    flags: 'nivclLwxEFhHosqrIabT',
    long: ['--line-number', '--ignore-case', '--count', '--files-with-matches', '--files-without-match', '--word-regexp', '--line-regexp', '--recursive', '--only-matching', '--no-filename', '--with-filename', '--fixed-strings', '--extended-regexp', '--invert-match', '--quiet', '--silent', '--text', '--line-buffered'],
    values: { '-e': 'text', '-A': 'num', '-B': 'num', '-C': 'num', '-m': 'num', '--regexp': 'text', '--max-count': 'num', '--context': 'num', '--after-context': 'num', '--before-context': 'num', '--include': 'text', '--exclude': 'text', '--exclude-dir': 'text', '--color': 'opt', '--colour': 'opt' },
    never: { short: 'fRSOd', long: /^--(file|dereference-recursive|exclude-from|devices|directories)(=|$)/ },
    pattern: ['-e', '--regexp'],
  },
  rg: {
    flags: 'nilcwFSuvoHNqsxU.',
    long: ['--files', '--hidden', '--no-ignore', '--no-ignore-vcs', '--line-number', '--no-line-number', '--ignore-case', '--count', '--files-with-matches', '--files-without-match', '--fixed-strings', '--smart-case', '--case-sensitive', '--word-regexp', '--line-regexp', '--no-heading', '--heading', '--vimgrep', '--json', '--stats', '--trim', '--column', '--no-filename', '--with-filename', '--invert-match', '--only-matching', '--unrestricted', '--multiline', '--count-matches', '--quiet'],
    values: { '-e': 'text', '-g': 'text', '-t': 'text', '-T': 'text', '-A': 'num', '-B': 'num', '-C': 'num', '-m': 'num', '-d': 'num', '--regexp': 'text', '--glob': 'text', '--iglob': 'text', '--type': 'text', '--type-not': 'text', '--max-count': 'num', '--max-depth': 'num', '--context': 'num', '--after-context': 'num', '--before-context': 'num', '--color': 'opt', '--sort': 'text', '--sortr': 'text' },
    // Security review B5: these run a program (--pre, --hostname-bin, -z's decompressors) or follow links out (-L).
    never: { short: 'zLf', long: /^--(pre|pre-glob|hostname-bin|hyperlink-format|search-zip|follow|file|ignore-file|type-add)(=|$)/ },
    pattern: ['-e', '--regexp', '--files'],
  },
  diff: { flags: 'uqwbBiNatTsy', long: ['--brief', '--ignore-all-space', '--ignore-space-change', '--ignore-blank-lines', '--ignore-case', '--text', '--report-identical-files', '--strip-trailing-cr', '--minimal', '--new-file', '--side-by-side'], values: { '-U': 'num', '-C': 'num', '--unified': 'num', '--label': 'text', '--color': 'opt' }, never: { short: 'rX', long: /^--(recursive|exclude-from|to-file|from-file)(=|$)/ }, max: 2 },
  cmp: { flags: 'lsb', values: { '-n': 'num' }, max: 2 },
  comm: { flags: '123i', max: 2 },
  // Security review B3: sort -o / uniq's second operand write a file; neither is this shape.
  sort: { flags: 'nrufbdhgiMVRscCz', long: ['--numeric-sort', '--reverse', '--unique', '--ignore-case', '--human-numeric-sort', '--version-sort', '--stable', '--check'], values: { '-k': 'text', '-t': 'text', '--key': 'text', '--field-separator': 'text' }, never: { short: 'oT', long: /^--(output|temporary-directory|compress-program|files0-from)(=|$)/ } },
  uniq: { flags: 'cdui', values: { '-f': 'num', '-s': 'num', '-w': 'num' }, max: 1 },
  cut: { flags: 'sn', long: ['--complement', '--only-delimited'], values: { '-b': 'text', '-c': 'text', '-f': 'text', '-d': 'text', '--bytes': 'text', '--characters': 'text', '--fields': 'text', '--delimiter': 'text' } },
  column: { flags: 'tx', values: { '-s': 'text', '-c': 'num' } },
  paste: { flags: 's', values: { '-d': 'text' } },
  nl: { flags: 'p', values: { '-b': 'text', '-n': 'text', '-w': 'num', '-s': 'text', '-v': 'num', '-i': 'num' } },
  du: { flags: 'shkacxm', long: ['--summarize', '--human-readable', '--apparent-size'], values: { '-d': 'num', '--max-depth': 'num' } },
  strings: { flags: 'a', values: { '-n': 'num', '-t': 'text' } },
  od: { flags: 'bcdosvx', values: { '-A': 'text', '-t': 'text', '-N': 'num', '-j': 'num' } },
  hexdump: { flags: 'Cbcdovx', values: { '-n': 'num', '-s': 'num' } },
  shasum: { flags: 'bt0U', values: { '-a': 'num' } },
  md5sum: { flags: 'bt', long: ['--tag'] },
  sha1sum: { flags: 'bt', long: ['--tag'] },
  sha256sum: { flags: 'bt', long: ['--tag'] },
  sha512sum: { flags: 'bt', long: ['--tag'] },
  file: {},
  stat: {},
  realpath: { flags: 'eqms' },
  readlink: { flags: 'fenmq' },
  basename: { flags: 'a', values: { '-s': 'text' }, operands: 'text' },
  dirname: { operands: 'text' },
  tr: { flags: 'dcsC', operands: 'text', max: 2 },
  which: { flags: 'as', operands: 'text' },
}
for (const n of ['egrep', 'fgrep']) SPECS[n] = SPECS.grep!

const NEVER = (name: string, opt: string) => `${name} ${opt} runs a program, writes a file or follows links out of the run's folders`

/** One command against its shape: every option known, every value of its kind, every path inside the run's folders. */
function judgeSpec(name: string, spec: Spec, args: string[], worktree: string, roots: string[]): Verdict {
  const seen = new Set<string>()
  const operands: string[] = []
  const value = (opt: string, kind: Kind, v: string): Verdict | null => {
    seen.add(opt)
    if (kind === 'num' && !NUM.test(v)) return asked(`${name} ${opt} takes a number`)
    if (kind === 'path') return checkPath(v, worktree, roots)
    return null
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') {
      operands.push(...args.slice(i + 1))
      break
    }
    // 1.82.0: a word that starts with a value the script computes could be read as an option (`-f/etc/x`).
    if (a.startsWith(DYN_QUOTED) || a.startsWith(DYN_UNQUOTED)) return asked(`${name} ${shownWord(a)}: a value the runner's policy cannot know could be read as an option (put it after \`-e\` or \`--\`)`)
    if (a === '-' || !a.startsWith('-')) {
      operands.push(a)
      continue
    }
    if (spec.dashNumber && /^-\d+$/.test(a)) continue
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const opt = eq > 0 ? a.slice(0, eq) : a
      if (spec.never?.long?.test(a)) return refused(NEVER(name, opt))
      const kind = spec.values?.[opt]
      if (kind) {
        if (eq < 0 && kind === 'opt') {
          seen.add(opt)
          continue
        }
        const v = eq > 0 ? a.slice(eq + 1) : args[++i]
        if (v === undefined) return asked(`${name} ${opt} without its value`)
        const bad = value(opt, kind, v)
        if (bad) return bad
        continue
      }
      if (eq < 0 && spec.long?.includes(opt)) {
        seen.add(opt)
        continue
      }
      return asked(`${name} ${opt} is not an option the runner's policy knows for ${name}`)
    }
    for (let j = 1; j < a.length; j++) {
      const f = `-${a[j]}`
      if (spec.never?.short?.includes(a[j]!)) return refused(NEVER(name, f))
      const kind = spec.values?.[f]
      if (kind) {
        let v: string | undefined = a.slice(j + 1)
        if (!v && kind !== 'opt') v = args[++i]
        if (v === undefined) return asked(`${name} ${f} without its value`)
        const bad = value(f, kind, v)
        if (bad) return bad
        break
      }
      if (!spec.flags?.includes(a[j]!)) return asked(`${name} ${f} is not an option the runner's policy knows for ${name}`)
      seen.add(f)
    }
  }
  const skip = spec.pattern && !spec.pattern.some((o) => seen.has(o)) ? 1 : 0
  if (skip && !operands.length) return asked(`${name} without a pattern`)
  const rest = operands.slice(skip)
  if (spec.operands !== 'text') {
    for (const o of rest) {
      const bad = checkPath(o, worktree, roots)
      if (bad) return bad
      // GNU tools read options from `@file` (strings, …).
      if (o.startsWith('@') && !name.startsWith('git')) return asked(`${name} ${o} (an @file is read as more options)`)
    }
  }
  if (spec.max !== undefined && rest.length > spec.max) return asked(`${name} with more than ${spec.max} operand${spec.max === 1 ? '' : 's'} (an extra one can be a file it writes)`)
  if (spec.operands === 'text') return allowed(`${name} prints its words`)
  return allowed(`${name} reads inside the run's folders`)
}

/**
 * sed as a filter that prints (1.82.0): `sed -n '<lines>p' <file>`, and `… | sed -E 's/a/b/g'`. Options that only
 * change how it reads (`-n`, `-E`/`-r`, `-s`, `-u`, `-z`, `-e`), and a script of commands that only print or edit the
 * text it reads (`sedPrints`). A script file (`-f`) and the commands that write a file or run one (`w`, `W`, `r`, `R`,
 * `e`, `s///w`, `s///e`) go to supervision. 1.84.1: writing in place (`-i`) the worktree's own files, like the Edit
 * tool, and adding text (`a`, `i`, `c`).
 */
/**
 * Security review of PR #169, S2: which sed the agent runs, for `-i`. BSD sed (macOS) always takes the word after a
 * bare `-i` as the backup suffix (`-i ''`, `-i .bak`); GNU sed takes a suffix only attached (`-i.bak`) and the next word
 * is the script. Read the other way, a script passes as the suffix and a file operand (`w/../X`) as the script. So the
 * runner asks the sed on its PATH once (`sed --version`: GNU says so) and reads `-i` that way; when it cannot tell, `-i`
 * is a person's call.
 */
let sedFlavorCache: 'gnu' | 'bsd' | 'unknown' | null = null
/**
 * Security re-review of PR #169, N3: the sed the agent's shell finds, on the agent's PATH, not the
 * runner's own (`agentEnv`'s PATH): the first executable `sed` in an absolute folder, or null.
 */
export function agentSed(path = agentEnv(process.env).PATH ?? ''): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue
    const f = join(dir, 'sed')
    try {
      accessSync(f, fsConstants.X_OK)
      if (lstatSync(canon(f)).isFile()) return f
    } catch {
      // not here
    }
  }
  return null
}
/**
 * Re-review 2 of PR #169, R2: the executor's own PATH for the agent (the run's folders taken out, the sandbox's and
 * the token saver's folders put first, git's guard). When the sed found there is not the one probed, `-i` is a
 * person's call for as long as the runner runs.
 */
export function checkAgentSed(path: string): void {
  const probed = agentSed()
  const sed = agentSed(path)
  if (!sed || !probed || canon(sed) !== canon(probed)) sedFlavorCache = 'unknown'
}
export function sedFlavor(): 'gnu' | 'bsd' | 'unknown' {
  if (sedFlavorCache) return sedFlavorCache
  try {
    const sed = agentSed()
    if (!sed) return (sedFlavorCache = 'unknown')
    const r = spawnSync(sed, ['--version'], { encoding: 'utf8', timeout: 5000 })
    if (r.status === 0 && /^(sed \(GNU sed\)|This is not GNU sed)/m.test(r.stdout ?? '')) sedFlavorCache = 'gnu'
    else if (r.status !== 0 && !r.error && ['darwin', 'freebsd', 'openbsd', 'netbsd'].includes(process.platform) && /usage: sed|illegal option|unknown option/i.test(r.stderr ?? '')) sedFlavorCache = 'bsd'
    else sedFlavorCache = 'unknown'
  } catch {
    sedFlavorCache = 'unknown'
  }
  return sedFlavorCache
}
/** For tests: read `-i` as this sed does (null: ask the PATH's sed again). */
export const setSedFlavor = (f: 'gnu' | 'bsd' | 'unknown' | null) => {
  sedFlavorCache = f
}

function judgeSed(args: string[], worktree: string, roots: string[], globbed: Set<number> = new Set()): Verdict {
  const scripts: string[] = []
  const files: string[] = []
  let fromE = false
  // 1.84.1: editing in place, read as the runner's own sed reads it (S2): GNU `-i`, `-i.bak`, `--in-place[=.bak]`;
  // BSD `-i ''`, `-i .bak`, `-i.bak`.
  let inPlace = false
  const suffix = (x: string) => /^[\w.~-]*$/.test(x)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') {
      files.push(...args.slice(i + 1))
      break
    }
    if (/^-[nErsuz]+$/.test(a) || ['--quiet', '--silent', '--regexp-extended', '--separate', '--unbuffered', '--null-data', '--posix', '--sandbox'].includes(a)) continue
    const ip = /^-[nErsuz]*i(.*)$/.exec(a) ?? (a === '--in-place' ? [a, ''] : a.startsWith('--in-place=') ? [a, a.slice(11)] : null)
    if (ip) {
      const flavor = sedFlavor()
      if (flavor === 'unknown') return asked("sed -i: the runner cannot tell how this machine's sed reads -i")
      if (flavor === 'bsd' && a.startsWith('--')) return asked(`sed ${a} is GNU's; this machine's sed is BSD`)
      let sfx = ip[1]!
      // BSD: a bare -i takes the next word as the suffix, whatever it is.
      if (flavor === 'bsd' && !sfx) {
        if (args[i + 1] === undefined) return asked('sed -i without its backup suffix (BSD sed)')
        if (globbed.has(i + 1)) return asked('sed -i with a backup suffix from a glob')
        sfx = args[++i]!
      }
      // A backup suffix with no folder in it (`-i'bak/*'` would write the backup elsewhere).
      if (!suffix(sfx)) return asked(`sed -i ${sfx}: a backup suffix with a folder in it writes elsewhere`)
      inPlace = true
      continue
    }
    const e = /^-[nErsuz]*e(.*)$/.exec(a) ?? (a.startsWith('--expression=') ? [a, a.slice(13)] : null)
    if (e || a === '--expression') {
      if (!e?.[1] && globbed.has(i + 1)) return asked('a sed script from a glob')
      const v = e?.[1] ? e[1] : args[++i]
      if (v === undefined) return asked('sed -e without its script')
      scripts.push(v)
      fromE = true
      continue
    }
    if (a.startsWith('-') && a !== '-') return asked(/^-[^-]*[if]|^--(in-place|file)/.test(a) ? `sed ${a} writes files in place or reads a script file` : `sed ${a} is not an option the runner's policy knows for sed`)
    if (!fromE && !scripts.length) {
      if (globbed.has(i)) return asked('a sed script from a glob')
      scripts.push(a)
    } else files.push(a)
  }
  if (!scripts.length) return asked('sed without a script')
  for (const sc of scripts) {
    if (isDynamic(sc)) return asked('a sed script the runner\'s policy cannot know')
    if (!sedPrints(sc)) return asked('a sed script with a command that may write a file or run a program (w, W, r, R, e, s///w, s///e): only printing, adding text and s/…/…/ edits run without a person')
  }
  if (inPlace) {
    // 1.84.1: what the Edit tool already does: change files in the worktree. Each file (links followed) is in the
    // worktree, and not git's, Claude Code's, a hook's or a credential file.
    if (!files.length) return asked('sed -i without a file')
    for (const o of files) {
      if (isDynamic(o)) return asked(`sed -i on a file the runner's policy cannot know (${shownWord(o)})`)
      const real = canon(o, worktree)
      if (!inside(real, [canon(worktree)])) return asked(`sed -i changes ${o}, outside the worktree`)
      // S2: and a file that is there (a word that is no file may be read as something else).
      const isFile = (() => {
        try {
          return lstatSync(real).isFile()
        } catch {
          return false
        }
      })()
      if (!isFile) return asked(`sed -i changes ${o}, which is not a file in the worktree`)
      const parts = [...o.toLowerCase().split('/'), ...relative(canon(worktree), real).toLowerCase().split('/')]
      if (parts.some((x) => ['.git', '.claude', '.husky', '.githooks', '.mcp.json'].includes(x)) || secretPath(o) || secretPath(real)) return asked(`sed -i changes ${o}, which is git's, Claude Code's, a hook's or may hold credentials`)
    }
    return allowed('sed -i edits files in the worktree')
  }
  for (const o of files) {
    const bad = checkPath(o, worktree, roots)
    if (bad) return bad
  }
  return allowed('sed prints the text it reads')
}

/**
 * Whether a sed script only prints or edits the text it reads: addresses (a line, `$`, `/re/`, ranges, `first~step`),
 * `!`, `{ }`, and the commands `p P d D q Q n N g G h H x z = l`, `s/re/text/` with the flags `g p i I m M` and a
 * number, `y/abc/xyz/`. No `w`, `W`, `r`, `R`, `e`, `F`, `v`, labels or text commands. Anything it does not read
 * whole is not such a script.
 */
export function sedPrints(script: string): boolean {
  const s = script
  let i = 0
  const ws = () => {
    while (i < s.length && ' \t'.includes(s[i]!)) i++
  }
  /** Reads up to the next unescaped `delim`; false when there is none. */
  const part = (delim: string): boolean => {
    for (; i < s.length; i++) {
      if (s[i] === '\\') {
        i++
        continue
      }
      if (s[i] === '\n') return false
      if (s[i] === delim) {
        i++
        return true
      }
    }
    return false
  }
  const addr = (): boolean => {
    if (/\d/.test(s[i] ?? '')) {
      while (/\d/.test(s[i] ?? '')) i++
      if (s[i] === '~') {
        i++
        while (/\d/.test(s[i] ?? '')) i++
      }
      return true
    }
    if (s[i] === '$') {
      i++
      return true
    }
    if (s[i] === '/' || s[i] === '\\') {
      let d = '/'
      if (s[i] === '\\') {
        d = s[i + 1] ?? ''
        if (!d || d === '\n' || d === '\\') return false
        i++
      }
      i++
      if (!part(d)) return false
      while (s[i] === 'I' || s[i] === 'M') i++
      return true
    }
    return true
  }
  for (let guard = 0; guard < 200; guard++) {
    while (i < s.length && ' \t\n;'.includes(s[i]!)) i++
    if (i >= s.length) return true
    if (s[i] === '#') {
      while (i < s.length && s[i] !== '\n') i++
      continue
    }
    if (s[i] === '}') {
      i++
      continue
    }
    if (!addr()) return false
    ws()
    if (s[i] === ',') {
      i++
      ws()
      if (s[i] === '+' || s[i] === '~') {
        i++
        if (!/\d/.test(s[i] ?? '')) return false
        while (/\d/.test(s[i] ?? '')) i++
      } else if (!addr()) return false
      ws()
    }
    if (s[i] === '!') {
      i++
      ws()
    }
    const c = s[i] ?? ''
    i++
    if (c === '{') continue
    if ((c === 'a' || c === 'i' || c === 'c') && i <= s.length) {
      // 1.84.1: text to add (`a\ text`, `a text`, GNU and BSD): everything to the end of the line (a backslash-newline
      // goes on) is text, never a command; it only ends up in the output.
      for (; i < s.length && s[i] !== '\n'; i++) if (s[i] === '\\') i++
      continue
    }
    if ('pPdDnNgGhHxz=l'.includes(c) && c) {
      // (l takes an optional line length)
      if (c === 'l') while (/\d/.test(s[i] ?? '')) i++
    } else if (c === 'q' || c === 'Q') {
      ws()
      while (/\d/.test(s[i] ?? '')) i++
    } else if (c === 's' || c === 'y') {
      const d = s[i] ?? ''
      if (!d || d === '\n' || d === '\\' || d === ' ') return false
      i++
      if (!part(d) || !part(d)) return false
      if (c === 's') while (/[gpiImM0-9]/.test(s[i] ?? '')) i++
    } else return false
    ws()
    if (i < s.length && !';\n}'.includes(s[i]!)) return false
  }
  return false
}

/**
 * 1.87.0: awk as a filter that prints (`awk -F= '{print $1}' .env`): only `-F` and `-v`, the program inline, and no
 * part of it that runs a program, reads or writes another file or the environment (`system`, `getline`, a pipe, a
 * redirect, `close`, `fflush`, `ENVIRON`, `PROCINFO`, `@include`). A `>` anywhere (a comparison too) is a person's call.
 */
function judgeAwk(args: string[], worktree: string, roots: string[], globbed: Set<number> = new Set()): Verdict {
  let program: string | null = null
  const files: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (program === null && a === '--') continue
    // Re-review of PR #169, N2: the program and an option's value never come from a glob.
    if (program === null && globbed.has(i)) return asked('an awk program from a glob')
    if (program === null && (a === '-F' || a === '-v')) {
      if (globbed.has(i + 1)) return asked(`awk ${a} with a value from a glob`)
      if (args[++i] === undefined) return asked(`awk ${a} without its value`)
      continue
    }
    if (program === null && /^-[Fv]./.test(a)) continue
    if (program === null && a.startsWith('-') && a !== '-') return asked(`awk ${a} is not an option the runner's policy knows for awk`)
    if (program === null) program = a
    else files.push(a)
  }
  if (program === null) return asked('awk without a program')
  if (isDynamic(program)) return asked("an awk program the runner's policy cannot know")
  if (/system|getline|close|fflush|ENVIRON|PROCINFO|[|>@`]/.test(program)) return asked('an awk program that may run a program, read the environment or write a file (system, getline, |, >, …)')
  for (const f of files) {
    // `name=value` operands set a variable; any other is a file.
    if (/^[A-Za-z_]\w*=/.test(f)) continue
    const bad = checkPath(f, worktree, roots)
    if (bad) return bad
  }
  return allowed('awk prints the text it reads')
}

/** find: start folders, then an expression of tests only (no -exec, -delete, -fprint, -L or -follow). */
const FIND_TESTS: Record<string, Kind | 'none'> = {
  '-name': 'text', '-iname': 'text', '-path': 'text', '-ipath': 'text', '-wholename': 'text', '-iwholename': 'text', '-regex': 'text', '-iregex': 'text',
  '-type': 'text', '-maxdepth': 'num', '-mindepth': 'num', '-size': 'text', '-mtime': 'text', '-mmin': 'text', '-ctime': 'text', '-cmin': 'text',
  '-atime': 'text', '-amin': 'text', '-perm': 'text', '-user': 'text', '-group': 'text', '-newer': 'path',
  '-print': 'none', '-print0': 'none', '-o': 'none', '-a': 'none', '-or': 'none', '-and': 'none', '-not': 'none', '!': 'none', '(': 'none', ')': 'none',
  '-empty': 'none', '-prune': 'none', '-depth': 'none', '-d': 'none', '-xdev': 'none', '-x': 'none', '-mount': 'none', '-true': 'none', '-false': 'none',
  '-ls': 'none', '-readable': 'none', '-writable': 'none', '-executable': 'none',
}
function judgeFind(args: string[], worktree: string, roots: string[]): Verdict {
  let i = 0
  while (i < args.length && (args[i] === '-P' || args[i] === '-E')) i++
  if (args[i] === '-L' || args[i] === '-H') return refused(`find ${args[i]} follows links out of the run's folders`)
  for (; i < args.length && !args[i]!.startsWith('-') && !['!', '(', ')'].includes(args[i]!); i++) {
    const bad = checkPath(args[i]!, worktree, roots)
    if (bad) return bad
  }
  for (; i < args.length; i++) {
    const a = args[i]!
    const kind = FIND_TESTS[a]
    if (/^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls|follow)$/.test(a)) return refused(`find ${a} runs a program, writes a file or follows links`)
    if (!kind) return asked(`find ${a} is not a test the runner's policy knows for find`)
    if (kind === 'none') continue
    const v = args[++i]
    if (v === undefined) return asked(`find ${a} without its value`)
    if (kind === 'num' && !NUM.test(v)) return asked(`find ${a} takes a number`)
    if (kind === 'path') {
      const bad = checkPath(v, worktree, roots)
      if (bad) return bad
    }
  }
  return allowed('find lists inside the run\'s folders')
}

/** A file tool's path (Read, Edit, …) inside the run's folders, else null. */
const toolPath = (input: Record<string, unknown>) => (['file_path', 'path', 'notebook_path'].map((k) => input[k]).find((v) => typeof v === 'string') as string | undefined) ?? null

const FILE_READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS'])
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * The runner's own written policy for one call the rules did not decide: `allow`, `deny` (with the reason the agent
 * reads) or `escalate` (core decides). Pure: the file system is read only to resolve paths.
 *
 * Security review (1.80.0, PR #161): it allows only exact command shapes it fully reads (SPECS, git's own table),
 * every path resolved, links included, inside the run's folders whether or not it exists. Anything else, `cd`, a
 * redirect to a file, an option it does not know, a shell expansion the reader refuses, goes to supervision.
 */
/**
 * The run's read roots, links resolved. 1.84.1: and Claude Code's folder of the run's background tasks, found by the
 * run's id once it is there. 1.87.0: and the run's folder of masked .env copies.
 */
export function readRootsOf(scope: SupervisorScope): string[] {
  return [...new Set([...scope.roots, ...(scope.runId ? agentTaskDirs(scope.runId) : []), ...(scope.maskDir ? [scope.maskDir] : [])].map((r) => canon(r)))]
}

/**
 * Re-review of PR #170, R5: no .env file in the worktree or the read roots, node_modules included (the run's folder
 * of masked copies, and the files the runner masked on disk for the run, are not counted: they hold no values). Past
 * the scan's cap there may be one.
 */
export function envFreeOf(scope: SupervisorScope): boolean {
  const { roots, masked } = envScan(scope)
  return roots.every((r) => !envFileUnder(r, ENV_FREE_CAP, true, masked))
}
/** Security review of PR #188 (L3): `envFreeOf` without blocking the runner (`startSupervisor` keeps it per run). */
export async function envFreeOfAsync(scope: SupervisorScope, stop?: () => boolean): Promise<boolean> {
  const { roots, masked } = envScan(scope)
  for (const r of roots) if (await envFileUnderAsync(r, ENV_FREE_CAP, true, masked, stop)) return false
  return true
}
/**
 * The roots `envFreeOf` looks through, and the files it does not count. Not the run's folder of masked copies. 1.95.2:
 * and not the package caches stored by coordinates or content hash, where no file keeps a package's own name
 * (Maven's repository, npm's _cacache, the pnpm stores). Live (T-HIS round fa6433f3), ~/.m2/repository alone passed the
 * scan's cap, so envFree was never sent and every python heredoc that edits worktree files went to a person
 * (envReachRisk) instead of Yoda's AI. Security review of PR #188 (L1): the caches that keep packages unpacked under
 * their own file names (Gradle's caches and wrapper distributions, Yarn's cache) are looked through like any root.
 */
function envScan(scope: SupervisorScope): { roots: string[]; masked: Set<string> } {
  const mask = scope.maskDir ? canon(scope.maskDir) : null
  // The owner's decision (R1, R2): a .env file the runner masked on disk for the run holds no real value.
  const masked = new Set((scope.maskedEnv ?? []).map((p) => canon(p)))
  const hashed = new Set(scope.home ? HASHED_CACHES.map((p) => canon(join(scope.home!, ...p))) : [])
  return { roots: readRootsOf(scope).filter((r) => r !== mask && !hashed.has(r)), masked }
}
/** The package caches that store files by coordinates or content hash (a subset of `packageCaches`). */
const HASHED_CACHES = [['.m2', 'repository'], ['.npm', '_cacache'], ['Library', 'pnpm', 'store'], ['.local', 'share', 'pnpm', 'store'], ['.pnpm-store']]
const sleepMs = (ms: number) => new Promise<void>((res) => setTimeout(res, ms).unref())
/** 1.95.2: how many entries `envFreeOf` looks at in one read root (node_modules included) before it assumes a .env. */
export const ENV_FREE_CAP = 200_000

/** Re-review 3 of PR #170, L3: the path fields of the file tools (a Write's or Edit's content is text, not a path). */
const PATH_FIELDS = ['file_path', 'path', 'notebook_path']
/** A word naming a folder that ends in `.env-vault` (`/w/work.env-vault/r1`, `../work.env-vault`), not the bare name. */
const VAULT_WORD = /(?:^|[^\w.-])((?:[^\s'"`;&|()<>=]*\/)?[\w.-]+\.env-vault)(?=$|[\/\s'"`;&|()<>*?[{])/i

/**
 * Security re-review 2 of PR #170 and re-review 3, L3: how a call reaches the runner's vault of real .env files, or
 * null. A file tool's path (as given, and resolved through links) into the vault; a Bash command (and Monitor's)
 * naming the vault's folder by its path or by its name (`work.env-vault`), or any folder ending in `.env-vault` when
 * the vault is not known. A Write or Edit whose content, or a search whose pattern, only mentions the name is not.
 */
export function vaultNamed(req: PromptRequest, scope: SupervisorScope): string | null {
  const vault = scope.vault ? canon(scope.vault) : null
  const inVault = (p: string): boolean => {
    const at = p.startsWith('/') ? p : `${scope.worktree}/${p}`
    // canon resolves links, so a link in the worktree that points into the vault counts too.
    const q = canon(at)
    const named = (x: string) => x.split('/').some((seg) => /.\.env-vault$/i.test(seg))
    return vault ? q === vault || q.startsWith(`${vault}/`) || named(at) : named(q) || named(at)
  }
  for (const f of PATH_FIELDS) {
    const v = req.input[f]
    if (typeof v === 'string' && inVault(v)) return v
  }
  const command = req.input.command
  if (typeof command === 'string') {
    if (vault && (command.includes(vault) || command.includes(basename(vault)))) return basename(vault)
    const m = VAULT_WORD.exec(command)
    if (m && inVault(m[1]!)) return m[1]!
  }
  return null
}

/** Re-review 3 of PR #169, L1: how deep the judgment is (a line judged again after a rewrite keeps the markers). */
let judging = 0
export function judgeLocally(req: PromptRequest, scope: SupervisorScope): LocalVerdict {
  if (judging === 0) newSpecialToken()
  judging++
  try {
    return judgeLocallyOnce(req, scope)
  } finally {
    judging--
  }
}

function judgeLocallyOnce(req: PromptRequest, scope: SupervisorScope): LocalVerdict {
  // Security re-review 2 of PR #170: the runner's vault of real .env files (`<workRoot>.env-vault`) is never the
  // agent's, whatever the tool. Re-review 3, L3: only a path into it or a command naming it, not text mentioning it.
  const vault = vaultNamed(req, scope)
  if (vault) return { verdict: 'deny', why: `the runner's vault of real .env files is never read or written by the agent (${vault})`, normalized: req.tool_name }
  // 1.87.0: Claude Code's Monitor runs a shell command in the background and streams its output: judged as that
  // command run in the background (Bash with run_in_background). Its WebSocket source reaches the network: refused.
  if (req.tool_name === 'Monitor') {
    const command = req.input.command
    if (req.input.ws !== undefined || typeof command !== 'string') return { verdict: 'deny', why: 'Monitor without a command (a WebSocket reaches the network)', normalized: 'Monitor' }
    // Security review of PR #170, L2: only the fields Monitor has today besides its sources (a new source, a URL or a
    // file, is not let through as if only the command mattered).
    const extra = Object.keys(req.input).find((k) => !['command', 'description', 'timeout_ms'].includes(k))
    if (extra) return { verdict: 'deny', why: `Monitor with ${extra}: only a command is decided (with its description and timeout_ms)`, normalized: 'Monitor' }
    const v = judgeLocally({ tool_name: 'Bash', input: { ...req.input, run_in_background: true } }, scope)
    return v
  }
  const roots = readRootsOf(scope)
  const writable = [...new Set(scope.writable.map((r) => canon(r)))]
  const tool = req.tool_name
  if (FILE_READ_TOOLS.has(tool) || FILE_WRITE_TOOLS.has(tool)) {
    const p = toolPath(req.input)
    const where = FILE_WRITE_TOOLS.has(tool) ? writable : roots
    const normalized = `${tool} ${p ?? '.'}${typeof req.input.pattern === 'string' ? ` ${req.input.pattern}` : ''}`
    const bad = (s: string) => ({ verdict: 'deny' as const, why: OUTSIDE(s), normalized })
    if (!inside(canon(p ?? '.', scope.worktree), where)) return bad(p ?? '.')
    // Security review B1: a `.git` file or folder (the gitdir pointer, a repository's config) is git's, never the agent's.
    if (FILE_WRITE_TOOLS.has(tool) && p && p.toLowerCase().split('/').includes('.git')) return { verdict: 'deny', why: `${p} is git's own: the agent changes the repository with git`, normalized }
    // Security review of 1.81.0 (L3): with the token saver's hook, the settings no longer turn every hook off, so the
    // agent never writes Claude Code's own files (`.claude/`: agents, skills, settings with hooks of their own).
    if (FILE_WRITE_TOOLS.has(tool) && p && (scope.tokenSavers?.length || scope.hooked) && claudePath(p)) return { verdict: 'deny', why: `${p} is Claude Code's own configuration: a code run never changes it`, normalized }
    // Security review L1: Glob's pattern (and Grep's glob) can name its own folder: `/etc/*`, `~/.ssh/*`, `../../*`.
    for (const k of ['pattern', 'glob']) {
      const pat = tool === 'Grep' && k === 'pattern' ? null : req.input[k]
      if (typeof pat !== 'string') continue
      if (pat.startsWith('~') || /(^|\/)\.\.(\/|$)/.test(pat)) return bad(pat)
      const fixed = pat.slice(0, pat.search(/[*?[{]|$/))
      if (pat.startsWith('/') && !inside(canon(fixed.slice(0, fixed.lastIndexOf('/') + 1) || '/'), where)) return bad(pat)
    }
    // 1.87.0: Read or Grep of a .env file (links followed) reads its masked copy; a template, a plain copy (the agent's
    // Claude Code denies reading `.env.*` itself, so that a search through a folder never reads one).
    if ((tool === 'Read' || tool === 'Grep') && p) {
      const real = canon(p, scope.worktree)
      const name = basename(real)
      const env = isEnvFileName(name)
      if (env || isEnvTemplateName(name)) {
        if (scope.maskDir && regularFile(real)) {
          const key = ['file_path', 'path'].find((k) => req.input[k] === p)!
          const to = maskedCopyPath(scope.maskDir, real)
          return { verdict: 'allow', why: env ? 'reads the .env file with its values masked' : 'reads a .env template', normalized, masks: [{ from: real, to, ...(env ? {} : { plain: true }) }], updatedInput: { ...req.input, [key]: to } }
        }
        if (env) return { verdict: 'escalate', why: `${p} may hold credentials`, normalized, envFile: true }
      }
    }
    // Security review of PR #170, L1: a Grep through a folder that holds a .env file. A glob or type that could name
    // one is a person's call; without one, the search leaves .env files out itself (besides Claude Code's denials).
    if (tool === 'Grep') {
      const dir = canon(p ?? '.', scope.worktree)
      const folder = (() => {
        try {
          return lstatSync(dir).isDirectory()
        } catch {
          return false
        }
      })()
      if (folder && envFileUnder(dir)) {
        const glob = req.input.glob
        const type = req.input.type
        if (typeof type === 'string' && /env/i.test(type)) return { verdict: 'escalate', why: `Grep type ${type} could search .env files, whose values are never shown`, normalized, envFile: true }
        if (typeof glob === 'string' && glob && globCouldMatchEnv(glob)) return { verdict: 'escalate', why: `Grep glob ${glob} could search .env files, whose values are never shown`, normalized, envFile: true }
        if (glob === undefined || glob === '') return { verdict: 'allow', why: 'searches the run\'s folders without the .env files', normalized, updatedInput: { ...req.input, glob: ENV_GLOB_OUT } }
      }
    }
    return { verdict: 'allow', why: 'inside the run\'s folders', normalized }
  }
  if (tool !== 'Bash') return { verdict: 'deny', why: `${tool} is not available to a code run's agent`, normalized: tool }
  const command = typeof req.input.command === 'string' ? req.input.command : ''
  const pinned = scope.tokenSavers ?? []
  const normalized = normalizedCommand(command, pinned)
  if (!command.trim()) return { verdict: 'deny', why: 'an empty command', normalized }
  if (MARKER_TEXT.test(command)) return { verdict: 'escalate', why: "it holds the text the runner's policy uses for $?, $# and $$", normalized }
  // 1.82.0: `$?`, `$#` and `$$` (numbers) are read as a marker word, put back when the line is written again.
  const read = readCommand(maskSpecials(command))
  // 1.82.0: a small program (variables, $(…), loops, an if) is read by readScript, and every command in it is judged.
  let segments: ShellSegment[]
  let background: boolean
  let flat = false
  if (read.ok && !read.segments.some((seg) => !seg.argv.length || SHELL_WORDS.has(seg.argv[0]!))) {
    segments = read.segments
    background = read.operators.includes('&')
  } else {
    // 1.84.1: an unquoted glob is expanded against the worktree, and each match judged as a path.
    const script = readScript(command, scope.home ? { HOME: scope.home } : {}, { glob: (pattern) => expandGlob(pattern, scope.worktree, roots) })
    if (!script.ok) return { verdict: 'escalate', why: `the runner's policy does not read ${script.why}`, normalized }
    const control = script.assigned.find(controlsShell)
    if (control) return { verdict: 'escalate', why: `it sets ${control}, which changes what the shell or the programs it starts do`, normalized }
    segments = script.commands
    background = script.background
    flat = true
    // Only variables set: nothing runs.
    if (!segments.length && !background) return { verdict: 'allow', why: 'it only sets variables', normalized }
  }
  // Security re-review of 1.81.0 (R-M1): the operator's Bash deny rules hold on the real command too. Claude Code
  // matches them on the text as typed, so `rtk git commit`, `rtk proxy git commit` and `command git commit` pass a
  // `Bash(git commit:*)` rule and come here; each command is matched again with its wrappers off.
  const denials = scope.bashDenials ?? []
  if (denials.length) {
    // Re-review 2 (T2): and git without its global options (`git --no-pager rm`, `git -P commit`), which judgeGit allows.
    const texts = [command, normalized, ...segments.flatMap((seg) => {
      const real = unwrapCommand(seg.argv, pinned).argv
      return [[...seg.assigns, ...seg.argv].join(' '), [...seg.assigns, ...real].join(' '), real.join(' '), ...(withoutGitGlobals(real) ?? [])]
    })]
    const rule = denials.find((r) => texts.some((t) => bashRuleMatches(r, t)))
    if (rule) return { verdict: 'deny', why: `the runner's settings deny it (${rule})`, normalized }
  }
  // 1.95.2: `cd <the worktree or another checkout of the round> && <reads>`: the reads judged from there.
  if (read.ok && !flat && read.segments.length > 1) {
    const moved = judgeAfterCd(req, scope, read.segments, read.operators, pinned)
    if (moved) return { ...moved, normalized }
  }
  // 1.87.0: a read of a .env file (cat, grep, head, tail, sed, awk, … on it, or `< .env`) reads its masked copy, and
  // a recursive search (grep -r, rg) leaves .env files out. The line so rewritten is judged again, as a whole.
  let envFile = segments.some(namesEnvFile(scope.worktree, roots))
  if (scope.maskDir && read.ok && !flat) {
    const m = maskEnvReads(read.segments, read.operators, scope.worktree, roots, scope.maskDir, pinned)
    if (m) {
      envFile = true
      const again = judgeLocally({ tool_name: 'Bash', input: { ...req.input, command: m.line } }, { ...scope, roots: [...scope.roots, scope.maskDir], maskDir: undefined })
      if (again.verdict === 'allow') return { verdict: 'allow', why: m.masks.length ? 'reads the .env file with its values masked' : 'searches without the .env files', normalized, updated: again.updated ?? m.line, masks: m.masks }
    }
  }
  // 1.87.0: a bare install of the lockfile's dependencies is the repository's install check (`yoda-check install`, in
  // the runner's sandbox), the way a build tool goes to `yoda-check run`. The line so rewritten is judged again.
  if (scope.installCheck && read.ok && !flat && read.operators.length === read.segments.length - 1) {
    let changed = false
    const next = read.segments.map((seg) => {
      if (seg.assigns.length || !bareInstall(unwrapCommand(seg.argv, pinned).argv)) return seg
      changed = true
      return { ...seg, argv: ['yoda-check', 'install'] }
    })
    if (changed) {
      const line = unmaskSpecials(renderCommandLine(next, read.operators))
      const again = judgeLocally({ tool_name: 'Bash', input: { ...req.input, command: line } }, { ...scope, installCheck: false })
      if (again.verdict === 'allow') return { verdict: 'allow', why: "installs the lockfile's dependencies with the repository's install check (yoda-check install, in the runner's sandbox)", normalized, updated: again.updated ?? line, ...(again.masks ? { masks: again.masks } : {}) }
    }
  }
  const env = envFile ? { envFile: true } : {}
  let escalate: string | null = null
  // Security review of 1.81.0 (L3): a command naming `.claude/` (git mv, restore, checkout of such a file) goes to a
  // person while the hook is on.
  if ((pinned.length || scope.hooked) && segments.some((seg) => [...seg.argv, ...seg.redirects.map((r) => r.target)].some(claudePath))) escalate = "it names Claude Code's own configuration (.claude)"
  const boxed = new Set<number>()
  // 1.82.0: the run's own output folders (evidence, a files task's out/), beside the worktree: a redirect may write there.
  const outputs = writable.filter((w) => w !== canon(scope.worktree))
  // Re-review 3 of PR #163, R2: a call Claude Code runs in the background (`run_in_background`) that waits (sleep, wait,
  // a loop) would read its files later, after the runner last looked at the worktree (relook): a person's call.
  // 1.84.1: unless all it reads is Claude Code's folder of the run's background tasks (no worktree link reaches it).
  const taskDirs = scope.runId ? agentTaskDirs(scope.runId).map((d) => canon(d)) : []
  if (req.input.run_in_background === true && (flat || segments.some((seg) => ['sleep', 'wait'].includes(unwrapCommand(seg.argv, pinned).argv[0] ?? ''))) && !readsOnlyTaskOutput(segments, taskDirs, scope.worktree, pinned)) {
    escalate ??= 'it runs in the background and waits, so it would read files after the runner last looked at the worktree'
  }
  // Re-review 2 of PR #163, N1: a git command that writes files into the worktree runs alone in its call, so the
  // worktree is looked at again (relook) before anything reads what it wrote.
  const mover = segments.length > 1 ? segments.map((seg) => gitSub(seg.argv, pinned)).find((sub) => sub !== null && GIT_MOVES_TREE.has(sub)) : undefined
  if (mover !== undefined) escalate ??= `git ${mover} changes the worktree's files: run it on its own line, so the runner looks at the worktree before the next command`
  for (const [n, seg] of segments.entries()) {
    const v = judgeSegment(seg, scope.worktree, roots, !!scope.linksOut?.length, pinned, !!scope.sandboxRun, outputs, scope.gitBroker)
    if (v.verdict === 'deny') return { verdict: 'deny', why: v.why, normalized, ...env }
    if (v.verdict === 'sandbox') {
      // In a program (a loop, an if, a $(…)) a build is not put into the sandbox: the agent runs it on its own line.
      if (flat) escalate ??= `${v.why}, inside a loop, an if or a $(…): run it on its own line (it then runs in the runner's sandbox)`
      else boxed.add(n)
    } else if (v.verdict === 'escalate') escalate ??= v.why
  }
  // `&` leaves a process running after the call: a person or the AI decides.
  if (!escalate && background) escalate = 'it leaves a process running in the background'
  if (!escalate && boxed.size && read.ok) {
    // 1.82.0: builds, tests and the repository's scripts run in the runner's sandbox (no network, only the worktree).
    const updated = sandboxed(read.segments, read.operators, boxed, pinned)
    if (updated && !denials.some((r) => bashRuleMatches(r, updated))) return { verdict: 'allow', why: "runs in the runner's sandbox (yoda-check run)", normalized, updated }
    escalate = 'a build or test the runner could not put into its sandbox as written'
  }
  if (!escalate) return { verdict: 'allow', why: 'reads, or works with git, inside the worktree', normalized }
  const outside = outsideWords(segments, scope.worktree, roots, pinned)
  return { verdict: 'escalate', why: escalate, normalized, ...(outside.length ? { outside } : {}), ...env }
}

/** A POSIX path with `.` and `..` folded as written, links not followed (how bash's `cd -L` reads its target). */
const foldPath = (p: string): string => {
  const out: string[] = []
  for (const part of p.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`
}

/** 1.95.2: what may follow a `cd` without a person: the commands that only read and print (SPECS and the like). */
const CD_READS = new Set([...Object.keys(SPECS), 'echo', 'printf', 'true', 'false', 'pwd', ':', 'test', '[', '[[', 'sed', 'awk', 'find'])

/**
 * 1.95.2: `cd <dir> && <reads>`, where `<dir>` is the worktree or one of the round's other checkouts (`checkouts`, a
 * folder in it included), as Claude Code runs it: the shell moves there for the rest of the call, then goes back to
 * the worktree for the next one. Live (T-HIS round fa6433f3), `cd ../tnh-his-his-ui && grep -n … app/…` waited for a
 * person twice. The reads are judged from that folder, each path resolved from it, with nothing put into the sandbox
 * and no writes but the run's output folders (not the worktree). After a `;`, `||`, `&` or a newline, a command also
 * runs where the shell started when the cd fails, so it must be allowed from the worktree too. Not this shape (another
 * folder, an option, a value nobody knows, a command that is not a read, a sed that edits): null, and the call is
 * judged as before (a person decides a cd). git after cd is refused with the reason: the runner's git is pinned to
 * this run's repository whatever folder the shell is in (git-guard.ts), so it would show the wrong history.
 */
function judgeAfterCd(req: PromptRequest, scope: SupervisorScope, segments: ShellSegment[], operators: string[], pinned: readonly PinnedTokenSaver[]): Omit<LocalVerdict, 'normalized'> | null {
  const first = segments[0]!
  const cd = unwrapCommand(first.argv, pinned).argv
  if (cd[0] !== 'cd' || cd.length !== 2 || first.assigns.length || first.redirects.length || operators[0] !== '&&') return null
  const to = cd[1]!
  if (isDynamic(to) || to.startsWith('-') || to.includes('0yodaspecial')) return null
  // Security review of PR #188 (B3, L2): bash's cd is logical (`..` folded on the path as written, then the kernel
  // follows links), the policy's `canon` physical (`..` taken after a link's target). Only a target both read the
  // same way: written from `.`, `./`, `../` or `/` (never looked up in CDPATH), `..` only as its leading parts, no
  // link in any part below the root it lands in, and the folder bash reaches is the one the policy judges from.
  if (!(to === '.' || to === '..' || to.startsWith('./') || to.startsWith('../') || to.startsWith('/'))) return null
  const parts = to.split('/').filter((x) => x && x !== '.')
  const firstNamed = parts.findIndex((x) => x !== '..')
  if (firstNamed >= 0 && parts.slice(firstNamed).includes('..')) return null
  const dir = canon(to, scope.worktree)
  const logical = foldPath(to.startsWith('/') ? to : `${scope.worktree}/${to}`)
  if (canon(logical) !== dir) return null
  const roots = [scope.worktree, ...(scope.checkouts ?? [])]
  const root = roots.find((r) => inside(logical, [foldPath(r)]))
  if (!root || !inside(dir, [canon(root)])) return null
  // No link below the root: each part, as written, is the folder it names.
  const below = relative(foldPath(root), logical).split('/').filter(Boolean)
  let at = foldPath(root)
  for (const name of below) {
    at = `${at}/${name}`
    try {
      if (lstatSync(at).isSymbolicLink()) return null
    } catch {
      return null
    }
  }
  if (relative(canon(root), dir).toLowerCase().split('/').some((x) => OWN_PARTS.includes(x))) return null
  try {
    if (!lstatSync(dir).isDirectory()) return null
  } catch {
    return null
  }
  const rest = segments.slice(1)
  const restOps = operators.slice(1)
  for (const seg of rest) {
    const { argv } = unwrapCommand(seg.argv, pinned)
    const name = argv[0] ?? ''
    if (name === 'git') return { verdict: 'deny', why: `git after cd: the runner's git always works on this run's own repository, whatever folder the shell is in, so it would not show ${to}'s history. Read ${to}'s files by their path from the worktree instead (\`grep -rn x ${to}/…\`)` }
    if (!CD_READS.has(name) || (name === 'sed' && argv.slice(1).some((a) => /^-[^-]*i|^--in-place/.test(a)))) return null
  }
  const line = unmaskSpecials(renderCommandLine(rest, restOps))
  const base = { ...scope, sandboxRun: false, installCheck: false, gitBroker: undefined, writable: scope.writable.filter((w) => canon(w) !== canon(scope.worktree)) }
  const places = [{ ...base, worktree: dir }, ...(restOps.some((op) => op !== '&&' && op !== '|') ? [base] : [])]
  for (const there of places) {
    const v = judgeLocally({ tool_name: 'Bash', input: { ...req.input, command: line } }, there)
    if (v.verdict === 'deny') return { verdict: 'deny', why: v.why }
    if (v.verdict !== 'allow' || v.updated || v.masks) return null
  }
  return { verdict: 'allow', why: `reads in ${to}, a folder of this run` }
}

/** 1.87.0: the commands whose file operands a masked .env copy can stand in for (they only read and print). */
const MASK_READERS = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'nl'])
/** Options of theirs whose value is the next word (never a file the command reads). */
const MASK_VALUES: Record<string, string[]> = { awk: ['-F', '-v'], sed: ['-e', '--expression'] }
/** Programs whose first operand is a pattern or a program, unless an option gave it. */
const MASK_FIRST: Record<string, string[]> = { grep: ['-e', '--regexp'], egrep: ['-e', '--regexp'], fgrep: ['-e', '--regexp'], rg: ['-e', '--regexp', '--files'], awk: [], sed: ['-e', '--expression'] }

/** A word (or a redirect's file) of a segment that names a .env file, existing or not, links followed. */
function namesEnvFile(worktree: string, roots: string[]) {
  const env = (w: string) => !isDynamic(w) && !w.startsWith('-') && (isEnvFileName(basename(w)) || (inside(canon(w, worktree), roots) && isEnvFileName(basename(canon(w, worktree)))))
  return (seg: ShellSegment) => [...seg.argv.slice(1), ...seg.redirects.filter((r) => !r.target.startsWith('&')).map((r) => r.target)].some(env)
}

/**
 * 1.87.0: the command line with each .env file a reader reads (an operand, `< .env`) put onto its masked copy, and
 * `--exclude` (grep -r) or `--iglob '!…'` (rg) of .env files added to a recursive search of a folder that has one.
 * Null when nothing changes. Only .env files that are regular files now, inside the run's folders, are masked: any
 * other (missing, a folder, outside) keeps the policy's rule. What the line reads is decided by judging it again.
 */
export function maskEnvReads(segments: ShellSegment[], operators: string[], worktree: string, roots: string[], maskDir: string, pinned: readonly PinnedTokenSaver[] = []): { line: string; masks: { from: string; to: string }[] } | null {
  if (operators.length !== segments.length - 1) return null
  const masks: { from: string; to: string }[] = []
  let changed = false
  const copyOf = (w: string): string | null => {
    if (isDynamic(w) || w.includes('0yodaspecial')) return null
    const real = canon(w, worktree)
    if (!inside(real, roots) || !isEnvFileName(basename(real)) || !regularFile(real)) return null
    const to = maskedCopyPath(maskDir, real)
    if (!masks.some((m) => m.from === real)) masks.push({ from: real, to })
    return to
  }
  const next = segments.map((seg) => {
    const { argv } = unwrapCommand(seg.argv, pinned)
    const lead = seg.argv.length - argv.length
    const name = argv[0] ?? ''
    if (!MASK_READERS.has(name) || JSON.stringify(seg.argv.slice(lead)) !== JSON.stringify(argv)) return seg
    const words = [...argv]
    const values = [...(MASK_VALUES[name] ?? []), ...Object.keys((Object.hasOwn(SPECS, name) ? SPECS[name]!.values : undefined) ?? {})]
    const first = MASK_FIRST[name]
    let firstOpen = !!first && !argv.some((a) => first.some((o) => a === o || a.startsWith(`${o}=`) || (o.length === 2 && a.startsWith(o) && !a.startsWith('--'))))
    let options = true
    let recursive = name === 'rg'
    const operands: number[] = []
    for (let i = 1; i < words.length; i++) {
      const a = words[i]!
      if (options && a === '--') {
        options = false
        continue
      }
      if (options && a.startsWith('-') && a !== '-') {
        if (/^-[A-Za-z]*[rR]/.test(a) && !a.startsWith('--') && name !== 'rg' && name !== 'sort' && name !== 'tail') recursive = true
        if (a === '--recursive') recursive = true
        if (values.includes(a)) i++
        continue
      }
      if (firstOpen) {
        firstOpen = false
        continue
      }
      operands.push(i)
      const to = copyOf(a)
      if (to) {
        words[i] = to
        changed = true
      }
    }
    if (recursive && ['grep', 'egrep', 'fgrep', 'rg'].includes(name)) {
      const dirs = operands.length ? operands.map((i) => argv[i]!) : ['.']
      const reaches = dirs.some((d) => {
        if (isDynamic(d)) return true
        const real = canon(d, worktree)
        try {
          return lstatSync(real).isDirectory() && envFileUnder(real)
        } catch {
          return false
        }
      })
      if (reaches) {
        words.splice(1, 0, ...(name === 'rg' ? ['--iglob', '!.env', '--iglob', '!.env.*'] : ['--exclude=.[eE][nN][vV]', '--exclude=.[eE][nN][vV].*']))
        changed = true
      }
    }
    const redirects = seg.redirects.map((r) => {
      const to = r.op === '<' ? copyOf(r.target) : null
      if (!to) return r
      changed = true
      return { ...r, target: to }
    })
    return { ...seg, argv: [...seg.argv.slice(0, lead), ...words], redirects }
  })
  if (!changed) return null
  return { line: unmaskSpecials(renderCommandLine(next, operators)), masks }
}

/** L1: the glob a Grep through a folder holding a .env file gets (rg: everything but .env files, any case). */
export const ENV_GLOB_OUT = '!{.[eE][nN][vV],.[eE][nN][vV].*}'

/** B2: the names a .env file goes by, as a file-name glob is tested against them. */
const ENV_NAMES = ['.env', '.env.local', '.env.production', '.ENV', '.env.x']

/**
 * B2: whether a file-name glob (`*.java`, `.env*`, `src/**`) could match a .env file, by its last part; case is
 * ignored (rg's --iglob, a case-insensitive file system). A form it does not read counts as one that could.
 */
export function globCouldMatchEnv(glob: string): boolean {
  let g = glob
  if (g.startsWith('!')) return false
  g = g.slice(g.lastIndexOf('/') + 1)
  if (!g || g.includes('**')) return true
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '\\') re += (g[++i] ?? '').replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
    else if (c === '[') {
      const end = g.indexOf(']', i + 2)
      if (end < 0) return true
      let cls = g.slice(i + 1, end)
      if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
      re += `[${cls.replace(/\\/g, '\\\\')}]`
      i = end
    } else if (c === '{') {
      const end = g.indexOf('}', i)
      if (end < 0) return true
      re += `(${g.slice(i + 1, end).split(',').map((x) => x.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replaceAll('\\*', '.*').replaceAll('\\?', '.')).join('|')})`
      i = end
    } else re += c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
  }
  let rx: RegExp
  try {
    rx = new RegExp(`^${re}$`, 'i')
  } catch {
    return true
  }
  return ENV_NAMES.some((n) => rx.test(n))
}

/** B2: the include or glob option of a grep or rg that could name a .env file (as written), or null. */
function envInclude(name: string, args: string[]): string | null {
  const rg = name === 'rg'
  const long = rg ? ['--glob', '--iglob'] : ['--include']
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') break
    if (rg && (a === '--type-add' || a.startsWith('--type-add='))) return a
    if (rg && (a === '-t' || a === '--type' || a.startsWith('--type=') || /^-t./.test(a))) {
      const v = a === '-t' || a === '--type' ? args[i + 1] ?? '' : a.startsWith('--type=') ? a.slice(7) : a.slice(2)
      if (/env/i.test(v) || isDynamic(v)) return `${a} ${v}`.trim()
      continue
    }
    let v: string | null = null
    for (const l of long) {
      if (a === l) v = args[i + 1] ?? ''
      else if (a.startsWith(`${l}=`)) v = a.slice(l.length + 1)
    }
    if (rg && v === null) {
      if (a === '-g') v = args[i + 1] ?? ''
      else if (/^-g./.test(a)) v = a.slice(2)
    }
    if (v !== null && (isDynamic(v) || globCouldMatchEnv(v))) return `${a}${a.includes('=') || /^-g./.test(a) ? '' : ` ${v}`}`
  }
  return null
}

/** Shell words that start a construct: a command line with one is read as a program (readScript). */
const SHELL_WORDS = new Set(['for', 'while', 'until', 'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'case', 'esac', 'function', 'select'])

/** A word for a message, its unknown parts shown as `$…`. */
const shownWord = (w: string) => w.replaceAll(DYN_QUOTED, '$…').replaceAll(DYN_UNQUOTED, '$…').slice(0, 80)

/**
 * 1.82.0: the command line with the chosen commands put into the runner's sandbox (`yoda-check run <command>`), their
 * wrappers off, written back as read; null unless it reads back as the same commands and operators.
 */
export function sandboxed(segments: ShellSegment[], operators: string[], which: Set<number>, pinned: readonly PinnedTokenSaver[] = []): string | null {
  const out = sandboxedText(segments, operators, which, pinned)
  if (out === null) return null
  // The special parameters' markers are put back (`"$?"`), and the line must read back the same.
  const line = unmaskSpecials(out)
  const again = readCommand(maskSpecials(line))
  const next = segments.map((seg, n) => (which.has(n) ? { ...seg, assigns: [], argv: ['yoda-check', 'run', ...seg.assigns, ...unwrapCommand(seg.argv, pinned).argv] } : seg))
  if (!again.ok || JSON.stringify(again.segments) !== JSON.stringify(next) || JSON.stringify(again.operators) !== JSON.stringify(operators)) return null
  return line
}

/**
 * 1.82.0: `$?`, `$#` and `$$` always expand to a number (never empty, never split, never an option or a path out of
 * the worktree), so readCommand reads each as a marker word (`0yodaspecialq0`) and the policy judges it as text. The
 * markers go back when the line is written again (`unmaskSpecials`). In single quotes, or escaped, they stay text. A
 * line that already has a marker's text is not masked (it is then refused like any other $).
 */
const SPECIAL_MARK: Record<string, string> = { '?': 'q', '#': 'n', $: 'p' }
const isSpecialWord = (x: string) => {
  const m = specialWordAt().exec(x)
  return !!m && m[0] === x
}
/** The marker words, written by the agent itself: not a number (re-review 2, R3). */
const MARKER_TEXT = /0yodaspecial/
export function maskSpecials(line: string): string {
  if (/0yodaspecial/.test(line)) return line
  let out = ''
  let dq = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === '\\') {
      out += c + (line[i + 1] ?? '')
      i++
    } else if (c === "'" && !dq) {
      const end = line.indexOf("'", i + 1)
      if (end < 0) return out + line.slice(i)
      out += line.slice(i, end + 1)
      i = end
    } else if (c === '"') {
      dq = !dq
      out += c
    } else if (c === '$' && line[i + 1] !== undefined && SPECIAL_MARK[line[i + 1]!]) {
      out += specialWord(SPECIAL_MARK[line[i + 1]!]!)
      i++
    } else out += c
  }
  return out
}

/** The markers written back as the parameters: `"$?"` outside single quotes, `'"$?"'` inside them. */
export function unmaskSpecials(line: string): string {
  const back: Record<string, string> = { q: '?', n: '#', p: '$' }
  let out = ''
  let sq = false
  let dq = false
  const marker = specialWordAt()
  for (let i = 0; i < line.length; i++) {
    const m = marker.exec(line.slice(i))
    if (m) {
      const p = `$${back[m[1]!]}`
      out += sq ? `'"${p}"'` : dq ? p : `"${p}"`
      i += m[0].length - 1
      continue
    }
    const c = line[i]!
    if (c === '\\' && !sq) {
      out += c + (line[i + 1] ?? '')
      i++
      continue
    }
    if (c === "'" && !dq) sq = !sq
    else if (c === '"' && !sq) dq = !dq
    out += c
  }
  return out
}

/** A redirect's file in one of the run's output folders (links followed), not git's, Claude Code's or a secret. */
function outputFile(target: string, worktree: string, outputs: string[]): boolean {
  if (!outputs.length || isDynamic(target) || target.includes('0yodaspecial')) return false
  const parts = target.toLowerCase().split('/')
  if (parts.includes('.git') || parts.includes('.claude')) return false
  const real = canon(target, worktree)
  return inside(real, outputs) && !outputs.includes(real) && !secretPath(target) && !secretPath(real)
}

function sandboxedText(segments: ShellSegment[], operators: string[], which: Set<number>, pinned: readonly PinnedTokenSaver[]): string | null {
  if (operators.length !== segments.length - 1) return null
  // (A segment's variables go in as words: yoda-check run sets them for the command in the sandbox.)
  const next = segments.map((seg, n) => (which.has(n) ? { ...seg, assigns: [], argv: ['yoda-check', 'run', ...seg.assigns, ...unwrapCommand(seg.argv, pinned).argv] } : seg))
  return renderCommandLine(next, operators)
}

/**
 * Security re-review 3, S2: the words of an escalated command that name a place outside the run's folders once the
 * worktree's links are followed: an operand, the value of `--opt=` or `key=`, an attached short option's value
 * (`-t/abs`), a redirect's target. Core reads the words as written and cannot see that `out/evil` goes through a link
 * out of the worktree (`mv x out/evil`); the runner tells it, and a person decides.
 */
export function outsideWords(segments: ShellSegment[], worktree: string, roots: string[], pinned: readonly PinnedTokenSaver[] = []): string[] {
  const out = new Set<string>()
  for (const seg of segments) {
    const words = [...unwrapCommand(seg.argv, pinned).argv.slice(1), ...seg.redirects.filter((r) => !r.target.startsWith('&')).map((r) => r.target)]
    for (const w of words) {
      const values = [w, w.replace(/^(--?[A-Za-z][\w-]*=|[A-Za-z_]+=)/, '')]
      const short = /^-[A-Za-z]+([^A-Za-z].*)$/.exec(w)
      if (short) values.push(short[1]!.replace(/^=/, ''))
      for (const v of values) {
        if (!v || v === '-' || v === '/dev/null' || v.startsWith('-')) continue
        if (!inside(canon(v, worktree), roots)) out.add(w.slice(0, 500))
      }
      if (out.size >= 20) return [...out]
    }
  }
  return [...out]
}

/**
 * 1.82.0: a variable set before a command that changes what runs or where it looks (PATH, the loader's, NODE_OPTIONS,
 * HOME, git's, the package managers' config), the network (proxies) or credentials (tokens, keys, cloud CLIs).
 */
export function riskyEnv(name: string): boolean {
  return (
    controlsShell(name) ||
    /^(GIT_|NPM_CONFIG_|YARN_|PNPM_|COREPACK_|BUN_|AWS_|AZURE_|GOOGLE_|GCLOUD_|CLOUDSDK_|CLAUDE|ANTHROPIC|DOCKER_|KUBE|SSH_|GPG_|GNUPG|SSL_|NODE_|JAVA_|MAVEN_|GRADLE_|LD_|DYLD_)/i.test(name) ||
    /(PROXY|TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|AUTH|_KEY$|REGISTRY|CERT)/i.test(name)
  )
}

function judgeSegment(seg: ShellSegment & { globbed?: number[] }, worktree: string, roots: string[], linksOut = false, pinned: readonly PinnedTokenSaver[] = [], sandbox = false, outputs: string[] = [], broker?: SupervisorScope['gitBroker']): Verdict {
  const { argv, absolute } = unwrapCommand(seg.argv, pinned)
  const name = argv[0] ?? ''
  const base = name.slice(name.lastIndexOf('/') + 1)
  // Redirections: only to /dev/null or between streams. A file, read or written, goes to supervision.
  for (const r of seg.redirects) {
    if (isDynamic(r.target)) return asked(`it redirects to or from a place the runner's policy cannot know (${shownWord(r.target)})`)
    if (r.target.startsWith('&') || r.target === '/dev/null') continue
    if (outputFile(r.target, worktree, outputs)) continue
    // 1.87.0: reading a file in (`< file`) is a read like any other: inside the run's folders, not a credential file.
    if (r.op === '<' && !checkPath(r.target, worktree, roots)) continue
    return asked(`it redirects ${r.op.includes('<') ? 'from' : 'to'} a file (${r.op}${r.target})`)
  }
  if (!argv.length) return asked('it only sets variables')
  if (isDynamic(name)) return asked(`it runs a command the runner's policy cannot know (${shownWord(name)})`)
  // Security re-review of PR #169, N2: the shell may order a glob's matches differently from the runner, so a match
  // may fill only a file operand: never the command, a wrapper's word, a test's word, or the script or pattern of a
  // program that reads one (sed, awk, grep, find, …).
  const globbed = new Set((seg.globbed ?? []).map((n) => n - (seg.argv.length - argv.length)))
  if (globbed.size) {
    const g = globMisplaced(name, argv, globbed)
    if (g) return asked(g)
  }
  if (base === 'git' && absolute) return refused(`run git by name (\`git ${argv.slice(1, 3).join(' ')}\`), not as ${name}: the runner's git, first on the PATH, keeps git inside the worktree`)
  if (seg.assigns.length) {
    // 1.82.0: plain variables before a command the sandbox runs go with it (`GLOB=… pnpm run codegen`); one that
    // changes what runs, where it looks, the network or credentials, or a value nobody can know, is a person's call.
    const risky = seg.assigns.find((a) => isDynamic(a) || riskyEnv(a.slice(0, a.indexOf('='))))
    if (risky) return asked(`it sets ${risky.slice(0, risky.indexOf('=')) || shownWord(risky)} for the command`)
    const v = judgeSegment({ ...seg, assigns: [] }, worktree, roots, linksOut, pinned, sandbox, outputs, broker)
    return v.verdict === 'sandbox' ? v : asked('it sets environment variables for the command')
  }
  const args = argv.slice(1)
  // A program named by a path (`./mvnw`, `bin/cat`, `/bin/ls`) is not the command of that name. 1.82.0: one in the
  // worktree (the repository's own wrapper or script) runs in the runner's sandbox.
  if (name.includes('/')) return sandbox && inSandbox(argv, worktree, roots) ? { verdict: 'sandbox', why: `${name} runs the repository's code` } : asked(`it runs a program by its path (${name})`)
  // 1.81.0: an rtk that is not the runner's pinned one, or one of rtk's own commands (`rtk run`, `rtk err`, …).
  if (isTokenSaverName(name)) return asked(`${name} ${argv[1] ?? ''} is not a command the runner's policy decides: run the command itself (\`git status\`), the runner shortens its output`)
  if (name === 'cd' || name === 'pushd' || name === 'popd') return asked(`${name} moves the shell, and the runner's policy reads every path from the worktree: name paths from the worktree instead`)
  if (name === 'git') return judgeGit(args, worktree, roots, linksOut, broker)
  // Security review of PR #163, B3: `printf -v NAME` sets a variable (PATH, HOME, one the policy already judged)
  // without the reader seeing it. printf is allowed only when its first word is its format (or `--`).
  if (name === 'printf' && args.length && (isDynamic(args[0]!) || (args[0]!.startsWith('-') && args[0] !== '--'))) return asked('printf with an option (printf -v sets a variable)')
  // They only print their words (or nothing): any value, known or not.
  if (['echo', 'printf', 'true', 'false', 'pwd', ':'].includes(name)) return allowed(`${name} prints its words`)
  // 1.82.0: a loop's own commands, a wait, and what a tool is and where (a version, `command -v`, `type`, the machine).
  if ((name === 'break' || name === 'continue') && args.length <= 1 && args.every((a) => /^\d+$/.test(a))) return allowed(`${name} ends a loop's round`)
  if (name === 'sleep' && args.length >= 1 && args.length <= 4 && args.every((a) => /^\d+(\.\d+)?[smhd]?$/.test(a))) return allowed('sleep waits')
  if (VERSION_PROBES[name] && args.length === 1 && VERSION_PROBES[name]!.includes(args[0]!)) {
    const pinning = versionFilesIn(worktree)
    if (!pinning) return allowed(`${name} ${args[0]} prints its version`)
    return sandbox ? { verdict: 'sandbox', why: `the worktree's ${pinning} picks which ${name} runs` } : asked(`the worktree's ${pinning} picks which ${name} runs (a version manager's shim)`)
  }
  if (name === 'command' && /^-[vV]+$/.test(args[0] ?? '') && args.length > 1 && args.slice(1).every(plainName)) return allowed('command -v says where a command is')
  if (name === 'type' && args.length && args.every((a) => /^-[atpP]+$/.test(a) || plainName(a)) && args.some(plainName)) return allowed('type says what a command is')
  if (name === 'uname' && args.every((a) => /^-[asrmnpvoi]+$/.test(a) || /^--(all|kernel-name|kernel-release|machine|nodename|processor|operating-system)$/.test(a))) return allowed('uname prints the machine')
  if ((name === 'arch' || name === 'nproc' || name === 'sw_vers') && (!args.length || (name === 'sw_vers' && args.length === 1 && /^--?(productName|productVersion|buildVersion)$/.test(args[0]!)))) return allowed(`${name} prints the machine`)
  if (name === 'yoda-check') {
    if (args.length <= 1 && args.every((a) => /^[a-z][a-z0-9-]*$/.test(a))) return allowed('the runner\'s sandboxed checks')
    // 1.82.0: any command in the sandbox (no network, only the worktree mounted): what `yoda-check test` runs already.
    // Security re-review 2 of PR #170, V2: the sandbox mounts git's own folders; with a .env file git tracks or once
    // tracked, git there could print it from the history (`git show HEAD:.env`), as on this machine: a person.
    if (args[0] === 'run' && args.slice(1).some((a) => /(^|[\s/;&|(`'"])git($|[\s;&|)`'"])/.test(a))) {
      const why = gitEnvAnywhere(worktree)
      if (why) return asked(`yoda-check run with git: ${why}`)
    }
    if (args[0] === 'run' && args.length > 1 && sandbox && !args.some(isDynamic)) return allowed('yoda-check run runs it in the runner\'s sandbox')
    return asked(sandbox ? 'yoda-check takes one check name, or run and a command' : 'yoda-check takes one check name')
  }
  // 1.84.1: the shell's tests (`[ -s f ]`, `[[ … ]]`, `test`) only look at files and compare words.
  if (name === '[' || name === '[[' || name === 'test') return judgeTest(name, args, worktree, roots)
  if (name === 'sed') return judgeSed(args, worktree, roots, new Set([...globbed].map((n) => n - 1)))
  if (name === 'rm') return judgeRm(args, worktree, outputs, linksOut, new Set([...globbed].map((n) => n - 1)))
  if (name === 'awk') return judgeAwk(args, worktree, roots, new Set([...globbed].map((n) => n - 1)))
  if (name === 'find') return judgeFind(args, worktree, roots)
  // An unquoted value the script computes: the shell splits and globs it into words nobody can know.
  const split = args.find((a) => a.includes(DYN_UNQUOTED))
  if (split) return asked(`${name} gets ${shownWord(split)} unquoted: the shell splits it into words the runner's policy cannot know (quote it: "$x")`)
  // Security review of PR #170, B2: GNU grep's `--include=.env` (and rg's `-g`) beats the excludes the mask puts in
  // front: a search that names files which could be .env files is a person's call.
  if (['grep', 'egrep', 'fgrep', 'rg', 'ugrep'].includes(name)) {
    const inc = envInclude(name, args)
    if (inc) return asked(`${name} ${inc}: it could search .env files, whose values are never shown`)
  }
  const spec = Object.hasOwn(SPECS, name) ? SPECS[name] : undefined
  if (spec) return judgeSpec(name, spec, args, worktree, roots)
  if (sandbox && inSandbox(argv, worktree, roots)) return { verdict: 'sandbox', why: `${name} runs the repository's code or build` }
  return asked(`${name} is not a command the runner's policy decides`)
}

/**
 * Parts of a path the agent never removes or edits in place by shell: git's, Claude Code's and the hooks' own.
 * Security review of PR #188 (L4): and the hook managers' and git's other files (removing one adds no code, but the
 * agent has no reason to remove them by shell: a person sees it).
 */
const OWN_PARTS = ['.git', '.claude', '.husky', '.githooks', '.mcp.json', '.gitmodules', '.gitattributes', 'lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.pre-commit-config.yaml']

/**
 * 1.95.2: `rm` of files, what the Edit and Write tools already do: change the worktree's files (and the run's output
 * folders'). Live (T-HIS round fa6433f3), `rm pom-yoda-local.xml` (a scratch file the agent made) waited for a person.
 * Only plain removes: `-f` and `-v`; a recursive remove, a folder (`-d`, or a path that is one), an option it does not
 * know, a value nobody knows, git's, Claude Code's, a hook's or a credential file go to supervision as before, and so
 * does any rm while the worktree holds links out of the run's folders (a parallel git call could put one in place).
 * Security re-review of PR #188 (N1): no `..` and no link on the way, the file itself included (each part looked at on
 * disk below the worktree or output folder the path is written in).
 */
function judgeRm(args: string[], worktree: string, outputs: string[], linksOut: boolean, globbed: Set<number> = new Set()): Verdict {
  if (linksOut) return asked("rm in a worktree that holds links out of the run's folders")
  const files: string[] = []
  let options = true
  for (const [i, a] of args.entries()) {
    // Security re-review of PR #169, N2: a glob's match is a file operand, never an option.
    if (globbed.has(i) && a.startsWith('-')) return asked(`rm ${shownWord(a)}: a glob's match that reads as an option`)
    if (options && a === '--') {
      options = false
      continue
    }
    if (options && a.startsWith('-') && a !== '-' && !globbed.has(i)) {
      if (/^-[fv]+$/.test(a) || a === '--force' || a === '--verbose') continue
      return asked(`rm ${a}: only removing files (rm, rm -f) runs without a person, not a folder or a recursive remove`)
    }
    files.push(a)
  }
  if (!files.length) return asked('rm without a file')
  const where = [canon(worktree), ...outputs]
  for (const o of files) {
    if (isDynamic(o)) return asked(`rm of a file the runner's policy cannot know (${shownWord(o)})`)
    const name = basename(o)
    if (!name || name === '.' || name === '..' || o.endsWith('/') || o === '-') return asked(`rm ${o}: not a file`)
    // Security re-review of PR #188 (N1): the kernel follows a link before it takes the `..` after it, so a path is
    // never folded here: an operand with a `..` part is a person's call (the agent never needs one), and every part
    // below the root is looked at on disk, a link anywhere (the file itself included) a person's call too. The root
    // is found by the path as written (the worktree or an output folder, as given or resolved).
    if (o.split('/').includes('..')) return asked(`rm ${o}: a path with ..`)
    const written = isAbsolute(o) ? o : `${worktree}/${o}`
    const under = [worktree, ...where, ...outputs].map((r) => r.replace(/\/+$/, '')).find((r) => written.startsWith(`${r}/`))
    if (!under) return asked(`rm ${o}: outside the worktree and the run's output folders`)
    const parts = written.slice(under.length + 1).split('/').filter((x) => x && x !== '.')
    if (!parts.length) return asked(`rm ${o}: not a file`)
    const base = canon(under)
    const root = where.find((r) => base === r || inside(base, [r]))
    if (!root) return asked(`rm ${o}: outside the worktree and the run's output folders`)
    let real = base
    for (const [n, part] of parts.entries()) {
      real = join(real, part)
      let st
      try {
        st = lstatSync(real)
      } catch {
        // Not there: rm says so, nothing is removed (a missing folder on the way: nothing below it either).
        break
      }
      if (st.isSymbolicLink()) return asked(`rm ${o}: a path through a link`)
      if (n === parts.length - 1 && st.isDirectory()) return asked(`rm ${o}: a folder`)
    }
    real = join(base, ...parts)
    if (!inside(real, [root]) || real === root) return asked(`rm ${o}: outside the worktree and the run's output folders`)
    const names = [...o.toLowerCase().split('/'), ...relative(root, real).toLowerCase().split('/')]
    if (names.some((x) => OWN_PARTS.includes(x)) || secretPath(o) || secretPath(real)) return asked(`rm ${o}: git's, Claude Code's, a hook's or a credential file`)
  }
  return allowed('rm removes files in the worktree')
}

/**
 * 1.84.1: a background wait that reads only files in Claude Code's folder of the run's background tasks
 * (`agentTaskDirs`): its commands only wait, print, test or read, each file it names is in that folder (links
 * followed), and grep's pattern is the only other word. Nothing it reads is in the worktree, so no link brought in later
 * reaches it.
 */
function readsOnlyTaskOutput(segments: ShellSegment[], taskDirs: string[], worktree: string, pinned: readonly PinnedTokenSaver[]): boolean {
  if (!taskDirs.length) return false
  const inTasks = (w: string) => !isDynamic(w) && w.startsWith('/') && inside(canon(w, worktree), taskDirs)
  for (const seg of segments) {
    if (seg.assigns.length || seg.redirects.some((r) => !r.target.startsWith('&') && r.target !== '/dev/null')) return false
    const [name = '', ...args] = unwrapCommand(seg.argv, pinned).argv
    if (['sleep', 'wait', 'true', 'false', ':', 'echo'].includes(name)) continue
    if (!['grep', 'cat', 'tail', 'head', 'wc', 'test', '[', '[['].includes(name)) return false
    // Security review of PR #169, S4: grep's pattern only as its first plain word: with `-e…`, `--regexp=…` or
    // `-f…` (or any long option) that word would be a file, read later.
    if (name === 'grep' && args.some((a) => a.startsWith('--') || /^-[^-]*[ef]/.test(a))) return false
    let patternSeen = name !== 'grep'
    for (const a of args) {
      if (a.startsWith('-') && a !== '-') continue
      if ((name === '[' && a === ']') || (name === '[[' && a === ']]') || a === '!') continue
      if (!patternSeen) {
        patternSeen = true
        continue
      }
      if (!inTasks(a)) return false
    }
  }
  return true
}

/** The file tests of `test`, `[` and `[[`: the word after one names a file (looked at, never read or run). */
const TEST_ARITH = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge'])
const TEST_FILE_OPS = new Set(['-a', '-b', '-c', '-d', '-e', '-f', '-g', '-h', '-k', '-p', '-r', '-s', '-u', '-w', '-x', '-G', '-L', '-N', '-O', '-S'])

/**
 * 1.84.1: `test`, `[ … ]` and `[[ … ]]`: true or false from files and words, nothing run or written. A file a test
 * looks at is judged as a path (inside the run's read roots, links followed); `-nt`, `-ot` and `-ef` take two.
 * `-t` (a terminal) and `-v` (a variable) are left out of the file tests.
 */
function judgeTest(name: string, args: string[], worktree: string, roots: string[]): Verdict {
  const end = name === '[' ? ']' : name === '[[' ? ']]' : null
  if (end && args[args.length - 1] !== end) return asked(`${name} without its ${end}`)
  const words = end ? args.slice(0, -1) : args
  if (words.length > 40) return asked(`${name} with too many words`)
  // Security re-review of PR #169, N1: `[` and `test` pick their operators after expansion, so a value nobody knows
  // (`"$x"`, `$(…)`, `"$1"`, `-"$x"`) can be `-v` or `-eq` and run `a[$(…)]` as arithmetic. Every word is a plain
  // literal, except the one word after `-n` or `-z` (in `[[`, or as the whole of a two-word `[`/`test`).
  for (let i = 0; i < words.length; i++) {
    if (!isDynamic(words[i]!)) continue
    // Re-review 2, R1: and only a quoted one (`"$x"`, `"$(…)"`): an unquoted value is split into more test words
    // (`[ -n $(cat f) ]` with `x -a -v a[$(…)]` in f).
    const unary = i > 0 && (words[i - 1] === '-n' || words[i - 1] === '-z') && (name === '[[' || (words.length === 2 && i === 1)) && !words[i]!.includes(DYN_UNQUOTED)
    if (!unary) return asked(`${name} with ${shownWord(words[i]!)}: a value the runner's policy cannot know may be read as the test's operator`)
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    // Security review of PR #169, S1: bash reads the operands of the arithmetic tests (and `-v`'s name) as arithmetic,
    // where an array subscript runs a command (`[[ 1 -eq 'a[$(id)]' ]]`): those take plain integers only, `-v` and
    // `=~` are a person's call (and `-t`, `-R`, `<`, `>`).
    if (TEST_ARITH.has(w)) {
      // R3: `$?`, `$#`, `$$` and `$!` (their marker words) are numbers too.
      const ok = (x: string | undefined) => x !== undefined && (/^-?\d{1,18}$/.test(x) || isSpecialWord(x))
      if (!ok(words[i - 1]) || !ok(words[i + 1])) return asked(`${name} ${w} compares numbers: only plain integers run without a person (bash evaluates its operands as arithmetic)`)
      continue
    }
    if (['-v', '-t', '-R', '=~', '<', '>'].includes(w)) return asked(`${name} ${w} is not a test the runner's policy decides`)
    const file = (TEST_FILE_OPS.has(w) && i + 1 < words.length) || ((w === '-nt' || w === '-ot' || w === '-ef') && i > 0)
    if (!file) continue
    const paths = w.startsWith('-n') || w.startsWith('-o') || w === '-ef' ? [words[i - 1]!, words[i + 1] ?? ''] : [words[i + 1]!]
    for (const p of paths) {
      const bad = checkPath(p, worktree, roots)
      if (bad) return bad
    }
  }
  return allowed(`${name} tests files and words`)
}

/** A command name, as written by name (no path, option or unknown value). */
const plainName = (a: string) => /^[A-Za-z0-9_.+-]+$/.test(a) && !a.startsWith('-')

/**
 * 1.82.0: the version flags of tools that print their version without reading the worktree (no project config, no
 * wrapper of the repository's). mvn, gradle, yarn, cargo, rustc, go and dotnet read the worktree's files (`.mvn/
 * jvm.config`, `.yarnrc.yml`'s yarnPath, `rust-toolchain.toml`, go.mod's toolchain, global.json): they run in the
 * sandbox instead.
 */
/**
 * Security review of PR #163, M3: not every `--version` only prints a version. A package manager can switch itself to
 * the version a worktree file names and download it (pnpm's `packageManager`, corepack, Volta), so npm, npx, pnpm,
 * yarn, bun and corepack are not here: their version runs in the sandbox (`inSandbox`) or goes to supervision. A
 * version manager's shim (asdf, mise, pyenv, Volta) picks the binary from worktree files too, and asdf and mise take a
 * path: with such a file in the worktree (`versionFilesIn`), no probe is allowed on this machine.
 */
/** Files in the worktree's root by which a version manager (asdf, mise, pyenv, nodenv, rbenv, Volta, …) picks a binary. */
const VERSION_FILES = ['.tool-versions', '.mise.toml', 'mise.toml', '.mise.local.toml', '.config/mise.toml', '.rtx.toml', '.python-version', '.node-version', '.nvmrc', '.ruby-version', '.java-version', '.sdkmanrc', '.perl-version', '.php-version']

/** The first version manager's file in the worktree's root (a `volta` key in package.json counts), or null. */
function versionFilesIn(worktree: string): string | null {
  for (const f of VERSION_FILES) {
    try {
      lstatSync(join(worktree, f))
      return f
    } catch {
      // not there
    }
  }
  try {
    if (/"volta"\s*:/.test(readFileSync(join(worktree, 'package.json'), 'utf8'))) return 'package.json (volta)'
  } catch {
    // none
  }
  return null
}

const VERSION_PROBES: Record<string, string[]> = {
  node: ['--version', '-v'],
  java: ['--version', '-version'],
  javac: ['--version', '-version'],
  python: ['--version', '-V'],
  python3: ['--version', '-V'],
  pip: ['--version', '-V'],
  pip3: ['--version', '-V'],
  ruby: ['--version'],
  perl: ['--version', '-v'],
  php: ['--version', '-v'],
  gcc: ['--version'],
  clang: ['--version'],
  make: ['--version'],
  cmake: ['--version'],
  jq: ['--version'],
  bash: ['--version'],
  docker: ['--version', '-v'],
  podman: ['--version', '-v'],
  rg: ['--version', '-V'],
  sed: ['--version'],
  grep: ['--version', '-V'],
}

/**
 * Programs that build, test or run the repository's code: the agent wrote that code, so on this machine they are a
 * person's call. In the runner's sandbox (no network, only the worktree mounted, its own home) they are what
 * `yoda-check test` runs already. Installs and publishing stay as designed (`yoda-check install`; a person).
 */
const SANDBOX_TOOLS = new Set([
  'mvn', 'mvnw', 'gradle', 'gradlew', 'ant', 'sbt', 'lein', 'bazel', 'make', 'gmake', 'cmake', 'ninja', 'just', 'rake',
  'npm', 'pnpm', 'yarn', 'bun', 'deno', 'npx', 'pnpx', 'bunx', 'node', 'tsc', 'tsx', 'ts-node', 'jest', 'vitest', 'mocha', 'karma', 'playwright', 'cypress',
  'eslint', 'prettier', 'biome', 'oxlint', 'stylelint', 'nuxi', 'nuxt', 'vue-tsc', 'webpack', 'vite', 'rollup', 'esbuild', 'babel', 'swc', 'turbo', 'nx', 'lerna', 'gulp', 'grunt',
  'python', 'python3', 'pytest', 'tox', 'nox', 'ruff', 'black', 'isort', 'flake8', 'mypy', 'pylint',
  'go', 'cargo', 'rustc', 'java', 'javac', 'kotlinc', 'groovy', 'scala', 'dotnet', 'swift', 'ruby', 'perl', 'php', 'rubocop', 'gcc', 'clang', 'cc', 'c++',
  'sh', 'bash', 'timeout',
])
/**
 * 1.87.0: an install of exactly the lockfile's dependencies, nothing named, no script or registry of its own:
 * `pnpm install|i`, `npm ci`, `yarn install` with `--frozen-lockfile` or `--immutable` (or a bare `yarn`), `bun install
 * --frozen-lockfile`, with flags that only say how (offline, quiet, no audit).
 */
const INSTALL_FLAGS = new Set(['--frozen-lockfile', '--immutable', '--offline', '--prefer-offline', '--silent', '--quiet', '-s', '--no-audit', '--no-fund', '--non-interactive', '--no-progress', '--reporter=silent', '--reporter=append-only', '--reporter=ndjson', '--loglevel=error', '--loglevel=warn', '--prefer-frozen-lockfile'])
export function bareInstall(argv: string[]): boolean {
  const [pm, sub, ...rest] = argv
  const flags = sub !== undefined && sub.startsWith('-') ? [sub, ...rest] : rest
  if (!flags.every((f) => INSTALL_FLAGS.has(f))) return false
  const frozen = flags.includes('--frozen-lockfile') || flags.includes('--immutable')
  if (pm === 'pnpm') return sub === 'install' || sub === 'i'
  if (pm === 'npm') return sub === 'ci'
  if (pm === 'yarn') return (sub === 'install' || sub === undefined || sub.startsWith('-')) && frozen
  if (pm === 'bun') return sub === 'install' && frozen
  return false
}

/** A package manager's own commands that install, publish or change settings (not a script of the repository). */
const PM_OWN = /^(install|i|ci|add|update|upgrade|up|remove|rm|uninstall|un|unlink|link|ln|publish|unpublish|login|logout|adduser|token|deploy|release|version|config|set|get|owner|access|team|dist-tag|star|profile|org|hook|whoami|init|create|self-update|setup|env|store|cache|audit|outdated|view|info|search|fund|doctor|ping|pack|prune|dedupe|rebuild|import|patch|patch-commit|server|dlx|x|global|bin|root|prefix)$/
const PUBLISH_WORD = /^(deploy|release|publish|upload|login|logout|adduser|token|uploadArchives)$|^(release|deploy|publish|nexus|sonatype)[:-]|:(deploy|release|publish)$/

/**
 * 1.82.0: may this command run in the runner's sandbox (`yoda-check run`)? A build, test or script of the repository:
 * a program by its path inside the run's folders, or a tool of SANDBOX_TOOLS that does not install or publish.
 */
function inSandbox(argv: string[], worktree: string, roots: string[]): boolean {
  if (argv.some(isDynamic)) return false
  const name = argv[0] ?? ''
  const base = name.slice(name.lastIndexOf('/') + 1)
  const args = argv.slice(1)
  if (name.includes('/')) return checkPath(name, worktree, roots) === null && !args.some((a) => PUBLISH_WORD.test(a))
  if (!SANDBOX_TOOLS.has(base)) return false
  if (base === 'timeout') {
    let i = 0
    while (i < args.length && args[i]!.startsWith('-')) i++
    return /^\d+(\.\d+)?[smhd]?$/.test(args[i] ?? '') && args.length > i + 1 && inSandbox(args.slice(i + 1), worktree, roots)
  }
  if (base === 'sh' || base === 'bash') return !!args[0] && !args[0].startsWith('-') && checkPath(args[0], worktree, roots) === null
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(base)) {
    const sub = args.find((a) => !a.startsWith('-'))
    return sub ? !PM_OWN.test(sub) : args.length === 1 && /^(--version|-v)$/.test(args[0]!)
  }
  if (['npx', 'pnpx', 'bunx'].includes(base)) return args.length > 0 && !args.some((a) => /^(-p|--package)(=|$)/.test(a))
  return !args.some((a) => PUBLISH_WORD.test(a))
}

// --- git ---------------------------------------------------------------------------------------------------------

/** Never, whoever asks: pushing, the remote, git's config, credentials, rewriting refs. The runner pushes itself. */
const GIT_NEVER = new Set(['push', 'remote', 'config', 'credential', 'credential-cache', 'credential-store', 'update-ref', 'filter-branch', 'filter-repo', 'replace', 'send-email', 'daemon', 'http-push', 'svn', 'p4', 'submodule', 'worktree', 'symbolic-ref', 'update-index', 'gc', 'prune', 'reflog', 'hook', 'difftool', 'mergetool', 'instaweb', 'upload-pack', 'receive-pack', 'archive', 'bundle', 'fast-import', 'init', 'clone'])
/**
 * Long options that write a file, run a program, read a file outside git's own, or move git out of the worktree
 * (security review B1, B3): refused on every subcommand, written in full or abbreviated (git takes `--out` for `--output`).
 */
const GIT_DANGER = ['output', 'ext-diff', 'textconv', 'open-files-in-pager', 'exec', 'upload-pack', 'receive-pack', 'contents', 'ignore-revs-file', 'pathspec-from-file', 'orderfile', 'no-index', 'file', 'template', 'git-dir', 'work-tree', 'exec-path', 'show-signature', 'gpg-sign', 'filters', 'config', 'editor', 'chmod']
const LOG_DIFF: Spec = {
  flags: 'pusbwiRzamc',
  dashNumber: true,
  long: [
    '--oneline', '--shortstat', '--numstat', '--name-only', '--name-status', '--graph', '--no-decorate', '--all', '--branches', '--tags', '--remotes', '--abbrev-commit',
    '--no-abbrev-commit', '--no-merges', '--merges', '--first-parent', '--reverse', '--all-match', '--invert-grep', '--regexp-ignore-case', '--patch', '--no-patch', '--cached',
    '--staged', '--no-color', '--ignore-all-space', '--ignore-space-change', '--ignore-blank-lines', '--color-words', '--follow', '--minimal', '--check', '--summary',
    '--no-renames', '--topo-order', '--date-order', '--left-right', '--cherry-pick', '--cherry-mark', '--boundary', '--full-history', '--simplify-by-decoration',
    '--ancestry-path', '--no-ext-diff', '--no-textconv', '--compact-summary', '--raw', '--full-index', '--histogram', '--patience', '--merge-base', '--exit-code', '--quiet',
    '--no-relative', '--no-prefix', '--parents', '--children', '--pickaxe-all', '--patch-with-stat', '--cc', '--no-notes', '--source', '--name-only',
  ],
  values: {
    '-n': 'num', '-U': 'num', '-M': 'opt', '-C': 'opt', '-B': 'opt', '-S': 'text', '-G': 'text', '--max-count': 'num', '--skip': 'num', '--since': 'text', '--until': 'text',
    '--after': 'text', '--before': 'text', '--author': 'text', '--committer': 'text', '--grep': 'text', '--format': 'text', '--pretty': 'opt', '--date': 'text',
    '--decorate': 'opt', '--stat': 'opt', '--color': 'opt', '--word-diff': 'opt', '--unified': 'num', '--diff-filter': 'text', '--abbrev': 'opt', '--relative': 'opt',
    '--find-renames': 'opt', '--dirstat': 'opt', '--diff-algorithm': 'text', '--src-prefix': 'text', '--dst-prefix': 'text',
  },
}
const GIT_SPECS: Record<string, Spec> = {
  status: { flags: 'sbvz', long: ['--short', '--branch', '--long', '--verbose', '--ignored', '--show-stash', '--ahead-behind', '--no-ahead-behind', '--renames', '--no-renames', '--column', '--no-column', '--null'], values: { '-u': 'opt', '--porcelain': 'opt', '--untracked-files': 'opt' } },
  log: LOG_DIFF,
  show: LOG_DIFF,
  diff: LOG_DIFF,
  blame: { flags: 'wMCeslnfp', long: ['--porcelain', '--line-porcelain', '--show-email', '--show-name', '--show-number', '--root', '--incremental', '--no-textconv'], values: { '-L': 'text' } },
  grep: {
    flags: 'niwlLcEFPhHIvqoarz',
    long: ['--cached', '--untracked', '--line-number', '--ignore-case', '--word-regexp', '--files-with-matches', '--files-without-match', '--count', '--extended-regexp', '--fixed-strings', '--perl-regexp', '--invert-match', '--quiet', '--only-matching', '--full-name', '--no-textconv', '--break', '--heading', '--show-function'],
    values: { '-e': 'text', '-A': 'num', '-B': 'num', '-C': 'num', '-m': 'num', '--max-depth': 'num', '--max-count': 'num', '--context': 'num', '--after-context': 'num', '--before-context': 'num', '--color': 'opt' },
    pattern: ['-e'],
  },
  'ls-files': { flags: 'cdmosukztv', long: ['--cached', '--deleted', '--modified', '--others', '--ignored', '--stage', '--unmerged', '--exclude-standard', '--error-unmatch', '--full-name', '--directory', '--no-empty-directory'], values: { '--abbrev': 'opt', '-x': 'text', '--exclude': 'text', '--format': 'text' } },
  'ls-tree': { flags: 'rtdlz', long: ['--name-only', '--name-status', '--full-name', '--full-tree', '--long', '--object-only'], values: { '--abbrev': 'opt', '--format': 'text' } },
  'rev-parse': { flags: 'q', long: ['--show-toplevel', '--verify', '--git-dir', '--absolute-git-dir', '--git-common-dir', '--is-inside-work-tree', '--is-bare-repository', '--symbolic-full-name', '--show-prefix', '--show-cdup', '--quiet', '--symbolic'], values: { '--short': 'opt', '--abbrev-ref': 'opt' } },
  describe: { long: ['--tags', '--always', '--long', '--exact-match', '--contains', '--all', '--first-parent'], values: { '--abbrev': 'opt', '--dirty': 'opt', '--match': 'text', '--exclude': 'text' } },
  'merge-base': { flags: 'a', long: ['--is-ancestor', '--all', '--fork-point', '--octopus', '--independent'] },
  'show-ref': { flags: 'sq', long: ['--heads', '--tags', '--head', '--verify', '--hash', '--quiet', '--exists'], values: { '--abbrev': 'opt' } },
  add: { flags: 'AuNvn', long: ['--all', '--update', '--intent-to-add', '--verbose', '--dry-run', '--ignore-removal', '--no-all'] },
  commit: { flags: 'asqnv', long: ['--all', '--signoff', '--quiet', '--no-verify', '--verbose', '--allow-empty', '--no-edit', '--amend', '--reset-author'], values: { '-m': 'text', '--message': 'text', '--author': 'text', '--date': 'text', '--fixup': 'text', '--squash': 'text' } },
  // 1.82.0: the task branch's own history. No merge strategy (`-s` runs a git-merge-<name> program), no -i or --exec.
  merge: { flags: 'qn', long: ['--no-edit', '--ff-only', '--no-ff', '--ff', '--abort', '--continue', '--quit', '--no-commit', '--commit', '--squash', '--stat', '--no-stat', '--quiet', '--no-verify', '--no-progress'], values: { '-m': 'text', '--message': 'text' } },
  rebase: { flags: 'q', long: ['--abort', '--continue', '--skip', '--quit', '--keep-base', '--quiet', '--no-verify', '--committer-date-is-author-date', '--reset-author-date', '--no-autosquash', '--no-autostash', '--no-update-refs', '--empty=drop', '--empty=keep'], values: { '--onto': 'text' } },
  reset: { flags: 'qN', long: ['--soft', '--mixed', '--hard', '--keep', '--merge', '--quiet'] },
  'cherry-pick': { flags: 'nxs', long: ['--abort', '--continue', '--skip', '--quit', '--no-commit', '--signoff', '--ff', '--allow-empty', '--keep-redundant-commits'], values: { '-m': 'num', '--mainline': 'num' } },
  revert: { flags: 'ns', long: ['--abort', '--continue', '--skip', '--quit', '--no-commit', '--no-edit', '--signoff'], values: { '-m': 'num', '--mainline': 'num' } },
  restore: { flags: 'SWq', long: ['--staged', '--worktree', '--quiet', '--ours', '--theirs'], values: { '-s': 'text', '--source': 'text' } },
  rm: { flags: 'rqn', long: ['--cached', '--quiet', '--dry-run', '--ignore-unmatch'] },
  mv: { flags: 'knv', long: ['--dry-run', '--verbose'] },
}

/** Global options of git that take the next word as their value. */
const GIT_GLOBAL_VALUES = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--list-cmds', '--attr-source'])
/**
 * Re-review 2 of 1.81.0 (T2): a git command line as `git <subcommand> …`, its global options before the subcommand
 * taken off, for matching the run's deny rules; null when it is not git or has none.
 */
export function withoutGitGlobals(argv: readonly string[]): string[] | null {
  const head = argv[0] ?? ''
  if (head.slice(head.lastIndexOf('/') + 1) !== 'git') return null
  let i = 1
  while (i < argv.length && argv[i]!.startsWith('-')) i += GIT_GLOBAL_VALUES.has(argv[i]!) ? 2 : 1
  if (i === 1) return null
  const rest = argv.slice(i)
  return [['git', ...rest].join(' '), [head, ...rest].join(' ')]
}

/**
 * git inside the worktree. Global options other than --no-pager are refused (-C, --git-dir, --work-tree, -c: security
 * review B1); each subcommand is allowed only in its known shape (GIT_SPECS), with no option that writes a file or
 * runs a program on any subcommand (B3). The runner's git guard pins the repository and hardens git's config as well.
 */
function judgeGit(args: string[], worktree: string, roots: string[], linksOut = false, broker?: SupervisorScope['gitBroker']): Verdict {
  if (args.length === 1 && (args[0] === '--version' || args[0] === 'version')) return allowed('git --version prints its version')
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!
    if (a === '--no-pager' || a === '-P' || a === '--no-optional-locks' || a === '--literal-pathspecs') {
      i++
      continue
    }
    if (/^(-C|-c|--git-dir|--work-tree|--exec-path|--namespace|--config-env|--bare|--super-prefix)/.test(a)) return refused(`git ${a} is not for the agent: git runs in its worktree, with the runner's settings`)
    return asked(`git ${a} changes where or how git works`)
  }
  const sub = args[i] ?? ''
  let rest = args.slice(i + 1)
  if (isDynamic(sub)) return asked(`git ${shownWord(sub)}: a git command the runner's policy cannot know`)
  // 1.82.0: a value the script computes, before `--`, could be read as an option (`--output=…`): a person's call.
  // After `--` it is a pathspec, which git keeps inside the repository: a read-only command may take it.
  const dash = rest.indexOf('--')
  const unknown = rest.findIndex(isDynamic)
  if (unknown >= 0 && (dash < 0 || unknown < dash)) return asked(`git ${sub} ${shownWord(rest[unknown]!)}: a value the runner's policy cannot know, before \`--\` (git could read it as an option)`)
  if (unknown >= 0) {
    if (!GIT_PATHSPEC_READ.has(sub)) return asked(`git ${sub} with a path the runner's policy cannot know (only reading git commands take one after \`--\`)`)
    rest = rest.map((a, n) => (n > dash && isDynamic(a) ? '.' : a))
  }
  // 1.82.0: the network through the runner's broker, only for the task branch (the git guard takes it apart again).
  if (sub === 'fetch' || sub === 'pull' || sub === 'push') {
    if (!broker) return sub === 'push' ? refused('git push is not for the agent on this runner: the runner pushes the branch itself') : asked(`git ${sub} reaches the network`)
    return judgeBrokered(sub, rest, broker, linksOut)
  }
  if (GIT_NEVER.has(sub)) return refused(`git ${sub} is not for the agent: the runner pushes the branch itself, and the remote and git's settings stay as they are`)
  const envRead = gitEnvRead(sub, rest, worktree)
  if (envRead) return asked(envRead)
  for (const a of rest) {
    if (a === '--') break
    if (a === '--force' || a.startsWith('--force-') || (a.startsWith('-') && !a.startsWith('--') && sub !== 'branch' && /f/.test(a.slice(1)) && ['add', 'rm', 'mv', 'checkout', 'switch', 'clean', 'reset'].includes(sub))) return refused('git with --force is not for the agent')
    if (!a.startsWith('--') || a.length < 4) continue
    const opt = a.slice(2, a.includes('=') ? a.indexOf('=') : undefined)
    if (opt === 'no-ext-diff' || opt === 'no-textconv') continue
    if (GIT_DANGER.some((d) => (d.startsWith(opt) && opt.length >= 2) || opt.startsWith(d))) return refused(`git ${sub} --${opt} writes a file, runs a program or reads outside the worktree`)
  }
  // Security re-review N5: a commit's tree can hold a link out of the worktree: restoring from one is a person's call,
  // and with such links already in the worktree, nothing that moves or restores files runs without one.
  if (sub === 'restore' && rest.some((a) => /^(-s|--source(=|$)|-[A-Za-z]*s)/.test(a))) return asked('git restore --source can bring back a link that points out of the worktree')
  if (linksOut && ['mv', 'restore', 'checkout', 'switch', 'reset', 'stash', 'apply', 'am', 'cherry-pick', 'revert', 'merge', 'rebase', 'pull'].includes(sub)) return refused(`git ${sub} is not for the agent in this worktree: it holds links that point out of it, which a moved or restored file could become`)
  // Security re-review of PR #163, A3: a commit brought in (merge, rebase, cherry-pick, revert, reset, checkout) can
  // hold a link out of the run's folders, which a read checked while the path was a plain file would then follow.
  // (`git reset --soft` leaves the index and the worktree as they are; a mixed reset fills the index, which a later
  // `git restore` writes out: re-review 2, N1. A restore or a checkout of paths writes from the index.)
  const stagedOnly = sub === 'restore' && rest.some((a) => a === '--staged' || /^-[A-Za-z]*S/.test(a)) && !rest.some((a) => a === '--worktree' || /^-[A-Za-z]*W/.test(a))
  if ((GIT_BRINGS_TREE.has(sub) && !(sub === 'reset' && rest.includes('--soft'))) || (sub === 'restore' && !stagedOnly)) {
    const revs = sub === 'restore' ? [] : gitRevWords(sub, rest)
    const index = sub === 'restore' || sub === 'checkout'
    const inc = revs.length || index ? incomingLinksOut(worktree, roots, revs, { both: sub === 'rebase', index }) : null
    if (inc?.links.length) return asked(`git ${sub} would bring in links that point out of the run's folders (${inc.links.slice(0, 3).join(', ')})`)
  }
  // 1.82.0: the agent edits its own branch's history (amend, rebase, reset, cherry-pick, revert): it is pushed only to
  // that branch, with a lease. An interactive rebase or one that runs commands (-i, -x/--exec) is not among them.
  if (sub === 'branch') {
    if (rest.some((a) => BRANCH_DESTROY.test(a))) return refused('deleting, moving or forcing a branch is not for the agent: it works on the run\'s branch')
    if (rest.every((a) => BRANCH_LIST.test(a) || (!a.startsWith('-') && rest.some((o) => /^--(no-)?(contains|merged|points-at)$/.test(o))))) return allowed('lists branches')
    return asked('git branch that makes a branch')
  }
  const spec = Object.hasOwn(GIT_SPECS, sub) ? GIT_SPECS[sub] : undefined
  if (!spec) return asked(`git ${sub || '(no command)'} is not one the runner's policy decides`)
  // `git commit -am "msg"`: -m's value is the next word, after a cluster of flags.
  const v = judgeSpec(`git ${sub}`, spec, rest, worktree, roots)
  return v.verdict === 'allow' ? allowed(`git ${sub} inside the worktree`) : v
}
/**
 * 1.82.0: `git fetch`, `git pull` and `git push` as the git guard takes them to the runner's broker (git-guard.ts):
 * origin only; fetch and pull of the task branch or the default branch; push of HEAD to the task branch, a
 * fast-forward or `--force-with-lease` (no --force, + refspec, --delete, --tags, --all, --mirror, other branch).
 */
function judgeBrokered(sub: 'fetch' | 'pull' | 'push', rest: string[], b: { branch: string; defaultBranch: string }, linksOut: boolean): Verdict {
  const isBranch = (r: string, name: string) => r === name || r === `refs/heads/${name}`
  const pos: string[] = []
  if (sub === 'fetch' || sub === 'pull') {
    const flags = sub === 'fetch' ? ['-q', '--quiet', '-v', '--verbose', '-p', '--prune', '--no-tags', '--all', '--no-recurse-submodules'] : ['--rebase', '-r', '--rebase=true', '--no-rebase', '--rebase=false', '--ff-only', '--no-ff', '--ff', '--no-edit', '-q', '--quiet', '-v', '--verbose', '--no-tags', '--stat', '--no-stat', '-n']
    for (const a of rest) {
      if (flags.includes(a)) continue
      if (a.startsWith('-')) return refused(`git ${sub} ${a}: the runner ${sub === 'fetch' ? 'fetches' : 'pulls'} only with plain options`)
      pos.push(a)
    }
    if (pos.length && pos[0] !== 'origin') return refused(`git ${sub} ${pos[0]}: only origin, through the runner`)
    if (pos.length > (sub === 'pull' ? 2 : 3)) return refused(`git ${sub}: one branch at most`)
    const other = pos.slice(1).find((r) => !isBranch(r, b.branch) && !isBranch(r, b.defaultBranch))
    if (other) return refused(`git ${sub} origin ${other}: only ${b.branch} or ${b.defaultBranch}`)
    if (sub === 'pull' && linksOut) return refused('git pull is not for the agent in this worktree: it holds links that point out of it, which a merged file could become')
    return allowed(sub === 'fetch' ? 'git fetch through the runner' : `git pull of ${pos[1] ?? b.branch} into ${b.branch}, through the runner`)
  }
  for (const a of rest) {
    if (['-q', '--quiet', '-v', '--verbose', '-u', '--set-upstream', '--no-verify', '--force-if-includes', '--progress', '--no-progress', '--force-with-lease'].includes(a)) continue
    if (a.startsWith('--force-with-lease=')) {
      const v = a.slice('--force-with-lease='.length)
      const c = v.indexOf(':')
      if (!isBranch(c < 0 ? v : v.slice(0, c), b.branch)) return refused(`git push ${a}: a lease only on ${b.branch}`)
      if (c >= 0 && v.slice(c + 1) !== '' && !/^[0-9a-f]{40,64}$/.test(v.slice(c + 1))) return refused(`git push ${a}: give the lease as the full commit id`)
      continue
    }
    if (a.startsWith('-')) return refused(`git push ${a}: the agent pushes only its own branch, a fast-forward or --force-with-lease (no --force, --delete, --tags, --all or --mirror)`)
    pos.push(a)
  }
  if (pos.length && pos[0] !== 'origin') return refused(`git push ${pos[0]}: only origin, through the runner`)
  if (pos.length > 2) return refused('git push: one refspec, HEAD or the task branch')
  const spec = pos[1] ?? 'HEAD'
  if (spec.startsWith('+')) return refused(`git push ${spec}: a + refspec is a plain force push (use --force-with-lease)`)
  const c = spec.indexOf(':')
  const src = c < 0 ? spec : spec.slice(0, c)
  const dst = c < 0 ? spec : spec.slice(c + 1)
  if (!(src === 'HEAD' || isBranch(src, b.branch)) || !((c < 0 && dst === 'HEAD') || isBranch(dst, b.branch))) return refused(`git push ${spec}: only HEAD to ${b.branch}, never ${b.defaultBranch} or another branch`)
  return allowed(`git push of ${b.branch} through the runner`)
}

/** Git commands that only read, where a pathspec after `--` may be a value the script computes (git keeps it inside the repository). */
const GIT_PATHSPEC_READ = new Set(['diff', 'log', 'show', 'ls-files', 'ls-tree', 'grep', 'status', 'blame'])
/** `git branch` options that only list (anything else creates, moves or deletes a branch). */
const BRANCH_LIST = /^(--show-current|--list|-l|-a|--all|-r|--remotes|-v|-vv|--verbose|--no-color|--color(=.*)?|--column(=.*)?|--no-column|--sort=.*|--format=.*|--contains|--no-contains|--merged|--no-merged|--points-at|--abbrev=.*|--no-abbrev|-i|--ignore-case)$/
const BRANCH_DESTROY = /^(-d|-D|--delete|-m|-M|--move|-c|-C|--copy|-f|--force|-u|--set-upstream-to(=.*)?|--unset-upstream|--edit-description)$/

/**
 * The permission prompt tool Claude Code starts (stdio MCP, one tool `approve`): each call goes to the runner over a
 * private socket, as one JSON line, and the runner's answer comes back as the tool's result. Written per run beside
 * the socket; it holds nothing but the socket's path. A runner that does not answer (gone) is a refusal.
 */
export const SUPERVISOR_MCP_SOURCE = String.raw`
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'

const SOCKET = process.argv[2]
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const deny = (message) => ({ behavior: 'deny', message })

function ask(args) {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolve(v)
    }
    const sock = createConnection(SOCKET)
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(JSON.stringify(args) + '\n'))
    sock.on('data', (d) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try { finish(JSON.parse(buf.slice(0, nl))) } catch { finish(deny('The runner\'s supervisor gave an answer it could not read: not run.')) }
    })
    sock.on('error', () => finish(deny('The runner\'s supervisor is not reachable: not run.')))
    sock.on('close', () => finish(deny('The runner\'s supervisor closed without an answer: not run.')))
  })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'yoda-supervisor', version: '1' } } })
  }
  if (m.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: m.id, result: { tools: [{
      name: 'approve',
      description: 'The runner decides whether a tool call the rules did not decide may run.',
      inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
    }] } })
  }
  if (m.method === 'tools/call') {
    const a = (m.params && m.params.arguments) || {}
    const answer = await ask({ tool_name: String(a.tool_name ?? ''), input: a.input && typeof a.input === 'object' ? a.input : {}, tool_use_id: typeof a.tool_use_id === 'string' ? a.tool_use_id : undefined })
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } })
  }
  if (m.method === 'ping') return send({ jsonrpc: '2.0', id: m.id, result: {} })
  if (m.id !== undefined && m.id !== null) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } })
})
`

/** 1.87.0: the tools the PreToolUse hook sees outside auto mode (agent-settings.ts matcher). */
export const PRE_TOOL_NAMES = ['Bash', 'Read', 'Grep']
export const PRE_TOOL_MATCHER = PRE_TOOL_NAMES.join('|')

/**
 * The PreToolUse hook outside auto mode (1.81.0 for the token saver, 1.87.0 always). Claude Code runs it before its
 * own permission check, which allows reads in the worktree (`cat`, Read, Grep) without asking the prompt tool. It sends
 * the call to the runner (`pre` in startSupervisor) and answers with the call as it runs instead (`updatedInput`: a
 * .env file's masked copy, the token saver), or "ask" (the supervisor decides: a call that names a .env file the
 * policy did not allow). It never allows or refuses anything itself. If the runner does not answer, a call that names
 * a .env file is "ask", and any other runs as written (Claude Code's own rules, and its denial of reading .env files,
 * still hold).
 */
export const PRE_TOOL_HOOK_SOURCE = String.raw`
import { createConnection } from 'node:net'

const SOCKET = process.argv[2]
const write = (o) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...o } }), () => process.exit(0))
let raw = ''
let input = null
const fallback = () => (input && /\.env/i.test(JSON.stringify(input)) ? write({ permissionDecision: 'ask', permissionDecisionReason: 'The runner supervises this call.' }) : process.exit(0))
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { raw += d; if (raw.length > 1_000_000) process.exit(0) })
process.stdin.on('end', () => {
  let ev
  try { ev = JSON.parse(raw) } catch { process.exit(0) }
  if (!ev || typeof ev.tool_name !== 'string' || !ev.tool_input || typeof ev.tool_input !== 'object') process.exit(0)
  input = ev.tool_input
  const timer = setTimeout(fallback, 5000)
  let buf = ''
  const sock = createConnection(SOCKET)
  sock.setEncoding('utf8')
  sock.on('connect', () => sock.write(JSON.stringify({ kind: 'pre', tool_name: ev.tool_name, input }) + '\n'))
  sock.on('data', (d) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    clearTimeout(timer)
    let a
    try { a = JSON.parse(buf.slice(0, nl)) } catch { return fallback() }
    if (a && a.decision === 'ask') return write({ permissionDecision: 'ask', permissionDecisionReason: String(a.reason ?? '') })
    // (A pipe's write is asynchronous on macOS: exit once it is out.)
    if (a && a.updatedInput && typeof a.updatedInput === 'object') return write({ updatedInput: a.updatedInput })
    process.exit(0)
  })
  sock.on('error', () => { clearTimeout(timer); fallback() })
})
`
/** 1.81.0's name for it. */
export const TOKEN_SAVER_HOOK_SOURCE = PRE_TOOL_HOOK_SOURCE

/**
 * 1.82.0: the PreToolUse hook of a run in Claude Code auto mode (agent-settings.ts). It runs before Claude Code's own
 * permission check and its auto-mode classifier (checked with Claude Code 2.1.337: a hook's "ask" goes to the
 * permission prompt tool, the supervisor; with no decision, the classifier decides and allowed even `git push --force`
 * and `curl | bash` in a test). So Yoda's rules come first, here: the runner's policy allows (with its rewrite) or
 * refuses, every escalation goes to the supervisor ("ask": core's AI, a person), and only Yoda's own tools and Claude
 * Code's bookkeeping are left to auto mode (`gate` in startSupervisor). No answer from the runner: "ask".
 */
export const AUTO_GATE_HOOK_SOURCE = String.raw`
import { createConnection } from 'node:net'

const SOCKET = process.argv[2]
const out = (decision, reason, updatedInput) =>
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason, ...(updatedInput ? { updatedInput } : {}) } }), () => process.exit(0))
const ask = () => out('ask', 'The runner supervises this call.')
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { raw += d; if (raw.length > 1_000_000) ask() })
process.stdin.on('end', () => {
  let ev
  try { ev = JSON.parse(raw) } catch { return ask() }
  if (!ev || typeof ev.tool_name !== 'string' || !ev.tool_input || typeof ev.tool_input !== 'object') return ask()
  const timer = setTimeout(ask, 8000)
  let buf = ''
  const sock = createConnection(SOCKET)
  sock.setEncoding('utf8')
  sock.on('connect', () => sock.write(JSON.stringify({ kind: 'gate', tool_name: ev.tool_name, input: ev.tool_input }) + '\n'))
  sock.on('data', (d) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    clearTimeout(timer)
    let a
    try { a = JSON.parse(buf.slice(0, nl)) } catch { return ask() }
    if (!a || a.decision === null) process.exit(0)
    if (a.decision === 'allow' || a.decision === 'deny' || a.decision === 'ask') return out(a.decision, String(a.reason ?? ''), a.decision === 'allow' && a.updatedInput && typeof a.updatedInput === 'object' ? a.updatedInput : undefined)
    ask()
  })
  sock.on('error', () => { clearTimeout(timer); ask() })
})
`

/**
 * The tools the auto-mode gate sees: every one (security re-review of PR #163, A1: WebFetch outside the matcher was
 * left to the classifier, which let it reach the network).
 */
export const AUTO_GATE_MATCHER = '*'

/**
 * Claude Code's own bookkeeping tools, which touch neither the shell, the files nor the network: the gate leaves them
 * to Claude Code. (A subagent's own calls go through the gate again.)
 */
export const GATE_NO_OPINION = new Set(['TodoWrite', 'Task', 'Agent', 'BashOutput', 'KillBash', 'KillShell', 'TaskOutput', 'ExitPlanMode', 'ToolSearch'])

/** What the auto-mode gate answers the hook: a decision, or null (Claude Code's auto mode decides). */
export type GateAnswer = { decision: 'allow' | 'deny' | 'ask' | null; reason?: string; updatedInput?: Record<string, unknown> }

/** A single-quoted shell word. */
const shWord = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/** The MCP server name and tool Claude Code is given (`--permission-prompt-tool`). */
export const SUPERVISOR_SERVER = 'yoda_supervisor'
export const SUPERVISOR_TOOL = `mcp__${SUPERVISOR_SERVER}__approve`

/** What the supervisor decided in a run, per distinct call (reported to core at the end: `report_tool_decisions`). */
export type DecisionTally = Map<string, { tool: string; command: string; decision: 'allow' | 'deny' | 'auto'; why: string; count: number }>

export type Escalate = (req: PromptRequest, local: LocalVerdict) => Promise<PromptAnswer>

export type Supervisor = {
  /** The stdio MCP server entry for Claude Code's MCP config. */
  server: { type: 'stdio'; command: string; args: string[] }
  tool: string
  /** 1.117.0: the socket itself: the gate of Codex and OpenCode asks it directly (executors/gate.ts). */
  socket: string
  /** The runner policy's own decisions (allow / deny), for the run's report. */
  local: DecisionTally
  /** 1.81.0: how many allowed calls went through the token saver. */
  rewritten: () => number
  /**
   * 1.81.0: with a token saver, the PreToolUse hook command for the agent's settings (agent-settings.ts): it asks the
   * supervisor to put a Bash call through the pinned saver before Claude Code's own permission check.
   */
  hook: string | null
  /** The answer to one prompt request, as over the socket (the tests ask it directly). */
  answer: (req: PromptRequest) => Promise<PromptAnswer>
  /** 1.82.0: in auto mode, the PreToolUse gate hook's command (replaces `hook`), and its answer (the tests ask it). */
  autoHook: string | null
  gate: (req: PromptRequest) => GateAnswer
  close: () => Promise<void>
}

/**
 * Starts the supervisor of one run: a private folder (0700) with the socket and the MCP program. `escalate` decides
 * what the runner's policy does not (core, then a person); it must answer within the run's time.
 */
export async function startSupervisor(
  scope: SupervisorScope,
  escalate: Escalate,
  log: (line: string) => void = () => {},
  /** 1.81.0: put the Bash calls its policy allows through this pinned token saver (its PreToolUse hook, `hook`). */
  rewrite: PinnedTokenSaver | null = null,
  /** 1.82.0: the agent runs in Claude Code auto mode: write the gate hook (`autoHook`). */
  opts: { auto?: boolean } = {},
): Promise<Supervisor> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-sup-'))
  await chmod(dir, 0o700)
  const program = join(dir, 'supervisor.mjs')
  await writeFile(program, SUPERVISOR_MCP_SOURCE, { mode: 0o400 })
  // 1.87.0: the PreToolUse hook is always there (outside auto mode, where the gate is the hook): it puts .env reads onto
  // their masked copies (and, with a token saver, allowed calls through it).
  const hookProgram = opts.auto ? null : join(dir, 'pre-tool-hook.mjs')
  if (hookProgram) await writeFile(hookProgram, PRE_TOOL_HOOK_SOURCE, { mode: 0o400 })
  const gateProgram = opts.auto ? join(dir, 'auto-gate-hook.mjs') : null
  if (gateProgram) await writeFile(gateProgram, AUTO_GATE_HOOK_SOURCE, { mode: 0o400 })
  // 1.87.0: the run's masked .env copies, in a private folder of their own (a read root, never writable).
  const maskDir = scope.maskDir ?? (await mkdtemp(join(tmpdir(), 'yoda-runner-env-')))
  await chmod(maskDir, 0o700)
  scope = { ...scope, maskDir, hooked: true }
  const socket = join(dir, 's.sock')
  const local: DecisionTally = new Map()
  let rewritten = 0
  const tally = (tool: string, command: string, decision: 'allow' | 'deny' | 'auto', why: string) => {
    const shown = redactCommand(command.replace(/\s+/g, ' ').trim()).slice(0, 300) || tool
    const key = `${tool}\0${shown}\0${decision}`
    const t = local.get(key)
    if (t) t.count++
    else local.set(key, { tool, command: shown, decision, why: why.slice(0, 300), count: 1 })
  }
  /** 1.87.0: writes the masked copies an allowed call reads, before it runs. */
  const writeMasks = (v: LocalVerdict) => {
    for (const m of v.masks ?? []) writeMaskedCopy(m.from, m.to, !!m.plain)
    if (v.masks?.length) log(`supervisor: ${redactCommand(v.normalized).slice(0, 160)} reads ${v.masks.map((m) => basename(m.from)).join(', ')} with ${v.masks.every((m) => m.plain) ? 'nothing' : 'the values'} masked`)
  }
  // Security review of PR #188 (L3): envFree is worked out off the hot path, per run: at start and every 20 seconds,
  // without blocking. An escalation uses it only when it is fresh: within a minute, and by a scan started after the
  // last approval core gave (whose call may have written a file) had run, so the first escalation after one starts a
  // scan and waits up to two seconds for it; otherwise envFree is not sent (a person decides what it would decide).
  let envFree: { value: boolean; at: number; gen: number } | null = null
  /** Bumped by every possible write: a scan counts only for the generation it started in. */
  let envGen = 0
  let envRun: Promise<void> | null = null
  let envRunGen = -1
  /** A closed supervisor's scan stops (and counts as a .env found). */
  let envClosed = false
  const refreshEnvFree = (): Promise<void> => {
    // A scan that started before the last write may miss it: the next one starts after it.
    if (envRun) return envRunGen === envGen ? envRun : envRun.then(() => refreshEnvFree())
    const gen = envGen
    const at = Date.now()
    envRunGen = gen
    envRun = envFreeOfAsync(scope, () => envClosed)
      .then((value) => {
        envFree = { value, at, gen }
      })
      .catch(() => {
        envFree = null
      })
      .finally(() => {
        envRun = null
      })
    return envRun
  }
  const envFreeNow = (): boolean => !!envFree && envFree.value && envFree.gen === envGen && Date.now() - envFree.at < 60_000
  // An approved call runs after the answer: the scan that counts for the next escalation starts at that escalation.
  let envDirty = false
  const envWritten = () => {
    envDirty = true
  }
  void refreshEnvFree()
  const envTimer = setInterval(() => void refreshEnvFree(), 20_000)
  envTimer.unref()
  if (scope.linksOut === undefined) {
    scope = withLinksOut(scope)
    if (scope.linksOut!.length) log(`supervisor: the worktree has, or may have, links out of the run's folders (${scope.linksOut!.slice(0, 5).join(', ')}): moving or restoring files with git is refused`)
  }
  // Security review of PR #163, M2: a command in the sandbox (`yoda-check …`) can make links out of the worktree (the
  // worktree is mounted there): from the first one on, the worktree is looked at again before each call.
  let sandboxUsed = false
  // Security re-review of PR #163, A3: and from the first git command on (a merge, rebase, pull or checkout can bring a
  // link in), the same.
  let gitUsed = false
  const relook = (req: PromptRequest) => {
    const was = sandboxUsed || gitUsed
    if (req.tool_name === 'Bash' && typeof req.input.command === 'string' && /(^|[^A-Za-z0-9_.-])git([^A-Za-z0-9_.-]|$)/.test(req.input.command)) gitUsed = true
    if (!was) return
    const before = scope.linksOut?.length ?? 0
    scope = withLinksOut({ ...scope, linksOut: undefined })
    if (scope.linksOut!.length && !before) log(`supervisor: the worktree now has, or may have, links out of the run's folders (${scope.linksOut!.slice(0, 5).join(', ')}): moving or restoring files with git is refused`)
  }
  /**
   * 1.82.0: auto mode's gate (AUTO_GATE_HOOK_SOURCE), on every tool (security re-review of PR #163, A1 and A2). Yoda's
   * rules first: the policy's allow (with the sandbox's or the token saver's rewrite) and refusal stand, and everything
   * it would escalate goes to the supervisor ("ask": Yoda's AI for a low risk, then a person), as without auto mode.
   * Claude Code's classifier decides only what the gate has no opinion on: Yoda's own tools (Claude Code's allow and
   * deny rules decide them) and Claude Code's bookkeeping tools (GATE_NO_OPINION). Another MCP server's tool goes to
   * the supervisor; any other tool (WebFetch, WebSearch, one a later Claude Code adds) is refused.
   */
  const gate = (req: PromptRequest): GateAnswer => {
    if (req.tool_name.startsWith('mcp__yoda__') || GATE_NO_OPINION.has(req.tool_name)) {
      tally(req.tool_name, req.tool_name, 'auto', 'not a shell, file or network tool: Claude Code decides')
      return { decision: null }
    }
    if (req.tool_name.startsWith('mcp__')) return { decision: 'ask', reason: `The runner supervises it (${req.tool_name} is not one of Yoda's tools).` }
    relook(req)
    const v = judgeLocally(req, scope)
    if (v.verdict === 'allow') {
      tally(req.tool_name, v.normalized, 'allow', v.why)
      if (v.masks) {
        writeMasks(v)
        return { decision: 'allow', reason: v.why, updatedInput: v.updatedInput ?? { ...req.input, command: v.updated } }
      }
      const boxed = req.tool_name === 'Bash' && (!!v.updated || /(^|[\s;&|(])yoda-check(\s|$)/.test(v.normalized))
      if (boxed) sandboxUsed = true
      if (v.updated) {
        log(`supervisor: runs ${redactCommand(v.normalized).slice(0, 160)} in the runner's sandbox`)
        return { decision: 'allow', reason: v.why, updatedInput: { ...req.input, command: v.updated } }
      }
      if (boxed) log(`supervisor: runs ${redactCommand(v.normalized).slice(0, 160)} (yoda-check)`)
      const through = req.tool_name === 'Bash' && rewrite && typeof req.input.command === 'string' ? rewriteForTokenSaver(req.input.command, rewrite, scope.bashDenials ?? []) : null
      if (through) rewritten++
      return { decision: 'allow', reason: v.why, ...(through ? { updatedInput: { ...req.input, command: through } } : {}) }
    }
    if (v.verdict === 'deny') {
      tally(req.tool_name, v.normalized, 'deny', v.why)
      log(`supervisor: refused ${req.tool_name} ${redactCommand(v.normalized).slice(0, 160)}: ${v.why}`)
      return { decision: 'deny', reason: `Refused by the runner's policy: ${v.why}.` }
    }
    return { decision: 'ask', reason: `The runner supervises it (${v.why}).` }
  }
  const answer = async (req: PromptRequest): Promise<PromptAnswer> => {
    relook(req)
    const v = judgeLocally(req, scope)
    if (v.verdict === 'allow') {
      tally(req.tool_name, v.normalized, 'allow', v.why)
      if (v.masks) {
        writeMasks(v)
        return { behavior: 'allow', updatedInput: v.updatedInput ?? { ...req.input, command: v.updated } }
      }
      const boxed = req.tool_name === 'Bash' && (!!v.updated || /(^|[\s;&|(])yoda-check(\s|$)/.test(v.normalized))
      if (boxed) sandboxUsed = true
      // Security review of PR #163, L3: every command that runs in the sandbox is in the runner's log.
      if (v.updated) {
        log(`supervisor: runs ${redactCommand(v.normalized).slice(0, 160)} in the runner's sandbox`)
        return { behavior: 'allow', updatedInput: { ...req.input, command: v.updated } }
      }
      if (boxed) log(`supervisor: runs ${redactCommand(v.normalized).slice(0, 160)} (yoda-check)`)
      return { behavior: 'allow', updatedInput: req.input }
    }
    if (v.verdict === 'deny') {
      tally(req.tool_name, v.normalized, 'deny', v.why)
      log(`supervisor: refused ${req.tool_name} ${redactCommand(v.normalized).slice(0, 160)}: ${v.why}`)
      return { behavior: 'deny', message: `Refused by the runner's policy: ${v.why}.` }
    }
    return toCore(req, v)
  }
  /** The escalation to core (a project's standing approvals, Yoda's AI, a person). */
  const toCore = async (req: PromptRequest, v: LocalVerdict): Promise<PromptAnswer> => {
    try {
      if (envDirty) {
        envDirty = false
        envGen++
      }
      const free = envFreeNow()
      if (!free) await Promise.race([refreshEnvFree(), sleepMs(2000)])
      const answer = await escalate(req, { ...v, ...(scope.linksOut?.length ? { linksOut: true } : {}), worktree: canon(scope.worktree), readRoots: readRootsOf(scope), ...(free || envFreeNow() ? { envFree: true } : {}) })
      if (answer.behavior === 'allow') envWritten()
      return answer
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      return { behavior: 'deny', message: `Not run: the approval could not be asked for (${why.slice(0, 200)}). Carry on without it, or say in your summary what you needed.` }
    }
  }
  /**
   * 1.117.0 (security review of PR #236, M3): a Codex call that asks to leave Codex's own sandbox (the network, files
   * outside its writable roots). The policy may refuse it, but never allows it by itself: what the policy would let run
   * inside the sandbox is a different question from running it outside. It goes to core as an escalation that says so.
   */
  const escape = async (req: PromptRequest, justification: string | null): Promise<PromptAnswer> => {
    relook(req)
    const v = judgeLocally(req, scope)
    if (v.verdict === 'deny') {
      tally(req.tool_name, v.normalized, 'deny', v.why)
      log(`supervisor: refused ${req.tool_name} ${redactCommand(v.normalized).slice(0, 160)} outside Codex's sandbox: ${v.why}`)
      return { behavior: 'deny', message: `Refused by the runner's policy: ${v.why}.` }
    }
    const why = `it asks to run outside Codex's sandbox, with the network and files outside the worktree${justification ? ` (the agent says: ${justification.replace(/\s+/g, ' ').slice(0, 200)})` : ''}`
    log(`supervisor: ${req.tool_name} ${redactCommand(v.normalized).slice(0, 160)} asks to leave Codex's sandbox: asking`)
    const { updated: _u, masks: _m, updatedInput: _i, ...rest } = v
    const a = await toCore(req, { ...rest, verdict: 'escalate', why })
    // What runs is what was asked: an answer that rewrites the call is not taken outside the sandbox.
    if (a.behavior === 'allow' && JSON.stringify(a.updatedInput) !== JSON.stringify(req.input)) return { behavior: 'deny', message: 'Not run: the approval changed the call, which then may not leave the sandbox.' }
    return a
  }
  /**
   * The PreToolUse hook's answer (PRE_TOOL_HOOK_SOURCE), before Claude Code's own permission check (which lets reads
   * in the worktree run without asking the prompt tool). 1.87.0: a read of a .env file goes onto its masked copy; an
   * escalated call that names a .env file goes to the supervisor ("ask"), never to Claude Code's own allow list.
   * 1.81.0: with a token saver, a call the policy allows as it is goes through it. Nothing else is decided here.
   */
  const pre = (req: PromptRequest): GateAnswer => {
    if (!PRE_TOOL_NAMES.includes(req.tool_name)) return { decision: null }
    const v = judgeLocally(req, scope)
    if (v.verdict === 'allow' && v.masks) {
      writeMasks(v)
      return { decision: null, updatedInput: v.updatedInput ?? { ...req.input, command: v.updated } }
    }
    if (v.verdict !== 'allow' && v.envFile) return { decision: 'ask', reason: `The runner supervises it (${v.why}).` }
    // (A call put into the sandbox is rewritten at the permission prompt instead.)
    if (req.tool_name !== 'Bash' || !rewrite || v.verdict !== 'allow' || v.updated || typeof req.input.command !== 'string') return { decision: null }
    const through = rewriteForTokenSaver(req.input.command, rewrite, scope.bashDenials ?? [])
    if (!through) return { decision: null }
    rewritten++
    return { decision: null, updatedInput: { ...req.input, command: through } }
  }
  const sockets = new Set<Socket>()
  const server: Server = createServer((sock) => {
    sockets.add(sock)
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) {
        if (buf.length > 1_000_000) sock.destroy()
        return
      }
      const line = buf.slice(0, nl)
      buf = ''
      let req: PromptRequest
      try {
        const raw = JSON.parse(line) as Partial<PromptRequest> & { kind?: unknown; command?: unknown }
        // 1.82.0: auto mode's gate hook.
        if (raw.kind === 'gate') {
          sock.end(`${JSON.stringify(gate({ tool_name: String(raw.tool_name ?? ''), input: raw.input && typeof raw.input === 'object' ? (raw.input as Record<string, unknown>) : {} }))}\n`)
          return
        }
        // 1.117.0: a Codex call leaving its sandbox (executors/gate.ts).
        if (raw.kind === 'escape') {
          const r = { tool_name: String(raw.tool_name ?? ''), input: raw.input && typeof raw.input === 'object' ? (raw.input as Record<string, unknown>) : {}, ...(typeof raw.tool_use_id === 'string' ? { tool_use_id: raw.tool_use_id } : {}) }
          const j = (raw as { justification?: unknown }).justification
          void escape(r, typeof j === 'string' ? j : null).then((a) => {
            if (!sock.destroyed) sock.end(`${JSON.stringify(a)}\n`)
          })
          return
        }
        // The PreToolUse hook (1.81.0 the token saver's, 1.87.0 masked .env reads).
        if (raw.kind === 'pre') {
          sock.end(`${JSON.stringify(pre({ tool_name: String(raw.tool_name ?? ''), input: raw.input && typeof raw.input === 'object' ? (raw.input as Record<string, unknown>) : {} }))}\n`)
          return
        }
        req = { tool_name: String(raw.tool_name ?? ''), input: raw.input && typeof raw.input === 'object' ? (raw.input as Record<string, unknown>) : {}, ...(typeof raw.tool_use_id === 'string' ? { tool_use_id: raw.tool_use_id } : {}) }
      } catch {
        sock.end(`${JSON.stringify({ behavior: 'deny', message: 'unreadable request' })}\n`)
        return
      }
      void answer(req).then((a) => {
        if (!sock.destroyed) sock.end(`${JSON.stringify(a)}\n`)
      })
    })
    sock.on('close', () => sockets.delete(sock))
    sock.on('error', () => sockets.delete(sock))
  })
  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(socket, () => res())
  })
  await chmod(socket, 0o600).catch(() => undefined)
  return {
    server: { type: 'stdio', command: process.execPath, args: [program, socket] },
    tool: SUPERVISOR_TOOL,
    socket,
    local,
    rewritten: () => rewritten,
    answer,
    hook: hookProgram ? `${shWord(process.execPath)} ${shWord(hookProgram)} ${shWord(socket)}` : null,
    autoHook: gateProgram ? `${shWord(process.execPath)} ${shWord(gateProgram)} ${shWord(socket)}` : null,
    gate,
    close: async () => {
      clearInterval(envTimer)
      envClosed = true
      for (const s of sockets) s.destroy()
      await new Promise<void>((res) => server.close(() => res()))
      await rm(dir, { recursive: true, force: true })
      await rm(maskDir, { recursive: true, force: true })
    },
  }
}

/** A path for the task, relative to the worktree when inside it. */
export const shownCwd = (worktree: string, cwd: string) => {
  const r = relative(worktree, cwd)
  return !r ? '.' : r.startsWith('..') ? cwd : r
}
