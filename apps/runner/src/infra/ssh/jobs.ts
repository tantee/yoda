import { generateKeyPairSync } from 'node:crypto'
import {
  FACT_SETS_BECOME,
  OPS_USER,
  b64Decode,
  diskSystemOnly,
  ed25519OpenSshPrivateKey,
  ed25519PublicLine,
  openSeal,
  parsePublicKeyLine,
  publicKeyFingerprint,
  runnerKeyFingerprint,
  scrubFacts,
  sealAad,
  sealTo,
  sha256Fingerprint,
  targetAllowed,
  type BundleHost,
  type FactSet,
  type FactSetResult,
  type HostFactResult,
  type ReportSshJobInput,
  type SealRecipient,
  type SealedValue,
  type SshJob,
} from '@yoda/shared'
import { AgentError } from './agent.js'
import { classifyFailure, openHost, probeAuthMethods, scanHostKeys, shQuote, type HostSession, type SshTools } from './exec.js'
import { DISK_EXEC_TIMEOUT_MS, diskScript, parseDisk } from './disk.js'
import { PARSERS, SCRIPTS } from './facts.js'
import type { GenerationStore } from './generations.js'
import { loadOrCreateRunnerKey, type RunnerKey } from './keys.js'
import type { CoreClient } from '../../core.js'
import { runOpsJob, type OpsDeps } from './ops.js'
import { runBootstrap } from './bootstrap.js'
import { runRemoveOps } from './remove-ops.js'
import { checkedAddress, type Resolve } from './resolve.js'

/**
 * Runs one SSH job on this infra runner (§5, §6): no model here. Values are opened from their seals in memory for the
 * job only and dropped afterwards; every byte that leaves is masked (the exact values, then the secret patterns).
 */

export type SshJobDeps = {
  key: RunnerKey
  tools: SshTools
  /** Re-check of #280, A9: how a server name is resolved (the system resolver; tests pass their own). */
  resolve?: Resolve
  /** Which resolved addresses Add server refuses (loopback, link-local, unspecified); the sshd tests on 127.0.0.1 allow it. */
  addressRefused?: (ip: string) => boolean
  parallel: number
  log: (l: string) => void
  /** The other runner keys of the site this runner may seal to (besides its own): the peers file, kept up to date. */
  peers?: readonly string[]
  /** 1.116.0: the peers file (`infra-ssh-<instance>.peers.json`); the infra loop runs the peer invite with it. */
  peersFile?: string
  /** Asked before each host of a run: does the job still stand (a revoke or a cancel stops the rest). */
  stillActive?: () => Promise<boolean>
  /** The highest generation of each credential opened here; an older seal is refused (re-review 2, P2). */
  generations?: GenerationStore
  /** Phase 3: where each ops job's full masked log is kept for 30 days (0700 folder, 0600 files). */
  opsLogDir?: string
  /** 1.127.0: this runner's own switch for looking sessions (`infra.look`); absent is off. */
  look?: { mode: 'off' | 'readers' | 'commands'; servers: readonly string[] }
  /** Phase 3: Proxmox for `vm.snapshot` (`infra.proxmoxSnapshot`, the runner's own token; core never has it). */
  proxmox?: ProxmoxClient
  /** 1.124.0: an update waits for this runner to be free: no further job is taken. */
  pause?: () => boolean
}

/** A Proxmox API call with the runner's own token (`vm.snapshot`). */
export type ProxmoxClient = (method: 'GET' | 'POST', path: string, form?: Record<string, string>) => Promise<unknown>

/** A seal older than one this runner has already opened for the same credential, or another value under the same generation. */
export class OlderGeneration extends Error {
  override name = 'OlderGeneration'
}

/** SHA-256 of the opened value (its parsed form, so a re-seal of the same value gives the same digest). */
async function valueDigest(v: SealedValue): Promise<string> {
  return sha256Fingerprint(new TextEncoder().encode(JSON.stringify(v)))
}

