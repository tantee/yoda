import { existsSync, realpathSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { normalizedCommand, readCommand, unwrapCommand, type ShellSegment } from '@yoda/shared'
import { redactCommand } from './build-tools.js'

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
export type LocalVerdict = { verdict: 'allow' | 'deny' | 'escalate'; why: string; normalized: string }

/** The run's folders: where the agent may read (`roots`) and write (`writable`). The first root is the worktree. */
export type SupervisorScope = { worktree: string; roots: string[]; writable: string[] }

const canon = (p: string): string => {
  if (existsSync(p)) {
    try {
      return realpathSync.native(p)
    } catch {
      /* fall through */
    }
  }
  // The real path of the nearest existing parent, then the rest.
  let cur = resolve(p)
  const rest: string[] = []
  while (cur !== '/' && !existsSync(cur)) {
    rest.unshift(cur.slice(cur.lastIndexOf('/') + 1))
    cur = cur.slice(0, cur.lastIndexOf('/')) || '/'
  }
  let base = cur
  try {
    base = realpathSync.native(cur)
  } catch {
    /* keep */
  }
  return resolve(base, ...rest)
}
const within = (p: string, roots: string[]) => {
  const c = canon(p)
  return roots.some((r) => c === r || c.startsWith(r + sep))
}

/** Read-only commands the policy allows inside the run's folders (each checked for options that write or run). */
const READ_ONLY = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'printf', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'comm', 'file', 'stat', 'tree', 'basename',
  'dirname', 'realpath', 'readlink', 'jq', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'true', 'false', 'test', '[', 'which', 'nl', 'column', 'paste', 'du',
  'md5sum', 'shasum', 'sha256sum', 'sha1sum', 'od', 'xxd', 'hexdump', 'strings', 'cd', 'sed', 'awk',
])
/** Options that make a read-only command write a file or run a program: such a call is not read-only. */
const RISKY_OPTIONS: Record<string, RegExp> = {
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
  rg: /^--pre(=|$)|^--pre-glob/,
  sort: /^(-o|--output|--compress-program)/,
  tree: /^-o$/,
  xxd: /^-r$/,
}
/** `sed -n '<lines>p' file…` only (a print of lines); any other sed script can write files or run commands. */
const SED_PRINT = /^(\d+|\$)(,(\d+|\$))?p$/

/** Git commands that only read, and the ones that change the worktree and its branch (never the remote). */
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'grep', 'blame', 'rev-parse', 'ls-files', 'shortlog', 'describe', 'cat-file', 'merge-base', 'ls-tree', 'diff-tree', 'check-ignore', 'show-ref', 'whatchanged', 'rev-list', 'count-objects'])
const GIT_WORK = new Set(['add', 'commit', 'restore', 'rm', 'mv'])
/** Never, whoever asks: pushing, the remote, git's config, credentials, rewriting refs. The runner pushes itself. */
const GIT_NEVER = new Set(['push', 'remote', 'config', 'credential', 'credential-cache', 'credential-store', 'update-ref', 'filter-branch', 'filter-repo', 'replace', 'send-email', 'daemon', 'http-push', 'svn', 'p4', 'submodule', 'worktree', 'symbolic-ref', 'update-index', 'gc', 'prune', 'reflog'])
/** `git branch` options that only list (anything else creates, moves or deletes a branch). */
const BRANCH_LIST = /^(--show-current|--list|-l|-a|--all|-r|--remotes|-v|-vv|--verbose|--no-color|--color(=.*)?|--column(=.*)?|--no-column|--sort=.*|--format=.*|--contains|--no-contains|--merged|--no-merged|--points-at|--abbrev=.*|--no-abbrev|-i|--ignore-case)$/
const BRANCH_DESTROY = /^(-d|-D|--delete|-m|-M|--move|-c|-C|--copy|-f|--force|-u|--set-upstream-to(=.*)?|--unset-upstream|--edit-description)$/

