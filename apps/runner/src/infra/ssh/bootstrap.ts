import {
  BOOTSTRAP_FINISH_SCRIPT,
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_TTL_MINUTES,
  BOOTSTRAP_UNDO_SCRIPT,
  OPS_USER,
  b64Decode,
  inspectPrivateKey,
  bootstrapAad,
  openSeal,
  parsePublicKeyLine,
  publicKeyFingerprint,
  sha256Fingerprint,
  targetAllowed,
  type BootstrapDecision,
  type BootstrapOutcome,
  type BundleHost,
  type ReportSshJobInput,
  type SealedValue,
  type SshJob,
} from '@yoda/shared'
import { deniedMethods, loginFailure, openHost, shQuote, type HostSession } from './exec.js'
import { bundleHostProblem, open, reason, restrictedLine, type SshJobDeps } from './jobs.js'
import { checkedAddress } from './resolve.js'

/**
 * Servers → Add server (1.115.0, design 2026-12-21 §4.4, E7–E9): log in once with an existing account's password,
 * create `yoda-ops` with the site key restricted by `from=`, set sudo (none or full), check the new login, and forget
 * the password. Everything that decides what happens is checked here, not taken from core:
 *
 * - the password opens only for this bootstrap id and this runner's key (its own AAD domain, never a vault
 *   credential's), and only before the expiry sealed with it;
 * - the sudo mode, the site key and the `from=` list are the ones sealed with it (what the person chose in the browser);
 * - it goes only to the address, port, user and host key the browser sealed it for (ssh insists on that key);
 * - a bootstrap id is used once on this runner (the generations file remembers it);
 * - the site key is a key this runner made itself (its generations file says so) and can open, and its public half is
 *   the one installed;
 * - the script is the runner's own copy; nothing from the host or core is run.
 *
 * Only short codes are reported (never the server's output).
 */

type Bootstrap = Extract<SshJob, { kind: 'bootstrap' }>
type Method = 'password' | 'keyboard-interactive'
type Report = Extract<ReportSshJobInput, { kind: 'bootstrap' }>

const LOGIN_RE = /^[a-z_][a-z0-9_.-]{0,31}$/i
const FROM_RE = /^([0-9]{1,3}(\.[0-9]{1,3}){3}(\/([89]|[12][0-9]|3[0-2]))?|[0-9a-fA-F:]{2,39}(\/([89]|[1-9][0-9]|1[01][0-9]|12[0-8]))?)$/
/** The expiry the browser seals may not be further off than this (a page left open, a wrong clock). */
const MAX_AHEAD_MS = (BOOTSTRAP_TTL_MINUTES + 5) * 60_000

const fail = (job: Bootstrap, outcome: BootstrapOutcome, step: string, created?: boolean): Report => ({ jobId: job.id, kind: 'bootstrap', ok: false, outcome, step, error: outcome, ...(created === undefined ? {} : { created }) })

/** The host as `openHost` takes it, for a login. */
const asHost = (job: Bootstrap, login: BundleHost['login']): BundleHost => ({ assetId: job.host.assetId, name: job.host.name, address: job.host.address, port: job.host.port, hostKey: job.host.hostKey, login, sudoMode: 'none', sudo: null })

