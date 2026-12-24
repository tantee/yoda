import { clip, cleanSessionText, RunSessionPostResult, SESSION_BATCH_MAX, type RunSessionEventInput, type RunSessionEventKind } from '@yoda/shared'

/**
 * The agent's session, step by step, for the task page ("การทำงานของ agent"). Executors turn their CLI's event
 * stream into compact steps (`SessionStep`); `SessionSink` filters them (redaction, size) and sends them to core in
 * batches. Nothing here may fail or slow a run: every error is swallowed, and a core that cannot take the steps
 * (older than 1.23, unreachable, refusing) just stops getting them.
 */

export type SessionStep = { kind: RunSessionEventKind; text: string; tool?: string | null; ok?: boolean | null }
export type SessionListener = (step: SessionStep) => void

/** The longest step text the runner keeps: an agent's message or a final result. */
const TEXT_MAX = 1500
/** A tool call's argument summary. */
const ARGS_MAX = 240
/** A tool result's excerpt. */
const EXCERPT_MAX = 400
/** Raw text is cut to this before redaction (regexes on megabytes of tool output would slow the run). */
const RAW_MAX = 20_000

/** A step's text as it may leave the machine: cut, redacted, cut again to the kind's size. */
export function filterStep(step: SessionStep): SessionStep {
  const max = step.kind === 'tool_call' ? ARGS_MAX : step.kind === 'tool_result' ? EXCERPT_MAX : TEXT_MAX
  return { ...step, text: cleanSessionText(clip(step.text, RAW_MAX), max).trim(), tool: step.tool ? clip(step.tool, 100) : null }
}

// ---------------------------------------------------------------------------------------------------------------
// Tool arguments and results

/** Tools whose arguments carry file contents: only the path is shown. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
/** Tools whose result is a file's contents: only its size is shown. */
const READ_TOOLS = new Set(['Read', 'NotebookRead'])
/** Argument keys worth showing, in order. */
const ARG_KEYS = ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'glob', 'query', 'url', 'description', 'runId', 'note', 'prompt']

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v))
const lines = (s: string) => (s ? s.split('\n').length : 0)

/** A short summary of a tool call's arguments: the telling keys only, never written file contents. */
export function summarizeArgs(tool: string, input: unknown): string {
  if (!input || typeof input !== 'object') return clip(str(input), ARGS_MAX)
  const o = input as Record<string, unknown>
  if (WRITE_TOOLS.has(tool)) return str(o.file_path ?? o.notebook_path ?? o.path)
  const parts: string[] = []
  for (const k of ARG_KEYS) {
    if (o[k] === undefined || o[k] === null || o[k] === '') continue
    parts.push(k === 'command' || k === 'file_path' || k === 'path' ? str(o[k]) : `${k}: ${str(o[k])}`)
  }
  // An unknown tool (MCP): its first few scalar arguments.
  if (!parts.length) {
    for (const [k, v] of Object.entries(o).slice(0, 3)) if (typeof v !== 'object' || v === null) parts.push(`${k}: ${str(v)}`)
  }
  return clip(parts.join(' · '), ARGS_MAX)
}

/** The text of a tool result's `content` (a string, or text blocks). */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('\n')
  return ''
}

/** A short excerpt of a tool's result: file reads only by size, other output by its first lines. */
export function summarizeResult(tool: string | null, text: string, ok: boolean): string {
  if (ok && tool && READ_TOOLS.has(tool)) return `${lines(text)} lines read`
  if (ok && tool && WRITE_TOOLS.has(tool)) return 'saved'
  return clip(text.trim(), EXCERPT_MAX)
}

// ---------------------------------------------------------------------------------------------------------------
// Claude Code: `--output-format stream-json --verbose`

export type ClaudeResultEvent = {
  type?: string
  subtype?: string
  is_error?: boolean
  result?: string
  total_cost_usd?: number
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number }
  modelUsage?: Record<string, { costUSD?: number; outputTokens?: number }>
  /** The tool calls the permission policy refused (Claude Code 2.x). */
  permission_denials?: { tool_name?: string; tool_use_id?: string; tool_input?: unknown }[]
}

type Block = { type?: string; text?: string; name?: string; id?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }

/**
 * Reads Claude Code's stream line by line: assistant text and tool calls, tool results (matched to their call by
 * id), and the final `result` event (kept for the executor). Lines that are not JSON, or JSON of another shape,
 * are skipped.
 */
