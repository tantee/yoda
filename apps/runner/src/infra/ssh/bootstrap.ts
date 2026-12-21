import {
  BOOTSTRAP_FINISH_SCRIPT,
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_TTL_MINUTES,
  BOOTSTRAP_UNDO_SCRIPT,
  OPS_USER,
  b64Decode,
  inspectPrivateKey,
  openSeal,
  sealAad,
  sha256Fingerprint,
  targetAllowed,
  type BootstrapOutcome,
  type BundleHost,
  type ReportSshJobInput,
  type SealedValue,
  type SshJob,
} from '@yoda/shared'
import { classifyFailure, openHost, shQuote, type HostSession } from './exec.js'
import { bundleHostProblem, open, reason, type SshJobDeps } from './jobs.js'

/**
 * Servers → Add server (1.115.0, design 2026-12-21 §4.4, E7–E9): log in once with an existing account's password,
 * create `yoda-ops` with the site key restricted by `from=`, set sudo (none or full), check the new login, and forget
 * the password. Everything that decides what happens is checked here, not taken from core:
 *
 * - the password opens only for this bootstrap id and this runner's key, and only before the expiry sealed with it;
 * - it goes only to the address, port, user and host key the browser sealed it for (ssh insists on that key);
 * - a bootstrap id is used once on this runner (the generations file remembers it);
 * - the site key is a key this runner can open, and its public half is the one installed;
 * - the script is the runner's own copy; nothing from the host or core is run.
 *
 * Only short codes are reported (never the server's output).
 */

type Bootstrap = Extract<SshJob, { kind: 'bootstrap' }>
type Report = Extract<ReportSshJobInput, { kind: 'bootstrap' }>

const LOGIN_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i
const FROM_RE = /^([0-9]{1,3}(\.[0-9]{1,3}){3}(\/([89]|[12][0-9]|3[0-2]))?|[0-9a-fA-F:]{2,39}(\/([89]|[1-9][0-9]|1[01][0-9]|12[0-8]))?)$/
/** The expiry the browser seals may not be further off than this (a page left open, a wrong clock). */
const MAX_AHEAD_MS = (BOOTSTRAP_TTL_MINUTES + 5) * 60_000

const fail = (job: Bootstrap, outcome: BootstrapOutcome, step: string, created?: boolean): Report => ({ jobId: job.id, kind: 'bootstrap', ok: false, outcome, step, error: outcome, ...(created === undefined ? {} : { created }) })

/** The host as `openHost` takes it, for a login. */
const asHost = (job: Bootstrap, login: BundleHost['login']): BundleHost => ({ assetId: job.host.assetId, name: job.host.name, address: job.host.address, port: job.host.port, hostKey: job.host.hostKey, login, sudoMode: 'none', sudo: null })

/** Opens the one-time password (or sudo password) for this runner, and checks its expiry and target. */
async function openOnce(deps: SshJobDeps, job: Bootstrap, kind: 'password' | 'sudo', blob: string, hostKey: string): Promise<{ ok: true; password: string } | { ok: false; outcome: BootstrapOutcome }> {
  let v: SealedValue
  try {
    v = await openSeal(blob, deps.key.privateKey, deps.key.publicKey, sealAad(job.bootstrapId, kind, deps.key.fingerprint, 1))
  } catch {
    return { ok: false, outcome: 'no_login' }
  }
  if (v.kind !== kind) return { ok: false, outcome: 'no_login' }
  const until = v.expiresAt ? Date.parse(v.expiresAt) : NaN
  if (!Number.isFinite(until) || until <= Date.now() || until > Date.now() + MAX_AHEAD_MS) return { ok: false, outcome: 'expired' }
  if (!targetAllowed(v.targets, { address: job.host.address, port: job.host.port, user: job.loginUser, hostKey })) return { ok: false, outcome: 'host_not_authorized' }
  return { ok: true, password: v.password }
}

const marker = (out: string, re: RegExp) => re.exec(out)?.[1] ?? null