/** Opens the one-time password (or sudo password) for this runner, and checks its expiry and target. */
async function openOnce(deps: SshJobDeps, job: Bootstrap, kind: 'password' | 'sudo', blob: string, hostKey: string, siteKey: string): Promise<{ ok: true; password: string } | { ok: false; outcome: BootstrapOutcome }> {
  let v: SealedValue
  try {
    v = await openSeal(blob, deps.key.privateKey, deps.key.publicKey, bootstrapAad(job.bootstrapId, kind, deps.key.fingerprint))
  } catch {
    return { ok: false, outcome: 'no_login' }
  }
  if (v.kind !== kind) return { ok: false, outcome: 'no_login' }
  const until = v.expiresAt ? Date.parse(v.expiresAt) : NaN
  if (!Number.isFinite(until) || until <= Date.now() || until > Date.now() + MAX_AHEAD_MS) return { ok: false, outcome: 'expired' }
  if (!targetAllowed(v.targets, { address: job.host.address, port: job.host.port, user: job.loginUser, hostKey })) return { ok: false, outcome: 'host_not_authorized' }
  if (!decisionMatches(v.bootstrap, job, siteKey)) {
    deps.log(`yoda-runner: ssh bootstrap ${job.bootstrapId} refused: the job's sudo mode, site key or from= list is not what was sealed`)
    return { ok: false, outcome: 'sealed_mismatch' }
  }
  return { ok: true, password: v.password }
}

/** The sealed decision (review of #233, M2) against the job core sent: same sudo mode, same site key, same `from=` set. */
export function decisionMatches(d: BootstrapDecision | undefined, job: Pick<Bootstrap, 'sudoMode' | 'fromAddresses'>, siteKey: string): boolean {
  if (!d) return false
  if (d.sudoMode !== job.sudoMode || d.siteKey !== siteKey) return false
  const a = new Set(d.from)
  const b = new Set(job.fromAddresses)
  return a.size === b.size && [...a].every((x) => b.has(x))
}

const marker = (out: string, re: RegExp) => re.exec(out)?.[1] ?? null