export function claudeStream(emit: SessionListener = () => undefined) {
  const tools = new Map<string, string>()
  let result: ClaudeResultEvent | null = null
  /** 1.82.0: the permission mode the session started in (its `system`/`init` event). */
  let permissionMode: string | null = null
  return {
    line(raw: string): void {
      const s = raw.trim()
      if (!s.startsWith('{')) return
      let e: { type?: string; subtype?: string; message?: { content?: unknown }; result?: unknown; is_error?: boolean }
      try {
        e = JSON.parse(s)
      } catch {
        return
      }
      if (!e || typeof e !== 'object') return
      if (e.type === 'system' && e.subtype === 'init' && typeof (e as { permissionMode?: unknown }).permissionMode === 'string') {
        permissionMode = (e as { permissionMode: string }).permissionMode
        return
      }
      if (e.type === 'result') {
        result = e as ClaudeResultEvent
        const ok = e.subtype === 'success' && !e.is_error
        emit({ kind: ok ? 'result' : 'error', text: typeof e.result === 'string' && e.result ? e.result : `claude ended: ${e.subtype ?? 'error'}`, ok })
        return
      }
      const content = Array.isArray(e.message?.content) ? (e.message!.content as Block[]) : []
      if (e.type === 'assistant') {
        for (const b of content) {
          if (b?.type === 'text' && b.text?.trim()) emit({ kind: 'text', text: b.text })
          else if (b?.type === 'tool_use' && b.name) {
            if (b.id) tools.set(b.id, b.name)
            emit({ kind: 'tool_call', tool: b.name, text: summarizeArgs(b.name, b.input) })
          }
        }
      } else if (e.type === 'user') {
        for (const b of content) {
          if (b?.type !== 'tool_result') continue
          const tool = (b.tool_use_id && tools.get(b.tool_use_id)) || null
          const ok = !b.is_error
          emit({ kind: 'tool_result', tool, ok, text: summarizeResult(tool, resultText(b.content), ok) })
        }
      }
    },
    get result(): ClaudeResultEvent | null {
      return result
    },
    get permissionMode(): string | null {
      return permissionMode
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Codex: `codex exec --json` (thread / turn / item events)

type CodexItem = {
  id?: string
  type?: string
  text?: string
  command?: string
  aggregated_output?: string
  exit_code?: number | null
  status?: string
  changes?: { path?: string; kind?: string }[]
  server?: string
  tool?: string
  arguments?: unknown
  query?: string
  message?: string
}

/** Reads `codex exec --json` events: agent messages, commands, file changes, MCP calls, web searches, errors. */
export function codexStream(emit: SessionListener = () => undefined) {
  return {
    line(raw: string): void {
      const s = raw.trim()
      if (!s.startsWith('{')) return
      let e: { type?: string; item?: CodexItem; error?: { message?: string }; message?: string }
      try {
        e = JSON.parse(s)
      } catch {
        return
      }
      if (!e || typeof e !== 'object') return
      if (e.type === 'turn.failed' || e.type === 'error') {
        emit({ kind: 'error', text: e.error?.message ?? e.message ?? e.type })
        return
      }
      const it = e.item
      if (!it || typeof it !== 'object') return
      if (e.type === 'item.started') {
        if (it.type === 'command_execution') emit({ kind: 'tool_call', tool: 'shell', text: str(it.command) })
        else if (it.type === 'mcp_tool_call') emit({ kind: 'tool_call', tool: `${it.server ?? 'mcp'}.${it.tool ?? '?'}`, text: summarizeArgs(it.tool ?? '', it.arguments) })
        return
      }
      if (e.type !== 'item.completed') return
      switch (it.type) {
        case 'agent_message':
          if (it.text?.trim()) emit({ kind: 'text', text: it.text })
          break
        case 'command_execution': {
          const ok = it.exit_code === 0 || (it.exit_code === undefined && it.status === 'completed')
          emit({ kind: 'tool_result', tool: 'shell', ok, text: summarizeResult('shell', `${it.exit_code !== undefined && it.exit_code !== null ? `exit ${it.exit_code}\n` : ''}${it.aggregated_output ?? ''}`, ok) })
          break
        }
        case 'file_change':
          emit({ kind: 'tool_call', tool: 'file_change', text: (it.changes ?? []).map((c) => `${c.kind ?? 'update'} ${c.path ?? ''}`.trim()).join(', ') })
          break
        case 'mcp_tool_call':
          emit({ kind: 'tool_result', tool: `${it.server ?? 'mcp'}.${it.tool ?? '?'}`, ok: it.status !== 'failed', text: it.status ?? '' })
          break
        case 'web_search':
          emit({ kind: 'tool_call', tool: 'web_search', text: str(it.query) })
          break
        // 1.117.0 (codex-cli 0.179): a call that did not run (the runner's gate refused it, or no such tool).
        case 'tool_call':
          emit({ kind: 'tool_result', tool: it.tool ?? 'tool', ok: false, text: 'not run' })
          break
        case 'error':
          emit({ kind: 'error', text: it.message ?? 'error' })
          break
      }
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// OpenCode: `opencode run --format json` (step_start / text / tool_use / step_finish / error)

type OpencodePart = { type?: string; text?: string; tool?: string; reason?: string; state?: { status?: string; input?: unknown; output?: string; error?: string } }

/** OpenCode's tool names (1.x, and v2's `shell` and `subagent`) as the task page shows them (Claude Code's where they are the same tool). */
const OPENCODE_TOOL_NAMES: Record<string, string> = { bash: 'Bash', read: 'Read', write: 'Write', edit: 'Edit', multiedit: 'MultiEdit', glob: 'Glob', grep: 'Grep', list: 'LS', webfetch: 'WebFetch', todowrite: 'TodoWrite', task: 'Task', skill: 'Skill', shell: 'Bash', subagent: 'Task' }
const OPENCODE_ARG_NAMES: Record<string, string> = { filePath: 'file_path', include: 'glob' }

/** Reads `opencode run --format json` events: the agent's text, each tool call with its result, errors. */
export function opencodeStream(emit: SessionListener = () => undefined) {
  return {
    line(raw: string): void {
      const s = raw.trim()
      if (!s.startsWith('{')) return
      let e: { type?: string; part?: OpencodePart; error?: { name?: string; message?: string; data?: { message?: string } } }
      try {
        e = JSON.parse(s)
      } catch {
        return
      }
      if (!e || typeof e !== 'object') return
      if (e.type === 'error') {
        emit({ kind: 'error', text: e.error?.data?.message ?? e.error?.message ?? e.error?.name ?? 'error' })
        return
      }
      const p = e.part
      if (!p) return
      if (e.type === 'text' && p.text?.trim()) emit({ kind: 'text', text: p.text })
      else if (e.type === 'tool_use' && p.tool) {
        const tool = OPENCODE_TOOL_NAMES[p.tool] ?? (p.tool.startsWith('yoda_') ? `mcp__yoda__${p.tool.slice(5)}` : p.tool)
        // v2 names the file of read, write and edit `path` (as grep and glob name their folder).
        const file = ['read', 'write', 'edit'].includes(p.tool)
        const input = p.state?.input && typeof p.state.input === 'object' ? Object.fromEntries(Object.entries(p.state.input as Record<string, unknown>).map(([k, v]) => [file && k === 'path' ? 'file_path' : (OPENCODE_ARG_NAMES[k] ?? k), v])) : p.state?.input
        emit({ kind: 'tool_call', tool, text: summarizeArgs(tool, input) })
        const ok = p.state?.status === 'completed'
        emit({ kind: 'tool_result', tool, ok, text: summarizeResult(tool, ok ? (p.state?.output ?? '') : (p.state?.error ?? p.state?.status ?? ''), ok) })
      }
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Sending

export type SinkOptions = {
  coreUrl: string
  token: string
  runId: string
  fetch?: typeof fetch
  /** Wait at most this long before sending what is buffered (default 2 s). */
  flushMs?: number
  /** Per request (default 5 s). */
  timeoutMs?: number
  /** Retries of one batch after the first try (default 2), `retryMs` apart (doubling, default 500 ms). */
  retries?: number
  retryMs?: number
  /** Steps kept while core is slow; the oldest are dropped beyond it (default 500). */
  bufferMax?: number
  now?: () => Date
  log?: (line: string) => void
}

/** Batches that failed every retry before the sink gives up on core for this run. */
const GIVE_UP_AFTER = 3

/**
 * Sends steps to `POST <core>/runner/runs/:id/session` with the runner token: buffered, a batch every `flushMs`
 * (or sooner once a full batch is waiting), retried briefly, dropped when core keeps failing. A core without the
 * endpoint (404, older than 1.23), a refused token or a full session turns it off for the run. `push` never
 * throws; `close` sends what is left within a short deadline.
 */
export class SessionSink {
  private buf: RunSessionEventInput[] = []
  private timer: NodeJS.Timeout | null = null
  private sending: Promise<void> | null = null
  private failures = 0
  private off = false
  dropped = 0
  sent = 0
  private readonly o: Required<Omit<SinkOptions, 'log'>> & Pick<SinkOptions, 'log'>

  constructor(opts: SinkOptions) {
    this.o = { fetch: globalThis.fetch, flushMs: 2000, timeoutMs: 5000, retries: 2, retryMs: 500, bufferMax: 500, now: () => new Date(), ...opts }
  }

  get disabled(): boolean {
    return this.off
  }

  /** Adds a step (filtered here, before anything leaves the machine). */
  push = (step: SessionStep): void => {
    if (this.off) return
    try {
      const f = filterStep(step)
      if (!f.text && f.kind !== 'tool_result' && f.kind !== 'result') return
      this.buf.push({ at: this.o.now().toISOString(), kind: f.kind, text: f.text, tool: f.tool ?? null, ok: f.ok ?? null })
      if (this.buf.length > this.o.bufferMax) {
        const extra = this.buf.length - this.o.bufferMax
        this.buf.splice(0, extra)
        this.dropped += extra
      }
      if (this.buf.length >= SESSION_BATCH_MAX) this.kick()
      else this.timer ??= setTimeout(() => this.kick(), this.o.flushMs)
    } catch {
      // Never let the session view affect the run.
    }
  }

  private kick(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.sending || this.off) return
    this.sending = this.drain().finally(() => {
      this.sending = null
      if (this.buf.length && !this.off) this.timer ??= setTimeout(() => this.kick(), this.o.flushMs)
    })
  }

  private async drain(): Promise<void> {
    while (this.buf.length && !this.off) {
      const batch = this.buf.splice(0, SESSION_BATCH_MAX)
      const ok = await this.send(batch)
      if (!ok) {
        this.dropped += batch.length
        if (++this.failures >= GIVE_UP_AFTER) this.stop('core keeps failing')
        return
      }
      this.failures = 0
      this.sent += batch.length
    }
  }

  private stop(why: string): void {
    if (this.off) return
    this.off = true
    this.dropped += this.buf.length
    this.buf = []
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.o.log?.(`run ${this.o.runId}: session view off (${why})`)
  }

  /** One batch, with retries. False when it could not be delivered. */
  private async send(events: RunSessionEventInput[]): Promise<boolean> {
    const url = `${this.o.coreUrl.replace(/\/+$/, '')}/runner/runs/${encodeURIComponent(this.o.runId)}/session`
    let wait = this.o.retryMs
    for (let attempt = 0; attempt <= this.o.retries; attempt++) {
      if (attempt) {
        await new Promise((r) => setTimeout(r, wait).unref())
        wait *= 2
      }
      try {
        const res = await this.o.fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.o.token}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ events }),
          signal: AbortSignal.timeout(this.o.timeoutMs),
          redirect: 'error',
        })
        if (res.ok) {
          const body = RunSessionPostResult.safeParse(await res.json().catch(() => null))
          if (body.success && body.data.full) this.stop('the session is full')
          return true
        }
        await res.body?.cancel().catch(() => undefined)
        // Not worth retrying: an older core, a refused token, a run that is not this runner's, a bad batch.
        if (res.status === 404 || res.status === 405) {
          this.stop('core does not take session steps (older than 1.23?)')
          return false
        }
        if (res.status === 401 || res.status === 403 || res.status === 409) {
          this.stop(`core refused them (HTTP ${res.status})`)
          return false
        }
        if (res.status === 400 || res.status === 413) return false
      } catch {
        // Unreachable or timed out: retry.
      }
    }
    return false
  }

  /** Sends what is left, waiting at most `deadlineMs` (default 5 s), then turns the sink off. */
  async close(deadlineMs = 5000): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const done = (async () => {
      if (this.sending) await this.sending
      if (!this.off && this.buf.length) await this.drain()
    })().catch(() => undefined)
    let t: NodeJS.Timeout | undefined
    await Promise.race([done, new Promise<void>((r) => (t = setTimeout(r, deadlineMs)))])
    clearTimeout(t)
    this.off = true
  }
}
