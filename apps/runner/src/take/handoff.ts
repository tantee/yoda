import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { skippedCheckLine, type HandBackCheck, type HandBackInput, type HandBackRepo, type HandBackResult, type HandoffBundle, type HandoffRedeemed } from '@yoda/shared'
import { RUNNER_VERSION, RUNNER_VERSION_HEADER } from '../version.js'

/**
 * `yoda-runner take | sync | status | hand-back | release | mcp-header` (docs/design/code-agent-handoff.md §4): work a
 * Yoda task in the developer's own code agent. Nothing here uses the runner's config or token: a one-time code from
 * the task page becomes a task-scoped handoff token, kept in a 0600 file outside the work folder.
 */

export const HANDOFF_COMMANDS = new Set(['take', 'sync', 'status', 'hand-back', 'release', 'mcp-header'])

const AGENTS = ['claude', 'codex', 'opencode', 'cursor', 'orca', 'none'] as const
type Agent = (typeof AGENTS)[number]

export type RunResult = { code: number | null; stdout: string; stderr: string }

export type HandoffIo = {
  stdout(s: string): void
  stderr(s: string): void
  /** Where the CLI keeps its state (`$YODA_HOME`, else `~/.config/yoda`). */
  stateDir: string
  /** Where work folders go by default (`$YODA_WORK_ROOT`, else `~/yoda-work`). */
  workRoot: string
  cwd: string
  env: NodeJS.ProcessEnv
  fetch: typeof fetch
  /** Runs a command and collects its output (git, checks, orca). */
  run(cmd: string, args: string[], o: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<RunResult>
  /** Starts an interactive program in the terminal (claude, codex, opencode) and waits for it. */
  interactive(cmd: string, args: string[], o: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<number | null>
  confirm(question: string): Promise<boolean>
}

export function defaultIo(): HandoffIo {
  return {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    stateDir: process.env.YODA_HOME || join(homedir(), '.config', 'yoda'),
    workRoot: process.env.YODA_WORK_ROOT || join(homedir(), 'yoda-work'),
    cwd: process.cwd(),
    env: process.env,
    fetch: globalThis.fetch,
    run: (cmd, args, o) =>
      new Promise((done) => {
        execFile(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, timeout: o.timeoutMs ?? 0, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 127) : 0
          done({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) })
        })
      }),
    interactive: (cmd, args, o) =>
      new Promise((done) => {
        const child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: 'inherit' })
        child.on('error', () => done(127))
        child.on('exit', (code) => done(code))
      }),
    confirm: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        return /^y(es)?$/i.test((await rl.question(`${q} (y/N) `)).trim())
      } finally {
        rl.close()
      }
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// State

/** What the CLI keeps per handoff (0600, outside the work folder). The only place the token is written. */
type HandoffState = {
  handoffId: string
  token: string
  coreUrl: string
  folder: string
  branch: string
  agent: Agent
  repos: { repoId: string; path: string; folder: string; planned: boolean; base: string | null; devProfile: Record<string, unknown> | null; devProfileLeftOut?: string[] }[]
  takenAt: string
}

/** The work folder's own marker (no token): which handoff it belongs to. */
type FolderMarker = { handoffId: string; taskId: string; workItemKey: string; title: string; branch: string; portalUrl: string; coreUrl: string }

const statePath = (io: HandoffIo, id: string) => join(io.stateDir, 'handoffs', `${id}.json`)

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, content, { mode: 0o600 })
  chmodSync(path, 0o600)
}

const HANDOFF_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function loadState(io: HandoffIo, id: string): HandoffState {
  // A marker or flag names a file under the state folder: an id only, never a path (security review L2).
  if (!HANDOFF_ID.test(id)) throw new CliError(`Not a handoff id: ${id.slice(0, 80)}`)
  const p = statePath(io, id)
  if (!existsSync(p)) throw new CliError(`ไม่พบสิทธิ์ของงานนี้บนเครื่องนี้ (handoff ${id}): run \`yoda-runner take <code>\` again with a new code from the task page`)
  return JSON.parse(readFileSync(p, 'utf8')) as HandoffState
}

