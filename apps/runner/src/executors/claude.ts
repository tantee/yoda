import { RunUsage } from '@yoda/shared'
import { AGENT_ALLOWED_TOOLS, AGENT_DISALLOWED_TOOLS, AGENT_OUT_RULES, agentFileTools, agentKnowledgeTools, agentWebTools, type RunnerConfig } from '../config.js'
import { claudeStream, type ClaudeResultEvent } from '../session.js'
import { runProcess } from './process.js'
import { childEnv, notStarted, readMarker, tail, type Executor, type ExecutorOptions } from './types.js'

type ClaudeResult = ClaudeResultEvent

const isResult = (v: unknown): v is ClaudeResult => !!v && typeof v === 'object' && !Array.isArray(v) && (v as ClaudeResult).type === 'result'

/**
 * The final `result` message, whatever shape Claude Code printed: `stream-json` (one message per line, what the
 * runner asks for), `json` (one object) or `json` with `verbose` on in the user's settings (one array of every
 * message). The last result found wins. Exported for tests.
 */
export function parseResult(stdout: string): ClaudeResult | null {
  const lines = stdout.trim().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith('{') && !line.startsWith('[')) continue
    let v: unknown
    try {
      v = JSON.parse(line)
    } catch {
      continue
    }
    if (isResult(v)) return v
    if (Array.isArray(v)) {
      const found = v.findLast(isResult)
      if (found) return found
    }
  }
  // A pretty-printed object or array spread over lines.
  try {
    const v = JSON.parse(stdout.trim()) as unknown
    if (isResult(v)) return v
    if (Array.isArray(v)) return v.findLast(isResult) ?? null
  } catch {
    // Not JSON as a whole either.
  }
  return null
}

function usageOf(r: ClaudeResult): RunUsage | undefined {
  const models = Object.entries(r.modelUsage ?? {})
  // The main model is the one that cost the most (Claude Code also uses a small model for side tasks).
  models.sort(([, a], [, b]) => (b.costUSD ?? 0) - (a.costUSD ?? 0) || (b.outputTokens ?? 0) - (a.outputTokens ?? 0))
  const u = r.usage ?? {}
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
  const parsed = RunUsage.safeParse({
    model: (models[0]?.[0] ?? 'claude').slice(0, 100),
    inputTokens: r.usage ? input : undefined,
    outputTokens: u.output_tokens,
    costUsd: typeof r.total_cost_usd === 'number' ? Math.min(r.total_cost_usd, 1000) : undefined,
  })
  return parsed.success ? parsed.data : undefined
}

/**
 * The read-only agent profile: read tools and git history, the agent's yoda tools, and with `exec` the runner's
 * `agentExecTools`; file changes, commits, pushes and the web denied (plus the config's own denials). `dontAsk`
 * refuses anything not allowed instead of waiting for a person.
 */
export function agentTools(
  cfg: Pick<RunnerConfig, 'disallowedTools'> & Partial<Pick<RunnerConfig, 'agentExecTools'>>,
  exec: boolean,
  web = false,
  knowledge = false,
  files = false,
  toolRules: string[] = [],
): { allowed: string[]; disallowed: string[]; mode: 'dontAsk' } {
  // The yoda web, knowledge and file tools the operator did not deny; only the fixed agent denials of them are
  // lifted, never the config's.
  const webRules = [...(web ? agentWebTools(cfg) : []), ...(knowledge ? agentKnowledgeTools(cfg) : []), ...(files ? agentFileTools(cfg) : [])].map(
    (t) => `mcp__yoda__${t}`,
  )
  // A task with files writes under out/ only: the blanket Write / Edit denials give way to path rules for out/.
  const writeRules = files ? AGENT_OUT_RULES : []
  const lifted = new Set([...webRules, ...(files ? ['Write', 'Edit', 'MultiEdit'] : [])])
  const allowed = [...AGENT_ALLOWED_TOOLS, ...(exec ? (cfg.agentExecTools ?? []) : []), ...toolRules, ...webRules, ...writeRules]
  // Claude Code's own WebSearch / WebFetch stay denied: the web goes through core (filter, guard, log).
  const disallowed = [...new Set([...AGENT_DISALLOWED_TOOLS.filter((t) => !lifted.has(t)), ...cfg.disallowedTools])]
  return { allowed, disallowed, mode: 'dontAsk' }
}

/**
 * Claude Code, headless: `claude -p --output-format stream-json --verbose --mcp-config <file> --strict-mcp-config
 * --allowedTools <...> --disallowedTools <...> --permission-mode <mode> ...extraArgs`, cwd = the worktree. Each
 * tool rule is its own argument (the flags are variadic; a flag ends the list). The prompt goes on stdin (a context pack can be
 * larger than one command-line argument may be). The stream's events become session steps (`input.onSession`);
 * its final `result` event is the run's result. `stream-json` prints one message per line whatever the user's
 * `verbose` setting (with it on, `json` prints an array of every message instead of the result object).
 */
export function claudeExecutor(
  cfg: Pick<RunnerConfig, 'permissionMode' | 'extraArgs' | 'allowedTools' | 'disallowedTools'> & Partial<Pick<RunnerConfig, 'agentExecTools'>>,
  opts: ExecutorOptions = {},
): Executor {
  return {
    name: 'claude',
    async run(input) {
      const tools = input.agent
        ? agentTools(cfg, input.agent.exec, input.agent.web, input.agent.knowledge, input.agent.files, input.agent.toolRules)
        : { allowed: cfg.allowedTools, disallowed: cfg.disallowedTools, mode: cfg.permissionMode }
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--mcp-config',
        input.mcpConfigPath,
        '--strict-mcp-config',
        ...(tools.allowed.length ? ['--allowedTools', ...tools.allowed] : []),
        ...(tools.disallowed.length ? ['--disallowedTools', ...tools.disallowed] : []),
        '--permission-mode',
        tools.mode,
        ...cfg.extraArgs,
      ]
      const stream = claudeStream(input.onSession)
      const p = await runProcess('claude', args, {
        cwd: input.dir,
        env: childEnv(opts.env ?? process.env),
        stdin: input.prompt,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        killGraceMs: opts.killGraceMs,
        onStdoutLine: stream.line,
        keepStdoutTail: true,
      })
      if (p.spawnError) return notStarted('claude', p.spawnError)
      if (p.timedOut) return { ok: false, summary: `claude timed out after ${Math.round(input.timeoutMs / 60_000)} min`, needsHuman: false }
      if (p.aborted) return { ok: false, summary: 'claude was stopped', needsHuman: false }
      const r = stream.result ?? parseResult(p.stdout)
      if (!r) {
        const why = p.code === 0 ? 'claude printed no JSON result' : `claude exited with ${p.code ?? p.signal}`
        return { ok: false, summary: `${why}: ${tail(p.stderr) || tail(p.stdout)}`, needsHuman: false }
      }
      const { needsHuman, summary } = readMarker(String(r.result ?? ''))
      const usage = usageOf(r)
      const ok = p.code === 0 && !r.is_error && r.subtype === 'success'
      return {
        ok,
        summary: ok ? summary : `claude failed (${r.subtype ?? 'error'}): ${summary || tail(p.stderr)}`,
        needsHuman: ok && needsHuman,
        ...(usage ? { usage } : {}),
      }
    },
  }
}
