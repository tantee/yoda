import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RunnerInfo } from '@yoda/shared'
import { autoReposSettings } from './auto-repos.js'
import { ApiError, normalizeUrl, pairRunner, runnerInfo, type Fetch } from './api.js'
import {
  configPath,
  DEFAULT_WORK_ROOT,
  expandHome,
  INSTANCE_NAME_RE,
  maskToken,
  migrateConfigFile,
  readConfigFile,
  writeConfigFile,
  type RawFile,
  type RawInstance,
} from './config.js'
import type { Prompter } from './prompt-io.js'
import { AGENT_CHOICES, AGENT_INSTALL, defaultCodexHome, isAgentChoice, signInHint, type AgentChoice } from './agent-info.js'
import { applyDetection, changeLines, detectTools, type DetectDeps } from './tool-detect.js'

export type SetupDeps = {
  env: NodeJS.ProcessEnv
  prompter: Prompter
  /** Progress and results, one line each. */
  say: (line: string) => void
  fetch?: Fetch
  /** Whether a command can be run (tests replace it). */
  has?: (cmd: string) => boolean
  /** Whether a directory is a git work tree (tests replace it). */
  isGitDir?: (dir: string) => boolean
  /** 1.99.0: detect the tool tags and opt in (the CLI always passes it; none: no detection). */
  detect?: DetectDeps
}

export type SetupOptions = {
  /** The Yoda address (the portal's URL). */
  url?: string
  /** A pairing code from the portal. */
  code?: string
  /** A runner token instead of a code. */
  token?: string
  /** The instance to set up (new or existing). */
  name?: string
  /** Always a new instance (instance add). */
  add?: boolean
  /** Tool tags never to enable (`--no-tool`). */
  noTools?: string[]
}

export const commandExists = (cmd: string) => spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 20_000 }).status === 0
const gitWorkTree = (dir: string) =>
  existsSync(dir) && spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' }).status === 0

