import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { olderVersion } from '@yoda/shared'
import type { Fetch } from './api.js'
import { INFRA_COMMAND, INFRA_DIR, INSTALL_ONE_LINER, readUpdateConfig, updateConfigPath } from './infra-place.js'

/**
 * `yoda-runner upgrade`: the same verified upgrade as rerunning install-runner.sh, from the runner. It downloads the
 * release's SHA256SUMS and SHA256SUMS.minisig, checks the signature with the release key (and that it was signed for
 * that version), then install-runner.sh against its checksum there, and runs it with `--upgrade`: that checks the
 * runner bundle's signature and checksum again, that it starts with this Node.js, replaces it, and restarts the
 * background service when one is installed. It never asks a setup question.
 *
 * 1.124.0: every runner of the machine. The infra runner in /opt/yoda-runner has its own version: one that is behind is
 * upgraded too, even when this runner is the latest (it updates itself), by its own updater, or by the installer when it
 * was installed before there was one; sudo asks for its password. It ends with one line per runner, and a runner left
 * behind is an error.
 *
 * Its installer runs as root in part, so its text never touches the disk (`installerCommand`), and the infra runner's
 * releases come from the mirror root keeps or one typed here, never from the one in this user's own files.
 */

/** The release signing public key: the same as install-runner.sh's and install.sh's (keys/yoda-release.pub). */
export const RELEASE_PUBKEY = 'RWSErktAr/A+x5Gvgr0x29wiu41FmYEVlJYoXyB6oJk4kvwQLOZs9O9j'
export const DEFAULT_BASE_URL = 'https://github.com/tantee/yoda/releases/download/v{version}/'
export const LATEST_URL = 'https://github.com/tantee/yoda/releases/latest'
export const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/
/** The one-line upgrade the portal shows. */
export const UPGRADE_COMMAND = 'yoda-runner upgrade'

export const UPGRADE_USAGE = 'usage: yoda-runner upgrade [--version X.Y.Z] [--base-url URL] [--allow-test-hooks]'

/** `allowTestHooks`: a test machine; YODA_RELEASE_PUBKEY and YODA_RELEASE_BASE_URL from the environment count only then. */
/**
 * `unattended` (auto-update.ts): install-runner.sh replaces the runner only; it restarts no service (the caller is the
 * service, and restarts by exiting) and leaves the infra runner's system service alone.
 */
export type UpgradeOptions = { version?: string; baseUrl?: string; allowTestHooks?: boolean; unattended?: boolean }
export type UpgradeDeps = {
  env: NodeJS.ProcessEnv
  say: (line: string) => void
  fetch?: Fetch
  /** The running runner's version. */
  current: string
  /** The running runner file (default: process.argv[1], resolved). */
  script?: string
  home?: string
  latestUrl?: string
  /** Runs install-runner.sh, given as its checked text (default: sh, with the terminal attached); returns its exit code. */
  runInstaller?: (script: string, args: string[], env: NodeJS.ProcessEnv) => number | Promise<number>
  /** The infra runner of this machine, and running its own updater (tests replace them). */
  infra?: () => InfraHere | null
  runInfraUpdate?: () => number | Promise<number>
}

export class UpgradeError extends Error {
  override name = 'UpgradeError'
}
/** A signature or checksum that does not match: never a passing problem. */
export class UntrustedRelease extends UpgradeError {}

