import { spawnSync } from 'node:child_process'
import { delimiter } from 'node:path'
import { RunUsage, TOKEN_SAVERS, bashRuleMatches } from '@yoda/shared'
import { AGENT_ALLOWED_TOOLS, AGENT_DISALLOWED_TOOLS, AGENT_MOCK_RULES, AGENT_OUT_RULES, RUNNER_ONLY_TOOL_RULES, RUNNER_SECRET_DENIALS, agentFileTools, agentGitDenials, agentGitRules, agentInfraChangeTools, agentKnowledgeTools, agentWebTools, agentWriteRules, type RunnerConfig } from '../config.js'
import { claudeStream, type ClaudeResultEvent } from '../session.js'
import { CODE_GIT_DENIALS, codeDenials, deniedCalls } from '../build-tools.js'
import { installGitGuard } from '../git-guard.js'
import { gitGuardOptions } from './git-options.js'
import { isolatedSettingsArgs } from '../agent-settings.js'
import { AUTO_GATE_MATCHER, PRE_TOOL_MATCHER, checkAgentSed } from '../supervisor.js'
import { installSaverLink, saverEnv } from '../token-saver.js'
import { runProcess } from './process.js'
import { agentEnv, agentPath, childEnv, idleLimit, notStarted, readMarker, tail, timedOutText, type Executor, type ExecutorInput, type ExecutorOptions } from './types.js'

type ClaudeResult = ClaudeResultEvent & {
  /** The HTTP status of the API error that ended the session, when one did (Claude Code 2.1+). */
  api_error_status?: number | null
  /** Why the session could not start (`resume_target_not_found` for `--resume` of an unknown session). */
  startup_failure_reason?: string
  errors?: string[]
}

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

/** An API or network failure in Claude Code's words (its `API Error: …` results, Node's network errors). */
const NETWORK_TEXT =
  /API Error: (Connection error|Request timed out|5\d\d|429|529)|overloaded_error|Overloaded|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|fetch failed|socket hang up|getaddrinfo|network (error|is unreachable)|Connection error/i
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504, 529])

/** The session ended on the network or the API (not on the agent's work): resuming it later may finish it. */
export function networkFailure(r: ClaudeResult | null, stderr: string, stdout: string): boolean {
  if (r) {
    if (!r.is_error && r.subtype === 'success') return false
    if (typeof r.api_error_status === 'number' && RETRY_STATUS.has(r.api_error_status)) return true
    return NETWORK_TEXT.test(String(r.result ?? '')) || NETWORK_TEXT.test(stderr.slice(-4000))
  }
  return NETWORK_TEXT.test(stderr.slice(-4000)) || NETWORK_TEXT.test(stdout.slice(-4000))
}

/** A resume of a session Claude Code does not have (`--resume <id>`). */
const NO_SESSION = /No conversation found with session ID|session .* (was )?not found/i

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
  /** A write task: the folder of its writable repository; file changes are allowed there (commits and pushes stay denied: the runner does them). */
  write: string | null = null,
  /** An infra change task: the plan tool (`propose_infra_change`) is allowed. */
  infraChange = false,
  /** A UI mockup (1.52): its pages are written in mock/ too. */
  mockup = false,
): { allowed: string[]; disallowed: string[]; mode: 'dontAsk' } {
  // The yoda web, knowledge and file tools the operator did not deny; only the fixed agent denials of them are
  // lifted, never the config's.
  const webRules = [
    ...(web ? agentWebTools(cfg) : []),
    ...(knowledge ? agentKnowledgeTools(cfg) : []),
    ...(files ? agentFileTools(cfg) : []),
    ...(infraChange ? agentInfraChangeTools(cfg) : []),
  ].map(
    (t) => `mcp__yoda__${t}`,
  )
  // A task with files writes under out/ only: the blanket Write / Edit denials give way to path rules for out/.
  const writeRules = [...(files ? AGENT_OUT_RULES : []), ...(files && mockup ? AGENT_MOCK_RULES : []), ...(write ? agentWriteRules(write) : [])]
  const lifted = new Set([...webRules, ...(files || write ? ['Write', 'Edit', 'MultiEdit'] : [])])
  const allowed = [...AGENT_ALLOWED_TOOLS, ...(exec ? (cfg.agentExecTools ?? []) : []), ...toolRules, ...webRules, ...writeRules]
  // Claude Code's own WebSearch / WebFetch stay denied: the web goes through core (filter, guard, log).
  const disallowed = [...new Set([...AGENT_DISALLOWED_TOOLS.filter((t) => !lifted.has(t)), ...(write ? agentGitDenials(write) : []), ...cfg.disallowedTools])]
  return { allowed, disallowed, mode: 'dontAsk' }
}