/** Opens a seal made for this runner's key, bound to the credential, its kind and its generation. */
export async function open(deps: SshJobDeps, c: { id: string; kind: SealedValue['kind']; generation: number; blob: string }): Promise<SealedValue> {
  const seen = deps.generations?.seen(c.id) ?? { generation: 0, digest: null }
  if (c.generation < seen.generation) {
    deps.log(`yoda-runner: ssh refused credential ${c.id} generation ${c.generation}: this runner already used generation ${seen.generation}`)
    throw new OlderGeneration('older generation')
  }
  const value = await openSeal(c.blob, deps.key.privateKey, deps.key.publicKey, sealAad(c.id, c.kind, deps.key.fingerprint, c.generation))
  // Review of #233, M1: a vault credential never carries Add server's one-time fields; one that does is refused.
  if (value.kind !== 'ssh_key' && (value.expiresAt !== undefined || value.bootstrap !== undefined)) {
    deps.log(`yoda-runner: ssh refused credential ${c.id}: it carries one-time (Add server) fields`)
    throw new Error('one-time value in a credential')
  }
  if (deps.generations) {
    const digest = await valueDigest(value)
    // Re-review 3, Q1: core names the generation the browser seals with, so a kept older value could share a number
    // with the newer one; under the same generation only the value already used here is accepted.
    if (c.generation === seen.generation && seen.digest !== null && seen.digest !== digest) {
      deps.log(`yoda-runner: ssh refused credential ${c.id} generation ${c.generation}: another value than the one this runner used under that generation`)
      throw new OlderGeneration('another value under the same generation')
    }
    deps.generations.record(c.id, c.generation, digest)
  }
  return value
}

/**
 * The recipients core named, checked here (security review of #205, B2): each fingerprint must be the hash of its
 * public key, and each key must be this runner's own or one listed in `infra.sshPeers`. Core (or whoever controls it)
 * cannot slip in a key of its own and have a credential sealed to it. Returns the problem, or null.
 */
export async function untrustedRecipient(deps: Pick<SshJobDeps, 'key' | 'peers'>, recipients: readonly SealRecipient[]): Promise<string | null> {
  for (const r of recipients) {
    let fp: string
    try {
      fp = await runnerKeyFingerprint(r.publicKey)
    } catch {
      return 'recipient key unreadable'
    }
    if (fp !== r.fingerprint) return 'recipient fingerprint does not match its key'
    if (fp !== deps.key.fingerprint && !(deps.peers ?? []).includes(fp)) return `recipient ${fp} is not in infra.sshPeers`
  }
  return null
}

/** A short cause for core: never the command, the address or the raw output. */
export const reason = (e: unknown) => (e instanceof AgentError ? e.message : e instanceof Error && /^[a-z ]{3,60}$/i.test(e.message) ? e.message : 'failed')

export async function inBatches<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))))
  return out
}

/** The command for a fact set: as the login, or under sudo for the sets that read as root. */
export function factCommand(set: FactSet, sudoMode: BundleHost['sudoMode'], hasSudoPassword: boolean): { command: string; withPassword: boolean } | null {
  const script = `LC_ALL=C; export LC_ALL; ${set === 'disk' ? diskScript() : SCRIPTS[set]}`
  const plain = `/bin/sh -c ${shQuote(script)}`
  if (!FACT_SETS_BECOME.includes(set) || sudoMode === 'root') return { command: plain, withPassword: false }
  if (sudoMode === 'nopasswd') return { command: `sudo -n /bin/sh -c ${shQuote(script)}`, withPassword: false }
  if (sudoMode === 'password' && hasSudoPassword) return { command: `sudo -S -p '' /bin/sh -c ${shQuote(script)}`, withPassword: true }
  // No way to become root: the set still runs, and reads what the login may.
  return { command: plain, withPassword: false }
}

/** An address ssh and ssh-keyscan take as a host only: no whitespace or control characters, no option-like `-`. */
export const addressOk = (address: string) => /^[A-Za-z0-9.:_[\]%-]{1,253}$/.test(address) && !address.startsWith('-')

/**
 * What core sent for a host, checked here before anything is opened (re-review 2, P3): the algorithm and key go into
 * the per-run `known_hosts` and `HostKeyAlgorithms`, so they must be one plain token each, the key strict base64 whose
 * blob names that same algorithm, and the address a plain host. Returns the problem, or null.
 */