export async function runBootstrap(deps: SshJobDeps, job: Bootstrap): Promise<Report> {
  const problem = bundleHostProblem(job.host)
  if (problem) {
    deps.log(`yoda-runner: ssh bootstrap refused: ${problem}`)
    return fail(job, 'host_key_unconfirmed', 'check')
  }
  if (!LOGIN_RE.test(job.loginUser)) return fail(job, 'failed', 'check')
  if (job.sudoMode !== 'none' && job.sudoMode !== 'full') return fail(job, 'failed', 'check')
  if (!job.fromAddresses.length || !job.fromAddresses.every((a) => FROM_RE.test(a))) {
    deps.log('yoda-runner: ssh bootstrap refused: the runner addresses are not plain addresses or networks')
    return fail(job, 'failed', 'check')
  }
  let hostKey: string
  try {
    hostKey = await sha256Fingerprint(b64Decode(job.host.hostKey.key))
  } catch {
    return fail(job, 'host_key_unconfirmed', 'check')
  }

  // One use per bootstrap id on this runner: a core that kept the seals cannot have them used again.
  if ((deps.generations?.seen(job.bootstrapId).generation ?? 0) >= 1) {
    deps.log(`yoda-runner: ssh bootstrap ${job.bootstrapId} refused: already used on this runner`)
    return fail(job, 'already_used', 'check')
  }
  const pw = await openOnce(deps, job, 'password', job.password, hostKey)
  if (!pw.ok) return fail(job, pw.outcome, 'open')
  let sudoPassword = pw.password
  if (job.sudoPassword) {
    const s = await openOnce(deps, job, 'sudo', job.sudoPassword, hostKey)
    if (!s.ok) return fail(job, s.outcome, 'open')
    sudoPassword = s.password
  }
  deps.generations?.record(job.bootstrapId, 1, 'used')

  // The site key: a seal this runner opens (generation-checked), whose public half is the one to install.
  let privateKey: string
  try {
    const k = await open(deps, job.key)
    if (k.kind !== 'ssh_key') return fail(job, 'no_login', 'key')
    privateKey = k.privateKey
  } catch {
    return fail(job, 'no_login', 'key')
  }
  const pub = (job.key.publicKey ?? '').trim()
  const parts = pub.split(' ')
  const derived = inspectPrivateKey(privateKey).publicKey
  if (parts[0] !== 'ssh-ed25519' || !derived || derived !== `${parts[0]} ${parts[1]}`) {
    deps.log('yoda-runner: ssh bootstrap refused: the site key does not match its public half')
    return fail(job, 'no_login', 'key')
  }

  let first: HostSession | null = null
  let second: HostSession | null = null
  let created: boolean | undefined
  try {
    first = await openHost(asHost(job, { id: job.bootstrapId, kind: 'password', loginUser: job.loginUser, publicKey: null, generation: 1, blob: '' }), { password: pw.password }, { tools: deps.tools, lifetimeSeconds: 300 })
    const hello = await first.exec('id -u', { timeoutMs: 30_000 })
    if (hello.code !== 0) {
      const why = classifyFailure(hello)
      return fail(job, why === 'failed' ? 'failed' : why, 'login')
    }
    const root = hello.stdout.trim() === '0'
    // `-k`: sudo always asks, so the password on stdin is always read by sudo (never left for the script).
    const sudo = root ? '' : `sudo -S -k -p '' `
    const stdin = root ? undefined : `${sudoPassword}\n`
    if (!root) {
      const v = await first.exec(`sudo -S -k -p '' /bin/sh -c true`, { stdin, timeoutMs: 30_000 })
      if (v.code !== 0) return fail(job, 'sudo_refused', 'sudo')
    }

    // The runner's own script, as root. The client address (this runner as the server sees it) joins `from=`.
    const inner = `c=\${SSH_CONNECTION%% *}; exec ${sudo}/bin/sh -c "$0" yoda-bootstrap "$1" "$2" "$3" "$c"`
    const cmd = `/bin/sh -c ${shQuote(inner)} ${shQuote(BOOTSTRAP_SCRIPT)} ${shQuote(job.sudoMode)} ${shQuote(job.fromAddresses.join(','))} ${shQuote(pub)}`
    const r = await first.exec(cmd, { stdin, timeoutMs: 120_000 })
    const madeMark = marker(r.stdout, /@@created (yes|no)@@/)
    if (madeMark) created = madeMark === 'yes'
    if (!/@@ok@@/.test(r.stdout)) {
      const code = marker(r.stdout, /@@fail ([a-z_]{1,30})@@/)
      deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: the script stopped (${code ?? (r.timedOut ? 'timed out' : `exit ${r.code}`)})`)
      // The script undoes its own steps when it fails; with no answer at all, undo here too.
      if (!code) await first.exec(`/bin/sh -c ${shQuote(`exec ${sudo}/bin/sh -c "$0" yoda-undo "$1" "$2"`)} ${shQuote(BOOTSTRAP_UNDO_SCRIPT)} ${shQuote(created ? 'yes' : 'no')} ${shQuote(pub)}`, { stdin, timeoutMs: 60_000 }).catch(() => undefined)
      return fail(job, 'script_failed', code ? `script:${code}` : 'script', created)
    }

    // The new login, with the site key and the same pin; sudo -n for full.
    second = await openHost(asHost(job, { id: job.key.id, kind: 'ssh_key', loginUser: OPS_USER, publicKey: pub, generation: job.key.generation, blob: '' }), { privateKey }, { tools: deps.tools, lifetimeSeconds: 120 })
    const check = await second.exec('/bin/sh -c true', { timeoutMs: 30_000 })
    let outcome: BootstrapOutcome = 'ok'
    if (check.code !== 0) outcome = 'new_login_failed'
    else if (job.sudoMode === 'full' && (await second.exec('sudo -n /bin/sh -c true', { timeoutMs: 30_000 })).code !== 0) outcome = 'new_sudo_failed'
    if (outcome !== 'ok') {
      await first.exec(`/bin/sh -c ${shQuote(`exec ${sudo}/bin/sh -c "$0" yoda-undo "$1" "$2"`)} ${shQuote(BOOTSTRAP_UNDO_SCRIPT)} ${shQuote(created ? 'yes' : 'no')} ${shQuote(pub)}`, { stdin, timeoutMs: 60_000 }).catch(() => undefined)
      return fail(job, outcome, 'check', created)
    }
    await first.exec(`${sudo}/bin/sh -c ${shQuote(BOOTSTRAP_FINISH_SCRIPT)}`, { stdin, timeoutMs: 30_000 }).catch(() => undefined)
    deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: ${OPS_USER} ready (sudo ${job.sudoMode})`)
    return { jobId: job.id, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', ...(created === undefined ? {} : { created }) }
  } catch (e) {
    deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId} failed: ${reason(e)}`)
    return fail(job, 'failed', 'run', created)
  } finally {
    await second?.close().catch(() => undefined)
    await first?.close().catch(() => undefined)
  }
}