/** A name for an instance from its URL's host (`yoda.example.org` → `yoda`), unique among `taken`. */
export function instanceNameFor(url: string, taken: string[]): string {
  let base = 'default'
  try {
    const hostname = new URL(url).hostname
    // An address names nothing: "default".
    const host = /^[\d.]+$|:/.test(hostname) ? '' : (hostname.split('.')[0] ?? '')
    const clean = host.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 32)
    if (clean && INSTANCE_NAME_RE.test(clean) && clean !== 'localhost') base = clean
  } catch {
    // keep "default"
  }
  if (!taken.includes(base)) return base
  for (let i = 2; ; i++) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`
}

/** Parses a repo choice: "1,3", "1-3", "all", or empty (none). Out-of-range or malformed answers are null. */
export function parseChoice(answer: string, count: number): number[] | null {
  const a = answer.trim().toLowerCase()
  if (!a || a === 'none') return []
  if (a === 'all') return Array.from({ length: count }, (_, i) => i)
  const out = new Set<number>()
  for (const part of a.split(/[\s,]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/)
    if (!m) return null
    const from = Number(m[1])
    const to = m[2] ? Number(m[2]) : from
    if (from < 1 || to > count || from > to) return null
    for (let i = from; i <= to; i++) out.add(i - 1)
  }
  return [...out].sort((x, y) => x - y)
}

/** Finds core for a token typed by hand: the portal's /api, else the URL itself. */
async function locateCore(url: string, token: string, f?: Fetch): Promise<{ coreUrl: string; info: RunnerInfo }> {
  const base = normalizeUrl(url)
  const bases = base.endsWith('/api') ? [base] : [`${base}/api`, base]
  let last: unknown
  for (const coreUrl of bases) {
    try {
      return { coreUrl, info: await runnerInfo({ coreUrl, token }, f) }
    } catch (err) {
      last = err
      if (!(err instanceof ApiError && err.code === 'not_found')) throw err
    }
  }
  throw last
}

/**
 * `yoda-runner setup`, `pair` and `instance add`: connects this machine to a Yoda instance (pairing code or token),
 * tests the token against core, then asks for the executor, the repos and the limits, and saves the instance in the
 * config file (0600). Returns the exit code.
 */
export async function runSetup(deps: SetupDeps, opts: SetupOptions = {}): Promise<number> {
  const { prompter: p, say } = deps
  const has = deps.has ?? commandExists
  const isGitDir = deps.isGitDir ?? gitWorkTree
  const migrated = migrateConfigFile(deps.env)
  if (migrated) say(migrated)
  const loaded = readConfigFile(deps.env)
  const file: RawFile = loaded.file
  const names = file.instances.map((i) => i.name)

  // Which instance: a new one, or the one named (to re-pair or change it).
  let existing: RawInstance | undefined = opts.name ? file.instances.find((i) => i.name === opts.name) : undefined
  if (!existing && !opts.add && !opts.name && file.instances.length === 1 && !opts.url) {
    const only = file.instances[0]!
    if (await p.confirm(`Change the instance "${only.name}" (${only.coreUrl ?? 'no URL'})? No adds another Yoda instance`, true)) existing = only
  }

  // 1. Where, and the credential.
  let url = opts.url ?? ''
  if (!url) url = await p.ask('Yoda address (the portal URL, e.g. https://yoda.example.org)', existing?.coreUrl?.replace(/\/api$/, ''))
  if (!url) {
    say('yoda-runner: setup needs the Yoda address')
    return 1
  }
  let secret = opts.code ?? opts.token ?? ''
  if (!secret) {
    secret = await p.ask('Pairing code from the portal (Runners → Add runner, or Pair a machine), or a runner token')
  }
  if (!secret) {
    say('yoda-runner: setup needs a pairing code (or a runner token): the portal shows one under Runners')
    return 1
  }
  let coreUrl: string
  let token: string
  let info: RunnerInfo
  try {
    if (secret.startsWith('yoda_rt_')) {
      token = secret
      ;({ coreUrl, info } = await locateCore(url, token, deps.fetch))
    } else {
      const paired = await pairRunner(url, secret, deps.fetch)
      token = paired.token
      coreUrl = paired.coreUrl
      say(`yoda-runner: paired with the runner "${paired.runner.name}"; its token is stored in ${loaded.path} (0600) and shown nowhere`)
      info = await runnerInfo({ coreUrl, token }, deps.fetch)
    }
  } catch (err) {
    say(`yoda-runner: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  const r = info.runner
  say(`yoda-runner: connected to ${coreUrl} as "${r.name}" (${r.mode}, ${r.kind === 'infra' ? '' : `${r.accountType}, `}${r.capabilities.join(', ')}, up to ${r.maxConcurrent} at once)`)
  if (r.mode === 'on-demand') say('yoda-runner: this runner is on demand: it works tasks with `yoda-runner work <taskId>`; set it to unattended in the portal to let the service poll')

  // Rerunning `pair` with a new code for the same Yoda on a one-instance runner updates that instance, so the step
  // below offers to change the coding agent rather than trying to add a second instance with the same name.
  if (!existing && !opts.add && !opts.name && opts.url && file.instances.length === 1) {
    const only = file.instances[0]!
    if (only.coreUrl && only.coreUrl.replace(/\/+$/, '') === coreUrl.replace(/\/+$/, '')) existing = only
  }

  // 2. The instance's name.
  let name = existing?.name ?? opts.name ?? ''
  if (!name) {
    const suggested = instanceNameFor(url, names)
    for (;;) {
      name = (await p.ask('A short name for this Yoda instance', suggested)).toLowerCase()
      if (INSTANCE_NAME_RE.test(name) && name !== 'clones' && !names.includes(name)) break
      say(`yoda-runner: "${name}" is taken or not a valid name (lower-case letters, digits, ".", "_", "-")`)
      if (!p.interactive) return 1
    }
  }

  // 3. The executor (shared by all instances).
  const found = AGENT_CHOICES.filter((c) => has(c))
  let executor: AgentChoice = isAgentChoice(file.executor) ? file.executor : (found[0] ?? 'claude')
  let executorChanged = false
  if (file.executor === undefined) {
    const current = found[0] ?? 'claude'
    for (;;) {
      const a = (await p.ask(`Coding agent: claude (Claude Code), codex (Codex) or opencode (OpenCode)${found.length ? `; found: ${found.join(', ')}` : ''}`, current)).toLowerCase()
      if (isAgentChoice(a)) {
        executor = a
        break
      }
      say('yoda-runner: answer claude, codex or opencode')
      if (!p.interactive) return 1
    }
    file.executor = executor
    executorChanged = true
  } else if (existing && !opts.add && p.interactive) {
    // Rerunning setup or pair on a configured runner offers to change the shared coding agent instead of a hand edit.
    const current = isAgentChoice(file.executor) ? file.executor : (found[0] ?? 'claude')
    executor = current
    if (await p.confirm(`Change the coding agent (currently ${current})?`, false)) {
      for (;;) {
        const a = (await p.ask(`Coding agent: claude (Claude Code), codex (Codex) or opencode (OpenCode)${found.length ? `; found: ${found.join(', ')}` : ''}`, current)).toLowerCase()
        if (isAgentChoice(a)) {
          executor = a
          break
        }
        say('yoda-runner: answer claude, codex or opencode')
        if (!p.interactive) return 1
      }
      file.executor = executor
      executorChanged = true
      say(`yoda-runner: coding agent: ${current} -> ${executor}`)
    }
  }
  if (executorChanged || !existing) {
    if (!has(executor)) {
      say(`yoda-runner: warning: the ${executor} CLI is not on PATH; install it with ${AGENT_INSTALL[executor]} and sign in before working tasks`)
    }
    // 1.117.0: Codex runs with a home of the runner's own (never ~/.codex: its hooks and config would run too), so it
    // signs in there; OpenCode keeps its own sign-in (or a provider key in the service's environment).
    const codexHome = typeof file.codexHome === 'string' && file.codexHome ? resolve(expandHome(file.codexHome)) : defaultCodexHome()
    say(`yoda-runner: ${signInHint(executor, codexHome)}`)
  }

  // 4. Repos: pick from the repos of the projects this runner may work.
  const workRoot = typeof file.workRoot === 'string' ? file.workRoot : DEFAULT_WORK_ROOT
  const repos: Record<string, unknown> = { ...(existing?.repos ?? {}) }
  // Keyed `<host>/<path>` (as core 1.9+ matches them), so the same path on two GitLabs stays apart; a bare path
  // from an older config still counts as configured.
  const keyOf = (x: { host: string | null; path: string }) => (x.host ? `${x.host}/${x.path}` : x.path)
  const offered = info.repos.filter((x) => !(keyOf(x) in repos) && !(x.path in repos))
  if (info.repos.length === 0) {
    say('yoda-runner: no repositories are linked to projects this runner may work yet; the background service adds them once they are (or rerun yoda-runner setup)')
  } else if (offered.length > 0) {
    say('Repositories linked to your Yoda projects:')
    offered.forEach((x, i) => say(`  ${i + 1}. ${keyOf(x)}  (${x.projects.join(', ')})`))
    // Said before the question: with autoRepos on, leaving one out here does not keep it out.
    if (autoReposSettings(deps.env, { autoRepos: file.autoRepos !== false }).on) {
      say('yoda-runner: the background service adds the ones you leave out by itself (to keep one out: "autoReposOff" in the config; to add none: "autoRepos": false)')
    }
    let chosen: number[] | null = null
    while (chosen === null) {
      chosen = parseChoice(await p.ask('Which ones should this machine work? Numbers like 1,3 or 1-4, "all", or Enter for none', p.interactive ? '' : 'all'), offered.length)
      if (chosen === null) say('yoda-runner: answer with numbers from the list, "all", or Enter')
    }
    for (const i of chosen) {
      const repo = offered[i]!
      const key = keyOf(repo)
      const local = await p.ask(`  ${key}: path of an existing clone, or Enter to clone ${repo.cloneUrl} into ${join(workRoot, 'instances', name)}`)
      if (local) {
        if (!isGitDir(resolve(expandHome(local)))) {
          say(`yoda-runner: ${local} is not a git clone; ${key} will be cloned instead`)
          repos[key] = { cloneUrl: repo.cloneUrl }
        } else {
          repos[key] = { clonePath: local }
        }
      } else {
        repos[key] = { cloneUrl: repo.cloneUrl }
      }
    }
  }

  // 5. Limits.
  const maxDefault = String(Math.min(existing?.maxConcurrent ?? r.maxConcurrent, r.maxConcurrent))
  let max = Number(await p.ask(`Tasks at once for this instance (1-${r.maxConcurrent}, as set in the portal)`, maxDefault))
  if (!Number.isInteger(max) || max < 1 || max > 4) max = Number(maxDefault)

  const instance: RawInstance = { ...existing, name, coreUrl, token, repos, maxConcurrent: max }
  const at = existing ? file.instances.indexOf(existing) : -1
  if (at >= 0) file.instances[at] = instance
  else file.instances.push(instance)
  if (file.instances.length > 1 && file.maxConcurrent === undefined) {
    file.maxConcurrent = file.instances.reduce((n, i) => n + (i.maxConcurrent ?? 1), 0)
  }
  // 6. The tool tags this machine can do (1.99.0): opted in to, never one set by hand taken away.
  if (deps.detect) {
    const off = [...(Array.isArray(file.agentToolsOff) ? (file.agentToolsOff as string[]) : []), ...(opts.noTools ?? [])]
    say('yoda-runner: detecting the tool tags this machine can do (agentTools; opt out with --no-tool TAG). Their commands run in the sandbox container: the first time this may download about 1 GB per image')
    for (const l of changeLines(applyDetection(file, await detectTools(file, deps.detect, { skip: off }), { off: opts.noTools ?? [] }))) say(l)
  }
  writeConfigFile(configPath(deps.env), file)
  say(`yoda-runner: saved instance "${name}" (${coreUrl}, token ${maskToken(token)}, ${Object.keys(repos).length} repos) in ${configPath(deps.env)}`)
  if (file.allowSetupScan !== true) say('yoda-runner: setup scan is off: to let a Yoda admin list this machine’s Claude Code setup for the agent baseline, run yoda-runner baseline allow on (yoda-runner baseline says what is sent)')
  say('Next: yoda-runner doctor (checks everything), then yoda-runner service install (works tasks in the background)')
  return 0
}