export function bundleHostProblem(h: Pick<BundleHost, 'address' | 'port' | 'hostKey'>): string | null {
  if (!addressOk(h.address)) return 'the address is not a plain host name or IP address'
  if (!Number.isInteger(h.port) || h.port < 1 || h.port > 65535) return 'the port is out of range'
  const { algorithm, key } = h.hostKey
  if (!/^[a-z0-9@.-]{3,60}$/.test(algorithm)) return 'the pinned key algorithm is malformed'
  if (key.length > 4000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(key) || key.length % 4 !== 0) return 'the pinned key is not base64'
  let blob: Uint8Array
  try {
    blob = b64Decode(key)
  } catch {
    return 'the pinned key is not base64'
  }
  // An SSH public key blob starts with its type as a length-prefixed string.
  if (blob.length < 4) return 'the pinned key is malformed'
  const n = ((blob[0]! << 24) | (blob[1]! << 16) | (blob[2]! << 8) | blob[3]!) >>> 0
  if (n < 3 || n > 60 || blob.length < 4 + n) return 'the pinned key is malformed'
  if (new TextDecoder().decode(blob.subarray(4, 4 + n)) !== algorithm) return 'the pinned key is not of its stated algorithm'
  return null
}

/** A host this runner logged in to for a job: the session, the values opened (to mask), the sudo password if any. */
export type Connected = { session: HostSession; secrets: string[]; sudoPassword: string | null }

/**
 * Opens what one host of a job needs, with every phase 1 check: the bundle's shape (P3), the seals opened for this
 * runner's key and generation (P2), a password only for a host and key it was sealed for (N1), a sudo password only
 * when authorized for the host (P4), the pinned host key, and a first command that proves the login and the pin.
 * The caller closes the session (and drops `secrets`) when done.
 */
export async function connectHost(deps: SshJobDeps, h: BundleHost, lifetimeSeconds: number): Promise<{ ok: true; c: Connected } | { ok: false; outcome: HostFactResult['outcome']; error?: string }> {
  const problem = bundleHostProblem(h)
  if (problem) {
    deps.log(`yoda-runner: ssh refused host ${h.assetId}: ${problem}`)
    return { ok: false, outcome: 'host_key_unconfirmed', error: problem }
  }
  let login: SealedValue
  let sudo: SealedValue | null = null
  try {
    login = await open(deps, h.login)
    if (h.sudo) sudo = await open(deps, h.sudo)
  } catch (e) {
    const error = e instanceof OlderGeneration ? 'an older or different copy of the credential than this runner has used' : 'cannot open the sealed credential on this runner'
    return { ok: false, outcome: 'no_login', error }
  }
  // Re-review N1: a password goes only to a host it was sealed for. The list is inside the seal (core cannot change
  // it); the target is what this runner connects to: the address, port and user it logs in with, and the host key
  // ssh will insist on (StrictHostKeyChecking with only this key in known_hosts).
  const target = { address: h.address, port: h.port, user: h.login.loginUser ?? '', hostKey: await hostKeyFingerprint(h) }
  if (login.kind === 'password' && !targetAllowed(login.targets, target)) {
    deps.log(`yoda-runner: ssh refused the password for ${h.address}:${h.port}: not sealed for this host and key`)
    return { ok: false, outcome: 'host_not_authorized', error: 'the password was not sealed for this host and key' }
  }
  if (sudo?.kind === 'sudo' && !targetAllowed(sudo.targets, target)) sudo = null
  if (login.kind === 'sudo' || (sudo && sudo.kind !== 'sudo')) return { ok: false, outcome: 'no_login', error: 'the sealed credential is of another kind' }
  const value = login.kind === 'ssh_key' ? login.privateKey : login.password
  const secrets = [value]
  const sudoPassword = sudo?.kind === 'sudo' ? sudo.password : null
  if (sudoPassword) secrets.push(sudoPassword)
  let session: HostSession | null = null
  try {
    session = await openHost(h, login.kind === 'ssh_key' ? { privateKey: login.privateKey } : { password: value }, { tools: deps.tools, lifetimeSeconds })
    // A first command proves the login and the pin before anything else runs.
    const hello = await session.exec('/bin/sh -c true', { timeoutMs: 30_000 })
    if (hello.code !== 0) {
      const why = classifyFailure(hello)
      await session.close().catch(() => undefined)
      return { ok: false, outcome: why === 'failed' ? 'failed' : why, error: why === 'failed' ? `exit ${hello.code}` : undefined }
    }
    return { ok: true, c: { session, secrets, sudoPassword } }
  } catch (e) {
    await session?.close().catch(() => undefined)
    return { ok: false, outcome: 'failed', error: reason(e) }
  }
}

const LOGIN_NAME_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i

