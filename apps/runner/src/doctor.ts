import { spawnSync } from 'node:child_process'
import { ApiError, runnerInfo, type Fetch } from './api.js'
import { configWarnings, readConfigFile, resolveConfig, type RunnerConfig } from './config.js'
import { scrub } from './git.js'

export type Check = { level: 'ok' | 'warn' | 'fail'; what: string; detail: string }

export type RunResult = { status: number | null; stdout: string; stderr: string }
export type DoctorDeps = {
  env: NodeJS.ProcessEnv
  fetch?: Fetch
  /** Runs a command (tests replace it); never through a shell. */
  run?: (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => RunResult
}

/** Clock skew that is worth a warning, and one that breaks leases and heartbeats. */
export const SKEW_WARN_MS = 30_000
export const SKEW_FAIL_MS = 120_000

const defaultRun = (cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): RunResult => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const firstLine = (s: string) => scrub(s.trim().split('\n')[0] ?? '').slice(0, 200)

/** The executor CLI, and whether it is signed in (as far as can be told without starting a task). */
function executorChecks(cfg: RunnerConfig, env: NodeJS.ProcessEnv, run: NonNullable<DoctorDeps['run']>): Check[] {
  if (cfg.executor === 'fake') return [{ level: 'warn', what: 'executor', detail: 'fake (tests only): no agent runs' }]
  const cli = cfg.executor
  const v = run(cli, ['--version'])
  if (v.status !== 0) {
    const how = cli === 'claude' ? 'npm install -g @anthropic-ai/claude-code (or install-runner.sh)' : 'npm install -g @openai/codex'
    return [{ level: 'fail', what: `${cli} CLI`, detail: `not found or not runnable: ${how}` }]
  }
  const out: Check[] = [{ level: 'ok', what: `${cli} CLI`, detail: firstLine(v.stdout) || 'installed' }]
  if (cli === 'claude') {
    if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) {
      out.push({ level: 'ok', what: 'claude login', detail: `${env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'} is set` })
    } else {
      const s = run('claude', ['auth', 'status'])
      out.push(
        s.status === 0
          ? { level: 'ok', what: 'claude login', detail: firstLine(s.stdout) || 'signed in' }
          : { level: 'warn', what: 'claude login', detail: 'could not confirm a sign-in: run `claude` once and /login (or set ANTHROPIC_API_KEY for the service)' },
      )
    }
  } else {
    if (env.OPENAI_API_KEY || env.CODEX_API_KEY) {
      out.push({ level: 'ok', what: 'codex login', detail: 'an API key is set' })
    } else {
      const s = run('codex', ['login', 'status'])
      out.push(
        s.status === 0
          ? { level: 'ok', what: 'codex login', detail: firstLine(s.stdout || s.stderr) || 'signed in' }
          : { level: 'warn', what: 'codex login', detail: 'not signed in: run `codex login`' },
      )
    }
    if (!cfg.allowExperimentalCodex) out.push({ level: 'warn', what: 'codex', detail: 'experimental: `start` (the service) refuses it unless "allowExperimentalCodex": true' })
  }
  return out
}

/** Whether git can reach each repo of an instance (read access; a push is only tried by a run). */
function repoChecks(cfg: RunnerConfig, linked: Set<string> | null, run: NonNullable<DoctorDeps['run']>): Check[] {
  const out: Check[] = []
  const repos = Object.entries(cfg.repos)
  if (repos.length === 0) out.push({ level: 'warn', what: `[${cfg.name}] repos`, detail: 'none configured: tasks on a repository are given back (yoda-runner setup)' })
  for (const [path, src] of repos) {
    const what = `[${cfg.name}] ${path}`
    if (linked && !linked.has(path)) out.push({ level: 'warn', what, detail: 'not linked to any project this runner may work (check the path)' })
    if ('clonePath' in src) {
      const t = run('git', ['-C', src.clonePath, 'rev-parse', '--is-inside-work-tree'])
      if (t.status !== 0) {
        out.push({ level: 'fail', what, detail: `${src.clonePath} is not a git clone` })
        continue
      }
      const r = run('git', ['-C', src.clonePath, 'ls-remote', '--heads', 'origin'], { timeoutMs: 60_000 })
      out.push(r.status === 0 ? { level: 'ok', what, detail: `${src.clonePath}: origin reachable` } : { level: 'fail', what, detail: `git cannot reach origin of ${src.clonePath}: ${firstLine(r.stderr) || 'no answer'}` })
    } else {
      const r = run('git', ['ls-remote', '--heads', src.cloneUrl], { timeoutMs: 60_000 })
      out.push(
        r.status === 0
          ? { level: 'ok', what, detail: `${scrub(src.cloneUrl)} reachable` }
          : { level: 'fail', what, detail: `git cannot reach ${scrub(src.cloneUrl)}: ${firstLine(r.stderr) || 'no answer'} (credentials: a git credential helper)` },
      )
    }
  }
  return out
}