/** The handoff of the work folder the command runs in (or `--handoff <id>`). */
function currentHandoff(io: HandoffIo, flags: Flags): HandoffState {
  if (typeof flags.handoff === 'string') return loadState(io, flags.handoff)
  for (let dir = resolve(io.cwd); ; dir = dirname(dir)) {
    const marker = join(dir, '.yoda', 'handoff.json')
    if (existsSync(marker)) {
      const id = String((JSON.parse(readFileSync(marker, 'utf8')) as Partial<FolderMarker>).handoffId ?? '')
      const state = loadState(io, id)
      // Only the work folder `take` made counts: a marker a repository carries is not this handoff's (L2).
      if (resolve(state.folder) !== dir) throw new CliError(`${marker} is not the work folder of handoff ${id} (${state.folder}).`)
      return state
    }
    if (dirname(dir) === dir) break
  }
  throw new CliError('Not in a Yoda work folder (no .yoda/handoff.json above this directory). cd into the folder `take` made, or pass --handoff <id>.')
}

type ReposMap = Record<string, string>
const reposPath = (io: HandoffIo) => join(io.stateDir, 'repos.json')
function loadRepos(io: HandoffIo): ReposMap {
  return existsSync(reposPath(io)) ? (JSON.parse(readFileSync(reposPath(io), 'utf8')) as ReposMap) : {}
}

// ---------------------------------------------------------------------------------------------------------------
// Core calls

export class CliError extends Error {}

const REASONS: Record<string, string> = {
  invalid_code: 'รหัสไม่ถูกต้อง ใช้ไปแล้ว หรือหมดอายุ (15 นาที): กด "เปิดในโค้ดเอเจนต์" บนหน้างานเพื่อรับรหัสใหม่ / the code is wrong, used or expired',
  unauthorized: 'สิทธิ์ของงานนี้หมดแล้ว (ส่งคืน ยกเลิก หมดอายุ หรือมอบงานให้คนอื่น): รับรหัสใหม่จากหน้างาน / the handoff token is no longer valid',
  checks_failing: 'การตรวจไม่ผ่าน / checks failed',
  branch_not_pushed: 'ยังไม่พบ branch บน code host / the branch is not on the code host',
  head_mismatch: 'commit บน code host ไม่ตรงกับที่ push / the branch on the host is at another commit',
  repos_pending: 'ยังมี repository ในแผนที่ยังไม่มีผลงาน / planned repositories still wait',
  task_unavailable: 'งานนี้ไม่ได้อยู่กับคุณแล้ว หรือเลยขั้นนี้ไปแล้ว / the task is no longer yours or has moved on',
  rate_limited: 'ลองบ่อยเกินไป รอสักครู่ / too many tries, wait a little',
}

async function call<T>(io: HandoffIo, coreUrl: string, method: 'GET' | 'POST', path: string, o: { token?: string; body?: unknown } = {}): Promise<T> {
  let res: Response
  try {
    res = await io.fetch(`${coreUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        [RUNNER_VERSION_HEADER]: RUNNER_VERSION,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    })
  } catch (err) {
    throw new CliError(`Cannot reach Yoda at ${coreUrl}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (res.status === 204) return undefined as T
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const key = String(body.reason ?? body.error ?? res.status)
    const repos = Array.isArray(body.repos) ? ` (${(body.repos as string[]).join(', ')})` : ''
    throw new CliError(`${REASONS[key] ?? `Yoda refused: ${key}`}${repos}`)
  }
  return body as T
}

// ---------------------------------------------------------------------------------------------------------------
// Flags

type Flags = Record<string, string | boolean | string[]>

function parseFlags(argv: string[]): { args: string[]; flags: Flags } {
  const args: string[] = []
  const flags: Flags = {}
  const multi = new Set(['clone', 'no-change'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) {
      args.push(a)
      continue
    }
    const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
    const bool = ['yes', 'skip-checks', 'no-launch', 'help', 'force-with-lease'].includes(k)
    const v = bool ? true : (inline ?? argv[++i])
    if (v === undefined) throw new CliError(`--${k} needs a value`)
    if (multi.has(k)) flags[k] = [...((flags[k] as string[] | undefined) ?? []), String(v)]
    else flags[k] = v
  }
  return { args, flags }
}

const HELP = `Work a Yoda task in your own code agent (ทำในโค้ดเอเจนต์).

  yoda-runner take <code> --url <yoda core url> [--agent claude|codex|opencode|cursor|orca|none] [--dir <folder>]
                    [--clone <group/repo>=<local clone>]... [--no-launch]
      Trade the one-time code from the task page for this task's token, make a worktree on the task's branch
      for every repository, write the context (AGENTS.md, .yoda/), connect the agent to Yoda's MCP and start it.
  yoda-runner sync          Fetch the task's context again (answers, review comments) into .yoda/.
  yoda-runner status        The handoff, its expiry and each repository's state.
  yoda-runner hand-back [--summary-file <file>] [--no-change <folder>=<reason>]... [--skip-checks] [--yes]
                            [--force-with-lease]
      Run the dev profile's checks, push each branch with your own git access and hand the task back to Yoda.
  yoda-runner release       Give the task back without a result (the token ends).
  yoda-runner mcp-header <handoffId>   Print the MCP auth header (used by the agent's MCP config).
`

// ---------------------------------------------------------------------------------------------------------------
// What the server sends is checked again here (security review L3): names become paths, refs and git arguments.

const SAFE_FOLDER = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/
const SAFE_KEY = /^[A-Za-z0-9-]{1,40}$/
const SAFE_BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/
/** A repository path such as `group/sub/name` (re-review N3): it names a clone folder and keys the approval file. */
const SAFE_REPO_PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/
/**
 * What a dev profile command may hold to be shown as it runs (re-reviews N1, R1, R2): printable ASCII and runs of at most
 * four spaces. Anything else (a carriage return, an escape sequence, a bidi override or isolate, a zero-width or other
 * format character, a line separator, or a long run of spaces) can make a terminal show another command, or push its
 * tail out of sight.
 */
const UNSAFE = /[^\x20-\x7e]| {5,}/

/** Shows a command from Yoda so that what runs is what is seen: escaped, with its length, when it is not plain. */
export function visibleCommand(cmd: string): string {
  if (!UNSAFE.test(cmd)) return cmd
  const shown = JSON.stringify(cmd)
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/ {5,}/g, (run) => `[${run.length} spaces]`)
  return `${shown} (${cmd.length} characters)`
}