/** Verifies a minisign signature (prehashed "ED", or legacy "Ed") and its trusted comment; returns the comment. */
export function verifyMinisign(pubkey: string, message: Buffer, signature: string): string {
  const fail = (m: string): never => {
    throw new UpgradeError(m)
  }
  const pk = Buffer.from(pubkey, 'base64')
  if (pk.length !== 42 || pk.subarray(0, 2).toString() !== 'Ed') fail('not a minisign public key')
  const lines = signature.split(/\r?\n/)
  if (lines.length < 4 || !lines[2]!.startsWith('trusted comment: ')) fail('not a minisign signature')
  const sig = Buffer.from(lines[1]!, 'base64')
  if (sig.length !== 74) fail('not a minisign signature')
  const alg = sig.subarray(0, 2).toString()
  if (alg !== 'Ed' && alg !== 'ED') fail('unknown signature algorithm')
  if (!sig.subarray(2, 10).equals(pk.subarray(2, 10))) fail('signed with another key')
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pk.subarray(10)]), format: 'der', type: 'spki' })
  const msg = alg === 'ED' ? createHash('blake2b512').update(message).digest() : message
  if (!verify(null, msg, key, sig.subarray(10))) fail('bad signature')
  const comment = lines[2]!.slice('trusted comment: '.length)
  const global = Buffer.from(lines[3]!, 'base64')
  if (global.length !== 64 || !verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), key, global)) fail('bad trusted comment signature')
  return comment
}

const SPLIT_SINCE = '1.124.0'
const line = (from: string, to: string) => (from === to ? `${to} (already installed)` : `${from} → ${to}`)

/** The infra runner of this machine (root's copy): its version, and whether it has its own updater. */
export type InfraHere = { version: string; updater: boolean; /** The mirror root keeps for it; none: GitHub. */ baseUrl?: string }
function thisInfra(): InfraHere | null {
  const mjs = join(INFRA_DIR, 'yoda-runner.mjs')
  if (!existsSync(mjs)) return null
  const r = spawnSync(join(INFRA_DIR, 'node', 'bin', 'node'), [mjs, 'version'], { encoding: 'utf8', timeout: 30_000 })
  const version = (r.stdout ?? '').trim()
  return { version: VERSION_RE.test(version) ? version : '0.0.0', updater: existsSync(updateConfigPath()), baseUrl: readUpdateConfig()?.baseUrl }
}
/** As root through sudo, which asks for its password on a terminal. */
const defaultInfraUpdate = () => {
  const cmd = [INFRA_COMMAND, 'update']
  const [bin, ...args] = process.getuid?.() === 0 ? cmd : ['sudo', ...(process.stdin.isTTY ? [] : ['-n']), ...cmd]
  const r = spawnSync(bin!, args, { stdio: 'inherit' })
  return r.error ? 127 : (r.status ?? 1)
}

/**
 * `sh` with a script's text and its arguments. A file in a temporary folder could be changed by another process of this user
 * between the check and the run, which ends in root's hands (review of #289, M1); so could a pipe, through /proc. The text is
 * cut into parts because Linux takes no argument over 128 KB.
 */
export function installerCommand(script: string, args: string[]): string[] {
  const parts = script.match(/[\s\S]{1,30000}/gu) ?? []
  return ['-c', 'n=$1; shift; s=; while [ "$n" -gt 0 ]; do s=$s$1; shift; n=$((n - 1)); done; eval "$s"', 'install-runner.sh', String(parts.length), ...parts, ...args]
}
const defaultRunInstaller = (script: string, args: string[], env: NodeJS.ProcessEnv) => {
  const r = spawnSync('sh', installerCommand(script, args), { stdio: 'inherit', env })
  return r.error ? 127 : (r.status ?? 1)
}

/** GET that follows redirects, but never from https to an address without it (as the installer's curl: review of #289, N8). */
async function get(f: Fetch, url: string, signal: AbortSignal): Promise<Response> {
  let at = url
  for (let i = 0; i < 10; i++) {
    const res = await f(at, { signal, redirect: 'manual' })
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!to) return res
    await res.body?.cancel()
    const next = new URL(to, at).href
    if (at.startsWith('https:') && !next.startsWith('https:')) throw new UpgradeError(`download failed: ${url} leads to an address without https: refused`)
    at = next
  }
  throw new UpgradeError(`download failed: ${url} (too many redirects)`)
}

