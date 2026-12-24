import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { olderVersion } from '@yoda/shared'
import type { Fetch } from './api.js'

/**
 * `yoda-runner upgrade`: the same verified upgrade as rerunning install-runner.sh, from the runner. It downloads the
 * release's SHA256SUMS and SHA256SUMS.minisig, checks the signature with the release key (and that it was signed for
 * that version), then install-runner.sh against its checksum there, and runs it with `--upgrade`: that checks the
 * runner bundle's signature and checksum again, that it starts with this Node.js, replaces it, and restarts the
 * background service when one is installed. It never asks a setup question.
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
  /** Runs install-runner.sh (default: sh, with the terminal attached); returns its exit code. */
  runInstaller?: (script: string, args: string[], env: NodeJS.ProcessEnv) => number | Promise<number>
}

export class UpgradeError extends Error {
  override name = 'UpgradeError'
}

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

const defaultRunInstaller = (script: string, args: string[], env: NodeJS.ProcessEnv) => {
  const r = spawnSync('sh', [script, ...args], { stdio: 'inherit', env })
  return r.error ? 127 : (r.status ?? 1)
}

async function download(f: Fetch, url: string): Promise<Buffer> {
  let res: Response
  try {
    res = await f(url, { signal: AbortSignal.timeout(60_000) })
  } catch (err) {
    throw new UpgradeError(`download failed: ${url} (${err instanceof Error ? err.message : String(err)})`)
  }
  if (!res.ok) throw new UpgradeError(`download failed: ${url} (HTTP ${res.status})`)
  return Buffer.from(await res.arrayBuffer())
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
    const baseUrl = (opts.baseUrl ?? env.YODA_RELEASE_BASE_URL ?? '') || storedBaseUrl(home)
    const mirror = baseUrl !== ''
    if (opts.version !== undefined && !VERSION_RE.test(opts.version)) throw new UpgradeError(`not a release version: ${opts.version}`)
    let version = opts.version
    if (!version) {
      version = await findLatest(f, baseUrl, deps.latestUrl)
      if (version === deps.current) {
        say(`yoda-runner: ${version} is the latest release, and it is installed`)
        return 0
      }
      if (olderVersion(version, deps.current)) {
        say(`yoda-runner: this runner (${deps.current}) is newer than the latest release (${version}); nothing to do (--version to install that one)`)
        return 0
      }
    }
    let base = (mirror ? baseUrl : DEFAULT_BASE_URL).replaceAll('{version}', version)
    if (!base.endsWith('/')) base += '/'
    if (!base.startsWith('https://')) say(`yoda-runner: warning: ${base} is not https`)
    const pubkey = env.YODA_RELEASE_PUBKEY || RELEASE_PUBKEY
    if (env.YODA_RELEASE_PUBKEY) say('yoda-runner: warning: YODA_RELEASE_PUBKEY replaces the embedded release key')

    say(`yoda-runner: checking release ${version} (${base})`)
    const sums = await download(f, `${base}SHA256SUMS`)
    const sig = (await download(f, `${base}SHA256SUMS.minisig`)).toString('utf8')
    let comment: string
    try {
      comment = verifyMinisign(pubkey, sums, sig)
    } catch (err) {
      throw new UpgradeError(`signature check FAILED for SHA256SUMS (${(err as Error).message}): nothing was changed`)
    }
    if (comment !== `yoda release ${version}`) throw new UpgradeError(`signature check FAILED: SHA256SUMS was not signed for release ${version} (${comment})`)
    const want = sums
      .toString('utf8')
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .find(([, name]) => name === 'install-runner.sh' || name === '*install-runner.sh')?.[0]
    if (!want) throw new UpgradeError(`SHA256SUMS of ${version} lists no install-runner.sh`)
    const installer = await download(f, `${base}install-runner.sh`)
    if (createHash('sha256').update(installer).digest('hex') !== want) throw new UpgradeError('checksum mismatch for install-runner.sh: nothing was changed')

    const dir = mkdtempSync(join(tmpdir(), 'yoda-runner-upgrade-'))
    try {
      const path = join(dir, 'install-runner.sh')
      writeFileSync(path, installer, { mode: 0o600 })
      const args = ['--upgrade', ...(opts.unattended ? ['--unattended'] : []), '--version', version, ...(mirror ? ['--base-url', baseUrl] : []), ...(opts.allowTestHooks ? ['--allow-test-hooks'] : [])]
      // It checks the runner's signature and checksum again, and that it starts with this Node.js, before replacing it.
      const code = await (deps.runInstaller ?? defaultRunInstaller)(path, args, env)
      if (code !== 0) say(`yoda-runner: the upgrade to ${version} failed (exit ${code}); the runner was left as it was unless it said otherwise`)
      return code
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } catch (err) {
    if (err instanceof UpgradeError) {
      say(`yoda-runner: ${err.message}`)
      return 1
    }
    throw err
  }
}
