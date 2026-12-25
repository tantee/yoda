import { spawnSync } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'

/**
 * 1.70.0 (security re-review N1): the `git` a code run's agent runs. Claude Code's prefix rules allow `git diff:*`,
 * `git commit:*` and the like, but cannot say "only inside the worktree": git implies `--no-index` for a path outside
 * the repository (`git diff /dev/null ~/.ssh/id_ed25519`), accepts abbreviated long options (`--fil=<file>`) and
 * clustered short ones (`-aF<file>`). So the agent's PATH starts with a folder holding this wrapper, which parses the
 * arguments as git does and refuses, for the commands an agent may run (add, commit, status, diff, log, show, restore,
 * rm, mv, and an agent task's grep and blame):
 *
 * - options that read or write a file or run a program, outright, in any abbreviation git accepts and in short-option
 *   clusters: `--no-index`, `--output`, `--exec-path`, `--pathspec-from-file`, `--orderfile` / `-O`; a commit's
 *   `--file` / `--template` / `-F` / `-t`; grep's `-O` / `--open-files-in-pager` (runs a program: security re-review
 *   H1) and `-f` / `--file`; blame's `--contents`, `-S` and `--ignore-revs-file` (git reads those from the repository's
 *   top, not the current folder);
 * - a path argument or option value naming an existing file outside the worktree and the run's other folders
 *   (symbolic links followed; a relative one looked up from the folder git works in, after any `-C`, and from the
 *   repository's top); text that only looks like a path (`-m "/api fix"`, `--grep=/api`) passes;
 * - global options that move git elsewhere (`-C`, `--git-dir`, `--work-tree` outside those folders, `--exec-path`) or
 *   set a config key that runs a program (`-c core.fsmonitor=…`, `alias.*`, `*.textconv`, …).
 *
 * 1.80.0 (security review of PR #161, B1): a code run's guard is pinned to the run's own repository. git always runs
 * with GIT_DIR and GIT_WORK_TREE set to the worktree's, a ceiling above it, and `-C`, `--git-dir` and `--work-tree`
 * refused, so a repository the agent writes into its worktree (a bare one with a textconv driver) is never the one git
 * reads. Every git it runs gets hardened settings on its command line (no hooks, fsmonitor, pager, editor, credential
 * helper, ssh or gpg program; bare repositories only when named), `--no-ext-diff --no-textconv` where git takes them,
 * no system config and, as the global config, a file holding only the owner's name and e-mail.
 *
 * 1.122.2: an agent task (read-only, `RO`) works in the folder above its checkouts, and names one: `git -C ./<folder>
 * log`. Without commands of its own (`strict`), git only reads: log, show, diff, status, blame, grep, merge-base and
 * rev-parse, in one of the run's checkouts (GIT_DIR and GIT_WORK_TREE set to it, as a code run's pin, so a repository a
 * branch carries in its files is never the one git reads), with no global option but `-C` and `--no-pager`, no locks
 * taken, and no path outside that checkout. Every other command is refused, whatever a rule let through. In every agent
 * task, git never prints a .env file: an argument that names one is refused, and where a checkout's history holds one,
 * the commands that print contents leave those files out.
 *
 * Other git commands (a build tool's `git clone` of a dependency, say) pass through: the agent's rules never allow
 * them directly. The wrapper holds the real git's path and the allowed folders itself (no environment variable a
 * process could change), and is written per run in a temporary folder.
 */
