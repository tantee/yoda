import { codexHomeOf, codexHomeProblem, runDirProblem } from './executors/codex.js'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ApiError, runnerInfo, type Fetch } from './api.js'
import { configWarnings, readConfigFile, resolveConfig, type RunnerConfig } from './config.js'
import { credentialedGitEnv, credentialHint, scrub, trustedGitConfig } from './git.js'
import { setupScanDetail } from './setup-scan-cli.js'
import { tokenSaverStatus } from './token-saver.js'
import { baselineCacheRoot, cacheRootProblem } from './baseline.js'
import { autoReposSettings } from './auto-repos.js'
import { autoUpdateStatus } from './auto-update.js'
import { gatherInfra, infraChecks, type InfraFactsDeps } from './infra-doctor.js'
import { isInfraRole } from './infra-place.js'
import { AGENT_INSTALL as INSTALL_HINTS, AGENT_PACKAGES, opencodeMajor, type AgentChoice } from './agent-info.js'

export type Check = { level: 'ok' | 'warn' | 'fail'; what: string; detail: string }

export type RunResult = { status: number | null; stdout: string; stderr: string }
export type DoctorDeps = {
  env: NodeJS.ProcessEnv
  fetch?: Fetch
  /** Runs a command (tests replace it); never through a shell. */
  run?: (cmd: string, args: string[], opts?: RunOpts) => RunResult
  /** The operator's git config as the runner's credentialed git gets it (tests replace it): `trustedGitConfig`. */
  gitConfig?: () => Promise<[string, string][]>
  /** The infra runner's checks: where it is installed (tests replace it). */
  infra?: Partial<InfraFactsDeps>
}

/** `env` replaces the process environment (a credentialed git command's). */
type RunOpts = { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }

/** Clock skew that is worth a warning, and one that breaks leases and heartbeats. */
export const SKEW_WARN_MS = 30_000
export const SKEW_FAIL_MS = 120_000

export const defaultRun = (cmd: string, args: string[], opts: RunOpts = {}): RunResult => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0' },
  })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const firstLine = (s: string) => scrub(s.trim().split('\n')[0] ?? '').slice(0, 200)

/** How to install each coding agent's CLI (install-runner.sh does it too). */
export const AGENT_INSTALL = INSTALL_HINTS

/** The switch hint in errors and warns: the path back from a wrong or unconfigured agent. */
const SWITCH_HINT = 'switch with yoda-runner agent <claude|codex|opencode>'

export type AgentCheckConfig = Partial<Pick<RunnerConfig, 'executor' | 'codexHome' | 'workRoot' | 'agentSettings'>>

/** Strips terminal colour/control sequences before reading a CLI's text. */
const stripAnsi = (s: string) =>
  s
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')

/**
 * Reads `opencode auth list --format json` (v2.x): true when any provider has a credential, false when the JSON says
 * none, null when the output is not JSON. Only a boolean leaves this function; no credential value is kept or logged.
 */
export function opencodeJsonSignedIn(text: string): boolean | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim())
  } catch {
    return null
  }
  const entryCreds = (e: unknown): boolean => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return false
    const o = e as Record<string, unknown>
    return ['connections', 'credentials'].some((k) => {
      const c = o[k]
      return Array.isArray(c) ? c.length > 0 : !!c && typeof c === 'object' && Object.keys(c).length > 0
    })
  }
  const hasEntries = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some((e) => entryCreds(e) || hasEntries(e))
    if (!v || typeof v !== 'object') return false
    if (entryCreds(v)) return true
    const o = v as Record<string, unknown>
    for (const k of ['providers', 'data', 'results', 'accounts', 'auth']) if (k in o && hasEntries(o[k])) return true
    return Object.values(o).some((x) => hasEntries(x))
  }
  return hasEntries(parsed)
}

/** Whether `opencode auth list` text reports a credential: 1.2.x "N credentials" or v2.x table rows ending "stored". */
export function opencodeTextSignedIn(raw: string): boolean {
  const text = stripAnsi(raw)
  if (/\b[1-9]\d* credentials?\b/i.test(text)) return true
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^(no|none|not|nothing|zero|0)\b/i.test(line) || /\bnot\s+stored\b/i.test(line)) continue
    const m = /(?:^|\s)stored\b[\s.!]*$/i.exec(line)
    if (!m) continue
    const before = line.slice(0, m.index).trim()
    if (before && !/^(provider|account|credential|status|name|method)$/i.test(before)) return true
  }
  return false
}

