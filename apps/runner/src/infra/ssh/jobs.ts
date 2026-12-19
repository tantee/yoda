import { generateKeyPairSync } from 'node:crypto'
import {
  FACT_SETS_BECOME,
  ed25519OpenSshPrivateKey,
  ed25519PublicLine,
  openSeal,
  scrubFacts,
  sealAad,
  sealTo,
  type BundleHost,
  type FactSet,
  type FactSetResult,
  type HostFactResult,
  type ReportSshJobInput,
  type SealedValue,
  type SshJob,
} from '@yoda/shared'
import { AgentError } from './agent.js'
import { classifyFailure, openHost, scanHostKeys, shQuote, type HostSession, type SshTools } from './exec.js'
import { PARSERS, SCRIPTS } from './facts.js'
import { loadOrCreateRunnerKey, type RunnerKey } from './keys.js'
import type { CoreClient } from '../../core.js'

/**
 * Runs one SSH job on this infra runner (§5, §6): no model here. Values are opened from their seals in memory for the
 * job only and dropped afterwards; every byte that leaves is masked (the exact values, then the secret patterns).
 */

export type SshJobDeps = { key: RunnerKey; tools: SshTools; parallel: number; log: (l: string) => void }

/** Opens a seal made for this runner's key, bound to the credential and its kind. */
async function open(deps: SshJobDeps, c: { id: string; kind: SealedValue['kind']; blob: string }): Promise<SealedValue> {
  return openSeal(c.blob, deps.key.privateKey, deps.key.publicKey, sealAad(c.id, c.kind, deps.key.fingerprint))
}

/** A short cause for core: never the command, the address or the raw output. */
const reason = (e: unknown) => (e instanceof AgentError ? e.message : e instanceof Error && /^[a-z ]{3,60}$/i.test(e.message) ? e.message : 'failed')

async function inBatches<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))))
  return out
}

/** The command for a fact set: as the login, or under sudo for the sets that read as root. */
export function factCommand(set: FactSet, sudoMode: BundleHost['sudoMode'], hasSudoPassword: boolean): { command: string; withPassword: boolean } | null {
  const script = `LC_ALL=C; export LC_ALL; ${SCRIPTS[set]}`
  const plain = `/bin/sh -c ${shQuote(script)}`
  if (!FACT_SETS_BECOME.includes(set) || sudoMode === 'root') return { command: plain, withPassword: false }
  if (sudoMode === 'nopasswd') return { command: `sudo -n /bin/sh -c ${shQuote(script)}`, withPassword: false }
  if (sudoMode === 'password' && hasSudoPassword) return { command: `sudo -S -p '' /bin/sh -c ${shQuote(script)}`, withPassword: true }
  // No way to become root: the set still runs, and reads what the login may.
  return { command: plain, withPassword: false }
}

/** One host of a fact run or a login check. */
async function hostRun(deps: SshJobDeps, h: BundleHost, sets: FactSet[] | null): Promise<HostFactResult> {
  const started = Date.now()
  const secrets: string[] = []
  let session: HostSession | null = null
  try {
    let login: SealedValue
    let sudo: SealedValue | null = null
    try {
      login = await open(deps, h.login)
      if (h.sudo) sudo = await open(deps, h.sudo)
    } catch {
      return { assetId: h.assetId, outcome: 'no_login', sets: [], error: 'cannot open the sealed credential on this runner' }
    }
    const value = login.kind === 'ssh_key' ? login.privateKey : login.kind === 'password' ? login.password : ''
    secrets.push(value)
    if (sudo?.kind === 'sudo') secrets.push(sudo.password)
    session = await openHost(h, login.kind === 'ssh_key' ? { privateKey: login.privateKey } : { password: value }, { tools: deps.tools, lifetimeSeconds: 600 })
    // A first command proves the login and the pin before any fact is read.
    const hello = await session.exec('/bin/sh -c true', { timeoutMs: 30_000 })
    if (hello.code !== 0) {
      const why = classifyFailure(hello)
      return { assetId: h.assetId, outcome: why === 'failed' ? 'failed' : why, sets: [], error: why === 'failed' ? `exit ${hello.code}` : undefined, durationMs: Date.now() - started }
    }
    if (!sets) return { assetId: h.assetId, outcome: 'ok', sets: [], durationMs: Date.now() - started }
    const results: FactSetResult[] = []
    for (const set of sets) {
      const cmd = factCommand(set, h.sudoMode, sudo?.kind === 'sudo')!
      const r = await session.exec(cmd.command, { stdin: cmd.withPassword && sudo?.kind === 'sudo' ? `${sudo.password}\n` : undefined })
      if (r.code === 255 && classifyFailure(r) !== 'failed') {
        results.push({ set, ok: false, error: classifyFailure(r) })
        continue
      }
      if (!r.stdout.includes('@@end@@')) {
        results.push({ set, ok: false, error: r.timedOut ? 'timed out' : /sudo/.test(r.stderr) ? 'sudo refused' : `exit ${r.code}` })
        continue
      }
      try {
        const { clean } = scrubFacts(PARSERS[set](r.stdout), secrets)
        results.push({ set, ok: true, facts: clean })
      } catch {
        results.push({ set, ok: false, error: 'could not read the output' })
      }
    }
    const ok = results.filter((x) => x.ok).length
    return { assetId: h.assetId, outcome: ok === results.length ? 'ok' : ok ? 'partial' : 'failed', sets: results, durationMs: Date.now() - started }
  } catch (e) {
    return { assetId: h.assetId, outcome: 'failed', sets: [], error: reason(e), durationMs: Date.now() - started }
  } finally {
    await session?.close().catch(() => undefined)
    secrets.length = 0
  }
}