/** Claude Code rules that deny changing files under an absolute folder. */
export const readOnlyRules = (dir: string): string[] => {
  const d = `/${dir.replace(/\/+$/, '')}/**`
  return [`Write(${d})`, `Edit(${d})`, `MultiEdit(${d})`, `NotebookEdit(${d})`]
}

/**
 * Claude Code, headless: `claude -p --output-format stream-json --verbose --mcp-config <file> --strict-mcp-config
 * --allowedTools <...> --disallowedTools <...> --permission-mode <mode> ...extraArgs`, cwd = the worktree. Each
 * tool rule is its own argument (the flags are variadic; a flag ends the list). The prompt goes on stdin (a context pack can be
 * larger than one command-line argument may be). The stream's events become session steps (`input.onSession`);
 * its final `result` event is the run's result. `stream-json` prints one message per line whatever the user's
 * `verbose` setting (with it on, `json` prints an array of every message instead of the result object).
 */
export { CODE_BRANCH_DENIALS } from '../build-tools.js'
/**
 * Security review of 1.81.0 (L3): with the token saver's hook the run's settings no longer turn every hook off, so a
 * code run's file tools never write Claude Code's own folder (agents and skills with hooks of their own). The
 * supervisor refuses any case of `.claude` when it is asked; these cover the common spellings without a prompt.
 */
/** Every case spelling of `.claude` (64): a case-insensitive file system (APFS, NTFS) reads them as one folder. */
export const CLAUDE_DIR_SPELLINGS: string[] = [...'claude'].reduce<string[]>((acc, ch) => acc.flatMap((p) => [p + ch, p + ch.toUpperCase()]), ['.'])
export const CLAUDE_CONFIG_DENIALS = CLAUDE_DIR_SPELLINGS.flatMap((n) =>
  ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].flatMap((t) => [`${t}(./${n}/**)`, `${t}(./**/${n}/**)`]),
)
/**
 * Security re-review of 1.81.0 (R1): a Claude Code allow rule answers before the permission prompt tool, so with the
 * supervisor on a code run gets no allow rule that lets a git command through: every git call goes to the supervisor's
 * policy (`judgeLocally`), which allows the same everyday git and escalates or refuses the rest (`git mv` into
 * `.claude/`, `git restore -s`, `git commit --amend`, `add -f`, a worktree with links out). This was so since 1.80.0.
 */
const GIT_CALLS = ['git add -f x', 'git commit --amend', 'git status', 'git diff', 'git log', 'git show', 'git restore -s HEAD x', 'git rm -f x', 'git mv a .claude/a', 'git grep x', 'git blame x', 'git --no-pager rm x']
const GIT_PROBES = [...GIT_CALLS, ...['rtk', 'rtk proxy', 'command', 'command rtk', 'env', 'exec', 'nohup', 'nice', 'time', 'xargs', 'sudo'].flatMap((w) => GIT_CALLS.map((c) => `${w} ${c}`))]
/**
 * Re-review 2 of 1.81.0 (T1): what may run another program by name, so an allow rule that starts with one (`Bash(rtk
 * git:*)`, `Bash(rtk:*)`, `Bash(command:*)`, `Bash(env git:*)`) could let git round the supervisor. Token savers
 * included (`unwrapCommand` unwraps them and `command`).
 */
