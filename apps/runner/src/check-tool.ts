import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DevProfile } from '@yoda/shared'
import { envFilesUnder, maskedCopyPath, writeMaskedCopy } from './env-mask.js'
import { containerArgs, fillCommand, checkEnv, type ChecksPlan, type SandboxConfig } from './verify.js'

/**
 * 1.79.0: `yoda-check`, the repository's build and tests for a code run's agent, run where the runner's own checks run
 * (docs/design/repo-order-and-mr-watch.md).
 *
 * Before 1.79 an agent on a runner whose checks run in a sandbox container (the default, `verifySandbox: "docker"`) was
 * not given `./mvnw`, `mvn`, `java` or `npm test`: running them would run the AI's code on the runner's machine. So it
 * opened merge requests with tests it never ran. Now it runs `yoda-check test` (or install, typecheck, lint, all): a
 * small program on its PATH, written per run, that runs the repository's command in the same throwaway container as the
 * runner's checks (only the worktree mounted, no network, no capabilities, memory and CPU limits),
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
/**
 * The toolchain images, pinned by digest (security review L3: a tag on Docker Hub can be moved). Used only while the
 * runner keeps the default `verifyImage`; an owner's own image always wins.
 */
export const TOOLCHAIN_IMAGE: Partial<Record<Exclude<Toolchain, null>, string>> = {
  jvm: 'eclipse-temurin:21-jdk@sha256:a23dfdaf46f0fed2a5332565fe504fc02cfe0149ca68f6a58722ab96020cf68d',
  go: 'golang:1.23-bookworm@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db',
  rust: 'rust:1-bookworm@sha256:e8e9a26557403bec5a37ba8b0c3f57ec0992f984ade7dee820071ab418a86b85',
  python: 'python:3.12-bookworm@sha256:d1f53c761efb83cc3c238a8ee02e85384c7482f2b282fcbc817e5a38e3d55cd7',
  // 1.80.0: the Node default by digest too (the config's `verifyImage` default stays the tag, as the mark of "the
  // default"; `imageFor` turns it into this, so an owner's own image wins and the tag is never pulled).
  node: 'node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31',
}

/**
 * 1.80.0: why a check failed, in words the agent and people can act on, from its exit code and the end of its error
 * output (null: the command itself failed, its output says why). Self-contained: its source is also part of the
 * `yoda-check` program (CHECK_TOOL_SOURCE).
 */
export function explainCheckFailure(exit: number, stderrTail: string, image: string | null): string | null {
  const t = stderrTail || ''
  const helper = /docker-credential-[\w-]+/.exec(t)
  if (/error getting credentials|credential helper/i.test(t)) {
    return 'the container engine could not pull the check image ' + (image || '') + ': its credential helper' + (helper ? ' (' + helper[0] + ')' : '') + ' is not installed. The image is public and needs none: the runner\'s owner removes "credsStore" from ~/.docker/config.json, installs the helper, or runs once: docker pull ' + (image || '<image>') + '. This is the runner\'s setup, not your code.'
  }
  if (/Cannot connect to the Docker daemon|error during connect|Is the docker daemon running/i.test(t)) return 'the container engine is not running on the runner. This is the runner\'s setup, not your code.'
  if (/pull access denied|manifest unknown|not found: manifest|Unable to find image .* locally[\s\S]*(denied|not found|error)/i.test(t)) return 'the check image ' + (image || '') + ' could not be pulled. This is the runner\'s setup, not your code.'
  if (exit === 124) return 'it ran out of time (verifyTimeoutMinutes).'
  if (exit === 125) return 'the container engine refused to start the check (exit 125). This is the runner\'s setup, not your code.'
  if (exit === 137) return 'it was killed (out of memory? the runner\'s verifyMemory limits the container).'
  if (exit === 127) {
    if (/^docker:|^podman:|could not start: spawn/m.test(t)) return 'the container engine could not be started on the runner (exit 127). This is the runner\'s setup, not your code.'
    const m = /(?:sh: \d+: |sh: |\/bin\/sh: \d+: )?([\w./-]+): (?:not found|command not found)/.exec(t)
    return 'a command was not found' + (m ? ' (' + m[1] + ')' : '') + (image ? ' inside ' + image + ': the image lacks a tool this repository\'s check needs' : ' on the runner') + '.'
  }
  if (exit === 126) return 'a command could not be executed (exit 126: not executable, e.g. mvnw without its executable bit; the checks run it with sh).'
  return null
}

/**
 * The checks a repository's top-level files show (on its default branch), when its dev profile does not name them.
 *
 * Security review M2: the agent's checks never have the network (the agent writes package.json, mvnw and the build
 * scripts, so a network would be the agent's own way out). The dependencies come first, from the default branch's build
 * files only (`fetch`: run with the network in a folder of those files, lifecycle scripts off), into the run's home;
 * the agent's `install` and `test` then work offline from that cache.
 */