/** OpenCode sign-in by its JSON credential list first (v2.x), then the text list (1.2.x or v2.x table). */
export function opencodeSignedIn(run: NonNullable<DoctorDeps['run']>): boolean {
  const j = run('opencode', ['auth', 'list', '--format', 'json'])
  if (j.status === 0) {
    const parsed = opencodeJsonSignedIn(j.stdout)
    if (parsed !== null) return parsed
  }
  const s = run('opencode', ['auth', 'list'])
  return s.status === 0 && opencodeTextSignedIn(`${s.stdout}${s.stderr}`)
}

/** The version a CLI printed, first `major.minor.patch` found. */
const cliVersion = (text: string): string | null => /(\d+)\.(\d+)\.(\d+)/.exec(stripAnsi(text))?.[0] ?? null

/** The checks of one agent: its CLI, version and sign-in (as far as can be told without starting a task). */
export function agentChecks(agent: AgentChoice, cfg: AgentCheckConfig, env: NodeJS.ProcessEnv, run: NonNullable<DoctorDeps['run']>): Check[] {
  const cli = agent
  const v = run(cli, ['--version'])
  if (v.status !== 0) return [{ level: 'fail', what: `${cli} CLI`, detail: `not found or not runnable: ${AGENT_INSTALL[cli]}; ${SWITCH_HINT}` }]
  const out: Check[] = [{ level: 'ok', what: `${cli} CLI`, detail: firstLine(v.stdout) || 'installed' }]
  if (cli === 'claude') {
    if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) {
      out.push({ level: 'ok', what: 'claude login', detail: `${env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'} is set` })
    } else {
      const s = run('claude', ['auth', 'status'])
      out.push(
        s.status === 0
          ? { level: 'ok', what: 'claude login', detail: firstLine(s.stdout) || 'signed in' }
          : { level: 'warn', what: 'claude login', detail: `could not confirm a sign-in: run \`claude\` once and /login (or set ANTHROPIC_API_KEY for the service); ${SWITCH_HINT}` },
      )
    }
  } else if (cli === 'codex') {
    // 1.117.0: the runner's own Codex home (never ~/.codex: Codex runs a home's hooks.json whatever else it is told).
    const home = codexHomeOf(cfg)
    const problem = codexHomeProblem(home)
    if (problem) out.push({ level: 'fail', what: 'codex home', detail: problem })
    else out.push({ level: 'ok', what: 'codex home', detail: home })
    // Codex's sandbox lets the agent's commands write /tmp and the temp folder: Codex runs are refused there.
    const workRoot = cfg.workRoot ?? join(homedir(), '.local', 'share', 'yoda-runner')
    const tmpProblem = runDirProblem(workRoot, env)
    if (tmpProblem) out.push({ level: 'fail', what: 'codex workRoot', detail: tmpProblem })
    if (env.OPENAI_API_KEY || env.CODEX_API_KEY) {
      out.push({ level: 'ok', what: 'codex login', detail: 'an API key is set' })
    } else {
      const s = run('codex', ['login', 'status'], { env: { ...env, CODEX_HOME: home } })
      out.push(
        s.status === 0
          ? { level: 'ok', what: 'codex login', detail: firstLine(s.stdout || s.stderr) || 'signed in' }
          : { level: 'warn', what: 'codex login', detail: `not signed in to the runner's Codex home: run \`CODEX_HOME=${home} codex login\` (or set OPENAI_API_KEY for the service); ${SWITCH_HINT}` },
      )
    }
  } else {
    // OpenCode keeps its providers' credentials in its data folder (`opencode auth login`) or reads their variables.
    const key = Object.keys(env).find((k) => /^(ANTHROPIC|OPENAI|OPENROUTER|GEMINI|GOOGLE_GENERATIVE_AI|GROQ|MISTRAL|DEEPSEEK|XAI)_API_KEY$/.test(k))
    out.push(
      key
        ? { level: 'ok', what: 'opencode login', detail: `${key} is set` }
        : opencodeSignedIn(run)
          ? { level: 'ok', what: 'opencode login', detail: 'a provider is signed in (opencode auth list)' }
          : { level: 'warn', what: 'opencode login', detail: `could not confirm a provider: run \`opencode auth login\` as the runner's user (or set the provider's API key for the service); ${SWITCH_HINT}` },
    )
    // The executor speaks 1.x and 2.x and refuses to start any other; within those, another version than the tested
    // one is information, not a warning: a working OpenCode needs no action.
    const installed = cliVersion(v.stdout || v.stderr)
    const pinned = cliVersion(AGENT_PACKAGES.opencode)
    if (installed && !opencodeMajor(installed)) {
      out.push({ level: 'fail', what: 'opencode version', detail: `${installed} is not supported (the runner works with OpenCode 1.x and 2.x): ${AGENT_INSTALL.opencode}` })
    } else if (installed && pinned && installed.split('.').slice(0, 2).join('.') !== pinned.split('.').slice(0, 2).join('.')) {
      out.push({
        level: 'ok',
        what: 'opencode version',
        detail: `${installed} (runner tested against ${pinned}); if a run fails, install the tested version: ${AGENT_INSTALL.opencode}`,
      })
    }
  }
  if (cli !== 'claude' && (cfg.agentSettings ?? 'isolated') === 'user') out.push({ level: 'warn', what: 'agentSettings', detail: `"user" is Claude Code's: ${cli} always runs with the runner's own settings` })
  return out
}