/** The only `authorized_keys` line is the site key, with `restrict` and a plain `from=` list (Add server's own check). */
export function restrictedLine(text: string, publicKey: string | null): boolean {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  if (lines.length !== 1 || !publicKey) return false
  const [type, blob] = publicKey.trim().split(/\s+/)
  const m = /^restrict,from="([0-9A-Fa-f.:/,]+)" (\S+) (\S+)( .*)?$/.exec(lines[0]!)
  return !!m && m[2] === type && m[3] === blob
}

/** 1.120.0, Add server: the login is `yoda-ops`, sudo works as set, and its keys are only the restricted site key. */
async function selfCheck(session: HostSession, h: BundleHost): Promise<NonNullable<HostFactResult['selfCheck']>> {
  const who = await session.exec('id -un', { timeoutMs: 30_000 })
  const keys = await session.exec('cat "$HOME/.ssh/authorized_keys"', { timeoutMs: 30_000 })
  const sudo = h.sudoMode === 'nopasswd' ? (await session.exec('sudo -n /bin/sh -c true', { timeoutMs: 30_000 })).code === 0 : null
  return { account: who.code === 0 && who.stdout.trim() === OPS_USER, sudo, restricted: keys.code === 0 && restrictedLine(keys.stdout, h.login.publicKey) }
}

async function hostRun(deps: SshJobDeps, h: BundleHost, sets: FactSet[] | null, check = false): Promise<HostFactResult> {
  const started = Date.now()
  let conn: Connected | null = null
  try {
    const opened = await connectHost(deps, h, 600)
    if (!opened.ok) return { assetId: h.assetId, outcome: opened.outcome, sets: [], error: opened.error, durationMs: Date.now() - started }
    conn = opened.c
    const { session, secrets, sudoPassword } = conn
    if (!sets) return { assetId: h.assetId, outcome: 'ok', sets: [], durationMs: Date.now() - started }
    const results: FactSetResult[] = []
    for (const set of sets) {
      const cmd = factCommand(set, h.sudoMode, !!sudoPassword)!
      const r = await session.exec(cmd.command, { stdin: cmd.withPassword && sudoPassword ? `${sudoPassword}\n` : undefined, ...(set === 'disk' ? { timeoutMs: DISK_EXEC_TIMEOUT_MS } : {}) })
      if (r.code === 255 && classifyFailure(r) !== 'failed') {
        results.push({ set, ok: false, error: classifyFailure(r) })
        continue
      }
      if (!r.stdout.includes('@@end@@')) {
        results.push({ set, ok: false, error: r.timedOut ? 'timed out' : /sudo/.test(r.stderr) ? 'sudo refused' : `exit ${r.code}` })
        continue
      }
      try {
        const { clean } = scrubFacts(set === 'disk' ? diskSystemOnly(parseDisk(r.stdout)) : PARSERS[set](r.stdout), secrets)
        results.push({ set, ok: true, facts: clean })
      } catch {
        results.push({ set, ok: false, error: 'could not read the output' })
      }
    }
    const ok = results.filter((x) => x.ok).length
    const checked = check ? { selfCheck: await selfCheck(session, h).catch(() => ({ account: false, sudo: null, restricted: false })) } : {}
    return { assetId: h.assetId, outcome: ok === results.length ? 'ok' : ok ? 'partial' : 'failed', sets: results, durationMs: Date.now() - started, ...checked }
  } catch (e) {
    return { assetId: h.assetId, outcome: 'failed', sets: [], error: reason(e), durationMs: Date.now() - started }
  } finally {
    await conn?.session.close().catch(() => undefined)
    if (conn) conn.secrets.length = 0
  }
}

/** The fingerprint of the pinned key this runner will accept, computed here (not taken from core). */
async function hostKeyFingerprint(h: BundleHost): Promise<string> {
  try {
    return await sha256Fingerprint(b64Decode(h.hostKey.key))
  } catch {
    return ''
  }
}

/** When the pin no longer matches: what the host presents now (its preferred key's fingerprint), for the alert. */
export async function seenFingerprint(h: BundleHost, tools: SshTools): Promise<string | undefined> {
  const { keys } = await scanHostKeys(h.address, h.port, tools).catch(() => ({ keys: [] }))
  return (keys.find((k) => k.algorithm === h.hostKey.algorithm) ?? keys[0])?.fingerprint
}