export function inferChecks(files: string[]): { commands: CheckCommands; toolchain: Toolchain; fetch: string | null } {
  const has = (f: string) => files.includes(f)
  if (has('mvnw')) return { toolchain: 'jvm', fetch: 'sh ./mvnw -B -ntp -q dependency:go-offline', commands: { install: 'sh ./mvnw -B -ntp -o -q dependency:go-offline', test: 'sh ./mvnw -B -ntp -o test' } }
  if (has('pom.xml')) return { toolchain: 'jvm', fetch: 'mvn -B -ntp -q dependency:go-offline', commands: { install: 'mvn -B -ntp -o -q dependency:go-offline', test: 'mvn -B -ntp -o test' } }
  if (has('gradlew')) return { toolchain: 'jvm', fetch: 'sh ./gradlew --no-daemon -q dependencies', commands: { install: 'sh ./gradlew --no-daemon --offline -q dependencies', test: 'sh ./gradlew --no-daemon --offline test' } }
  if (has('build.gradle') || has('build.gradle.kts')) return { toolchain: 'jvm', fetch: 'gradle --no-daemon -q dependencies', commands: { install: 'gradle --no-daemon --offline -q dependencies', test: 'gradle --no-daemon --offline test' } }
  if (has('package.json')) {
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm'
    const corepack = 'corepack enable >/dev/null 2>&1; '
    const [fetch, install] =
      pm === 'npm'
        ? has('package-lock.json')
          ? ['npm ci --ignore-scripts', 'npm ci --offline']
          : ['npm install --ignore-scripts', 'npm install --offline']
        : pm === 'pnpm'
          ? [`${corepack}pnpm install --frozen-lockfile --ignore-scripts`, `${corepack}pnpm install --frozen-lockfile --offline`]
          : pm === 'yarn'
            ? [`${corepack}yarn install --frozen-lockfile --ignore-scripts`, `${corepack}yarn install --frozen-lockfile --offline`]
            : ['bun install --ignore-scripts', 'bun install']
    return { toolchain: 'node', fetch, commands: { install, test: `${pm} test` } }
  }
  if (has('go.mod')) return { toolchain: 'go', fetch: 'go mod download', commands: { install: 'GOPROXY=off go mod download', test: 'GOPROXY=off go test ./...' } }
  if (has('Cargo.toml')) return { toolchain: 'rust', fetch: null, commands: { install: 'cargo fetch --offline', test: 'cargo test --offline' } }
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.py')) return { toolchain: 'python', fetch: null, commands: { test: 'python -m pytest' } }
  if (has('Makefile') || has('makefile')) return { toolchain: 'make', fetch: null, commands: { test: 'make test' } }
  return { toolchain: null, fetch: null, commands: {} }
}

/**
 * The dev profile's commands, with the inferred ones filling the gaps (only when the profile names no test). A
 * profile's own install has no dependency fetch: it runs offline like the rest.
 */
export function checkCommands(profile: DevProfile | null | undefined, files: string[]): { commands: CheckCommands; toolchain: Toolchain; inferred: boolean; fetch: string | null } {
  const fromProfile: CheckCommands = {}
  for (const k of CHECK_NAMES) if (profile?.[k]) fromProfile[k] = profile[k]!
  const guess = inferChecks(files)
  if (fromProfile.test) return { commands: fromProfile, toolchain: guess.toolchain, inferred: false, fetch: fromProfile.install ? null : guess.fetch }
  return { commands: { ...guess.commands, ...fromProfile }, toolchain: guess.toolchain, inferred: Object.keys(guess.commands).length > 0, fetch: fromProfile.install ? null : guess.fetch }
}

/** Build files a dependency fetch reads (any depth, outside node_modules), from the default branch only. */
const FETCH_NAMES = new Set([
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'libs.versions.toml',
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', '.yarnrc.yml', 'bun.lock', 'bun.lockb', '.npmrc',
  'go.mod', 'go.sum',
])
const FETCH_PATHS = /^(mvnw|gradlew|\.mvn\/(wrapper\/maven-wrapper\.(properties|jar)|maven\.config|jvm\.config)|gradle\/wrapper\/gradle-wrapper\.(properties|jar))$/

/** The paths of a default branch's tree that its dependency fetch needs (at most 500). */
export function fetchPaths(tree: string[]): string[] {
  return tree.filter((p) => !/(^|\/)node_modules\//.test(p) && (FETCH_PATHS.test(p) || FETCH_NAMES.has(p.slice(p.lastIndexOf('/') + 1)))).slice(0, 500)
}

/**
 * The image a toolchain's checks use: the runner's own `verifyImage`, unless it is the default, which always means a
 * digest-pinned image: the toolchain's, or the Node one (security review of PR #161, L8: the default tag itself is
 * never pulled).
 */
export function imageFor(cfg: Pick<SandboxConfig, 'verifyImage'>, toolchain: Toolchain): string {
  if (cfg.verifyImage !== DEFAULT_VERIFY_IMAGE) return cfg.verifyImage
  return (toolchain && TOOLCHAIN_IMAGE[toolchain as Exclude<Toolchain, null>]) || TOOLCHAIN_IMAGE.node!
}

/** One step of a check: a program and its arguments (a container run names its container with `--name`). */
type Step = { argv: string[] }
/**
 * One baked check: what the agent sees, the steps the tool runs, and the variables it needs from the runner. 1.82.0:
 * `run` is the sandbox itself (`yoda-check run <command>`): its one step holds RUN_SLOT where the agent's command goes.
 */
export type Baked = {
  name: CheckName | 'run'
  command: string
  fetch: boolean
  steps: Step[]
  env: Record<string, string>
  image: string | null
  /**
   * Security review of PR #170, B1: the folders whose .env files the tool looks for at each call (the worktree, the
   * round's other checkouts). `run` mounts each one's masked copy over it (`envMasks`, written when the tool is
   * installed; an empty file for one that came later); every check's output has their values taken out.
   */
  envScan?: string[]
  envMasks?: Record<string, string>
  /**
   * 1.99.1 (re-review of PR #194, N2): `run` of an agent task's tool sandbox writes only `dir` (out/) on this machine's
   * disk: at most `bytes` there. Over it the step is stopped and out/ emptied; at it, no more runs.
   */
  outLimit?: { dir: string; bytes: number }
}

/** Where `yoda-check run` puts the agent's command (quoted word by word) in the sandbox's `sh -c`. */
export const RUN_SLOT = '__YODA_CHECK_RUN__'

/** Variables the container engine's client needs (none secret), passed to the tool as they are on the runner. */
export const ENGINE_ENV = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'CONTAINER_HOST', 'CONTAINER_CONNECTION', 'XDG_RUNTIME_DIR', 'PATH', 'HOME']