/** The executor CLI, and whether it is signed in (as far as can be told without starting a task). */
function executorChecks(cfg: RunnerConfig, env: NodeJS.ProcessEnv, run: NonNullable<DoctorDeps['run']>): Check[] {
  if (cfg.executor === 'fake') return [{ level: 'warn', what: 'executor', detail: 'fake (tests only): no agent runs' }]
  return agentChecks(cfg.executor, cfg, env, run)
}

/**
 * Whether the runner's git can reach each repo of an instance (read access; a push is only tried by a run): `git
 * ls-remote` to the URL a run fetches from, with the environment and git config a run's fetch gets
 * (`credentialedGitEnv`), so a credential helper only the person's own shell sees shows up here, not in a run.
 */
function repoChecks(
  cfg: RunnerConfig,
  linked: Set<string> | null,
  run: NonNullable<DoctorDeps['run']>,
  git: { env: NodeJS.ProcessEnv; config: [string, string][]; cwd: string },
): Check[] {
  const out: Check[] = []
  const repos = Object.entries(cfg.repos)
  if (repos.length === 0) out.push({ level: 'warn', what: `[${cfg.name}] repos`, detail: 'none configured: tasks on a repository are given back (yoda-runner setup)' })
  for (const [path, src] of repos) {
    const what = `[${cfg.name}] ${path}`
    if (linked && !linked.has(path)) out.push({ level: 'warn', what, detail: 'not linked to any project this runner may work (check the path)' })
    let url: string
    let label: string
    if ('clonePath' in src) {
      const t = run('git', ['-C', src.clonePath, 'rev-parse', '--is-inside-work-tree'])
      if (t.status !== 0) {
        out.push({ level: 'fail', what, detail: `${src.clonePath} is not a git clone` })
        continue
      }
      url = run('git', ['-C', src.clonePath, 'config', '--local', '--get', 'remote.origin.url']).stdout.trim()
      if (!url) {
        out.push({ level: 'fail', what, detail: `${src.clonePath} has no origin remote` })
        continue
      }
      label = `origin of ${src.clonePath} (${scrub(url)})`
    } else {
      url = src.cloneUrl
      label = scrub(url)
    }
    const r = run('git', ['ls-remote', '--heads', '--', url], { cwd: git.cwd, env: git.env, timeoutMs: 60_000 })
    if (r.status === 0) {
      out.push({ level: 'ok', what, detail: `${label} reachable with the runner's git credentials` })
    } else {
      const hint = credentialHint(r.stderr, url, git.config, git.env)
      out.push({ level: 'fail', what, detail: `the runner's git cannot reach ${label}: ${firstLine(r.stderr) || 'no answer'}${hint ? ` (${hint})` : ''}` })
    }
  }
  return out
}