export const GIT_GUARD_SOURCE = String.raw`
import { existsSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createConnection } from 'node:net'
import path from 'node:path'

const REAL = __REAL__
const ROOTS = __ROOTS__
// 1.80.0: the run's repository ({ gitDir, workTree }), or null (an agent task's folder), and the global config file.
const PIN = __PIN__
const GLOBAL = __GLOBAL__
// 1.82.0: the runner's git broker ({ socket, branch, defaultBranch }), or null: fetch, pull and push of the task branch.
const BROKER = __BROKER__
// 1.122.2: an agent task's checkouts ({ strict, repos: [{ name, gitDir, workTree, env }] }), or null.
const RO = __RO__
const STRICT = !!RO && RO.strict
const READS = new Set(['log', 'show', 'diff', 'status', 'blame', 'grep', 'merge-base', 'rev-parse'])
const HARDEN = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'safe.bareRepository=explicit', 'core.pager=cat', 'core.editor=false', 'sequence.editor=false', 'credential.helper=', 'core.sshCommand=false', 'core.askPass=false', 'gpg.program=false', 'protocol.ext.allow=never'].flatMap((kv) => ['-c', kv])
// Commands that take --no-ext-diff / --no-textconv; git never runs a diff driver for the agent.
const NO_DRIVERS = { diff: ['--no-ext-diff', '--no-textconv'], log: ['--no-ext-diff', '--no-textconv'], show: ['--no-ext-diff', '--no-textconv'], blame: ['--no-textconv'], grep: ['--no-textconv'] }
// Commands that make or reach another repository: they run without the pin.
const UNPINNED = new Set(['clone', 'init', 'ls-remote', 'version', 'help'])
const GUARDED = new Set(['add', 'commit', 'status', 'diff', 'log', 'show', 'restore', 'rm', 'mv', 'grep', 'blame'])
// Options that read or write a file, or run a program, refused outright (in any abbreviation git accepts): an agent
// needs none of them, and checking their paths has proved fragile (git reads some from the repository's top, not the
// current folder). Everywhere, and per command.
const FORBIDDEN_LONG = ['no-index', 'output', 'exec-path', 'pathspec-from-file', 'orderfile', 'ext-diff', 'textconv']
const FORBIDDEN_BY_CMD = {
  commit: ['file', 'template'],
  grep: ['open-files-in-pager', 'file'],
  blame: ['contents', 'ignore-revs-file'],
}
// Short options per command: refused letters, letters that take a value (the rest of the cluster or the next
// argument), and letters with an optional attached value.
const SHORT = {
  commit: { refuse: 'Ft', value: 'mcC', optional: 'Su' },
  grep: { refuse: 'Of', value: 'eABCm', optional: '' },
  blame: { refuse: 'S', value: 'L', optional: '' },
  // -O<orderfile> reads a file; -S/-G/-I/-L/-n take text or numbers; -U/-l/-B/-M/-C/-X a number attached, if any.
  diff: { refuse: 'O', value: 'SGI', optional: 'UlBMCX' },
  log: { refuse: 'O', value: 'SGILn', optional: 'UlBMCX' },
  show: { refuse: 'O', value: 'SGILn', optional: 'UlBMCX' },
}
// Long options that take their text as the next argument (exact names: git takes --pretty / --format only with =).
const TEXT_LONG = { commit: ['message', 'author', 'date', 'trailer'], log: ['grep', 'author', 'committer'], show: ['grep', 'author', 'committer'] }
const RISKY_CONFIG = /^(core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand|worktree|bare)|pager\.|credential|diff\.external|.*\.(textconv|command|clean|smudge|process|cmd)$|gpg\.|alias\.|protocol\.|url\.|remote\.|include|sequence\.editor|uploadpack\.|receive\.|http\.|filter\.)/i

const args = process.argv.slice(2)
const refuse = (why) => {
  process.stderr.write('yoda-runner: git ' + args.join(' ').slice(0, 200) + ' refused: ' + why + (STRICT ? '. In this run git only reads the checkouts' + (RO.repos.length ? ': git -C ./' + RO.repos[0].name + ' log, show, diff, status, blame, grep or merge-base' : '') + '.\n' : '. In a code run git works only inside the worktree.\n'))
  process.exit(128)
}

// Where a path really is, as git (the system) resolves it: through symbolic links, with .. taken after each link
// (never lexically first: sub/link/../x is x beside the link's target). realpathSync.native is the system's realpath;
// Node's own realpathSync collapses .. lexically first. A path that does not exist yet: the real path of
// its nearest existing parent, then the rest.
function canon(p) {
  if (existsSync(p)) {
    try { return realpathSync.native(p) } catch {}
  }
  const abs = p.startsWith('/') ? p : here + '/' + p
  let cur = abs
  const rest = []
  while (cur.length > 1 && !existsSync(cur)) {
    const at = cur.lastIndexOf('/')
    rest.unshift(cur.slice(at + 1))
    cur = at > 0 ? cur.slice(0, at) : '/'
  }
  let base = cur
  try { base = realpathSync.native(cur) } catch {}
  return path.resolve(base, ...rest)
}
// The folder git works in: the current one, moved by each -C in turn.
let here = process.cwd()
let roots = ROOTS
const inside = (p) => {
  const c = canon(p)
  return roots.some((r) => c === r || c.startsWith(r + path.sep))
}
// Only what exists on disk can be read: an argument naming an existing file or folder outside the run's folders is
// refused (symbolic links followed); text that only looks like a path (a message, a pattern starting with /) is not.
// A relative path is looked up from the folder git works in and from the repository's top (git reads some paths
// from there): outside from either, it is refused.
let tops = null
const repoTops = () => {
  if (tops) return tops
  const t = spawnSync(REAL, ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' })
  tops = t.status === 0 && t.stdout.trim() ? [t.stdout.trim()] : []
  return tops
}
const checkPath = (v, what) => {
  if (!v || v === '-') return
  if (v.startsWith('~')) refuse(what + ' ' + v + ' is outside the worktree')
  const bases = v.startsWith('/') ? [''] : [here, ...repoTops()]
  for (const b of bases) {
    const p = b ? b + '/' + v : v
    if (existsSync(p) && !inside(p)) refuse(what + ' ' + v + ' is outside the worktree')
  }
}
// Harmless options that are also a prefix of a refused one: git takes an exact name as itself.
const EXACT_OK = { blame: ['ignore-rev'], diff: ['text'], log: ['text'], show: ['text'], grep: ['text'] }
const forbiddenLong = (cmd, name) =>
  (EXACT_OK[cmd] ?? []).includes(name) ? undefined : [...FORBIDDEN_LONG, ...(FORBIDDEN_BY_CMD[cmd] ?? [])].find((f) => name.length > 0 && f.startsWith(name))
const textLong = (cmd, name) => (TEXT_LONG[cmd] ?? []).includes(name)

// Global options, before the command.
let i = 0
while (i < args.length && args[i].startsWith('-')) {
  const a = args[i]
  if (STRICT && !['-C', '--no-pager', '-P', '--no-optional-locks', '--version'].includes(a)) refuse(a.split('=')[0] + ': only -C and --no-pager go before the command')
  const takeValue = () => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i])
  // 1.80.0: a code run's git works in the run's repository only.
  if (PIN && (a === '-C' || a.startsWith('--git-dir') || a.startsWith('--work-tree') || a === '--bare')) refuse(a.split('=')[0] + ': git works in the run\'s own repository')
  if (a === '-C') {
    const d = args[++i] ?? ''
    if (d) {
      checkPath(d, 'folder')
      here = canon(d.startsWith('/') ? d : here + '/' + d)
    }
  }
  else if (a === '-c') {
    const kv = args[++i] ?? ''
    if (RISKY_CONFIG.test(kv.split('=')[0])) refuse('config ' + kv.split('=')[0] + ' may run a program')
  } else if (a.startsWith('--config-env')) {
    const kv = takeValue() ?? ''
    if (RISKY_CONFIG.test(kv.split('=')[0])) refuse('config ' + kv.split('=')[0] + ' may run a program')
  } else if (a.startsWith('--exec-path')) {
    if (a.includes('=')) refuse('--exec-path')
  } else if (a.startsWith('--git-dir') || a.startsWith('--work-tree')) {
    checkPath(takeValue() ?? '', a.split('=')[0])
  } else if (a === '--namespace' || a === '--super-prefix' || a === '--list-cmds') i++
  i++
}
const cmd = args[i]

let repo = null
let moved = false
if (RO) {
  const of = (dir) => RO.repos.find((r) => dir === r.workTree || dir.startsWith(r.workTree + path.sep)) ?? null
  repo = of(canon(here))
  if (STRICT && cmd !== undefined && cmd !== 'version') {
    if (!READS.has(cmd)) refuse(cmd + ' is not a command that only reads')
    // One checkout, and no folder named: that one.
    if (!repo && RO.repos.length === 1 && !args.slice(0, i).includes('-C')) {
      repo = RO.repos[0]
      here = repo.workTree
      moved = true
    }
    if (!repo) refuse('this folder is not one of the checkouts (' + RO.repos.map((r) => './' + r.name).join(', ') + ')')
    roots = [repo.workTree]
  }
}
// A .env file is never shown: not by name, and (below) not among other files.
const ENV_ARG = /(^|[^A-Za-z0-9_.-])\.env(?![A-Za-z0-9_-]|\.(example|sample)(?![A-Za-z0-9_.-]))/i
const CONTENT = new Set(['log', 'show', 'diff', 'status', 'grep'])
const leaveOut = []
if (repo && READS.has(cmd)) {
  const rest = args.slice(i + 1)
  for (const a of rest) {
    if (/^:(!|\^|\((top,)?exclude)/.test(a)) continue
    if (ENV_ARG.test(a)) refuse(a + ' names a .env file, whose values are never shown')
    if (STRICT && /^--stdin(=|$)/.test(a)) refuse('--stdin')
  }
  if (repo.env && CONTENT.has(cmd)) {
    for (const a of rest) {
      if (/^--full-d/.test(a)) refuse('--full-diff would show the .env files this repository holds')
      if (a.startsWith('-') || a.includes(':')) continue
      const t = spawnSync(REAL, ['cat-file', '-t', a + '^{}'], { cwd: here, encoding: 'utf8' })
      if (t.status === 0 && t.stdout.trim() === 'blob') refuse(a + ' is a file\'s content without its name (this repository holds a .env file): name it as <commit>:<path>')
    }
    if (!rest.includes('--')) leaveOut.push('--')
    leaveOut.push(':(top,exclude,glob,icase)**/.env', ':(top,exclude,glob,icase)**/.env.*')
  }
}

// 1.80.0: a code run may list branches; creating one is harmless, but never deleting, moving, copying or forcing one,
// or pointing one at another upstream (short options may be clustered: -df).
if (cmd === 'branch') {
  for (const a of args.slice(i + 1)) {
    if (a === '--') break
    if (/^--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|track|no-track)(=|$)/.test(a)) refuse(a.split('=')[0])
    if (/^-[A-Za-z]+$/.test(a) && /[dDmMcCfut]/.test(a.slice(1))) refuse(a)
  }
}

if (cmd && (GUARDED.has(cmd) || (STRICT && READS.has(cmd)))) {
  if (!inside(here)) refuse('the folder ' + here + ' is outside the worktree')
  const rest = args.slice(i + 1)
  // Every argument that reads as a long option, the ones taken as another option's value too (git diff -L
  // --output=<file>: git opens the file before it fails): a message or pattern that reads so is refused as well.
  for (const a of rest) {
    if (!a.startsWith('--') || a === '--') continue
    const eq = a.indexOf('=')
    const bad = forbiddenLong(cmd, (eq >= 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase())
    if (bad) refuse('--' + bad)
  }
  let paths = false
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j]
    if (paths) { checkPath(a, 'path'); continue }
    if (a === '--') { paths = true; continue }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase()
      const bad = forbiddenLong(cmd, name)
      if (bad) refuse('--' + bad)
      if (eq < 0 && textLong(cmd, name)) { j++; continue }
      if (eq >= 0 && !textLong(cmd, name)) checkPath(a.slice(eq + 1), '--' + name)
      continue
    }
    if (a.startsWith('-') && a.length > 1) {
      const sh = SHORT[cmd]
      if (sh) {
        // A cluster of short options, as git reads it: a letter that takes a value takes the rest of the cluster, or
        // the next argument.
        for (let k = 1; k < a.length; k++) {
          const c = a[k]
          if (sh.refuse.includes(c)) refuse('-' + c)
          if (sh.value.includes(c)) {
            if (k === a.length - 1) j++
            break
          }
          if (sh.optional.includes(c)) break
        }
      } else if (a.length > 2) checkPath(a.slice(2), a.slice(0, 2))
      continue
    }
    checkPath(a, 'path')
  }
}

const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: GLOBAL }
delete env.GIT_DIR
delete env.GIT_WORK_TREE
delete env.GIT_COMMON_DIR
delete env.GIT_INDEX_FILE
delete env.GIT_OBJECT_DIRECTORY
delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
// Security review of PR #191 (M2): git's own variables that name a program win over the -c settings above.
for (const k of ['GIT_EXTERNAL_DIFF', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND', 'GIT_ASKPASS', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR']) delete env[k]
env.GIT_PAGER = 'cat'
env.GIT_EDITOR = 'false'
env.GIT_SEQUENCE_EDITOR = 'false'
if (PIN && !UNPINNED.has(cmd)) {
  env.GIT_DIR = PIN.gitDir
  env.GIT_WORK_TREE = PIN.workTree
  env.GIT_CEILING_DIRECTORIES = path.dirname(PIN.workTree)
}
if (STRICT && repo) {
  env.GIT_DIR = repo.gitDir
  env.GIT_WORK_TREE = repo.workTree
  env.GIT_CEILING_DIRECTORIES = path.dirname(repo.workTree)
  env.GIT_OPTIONAL_LOCKS = '0'
}
if (repo) for (const k of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) delete env[k]
// 1.82.0: the network, through the runner (its credentials, never the agent's): only the task branch.
if (BROKER && PIN && (cmd === 'fetch' || cmd === 'pull' || cmd === 'push')) {
  const TASK = BROKER.branch
  const DEF = BROKER.defaultBranch
  const rest = args.slice(i + 1)
  const isBranch = (r, b) => r === b || r === 'refs/heads/' + b
  const fail = (m) => {
    process.stderr.write('yoda-runner: git ' + cmd + ': ' + m + '\n')
    process.exit(1)
  }
  const ask = (req) => new Promise((resolve) => {
    let buf = ''
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolve(v)
    }
    const sock = createConnection(BROKER.socket)
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'))
    sock.on('data', (d) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try { finish(JSON.parse(buf.slice(0, nl))) } catch { finish({ ok: false, message: 'the runner gave an answer git could not read' }) }
    })
    sock.on('error', () => finish({ ok: false, message: 'the runner is not reachable' }))
    sock.on('close', () => finish({ ok: false, message: 'the runner closed without an answer' }))
  })
  const head = () => spawnSync(REAL, [...HARDEN, 'symbolic-ref', '--quiet', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim()
  const pos = []
  if (cmd === 'fetch') {
    for (const a of rest) {
      if (['-q', '--quiet', '-v', '--verbose', '-p', '--prune', '--no-tags', '--all', '--no-recurse-submodules'].includes(a)) continue
      if (a.startsWith('-')) refuse(a + ': the runner fetches the origin\'s branches itself')
      pos.push(a)
    }
    if (pos.length && pos[0] !== 'origin') refuse('only origin, through the runner')
    for (const r of pos.slice(1)) if (!isBranch(r, TASK) && !isBranch(r, DEF)) refuse(r + ': only ' + TASK + ' or ' + DEF)
    const a = await ask({ op: 'fetch' })
    if (!a.ok) fail(a.message)
    process.exit(0)
  }
  if (cmd === 'pull') {
    let rebase = false
    let ff = null
    for (const a of rest) {
      if (a === '--rebase' || a === '-r' || a === '--rebase=true') rebase = true
      else if (a === '--no-rebase' || a === '--rebase=false') rebase = false
      else if (a === '--ff-only' || a === '--no-ff' || a === '--ff') ff = a
      else if (['--no-edit', '-q', '--quiet', '-v', '--verbose', '--no-tags', '--stat', '--no-stat', '-n'].includes(a)) continue
      else if (a.startsWith('-')) refuse(a + ': git pull takes --rebase, --no-rebase, --ff-only, --no-ff or --no-edit here')
      else pos.push(a)
    }
    if (pos.length > 2 || (pos.length && pos[0] !== 'origin')) refuse('git pull [origin [' + TASK + ' | ' + DEF + ']]')
    const b = pos[1] ? pos[1].replace(/^refs\/heads\//, '') : TASK
    if (b !== TASK && b !== DEF) refuse(pos[1] + ': only ' + TASK + ' or ' + DEF)
    if (head() !== 'refs/heads/' + TASK) fail('HEAD is not on ' + TASK)
    const a = await ask({ op: 'fetch' })
    if (!a.ok) fail(a.message)
    // Security re-review of PR #163, A3: the runner looked at what the pull would bring in.
    const out = a.linksOut && Array.isArray(a.linksOut[b]) ? a.linksOut[b] : null
    if (!out) fail('the runner did not say what origin/' + b + ' would bring in')
    if (out.length) fail('origin/' + b + ' holds links that point out of the run\'s folders (' + out.slice(0, 3).join(', ') + '): a person decides that merge')
    const ref = 'refs/remotes/origin/' + b
    if (spawnSync(REAL, [...HARDEN, 'rev-parse', '--verify', '--quiet', ref], { env }).status !== 0) fail('the origin has no branch ' + b + ' (name one: git pull origin ' + DEF + ')')
    const r = spawnSync(REAL, [...HARDEN, ...(rebase ? ['rebase', ref] : ['merge', '--no-edit', ...(ff ? [ff] : []), ref])], { stdio: 'inherit', env })
    process.exit(r.status ?? 1)
  }
  // push: HEAD to the task branch on origin, a fast-forward or --force-with-lease; nothing else.
  let lease = false
  let expect
  for (const a of rest) {
    if (['-q', '--quiet', '-v', '--verbose', '-u', '--set-upstream', '--no-verify', '--force-if-includes', '--progress', '--no-progress'].includes(a)) continue
    if (a === '--force-with-lease') {
      lease = true
      continue
    }
    if (a.startsWith('--force-with-lease=')) {
      const v = a.slice('--force-with-lease='.length)
      const c = v.indexOf(':')
      if (!isBranch(c < 0 ? v : v.slice(0, c), TASK)) refuse(a + ': a lease only on ' + TASK)
      if (c >= 0) {
        const e = v.slice(c + 1)
        if (e === '') expect = null
        else if (/^[0-9a-f]{40,64}$/.test(e)) expect = e
        else refuse(a + ': give the lease as the full commit id')
      }
      lease = true
      continue
    }
    if (a.startsWith('-')) refuse('git push ' + a + ': the agent pushes only its own branch, a fast-forward or --force-with-lease (no --force, --delete, --tags, --all or --mirror)')
    pos.push(a)
  }
  if (pos.length && pos[0] !== 'origin') refuse('only origin, through the runner')
  if (pos.length > 2) refuse('one refspec: HEAD or ' + TASK)
  const spec = pos[1] ?? 'HEAD'
  if (spec.startsWith('+')) refuse(spec + ': a + refspec is a plain force push (use --force-with-lease)')
  const c = spec.indexOf(':')
  const src = c < 0 ? spec : spec.slice(0, c)
  const dst = c < 0 ? spec : spec.slice(c + 1)
  if (!(src === 'HEAD' || isBranch(src, TASK)) || !((c < 0 && dst === 'HEAD') || isBranch(dst, TASK))) refuse(spec + ': only HEAD to ' + TASK)
  const a = await ask(expect === undefined ? { op: 'push', lease } : { op: 'push', lease, expect })
  if (!a.ok) fail(a.message)
  if (a.message) process.stderr.write('To origin (through the runner)\n   ' + a.message + '\n')
  process.exit(0)
}
const run = cmd === undefined ? args : [...args.slice(0, i), ...HARDEN, cmd, ...(NO_DRIVERS[cmd] ?? []), ...args.slice(i + 1), ...leaveOut]
const r = spawnSync(REAL, run, { stdio: 'inherit', env, ...(moved ? { cwd: here } : {}) })
if (r.error) { process.stderr.write('yoda-runner: cannot run git: ' + r.error.message + '\n'); process.exit(127) }
if (r.signal) process.kill(process.pid, r.signal)
process.exit(r.status ?? 1)
`