/** The prefix of every container the agent's checks of one run start (the run's cleanup removes what is left). */
export const containerPrefix = (runKey: string) => `yoda-agent-check-${runKey}-`.replace(/[^A-Za-z0-9_.-]/g, '-')

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/** `--init` after `run`: a real PID 1 that passes signals on and reaps, so a stop ends the build. */
const withInit = (args: string[]) => [args[0]!, '--init', ...args.slice(1)]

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
  /**
   * A folder of the default branch's build files, the command that fetches their dependencies, and the fetch's own
   * home (container only). That home is never mounted into a container the agent's code runs in: the fetch has the
   * network, so it must not read anything the agent could have written (security re-review B1).
   */
  fetch?: { dir: string; command: string; home: string } | null
  env?: NodeJS.ProcessEnv
  /** 1.80.0: variables the engine's client needs for this image (the runner's own docker config: sandbox-image.ts). */
  engineEnv?: Record<string, string>
  uid?: number
  gid?: number
  /** 1.82.0: folders `yoda-check run` reads besides the worktree (the round's other checkouts, package caches), read-only. */
  runReadOnly?: string[]
  /** B1: the folders that may hold the owner's .env files (the worktree, the round's other checkouts). */
  envScan?: string[]
}): Baked[] {
  const env = o.env ?? process.env
  const out: Baked[] = []
  for (const name of CHECK_NAMES) {
    const raw = o.commands[name]
    if (!raw) continue
    const command = fillCommand(raw, [])
    if (o.plan.mode === 'container') {
      const plan = o.plan
      const run = (step: string, dir: string, readOnly: string[], network: boolean, cmd: string, home: string | undefined = o.home): Step => ({
        argv: [
          plan.engine,
          ...withInit(
            containerArgs({
              name: `${containerPrefix(o.runKey)}${step}`.slice(0, 100),
              image: o.image,
              dir,
              readOnly,
              network,
              memory: o.sandbox.verifyMemory ?? '4g',
              cpus: o.sandbox.verifyCpus ?? 2,
              pass: [],
              command: cmd,
              ...(home ? { home } : {}),
              ...(o.uid !== undefined ? { uid: o.uid, gid: o.gid } : {}),
            }),
          ),
        ],
      })
      // The fetch: the default branch's build files only (no worktree, no git directory), with the network when the
      // runner's checks have it at install. The agent's own command never has the network.
      // It writes its own home only; then an offline container copies that home one way into the agent's home (the copy
      // sees the fetch home read-only, and a link the agent planted resolves inside that container, not on this machine).
      const f = name === 'install' && o.fetch && (o.sandbox.verifyInstallNetwork ?? true) ? o.fetch : null
      const fetchSteps = f
        ? [run('fetch', f.dir, [], true, f.command, f.home), run('fetch-copy', o.home, [f.home], false, `cp -a ${sh(`${f.home}/.`)} ${sh(`${o.home}/`)}`, undefined)]
        : []
      const keep: Record<string, string> = {}
      for (const k of ENGINE_ENV) if (env[k] !== undefined) keep[k] = env[k]!
      for (const [k, v] of Object.entries(o.engineEnv ?? {})) keep[k] = v
      const scan = { envScan: o.envScan ?? [o.dir] }
      out.push({ name, command, fetch: !!f, steps: [...fetchSteps, run(name, o.dir, o.gitDirs, false, command)], env: keep, image: o.image, ...scan })
      // 1.82.0: the same container for any command of the agent's (`yoda-check run`): no network, only the worktree.
      if (!out.some((b) => b.name === 'run')) out.push({ name: 'run', command: RUN_SLOT, fetch: false, steps: [run('run', o.dir, [...o.gitDirs, ...(o.runReadOnly ?? [])], false, RUN_SLOT)], env: keep, image: o.image, ...scan })
    } else {
      // Security review L2: the runner's own variables only, not the `verifyEnv` pass-throughs (they may be tokens),
      // and nothing of them written into the tool. On this machine the owner's own home stays (their build settings).
      const keep: Record<string, string> = {}
      for (const [k, v] of Object.entries(checkEnv(env, []))) if (v !== undefined) keep[k] = v
      out.push({ name, command, fetch: false, steps: [{ argv: ['sh', '-c', command] }], env: keep, image: null, envScan: o.envScan ?? [o.dir] })
      // Security review of PR #163, B4: no `run` here. On this machine it would be any command of the agent's on the
      // host (the network, the owner's secrets); host mode trusts only the repository's fixed check commands.
    }
  }
  // (`run` last: `yoda-check all` and the list of checks leave it out.)
  return [...out.filter((b) => b.name !== 'run'), ...out.filter((b) => b.name === 'run')]
}