const WRAPPERS = new Set(['command', 'builtin', 'env', 'exec', 'eval', 'nohup', 'nice', 'ionice', 'chrt', 'taskset', 'time', 'timeout', 'gtimeout', 'stdbuf', 'unbuffer', 'xargs', 'parallel', 'sudo', 'doas', 'su', 'runuser', 'script', 'watch', 'caffeinate', 'arch', 'chroot', 'flock', 'setsid', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'source', '.', 'npx', 'pnpx', 'bunx', 'uvx', 'pipx', ...Object.keys(TOKEN_SAVERS)])
export const letsGitThrough = (rule: string): boolean => {
  if (rule === 'Bash' || rule.startsWith('Bash(') === false) return rule === 'Bash'
  if (GIT_PROBES.some((c) => bashRuleMatches(rule, c))) return true
  const inner = rule.slice(5, -1).trim()
  const first = (inner.split(/[\s:]/)[0] ?? '').trim()
  const name = first.slice(first.lastIndexOf('/') + 1)
  // Its first word: git or a wrapper (by any path), a variable assignment, an escaped or quoted name, or a pattern.
  return !first || name === 'git' || WRAPPERS.has(name) || /[=\\'"*?[\]{}$`]/.test(first)
}
/** The allow rules of a supervised code run: none that lets a git command round the supervisor. */
/**
 * Security re-review of PR #163, A1: a code run's agent never uses Claude Code's own web tools, whatever the runner's
 * lists say: the web goes through core's lookup tools (`mcp__yoda__web_*`, D6: lookups without the project's data,
 * filtered and logged), when the task allows the web.
 */
export const CODE_WEB_DENIALS = ['WebFetch', 'WebSearch']
/**
 * 1.87.0: a code run's agent never reads a .env file itself (absolute patterns: the worktree, sibling checkouts,
 * anywhere). The supervisor's hook puts Read and Grep of one onto its masked copy before this rule is checked, and
 * Claude Code leaves files these rules deny out of a Grep through a folder. If the hook does not answer, the read is
 * refused instead of reading the secrets.
 */
export const ENV_READ_DENIALS = ['Read(//**/.env)', 'Read(//**/.env.*)']

export const supervisedAllow = (allowed: readonly string[]): string[] => allowed.filter((r) => !letsGitThrough(r))

/**
 * 1.82.0: does this machine's `claude` take `--permission-mode auto` (its help lists the choice)? Read once per
 * process; a CLI without it would refuse to start. Whether a session really runs in auto mode (the model, the plan or
 * an admin's `disableAutoMode` may turn it off) is read from the session's init event afterwards.
 */
let autoModeSupport: { ok: boolean; why: string } | null = null
export function claudeAutoModeSupport(read: () => string = () => spawnSync('claude', ['--help'], { encoding: 'utf8', timeout: 15_000 }).stdout ?? ''): { ok: boolean; why: string } {
  if (autoModeSupport) return autoModeSupport
  let help = ''
  try {
    help = read()
  } catch {
    // not there
  }
  const block = /--permission-mode[\s\S]{0,400}?\)/.exec(help)?.[0] ?? ''
  autoModeSupport = /"auto"/.test(block) ? { ok: true, why: '' } : { ok: false, why: help ? "this runner's claude CLI has no auto permission mode" : "this runner's claude CLI did not answer --help" }
  return autoModeSupport
}
/** For tests: read the CLI again. */
export const resetClaudeAutoModeSupport = () => {
  autoModeSupport = null
}

/**
 * 1.117.0: the runner's rules for one run, as the Claude executor passes them (`--allowedTools`, `--disallowedTools`,
 * `--permission-mode`). Codex and OpenCode get the same lists, enforced by the runner's gate (gate.ts, policy.ts).
 * `isolated`: the agent runs with the runner's own settings (the baseline's folder is then read-only to it too).
 */
