import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { envFilesUnder, isEnvFileName } from '../env-mask.js'
import { canon, globCouldMatchEnv } from '../supervisor.js'
import { gateCommand } from '../tool-sandbox.js'
import { codexCall, decideByRules, opencode2Args, opencode2Call, opencodeArgs, opencodeCall, type ClaudeCall, type RuleContext, type Rules, type Translated } from './policy.js'

/**
 * 1.117.0: the runner's gate for Codex and OpenCode (docs/design/coding-agents-parity.md, section 3).
 *
 * Claude Code enforces the runner's rules itself and asks the runner's supervisor (its permission prompt tool) about
 * the rest. Codex and OpenCode have no such rules, so every one of their tool calls comes here before it runs: Codex
 * through its PreToolUse and PermissionRequest hooks (CODEX_HOOK_SOURCE), OpenCode through a plugin's
 * `tool.execute.before` (OPENCODE_PLUGIN_SOURCE). The gate puts the call in Claude Code's terms (policy.ts) and decides
 * it the way Claude Code would with the same flags:
 *
 * 1. the supervisor's PreToolUse answer first, when the run has one (a .env read onto its masked copy, an allowed
 *    command through the token saver, or "ask" for a call that names a .env file);
 * 2. the runner's deny rules, then its allow rules (the same lists the Claude executor passes);
 * 3. the tool sandbox's own check of a `yoda-check` line (an agent task's sandboxed tools);
 * 4. what no rule decides: the supervisor's answer (its policy, then Yoda's AI, then a person) in a supervised code
 *    run; refused otherwise (Claude Code's `dontAsk`, and what headless Claude Code does without a prompt tool).
 *
 * A gate that does not answer is a refusal (the hook and the plugin fail closed); OpenCode's own permissions are
 * "deny" (1.x) or "ask" with nobody to answer (v2) until the plugin has loaded, so without the plugin no tool runs.
 */

/** `opencode2`: OpenCode v2, whose tools and arguments differ from 1.x's. */
export type GateAgent = 'codex' | 'opencode' | 'opencode2'
const GATE_AGENTS: readonly unknown[] = ['codex', 'opencode', 'opencode2'] satisfies GateAgent[]

/** What the hook or plugin sends: the agent's own tool name and arguments. */
export type GateRequest = { agent: GateAgent; event: 'pre' | 'permission' | 'ready' | 'lost'; tool_name: string; tool_input: Record<string, unknown>; cwd?: string | null; tool_use_id?: string; model?: string }
/** The gate's answer, in the agent's own argument names. */
export type GateReply = { decision: 'allow' | 'deny'; reason?: string; updatedInput?: Record<string, unknown> }

/** The supervisor's two answers, over its socket (supervisor.ts): PreToolUse (`pre`) and the permission prompt. */
export type SupervisorClient = {
  pre: (call: ClaudeCall) => Promise<{ decision: 'ask' | null; reason?: string; updatedInput?: Record<string, unknown> }>
  answer: (call: ClaudeCall) => Promise<{ behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }>
  /**
   * Security review of PR #236, M3: a call that asks to leave Codex's sandbox (network, files outside the writable
   * roots). The supervisor never allows it by its own policy: it goes to Yoda's AI and a person, told why.
   */
  escape: (call: ClaudeCall, justification: string | null) => Promise<{ behavior: 'allow' } | { behavior: 'deny'; message: string }>
}

/** One JSON line to a unix socket and its one-line answer; null when it does not answer. */
export function askSocket(socket: string, message: unknown, timeoutMs = 0): Promise<unknown> {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const finish = (v: unknown) => {
      if (done) return
      done = true
      clearTimeout(timer)
      sock.destroy()
      resolve(v)
    }
    const timer = timeoutMs ? setTimeout(() => finish(null), timeoutMs) : undefined
    const sock = createConnection(socket)
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(`${JSON.stringify(message)}\n`))
    sock.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try {
        finish(JSON.parse(buf.slice(0, nl)))
      } catch {
        finish(null)
      }
    })
    sock.on('error', () => finish(null))
    sock.on('close', () => finish(null))
  })
}