/**
 * The tool itself (node, run by the runner's node): `yoda-check <name>` or `yoda-check all`, `yoda-check list`. It
 * reads its checks from `yoda-check.json` beside it. Each container run gets a fresh name; a step that fails, times out
 * or is stopped has its container removed (`rm -f`: killing the engine's client does not stop a container) or, on this
 * machine, its whole process group killed. Each step runs under a keeper (`yoda-check-keeper.mjs`, the leader of the
 * step's process group) whose command line carries the run's marker; it stays while anything of its group still runs,
 * so the run's cleanup finds (by that marker, never by a file the agent can write) and ends what a SIGKILL of the tool
 * left. One line per check goes to the log the runner reads after the run.
 */
export const CHECK_TOOL_SOURCE = String.raw`
import { spawn, spawnSync } from 'node:child_process'
const explainCheckFailure = ${'$'}{EXPLAIN}
import { appendFileSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Security review of PR #170, B1: the owner's .env files. The agent's own commands (run) see masked copies mounted over
// them; every check's output has their values taken out (a profile's build may need the real values).
const ENV_NAME = /^\.env(\.[^/]+)?$/i
const ENV_TEMPLATE = /^\.env\.(example|sample)$/i
function envFiles(dirs) {
  const out = []
  let seen = 0
  for (const dir of dirs) {
    const stack = [dir]
    while (stack.length) {
      const d = stack.pop()
      let entries
      try {
        entries = readdirSync(d, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        if (++seen > 50000) return null
        const path = d + '/' + e.name
        if (ENV_NAME.test(e.name) && !ENV_TEMPLATE.test(e.name)) out.push({ path, file: e.isFile() })
        else if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') stack.push(path)
      }
    }
  }
  return out
}
const MASKED = '\u2022\u2022\u2022\u2022'
const PLAIN = /^(true|false|null|none|yes|no|on|off|\d{1,5})$/i
/** The values in the .env files (and their base64, hex and URL forms), longest first. */
function secretValues(files) {
  const vals = new Set()
  const add = (v) => {
    v = v.trim()
    if (v.length < 4 || PLAIN.test(v)) return
    const b = Buffer.from(v)
    for (const x of [v, b.toString('base64'), b.toString('base64').replace(/=+$/, ''), b.toString('base64url'), b.toString('hex'), encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]) if (x.length >= 4) vals.add(x)
  }
  for (const f of files) {
    if (!f.file) continue
    let text
    try {
      text = readFileSync(f.path, 'utf8')
    } catch {
      continue
    }
    let open = null
    for (const line of text.split('\n')) {
      if (open) {
        const end = line.indexOf(open)
        add(end >= 0 ? line.slice(0, end) : line)
        if (end >= 0) open = null
        continue
      }
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/.exec(line)
      if (!m) {
        add(line)
        continue
      }
      let v = m[2].trim()
      const q = v[0]
      if (q === '"' || q === "'") {
        const end = v.indexOf(q, 1)
        if (end < 0) open = q
        v = end > 0 ? v.slice(1, end) : v.slice(1)
      } else v = v.replace(/\s+#.*$/, '')
      // A plainly non-secret setting (the mode, a port, a URL without credentials) stays readable in the output.
      if (/^(NODE_ENV|APP_ENV|RAILS_ENV|ENV|PORT|HOST|HOSTNAME|TZ|LANG|LOG_LEVEL|DEBUG)$/i.test(m[1]) && /^[A-Za-z0-9_.:-]{1,40}$/.test(v)) continue
      if (/_URL$/i.test(m[1]) && /^https?:\/\/[A-Za-z0-9_.:-]+(\/[A-Za-z0-9_./-]*)?$/.test(v)) continue
      add(v)
      // A value's parts (a URL's password, a DSN's): each long run that looks like a key or password.
      for (const part of v.split(/[^A-Za-z0-9_+/=-]+/)) if (part.length >= 16 || (part.length >= 6 && /\d/.test(part) && /[A-Za-z]/.test(part))) add(part)
    }
  }
  return [...vals].sort((a, b) => b.length - a.length)
}
function redactor(secrets, write) {
  if (!secrets.length) return { push: (d) => write(d.toString()), end: () => {}, clean: (t) => t }
  const keep = secrets[0].length - 1
  const clean = (t) => {
    for (const x of secrets) if (t.includes(x)) t = t.split(x).join(MASKED)
    return t
  }
  let buf = ''
  return {
    clean,
    push(d) {
      const t = clean(buf + d.toString())
      // A value never holds a newline: all up to the last one goes; else all but what could start a value.
      const cut = Math.max(t.lastIndexOf('\n') + 1, t.length - keep)
      if (cut > 0) write(t.slice(0, cut))
      buf = t.slice(Math.max(cut, 0))
    },
    end() {
      if (buf) write(clean(buf))
      buf = ''
    },
  }
}
let SECRETS = null
const secrets = (check) => (SECRETS ??= secretValues(envFiles(check.envScan || []) || []))

const { checks: CHECKS, log: LOG, timeoutMs: TIMEOUT_MS, mark: MARK } = JSON.parse(readFileSync(new URL('./yoda-check.json', import.meta.url), 'utf8'))
const ORDER = ['install', 'typecheck', 'lint', 'test']
const KEEPER = fileURLToPath(new URL('./yoda-check-keeper.mjs', import.meta.url))

let current = null
function stop(c) {
  if (!c) return
  try {
    if (c.group) process.kill(-c.child.pid, 'SIGKILL')
    else c.child.kill('SIGKILL')
  } catch {}
  if (c.container) spawnSync(c.engine, ['rm', '-f', c.container], { stdio: 'ignore', env: c.env, timeout: 30000 })
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    stop(current)
    process.exit(143)
  })
}

function runStep(step, env, errTail, hidden = []) {
  return new Promise((resolve) => {
    const argv = step.argv.slice()
    const at = argv.indexOf('--name')
    const container = at >= 0 ? (argv[at + 1] = argv[at + 1] + '-' + Date.now().toString(36) + '-' + process.pid) : null
    // Its own process group, container or not: a stop ends the engine's client and everything under it.
    const group = true
    let settled = false
    let timedOut = false
    let child
    const out = redactor(hidden, (t) => process.stdout.write(t))
    const err = redactor(hidden, (t) => {
      process.stderr.write(t)
      errTail.text = (errTail.text + t).slice(-4000)
    })
    let closed = null
    const done = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const c = current
      current = null
      if (code !== 0) stop(c)
      else if (c && c.group) {
        try { process.kill(-c.child.pid, 'SIGKILL') } catch {}
      }
      // What the step printed last, its values taken out, before the result.
      Promise.race([closed ?? Promise.resolve(), new Promise((r) => setTimeout(r, 2000))]).then(() => {
        out.end()
        err.end()
        resolve(code)
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      done(124)
    }, TIMEOUT_MS)
    try {
      // Under the keeper, the leader of the step's own group (security review M2, 1.79.1): its command line carries the
      // run's marker, which is how the run's cleanup knows a group this tool started.
      child = spawn(process.execPath, [KEEPER, 'yoda-check-keeper:' + MARK, ...argv], { stdio: ['inherit', 'pipe', 'pipe', 'ipc'], env, detached: group })
      closed = new Promise((r) => child.on('close', r))
      // The output goes on to the agent without the .env files' values (B1); the error output's end is kept to say
      // why a step failed (1.80.0).
      child.stdout.on('data', (d) => out.push(d))
      child.stderr.on('data', (d) => err.push(d))
    } catch (e) {
      process.stderr.write('yoda-check: could not start: ' + e.message + '\n')
      return done(127)
    }
    current = { child, container, group, env, engine: argv[0] }
    // The step's own result, from the keeper (which may stay for what the step left running: the group is ended here).
    child.on('message', (m) => {
      if (m && typeof m.code === 'number') done(timedOut ? 124 : m.code)
    })
    child.on('error', (e) => {
      process.stderr.write('yoda-check: could not start: ' + e.message + '\n')
      done(127)
    })
    child.on('exit', (code) => done(timedOut ? 124 : code === null ? 137 : code))
  })
}

const RUN = CHECKS.find((c) => c.name === 'run')
const NAMED = CHECKS.filter((c) => c.name !== 'run')
const shq = (w) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : "'" + w.replaceAll("'", "'\\''") + "'")

/**
 * Re-review of PR #170, R7: what the container's shell runs first. Every .env file it can see under the scanned folders
 * (as the scan on the runner looks: not in .git or node_modules) must be a mount point, so a folder renamed between the
 * scan and the start leaves no real file in reach: the command is not run (exit 125). No find, or a .env file and no
 * mount table to check it against: not run.
 */
function envGuard(dirs) {
  const q = (w) => "'" + w.replaceAll("'", "'\\''") + "'"
  const not = (why) => "{ echo " + q('yoda-check run: not run: ' + why) + " >&2; exit 125; }"
  return [
    'command -v find >/dev/null 2>&1 || ' + not('the sandbox has no find to check that the .env files are masked'),
    'find ' + (dirs.length ? dirs.map(q).join(' ') : '.') + " \\( -name .git -o -name node_modules \\) -prune -o \\( -iname .env -o -iname '.env.*' \\) ! -iname .env.example ! -iname .env.sample -print | { yoda_m=; while IFS= read -r yoda_f; do",
    '  if [ -z "$yoda_m" ]; then [ -r /proc/self/mountinfo ] || ' + not('the sandbox cannot check that the .env files are masked') + '; yoda_m=" "; while read -r _ _ _ _ yoda_p _; do yoda_m="$yoda_m$yoda_p "; done < /proc/self/mountinfo; fi',
    '  case "$yoda_m" in *" $yoda_f "*) ;; *) echo "yoda-check run: not run: $yoda_f is not masked" >&2; exit 125;; esac',
    'done; } || exit 125',
    'unset yoda_m yoda_p yoda_f',
    '',
  ].join('\n')
}

/** 1.99.1 (N2): the bytes under a folder (links not followed); Infinity past 100000 entries. */
function sizeOf(dir) {
  let total = 0
  let seen = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++seen > 100000) return Infinity
      const p = d + '/' + e.name
      if (e.isDirectory()) stack.push(p)
      else {
        try {
          total += lstatSync(p).size
        } catch {}
      }
    }
  }
  return total
}
function emptyDir(dir) {
  try {
    for (const e of readdirSync(dir)) rmSync(dir + '/' + e, { recursive: true, force: true })
  } catch {}
}
const mb = (n) => Math.round(n / 1048576) + ' MB'

/** 1.82.0: yoda-check run <command…>: the agent's own command in the same sandbox as the checks. */
async function runOwn(words) {
  if (!RUN) {
    process.stderr.write('yoda-check: this runner has no sandbox for your own commands.\n')
    return 2
  }
  if (!words.length) {
    process.stderr.write('yoda-check run takes a command: yoda-check run ./mvnw -B test\n')
    return 2
  }
  // 1.82.0: leading NAME=value words set variables for the command (the name unquoted, the value quoted).
  let lead = true
  const command = words
    .map((w) => {
      const m = lead ? /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w) : null
      if (!m) lead = false
      return m ? m[1] + '=' + shq(m[2]) : shq(w)
    })
    .join(' ')
  const errTail = { text: '' }
  let exit = 0
  for (const step of RUN.steps) {
    // B1: each .env file in the folders the sandbox mounts, its masked copy mounted over it (an empty file for one that
    // came after the tool was installed). One that is a link or no plain file, or too many files to look at: not run.
    // Re-review of PR #170, R7: looked for right before each container starts, and checked again inside it (below).
    const found = envFiles(RUN.envScan || [])
    if (found === null) {
      process.stderr.write('yoda-check run: not run: the worktree has too many files to find every .env file in it\n')
      return 2
    }
    const odd = found.find((f) => !f.file || /[:,\s\\]/.test(f.path))
    if (odd) {
      process.stderr.write('yoda-check run: not run: ' + odd.path + ' is a link, not a plain file, or has a ":", "," or space in its path\n')
      return 2
    }
    const mounts = found.flatMap((f) => ['-v', ((RUN.envMasks || {})[f.path] || '/dev/null') + ':' + f.path + ':ro'])
    const argv = step.argv.map((a) => (a === RUN.command ? envGuard(RUN.envScan || []) + command : a))
    const w = argv.indexOf('-w')
    if (w > 0) argv.splice(w, 0, ...mounts)
    else if (mounts.length) {
      process.stderr.write('yoda-check run: not run: the sandbox cannot hide the .env files\n')
      return 2
    }
    const limit = RUN.outLimit
    if (limit && sizeOf(limit.dir) >= limit.bytes) {
      process.stderr.write('yoda-check run: not run: ' + limit.dir + ' already holds ' + mb(limit.bytes) + ' or more (the limit of a task\'s output); delete what you do not need there\n')
      return 2
    }
    let over = false
    const watch = limit
      ? setInterval(() => {
          if (over || sizeOf(limit.dir) < limit.bytes) return
          over = true
          process.stderr.write('yoda-check run: stopped: ' + limit.dir + ' went over ' + mb(limit.bytes) + ' (the limit of a task\'s output); it was emptied\n')
          stop(current)
        }, 1000)
      : null
    exit = await runStep({ argv }, RUN.env, errTail, secrets(RUN))
    if (watch) clearInterval(watch)
    if (over) {
      emptyDir(limit.dir)
      return 2
    }
    if (exit !== 0) break
  }
  if (exit === 124) process.stderr.write('yoda-check run: timed out\n')
  const why = exit === 0 ? null : explainCheckFailure(exit, errTail.text, RUN.image ?? null)
  if (why) process.stderr.write('yoda-check run: FAIL (exit ' + exit + '): ' + why + '\n')
  return exit
}

async function main() {
  const arg = process.argv[2] ?? ''
  if (arg === 'run') return runOwn(process.argv.slice(3))
  if (!arg || arg === 'list' || arg === '--help' || arg === '-h') {
    if (!NAMED.length) process.stdout.write('yoda-check: runs your commands in the runner\'s sandbox.\nUsage: yoda-check run <command>\n')
    else process.stdout.write('yoda-check: runs this repository\'s checks in the runner\'s sandbox.\nUsage: yoda-check <' + NAMED.map((c) => c.name).join('|') + '|all>' + (RUN ? ', or yoda-check run <command> for a command of your own' : '') + '\n')
    for (const c of NAMED) process.stdout.write('  ' + c.name + ': ' + redactor(secrets(c), () => {}).clean(c.command) + (c.fetch ? ' (after fetching the dependencies of the default branch\'s build files)' : '') + '\n')
    if (RUN) process.stdout.write(NAMED.length ? '  run <command>: your command, in the same sandbox (only this worktree, no network)\n' : '  run <command>: your command, in the sandbox (only this run folder, out/ writable, no network)\n')
    return NAMED.length || RUN ? 0 : 1
  }
  if (process.argv.length > 3) {
    process.stderr.write('yoda-check takes one argument: the check to run (its command is fixed by the runner).\n')
    return 2
  }
  const wanted = arg === 'all' ? ORDER.filter((n) => NAMED.some((c) => c.name === n)) : [arg]
  let code = 0
  for (const name of wanted) {
    const c = NAMED.find((x) => x.name === name)
    if (!c) {
      process.stderr.write('yoda-check: no "' + name + '" check for this repository. Known: ' + NAMED.map((x) => x.name).join(', ') + (RUN ? ', run <command>' : '') + '\n')
      return 2
    }
    process.stdout.write(redactor(secrets(c), () => {}).clean('yoda-check ' + name + ': ' + c.command + '\n'))
    const started = Date.now()
    let exit = 0
    const errTail = { text: '' }
    for (const [i, step] of c.steps.entries()) {
      if (c.fetch && i === 0) process.stdout.write('yoda-check ' + name + ': fetching the dependencies of the default branch\'s build files\n')
      errTail.text = ''
      exit = await runStep(step, c.env, errTail, secrets(c))
      if (exit === 124) process.stderr.write('yoda-check: ' + name + ' timed out\n')
      if (exit !== 0) break
    }
    const why = exit === 0 ? null : explainCheckFailure(exit, errTail.text, c.image ?? null)
    try {
      appendFileSync(LOG, JSON.stringify({ name, exit, seconds: Math.round((Date.now() - started) / 1000), at: new Date().toISOString(), ...(why ? { why } : {}) }) + '\n')
    } catch {}
    process.stdout.write('yoda-check ' + name + ': ' + (exit === 0 ? 'PASS' : 'FAIL (exit ' + exit + ')' + (why ? ': ' + why : '')) + '\n')
    if (exit !== 0) {
      code = exit
      if (name === 'install') break
    }
  }
  return code
}
// Everything written reaches the agent before the tool ends (a pipe is written asynchronously on some systems).
main().then((code) => process.stdout.write('', () => process.stderr.write('', () => process.exit(code))))
`

