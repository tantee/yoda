import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { RunUsage } from '@yoda/shared'
import { AGENT_YODA_TOOLS, agentFileTools, agentInfraChangeTools, agentKnowledgeTools, agentWebTools, agentYodaTools, mcpUrl, type RunnerConfig } from '../config.js'
import { codexStream } from '../session.js'
import { installGitGuard } from '../git-guard.js'
import { runProcess } from './process.js'
import { checkAgentSed } from '../supervisor.js'
import { agentEnv, agentPath, childEnv, notStarted, readMarker, tail, type Executor, type ExecutorOptions } from './types.js'

/** The env var codex reads the bearer token from (`bearer_token_env_var`), so it never appears in argv. */
const TOKEN_ENV = 'YODA_RUNNER_TOKEN'

/** A TOML basic string (JSON string escapes are valid TOML for these values). */
const toml = (s: string) => JSON.stringify(s)

/** The worktree's shared git dir: commits write there, outside the sandbox's cwd. */
function gitCommonDir(dir: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir }, (err, stdout) =>
      resolve(err ? null : String(stdout).trim() || null),
    )
  })
}

function modelFromArgs(args: string[]): string {
  const i = args.findIndex((a) => a === '-m' || a === '--model')
  if (i >= 0 && args[i + 1]) return args[i + 1].slice(0, 100)
  const eq = args.find((a) => a.startsWith('--model='))
  return eq ? eq.slice('--model='.length).slice(0, 100) : 'codex'
}

/** Sums `turn.completed` usage from `codex exec --json` events; notes a failed turn or error event. */
function readEvents(stdout: string): { inputTokens: number; outputTokens: number; turns: number; failed: string | null } {
  let inputTokens = 0
  let outputTokens = 0
  let turns = 0
  let failed: string | null = null
  for (const line of stdout.split('\n')) {
    let e: { type?: string; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string }; message?: string }
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.type === 'turn.completed') {
      turns++
      inputTokens += e.usage?.input_tokens ?? 0
      outputTokens += e.usage?.output_tokens ?? 0
    } else if (e.type === 'turn.failed' || e.type === 'error') {
      failed = e.error?.message ?? e.message ?? e.type
    }
  }
  return { inputTokens, outputTokens, turns, failed }
}

/**
 * OpenAI Codex CLI, headless (best effort, untested against a real codex): `codex exec --json --cd <dir>
 * --sandbox workspace-write --output-last-message <file> -c mcp_servers.yoda.url=… -c
 * mcp_servers.yoda.bearer_token_env_var=YODA_RUNNER_TOKEN -c mcp_servers.yoda.enabled_tools=[…] ...extraArgs -`, prompt on stdin. Needs a codex
 * that supports streamable HTTP MCP servers with `bearer_token_env_var`.
 */
