import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DevProfile } from '@yoda/shared'
import { containerArgs, fillCommand, checkEnv, type ChecksPlan, type SandboxConfig } from './verify.js'

/**
 * 1.79.0: `yoda-check`, the repository's build and tests for a code run's agent, run where the runner's own checks run
 * (docs/design/repo-order-and-mr-watch.md).
 *
 * Before 1.79 an agent on a runner whose checks run in a sandbox container (the default, `verifySandbox: "docker"`) was
 * not given `./mvnw`, `mvn`, `java` or `npm test`: running them would run the AI's code on the runner's machine. So it
 * opened merge requests with tests it never ran. Now it runs `yoda-check test` (or install, typecheck, lint, all): a
 * small program on its PATH, written per run, that runs the repository's command in the same throwaway container as the
 * runner's checks (only the worktree mounted, no network except for install, no capabilities, memory and CPU limits),
 * or on this machine only where the runner's checks already run there (`verifySandbox: "none"`, an admin allows it).
 *
 * The commands are fixed when the run starts, from the dev profile or the build files of the repository's default
 * branch (never the agent's branch), and baked into the program; the agent picks only which one runs. A run-scoped
 * folder is the container's home, so a dependency cache (`~/.m2`, `~/.gradle`, `~/.npm`) carries from install to test.
 */

export const CHECK_NAMES = ['install', 'typecheck', 'lint', 'test'] as const
export type CheckName = (typeof CHECK_NAMES)[number]
export type CheckCommands = Partial<Record<CheckName, string>>
export type Toolchain = 'jvm' | 'node' | 'go' | 'rust' | 'python' | 'make' | null

/** The default image (`verifyImage`) has Node only: a JVM repository's checks need a JDK. */
export const DEFAULT_VERIFY_IMAGE = 'node:22-bookworm'
const TOOLCHAIN_IMAGE: Partial<Record<Exclude<Toolchain, null>, string>> = {
  jvm: 'eclipse-temurin:21-jdk',
  go: 'golang:1.23-bookworm',
  rust: 'rust:1-bookworm',
  python: 'python:3.12-bookworm',
}

/**
 * The checks a repository's top-level files show (on its default branch), when its dev profile does not name them. A
 * JVM build downloads its dependencies at install (with network) into the run's home and tests offline.
 */
export function inferChecks(files: string[]): { commands: CheckCommands; toolchain: Toolchain } {
  const has = (f: string) => files.includes(f)
  if (has('mvnw')) return { toolchain: 'jvm', commands: { install: 'sh ./mvnw -B -ntp -q dependency:go-offline', test: 'sh ./mvnw -B -ntp -o test' } }
  if (has('pom.xml')) return { toolchain: 'jvm', commands: { install: 'mvn -B -ntp -q dependency:go-offline', test: 'mvn -B -ntp -o test' } }
  if (has('gradlew')) return { toolchain: 'jvm', commands: { install: 'sh ./gradlew --no-daemon -q dependencies', test: 'sh ./gradlew --no-daemon --offline test' } }
  if (has('build.gradle') || has('build.gradle.kts')) return { toolchain: 'jvm', commands: { install: 'gradle --no-daemon -q dependencies', test: 'gradle --no-daemon --offline test' } }
  if (has('package.json')) {
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm'
    const install = pm === 'npm' ? (has('package-lock.json') ? 'npm ci' : 'npm install') : pm === 'pnpm' ? 'corepack enable >/dev/null 2>&1; pnpm install --frozen-lockfile' : pm === 'yarn' ? 'corepack enable >/dev/null 2>&1; yarn install --frozen-lockfile' : 'bun install'
    return { toolchain: 'node', commands: { install, test: `${pm === 'npm' ? 'npm' : pm} test` } }
  }
  if (has('go.mod')) return { toolchain: 'go', commands: { install: 'go mod download', test: 'go test ./...' } }
  if (has('Cargo.toml')) return { toolchain: 'rust', commands: { install: 'cargo fetch', test: 'cargo test --offline' } }
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.py')) return { toolchain: 'python', commands: { test: 'python -m pytest' } }
  if (has('Makefile') || has('makefile')) return { toolchain: 'make', commands: { test: 'make test' } }
  return { toolchain: null, commands: {} }
}