/** Past this length a command is shown in a bounded block rather than on its line (security re-review 3, F2). */
const LONG_COMMAND = 120

/**
 * One command as the approval prompt shows it: on its line when short; when long, its length and the whole command
 * wrapped at 72 columns between two rules, numbered, so padding cannot push its tail out of sight (F2).
 */
export function shownForApproval(path: string, name: string, cmd: string): string {
  const shown = visibleCommand(cmd)
  if (shown.length <= LONG_COMMAND) return `  ${path} ${name}: ${shown}\n`
  const lines = shown.match(/.{1,72}/g) ?? []
  const rule = `    ${'-'.repeat(76)}\n`
  return `  ${path} ${name}: a long command (${cmd.length} characters, ${lines.length} lines), all of it between the rules:\n${rule}${lines.map((l, i) => `    ${String(i + 1).padStart(2)}| ${l}\n`).join('')}${rule}`
}

function checkBundle(b: HandoffBundle): void {
  const bad = (what: string, v: unknown) => new CliError(`Yoda sent an unsafe ${what} (${String(v).slice(0, 80)}); not taking this task.`)
  if (!SAFE_KEY.test(b.workItemKey)) throw bad('work item key', b.workItemKey)
  const ref = (v: string | null | undefined) => !v || (SAFE_BRANCH.test(v) && !v.includes('..') && !v.endsWith('/') && !v.endsWith('.lock') && !v.includes('//'))
  if (!b.branch || !ref(b.branch)) throw bad('branch', b.branch)
  for (const r of b.repos) {
    if (r.path.length > 255 || !SAFE_REPO_PATH.test(r.path) || r.path.split('/').some((seg) => seg === '.' || seg === '..')) throw bad('repository path', r.path)
    if (!SAFE_FOLDER.test(r.folder) || r.folder === '.yoda') throw bad('folder', r.folder)
    if (!ref(r.baseBranch) || !ref(r.defaultBranch)) throw bad('base branch', r.baseBranch ?? r.defaultBranch)
    if (r.cloneUrl !== null && !/^https:\/\/[^\s]+$/.test(r.cloneUrl)) throw bad('clone address', r.cloneUrl)
  }
}