async function infraDoctor(deps: DoctorDeps, run: NonNullable<DoctorDeps['run']>): Promise<Check[]> {
  const d: InfraFactsDeps = { env: deps.env, fetch: deps.fetch, run, ...deps.infra }
  return infraChecks(await gatherInfra(d), d)
}

/** `yoda-runner doctor`: every check, in order. */
export async function runDoctor(deps: DoctorDeps): Promise<Check[]> {
  const run = deps.run ?? defaultRun
  const out: Check[] = []
  // 1.124.0: the infra runner has no coding agent, git or repositories to check.
  if (isInfraRole(deps.env)) return infraDoctor(deps, run)
  let resolved
  try {
    const loaded = readConfigFile(deps.env)
    if (isInfraRole(deps.env, loaded.file)) return infraDoctor(deps, run)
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
  const { maxTurnsMinutes: max, idleMinutes: idle } = resolved.instances[0]!
  out.push({ level: 'ok', what: 'time limit', detail: `an agent is stopped ${idle < max ? `after ${idle} min without output (idleMinutes), and ` : ''}after ${max} min in any case (maxTurnsMinutes)` })
  out.push({ level: 'ok', what: 'autoUpdate', detail: autoUpdateStatus({ env: deps.env }, resolved.instances[0]!) })
  const auto = autoReposSettings(deps.env, resolved.instances[0]!)
  out.push({ level: 'ok', what: 'autoRepos', detail: auto.on ? 'on: the background service adds repositories linked to its projects' : `off (${auto.why}); add them with yoda-runner setup` })
  // 1.81.0: the code runs' token saver (rtk), as the runner finds it when it starts.
  for (const cfg of resolved.instances) {
    const ts = tokenSaverStatus(cfg)
    out.push({ level: ts.level, what: resolved.instances.length > 1 ? `[${cfg.name}] tokenSaver` : 'tokenSaver', detail: ts.detail })
    // 1.83.0: the agent baseline's cache.
    const root = baselineCacheRoot(cfg)
    const problem = cfg.agentBaseline ? cacheRootProblem(root, cfg.workRoot, tmpdir()) : null
    const what = resolved.instances.length > 1 ? `[${cfg.name}] agentBaseline` : 'agentBaseline'
    if (!cfg.agentBaseline) out.push({ level: 'ok', what, detail: 'off' })
    else if (cfg.executor === 'fake' || (cfg.executor === 'claude' && (cfg.agentSettings ?? 'isolated') !== 'isolated')) out.push({ level: 'warn', what, detail: 'not used: Claude Code needs agentSettings "isolated" (codex and opencode always use it)' })
    else out.push({ level: problem ? 'fail' : 'ok', what, detail: problem ?? `on (cache ${root})` })
  }
  // Shared by every instance; off is the default, not a problem.
  out.push({ level: 'ok', what: 'allowSetupScan', detail: setupScanDetail(resolved.instances[0]!.allowSetupScan) })

  // ls-remote runs in an empty scratch dir with no repository above it, so no repository's config is read.
  const cwd = mkdtempSync(join(tmpdir(), 'yoda-runner-doctor-'))
  const config = await (deps.gitConfig ?? trustedGitConfig)()
  const git = { cwd, config, env: { ...credentialedGitEnv(config, deps.env), GIT_CEILING_DIRECTORIES: dirname(cwd) } }
  try {
    for (const cfg of resolved.instances) out.push(...(await instanceChecks(cfg, deps, run, git)))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
  return out
}

/** The token, mode, clock and repos of one instance. */
async function instanceChecks(
  cfg: RunnerConfig,
  deps: DoctorDeps,
  run: NonNullable<DoctorDeps['run']>,
  git: Parameters<typeof repoChecks>[3],
): Promise<Check[]> {
  const out: Check[] = []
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
  out.push(...repoChecks(cfg, linked, run, git))
  return out
}

export function formatChecks(checks: Check[]): string {
  const mark = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' }
  return checks.map((c) => `${mark[c.level]}  ${c.what}: ${c.detail}`).join('\n')
}
