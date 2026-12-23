import { execFile } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { RunUsage } from '@yoda/shared'
import { AGENT_YODA_TOOLS, YODA_TOOLS, agentFileTools, agentInfraChangeTools, agentKnowledgeTools, agentWebTools, agentYodaTools, mcpUrl, type RunnerConfig } from '../config.js'
import { codexStream } from '../session.js'
import { installGitGuard } from '../git-guard.js'
import { checkAgentSed } from '../supervisor.js'
import { installSaverLink, saverEnv } from '../token-saver.js'
import { agentRunDir, copySkills, runsRoot, loadAgentSession, readBaseline, saveAgentSession } from './agent-home.js'
import { claudeRules, networkFailure } from './claude.js'
import { CODEX_HOOK_SOURCE, startGate, supervisorClient } from './gate.js'
import { runProcess } from './process.js'
import { runnerUserFiles, tamperResult, watchProtected } from './tamper.js'
import { agentEnv, agentPath, childEnv, notStarted, readMarker, rmTree, tail, type Executor, type ExecutorOptions } from './types.js'

/**
 * What the commands Codex runs never get (`shell_environment_policy.exclude`, glob patterns): the Yoda token, Codex's
 * own home and keys, and the model providers' keys (security review of PR #236, M2).
 */
export const CODEX_COMMAND_ENV_EXCLUDE = ['YODA_RUNNER_TOKEN', 'CODEX_HOME', 'CODEX_API_KEY', 'CODEX_*KEY*', 'CODEX_*TOKEN*', 'OPENAI_*', 'AZURE_OPENAI_*', 'ANTHROPIC_*', 'OPENROUTER_*', 'GEMINI_*', 'GOOGLE_GENERATIVE_AI_*', 'GROQ_*', 'MISTRAL_*', 'DEEPSEEK_*', 'XAI_*', 'TOGETHER_*', 'FIREWORKS_*', 'CEREBRAS_*', 'AWS_*']

/**
 * Re-review of PR #236, M1-R: what follows the hook's command line; a hook that fails in any way blocks the call.
 * Exit 0 is the hook's answer; exit 3 its refusal, its reason already on stderr (re-review 2: no line of the
 * fallback's after it); anything else a failure, blocked with a line of its own (Codex blocks on exit 2 only with
 * text on stderr).
 */
export const HOOK_FALLBACK = `; s=$?; [ "$s" -eq 0 ] && exit 0; [ "$s" -eq 3 ] && exit 2; echo "yoda-gate: the runner's hook failed: not run." >&2; exit 2`

/** The env var codex reads the bearer token from (`bearer_token_env_var`), so it never appears in argv. */
const TOKEN_ENV = 'YODA_RUNNER_TOKEN'

/** A TOML basic string (JSON string escapes are valid TOML for these values). */
const toml = (s: string) => JSON.stringify(s)
const tomlList = (xs: string[]) => `[${xs.map(toml).join(', ')}]`
const shWord = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/** The runner's own Codex home by default: the admin signs Codex in there once (`yoda-runner setup` / doctor say how). */
export const defaultCodexHome = () => join(homedir(), '.config', 'yoda-runner', 'codex-home')
export const codexHomeOf = (cfg: Partial<Pick<RunnerConfig, 'codexHome'>>) => cfg.codexHome ?? defaultCodexHome()

/**
 * What Codex would load from its home besides its login and sessions: config, hooks (Codex runs a home's hooks.json
 * even with `--ignore-user-config`, checked with codex-cli 0.179), rules, instructions, skills, plugins, agents. The
 * runner's Codex home holds none of them: the runner gives each run its own, and a run does not start while one is
 * there.
 */