/** Runs a claimed job and returns what to report (the caller sends it once). */
export async function runSshJob(deps: SshJobDeps, job: SshJob): Promise<ReportSshJobInput> {
  switch (job.kind) {
    case 'generate_key': {
      const bad = await untrustedRecipient(deps, job.recipients)
      if (bad) {
        deps.log(`yoda-runner: ssh generate_key refused: ${bad}`)
        return { jobId: job.id, kind: 'generate_key', ok: false, error: bad }
      }
      // ed25519, made here; the private half exists only in this function until it is sealed.
      const { privateKey } = generateKeyPairSync('ed25519')
      const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
      const seed = Buffer.from(jwk.d, 'base64url')
      const pub = Buffer.from(jwk.x, 'base64url')
      const pem = ed25519OpenSshPrivateKey(seed, pub, job.comment)
      seed.fill(0)
      try {
        const seals = await Promise.all(
          job.recipients.map(async (r) => ({ fingerprint: r.fingerprint, blob: await sealTo(r.publicKey, { kind: 'ssh_key', privateKey: pem }, sealAad(job.credentialId, 'ssh_key', r.fingerprint, job.generation)) })),
        )
        const publicKey = ed25519PublicLine(pub, job.comment)
        // Re-review of #233, R2: remember the keys made here; Add server installs only those. The fingerprint is
        // logged so a person can compare it with what the page shows.
        const fp = await publicKeyFingerprint(parsePublicKeyLine(publicKey)!)
        deps.generations?.recordMade(job.credentialId, job.generation, fp)
        deps.log(`yoda-runner: ssh made key ${job.credentialId} (generation ${job.generation}): ${fp}`)
        return { jobId: job.id, kind: 'generate_key', ok: true, publicKey, seals }
      } catch (e) {
        return { jobId: job.id, kind: 'generate_key', ok: false, error: reason(e) }
      }
    }
    case 'scan_host_key': {
      const hosts = await inBatches(job.hosts, deps.parallel, async (h) => {
        if (!addressOk(h.address)) return { assetId: h.assetId, keys: [], error: 'the address is not a plain host name or IP address' }
        // Re-check of #280, A9: a scan goes only to an address checked here. 1.121.1: core marks every scan
        // (`checkAddress`), so one without an account name is checked too; an older job is checked when it names one.
        let targets = [h.address]
        if (h.checkAddress || h.probeUser) {
          const c = await checkedAddress(h.address, deps.resolve, deps.addressRefused)
          if (!c.ok) {
            deps.log(`yoda-runner: ssh scan of ${h.assetId} refused: ${c.detail}`)
            return { assetId: h.assetId, keys: [], error: c.reason }
          }
          targets = c.ips
        }
        // 1.121.1: the next checked address when one gives no key (no second lookup).
        let target = targets[0]!
        let scanned = await scanHostKeys(target, h.port, deps.tools)
        for (const next of targets.slice(1)) {
          if (scanned.keys.length) break
          target = next
          scanned = await scanHostKeys(target, h.port, deps.tools)
        }
        // 1.120.0: which login methods the server offers the account (no credential is sent).
        if (!h.probeUser || !LOGIN_NAME_RE.test(h.probeUser) || !scanned.keys.length) return { assetId: h.assetId, ...scanned }
        const authMethods = await probeAuthMethods(target, h.port, h.probeUser, scanned.keys, deps.tools).catch(() => null)
        return { assetId: h.assetId, ...scanned, ...(authMethods ? { authMethods } : {}) }
      })
      return { jobId: job.id, kind: 'scan_host_key', ok: true, hosts }
    }
    case 'facts':
    case 'test_login': {
      let stopped = false
      const hosts = await inBatches(job.hosts, deps.parallel, async (h): Promise<HostFactResult> => {
        // A revoked credential or a cancelled job stops the hosts not started yet (L7).
        if (stopped || (deps.stillActive && !(await deps.stillActive().catch(() => false)))) {
          stopped = true
          return { assetId: h.assetId, outcome: 'skipped', sets: [], error: 'job cancelled' }
        }
        const r = await hostRun(deps, h, job.kind === 'facts' ? job.sets : null, job.kind === 'facts' && job.selfCheck === true)
        if (r.outcome === 'host_key_changed') r.seenFingerprint = await seenFingerprint(h, deps.tools)
        return r
      })
      const skipped: HostFactResult[] = job.skipped.map((s) => ({ assetId: s.assetId, outcome: s.outcome, sets: [] }))
      return { jobId: job.id, kind: job.kind, ok: true, hosts: [...hosts, ...skipped] } as ReportSshJobInput
    }
    case 'bootstrap':
      // 1.115.0, Add server: one use of an existing account's password to make yoda-ops.
      return runBootstrap(deps, job)
    case 'remove_ops':
      // 1.120.0: a retired or deleted server: take yoda-ops and its key off it.
      return runRemoveOps(deps, job)
    case 'ops_check':
    case 'ops_run':
      // Phase 2: a plan's dry run or one batch (rendered from the step catalogue here).
      return runOpsJob(deps as OpsDeps, job)
    case 'reseal': {
      const bad = await untrustedRecipient(deps, job.recipients)
      if (bad) {
        deps.log(`yoda-runner: ssh reseal refused: ${bad}`)
        return { jobId: job.id, kind: 'reseal', ok: false, error: bad, credentials: [] }
      }
      const credentials: { id: string; seals: { fingerprint: string; blob: string }[] }[] = []
      for (const c of job.credentials) {
        let value: SealedValue
        try {
          value = await open(deps, c)
        } catch {
          continue
        }
        const seals = await Promise.all(job.recipients.map(async (r) => ({ fingerprint: r.fingerprint, blob: await sealTo(r.publicKey, value, sealAad(c.id, c.kind, r.fingerprint, c.generation)) })))
        credentials.push({ id: c.id, seals })
      }
      return { jobId: job.id, kind: 'reseal', ok: credentials.length > 0, credentials, ...(credentials.length ? {} : { error: 'could not open any credential' }) }
    }
  }
}