/** The dev profile's commands, with the inferred ones filling the gaps (only when the profile names no test). */
export function checkCommands(profile: DevProfile | null | undefined, files: string[]): { commands: CheckCommands; toolchain: Toolchain; inferred: boolean } {
  const fromProfile: CheckCommands = {}
  for (const k of CHECK_NAMES) if (profile?.[k]) fromProfile[k] = profile[k]!
  const guess = inferChecks(files)
  if (fromProfile.test) return { commands: fromProfile, toolchain: guess.toolchain, inferred: false }
  return { commands: { ...guess.commands, ...fromProfile }, toolchain: guess.toolchain, inferred: Object.keys(guess.commands).length > 0 }
}

/** The image a toolchain's checks use: the runner's own `verifyImage` unless it is the Node default and the build is not Node. */
export function imageFor(cfg: Pick<SandboxConfig, 'verifyImage'>, toolchain: Toolchain): string {
  if (cfg.verifyImage !== DEFAULT_VERIFY_IMAGE || !toolchain) return cfg.verifyImage
  return TOOLCHAIN_IMAGE[toolchain as Exclude<Toolchain, null>] ?? cfg.verifyImage
}

/** One baked check: the program and arguments the tool runs, and the variables it needs from the runner. */
type Baked = { name: CheckName; command: string; argv: string[]; env: Record<string, string> }

/** Variables the container engine's client needs (none secret), passed to the tool as they are on the runner. */
const ENGINE_ENV = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'CONTAINER_HOST', 'CONTAINER_CONNECTION', 'XDG_RUNTIME_DIR', 'PATH', 'HOME']