/** The tool's source with the failure explainer in it (one function, shared with the runner). */
export const checkToolSource = () => CHECK_TOOL_SOURCE.replace('${EXPLAIN}', explainCheckFailure.toString())

/**
 * The keeper of one step (`node yoda-check-keeper.mjs yoda-check-keeper:<mark> <argv...>`), started by `yoda-check` as
 * the leader of the step's own process group. It runs the step, sends its exit code to the tool, then stays while
 * anything else of its group runs, so the group keeps a process that shows the run's marker. Not on the agent's
 * allowed commands: written without the executable bit, run by the runner's node only.
 */
export const CHECK_KEEPER_SOURCE = String.raw`
import { spawn, spawnSync } from 'node:child_process'

const [, , , cmd, ...args] = process.argv
let child
try {
  child = spawn(cmd, args, { stdio: 'inherit', env: process.env })
} catch (e) {
  process.stderr.write('yoda-check: could not start: ' + e.message + '\n')
  finish(127)
}
child?.on('error', (e) => {
  process.stderr.write('yoda-check: could not start: ' + e.message + '\n')
  finish(127)
})
child?.on('exit', (code) => finish(code === null ? 137 : code))

let finished = false
function finish(code) {
  if (finished) return
  finished = true
  // The tool may be gone (killed): a send then fails, which must not end the keeper.
  process.on('error', () => {})
  if (process.connected) {
    try { process.send({ code }, () => { try { process.disconnect() } catch {} }) } catch {}
  }
  // What the step left in the background still runs in this group: stay (the tool, or the run's cleanup, ends it).
  const others = () => {
    const ps = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'pgid='], { encoding: 'utf8' })
    return (ps.stdout ?? '').split('\n').some((l) => {
      const [pid, pgid] = l.trim().split(/\s+/).map(Number)
      return pgid === process.pid && pid !== process.pid && pid !== ps.pid
    })
  }
  const tick = () => (others() ? setTimeout(tick, 1000) : process.exit(code))
  tick()
}
`