/** `yoda-runner doctor`: every check, in order. */
export async function runDoctor(deps: DoctorDeps): Promise<Check[]> {
  const run = deps.run ?? defaultRun
  const out: Check[] = []
  let resolved
  try {
    const loaded = readConfigFile(deps.env)
    resolved = resolveConfig(deps.env, loaded)
    out.push({
      level: loaded.exists || resolved.instances.length ? 'ok' : 'fail',
      what: 'config',
      detail: `${loaded.path}${loaded.legacy ? ' (version 1: run yoda-runner setup or start to move it to version 2)' : ''}, ${resolved.instances.length} instance(s), up to ${resolved.maxConcurrent} task(s) at once`,
    })
  } catch (err) {
    out.push({ level: 'fail', what: 'config', detail: err instanceof Error ? err.message : String(err) })
    return out
  }
  if (resolved.instances.length === 0) {
    out.push({ level: 'fail', what: 'instances', detail: 'none: run yoda-runner setup (or yoda-runner pair <url> <code>)' })
    return out
  }
  for (const w of new Set(resolved.instances.flatMap(configWarnings))) out.push({ level: 'warn', what: 'config', detail: w })

  const g = run('git', ['--version'])
  out.push(g.status === 0 ? { level: 'ok', what: 'git', detail: firstLine(g.stdout) } : { level: 'fail', what: 'git', detail: 'not found: install git' })
  out.push(...executorChecks(resolved.instances[0]!, deps.env, run))

  for (const cfg of resolved.instances) {
    let linked: Set<string> | null = null
    try {
      const info = await runnerInfo(cfg, deps.fetch)
      // A repo may be configured as `<host>/<path>` or, from before 1.9, as the bare path.
      linked = new Set(info.repos.flatMap((r) => (r.host ? [`${r.host}/${r.path}`, r.path] : [r.path])))
      out.push({ level: 'ok', what: `[${cfg.name}] token`, detail: `${cfg.coreUrl}: runner "${info.runner.name}" (${info.runner.mode})` })
      if (info.runner.mode === 'on-demand') out.push({ level: 'warn', what: `[${cfg.name}] mode`, detail: 'on demand: the service may not poll; use yoda-runner work <taskId>, or set it to unattended in the portal' })
      if (cfg.maxConcurrent > info.runner.maxConcurrent) {
        out.push({ level: 'warn', what: `[${cfg.name}] maxConcurrent`, detail: `${cfg.maxConcurrent} here, ${info.runner.maxConcurrent} in the portal: core refuses claims beyond the portal's` })
      }
      const skew = Date.parse(info.serverTime) - (info.sentAt + info.receivedAt) / 2
      const s = `${Math.round(skew / 1000)} s`
      out.push(
        Math.abs(skew) > SKEW_FAIL_MS
          ? { level: 'fail', what: `[${cfg.name}] clock`, detail: `off by ${s} from core: fix the time (NTP); leases and heartbeats need it` }
          : Math.abs(skew) > SKEW_WARN_MS
            ? { level: 'warn', what: `[${cfg.name}] clock`, detail: `off by ${s} from core (turn on NTP)` }
            : { level: 'ok', what: `[${cfg.name}] clock`, detail: `within ${Math.max(1, Math.round(Math.abs(skew) / 1000))} s of core` },
      )
    } catch (err) {
      const detail = err instanceof ApiError ? err.message : String(err)
      out.push({ level: 'fail', what: `[${cfg.name}] token`, detail: `${cfg.coreUrl}: ${detail}` })
    }
    out.push(...repoChecks(cfg, linked, run))
  }
  return out
}

export function formatChecks(checks: Check[]): string {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' }
  return checks.map((c) => `${mark[c.level]}  ${c.what}: ${c.detail}`).join('\n')
}