/** Downloads `url` whole; more than `maxBytes`, or longer than `timeoutMs`, is an error. */
export async function download(f: Fetch, url: string, { maxBytes = 200 * 1024 * 1024, timeoutMs = 60_000 } = {}): Promise<Buffer> {
  try {
    const res = await get(f, url, AbortSignal.timeout(timeoutMs))
    if (!res.ok) throw new UpgradeError(`download failed: ${url} (HTTP ${res.status})`)
    const parts: Uint8Array[] = []
    let size = 0
    for await (const chunk of res.body ?? []) {
      size += chunk.length
      if (size > maxBytes) throw new UpgradeError(`download failed: ${url} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`)
      parts.push(chunk)
    }
    return Buffer.concat(parts)
  } catch (err) {
    if (err instanceof UpgradeError) throw err
    throw new UpgradeError(`download failed: ${url} (${err instanceof Error ? err.message : String(err)})`)
  }
}

/** The release directory of `version`: the mirror's, or GitHub's. */
export function releaseBase(baseUrl: string, version: string): string {
  const base = (baseUrl || DEFAULT_BASE_URL).replaceAll('{version}', version)
  return base.endsWith('/') ? base : `${base}/`
}

/**
 * The release's SHA256SUMS, with its signature checked against `pubkey` and for this very version. Returns a function that
 * downloads one of its files and checks it.
 */
export async function verifiedRelease(f: Fetch, base: string, version: string, pubkey: string): Promise<(name: string, maxBytes?: number) => Promise<Buffer>> {
  const MB = 1024 * 1024
  const sums = await download(f, `${base}SHA256SUMS`, { maxBytes: MB })
  const sig = (await download(f, `${base}SHA256SUMS.minisig`, { maxBytes: MB })).toString('utf8')
  let comment: string
  try {
    comment = verifyMinisign(pubkey, sums, sig)
  } catch (err) {
    throw new UntrustedRelease(`signature check FAILED for SHA256SUMS (${(err as Error).message}): nothing was changed`)
  }
  if (comment !== `yoda release ${version}`) throw new UntrustedRelease(`signature check FAILED: SHA256SUMS was not signed for release ${version} (${comment})`)
  const listed = sums
    .toString('utf8')
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
  return async (name, maxBytes) => {
    const want = listed.find(([, n]) => n === name || n === `*${name}`)?.[0]
    if (!want) throw new UpgradeError(`SHA256SUMS of ${version} lists no ${name}`)
    const body = await download(f, `${base}${name}`, { maxBytes, timeoutMs: 10 * 60_000 })
    if (createHash('sha256').update(body).digest('hex') !== want) throw new UntrustedRelease(`checksum mismatch for ${name}: nothing was changed`)
    return body
  }
}

/** Where install-runner.sh puts the runner. */
export const installDir = (home: string) => join(home, '.local', 'lib', 'yoda-runner')

/** Whether the running script is the one install-runner.sh installed (not the runner image or a checkout). */
export function isInstalledRunner(script: string, home: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p)
    } catch {
      return p
    }
  }
  return real(script) === real(join(installDir(home), 'yoda-runner.mjs'))
}

/** The mirror the runner was installed from (`--base-url`), or '' for the GitHub releases. */
export function storedBaseUrl(home: string): string {
  try {
    return readFileSync(join(installDir(home), 'release-base-url'), 'utf8').trim()
  } catch {
    return ''
  }
}

/** A mirror's optional `LATEST` file: beside its version folders (`https://mirror/yoda/{version}/` → `https://mirror/yoda/LATEST`). */
export function mirrorLatestUrl(baseUrl: string): string {
  const at = baseUrl.indexOf('{version}')
  if (at < 0) return `${baseUrl.replace(/\/*$/, '')}/LATEST`
  return `${baseUrl.slice(0, baseUrl.lastIndexOf('/', at) + 1)}LATEST`
}