export type CheckTool = {
  bin: string
  names: CheckName[]
  /** 1.82.0: `yoda-check run <command>` (the agent's own command in the same sandbox). */
  run: boolean
  where: 'container' | 'host'
  log: string
  cleanup: () => Promise<void>
}

/** Runs `argv` with a time limit; its output, or '' when it fails. */
function quiet(argv: string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout)))
  })
}

/**
 * Ends what the agent's checks of a run left (security review M1): its containers (by the run's name prefix) and, on
 * this machine, the process groups the run's tool started. Security review M2 (1.79.1): a group is found by its
 * keeper, the group's leader, whose command line carries the run's marker (`yoda-check-keeper:<mark>`), never by a list
 * the agent could write. Only the agent's own processes can carry it, so no other run's group and none of the
 * operator's processes is ever killed.
 */
export async function stopAgentChecks(o: { engine: string | null; runKey: string; mark?: string | null; env?: NodeJS.ProcessEnv }): Promise<void> {
  if (o.mark && /^[0-9a-f]{32}$/.test(o.mark)) {
    const token = `yoda-check-keeper:${o.mark}`
    const leaders = (await quiet(['ps', '-A', '-ww', '-o', 'pid=', '-o', 'pgid=', '-o', 'command='], process.env))
      .split('\n')
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m && m[1] === m[2] && m[3]!.split(/\s+/).includes(token))
      .map((m) => Number(m[1]))
    for (const pid of leaders) {
      if (pid <= 1 || pid === process.pid) continue
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
  }
  if (o.engine) await removeContainers(o)
}