const isExecutable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK)
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** The git the PATH finds, skipping `skip` (the wrapper's own folder). */
export function findGit(path: string | undefined, skip?: string): string | null {
  for (const d of (path ?? '').split(delimiter)) {
    if (!d || d === skip) continue
    const p = join(d, 'git')
    if (isExecutable(p)) return p
  }
  return null
}

const realOrSelf = (p: string): string => {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

/** A single-quoted shell word. */
const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

export type GitGuardOptions = {
  /** A code run's own repository (the pin), and its broker. */
  repo?: string
  broker?: { socket: string; branch: string; defaultBranch: string }
  /** 1.122.2: an agent task's checkouts. `strict`: it has no commands of its own, so git only reads. */
  readOnly?: { strict: boolean; repos: { dir: string; /** Its history holds a .env file (or that could not be read). */ env: boolean }[] }
}

/**
 * Writes the wrapper for one run: a temporary folder with `git` (a shell script starting the guard with the node that
 * runs this runner) and the guard. `roots`: the worktree and the run's other folders. Returns the environment with the
 * folder first on PATH, and a cleanup; null when the PATH has no git (nothing to guard).
 */
export async function installGitGuard(env: NodeJS.ProcessEnv, roots: string[], opts: GitGuardOptions = {}): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> } | null> {
  const real = findGit(env.PATH)
  if (!real) return null
  const bin = await mkdtemp(join(tmpdir(), 'yoda-runner-git-'))
  const guard = join(bin, 'git-guard.mjs')
  // 1.80.0: the run's repository, read now, before the agent can change anything in its worktree.
  const readRepo = async (dir: string): Promise<{ gitDir: string; workTree: string }> => {
    const r = spawnSync(real, ['-c', 'safe.bareRepository=explicit', 'rev-parse', '--absolute-git-dir', '--show-toplevel'], { cwd: dir, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CEILING_DIRECTORIES: dirname(realOrSelf(dir)) }, encoding: 'utf8' })
    const [gitDir, workTree] = r.status === 0 ? r.stdout.trim().split('\n') : []
    if (!gitDir || !workTree) {
      await rm(bin, { recursive: true, force: true })
      throw new Error(`the run's repository could not be read at ${dir}: ${(r.stderr ?? '').trim().slice(0, 200)}`)
    }
    return { gitDir: realOrSelf(gitDir), workTree: realOrSelf(workTree) }
  }
  const pin = opts.repo ? await readRepo(opts.repo) : null
  const repos: { name: string; gitDir: string; workTree: string; env: boolean }[] = []
  for (const r of opts.readOnly?.repos ?? []) repos.push({ name: basename(r.dir), ...(await readRepo(r.dir)), env: r.env })
  const ro = opts.readOnly ? { strict: opts.readOnly.strict, repos } : null
  // The owner's name and e-mail, for the agent's commits; nothing else of their global config.
  const ident = (k: string) => spawnSync(real, ['config', '--get', k], { cwd: bin, env, encoding: 'utf8' }).stdout?.trim() ?? ''
  const global = join(bin, 'gitconfig')
  const user = [['name', ident('user.name')], ['email', ident('user.email')]].filter(([, v]) => v && !/[\n"\\]/.test(v!))
  await writeFile(global, user.length ? `[user]\n${user.map(([k, v]) => `\t${k} = "${v}"\n`).join('')}` : '', { mode: 0o400 })
  const src = GIT_GUARD_SOURCE.replace('__REAL__', JSON.stringify(real))
    .replace('__ROOTS__', JSON.stringify([...new Set(roots.map(realOrSelf))]))
    .replace('__PIN__', JSON.stringify(pin))
    .replace('__GLOBAL__', JSON.stringify(global))
    .replace('__RO__', () => JSON.stringify(ro))
    .replace('__BROKER__', JSON.stringify(opts.broker && pin ? opts.broker : null))
  await writeFile(guard, src, { mode: 0o500 })
  await writeFile(join(bin, 'git'), `#!/bin/sh\nexec ${sh(process.execPath)} ${sh(guard)} "$@"\n`, { mode: 0o500 })
  await chmod(join(bin, 'git'), 0o500)
  return {
    env: { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ''}` },
    cleanup: () => rm(bin, { recursive: true, force: true }),
  }
}