/** When the pin no longer matches: what the host presents now (its preferred key's fingerprint), for the alert. */
async function seenFingerprint(h: BundleHost, tools: SshTools): Promise<string | undefined> {
  const { keys } = await scanHostKeys(h.address, h.port, tools).catch(() => ({ keys: [] }))
  return (keys.find((k) => k.algorithm === h.hostKey.algorithm) ?? keys[0])?.fingerprint
}

/** Runs a claimed job and returns what to report (the caller sends it once). */
export async function runSshJob(deps: SshJobDeps, job: SshJob): Promise<ReportSshJobInput> {
  switch (job.kind) {
    case 'generate_key': {
      // ed25519, made here; the private half exists only in this function until it is sealed.
      const { privateKey } = generateKeyPairSync('ed25519')
      const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
      const seed = Buffer.from(jwk.d, 'base64url')
      const pub = Buffer.from(jwk.x, 'base64url')
      const pem = ed25519OpenSshPrivateKey(seed, pub, job.comment)
      seed.fill(0)
      try {
        const seals = await Promise.all(
          job.recipients.map(async (r) => ({ fingerprint: r.fingerprint, blob: await sealTo(r.publicKey, { kind: 'ssh_key', privateKey: pem }, sealAad(job.credentialId, 'ssh_key', r.fingerprint)) })),
        )
        return { jobId: job.id, kind: 'generate_key', ok: true, publicKey: ed25519PublicLine(pub, job.comment), seals }
      } catch (e) {
        return { jobId: job.id, kind: 'generate_key', ok: false, error: reason(e) }
      }
    }
    case 'scan_host_key': {
      const hosts = await inBatches(job.hosts, deps.parallel, async (h) => ({ assetId: h.assetId, ...(await scanHostKeys(h.address, h.port, deps.tools)) }))
      return { jobId: job.id, kind: 'scan_host_key', ok: true, hosts }
    }
    case 'facts':
    case 'test_login': {
      const hosts = await inBatches(job.hosts, deps.parallel, async (h) => {
        const r = await hostRun(deps, h, job.kind === 'facts' ? job.sets : null)
        if (r.outcome === 'host_key_changed') r.seenFingerprint = await seenFingerprint(h, deps.tools)
        return r
      })
      const skipped: HostFactResult[] = job.skipped.map((s) => ({ assetId: s.assetId, outcome: s.outcome, sets: [] }))
      return { jobId: job.id, kind: job.kind, ok: true, hosts: [...hosts, ...skipped] } as ReportSshJobInput
    }
    case 'reseal': {
      const credentials: { id: string; seals: { fingerprint: string; blob: string }[] }[] = []
      for (const c of job.credentials) {
        let value: SealedValue
        try {
          value = await open(deps, c)
        } catch {
          continue
        }
        const seals = await Promise.all(job.recipients.map(async (r) => ({ fingerprint: r.fingerprint, blob: await sealTo(r.publicKey, value, sealAad(c.id, c.kind, r.fingerprint)) })))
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
export async function sshOnce(core: Pick<CoreClient, 'infraSshClaim' | 'reportInfraSshJob'>, deps: SshJobDeps, max = 5): Promise<number> {
  let done = 0
  while (done < max) {
    const { job } = await core.infraSshClaim()
    if (!job) break
    const hostCount = 'hosts' in job ? job.hosts.length : 'credentials' in job ? job.credentials.length : 1
    deps.log(`yoda-runner: ssh job ${job.kind} (${hostCount}) started`)
    let report: ReportSshJobInput
    try {
      report = await runSshJob(deps, job)
    } catch (e) {
      report = { jobId: job.id, kind: job.kind, ok: false, error: reason(e) } as ReportSshJobInput
    }
    const { status } = await core.reportInfraSshJob(report)
    deps.log(`yoda-runner: ssh job ${job.kind}: ${status}`)
    done++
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