export function claudeRules(
  cfg: Pick<RunnerConfig, 'permissionMode' | 'allowedTools' | 'disallowedTools'> & Partial<Pick<RunnerConfig, 'agentExecTools' | 'infra'>>,
  input: Pick<ExecutorInput, 'agent' | 'code' | 'extraDirs' | 'baseline'> & Partial<Pick<ExecutorInput, 'dir'>>,
  isolated: boolean,
): { allowed: string[]; disallowed: string[]; mode: string } {
  const saver = input.code?.supervisor ? (input.code.tokenSaver ?? null) : null
  const preHook = input.code?.supervisor ? (input.code.supervisor.hook ?? saver?.hook ?? null) : null
  const gitRules = input.agent?.repoDirs?.length ? agentGitRules(input.dir ?? '.', input.agent.repoDirs) : []
  const tools = input.agent
    ? agentTools(cfg, input.agent.exec, input.agent.web, input.agent.knowledge, input.agent.files, input.agent.toolRules, input.agent.write ?? null, input.agent.infraChange ?? false, input.agent.mockup ?? false)
    : input.code
      ? // A code run (1.70.0, security review M1): its git commands, never on .git itself or outside the worktree.
        { allowed: ((all) => (input.code!.supervisor ? supervisedAllow(all) : all))([...new Set([...cfg.allowedTools, ...input.code.allow])]), disallowed: [...codeDenials(cfg.disallowedTools, { push: !!input.code.gitBroker }), ...agentGitDenials('.'), ...CODE_GIT_DENIALS, ...CODE_WEB_DENIALS, ...ENV_READ_DENIALS, ...(saver || preHook || input.code.autoMode ? CLAUDE_CONFIG_DENIALS : [])], mode: cfg.permissionMode as string }
      : { allowed: cfg.allowedTools, disallowed: cfg.disallowedTools, mode: cfg.permissionMode as string }
  // A folder added read-only (an upstream checkout, a step's in/) is read-only for Claude too, not by the prompt
  // alone (security review L4): file edits there are denied (an absolute path rule starts with //).
  const readOnly = (input.extraDirs ?? []).filter((d) => !d.writable).flatMap((d) => readOnlyRules(d.path))
  const baseline = input.baseline ?? null
  const supervisor = input.code?.supervisor ?? null
  return {
    allowed: [...tools.allowed, ...gitRules],
    // The supervisor's tool is Claude Code's to call, never the agent's (Claude Code still asks it about prompts).
    // The baseline's cache is read-only to the agent (the files are 0400 too).
    disallowed: [...new Set([...tools.disallowed, ...RUNNER_ONLY_TOOL_RULES(), ...RUNNER_SECRET_DENIALS(cfg as Pick<RunnerConfig, 'infra'> & { codexHome?: string }), ...readOnly, ...(isolated && baseline ? readOnlyRules(baseline.dir) : []), ...(supervisor ? [`mcp__${supervisor.server}`] : [])])],
    mode: tools.mode,
  }
}