/** The supervisor of a code run, reached over its socket. */
export function supervisorClient(socket: string): SupervisorClient {
  return {
    async pre(call) {
      const a = (await askSocket(socket, { kind: 'pre', tool_name: call.tool_name, input: call.input }, 10_000)) as { decision?: unknown; reason?: unknown; updatedInput?: unknown } | null
      // No answer: a call that names a .env file goes to the supervisor's full answer, as the hook does.
      if (!a) return /\.env/i.test(JSON.stringify(call.input)) ? { decision: 'ask', reason: 'The runner supervises this call.' } : { decision: null }
      return {
        decision: a.decision === 'ask' ? 'ask' : null,
        ...(typeof a.reason === 'string' ? { reason: a.reason } : {}),
        ...(a.updatedInput && typeof a.updatedInput === 'object' ? { updatedInput: a.updatedInput as Record<string, unknown> } : {}),
      }
    },
    async answer(call) {
      const a = (await askSocket(socket, { tool_name: call.tool_name, input: call.input, ...(call.tool_use_id ? { tool_use_id: call.tool_use_id } : {}) })) as { behavior?: unknown; message?: unknown; updatedInput?: unknown } | null
      if (a && a.behavior === 'allow') return { behavior: 'allow', ...(a.updatedInput && typeof a.updatedInput === 'object' ? { updatedInput: a.updatedInput as Record<string, unknown> } : {}) }
      return { behavior: 'deny', message: typeof a?.message === 'string' ? a.message : "The runner's supervisor did not answer: not run." }
    },
    async escape(call, justification) {
      const a = (await askSocket(socket, { kind: 'escape', tool_name: call.tool_name, input: call.input, justification, ...(call.tool_use_id ? { tool_use_id: call.tool_use_id } : {}) })) as { behavior?: unknown; message?: unknown } | null
      // Only a plain allow: a rewrite would run something else outside the sandbox than what was asked.
      if (a && a.behavior === 'allow') return { behavior: 'allow' }
      return { behavior: 'deny', message: typeof a?.message === 'string' ? a.message : "The runner's supervisor did not answer: not run outside the sandbox." }
    },
  }
}

/**
 * Security review of PR #236, B2: a read, search or listing that would show a .env file's values. Claude Code leaves
 * the files its .env read denials name out of a folder search; OpenCode's ripgrep does not, gitignored or not. So,
 * before any rule or mode lets such a call through, in every run: a path that names a .env file (not its masked
 * copy) is refused, and a Grep through a folder holding one is refused unless its include glob cannot match one
 * (OpenCode takes a single include, so the runner cannot add its own exclusion beside the agent's).
 */