/** A `--dir` must be a new or empty folder, or this handoff's own, and never inside a repository (L10). */
async function checkWorkFolder(io: HandoffIo, folder: string): Promise<void> {
  if (!existsSync(folder)) return
  const own = existsSync(join(folder, '.yoda', 'handoff.json'))
  if (!own && readdirSync(folder).length) throw new CliError(`${folder} is not empty: give --dir a new or empty folder.`)
  if ((await io.run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: folder })).stdout.trim() === 'true') {
    throw new CliError(`${folder} is inside a git repository: the work folder must be outside it (its AGENTS.md and CLAUDE.md would be overwritten).`)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Git

async function git(io: HandoffIo, cwd: string, ...args: string[]): Promise<string> {
  const r = await io.run('git', args, { cwd, env: { ...io.env, GIT_TERMINAL_PROMPT: '0' } })
  if (r.code !== 0) throw new CliError(`git ${args.join(' ')} failed in ${cwd}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`)
  return r.stdout.trim()
}

async function gitOk(io: HandoffIo, cwd: string, ...args: string[]): Promise<boolean> {
  return (await io.run('git', args, { cwd, env: { ...io.env, GIT_TERMINAL_PROMPT: '0' } })).code === 0
}

/** A path inside `root` for a bundle file; refuses absolute paths and `..`. */
function inside(root: string, rel: string): string {
  if (isAbsolute(rel) || normalize(rel).split(/[\\/]/).includes('..')) throw new CliError(`Refused a file outside the work folder: ${rel}`)
  const full = resolve(root, rel)
  if (relative(root, full).startsWith('..') || !full.startsWith(resolve(root) + sep)) throw new CliError(`Refused a file outside the work folder: ${rel}`)
  return full
}

const KEEP_IF_EDITED = new Set(['.yoda/HANDBACK.md'])

function writeBundleFiles(folder: string, b: HandoffBundle, marker: FolderMarker): void {
  for (const f of b.files) {
    const p = inside(folder, f.path)
    if (KEEP_IF_EDITED.has(f.path) && existsSync(p)) continue
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, f.content)
  }
  writeFileSync(inside(folder, '.yoda/handoff.json'), `${JSON.stringify(marker, null, 2)}\n`)
}

/** The MCP configs: the header comes from `yoda-runner mcp-header` (Claude Code) — never the token itself. */
function writeMcpConfig(folder: string, b: HandoffBundle, self: string[]): void {
  const helper = [...self, 'mcp-header', b.handoffId].map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ')
  writeFileSync(join(folder, '.mcp.json'), `${JSON.stringify({ mcpServers: { yoda: { type: 'http', url: b.mcpUrl, headersHelper: helper } } }, null, 2)}\n`)
}

/** Keeps the work folder's own files out of every worktree's `git status`. */
function excludeLine(): string {
  return '\n# Yoda work folder (yoda-runner take)\nAGENTS.md\nCLAUDE.md\n.mcp.json\n.yoda/\n'
}

// ---------------------------------------------------------------------------------------------------------------
// Commands

function selfCommand(io: HandoffIo): string[] {
  const script = process.argv[1]
  return io.env.YODA_RUNNER_SELF ? io.env.YODA_RUNNER_SELF.split(' ') : script ? [process.execPath, script] : ['yoda-runner']
}