export function claudeExecutor(
  cfg: Pick<RunnerConfig, 'permissionMode' | 'extraArgs' | 'allowedTools' | 'disallowedTools'> & Partial<Pick<RunnerConfig, 'agentExecTools' | 'agentSettings'>>,
  opts: ExecutorOptions = {},
): Executor {
  return {
    name: 'claude',
    async run(input) {
      const saver = input.code?.supervisor ? (input.code.tokenSaver ?? null) : null
      // 1.87.0: the supervisor's PreToolUse hook outside auto mode (masked .env reads, the token saver).
      const preHook = input.code?.supervisor ? (input.code.supervisor.hook ?? saver?.hook ?? null) : null
      // 1.80.0: the agent's own settings, not this machine's user's (their hooks, rules, plugins, CLAUDE.md).
      // 1.82.0: in auto mode the supervisor's gate is the one hook (it also puts allowed calls through the token saver).
      const auto = input.code?.supervisor && input.code.autoMode ? input.code.autoMode : null
      const isolated =
        (input.agent || input.code) && (cfg.agentSettings ?? 'isolated') === 'isolated'
          ? await isolatedSettingsArgs(opts.env ?? process.env, auto ? auto.hook : (preHook ?? input.agent?.gate ?? null), auto ? AUTO_GATE_MATCHER : preHook ? PRE_TOOL_MATCHER : 'Bash')
          : null
      const baseline = input.baseline ?? null
      const supervisor = input.code?.supervisor ?? null
      const tools = claudeRules(cfg, input, !!isolated)
      const args = [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--mcp-config',
        input.mcpConfigPath,
        '--strict-mcp-config',
        ...(tools.allowed.length ? ['--allowedTools', ...tools.allowed] : []),
        '--disallowedTools',
        ...tools.disallowed,
        // A workflow step's in/ and out/ sit next to the worktree, never in it (nothing there is committed).
        ...(input.extraDirs ?? []).flatMap((d) => ['--add-dir', d.path]),
        '--permission-mode',
        auto && isolated ? 'auto' : tools.mode,
        ...(supervisor ? ['--permission-prompt-tool', supervisor.tool] : []),
        ...(isolated?.args ?? []),
        // 1.83.0: the agent baseline (instructions, skills, agents, plugins), only on top of the isolated settings.
        ...(isolated && baseline ? baseline.args : []),
        // The session id is the run's, so a run interrupted by the network (or a runner restart) can be resumed.
        ...(input.session ? (input.session.resume ? ['--resume', input.session.id] : ['--session-id', input.session.id]) : []),
        ...cfg.extraArgs,
      ]
      const stream = claudeStream(input.onSession)
      const env = input.agent || input.code ? agentEnv(opts.env ?? process.env) : childEnv(opts.env ?? process.env)
      // 1.83.0: Claude Code's own auto-memory is off for an isolated agent: it would write into the host user's
      // ~/.claude/projects. Shared memory goes through Yoda instead (write_knowledge, type memory, reviewed by people).
      if (isolated) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
      // Security re-review 2, R4: nothing on the agent's PATH inside the run's folders, nothing relative.
      if (input.agent || input.code) env.PATH = agentPath(env.PATH ?? '', [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)])
      // 1.79.0: the run's sandboxed checks (`yoda-check`) come first on the agent's PATH.
      if (input.code?.pathDirs?.length) env.PATH = [...input.code.pathDirs, env.PATH ?? ''].join(delimiter)
      if (input.agent?.pathDirs?.length) env.PATH = [...input.agent.pathDirs, env.PATH ?? ''].join(delimiter)
      // 1.81.0: the pinned token saver: its bare name finds it (a folder of the runner's first), no telemetry, its savings
      // in the run's file.
      const saverLink = saver ? await installSaverLink(saver) : null
      if (saver && saverLink) Object.assign(env, saverEnv(env, saver, saver.db), { PATH: [saverLink.dir, env.PATH ?? ''].join(delimiter) })
      // 1.80.0: an approval may wait for a person: the prompt tool's call may last as long as the run.
      if (supervisor) env.MCP_TOOL_TIMEOUT = String(Math.max(60_000, input.timeoutMs))
      // The agent's git works only inside its folders (security re-review N1): prefix rules cannot say so.
      const guard = input.agent || input.code ? await installGitGuard(env, [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)], gitGuardOptions(input)) : null
      // Re-review 2 of PR #169, R2: sed -i is read as the sed on exactly this PATH reads it.
      if (input.code) checkAgentSed((guard?.env ?? env).PATH ?? '')
      const p = await runProcess('claude', args, {
        cwd: input.dir,
        env: guard?.env ?? env,
        stdin: input.prompt,
        timeoutMs: input.timeoutMs,
        ...idleLimit(input),
        signal: input.signal,
        killGraceMs: opts.killGraceMs,
        onStdoutLine: stream.line,
        keepStdoutTail: true,
      }).finally(async () => {
        await guard?.cleanup()
        await isolated?.cleanup()
        await saverLink?.cleanup()
      })
      if (p.spawnError) return notStarted('claude', p.spawnError)
      if (p.timedOut) return { ok: false, summary: timedOutText('claude', p, input), needsHuman: false }
      if (p.aborted) return { ok: false, summary: 'claude was stopped', needsHuman: false }
      // The stream keeps the whole result event, fields this type adds included.
      const r = (stream.result as ClaudeResult | null) ?? parseResult(p.stdout)
      if (!r) {
        const why = p.code === 0 ? 'claude printed no JSON result' : `claude exited with ${p.code ?? p.signal}`
        const sessionLost = !!input.session?.resume && NO_SESSION.test(`${p.stderr}\n${p.stdout.slice(-4000)}`)
        return {
          ok: false,
          summary: `${why}: ${tail(p.stderr) || tail(p.stdout)}`,
          needsHuman: false,
          ...(sessionLost ? { sessionLost } : networkFailure(null, p.stderr, p.stdout) ? { retryable: true } : {}),
        }
      }
      if (input.session?.resume && (r.startup_failure_reason === 'resume_target_not_found' || NO_SESSION.test(`${(r.errors ?? []).join('\n')}\n${p.stderr}`))) {
        return { ok: false, summary: `claude has no session ${input.session.id} to resume`, needsHuman: false, sessionLost: true }
      }
      const { needsHuman, summary } = readMarker(String(r.result ?? ''))
      const usage = usageOf(r)
      const ok = p.code === 0 && !r.is_error && r.subtype === 'success'
      const denied = deniedCalls(r.permission_denials)
      return {
        ok,
        ...(denied.length ? { denied } : {}),
        summary: ok ? summary : `claude failed (${r.subtype ?? 'error'}): ${summary || tail(p.stderr)}`,
        needsHuman: ok && needsHuman,
        ...(usage ? { usage } : {}),
        ...(stream.permissionMode ? { permissionMode: stream.permissionMode } : {}),
        ...(!ok && networkFailure(r, p.stderr, p.stdout) ? { retryable: true } : {}),
      }
    },
  }
}