/**
 * Asks core for this runner's next SSH job and runs it, until there is none (at most `max` per tick). Each job is
 * reported once; a job that throws is reported as failed with a short cause, never the raw error.
 */
export async function sshOnce(core: Pick<CoreClient, 'infraSshClaim' | 'reportInfraSshJob' | 'infraSshJobActive'> & Partial<Pick<CoreClient, 'infraSshOpsProgress'>>, deps: SshJobDeps, max = 5): Promise<number> {
  let done = 0
  while (done < max && !deps.pause?.()) {
    const { job } = await core.infraSshClaim()
    if (!job) break
    const hostCount = 'hosts' in job ? job.hosts.length : 'credentials' in job ? job.credentials.length : 1
    deps.log(`yoda-runner: ssh job ${job.kind} (${hostCount}) started`)
    let report: ReportSshJobInput
    try {
      const progress = core.infraSshOpsProgress ? (i: Parameters<NonNullable<OpsDeps['progress']>>[0]) => core.infraSshOpsProgress!(i) : undefined
      report = await runSshJob({ ...deps, stillActive: async () => (await core.infraSshJobActive(job.id)).active, progress } as OpsDeps, job)
    } catch (e) {
      report = { jobId: job.id, kind: job.kind, ok: false, error: reason(e) } as ReportSshJobInput
    }
    done++
    // A report core refuses (the job was cancelled and core is older, or core is away) is logged and the loop goes
    // on: the job is not retried here (re-review N5).
    try {
      const { status } = await core.reportInfraSshJob(report)
      deps.log(`yoda-runner: ssh job ${job.kind}: ${status}`)
    } catch (e) {
      deps.log(`yoda-runner: ssh job ${job.kind}: report not accepted (${reason(e)})`)
    }
  }
  return done
}

/** Loads (or makes) this runner's sealing key and registers its public half with core; logs the fingerprint to confirm. */
export async function sshSetup(
  core: Pick<CoreClient, 'infraSshRegisterKey'>,
  keyFile: string,
  log: (l: string) => void,
): Promise<RunnerKey> {
  const { key, created } = await loadOrCreateRunnerKey(keyFile)
  const r = await core.infraSshRegisterKey({ publicKey: key.publicKey })
  log(
    `yoda-runner: ssh sealing key ${created ? 'made' : 'loaded'} (${keyFile}); fingerprint ${key.fingerprint}` +
      (r.status === 'confirmed' ? ' (confirmed)' : ' — an admin confirms this fingerprint and the site in Yoda (Infra → Vault) before any credential is sealed to it'),
  )
  return key
}