/** The program each check runs, fixed now (the agent chooses only the name). */
export function bakeChecks(o: {
  commands: CheckCommands
  plan: Exclude<ChecksPlan, { mode: 'off' }>
  sandbox: SandboxConfig
  image: string
  dir: string
  gitDirs: string[]
  home: string
  runKey: string
  env?: NodeJS.ProcessEnv
  uid?: number
  gid?: number
}): Baked[] {
  const env = o.env ?? process.env
  const out: Baked[] = []
  for (const name of CHECK_NAMES) {
    const raw = o.commands[name]
    if (!raw) continue
    const command = fillCommand(raw, [])
    if (o.plan.mode === 'container') {
      const args = containerArgs({
        name: `yoda-agent-check-${o.runKey}-${name}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 100),
        image: o.image,
        dir: o.dir,
        readOnly: o.gitDirs,
        network: name === 'install' && (o.sandbox.verifyInstallNetwork ?? true),
        memory: o.sandbox.verifyMemory ?? '4g',
        cpus: o.sandbox.verifyCpus ?? 2,
        pass: [],
        command,
        home: o.home,
        ...(o.uid !== undefined ? { uid: o.uid, gid: o.gid } : {}),
      })
      const keep: Record<string, string> = {}
      for (const k of ENGINE_ENV) if (env[k] !== undefined) keep[k] = env[k]!
      out.push({ name, command, argv: [o.plan.engine, ...args], env: keep })
    } else {
      const keep: Record<string, string> = {}
      for (const [k, v] of Object.entries(checkEnv(env, o.sandbox.verifyEnv ?? []))) if (v !== undefined) keep[k] = v
      // On this machine the owner's own home stays (their build tool settings); the agent's environment never reaches it.
      out.push({ name, command, argv: ['sh', '-c', command], env: keep })
    }
  }
  return out
}

/**
 * The tool itself (node, run by the runner's node): `yoda-check <name>` or `yoda-check all`, `yoda-check list`. Each
 * container run gets a fresh name (a counter and the time), output streams through, and one line per check goes to
 * the log the runner reads after the run (what the agent ran and how it ended).
 */
export const CHECK_TOOL_SOURCE = String.raw`
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const CHECKS = __CHECKS__
const LOG = __LOG__
const TIMEOUT_MS = __TIMEOUT__
const ORDER = ['install', 'typecheck', 'lint', 'test']

const arg = process.argv[2] ?? ''
if (!arg || arg === 'list' || arg === '--help' || arg === '-h') {
  process.stdout.write('yoda-check: runs this repository\'s checks in the runner\'s sandbox.\nUsage: yoda-check <' + CHECKS.map((c) => c.name).join('|') + '|all>\n')
  for (const c of CHECKS) process.stdout.write('  ' + c.name + ': ' + c.command + '\n')
  process.exit(CHECKS.length ? 0 : 1)
}
if (process.argv.length > 3) {
  process.stderr.write('yoda-check takes one argument: the check to run (its command is fixed by the runner).\n')
  process.exit(2)
}
const wanted = arg === 'all' ? ORDER.filter((n) => CHECKS.some((c) => c.name === n)) : [arg]
let code = 0
for (const name of wanted) {
  const c = CHECKS.find((x) => x.name === name)
  if (!c) {
    process.stderr.write('yoda-check: no "' + name + '" check for this repository. Known: ' + CHECKS.map((x) => x.name).join(', ') + '\n')
    process.exit(2)
  }
  process.stdout.write('yoda-check ' + name + ': ' + c.command + '\n')
  const argv = c.argv.slice()
  // A fresh container name per run of a check (the same check may run many times).
  const at = argv.indexOf('--name')
  if (at >= 0) argv[at + 1] = argv[at + 1] + '-' + Date.now().toString(36) + '-' + process.pid
  const started = Date.now()
  const p = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit', env: c.env, timeout: TIMEOUT_MS, killSignal: 'SIGKILL' })
  const exit = p.error ? 127 : p.status === null ? 124 : p.status
  if (p.error) process.stderr.write('yoda-check: could not start: ' + p.error.message + '\n')
  if (p.status === null && !p.error) process.stderr.write('yoda-check: ' + name + ' timed out\n')
  try {
    appendFileSync(LOG, JSON.stringify({ name, exit, seconds: Math.round((Date.now() - started) / 1000), at: new Date().toISOString() }) + '\n')
  } catch {}
  process.stdout.write('yoda-check ' + name + ': ' + (exit === 0 ? 'PASS' : 'FAIL (exit ' + exit + ')') + '\n')
  if (exit !== 0) {
    code = exit
    if (name === 'install') break
  }
}
process.exit(code)
`

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

export type CheckTool = { bin: string; names: CheckName[]; where: 'container' | 'host'; log: string; cleanup: () => Promise<void> }

/**
 * Writes `yoda-check` for one run (a temporary folder the executor puts first on the agent's PATH). Null
 * when the repository shows no checks. `log` is where each check the agent ran is recorded.
 */
export async function installCheckTool(baked: Baked[], o: { log: string; timeoutMs: number; where: 'container' | 'host' }): Promise<CheckTool | null> {
  if (!baked.length) return null
  const bin = await mkdtemp(join(tmpdir(), 'yoda-runner-check-'))
  const tool = join(bin, 'yoda-check.mjs')
  const src = CHECK_TOOL_SOURCE.replace('__CHECKS__', JSON.stringify(baked)).replace('__LOG__', JSON.stringify(o.log)).replace('__TIMEOUT__', String(Math.max(60_000, o.timeoutMs)))
  await writeFile(tool, src, { mode: 0o500 })
  await writeFile(join(bin, 'yoda-check'), `#!/bin/sh\nexec ${sh(process.execPath)} ${sh(tool)} "$@"\n`, { mode: 0o500 })
  await chmod(join(bin, 'yoda-check'), 0o500)
  return {
    bin,
    names: baked.map((b) => b.name),
    where: o.where,
    log: o.log,
    cleanup: () => rm(bin, { recursive: true, force: true }),
  }
}

/** A run-scoped home for the checks' caches (beside the worktree, never in it). */
export async function checkHome(workRoot: string, runId: string): Promise<string> {
  const home = join(workRoot, runId, 'check-home')
  await mkdir(home, { recursive: true })
  return home
}

/** What the agent ran with `yoda-check`, one line per check (the last run of each), for the task's result. */
export async function agentChecksNote(log: string): Promise<string | null> {
  let text: string
  try {
    text = await readFile(log, 'utf8')
  } catch {
    return null
  }
  const last = new Map<string, { exit: number; seconds: number }>()
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as { name?: unknown; exit?: unknown; seconds?: unknown }
      if (typeof r.name === 'string' && typeof r.exit === 'number') last.set(r.name, { exit: r.exit, seconds: typeof r.seconds === 'number' ? r.seconds : 0 })
    } catch {
      /* not a line of ours */
    }
  }
  if (!last.size) return null
  const runs = [...last].map(([name, r]) => `- ${name}: ${r.exit === 0 ? 'ผ่าน / pass' : `ไม่ผ่าน / fail (exit ${r.exit})`} (${r.seconds}s)`)
  return ['การตรวจที่ agent รันเองใน sandbox ของ runner (ครั้งล่าสุดของแต่ละอย่าง) / Checks the agent ran in the runner\'s sandbox (the last run of each):', ...runs].join('\n')
}