export const CODEX_HOME_FORBIDDEN = ['hooks.json', 'config.toml', 'AGENTS.md', 'AGENTS.override.md', 'rules', 'skills', 'plugins', 'agents', 'prompts', 'managed_config.toml']
export function codexHomeProblem(home: string): string | null {
  // Codex's own bundled skills (skills/.system, written by a Codex started without `skills.bundled.enabled=false`)
  // are not settings of the user's; the runner turns them off.
  const onlyBundled = (n: string) => n === 'skills' && (() => { try { return readdirSync(join(home, n)).every((e) => e === '.system') } catch { return false } })()
  const found = CODEX_HOME_FORBIDDEN.filter((n) => existsSync(join(home, n)) && !onlyBundled(n))
  return found.length ? `the runner's Codex home ${home} holds ${found.join(', ')}: the runner gives each run its own settings, so move them out (the home keeps only Codex's login and sessions)` : null
}

/** The environment without CODEX_* variables but Codex's API key (the run sets its own home). */
export function withoutCodexSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^CODEX_/i.test(k) || k === 'CODEX_API_KEY'))
}

/**
 * Security review of PR #236, L4: Codex's sandbox lets the agent's commands write /tmp and the temp folder, so a run's
 * own folder (its hook) there could be changed from inside the run: such a work root is refused.
 */
export function runDirProblem(workRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const runs = runsRoot(workRoot)
  const tmpRoots = ['/tmp', '/private/tmp', '/var/tmp', tmpdir(), env.TMPDIR ?? ''].filter(Boolean).map((d) => d.replace(/\/+$/, ''))
  const real = (() => {
    try {
      return realpathSync(dirname(runs))
    } catch {
      return dirname(runs)
    }
  })()
  const inTemp = (p: string) => tmpRoots.some((d) => p === d || p.startsWith(`${d}/`) || p.startsWith(`/private${d}/`))
  return inTemp(runs) || inTemp(real) ? `the work root ${workRoot} is in a temp folder, which Codex's sandbox lets the agent write: move workRoot under the runner user's home` : null
}

/** The worktree's shared git dir: commits write there, outside the sandbox's cwd. */
function gitCommonDir(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir }, (err, stdout) => resolve(err ? null : String(stdout).trim() || null))
  })
}

export function modelFromArgs(args: string[], fallback: string): string {
  const i = args.findIndex((a) => a === '-m' || a === '--model')
  if (i >= 0 && args[i + 1]) return args[i + 1]!.slice(0, 100)
  const eq = args.find((a) => a.startsWith('--model='))
  return eq ? eq.slice('--model='.length).slice(0, 100) : fallback
}

/** An `item.started` / `item.completed` event's item id and type. */
function itemOf(line: string): { id: string | null; type: string } | null {
  try {
    const e = JSON.parse(line) as { item?: { id?: unknown; type?: unknown } }
    return e.item && typeof e.item.type === 'string' ? { id: typeof e.item.id === 'string' ? e.item.id : null, type: e.item.type } : null
  } catch {
    return null
  }
}

/** Sums `turn.completed` usage from `codex exec --json` events; notes the thread id and a failed turn or error event. */
export function readEvents(stdout: string): { inputTokens: number; outputTokens: number; turns: number; failed: string | null; thread: string | null } {
  let inputTokens = 0
  let outputTokens = 0
  let turns = 0
  let failed: string | null = null
  let thread: string | null = null
  for (const line of stdout.split('\n')) {
    let e: { type?: string; thread_id?: string; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string }; message?: string }
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') thread = e.thread_id
    if (e.type === 'turn.completed') {
      turns++
      inputTokens += e.usage?.input_tokens ?? 0
      outputTokens += e.usage?.output_tokens ?? 0
    } else if (e.type === 'turn.failed' || e.type === 'error') {
      failed = e.error?.message ?? e.message ?? e.type
    }
  }
  return { inputTokens, outputTokens, turns, failed, thread }
}

/** Codex takes `developer_instructions` on its command line: kept below what one argument may be on Linux. */
const MAX_INSTRUCTIONS = 100_000