/** A file tool's path (Read, Edit, …) inside the run's folders, else null. */
const toolPath = (input: Record<string, unknown>) => (['file_path', 'path', 'notebook_path'].map((k) => input[k]).find((v) => typeof v === 'string') as string | undefined) ?? null

const FILE_READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS'])
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * The runner's own written policy for one call the rules did not decide: `allow`, `deny` (with the reason the agent
 * reads) or `escalate` (core decides). Pure: the file system is read only to resolve paths.
 */
export function judgeLocally(req: PromptRequest, scope: SupervisorScope): LocalVerdict {
  const roots = [...new Set(scope.roots.map(canon))]
  const writable = [...new Set(scope.writable.map(canon))]
  const tool = req.tool_name
  if (FILE_READ_TOOLS.has(tool) || FILE_WRITE_TOOLS.has(tool)) {
    const p = toolPath(req.input)
    const where = p ? (isAbsolute(p) ? p : join(scope.worktree, p)) : scope.worktree
    const ok = within(where, FILE_WRITE_TOOLS.has(tool) ? writable : roots)
    const normalized = `${tool} ${p ?? '.'}`
    if (ok) return { verdict: 'allow', why: 'inside the run\'s folders', normalized }
    return { verdict: 'deny', why: `${p ?? '.'} is outside this run's folders: a code run's agent reads and writes only its worktree and the folders the runner added`, normalized }
  }
  if (tool !== 'Bash') return { verdict: 'deny', why: `${tool} is not available to a code run's agent`, normalized: tool }
  const command = typeof req.input.command === 'string' ? req.input.command : ''
  const normalized = normalizedCommand(command)
  if (!command.trim()) return { verdict: 'deny', why: 'an empty command', normalized }
  const read = readCommand(command)
  if (!read.ok) return { verdict: 'escalate', why: `the runner's policy does not read ${read.why}`, normalized }
  let escalate: string | null = null
  for (const seg of read.segments) {
    const v = judgeSegment(seg, scope.worktree, roots, writable)
    if (v.verdict === 'deny') return { verdict: 'deny', why: v.why, normalized }
    if (v.verdict === 'escalate' && !escalate) escalate = v.why
  }
  // `&` leaves a process running after the call: a person or the AI decides.
  if (!escalate && read.operators.includes('&')) escalate = 'it leaves a process running in the background'
  return escalate ? { verdict: 'escalate', why: escalate, normalized } : { verdict: 'allow', why: 'reads, or works with git, inside the worktree', normalized }
}

function judgeSegment(seg: ShellSegment, worktree: string, roots: string[], writable: string[]): { verdict: 'allow' | 'deny' | 'escalate'; why: string } {
  const { argv, absolute } = unwrapCommand(seg.argv)
  const name = argv[0] ?? ''
  const base = name.slice(name.lastIndexOf('/') + 1)
  // Redirections: to /dev/null or another stream, a file inside the writable folders, from a file inside the run's.
  for (const r of seg.redirects) {
    if (r.target.startsWith('&') || r.target === '/dev/null') continue
    if (r.target.startsWith('~')) return { verdict: 'deny', why: `${r.target} is outside this run's folders` }
    const p = resolve(worktree, r.target)
    if (!within(p, r.op.includes('<') ? roots : writable)) return { verdict: 'deny', why: `${r.target} is outside this run's folders` }
  }
  if (!argv.length) return { verdict: 'escalate', why: 'it only sets variables' }
  if (base === 'git' && absolute) return { verdict: 'deny', why: `run git by name (\`git ${argv.slice(1, 3).join(' ')}\`), not as ${name}: the runner's git, first on the PATH, keeps git inside the worktree` }
  if (seg.assigns.length) return { verdict: 'escalate', why: 'it sets environment variables for the command' }
  if (absolute) return { verdict: 'escalate', why: `it runs a program by its path (${name})` }
  // Paths: none outside the run's folders (an existing file or folder, a ~ path, or one that climbs out with ..).
  const outside = argv.slice(1).find((a) => pathOutside(a, worktree, roots))
  if (outside) return { verdict: 'deny', why: `${outside} is outside this run's folders: a code run's agent works only in its worktree and the folders the runner added` }
  if (base === 'git') return judgeGit(argv, worktree, roots)
  if (base === 'yoda-check') return { verdict: 'allow', why: 'the runner\'s sandboxed checks' }
  if (READ_ONLY.has(base)) {
    if (base === 'awk') return { verdict: 'escalate', why: 'awk can run programs and write files' }
    if (base === 'sed') {
      const words = argv.slice(1)
      const ok = words.includes('-n') && words.every((w) => w === '-n' || !w.startsWith('-')) && words.some((w) => SED_PRINT.test(w))
      return ok ? { verdict: 'allow', why: 'prints lines' } : { verdict: 'escalate', why: 'a sed script can write files or run commands' }
    }
    const risky = RISKY_OPTIONS[base]
    const bad = risky && argv.slice(1).find((a) => risky.test(a))
    if (bad) return { verdict: 'escalate', why: `${base} ${bad} writes files or runs a program` }
    return { verdict: 'allow', why: 'reads inside the run\'s folders' }
  }
  return { verdict: 'escalate', why: `${base} is not a command the runner's policy decides` }
}