export function envExposure(call: ClaudeCall, cwd: string, dirs: readonly string[] = []): string | null {
  const file = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(call.tool_name)
  if (!file && !['Read', 'Grep', 'Glob', 'LS'].includes(call.tool_name)) return null
  const raw = typeof call.input.file_path === 'string' ? call.input.file_path : typeof call.input.path === 'string' ? call.input.path : file ? '' : '.'
  const p = isAbsolute(raw) ? raw : resolve(cwd, raw || '.')
  // Re-review of PR #236, B2-R: every part of the path resolved (a link to a folder is that folder, a link to a .env
  // is the .env), before anything is decided on its name or on what it holds.
  const real = canon(p)
  // A link inside the run's folders that leads out of them: refused whatever the rules say (they judged its name).
  const roots = [cwd, ...dirs]
  const under = (x: string, rs: string[]) => rs.some((r) => x === r || x.startsWith(r === '/' ? '/' : r + sep))
  if (under(p, roots) && !under(real, roots.map((r) => canon(r)))) return `${raw || '.'} is a link that leads out of this run's folders (to ${real})`
  // Re-review 2, L1: a hard link to a .env of the run's folders (made during the run, or already in a reused clone) is
  // that .env: the same device and inode.
  let st
  try {
    st = statSync(real, { throwIfNoEntry: false })
  } catch {
    return `could not check ${raw || '.'} for links to .env files`
  }
  const linkId = st?.isFile() && st.nlink > 1 ? `${st.dev}:${st.ino}` : null
  const folder = call.tool_name === 'Grep' && st?.isDirectory()
  // An include glob cannot exclude an alias named e.g. hard.ts. Both checks need every root's inodes.
  const inodes = linkId || folder ? envInodesUnder(roots) : undefined
  if (inodes === null) return 'the runner could not scan every folder for .env files to rule out hard links'
  const hardEnv = linkId && inodes?.has(linkId)
  const envName = isEnvFileName(basename(p)) || isEnvFileName(basename(real)) || hardEnv
  // A .env file (the real one, or what its masked copy stands for) is never written by the agent of these runs either.
  if (file) return envName ? `${raw} is a .env file: the agent does not write one (say in the summary what it should hold)` : null
  if (envName && call.tool_name !== 'Glob' && call.tool_name !== 'LS') return `${raw} is a .env file: its values are shown masked only (in a supervised code run, Read it)`
  if (!folder) return null
  const reach = envReach(real, 20_000, inodes)
  if (!reach) return null
  if (reach === 'hard') return `${raw || '.'} holds a hard link to a .env file, whose values are never shown: search a folder without one`
  // A search root that is (or passes through) a link to a folder reaching a .env is that .env: no include makes it safe.
  const base = roots.find((r) => under(p, [r]))
  if (base !== undefined && join(canon(base), relative(base, p)) !== real)
    return `${raw} is (or passes through) a link to a folder that holds or reaches a .env file, whose values are never shown: search the real folder with an include glob such as "*.ts"`
  const glob = typeof call.input.glob === 'string' ? call.input.glob : ''
  if (!glob) return `a search through ${raw || '.'} would read the .env files there: give it an include glob such as "*.ts"`
  if (globCouldMatchEnv(glob)) return `the include ${glob} could match a .env file, whose values are never shown`
  return null
}

/** The device and inode of every .env file under these folders, or null if any check was incomplete. */
export function envInodesUnder(roots: readonly string[]): Set<string> | null {
  const out = new Set<string>()
  for (const r of roots) {
    const files = envFilesUnder(r)
    if (files === null) return null
    for (const f of files) {
      try {
        const st = statSync(f)
        out.add(`${st.dev}:${st.ino}`)
      } catch {
        return null
      }
    }
  }
  return out
}

/**
 * Re-review of PR #236, B2-R: is there a .env file (not a template) under `dir`, links to folders followed (a search
 * tool may follow them), each real folder once. Past `cap` entries, or a folder that cannot be read, the answer is yes.
 */
export function envReachable(dir: string, cap = 20_000, envInodes?: ReadonlySet<string>): boolean {
  return envReach(dir, cap, envInodes) !== false
}

/**
 * What envReachable found: a hard link to a .env of the run (re-review 2, L1: `envInodes`, its device and inode), a
 * .env by name, or nothing. Past `cap` entries, or a root that cannot be read, the worst it could be.
 */
export function envReach(dir: string, cap = 20_000, envInodes?: ReadonlySet<string>): 'env' | 'hard' | false {
  const worst = envInodes?.size ? 'hard' : 'env'
  const stack = [dir]
  const seen = new Set<string>()
  let n = 0
  let named = false
  while (stack.length) {
    const d = stack.pop()!
    let real: string
    try {
      real = realpathSync(d)
    } catch {
      continue
    }
    if (seen.has(real)) continue
    seen.add(real)
    let entries
    try {
      entries = readdirSync(real, { withFileTypes: true })
    } catch {
      if (d === dir) return worst
      continue
    }
    for (const e of entries) {
      if (++n > cap) return worst
      if (isEnvFileName(e.name)) {
        named = true
        if (!envInodes?.size) return 'env'
      }
      if (e.name === '.git') continue
      const at = join(real, e.name)
      if (e.isFile() && envInodes?.size && !isEnvFileName(e.name)) {
        try {
          const st = statSync(at)
          if (st.nlink > 1 && envInodes.has(`${st.dev}:${st.ino}`)) return 'hard'
        } catch {
          /* gone meanwhile */
        }
      }
      if (e.isDirectory()) stack.push(at)
      else if (e.isSymbolicLink()) {
        try {
          if (statSync(at).isDirectory()) stack.push(at)
        } catch {
          /* a dangling link holds nothing */
        }
      }
    }
  }
  return named ? 'env' : false
}