/**
 * OpenAI Codex CLI, headless (checked with codex-cli 0.179; docs/design/coding-agents-parity.md, section 4):
 *
 * `codex exec --json --cd <dir> -c sandbox_mode=… -c approval_policy="on-request" --ignore-rules
 * --dangerously-bypass-hook-trust -c hooks.PreToolUse=[…] -c hooks.PermissionRequest=[…] -c mcp_servers.yoda… -`,
 * prompt on stdin, `CODEX_HOME` the runner's own Codex home, `HOME` a private folder of the run (its skills).
 *
 * Every tool call goes through the runner's gate (gate.ts) first: the same rules the Claude executor passes, the
 * supervisor in a supervised code run (masked .env reads, the token saver, Yoda's AI and a person). Codex's own sandbox
 * stays on as a second wall (read-only for a read-only agent task, else workspace-write without network); a command
 * that asks to leave it runs only if the gate has just allowed that very command. Hooks are given on the command line
 * (trusted for this run only); a project's own `.codex/` is never trusted, and the runner's Codex home holds no
 * settings of its own (`codexHomeProblem`). If the hooks did not run (a Codex that changed how it loads them), the run
 * is stopped at the first command.
 */
export function codexExecutor(
  cfg: Pick<RunnerConfig, 'coreUrl' | 'token' | 'extraArgs' | 'disallowedTools' | 'allowedTools' | 'permissionMode' | 'workRoot'> & Partial<Pick<RunnerConfig, 'agentExecTools' | 'infra' | 'codexHome'>>,
  opts: ExecutorOptions = {},
): Executor {
  return {
    name: 'codex',
    async run(input) {
      const stopped = { ok: false, summary: 'codex was stopped', needsHuman: false }
      if (input.signal?.aborted) return stopped
      const home = codexHomeOf(cfg)
      const problem = codexHomeProblem(home) ?? (opts.allowRunDirInTemp ? null : runDirProblem(cfg.workRoot))
      if (problem) return { ok: false, summary: `codex could not be started: ${problem}`, needsHuman: false, notStarted: true }
      await mkdir(home, { recursive: true, mode: 0o700 }).catch(() => undefined)
      let resumeId: string | null = null
      if (input.session?.resume) {
        resumeId = await loadAgentSession(cfg.workRoot, 'codex', input.session.id)
        if (!resumeId) return { ok: false, summary: `codex has no session ${input.session.id} to resume`, needsHuman: false, sessionLost: true }
      }
      const tmp = await agentRunDir(cfg.workRoot, 'codex')
      const lastMessage = join(tmp, 'last-message.txt')
      const realHome = (opts.env ?? process.env).HOME || homedir()
      let gate: Awaited<ReturnType<typeof startGate>> | null = null
      let saverLink: Awaited<ReturnType<typeof installSaverLink>> | null = null
      let guard: Awaited<ReturnType<typeof installGitGuard>> = null
      try {
        const common = input.code ? await gitCommonDir(input.dir) : null
        // The run's HOME for Codex itself: its skills (`~/.agents/skills`), nothing of the runner user's.
        const runHome = join(tmp, 'home')
        await mkdir(join(runHome, '.agents', 'skills'), { recursive: true, mode: 0o700 })
        const baseline = input.baseline ? readBaseline(input.baseline.dir) : null
        if (baseline?.skills.length) await copySkills(baseline.skills, join(runHome, '.agents', 'skills'))
        const roleArgs: string[] = []
        for (const a of baseline?.agents ?? []) {
          const file = join(tmp, `agent-${a.name}.toml`)
          await writeFile(file, `developer_instructions = ${toml(a.body.slice(0, MAX_INSTRUCTIONS))}\n`, { mode: 0o600 })
          roleArgs.push('-c', `agents.${a.name}={description=${toml(a.description)}, config_file=${toml(file)}}`)
        }
        const instructions = baseline?.instructions ? (baseline.instructions.length > MAX_INSTRUCTIONS ? `${baseline.instructions.slice(0, MAX_INSTRUCTIONS)}\n\n[The rest of the organisation's instructions was cut: too long for Codex's command line.]` : baseline.instructions) : null

        const rules = claudeRules({ ...cfg, permissionMode: input.agent ? 'dontAsk' : cfg.permissionMode } as Parameters<typeof claudeRules>[0], input, true)
        const sup = input.code?.supervisor?.socket ? supervisorClient(input.code.supervisor.socket) : null
        gate = await startGate({
          agent: 'codex',
          rules,
          ctx: { cwd: input.dir, dirs: (input.extraDirs ?? []).map((d) => d.path), home: realHome },
          supervisor: sup,
          toolGate: input.agent?.gate ?? null,
          mcpTools: YODA_TOOLS,
        })
        // The hook in the run's own folder (beside the work root: Codex's sandbox cannot write there); the gate's
        // socket may stay in the temp folder, as the sandbox lets no command bind a socket in its place.
        const hookFile = join(tmp, 'codex-hook.mjs')
        await writeFile(hookFile, CODEX_HOOK_SOURCE, { mode: 0o400 })
        // Security review of PR #236, M1: Codex runs a call whose hook fails, cannot start, or prints what it cannot
        // read. Any failure is exit 2 (blocked): the hook's own refusals are, and the fallback covers a hook that
        // never ran (its Node gone after an upgrade, the file missing, a crash). Re-review M1-R: Codex blocks on exit
        // 2 only with text on stderr, so the fallback writes a line too (a hook killed or exiting without a word).
        const hookCmd = `${shWord(process.execPath)} ${shWord(hookFile)} ${shWord(gate.socket)} ${HOOK_FALLBACK}`
        const hookTimeout = Math.ceil(input.timeoutMs / 1000) + 60
        const hook = `[{matcher="*",hooks=[{type="command",command=${toml(hookCmd)},timeout=${hookTimeout}}]}]`

        const yodaTools = input.agent
          ? [
              ...agentYodaTools(cfg).filter((t) => (AGENT_YODA_TOOLS as readonly string[]).includes(t)),
              ...(input.agent.web ? agentWebTools(cfg) : []),
              ...(input.agent.knowledge ? agentKnowledgeTools(cfg) : []),
              ...(input.agent.files ? agentFileTools(cfg) : []),
              ...(input.agent.infraChange ? agentInfraChangeTools(cfg) : []),
            ]
          : agentYodaTools(cfg)
        const readOnlyTask = !!input.agent && !input.agent.files && !input.agent.write && !input.agent.mockup
        const writableRoots = [...(common ? [common] : []), ...(input.extraDirs ?? []).filter((d) => d.writable).map((d) => d.path)]
        const options = [
          '--json',
          '--skip-git-repo-check',
          '--ignore-user-config',
          '--ignore-rules',
          '--dangerously-bypass-hook-trust',
          '--output-last-message',
          lastMessage,
          '-c',
          `sandbox_mode=${toml(readOnlyTask ? 'read-only' : 'workspace-write')}`,
          '-c',
          'approval_policy="on-request"',
          '-c',
          'allow_login_shell=false',
          '-c',
          'web_search="disabled"',
          // No repository AGENTS.md either (Claude Code gets no CLAUDE.md in isolated settings): the prompt and the baseline are the instructions.
          '-c',
          'project_doc_max_bytes=0',
          '-c',
          'check_for_update_on_startup=false',
          // Checked with codex-cli 0.179: no bundled skills of Codex's own (it would write them into its home and offer
          // them), none of its memories between runs (Yoda's shared memory comes with the baseline), no analytics.
          '-c',
          'skills.bundled.enabled=false',
          '-c',
          'memories.generate_memories=false',
          '-c',
          'memories.use_memories=false',
          '-c',
          'analytics.enabled=false',
          '-c',
          `mcp_servers.yoda.url=${toml(mcpUrl(cfg))}`,
          '-c',
          `mcp_servers.yoda.bearer_token_env_var=${toml(TOKEN_ENV)}`,
          '-c',
          `mcp_servers.yoda.enabled_tools=${tomlList(yodaTools)}`,
          ...(writableRoots.length && !readOnlyTask ? ['-c', `sandbox_workspace_write.writable_roots=${tomlList(writableRoots)}`] : []),
          // The agent's shell commands get no runner token (codex keeps it for the MCP server only), and the real HOME.
          '-c',
          `shell_environment_policy.exclude=${tomlList(CODEX_COMMAND_ENV_EXCLUDE)}`,
          '-c',
          `shell_environment_policy.set={HOME=${toml(realHome)}}`,
          '-c',
          `hooks.PreToolUse=${hook}`,
          '-c',
          `hooks.PermissionRequest=${hook}`,
          ...(instructions ? ['-c', `developer_instructions=${toml(instructions)}`] : []),
          ...roleArgs,
          ...cfg.extraArgs,
        ]
        const args = resumeId ? ['exec', 'resume', ...options, resumeId, '-'] : ['exec', '--cd', input.dir, ...options, '-']

        const base = input.agent || input.code ? agentEnv(opts.env ?? process.env, 'codex') : childEnv(opts.env ?? process.env)
        const env = base
        // Security re-review 2, R4: nothing on the agent's PATH inside the run's folders, nothing relative.
        env.PATH = agentPath(env.PATH ?? '', [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)])
        // 1.79.0: the run's sandboxed checks (`yoda-check`) come first on the agent's PATH.
        if (input.code?.pathDirs?.length) env.PATH = [...input.code.pathDirs, env.PATH ?? ''].join(delimiter)
        if (input.agent?.pathDirs?.length) env.PATH = [...input.agent.pathDirs, env.PATH ?? ''].join(delimiter)
        const saver = input.code?.supervisor ? (input.code.tokenSaver ?? null) : null
        saverLink = saver ? await installSaverLink(saver) : null
        if (saver && saverLink) Object.assign(env, saverEnv(env, saver, saver.db), { PATH: [saverLink.dir, env.PATH ?? ''].join(delimiter) })
        guard = await installGitGuard(env, [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)], input.code ? { repo: input.dir, ...(input.code.gitBroker ? { broker: input.code.gitBroker } : {}) } : {})
        // Setup yielded to the caller. Check again before launching the CLI.
        if (input.signal?.aborted) return stopped
        // Re-review 2 of PR #169, R2: sed -i is read as the sed on exactly this PATH reads it.
        if (input.code) checkAgentSed((guard?.env ?? env).PATH ?? '')

        const stream = codexStream(input.onSession)
        const stop = new AbortController()
        let bypassed = false
        const g = gate
        // Security review of PR #236, M1: every command, patch and MCP call Codex reports must have reached the hook
        // (an item completes after its hook ran). One more of them than hook calls: the gate is out of the loop.
        const items = new Set<string>()
        // Re-review of PR #236, B1-R, defence in depth: git's config and hooks, the .env files, and what lies outside
        // the sandbox's folders, looked at after every turn and at the end; a change stops the run.
        const watch = watchProtected({
          worktree: input.dir,
          envRoots: [input.dir, ...(input.extraDirs ?? []).filter((d) => d.writable).map((d) => d.path)],
          outside: [
            hookFile,
            ...['config.toml', 'hooks.json', 'AGENTS.md', 'rules'].map((f) => join(home, f)),
            ...runnerUserFiles(realHome),
          ],
        })
        if (watch.envProblem) return { ok: false, summary: `codex could not be started: ${watch.envProblem}`, needsHuman: true }
        let tampered: string[] = []
        const lookAgain = () => {
          if (tampered.length || watch.envProblem) return
          tampered = watch.changed()
          if (tampered.length || watch.envProblem) stop.abort()
        }
        const p = await runProcess('codex', args, {
          cwd: input.dir,
          // Codex reads the MCP token from this variable; the commands the agent runs never get it (security re-review N3).
          // Security review of PR #236, M4: no CODEX_* setting of the host's (a managed config, another home) but its key.
          env: { ...withoutCodexSettings(guard?.env ?? env), HOME: runHome, CODEX_HOME: home, [TOKEN_ENV]: cfg.token },
          stdin: input.prompt,
          timeoutMs: input.timeoutMs,
          signal: input.signal ? AbortSignal.any([input.signal, stop.signal]) : stop.signal,
          killGraceMs: opts.killGraceMs,
          onStdoutLine: (line) => {
            stream.line(line)
            const ev = !bypassed && /"type":"item\.(started|completed)"/.test(line) ? itemOf(line) : null
            if (ev && ['command_execution', 'file_change', 'mcp_tool_call'].includes(ev.type)) {
              if (ev.id) items.add(ev.id)
              else if (/^\{"type":"item\.started"/.test(line)) items.add(`started:${items.size}`)
              // By an item's end its hook has run; at its start the hook may still be answering, so look again shortly.
              const check = () => {
                if (!bypassed && items.size > g.stats.acting) {
                  bypassed = true
                  stop.abort()
                }
              }
              if (/^\{"type":"item\.completed"/.test(line)) check()
              else setTimeout(check, 2000).unref()
            }
            if (/^\{"type":"turn\.(completed|failed)"/.test(line)) lookAgain()
            const m = /"type":"thread\.started","thread_id":"([^"]+)"/.exec(line)
            if (m && input.session && !resumeId) void saveAgentSession(cfg.workRoot, 'codex', input.session.id, m[1]!)
          },
          keepStdoutTail: true,
        })
        if (p.spawnError) return notStarted('codex', p.spawnError)
        lookAgain()
        if (tampered.length || watch.envProblem) return tamperResult('codex', watch, tampered, g.stats.denied)
        if (bypassed) return { ok: false, summary: "codex was stopped: its tool calls did not reach the runner's gate (its hooks did not run), so nothing it does could be supervised", needsHuman: false }
        if (p.timedOut) return { ok: false, summary: `codex timed out after ${Math.round(input.timeoutMs / 60_000)} min`, needsHuman: false }
        if (p.aborted) return stopped
        const events = readEvents(p.stdout)
        const last = await readFile(lastMessage, 'utf8').catch(() => '')
        const { needsHuman, summary } = readMarker(last)
        const usage = RunUsage.safeParse({ model: modelFromArgs(cfg.extraArgs, g.stats.model ?? 'codex'), inputTokens: events.inputTokens, outputTokens: events.outputTokens })
        const ok = p.code === 0 && !events.failed && summary.length > 0
        input.onSession?.(ok ? { kind: 'result', text: summary, ok } : { kind: 'error', text: events.failed ?? `codex exited with ${p.code ?? p.signal}`, ok })
        const sessionGone = !!resumeId && !ok && /no (rollout|session|thread|conversation) found|not found.*(session|thread)/i.test(`${p.stderr}\n${events.failed ?? ''}`)
        if (sessionGone) return { ok: false, summary: `codex has no session ${resumeId} to resume`, needsHuman: false, sessionLost: true }
        const why = events.failed ?? `exit ${p.code ?? p.signal}`
        return {
          ok,
          summary: ok ? summary : `codex failed (${why}): ${summary || tail(p.stderr)}`,
          needsHuman: ok && needsHuman,
          ...(events.turns && usage.success ? { usage: usage.data } : {}),
          ...(g.stats.denied.length ? { denied: [...g.stats.denied] } : {}),
          ...(!ok && networkFailure(null, `${p.stderr}\n${events.failed ?? ''}`, '') ? { retryable: true } : {}),
        }
      } finally {
        await Promise.all([guard?.cleanup(), saverLink?.cleanup(), gate?.close(), rmTree(tmp)])
      }
    },
  }
}