/** A path argument that names a place outside the run's folders. Text that only looks like a path, and does not exist, is not one. */
function pathOutside(arg: string, worktree: string, roots: string[]): boolean {
  let a = arg
  // `--file=<path>`, `-I<dir>`: the value.
  const eq = a.startsWith('-') ? a.indexOf('=') : -1
  if (eq > 0) a = a.slice(eq + 1)
  else if (a.startsWith('-')) return false
  if (!a) return false
  if (a.startsWith('~')) return true
  // A glob: the folder before its first wildcard.
  const g = a.search(/[*?[]/)
  if (g >= 0) a = a.slice(0, a.lastIndexOf('/', g) + 1) || '.'
  const p = resolve(worktree, a)
  // `..` that climbs out of the worktree, read from the worktree (the agent's shell may be in a subfolder).
  if (/(^|\/)\.\.(\/|$)/.test(a) && !within(p, roots)) return true
  if (!existsSync(p)) return false
  return !within(p, roots)
}

function judgeGit(argv: string[], worktree: string, roots: string[]): { verdict: 'allow' | 'deny' | 'escalate'; why: string } {
  let i = 1
  // Global options: -C inside the run's folders and --no-pager; anything else that moves git or sets config escalates.
  while (i < argv.length && argv[i]!.startsWith('-')) {
    const a = argv[i]!
    if (a === '-C') {
      const d = argv[i + 1] ?? ''
      if (!within(resolve(worktree, d), roots)) return { verdict: 'deny', why: `git -C ${d} is outside this run's folders` }
      i += 2
      continue
    }
    if (a === '--no-pager' || a === '-P' || a === '--no-optional-locks') {
      i++
      continue
    }
    return { verdict: 'escalate', why: `git ${a} changes where or how git works` }
  }
  const sub = argv[i] ?? ''
  const rest = argv.slice(i + 1)
  if (GIT_NEVER.has(sub)) return { verdict: 'deny', why: `git ${sub} is not for the agent: the runner pushes the branch itself, and the remote and git's settings stay as they are` }
  if (rest.some((a) => a === '--force' || a.startsWith('--force-') || a === '--force-with-lease')) return { verdict: 'deny', why: 'git with --force is not for the agent' }
  if (GIT_READ.has(sub)) return { verdict: 'allow', why: 'git reads the worktree' }
  if (GIT_WORK.has(sub)) {
    if (sub === 'commit' && rest.some((a) => a === '--amend' || a.startsWith('--fixup') || a.startsWith('--squash'))) return { verdict: 'escalate', why: 'git commit --amend rewrites a commit' }
    return { verdict: 'allow', why: `git ${sub} on the run's branch, inside the worktree` }
  }
  if (sub === 'branch') {
    if (rest.some((a) => BRANCH_DESTROY.test(a))) return { verdict: 'deny', why: 'deleting, moving or forcing a branch is not for the agent: it works on the run\'s branch' }
    if (rest.every((a) => BRANCH_LIST.test(a) || (!a.startsWith('-') && rest.some((o) => /^--(no-)?(contains|merged|points-at)$/.test(o))))) return { verdict: 'allow', why: 'lists branches' }
    return { verdict: 'escalate', why: 'git branch that makes a branch' }
  }
  return { verdict: 'escalate', why: `git ${sub || '(no command)'} is not one the runner's policy decides` }
}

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

/** The MCP server name and tool Claude Code is given (`--permission-prompt-tool`). */
export const SUPERVISOR_SERVER = 'yoda_supervisor'
export const SUPERVISOR_TOOL = `mcp__${SUPERVISOR_SERVER}__approve`

/** What the supervisor decided in a run, per distinct call (reported to core at the end: `report_tool_decisions`). */
export type DecisionTally = Map<string, { tool: string; command: string; decision: 'allow' | 'deny'; why: string; count: number }>

export type Escalate = (req: PromptRequest, local: LocalVerdict) => Promise<PromptAnswer>

export type Supervisor = {
  /** The stdio MCP server entry for Claude Code's MCP config. */
  server: { type: 'stdio'; command: string; args: string[] }
  tool: string
  /** The runner policy's own decisions (allow / deny), for the run's report. */
  local: DecisionTally
  close: () => Promise<void>
}

/**
 * Starts the supervisor of one run: a private folder (0700) with the socket and the MCP program. `escalate` decides
 * what the runner's policy does not (core, then a person); it must answer within the run's time.
 */
export async function startSupervisor(scope: SupervisorScope, escalate: Escalate, log: (line: string) => void = () => {}): Promise<Supervisor> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-sup-'))
  await chmod(dir, 0o700)
  const program = join(dir, 'supervisor.mjs')
  await writeFile(program, SUPERVISOR_MCP_SOURCE, { mode: 0o400 })
  const socket = join(dir, 's.sock')
  const local: DecisionTally = new Map()
  const tally = (tool: string, command: string, decision: 'allow' | 'deny', why: string) => {
    const shown = redactCommand(command.replace(/\s+/g, ' ').trim()).slice(0, 300) || tool
    const key = `${tool}\0${shown}\0${decision}`
    const t = local.get(key)
    if (t) t.count++
    else local.set(key, { tool, command: shown, decision, why: why.slice(0, 300), count: 1 })
  }
  const answer = async (req: PromptRequest): Promise<PromptAnswer> => {
    const v = judgeLocally(req, scope)
    if (v.verdict === 'allow') {
      tally(req.tool_name, v.normalized, 'allow', v.why)
      return { behavior: 'allow', updatedInput: req.input }
    }
    if (v.verdict === 'deny') {
      tally(req.tool_name, v.normalized, 'deny', v.why)
      log(`supervisor: refused ${req.tool_name} ${redactCommand(v.normalized).slice(0, 160)}: ${v.why}`)
      return { behavior: 'deny', message: `Refused by the runner's policy: ${v.why}.` }
    }
    try {
      return await escalate(req, v)
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      return { behavior: 'deny', message: `Not run: the approval could not be asked for (${why.slice(0, 200)}). Carry on without it, or say in your summary what you needed.` }
    }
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
        const raw = JSON.parse(line) as Partial<PromptRequest>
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
    local,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((res) => server.close(() => res()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** A path for the task, relative to the worktree when inside it. */
export const shownCwd = (worktree: string, cwd: string) => {
  const r = relative(worktree, cwd)
  return !r ? '.' : r.startsWith('..') ? cwd : r
}