/** Runs a Claude Code PreToolUse hook command (the tool sandbox's gate) on one call; its refusal, or null. */
export function runClaudeHook(command: string, call: ClaudeCall, cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', command], { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
    let out = ''
    const timer = setTimeout(() => p.kill('SIGKILL'), 15_000)
    p.stdout.setEncoding('utf8')
    p.stdout.on('data', (d: string) => (out += d))
    p.on('error', () => resolve('the tool sandbox\'s gate could not run'))
    p.on('close', (code) => {
      clearTimeout(timer)
      if (code === 2) return resolve('refused by the tool sandbox\'s gate')
      try {
        const o = JSON.parse(out || '{}') as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }
        const d = o.hookSpecificOutput?.permissionDecision
        resolve(d === 'deny' || d === 'ask' ? (o.hookSpecificOutput?.permissionDecisionReason ?? 'refused by the tool sandbox\'s gate') : null)
      } catch {
        resolve(null)
      }
    })
    p.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: call.tool_name, tool_input: call.input, cwd }))
  })
}

export type GateOptions = {
  agent: GateAgent
  rules: Rules
  ctx: RuleContext
  /** A supervised code run's supervisor. */
  supervisor?: SupervisorClient | null
  /** An agent task's tool-sandbox gate (a Claude Code PreToolUse hook command). */
  toolGate?: string | null
  /** The Yoda tools the agent's MCP server offers (OpenCode names them `yoda_<tool>`). */
  mcpTools?: readonly string[]
  log?: (line: string) => void
}

/** `acting`: Codex PreToolUse calls of tools that show as items (a command, a patch, an MCP call), allowed or not. */
export type GateStats = {
  calls: number
  acting: number
  denied: string[]
  model?: string
  /** OpenCode v2's plugin: loaded in the run's own folder (`ready`), or the session to resume is not there (`lost`). */
  ready?: boolean
  lost?: boolean
}

/** Codex tools whose call shows in `codex exec --json` as a command_execution, file_change or mcp_tool_call item. */
export const CODEX_ACTING = (tool: string) => ['Bash', 'exec_command', 'shell', 'local_shell', 'unified_exec', 'apply_patch'].includes(tool) || tool.startsWith('mcp__')

