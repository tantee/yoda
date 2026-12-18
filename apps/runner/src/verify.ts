import { tmpdir } from 'node:os'
import type { DevProfile, RunTests } from '@yoda/shared'
import { runProcess } from './executors/process.js'
import { childEnv } from './executors/types.js'
import type { RunnerConfig } from './config.js'
import { scrub } from './git.js'
import { DEFAULT_VERIFY_IMAGE, imageFor } from './check-tool.js'

export type Check = RunTests['checks'][number]

/** The end of a command's output kept per check (the agent and people read the failure from it). */
export const CHECK_OUTPUT_CHARS = 4000

/** The checks the runner runs, in order: install first (a failed install fails the rest), then typecheck, lint, tests. */
const ORDER = ['install', 'typecheck', 'lint', 'test'] as const

/** A command line for `sh -c`, with `{files}` (shell-quoted changed files) and `{port}` filled in. */
export function fillCommand(command: string, files: string[], port = 4173): string {
  const quoted = files.map((f) => `'${f.replace(/'/g, `'\\''`)}'`).join(' ')
  return command.replaceAll('{files}', quoted).replaceAll('{port}', String(port))
}

/**
 * Where the checks run (D12). They run the agent's code (package scripts, install hooks, tests), so by default in a
 * throwaway container; on this machine only when the runner's owner chose `verifySandbox: "none"` and an admin allows
 * it. `off` carries the reason the checks were skipped.
 */
export type ChecksPlan =
  | { mode: 'off'; why: string }
  | { mode: 'container'; engine: 'docker' | 'podman' }
  | { mode: 'host' }

export type SandboxConfig = Pick<RunnerConfig, 'verify' | 'verifySandbox' | 'verifyImage' | 'verifyInstallNetwork' | 'verifyMemory' | 'verifyCpus' | 'verifyEnv'>

export async function planChecks(cfg: SandboxConfig, allowUnsandboxed: boolean, env: NodeJS.ProcessEnv = process.env): Promise<ChecksPlan> {
  if (!cfg.verify) return { mode: 'off', why: 'verify is off in the runner config' }
  if (cfg.verifySandbox === 'none') {
    return allowUnsandboxed ? { mode: 'host' } : { mode: 'off', why: 'verifySandbox is none and an admin has not allowed checks without a sandbox' }
  }
  const engine = cfg.verifySandbox
  const p = await runProcess(engine, ['version', '--format', '{{.Server.Version}}'], { cwd: tmpdir(), env: childEnv(env), stdin: '', timeoutMs: 20_000 })
  if (p.spawnError || p.timedOut || p.code !== 0) return { mode: 'off', why: `${engine} is not available, and the checks run only in a sandbox container` }
  return { mode: 'container', engine }
}

/** Variables a check run on this machine keeps (`mode: host`): the basics a toolchain needs, nothing secret. */
const HOST_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'TZ']

export function checkEnv(env: NodeJS.ProcessEnv, pass: readonly string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { CI: 'true' }
  for (const k of [...HOST_ENV, ...pass]) if (env[k] !== undefined) out[k] = env[k]
  return out
}

/**
 * `docker run` (or podman) arguments for one check: a throwaway container named `name`; the worktree mounted at its
 * own path (writable: install writes there) and the git directories read-only, nothing else of the host (no home
 * directory, SSH agent, credentials or runner config); no network except for install when allowed; no capabilities
 * or privilege escalation; memory, CPU and process limits; the runner's uid where it has one; only `CI`, `HOME` (in
 * the container) and the `pass` variables (by name: their values never reach the command line).
 */
export function containerArgs(o: {
  name: string
  image: string
  dir: string
  readOnly: string[]
  network: boolean
  memory: string
  cpus: number
  pass: readonly string[]
  command: string
  uid?: number
  gid?: number
  /** 1.79.0: a host folder mounted as the container's home (a run's dependency cache); default: a fresh one in /tmp. */
  home?: string
  /**
   * 1.99.0: rootless Podman maps the runner's user to the container's root, so `--user <uid>` alone would write the
   * mount as a sub-uid nobody on the host owns; `keep-id` keeps the runner's uid the same inside.
   */
  userns?: 'keep-id'
  /** 1.99.3 (mockup.ts containerUser): run as the container's root, named, whatever the image's own USER. */
  asRoot?: boolean
  /** 1.99.0 (tool-sandbox.ts): `dir` read-only, with only these folders in it writable. */
  dirReadOnly?: boolean
  writable?: string[]
}): string[] {
  const args = ['run', '--rm', '--name', o.name, '--network', o.network ? 'bridge' : 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']
  args.push('--pids-limit', '1024', '--memory', o.memory, '--cpus', String(o.cpus), '--tmpfs', '/tmp:rw,exec,size=4g')
  if (o.userns) args.push(`--userns=${o.userns}`)
  if (o.asRoot) args.push('--user', '0:0')
  else if (o.uid !== undefined && o.uid !== 0) args.push('--user', `${o.uid}:${o.gid ?? o.uid}`)
  args.push('-e', 'CI=true', '-e', `HOME=${o.home ? '/yoda-home' : '/tmp/home'}`)
  if (o.home) args.push('-v', `${o.home}:/yoda-home`)
  for (const k of o.pass) args.push('-e', k)
  args.push('-v', `${o.dir}:${o.dir}${o.dirReadOnly ? ':ro' : ''}`)
  for (const m of new Set(o.readOnly)) if (m !== o.dir) args.push('-v', `${m}:${m}:ro`)
  for (const m of new Set(o.writable ?? [])) if (m !== o.dir) args.push('-v', `${m}:${m}`)
  args.push('-w', o.dir, o.image, 'sh', '-c', o.command)
  return args
}

/**
 * Runs the profile's checks in `dir` (D12) as `plan` says (never when it is `off`), each with a timeout, in its own
 * process group (on this machine) or container (removed after a timeout or a stop). Stops after a failed install.
 * Output is the scrubbed end of stdout and stderr.
 */
export async function runChecks(
  dir: string,
  profile: DevProfile,
  opts: {
    timeoutMs: number
    signal?: AbortSignal
    files?: string[]
    env?: NodeJS.ProcessEnv
    plan: Exclude<ChecksPlan, { mode: 'off' }>
    sandbox?: SandboxConfig
    /** Read-only mounts besides the worktree: its git directories. */
    gitDirs?: string[]
    name?: string
    /** 1.80.0: the image for this repository's toolchain (check-tool.ts `imageFor`); default the runner's `verifyImage`. */
    image?: string
    /** 1.80.0: variables the engine's client needs for it (the runner's own docker config, sandbox-image.ts). */
    engineEnv?: Record<string, string>
  },
): Promise<Check[]> {
  const out: Check[] = []
  const env = opts.env ?? process.env
  const sb = opts.sandbox
  for (const name of ORDER) {
    const raw = profile[name]
    if (!raw) continue
    const command = fillCommand(raw, opts.files ?? [])
    let p
    if (opts.plan.mode === 'container') {
      const container = `yoda-check-${opts.name ?? 'run'}-${name}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 120)
      const args = containerArgs({
        name: container,
        image: opts.image ?? imageFor({ verifyImage: sb?.verifyImage ?? DEFAULT_VERIFY_IMAGE }, null),
        dir,
        readOnly: opts.gitDirs ?? [],
        network: name === 'install' && (sb?.verifyInstallNetwork ?? true),
        memory: sb?.verifyMemory ?? '4g',
        cpus: sb?.verifyCpus ?? 2,
        pass: (sb?.verifyEnv ?? []).filter((k) => env[k] !== undefined),
        command,
        ...(process.getuid ? { uid: process.getuid(), gid: process.getgid?.() } : {}),
      })
      // The engine's client gets the runner's environment minus Yoda's secrets; the container only what `-e` names.
      const engineEnv = { ...childEnv(env), ...(opts.engineEnv ?? {}) }
      p = await runProcess(opts.plan.engine, args, { cwd: dir, env: engineEnv, stdin: '', timeoutMs: opts.timeoutMs, signal: opts.signal })
      if (p.timedOut || p.aborted) await runProcess(opts.plan.engine, ['rm', '-f', container], { cwd: dir, env: engineEnv, stdin: '', timeoutMs: 30_000 })
    } else {
      p = await runProcess('sh', ['-c', command], { cwd: dir, env: checkEnv(env, sb?.verifyEnv ?? []), stdin: '', timeoutMs: opts.timeoutMs, signal: opts.signal })
    }
    const text = scrub(`${p.stdout}\n${p.stderr}`.replace(/yoda_rt_[A-Za-z0-9_-]+/g, 'yoda_rt_…')).trim()
    const why = p.spawnError ? `could not start: ${p.spawnError}` : p.timedOut ? `timed out after ${Math.round(opts.timeoutMs / 60_000)} min` : p.aborted ? 'stopped' : ''
    const ok = !why && p.code === 0
    out.push({ name, command: command.slice(0, 500), ok, output: [why, text.slice(-CHECK_OUTPUT_CHARS)].filter(Boolean).join('\n').slice(-CHECK_OUTPUT_CHARS) })
    if (!ok && name === 'install') break
    if (opts.signal?.aborted) break
  }
  return out
}

/** The text a person (and the agent) reads: one line per check, then each failure's output. */
export function checksSummary(checks: Check[]): string {
  const lines = checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.command}`)
  for (const c of checks.filter((x) => !x.ok)) lines.push('', `--- ${c.name} (${c.command}) ---`, c.output)
  return lines.join('\n')
}

/** The follow-up prompt that resumes the agent's session with the failures (same session, D12). */
export function retryPrompt(checks: Check[], attempt: number, max: number): string {
  return [
    `The runner ran the project's checks after you finished, and they fail (attempt ${attempt} of ${max} to fix them).`,
    'Fix the code (or the tests, only where a test is wrong; never skip, delete or weaken tests to make them pass), run the checks yourself, commit, and finish with the same summary format as before.',
    'If you cannot make them pass, stop and say clearly what fails and why.',
    '',
    checksSummary(checks),
  ].join('\n')
}
