import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gateCommand } from '../tool-sandbox.js'
import { codexCall, decideByRules, opencodeArgs, opencodeCall, type ClaudeCall, type RuleContext, type Rules, type Translated } from './policy.js'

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
 * "deny" until the plugin has loaded, so without the plugin no tool runs at all.
 */

export type GateAgent = 'codex' | 'opencode'

/** What the hook or plugin sends: the agent's own tool name and arguments. */
export type GateRequest = { agent: GateAgent; event: 'pre' | 'permission'; tool_name: string; tool_input: Record<string, unknown>; cwd?: string | null; tool_use_id?: string; model?: string }
/** The gate's answer, in the agent's own argument names. */
export type GateReply = { decision: 'allow' | 'deny'; reason?: string; updatedInput?: Record<string, unknown> }

/** The supervisor's two answers, over its socket (supervisor.ts): PreToolUse (`pre`) and the permission prompt. */
export type SupervisorClient = {
  pre: (call: ClaudeCall) => Promise<{ decision: 'ask' | null; reason?: string; updatedInput?: Record<string, unknown> }>
  answer: (call: ClaudeCall) => Promise<{ behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }>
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
  }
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

export type GateStats = { calls: number; denied: string[]; model?: string }

/** Decides one call of the agent (exported for tests; the socket server below calls it). */
export function createGate(o: GateOptions) {
  const stats: GateStats = { calls: 0, denied: [] }
  /** Commands the gate let through lately (a sandbox escalation of one of them is allowed). */
  const recent = new Map<string, number>()
  const remember = (command: string) => {
    recent.set(command, Date.now())
    if (recent.size > 500) recent.delete(recent.keys().next().value!)
  }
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
      : opencodeCall(req.tool_name, req.tool_input, o.ctx.cwd, o.mcpTools ?? [], req.tool_use_id)

  const decide = async (req: GateRequest): Promise<GateReply> => {
    stats.calls++
    if (req.model && !stats.model) stats.model = req.model.slice(0, 100)
    const shown = `${req.tool_name} ${JSON.stringify(req.tool_input).slice(0, 200)}`
    const t = translate(req)
    if ('decision' in t) return t.decision === 'allow' ? { decision: 'allow' } : refuse(t.why, shown)
    // Codex asks again before running an allowed command outside its sandbox: only what the gate let through just now.
    if (req.event === 'permission') {
      const cmd = t.calls.length === 1 && t.calls[0]!.tool_name === 'Bash' ? String(t.calls[0]!.input.command) : null
      const at = cmd ? recent.get(cmd) : undefined
      if (cmd && at && Date.now() - at < 30 * 60_000) return { decision: 'allow' }
      if (!cmd && t.calls.every((c) => recent.has(`${c.tool_name} ${String(c.input.file_path ?? '')}`))) return { decision: 'allow' }
      return refuse('only a call the runner has just allowed may run outside the sandbox', shown)
    }
    let changed: Record<string, unknown> | null = null
    for (const call of t.calls) {
      const d = await decideCall(call)
      if (!d.ok) return refuse(d.why, shown)
      if (call.tool_name === 'Bash') remember(String(d.call.input.command))
      else remember(`${call.tool_name} ${String(call.input.file_path ?? '')}`)
      if (t.calls.length === 1 && d.call.input !== call.input) changed = d.call.input
    }
    if (!changed) return { decision: 'allow' }
    if (req.agent === 'codex') {
      // Codex takes a new `command` only (a .env read or the token saver); the cd the runner judged is part of it.
      return typeof changed.command === 'string' ? { decision: 'allow', updatedInput: { ...req.tool_input, command: changed.command } } : { decision: 'allow' }
    }
    return { decision: 'allow', updatedInput: opencodeArgs(req.tool_name, changed) }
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
        if ((raw.agent !== 'codex' && raw.agent !== 'opencode') || typeof raw.tool_name !== 'string') throw new Error('bad request')
        req = {
          agent: raw.agent,
          event: raw.event === 'permission' ? 'permission' : 'pre',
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

const SOCKET = process.argv[2]
let ev = null
const out = (o) => process.stdout.write(JSON.stringify(o), () => process.exit(0))
const deny = (reason) => ev && ev.hook_event_name === 'PermissionRequest'
  ? out({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: reason } } })
  : out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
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

/**
 * OpenCode's plugin, written per run with the gate's socket in it. `config` turns OpenCode's own permissions from
 * "deny" (the run's opencode.json) to "allow" once the plugin is loaded, so a plugin that failed to load leaves the
 * agent with no tools; `tool.execute.before` asks the gate about every call (built-in and MCP tools, a subagent's
 * too) and throws its refusal, or puts the call as it runs instead into the arguments. `shell.env` keeps the run's
 * private config folder, the Yoda token and the model provider's keys away from the commands the agent runs.
 */
export const OPENCODE_PLUGIN_SOURCE = (socket: string, blank: string[]) => String.raw`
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
}
export const YodaRunnerGate = async () => ({
  config: async (cfg) => { cfg.permission = { '*': 'allow' } },
  'shell.env': async (_input, output) => { output.env = { ...(output.env || {}), ...Object.fromEntries(${JSON.stringify(['XDG_CONFIG_HOME', 'OPENCODE_TEST_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT', ...blank])}.map((k) => [k, ''])) } },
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