/** Decides one call of the agent (exported for tests; the socket server below calls it). */
export function createGate(o: GateOptions) {
  const stats: GateStats = { calls: 0, acting: 0, denied: [] }
  const refuse = (why: string, shown: string): GateReply => {
    if (stats.denied.length < 200) stats.denied.push(shown.slice(0, 300))
    o.log?.(`gate: refused ${shown.slice(0, 160)}: ${why}`)
    return { decision: 'deny', reason: why.startsWith('Refused') || why.startsWith('Not run') ? why : `Refused by the runner's policy: ${why}.` }
  }

  /** One Claude Code call: the supervisor's PreToolUse answer, the rules, the tool sandbox, the supervisor. */
  const decideCall = async (call0: ClaudeCall): Promise<{ ok: true; call: ClaudeCall } | { ok: false; why: string }> => {
    let call = call0
    let askFirst = false
    if (o.supervisor) {
      const pre = await o.supervisor.pre(call)
      if (pre.updatedInput) call = { ...call, input: pre.updatedInput }
      if (pre.decision === 'ask') askFirst = true
    }
    const r = decideByRules(o.rules, call, o.ctx)
    if (r.decision === 'deny') return { ok: false, why: r.why }
    const env = envExposure(call, o.ctx.cwd, o.ctx.dirs ?? [])
    if (env) return { ok: false, why: env }
    if (call.tool_name === 'Bash' && typeof call.input.command === 'string') {
      const bad = gateCommand(call.input.command)
      if (bad) return { ok: false, why: bad }
      if (o.toolGate && /yoda-check/.test(call.input.command)) {
        const refused = await runClaudeHook(o.toolGate, call, o.ctx.cwd)
        if (refused) return { ok: false, why: refused }
      }
    }
    if (r.decision === 'allow' && !askFirst) return { ok: true, call }
    if (!o.supervisor) return { ok: false, why: r.decision === 'allow' ? 'the runner supervises this call and this run has no supervisor' : `${r.why} in this run` }
    const a = await o.supervisor.answer(call)
    if (a.behavior === 'deny') return { ok: false, why: a.message }
    return { ok: true, call: a.updatedInput ? { ...call, input: a.updatedInput } : call }
  }

  const translate = (req: GateRequest): Translated =>
    req.agent === 'codex'
      ? codexCall(req.tool_name, req.tool_input, o.ctx.cwd, req.cwd ?? null, req.tool_use_id)
      : (req.agent === 'opencode2' ? opencode2Call : opencodeCall)(req.tool_name, req.tool_input, o.ctx.cwd, o.mcpTools ?? [], req.tool_use_id)

  const decide = async (req: GateRequest): Promise<GateReply> => {
    // OpenCode v2 opens one instance per folder, and a resumed session brings its own: only the run's is supervised, as
    // every relative path is judged against it.
    const here = req.agent !== 'opencode2' || (!!req.cwd && canon(req.cwd) === canon(o.ctx.cwd))
    if (req.event === 'ready') {
      if (here) stats.ready = true
      return here ? { decision: 'allow' } : { decision: 'deny', reason: 'not the run\'s folder' }
    }
    if (req.event === 'lost') {
      stats.lost = true
      return { decision: 'deny', reason: 'the session is lost' }
    }
    stats.calls++
    if (!here) return refuse('the session is not in this run\'s folder', req.tool_name)
    if (req.agent === 'codex' && req.event === 'pre' && CODEX_ACTING(req.tool_name)) stats.acting++
    if (req.model && !stats.model) stats.model = req.model.slice(0, 100)
    const shown = `${req.tool_name} ${JSON.stringify(req.tool_input).slice(0, 200)}`
    const t = translate(req)
    if ('decision' in t) return t.decision === 'allow' ? { decision: 'allow' } : refuse(t.why, shown)
    // Codex asks before running a call outside its sandbox (network, files outside the writable roots). Security
    // review of PR #236, M3: never allowed by the gate itself. Each call must pass the rules again and then goes to
    // the supervisor as a call leaving the sandbox (Yoda's AI, a person); without a supervisor it is refused.
    if (req.event === 'permission') {
      if (!t.calls.length) return refuse('a call the runner cannot read may not leave the sandbox', shown)
      if (!o.supervisor) return refuse('leaving Codex\'s sandbox needs a supervised code run (Yoda\'s AI or a person decides)', shown)
      const why = typeof req.tool_input.justification === 'string' ? req.tool_input.justification.slice(0, 500) : null
      for (const call of t.calls) {
        const r = decideByRules(o.rules, call, o.ctx)
        if (r.decision === 'deny') return refuse(r.why, shown)
        const env = envExposure(call, o.ctx.cwd, o.ctx.dirs ?? [])
        if (env) return refuse(env, shown)
        if (call.tool_name === 'Bash' && typeof call.input.command === 'string') {
          const bad = gateCommand(call.input.command)
          if (bad) return refuse(bad, shown)
        }
        const a = await o.supervisor.escape(call, why)
        if (a.behavior === 'deny') return refuse(a.message, shown)
      }
      return { decision: 'allow' }
    }
    let changed: Record<string, unknown> | null = null
    for (const call of t.calls) {
      const d = await decideCall(call)
      if (!d.ok) return refuse(d.why, shown)
      if (t.calls.length === 1 && d.call.input !== call.input) changed = d.call.input
    }
    if (!changed) return { decision: 'allow' }
    if (req.agent === 'codex') {
      // Codex takes a new `command` only (a .env read or the token saver); the cd the runner judged is part of it.
      return typeof changed.command === 'string' ? { decision: 'allow', updatedInput: { ...req.tool_input, command: changed.command } } : { decision: 'allow' }
    }
    return { decision: 'allow', updatedInput: (req.agent === 'opencode2' ? opencode2Args : opencodeArgs)(req.tool_name, changed) }
  }
  return { decide, stats }
}