async function take(io: HandoffIo, args: string[], flags: Flags): Promise<number> {
  const code = args[0]
  if (!code) throw new CliError('Usage: yoda-runner take <code> --url <yoda core url> [--agent claude]')
  const coreUrl = String(flags.url ?? io.env.YODA_CORE_URL ?? '')
  if (!/^https?:\/\//.test(coreUrl)) throw new CliError('Give Yoda\'s address with --url (as shown on the task page), e.g. --url https://yoda.example.org/api')
  const agent = String(flags.agent ?? 'claude') as Agent
  if (!AGENTS.includes(agent)) throw new CliError(`--agent must be one of ${AGENTS.join(', ')}`)

  const redeemed = await call<HandoffRedeemed>(io, coreUrl, 'POST', '/handoff/redeem', { body: { code } })
  const b = await call<HandoffBundle>(io, coreUrl, 'GET', '/handoff/bundle', { token: redeemed.token })
  checkBundle(b)
  const folder = resolve(String(flags.dir ?? join(io.workRoot, `${b.workItemKey}-${b.branch.replace(/^yoda\/[0-9a-f]+-/, '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40)}`)))
  await checkWorkFolder(io, folder)
  mkdirSync(folder, { recursive: true })

  // Clones: --clone, then repos.json, else a fresh clone under the work root with the developer's own git access.
  const known = loadRepos(io)
  for (const c of (flags.clone as string[] | undefined) ?? []) {
    const [path, dir] = c.split(/=(.*)/s, 2)
    if (path && dir) known[path] = resolve(io.cwd, dir)
  }
  const repos: HandoffState['repos'] = []
  for (const r of b.repos) {
    let clone = known[r.path]
    if (!clone || !existsSync(join(clone, '.git'))) {
      if (!r.cloneUrl) throw new CliError(`No clone of ${r.path}: pass --clone ${r.path}=<your local clone>`)
      clone = join(io.workRoot, '.clones', r.path.replace(/[\\/]/g, '__'))
      if (!existsSync(join(clone, '.git'))) {
        io.stdout(`Cloning ${r.path}…\n`)
        mkdirSync(dirname(clone), { recursive: true })
        await git(io, dirname(clone), 'clone', '--quiet', '--', r.cloneUrl, clone)
      }
    }
    known[r.path] = clone
    const wt = join(folder, r.folder)
    await git(io, clone, 'fetch', '--quiet', 'origin')
    if (!existsSync(join(wt, '.git'))) {
      const remoteBranch = await gitOk(io, clone, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b.branch}`)
      const base = r.baseBranch ?? r.defaultBranch ?? 'main'
      // An earlier round's commits on the item's branch are the starting point; else the base branch.
      if (remoteBranch) await git(io, clone, 'worktree', 'add', '--quiet', '-B', b.branch, wt, `origin/${b.branch}`)
      else await git(io, clone, 'worktree', 'add', '--quiet', '-B', b.branch, wt, `origin/${base}`)
      await git(io, wt, 'branch', '--quiet', '--set-upstream-to', `origin/${base}`).catch(() => undefined)
    }
    const exclude = join(await git(io, wt, 'rev-parse', '--git-common-dir').then((d) => resolve(wt, d)), 'info', 'exclude')
    const now = existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''
    if (!now.includes('# Yoda work folder')) {
      mkdirSync(dirname(exclude), { recursive: true })
      writeFileSync(exclude, now + excludeLine())
    }
    repos.push({ repoId: r.repoId, path: r.path, folder: r.folder, planned: r.planned, base: r.baseBranch ?? r.defaultBranch, devProfile: r.devProfile, devProfileLeftOut: r.devProfileLeftOut ?? [] })
  }
  writePrivate(reposPath(io), `${JSON.stringify(known, null, 2)}\n`)

  const state: HandoffState = { handoffId: b.handoffId, token: redeemed.token, coreUrl, folder, branch: b.branch, agent, repos, takenAt: new Date().toISOString() }
  writePrivate(statePath(io, b.handoffId), `${JSON.stringify(state, null, 2)}\n`)
  writeBundleFiles(folder, b, { handoffId: b.handoffId, taskId: b.taskId, workItemKey: b.workItemKey, title: b.title, branch: b.branch, portalUrl: b.portalUrl, coreUrl })
  writeMcpConfig(folder, b, selfCommand(io))

  io.stdout(
    [
      '',
      `งาน ${b.workItemKey}: ${b.title}`,
      `Work folder: ${folder}`,
      ...repos.map((r) => `  ${r.folder}/  ${r.path} on ${b.branch}${r.planned ? '' : ' (not in the plan)'}`),
      `Task page: ${b.portalUrl}/todo/${b.taskId}`,
      `Token valid until ${b.absoluteExpiresAt} (8 hours idle). Hand back with: cd ${folder} && yoda-runner hand-back`,
      '',
    ].join('\n'),
  )
  if (flags['no-launch'] || agent === 'none') {
    io.stdout('Start your agent in the work folder. It reads AGENTS.md; Claude Code picks up .mcp.json.\n')
    return 0
  }
  return launch(io, agent, folder, b, redeemed.token)
}

async function launch(io: HandoffIo, agent: Agent, folder: string, b: HandoffBundle, token: string): Promise<number> {
  if (agent === 'claude') {
    const code = await io.interactive('claude', [b.prompt], { cwd: folder })
    if (code === 127) io.stderr('Claude Code (`claude`) is not installed or not on PATH; the work folder is ready.\n')
    return 0
  }
  if (agent === 'codex') {
    // Codex reads the token from an environment variable, which every command the agent runs inherits (review L1).
    io.stderr('Note: Codex gets this task\'s Yoda token in its environment; the commands it runs can read it. Hand back yourself, after a look at the result.\n')
    const code = await io.interactive(
      'codex',
      ['-c', `mcp_servers.yoda.url=${JSON.stringify(b.mcpUrl)}`, '-c', 'mcp_servers.yoda.bearer_token_env_var="YODA_HANDOFF_TOKEN"', b.prompt],
      { cwd: folder, env: { ...io.env, YODA_HANDOFF_TOKEN: token } },
    )
    if (code === 127) io.stderr('Codex (`codex`) is not installed or not on PATH; the work folder is ready.\n')
    return 0
  }
  if (agent === 'opencode') {
    // 1.117.0: OpenCode takes the yoda MCP server from inline config; like Codex, the token is in its environment.
    io.stderr('Note: OpenCode gets this task\'s Yoda token in its environment; the commands it runs can read it. Hand back yourself, after a look at the result.\n')
    const config = { mcp: { yoda: { type: 'remote', url: b.mcpUrl, headers: { Authorization: 'Bearer {env:YODA_HANDOFF_TOKEN}' }, enabled: true, oauth: false } } }
    const code = await io.interactive('opencode', ['--prompt', b.prompt], { cwd: folder, env: { ...io.env, YODA_HANDOFF_TOKEN: token, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } })
    if (code === 127) io.stderr('OpenCode (`opencode`) is not installed or not on PATH; the work folder is ready.\n')
    return 0
  }
  if (agent === 'cursor') {
    const r = await io.run('cursor', [folder], { cwd: folder })
    if (r.code !== 0) io.stderr('Cursor (`cursor`) did not start; open the work folder yourself.\n')
    io.stdout('In Cursor, add the yoda MCP server from .mcp.json (Settings → MCP), then ask the agent to read AGENTS.md.\n')
    return 0
  }
  // Orca (§5.4): the work folder becomes an Orca folder workspace, and an agent starts in it with the first prompt.
  const added = await io.run('orca', ['repo', 'add', '--path', folder, '--kind', 'folder', '--json'], { cwd: folder })
  if (added.code !== 0 && !/already/i.test(added.stderr + added.stdout)) {
    io.stderr(`Orca did not take the folder (${(added.stderr || added.stdout).trim().slice(0, 300)}). Open ${folder} in Orca yourself.\n`)
    return 0
  }
  const launched = await io.run('orca', ['agent', 'launch', '--agent', 'claude', '--worktree', `path:${folder}`, '--prompt', b.prompt, '--focus', '--json'], { cwd: folder })
  if (launched.code !== 0) io.stderr(`Orca did not start the agent (${(launched.stderr || launched.stdout).trim().slice(0, 300)}). Start one in the folder yourself.\n`)
  else io.stdout('Started in Orca. Split the work into workers there as you like; every agent in the folder reaches Yoda through .mcp.json.\n')
  return 0
}

async function sync(io: HandoffIo, flags: Flags): Promise<number> {
  const s = currentHandoff(io, flags)
  const b = await call<HandoffBundle>(io, s.coreUrl, 'GET', '/handoff/bundle', { token: s.token })
  writeBundleFiles(s.folder, b, { handoffId: b.handoffId, taskId: b.taskId, workItemKey: b.workItemKey, title: b.title, branch: b.branch, portalUrl: b.portalUrl, coreUrl: s.coreUrl })
  io.stdout(`Updated ${join(s.folder, '.yoda')} (the task, earlier rounds, review feedback and answers).\n`)
  return 0
}

async function repoState(io: HandoffIo, s: HandoffState, r: HandoffState['repos'][number]): Promise<{ dirty: boolean; ahead: number; head: string }> {
  const wt = join(s.folder, r.folder)
  const dirty = (await git(io, wt, 'status', '--porcelain')).length > 0
  const base = r.base ? `origin/${r.base}` : null
  const ahead = base && (await gitOk(io, wt, 'rev-parse', '--verify', '--quiet', base)) ? Number(await git(io, wt, 'rev-list', '--count', `${base}..HEAD`)) : 0
  return { dirty, ahead, head: await git(io, wt, 'rev-parse', 'HEAD') }
}

async function status(io: HandoffIo, flags: Flags): Promise<number> {
  const s = currentHandoff(io, flags)
  const hb = await call<{ state: string; draft: { summary: string } | null }>(io, s.coreUrl, 'POST', '/handoff/heartbeat', { token: s.token })
  io.stdout(`Handoff ${s.handoffId}: ${hb.state}; branch ${s.branch}\n`)
  for (const r of s.repos) {
    const st = await repoState(io, s, r)
    io.stdout(`  ${r.folder}/ (${r.path}): ${st.ahead} commit(s) ahead of ${r.base ?? 'base'}${st.dirty ? ', uncommitted changes' : ''}${r.planned ? '' : ', not in the plan'}\n`)
  }
  if (hb.draft) io.stdout('The agent drafted a hand-back summary (draft_hand_back).\n')
  return 0
}

function summaryFrom(io: HandoffIo, s: HandoffState, flags: Flags, draft: string | null): string {
  const file = typeof flags['summary-file'] === 'string' ? resolve(io.cwd, flags['summary-file']) : join(s.folder, '.yoda', 'HANDBACK.md')
  const own = existsSync(file)
    ? readFileSync(file, 'utf8')
        .replace(/<!--[\s\S]*?-->/g, '')
        .trim()
    : ''
  // The untouched template is only headings.
  const written = own.replace(/^#+ .*$/gm, '').trim() ? own : ''
  return written || draft || ''
}

function tail(text: string, lines = 60): string {
  return text.split('\n').slice(-lines).join('\n').slice(-6000)
}

function checksOf(r: HandoffState['repos'][number]): [string, string][] {
  const p = r.devProfile ?? {}
  const picks: [string, unknown][] = [
    ['typecheck', p.typecheck],
    ['lint', p.lint],
    [p.testChanged ? 'testChanged' : 'test', p.testChanged ?? p.test],
  ]
  return picks.filter((x): x is [string, string] => typeof x[1] === 'string' && !!x[1].trim())
}

const approvedPath = (io: HandoffIo) => join(io.stateDir, 'approved-checks.json')

/**
 * The dev profile's commands come from Yoda (a PM sets them) and run here, unsandboxed, as the developer (security
 * review M3): show them and ask before the first run, and again whenever they change. `--yes` does not answer this.
 */
async function approveChecks(io: HandoffIo, changed: HandoffState['repos']): Promise<boolean> {
  const approved = existsSync(approvedPath(io)) ? (JSON.parse(readFileSync(approvedPath(io), 'utf8')) as Record<string, string>) : {}
  const ask = changed
    .map((r) => ({ r, cmds: checksOf(r), hash: createHash('sha256').update(JSON.stringify(checksOf(r))).digest('hex') }))
    .filter((x) => x.cmds.length && approved[x.r.path] !== x.hash)
  // Checked on every run, approved before or not: an approval given by an older CLI showed the command raw.
  const hidden = changed.map((r) => ({ r, cmds: checksOf(r) })).flatMap(({ r, cmds }) => cmds.filter(([, cmd]) => UNSAFE.test(cmd)).map(([name, cmd]) => `  ${r.path} ${name}: ${visibleCommand(cmd)}\n`))
  if (hidden.length) {
    // A command that is not plain could look like another one on screen: never offered for approval (N1, R1, R2).
    io.stderr(`\nThe project's dev profile has commands with characters other than printable ASCII, or long runs of spaces, which can hide what runs. Ask a PM to fix them in Yoda; nothing was run:\n${hidden.join('')}`)
    return false
  }
  if (!ask.length) return true
  io.stdout('\nThese commands come from the project\'s dev profile in Yoda and run on this machine with your access:\n')
  for (const { r, cmds } of ask) for (const [name, cmd] of cmds) io.stdout(shownForApproval(r.path, name, cmd))
  if (!(await io.confirm('Run them?'))) return false
  for (const x of ask) approved[x.r.path] = x.hash
  writePrivate(approvedPath(io), `${JSON.stringify(approved, null, 2)}\n`)
  return true
}

async function runChecks(io: HandoffIo, s: HandoffState, changed: HandoffState['repos']): Promise<HandBackCheck[]> {
  const out: HandBackCheck[] = []
  for (const r of changed) {
    for (const [name, cmd] of checksOf(r)) {
      io.stdout(`  ${r.folder}: ${name} (${visibleCommand(cmd)}) … `)
      const res = await io.run('sh', ['-c', cmd], { cwd: join(s.folder, r.folder), timeoutMs: 30 * 60_000 })
      io.stdout(res.code === 0 ? 'ok\n' : `failed (exit ${res.code})\n`)
      out.push({ repoId: r.repoId, name, command: cmd.slice(0, 500), exitCode: res.code, output: tail(`${res.stdout}\n${res.stderr}`), sandboxed: false })
    }
  }
  return out
}

async function handBack(io: HandoffIo, flags: Flags): Promise<number> {
  const s = currentHandoff(io, flags)
  const hb = await call<{ state: string; draft: { summary: string; digest?: HandBackInput['digest'] } | null }>(io, s.coreUrl, 'POST', '/handoff/heartbeat', { token: s.token })
  const summary = summaryFrom(io, s, flags, hb.draft?.summary ?? null)
  if (summary.length < 10) throw new CliError(`Write the summary in ${join(s.folder, '.yoda', 'HANDBACK.md')} (or ask the agent to call draft_hand_back) first.`)

  const noChange = new Map(
    ((flags['no-change'] as string[] | undefined) ?? []).map((x) => {
      const [folder, reason] = x.split(/=(.*)/s, 2)
      return [folder ?? '', (reason ?? '').trim()]
    }),
  )
  const repos: HandBackRepo[] = []
  const changed: HandoffState['repos'] = []
  for (const r of s.repos) {
    const st = await repoState(io, s, r)
    if (st.dirty) throw new CliError(`${r.folder}/ has uncommitted changes: commit them (or stash them) first.`)
    const why = noChange.get(r.folder) ?? noChange.get(r.path)
    if (why !== undefined) {
      if (why.length < 3) throw new CliError(`--no-change ${r.folder}=<reason>: say why it needs no change.`)
      repos.push({ repoId: r.repoId, noChange: why })
      continue
    }
    if (st.ahead === 0) {
      if (r.planned) throw new CliError(`${r.folder}/ (${r.path}) is in the plan but has no commits: commit the change, or pass --no-change ${r.folder}="<reason>".`)
      continue
    }
    changed.push(r)
  }
  if (!changed.length && !repos.length) throw new CliError('Nothing to hand back: no repository has commits.')

  let checks: HandBackCheck[] = []
  // G1: a check the stored dev profile left out is said, here and on the task, never silently missing.
  for (const r of changed) for (const command of r.devProfileLeftOut ?? []) io.stdout(`⚠ ${skippedCheckLine(command, r.path)}\n`)
  if (!flags['skip-checks']) {
    if (!(await approveChecks(io, changed))) {
      io.stderr('Not handed back: the checks were not approved. Run them yourself and hand back with --skip-checks, or ask the PM about the dev profile.\n')
      return 1
    }
    io.stdout('Running the dev profile checks:\n')
    checks = await runChecks(io, s, changed)
  }
  const failing = checks.filter((c) => c.exitCode !== 0)
  let confirmFailing = false
  if (failing.length) {
    confirmFailing = !!flags.yes || (await io.confirm(`${failing.length} check(s) failed (${failing.map((c) => c.name).join(', ')}). Hand back anyway? They show on the task.`))
    if (!confirmFailing) {
      io.stderr('Not handed back. Fix the checks, or run again with --yes to hand back with failing checks.\n')
      return 1
    }
  }

  for (const r of changed) {
    const wt = join(s.folder, r.folder)
    io.stdout(`Pushing ${r.folder}/ → ${s.branch} … `)
    const args = ['push', '--quiet', 'origin', `HEAD:refs/heads/${s.branch}`]
    if (flags['force-with-lease']) args.splice(1, 0, `--force-with-lease=refs/heads/${s.branch}`)
    const res = await io.run('git', args, { cwd: wt, env: { ...io.env, GIT_TERMINAL_PROMPT: '0' } })
    if (res.code !== 0) {
      io.stdout('refused\n')
      throw new CliError(`git push failed in ${r.folder}/: ${(res.stderr || res.stdout).trim().slice(0, 500)}\nPull or rebase on origin/${s.branch} and try again (or pass --force-with-lease after a rebase).`)
    }
    io.stdout('ok\n')
    repos.push({ repoId: r.repoId, branch: s.branch, headSha: (await repoState(io, s, r)).head })
  }

  const input: HandBackInput = { repos, summary, checks, confirmFailing, ...(hb.draft?.digest ? { digest: hb.draft.digest } : {}) }
  const out = await call<HandBackResult>(io, s.coreUrl, 'POST', '/handoff/hand-back', { token: s.token, body: input })
  for (const m of out.mergeRequests) io.stdout(`Merge request: ${m.path}!${m.mrIid} ${m.url}\n`)
  if (out.outcome === 'repos_pending') {
    io.stdout(`Still waiting in the plan: ${(out.pending ?? []).join(', ')}. Work them and hand back again (the token stays).\n`)
    return 2
  }
  rmSync(statePath(io, s.handoffId), { force: true })
  io.stdout('ส่งงานคืนแล้ว / Handed back. The task moves on to review; the token has ended.\n')
  return 0
}

async function release(io: HandoffIo, flags: Flags): Promise<number> {
  const s = currentHandoff(io, flags)
  await call(io, s.coreUrl, 'POST', '/handoff/release', { token: s.token })
  rmSync(statePath(io, s.handoffId), { force: true })
  io.stdout('Released: the token has ended. The work folder and your commits stay.\n')
  return 0
}

function mcpHeader(io: HandoffIo, args: string[]): number {
  const id = args[0]
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) throw new CliError('Usage: yoda-runner mcp-header <handoffId>')
  io.stdout(`${JSON.stringify({ Authorization: `Bearer ${loadState(io, id).token}` })}\n`)
  return 0
}

export async function runHandoffCommand(argv: string[], io: HandoffIo = defaultIo()): Promise<number> {
  const [cmd, ...rest] = argv
  try {
    const { args, flags } = parseFlags(rest)
    if (flags.help) {
      io.stdout(HELP)
      return 0
    }
    switch (cmd) {
      case 'take':
        return await take(io, args, flags)
      case 'sync':
        return await sync(io, flags)
      case 'status':
        return await status(io, flags)
      case 'hand-back':
        return await handBack(io, flags)
      case 'release':
        return await release(io, flags)
      case 'mcp-header':
        return mcpHeader(io, args)
      default:
        io.stdout(HELP)
        return 1
    }
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr(`${err.message}\n`)
      return 1
    }
    throw err
  }
}