export async function runBootstrap(deps: SshJobDeps, job: Bootstrap): Promise<Report> {
  const problem = bundleHostProblem(job.host)
  if (problem) {
    deps.log(`yoda-runner: ssh bootstrap refused: ${problem}`)
    return fail(job, 'host_key_unconfirmed', 'check')
  }
  if (!LOGIN_RE.test(job.loginUser)) return fail(job, 'failed', 'check')
  // Re-check of #233, N-B: the run would end the login it runs in.
  if (job.loginUser === OPS_USER) return fail(job, 'login_is_ops', 'check')
  if (job.sudoMode !== 'none' && job.sudoMode !== 'full') return fail(job, 'failed', 'check')
  if (!job.fromAddresses.length || !job.fromAddresses.every((a) => FROM_RE.test(a))) {
    deps.log('yoda-runner: ssh bootstrap refused: the runner addresses are not plain addresses or networks')
    return fail(job, 'failed', 'check')
  }
  // Re-check of #280, A9: the password goes only to an address resolved and checked here (not this machine or a
  // link-local service), and every login below connects to that address.
  const target = await checkedAddress(job.host.address, deps.resolve, deps.addressRefused)
  if (!target.ok) {
    deps.log(`yoda-runner: ssh bootstrap ${job.bootstrapId} refused: ${target.detail}`)
    return fail(job, target.reason, 'check')
  }
  let connectTo = target.ip
  let hostKey: string
  try {
    hostKey = await sha256Fingerprint(b64Decode(job.host.hostKey.key))
  } catch {
    return fail(job, 'host_key_unconfirmed', 'check')
  }

  // The site key's fingerprint, from the public half core names (checked against the private half below).
  const pub = (job.key.publicKey ?? '').trim()
  const parsed = parsePublicKeyLine(pub)
  if (!parsed || parsed.type !== 'ssh-ed25519') return fail(job, 'no_login', 'key')
  const siteKey = await publicKeyFingerprint(parsed)
  // Re-review of #233, R2: only a key this runner made itself (core routes the job to that runner). A key core made,
  // sealed to this runner under a credential id of its own, is not in the record, whatever the browser sealed.
  const made = deps.generations?.made(job.key.id)
  if (!made || made.generation !== job.key.generation || made.fingerprint !== siteKey) {
    deps.log(`yoda-runner: ssh bootstrap ${job.bootstrapId} refused: the site key ${job.key.id} (${siteKey}) was not made by this runner`)
    return fail(job, 'site_key_unverified', 'key')
  }

  // One use per bootstrap id on this runner: a core that kept the seals cannot have them used again.
  if ((deps.generations?.seen(job.bootstrapId).generation ?? 0) >= 1) {
    deps.log(`yoda-runner: ssh bootstrap ${job.bootstrapId} refused: already used on this runner`)
    return fail(job, 'already_used', 'check')
  }
  const pw = await openOnce(deps, job, 'password', job.password, hostKey, siteKey)
  if (!pw.ok) return fail(job, pw.outcome, 'open')
  let sudoPassword = pw.password
  if (job.sudoPassword) {
    const s = await openOnce(deps, job, 'sudo', job.sudoPassword, hostKey, siteKey)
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
  const parts = pub.split(' ')
  const derived = inspectPrivateKey(privateKey).publicKey
  if (parts[0] !== 'ssh-ed25519' || !derived || derived !== `${parts[0]} ${parts[1]}`) {
    deps.log('yoda-runner: ssh bootstrap refused: the site key does not match its public half')
    return fail(job, 'no_login', 'key')
  }

  let first: HostSession | null = null
  let second: HostSession | null = null
  let created: boolean | undefined
  const codes = () => (created === undefined ? {} : { created })
  /** The runner's undo, as root: the run id names the root-only record of what the script changed. */
  const undo = async (sudo: string, stdin: string | undefined): Promise<boolean> => {
    const u = await first!.exec(`${sudo}/bin/sh -c ${shQuote(`exec /bin/sh -c "$0" yoda-undo "$1" </dev/null`)} ${shQuote(BOOTSTRAP_UNDO_SCRIPT)} ${shQuote(job.bootstrapId)}`, { stdin, timeoutMs: 60_000 }).catch(() => null)
    return !!u && /@@undone@@/.test(u.stdout)
  }
  try {
    const login = (method: Method) => openHost(asHost(job, { id: job.bootstrapId, kind: 'password', loginUser: job.loginUser, publicKey: null, generation: 1, blob: '' }), { password: pw.password }, { tools: deps.tools, lifetimeSeconds: 300, authMethod: method, connectTo })
    let method: Method = job.authMethod ?? 'password'
    first = await login(method)
    let hello = await first.exec('id -u', { timeoutMs: 30_000 })
    // 1.121.1: when nothing answers at the first checked address, the next ones the same lookup gave (all checked). No
    // connection was made, so nothing was sent; the pinned host key still decides who gets the password.
    for (const next of target.ips.slice(1)) {
      if (hello.code !== 255 || !['refused', 'timeout', 'unreachable'].includes(loginFailure(hello))) break
      deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: ${connectTo} did not answer; trying ${next}`)
      await first.close().catch(() => undefined)
      connectTo = next
      first = await login(method)
      hello = await first.exec('id -u', { timeoutMs: 30_000 })
    }
    // 1.120.0: the server does not offer the method asked for but offers the other one. ssh sent no password (it only
    // tries what the server offers), so trying the other one once does not count as a wrong password.
    const offered = hello.code === 255 ? deniedMethods(hello.stderr) : null
    const other: Method = method === 'password' ? 'keyboard-interactive' : 'password'
    if (offered && !offered.includes(method) && offered.includes(other) && !first.refusedPrompt?.()) {
      await first.close().catch(() => undefined)
      method = other
      first = await login(method)
      hello = await first.exec('id -u', { timeoutMs: 30_000 })
    }
    if (hello.code !== 0) {
      const prompt = first.refusedPrompt?.()
      if (prompt) {
        deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: the server asked something other than a password; not answered`)
        return { ...fail(job, 'prompt_refused', 'login'), prompt }
      }
      const why = loginFailure(hello)
      const methods = deniedMethods(hello.stderr)
      return { ...fail(job, why, 'login'), ...(methods ? { authMethods: methods } : {}) }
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
    // Root's script gets no stdin (review of #233, N1): sudo reads the password, then `</dev/null` for the rest.
    // `keep`: the script leaves its root-only state for the runner's undo or finish below.
    const inner = `c=\${SSH_CONNECTION%% *}; exec ${sudo}/bin/sh -c 'exec /bin/sh -c "$0" yoda-bootstrap "$@" </dev/null' "$0" "$1" "$2" "$3" "$c" keep "$4"`
    const cmd = `/bin/sh -c ${shQuote(inner)} ${shQuote(BOOTSTRAP_SCRIPT)} ${shQuote(job.sudoMode)} ${shQuote(job.fromAddresses.join(','))} ${shQuote(pub)} ${shQuote(job.bootstrapId)}`
    const r = await first.exec(cmd, { stdin, timeoutMs: 120_000 })
    const madeMark = marker(r.stdout, /@@created (yes|no)@@/)
    if (madeMark) created = madeMark === 'yes'
    if (!/@@ok@@/.test(r.stdout)) {
      const code = marker(r.stdout, /@@fail ([a-z_]{1,30})@@/)
      deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: the script stopped (${code ?? (r.timedOut ? 'timed out' : `exit ${r.code}`)})`)
      // The script undoes its own steps when it fails; with no answer at all, undo here too.
      const undone = code ? true : await undo(sudo, stdin)
      return { ...fail(job, 'script_failed', code ? `script:${code}` : undone ? 'script' : 'script:undo_failed'), ...codes() }
    }

    // The new login, with the site key and the same pin; sudo -n for full.
    second = await openHost(asHost(job, { id: job.key.id, kind: 'ssh_key', loginUser: OPS_USER, publicKey: pub, generation: job.key.generation, blob: '' }), { privateKey }, { tools: deps.tools, lifetimeSeconds: 120, connectTo })
    const check = await second.exec('/bin/sh -c true', { timeoutMs: 30_000 })
    let outcome: BootstrapOutcome = 'ok'
    let sudoOk: boolean | null = null
    if (check.code !== 0) outcome = 'new_login_failed'
    else if (job.sudoMode === 'full') {
      sudoOk = (await second.exec('sudo -n /bin/sh -c true', { timeoutMs: 30_000 })).code === 0
      if (!sudoOk) outcome = 'new_sudo_failed'
    }
    if (outcome !== 'ok') {
      // Review of #233, L3: close the new login first, so the undo is not racing a live yoda-ops session.
      await second.close().catch(() => undefined)
      second = null
      const undone = await undo(sudo, stdin)
      if (!undone) deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: the undo did not finish; check ${OPS_USER} by hand`)
      return { ...fail(job, outcome, undone ? 'check' : 'check:undo_failed'), ...codes() }
    }
    // 1.120.0: Yoda checks its own work: the only key is the site key, with `restrict` and `from=`.
    const keys = await second.exec('cat "$HOME/.ssh/authorized_keys"', { timeoutMs: 30_000 }).catch(() => null)
    const restricted = !!keys && keys.code === 0 && restrictedLine(keys.stdout, pub)
    await first.exec(`${sudo}/bin/sh -c ${shQuote(`exec /bin/sh -c "$0" yoda-finish "$1" </dev/null`)} ${shQuote(BOOTSTRAP_FINISH_SCRIPT)} ${shQuote(job.bootstrapId)}`, { stdin, timeoutMs: 30_000 }).catch(() => undefined)
    deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId}: ${OPS_USER} ready (sudo ${job.sudoMode}${created === false ? ', the one an earlier run made' : ''})`)
    return { jobId: job.id, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', checks: { newLogin: true, sudo: sudoOk, restricted }, ...codes() }
  } catch (e) {
    deps.log(`yoda-runner: ssh bootstrap on ${job.host.assetId} failed: ${reason(e)}`)
    return { ...fail(job, 'failed', 'run'), ...codes() }
  } finally {
    await second?.close().catch(() => undefined)
    await first?.close().catch(() => undefined)
  }
}