export type GateServer = { socket: string; dir: string; stats: GateStats; close: () => Promise<void> }

/**
 * The gate's socket in a private folder (0700, the socket 0600) in the temp folder (a socket's path has a short
 * limit), for the hook or plugin of one run. Codex's sandbox lets its commands write the temp folder but bind no
 * socket, so a command can remove this socket (the hook then fails closed) but not answer in its place; the hook
 * script itself lives in the run's own folder (agentRunDir), which the sandbox cannot write.
 */
export async function startGate(o: GateOptions): Promise<GateServer> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-gate-'))
  await chmod(dir, 0o700)
  const socket = join(dir, 'g.sock')
  const gate = createGate(o)
  const sockets = new Set<Socket>()
  const server: Server = createServer((sock) => {
    sockets.add(sock)
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (d: string) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) {
        if (buf.length > 2_000_000) sock.destroy()
        return
      }
      const line = buf.slice(0, nl)
      buf = ''
      let req: GateRequest
      try {
        const raw = JSON.parse(line) as Partial<GateRequest>
        if (!GATE_AGENTS.includes(raw.agent) || typeof raw.tool_name !== 'string') throw new Error('bad request')
        req = {
          agent: raw.agent as GateAgent,
          event: raw.event === 'permission' || raw.event === 'ready' || raw.event === 'lost' ? raw.event : 'pre',
          tool_name: raw.tool_name,
          tool_input: raw.tool_input && typeof raw.tool_input === 'object' ? (raw.tool_input as Record<string, unknown>) : {},
          cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
          ...(typeof raw.tool_use_id === 'string' ? { tool_use_id: raw.tool_use_id } : {}),
          ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
        }
      } catch {
        sock.end(`${JSON.stringify({ decision: 'deny', reason: 'unreadable request' })}\n`)
        return
      }
      void gate
        .decide(req)
        .catch((err: unknown) => ({ decision: 'deny' as const, reason: `Not run: the runner's gate failed (${err instanceof Error ? err.message : String(err)})` }))
        .then((a) => {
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
    socket,
    dir,
    stats: gate.stats,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((res) => server.close(() => res()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/**
 * Codex's hook (PreToolUse and PermissionRequest, matcher "*"): sends the event to the gate and prints Codex's answer.
 * PreToolUse: a refusal (`permissionDecision: deny`), or the command as it runs instead (`updatedInput`), or nothing
 * (Codex runs it, in its sandbox). PermissionRequest (a command asking to leave the sandbox): allow or deny. No answer
 * from the gate, or anything it cannot read, is a refusal.
 */
export const CODEX_HOOK_SOURCE = String.raw`
import { createConnection } from 'node:net'
import { writeSync } from 'node:fs'

const SOCKET = process.argv[2]
let ev = null
// Re-review of PR #236, M1-R: Codex blocks on exit 2 only with text on stderr, so every refusal writes its reason first
// (synchronously: a pipe's write is asynchronous on macOS and would be lost to process.exit). Re-review 2: the hook's
// own refusals exit 3, which the command line's fallback turns into exit 2 without a word of its own; any other
// failure (2 without a reason, a kill, a missing Node) gets the fallback's line.
const block = (reason) => { try { writeSync(2, String(reason || 'Refused by the runner: not run.')) } finally { process.exit(3) } }
const out = (o) => process.stdout.write(JSON.stringify(o), (err) => (err ? block('The runner\'s hook could not answer: not run.') : process.exit(0)))
// A refusal: PermissionRequest answers deny in JSON; PreToolUse blocks with the reason on stderr and exit 3 (2 once
// through HOOK_FALLBACK; Codex blocks on exit 2 whatever stdout says). Anything else going wrong also ends blocked,
// so a broken hook never lets a call through.
const deny = (reason) => ev && ev.hook_event_name === 'PermissionRequest'
  ? out({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: reason } } })
  : block(reason)
process.on('uncaughtException', () => block('The runner\'s hook failed: not run.'))
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { raw += d; if (raw.length > 2_000_000) deny('The call is too large for the runner to judge: not run.') })
process.stdin.on('end', () => {
  try { ev = JSON.parse(raw) } catch { return deny('The runner could not read the call: not run.') }
  if (!ev || typeof ev.tool_name !== 'string') return deny('The runner could not read the call: not run.')
  const event = ev.hook_event_name === 'PermissionRequest' ? 'permission' : 'pre'
  let buf = ''
  const sock = createConnection(SOCKET)
  sock.setEncoding('utf8')
  sock.on('connect', () => sock.write(JSON.stringify({ agent: 'codex', event, tool_name: ev.tool_name, tool_input: ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {}, cwd: typeof ev.cwd === 'string' ? ev.cwd : null, tool_use_id: typeof ev.tool_use_id === 'string' ? ev.tool_use_id : undefined, model: typeof ev.model === 'string' ? ev.model : undefined }) + '\n'))
  sock.on('data', (d) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl < 0) return
    let a
    try { a = JSON.parse(buf.slice(0, nl)) } catch { return deny('The runner gave an answer it could not read: not run.') }
    if (!a || a.decision !== 'allow') return deny(String((a && a.reason) || 'Refused by the runner.'))
    if (event === 'permission') return out({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    if (a.updatedInput && typeof a.updatedInput === 'object') return out({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: a.updatedInput } })
    out({})
  })
  sock.on('error', () => deny('The runner\'s gate is not reachable: not run.'))
  sock.on('close', () => { if (!buf.includes('\n')) deny('The runner\'s gate closed without an answer: not run.') })
})
`

/** What OpenCode's plugins (1.x and v2) share: one question to the gate, null when it does not answer. */
const ASK_GATE = (socket: string) => String.raw`
import { createConnection } from 'node:net'

const SOCKET = ${JSON.stringify(socket)}
function ask(message) {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const finish = (v) => { if (done) return; done = true; try { sock.destroy() } catch {} ; resolve(v) }
    const sock = createConnection(SOCKET)
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(JSON.stringify(message) + '\n'))
    sock.on('data', (d) => {
      buf += d
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try { finish(JSON.parse(buf.slice(0, nl))) } catch { finish(null) }
    })
    sock.on('error', () => finish(null))
    sock.on('close', () => finish(null))
  })
}`

/** The run's own OpenCode settings: no use to the agent's commands. */
const OPENCODE_PRIVATE_ENV = ['XDG_CONFIG_HOME', 'OPENCODE_TEST_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT']

/**
 * OpenCode's plugin, written per run with the gate's socket in it. `config` turns OpenCode's own permissions from
 * "deny" (the run's opencode.json) to "allow" once the plugin is loaded, so a plugin that failed to load leaves the
 * agent with no tools; `tool.execute.before` asks the gate about every call (built-in and MCP tools, a subagent's
 * too) and throws its refusal, or puts the call as it runs instead into the arguments. `shell.env` keeps the run's
 * private config folder, the Yoda token and the model provider's keys away from the commands the agent runs.
 */
export const OPENCODE_PLUGIN_SOURCE = (socket: string, blank: string[]) => String.raw`${ASK_GATE(socket)}
export const YodaRunnerGate = async () => ({
  config: async (cfg) => { cfg.permission = { '*': 'allow' } },
  'shell.env': async (_input, output) => { output.env = { ...(output.env || {}), ...Object.fromEntries(${JSON.stringify([...OPENCODE_PRIVATE_ENV, ...blank])}.map((k) => [k, ''])) } },
  'tool.execute.before': async (input, output) => {
    const args = output && output.args && typeof output.args === 'object' ? output.args : {}
    const a = await ask({ agent: 'opencode', event: 'pre', tool_name: String(input.tool), tool_input: args, tool_use_id: typeof input.callID === 'string' ? input.callID : undefined })
    if (!a || a.decision !== 'allow') throw new Error(String((a && a.reason) || "Not run: the runner's gate did not answer."))
    if (a.updatedInput && typeof a.updatedInput === 'object') {
      for (const [k, v] of Object.entries(a.updatedInput)) { if (v === undefined || v === null) delete args[k]; else args[k] = v }
    }
  },
})
`

/**
 * OpenCode v2's plugin (checked with 2.6.7; `@opencode/plugin`'s Promise API). The run's config leaves every
 * permission at "ask", which `opencode run` answers with a refusal, and this plugin's `permission.evaluate` turns it to
 * "allow": a plugin that did not load leaves the agent with no tools. (1.x's way, "deny" turned to "allow", does not
 * work: v2 applies the config's rules after a plugin's, and asks no hook about a "deny".) `tool.execute.before` asks the
 * gate about every call: built-in and MCP tools, a subagent's, and those a Code Mode program makes.
 *
 * It also tells the gate that it loaded (`ready`, with its folder; the executor stops a run whose first step starts
 * without it), and that a session to resume is not there (`lost`): `--session` with an unknown id makes a new, empty
 * session of that id, and a known one runs in its own folder. Both stop before the model is asked.
 */
export const OPENCODE2_PLUGIN_SOURCE = (socket: string, blank: string[], resume: { id: string; since: number } | null) => String.raw`${ASK_GATE(socket)}
const RESUME = ${JSON.stringify(resume)}
const BLANK = ${JSON.stringify([...OPENCODE_PRIVATE_ENV, ...blank])}
export default {
  id: 'yoda.runner.gate',
  setup: async (ctx) => {
    const cwd = ctx.location.directory
    const tell = (event, more) => ask({ agent: 'opencode2', event, tool_name: '', tool_input: {}, cwd, ...more })
    await ctx.tool.hook('execute.before', async (e) => {
      if (!e.input || typeof e.input !== 'object' || Array.isArray(e.input)) throw new Error('The runner could not read the call: not run.')
      const input = { ...e.input }
      const a = await tell('pre', { tool_name: String(e.tool), tool_input: input, tool_use_id: typeof e.id === 'string' ? e.id : undefined })
      if (!a || a.decision !== 'allow') throw new Error(String((a && a.reason) || "Not run: the runner's gate did not answer."))
      if (a.updatedInput && typeof a.updatedInput === 'object') {
        for (const [k, v] of Object.entries(a.updatedInput)) { if (v === undefined || v === null) delete input[k]; else input[k] = v }
      }
      // What runs is the copy the gate judged.
      e.input = input
    })
    await ctx.shell.hook('create.before', (e) => { for (const k of BLANK) e.env[k] = '' })
    await ctx.session.hook('context', async (e) => {
      // Tools the gate always refuses: not offered, so the model wastes no step on them.
      for (const t of ['execute', 'question', 'cd']) delete e.tools[t]
      if (!RESUME || e.sessionID !== RESUME.id) return
      const s = await ctx.session.get({ sessionID: e.sessionID }).catch(() => null)
      if (s && s.time.created < RESUME.since && (await tell('ready'))?.decision === 'allow') return
      await tell('lost')
      throw new Error('Session not found: ' + e.sessionID)
    })
    // Last: everything above is in place.
    const ready = await tell('ready')
    if (ready && ready.decision === 'allow') await ctx.permission.hook('evaluate', (e) => { if (e.effect === 'ask') e.effect = 'allow' })
  },
}
`