/**
 * The latest release: GitHub's, or what the mirror's `LATEST` file names. Only a hint: the release's signature is
 * checked against this version before anything runs.
 */
export async function findLatest(f: Fetch, baseUrl: string, latestUrl: string = LATEST_URL): Promise<string> {
  if (!baseUrl) return latestVersion(f, latestUrl)
  const v = await download(f, mirrorLatestUrl(baseUrl)).then((b) => b.toString('utf8').trim().replace(/^v/, ''), () => '')
  if (!VERSION_RE.test(v)) throw new UpgradeError(`an internal mirror (${baseUrl}) has no "latest": pass --version <x.y.z> (or publish ${mirrorLatestUrl(baseUrl)})`)
  return v
}

async function latestVersion(f: Fetch, latestUrl: string): Promise<string> {
  let location = ''
  try {
    const res = await f(latestUrl, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(30_000) })
    location = res.headers.get('location') ?? ''
  } catch {
    // Reported below.
  }
  const v = location.replace(/^.*\/releases\/tag\//, '').replace(/^v/, '')
  if (!VERSION_RE.test(v)) throw new UpgradeError(`cannot find the latest release (${latestUrl}): pass --version <x.y.z>`)
  return v
}

/** `yoda-runner upgrade`: returns the exit code. */
export async function runUpgrade(opts: UpgradeOptions, deps: UpgradeDeps): Promise<number> {
  const { say, env } = deps
  const f = deps.fetch ?? fetch
  const home = deps.home ?? homedir()
  if (!isInstalledRunner(deps.script ?? process.argv[1] ?? '', home)) {
    say('yoda-runner: this runner was not installed by install-runner.sh, so it cannot upgrade itself: in the runner image, pull the new image; from a checkout, update the checkout')
    return 1
  }
  try {
    // Re-review of #233, R5 (as install-runner.sh's infra part, L6/L4): what decides the installer this runs, and so
    // what root may install, is not taken from the environment (a planted ~/.profile) unless this is a test machine.
    const fromEnv = [env.YODA_RELEASE_PUBKEY ? 'YODA_RELEASE_PUBKEY' : '', env.YODA_RELEASE_BASE_URL && opts.baseUrl === undefined ? 'YODA_RELEASE_BASE_URL' : ''].filter(Boolean)
    if (fromEnv.length && !opts.allowTestHooks) {
      throw new UpgradeError(`refusing ${fromEnv.join(' and ')} from your environment (unset them, pass --base-url for a mirror, or --allow-test-hooks on a test machine)`)
    }
    /** The mirror a person named now; only that one counts for the infra runner, beside its own (S1). */
    const typed = opts.baseUrl ?? env.YODA_RELEASE_BASE_URL ?? ''
    const baseUrl = typed || storedBaseUrl(home)
    if (opts.version !== undefined && !VERSION_RE.test(opts.version)) throw new UpgradeError(`not a release version: ${opts.version}`)
    const version = opts.version ?? (await findLatest(f, baseUrl, deps.latestUrl))
    // The updater of the running service replaces its own runner only; a person means every runner of the machine.
    const infra = opts.unattended ? null : (deps.infra ?? thisInfra)()
    const infraUrl = typed || infra?.baseUrl || ''
    let infraVersion = version
    if (infra && opts.version === undefined && infraUrl !== baseUrl) {
      if (!infra.updater) say('yoda-runner: the infra runner does not follow the mirror in your own files; if it should: yoda-runner upgrade --base-url <that address>')
      infraVersion = await findLatest(f, infraUrl, deps.latestUrl).catch((err: unknown) => {
        say(`yoda-runner: the infra runner's latest release: ${(err as Error).message}`)
        return version
      })
    }
    const wanted = (v: string, to = version) => (opts.version === undefined ? olderVersion(v, to) : v !== to)
    const tasks = opts.version !== undefined || deps.current !== version
    if (tasks && opts.version === undefined && olderVersion(version, deps.current)) {
      say(`yoda-runner: this runner (${deps.current}) is newer than the latest release (${version}); nothing to do (--version to install that one)`)
      if (!infra || !wanted(infra.version, infraVersion)) return 0
    } else if (!tasks && (!infra || !wanted(infra.version, infraVersion))) {
      say(`yoda-runner: ${version} is the latest release, and it is installed${infra ? ` (infra runner: ${infra.version})` : ''}`)
      return 0
    }
    const pubkey = env.YODA_RELEASE_PUBKEY || RELEASE_PUBKEY
    if (env.YODA_RELEASE_PUBKEY) say('yoda-runner: warning: YODA_RELEASE_PUBKEY replaces the embedded release key')
    /** Runs the checked installer of release `v` from the mirror `from`; `pass`: the mirror to name to it. */
    const install = async (v: string, from: string, pass: string, flags: string[]) => {
      const base = releaseBase(from, v)
      if (!base.startsWith('https://')) say(`yoda-runner: warning: ${base} is not https`)
      say(`yoda-runner: checking release ${v} (${base})`)
      const installer = (await (await verifiedRelease(f, base, v, pubkey))('install-runner.sh')).toString('utf8')
      // It checks the runner's signature and checksum again, and that it starts with this Node.js, before replacing it.
      return (deps.runInstaller ?? defaultRunInstaller)(
        installer,
        ['--upgrade', ...flags, ...(opts.unattended ? ['--unattended'] : []), '--version', v, ...(pass ? ['--base-url', pass] : []), ...(opts.allowTestHooks ? ['--allow-test-hooks'] : [])],
        env,
      )
    }

    // Releases before 1.124.0 know no --no-infra and --infra-only: their installer does what it can for both.
    const split = !!infra && !olderVersion(version, SPLIT_SINCE)
    const upgradeTasks = wanted(deps.current) || opts.version !== undefined
    let code = 0
    if (upgradeTasks) {
      code = await install(version, baseUrl, baseUrl, split ? ['--no-infra'] : [])
      if (code !== 0) say(`yoda-runner: the upgrade to ${version} failed (exit ${code}); the runner was left as it was unless it said otherwise`)
    }
    if (!infra) return code
    let infraCode = 0
    if (!olderVersion(infraVersion, SPLIT_SINCE) && wanted(infra.version, infraVersion)) {
      // Its own updater decides everything as root (where from, which key) and waits for a running job.
      if (infra.updater && opts.version === undefined && (!opts.baseUrl || opts.baseUrl === infra.baseUrl)) {
        say('yoda-runner: the infra runner has its own updater: sudo yoda-runner-infra update')
        infraCode = await (deps.runInfraUpdate ?? defaultInfraUpdate)()
      } else {
        infraCode = await install(infraVersion, infraUrl, typed, ['--infra-only']).catch((err: unknown) => {
          if (!(err instanceof UpgradeError)) throw err
          say(`yoda-runner: ${err.message}`)
          return 1
        })
      }
    }
    const after = (deps.infra ?? thisInfra)()?.version ?? infra.version
    say(`yoda-runner: task runner:  ${code === 0 ? line(deps.current, upgradeTasks ? version : deps.current) : `NOT upgraded (${deps.current}): see above, then: yoda-runner upgrade`}`)
    const behind = wanted(after, infraVersion)
    say(`yoda-runner: infra runner: ${behind ? `NOT upgraded (${after}, latest ${infraVersion}). On a terminal, from an admin account that runs no AI agent: ${infra.updater ? 'sudo yoda-runner-infra update' : INSTALL_ONE_LINER}` : line(infra.version, after)}`)
    return code || infraCode || (behind ? 1 : 0)
  } catch (err) {
    if (err instanceof UpgradeError) {
      say(`yoda-runner: ${err.message}`)
      return 1
    }
    throw err
  }
}