/** The containers of a run's agent checks still there, removed. */
async function removeContainers(o: { engine: string | null; runKey: string; env?: NodeJS.ProcessEnv }): Promise<void> {
  if (!o.engine) return
  const env = o.env ?? process.env
  const ids = (await quiet([o.engine, 'ps', '-aq', '--filter', `name=${containerPrefix(o.runKey)}`], env)).split('\n').filter(Boolean)
  if (ids.length) await quiet([o.engine, 'rm', '-f', ...ids], env, 60_000)
}

/**
 * Writes `yoda-check` for one run (a temporary folder the executor puts first on the agent's PATH) and its checks as
 * JSON beside it (security review L1: no text substitution into the source). Null when the repository shows no checks.
 * `log` is where each check the agent ran is recorded. The cleanup ends what is still running, then removes the tool.
 */
export async function installCheckTool(
  baked: Baked[],
  o: { log: string; timeoutMs: number; where: 'container' | 'host'; engine?: string | null; runKey?: string },
): Promise<CheckTool | null> {
  // (1.99.0: `run` alone too: an agent task's sandboxed tool tags, tool-sandbox.ts.)
  if (!baked.length) return null
  // The run's marker (security review M2): held by the runner for the cleanup; the tool puts it on each step's keeper.
  const mark = randomBytes(16).toString('hex')
  const bin = await mkdtemp(join(tmpdir(), 'yoda-runner-check-'))
  const tool = join(bin, 'yoda-check.mjs')
  // B1: each .env file the agent's own commands could see in the sandbox gets a masked copy, mounted over it.
  const run = baked.find((b) => b.name === 'run')
  if (run) {
    const masks: Record<string, string> = {}
    for (const dir of run.envScan ?? []) {
      const found = envFilesUnder(dir)
      for (const real of found ?? []) {
        const to = maskedCopyPath(join(bin, 'env'), real)
        try {
          writeMaskedCopy(real, to)
          masks[real] = to
        } catch {
          // Not readable as a plain file: the tool mounts an empty one over it.
        }
      }
    }
    run.envMasks = masks
  }
  await writeFile(join(bin, 'yoda-check.json'), JSON.stringify({ checks: baked, log: o.log, timeoutMs: o.timeoutMs, mark }), { mode: 0o400 })
  await writeFile(tool, checkToolSource(), { mode: 0o500 })
  // Not executable: only `yoda-check` (the runner's node) starts it.
  await writeFile(join(bin, 'yoda-check-keeper.mjs'), CHECK_KEEPER_SOURCE, { mode: 0o400 })
  await writeFile(join(bin, 'yoda-check'), `#!/bin/sh\nexec ${sh(process.execPath)} ${sh(tool)} "$@"\n`, { mode: 0o500 })
  await chmod(join(bin, 'yoda-check'), 0o500)
  return {
    bin,
    names: baked.flatMap((b) => (b.name === 'run' ? [] : [b.name])),
    run: baked.some((b) => b.name === 'run'),
    where: o.where,
    log: o.log,
    cleanup: async () => {
      await stopAgentChecks({ engine: o.where === 'container' && o.runKey ? (o.engine ?? null) : null, runKey: o.runKey ?? '', mark, env: baked[0]?.env }).catch(() => undefined)
      await rm(bin, { recursive: true, force: true })
    },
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
  const last = new Map<string, { exit: number; seconds: number; why?: string }>()
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as { name?: unknown; exit?: unknown; seconds?: unknown; why?: unknown }
      if (typeof r.name === 'string' && typeof r.exit === 'number') last.set(r.name, { exit: r.exit, seconds: typeof r.seconds === 'number' ? r.seconds : 0, ...(typeof r.why === 'string' ? { why: r.why.slice(0, 600) } : {}) })
    } catch {
      /* not a line of ours */
    }
  }
  if (!last.size) return null
  const runs = [...last].map(([name, r]) => `- ${name}: ${r.exit === 0 ? 'ผ่าน / pass' : `ไม่ผ่าน / fail (exit ${r.exit})`} (${r.seconds}s)${r.why ? `: ${r.why}` : ''}`)
  return ['การตรวจที่ agent รันเองใน sandbox ของ runner (ครั้งล่าสุดของแต่ละอย่าง) / Checks the agent ran in the runner\'s sandbox (the last run of each):', ...runs].join('\n')
}