export function codexExecutor(cfg: Pick<RunnerConfig, 'coreUrl' | 'token' | 'extraArgs' | 'disallowedTools'>, opts: ExecutorOptions = {}): Executor {
  return {
    name: 'codex',
    async run(input) {
      const tmp = await mkdtemp(join(tmpdir(), 'yoda-runner-codex-'))
      const lastMessage = join(tmp, 'last-message.txt')
      try {
        const common = await gitCommonDir(input.dir)
        const args = [
          'exec',
          '--json',
          '--cd',
          input.dir,
          '--sandbox',
          // A task with files writes them in out/ of its run folder (its worktrees are thrown away after the run); a write
          // task changes its one repository's worktree (the runner commits and pushes it). Codex has no rule to keep the
          // agent off that worktree's `.git` file: the runner restores it and runs its own git with an explicit
          // `--git-dir` in the clone, which the sandbox does not let the agent write (no writable root for agent tasks).
          input.agent && !input.agent.files && !input.agent.write ? 'read-only' : 'workspace-write',
          // An agent task's folder holds one worktree per repository; it is not itself a repository.
          ...(input.agent ? ['--skip-git-repo-check'] : []),
          '--output-last-message',
          lastMessage,
          '-c',
          `mcp_servers.yoda.url=${toml(mcpUrl(cfg))}`,
          '-c',
          `mcp_servers.yoda.bearer_token_env_var=${toml(TOKEN_ENV)}`,
          // Same as Claude's defaults: the agent gets context, search, knowledge, progress and ask_human; the
          // runner calls the lifecycle tools itself (key from the Codex config reference: an allow list).
          '-c',
          `mcp_servers.yoda.enabled_tools=[${(input.agent ? [...agentYodaTools(cfg).filter((t) => (AGENT_YODA_TOOLS as readonly string[]).includes(t)), ...(input.agent.web ? agentWebTools(cfg) : []), ...(input.agent.knowledge ? agentKnowledgeTools(cfg) : []), ...(input.agent.files ? agentFileTools(cfg) : [])] : agentYodaTools(cfg)).map(toml).join(', ')}]`,
          ...(!input.agent && (common || input.extraDirs?.some((d) => d.writable))
            ? ['-c', `sandbox_workspace_write.writable_roots=[${[...(common ? [common] : []), ...(input.extraDirs ?? []).filter((d) => d.writable).map((d) => d.path)].map(toml).join(', ')}]`]
            : []),
          // The agent's shell commands get no runner token (codex keeps it for the MCP server only).
          '-c',
          `shell_environment_policy.exclude=[${toml(TOKEN_ENV)}]`,
          ...cfg.extraArgs,
          '-',
        ]
        const env = input.agent || input.code ? agentEnv(opts.env ?? process.env, 'codex') : childEnv(opts.env ?? process.env)
        // Security re-review 2, R4: nothing on the agent's PATH inside the run's folders, nothing relative.
        if (input.agent || input.code) env.PATH = agentPath(env.PATH ?? '', [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)])
        // 1.79.0: the run's sandboxed checks (`yoda-check`) come first on the agent's PATH.
        if (input.code?.pathDirs?.length) env.PATH = [...input.code.pathDirs, env.PATH ?? ''].join(delimiter)
        const guard = input.agent || input.code ? await installGitGuard(env, [input.dir, ...(input.extraDirs ?? []).map((d) => d.path)], input.code ? { repo: input.dir, ...(input.code.gitBroker ? { broker: input.code.gitBroker } : {}) } : {}) : null
        // Re-review 2 of PR #169, R2: sed -i is read as the sed on exactly this PATH reads it.
        if (input.code) checkAgentSed((guard?.env ?? env).PATH ?? '')
        const p = await runProcess('codex', args, {
          cwd: input.dir,
          // Codex reads the MCP token from this variable; the commands the agent runs never get it (security re-review N3).
          env: { ...(guard?.env ?? env), [TOKEN_ENV]: cfg.token },
          stdin: input.prompt,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
          killGraceMs: opts.killGraceMs,
          // `--json` events as they come: the session view's steps.
          onStdoutLine: codexStream(input.onSession).line,
        }).finally(() => guard?.cleanup())
        if (p.spawnError) return notStarted('codex', p.spawnError)
        if (p.timedOut) return { ok: false, summary: `codex timed out after ${Math.round(input.timeoutMs / 60_000)} min`, needsHuman: false }
        if (p.aborted) return { ok: false, summary: 'codex was stopped', needsHuman: false }
        const events = readEvents(p.stdout)
        const last = await readFile(lastMessage, 'utf8').catch(() => '')
        const { needsHuman, summary } = readMarker(last)
        const usage = RunUsage.safeParse({
          model: modelFromArgs(cfg.extraArgs),
          inputTokens: events.inputTokens,
          outputTokens: events.outputTokens,
        })
        const ok = p.code === 0 && !events.failed && summary.length > 0
        input.onSession?.(ok ? { kind: 'result', text: summary, ok } : { kind: 'error', text: events.failed ?? `codex exited with ${p.code ?? p.signal}`, ok })
        return {
          ok,
          summary: ok ? summary : `codex failed (${events.failed ?? `exit ${p.code ?? p.signal}`}): ${summary || tail(p.stderr)}`,
          needsHuman: ok && needsHuman,
          ...(events.turns && usage.success ? { usage: usage.data } : {}),
        }
      } finally {
        await rm(tmp, { recursive: true, force: true })
      }
    },
  }
}
