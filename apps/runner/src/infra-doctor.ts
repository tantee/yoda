import { existsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { olderVersion, type RunnerInfraInfo, type RunnerSelf } from '@yoda/shared'
import { ApiError, runnerInfo, type Fetch } from './api.js'
import { autoUpdateStatus } from './auto-update.js'
import { configPath, configWarnings, defaultConfigPath, defaultSshKeyPath, otherRunnerConfigs, readConfigFile, resolveConfig, type RunnerConfig } from './config.js'
import { SKEW_FAIL_MS, SKEW_WARN_MS, type Check, type RunResult } from './doctor.js'
import { loadOrCreateRunnerKey } from './infra/ssh/keys.js'
import { peersPath, readPeers } from './infra/ssh/peers.js'
import { atInfraPlace, autoLine, checkOverdue, infraAuto, INFRA_COMMAND, INFRA_SERVICE, readUpdateConfig, readUpdateState, type InfraAuto, type InfraUpdateState } from './infra-place.js'
import { infraStatusPath, readInfraStatus, type InfraStatus } from './infra-status.js'
import { plain } from './plain.js'
import { findLatest } from './upgrade.js'
import { RUNNER_VERSION } from './version.js'

/** 1.124.0: what the infra runner's menu and doctor show. No secret, sealed value or private key is ever in it. */

export type InfraFactsDeps = {
  env: NodeJS.ProcessEnv
  run: (cmd: string, args: string[]) => RunResult
  fetch?: Fetch
  version?: string
  home?: string
  /** Where root installed it, and the timer that is there while auto-update is on (tests replace them). */
  dir?: string
  timerLink?: string
  script?: string
  /** This process's user (default: its own; root is refused by doctor). */
  uid?: number
}

export type InfraService = { installed: boolean; running: boolean; detail: string }
export type InfraFacts = {
  version: string
  /** The latest release: looked up now, else as the last check found it; null: unknown. */
  latest: string | null
  configPath: string
  configError: string | null
  cfg: RunnerConfig | null
  /** Yoda's answer; `error` when there is none. */
  core: { runner: RunnerSelf; infra: RunnerInfraInfo | null; skewMs: number } | null
  coreError: string | null
  service: InfraService
  status: InfraStatus | null
  key: { path: string; fingerprint: string; mode: number } | null
  keyError: string | null
  peers: string[]
  auto: InfraAuto
  update: InfraUpdateState | null
  /** The mirror root takes its releases from; null: GitHub. */
  mirror: string | null
  /** Auto-update in words. */
  autoText: string
  /** Installed by install-runner.sh in /opt/yoda-runner (else: set up by hand). */
  placed: boolean
}

const message = (err: unknown) => plain(err instanceof Error ? err.message : String(err), 300)

function serviceFacts(run: InfraFactsDeps['run']): InfraService {
  const r = run('systemctl', ['show', INFRA_SERVICE, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', '-p', 'ActiveEnterTimestamp'])
  const get = (k: string) => new RegExp(`^${k}=(.*)$`, 'm').exec(r.stdout)?.[1] ?? ''
  if (r.status !== 0) return { installed: false, running: false, detail: 'cannot tell (systemctl does not answer)' }
  if (get('LoadState') !== 'loaded') return { installed: false, running: false, detail: 'no system service yoda-runner-infra here' }
  const running = get('ActiveState') === 'active'
  const since = get('ActiveEnterTimestamp')
  return { installed: true, running, detail: running ? `running${since ? ` since ${since}` : ''}` : `${get('ActiveState')} (${get('SubState')})` }
}

export async function gatherInfra(d: InfraFactsDeps): Promise<InfraFacts> {
  const version = d.version ?? RUNNER_VERSION
  const auto = infraAuto(d.dir, d.timerLink, d.run)
  const update = readUpdateState(d.dir)
  const placed = atInfraPlace(d.script, d.dir)
  const facts: InfraFacts = {
    version,
    latest: update?.latest ?? null,
    configPath: configPath(d.env),
    configError: null,
    cfg: null,
    core: null,
    coreError: null,
    service: serviceFacts(d.run),
    status: readInfraStatus(infraStatusPath(d.home)),
    key: null,
    keyError: null,
    peers: [],
    auto,
    update,
    mirror: readUpdateConfig(d.dir)?.baseUrl ?? null,
    autoText: autoLine(auto, update),
    placed,
  }
  try {
    const all = resolveConfig(d.env, readConfigFile(d.env)).instances
    facts.cfg = all.find((i) => i.infra?.ssh) ?? all[0] ?? null
    if (!facts.cfg) facts.configError = 'not paired with Yoda yet'
  } catch (err) {
    facts.configError = message(err)
  }
  const cfg = facts.cfg
  // Set up by hand as a user's own runner: the task runner's updater keeps it up to date.
  if (cfg && !placed && auto === 'none') facts.autoText = autoUpdateStatus({ env: d.env, home: d.home, script: d.script }, cfg)
  const latest = findLatest(within(d.fetch ?? fetch, 5000), facts.mirror ?? '').then(
    (v) => void (facts.latest = v),
    () => undefined,
  )
  if (cfg) {
    const keyFile = cfg.infra?.sshKeyFile ?? defaultSshKeyPath(cfg.name)
    try {
      if (!existsSync(keyFile)) facts.keyError = `no sealing key yet (${keyFile}): it is made when the runner is paired or first starts`
      else {
        facts.key = { path: keyFile, fingerprint: (await loadOrCreateRunnerKey(keyFile)).key.fingerprint, mode: statSync(keyFile).mode & 0o777 }
        facts.peers = readPeers(peersPath(keyFile, cfg.name)).peers.map((p) => p.fingerprint)
      }
    } catch (err) {
      facts.keyError = `${keyFile}: ${message(err)}`
    }
    try {
      const info = await runnerInfo(cfg, d.fetch)
      facts.core = { runner: info.runner, infra: info.infra ?? null, skewMs: Date.parse(info.serverTime) - (info.sentAt + info.receivedAt) / 2 }
    } catch (err) {
      facts.coreError = err instanceof ApiError ? plain(err.message, 300) : message(err)
    }
  }
  await latest
  return facts
}

/** `f` with a shorter time limit (the menu does not wait half a minute for a release list it cannot reach). */
const within = (f: Fetch, ms: number): Fetch => (input, init) => f(input, { ...init, signal: AbortSignal.timeout(ms) })

export const newerRelease = (f: InfraFacts): string | null => (f.latest && !f.latest.includes('-') && olderVersion(f.version, f.latest) ? f.latest : null)

/** What this runner may do: what Yoda allows it and this machine has turned on. */
export function abilities(f: InfraFacts): string[] {
  const caps = f.core?.runner.capabilities
  const may = (cap: 'infra-ssh' | 'infra-apply', on: boolean | undefined, name: string): string[] => {
    if (!caps) return on ? [`${name} (as set here; Yoda did not answer)`] : []
    if (caps.includes(cap)) return [on ? name : `${name} (allowed in Yoda, off on this machine)`]
    return on ? [`${name} (on here, not allowed in Yoda)`] : []
  }
  return [...may('infra-ssh', f.cfg?.infra?.ssh, 'SSH operations'), ...may('infra-apply', f.cfg?.infra?.apply, 'approved changes'), 'collectors']
}

export const ago = (iso: string, now = Date.now()): string => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172_800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} days ago`
}

/** `doctor` for the infra runner: its own checks, and none of a coding agent, git or repositories. */
export function infraChecks(f: InfraFacts, d: InfraFactsDeps): Check[] {
  const out: Check[] = []
  const add = (level: Check['level'], what: string, detail: string) => void out.push({ level, what, detail })
  const cfg = f.cfg
  if (!cfg) {
    add('fail', 'config', `${f.configPath}: ${f.configError}`)
  } else {
    add('ok', 'config', `${f.configPath}, for ${cfg.coreUrl.replace(/\/\/[^/@\s]+@/, '//***@')}`)
    for (const w of configWarnings(cfg)) add('warn', 'config', w)
  }
  const uid = d.uid ?? process.getuid?.()
  const others = otherRunnerConfigs(f.configPath, [dirname(defaultConfigPath()), dirname(f.configPath)])
  if (uid === 0) add('fail', 'user', `runs as root: an infra runner has its own user (use ${INFRA_COMMAND})`)
  else if (others.length) add('fail', 'user', `another runner shares this user (${others.join(', ')}): SSH jobs stay off, because it could read the sealing key`)
  else add('ok', 'user', 'its own OS user, with no other runner')

  for (const tool of ['ssh', 'ssh-keyscan'] as const) {
    // Both print a usage text and fail when run bare: found is what counts.
    if (d.run(tool, tool === 'ssh' ? ['-V'] : ['-?']).status === null) add('fail', tool, 'not found: install openssh-client (openssh-clients on RHEL)')
    else add('ok', tool, 'found')
  }
  if (f.key) add(f.key.mode & 0o077 ? 'fail' : 'ok', 'sealing key', f.key.mode & 0o077 ? `${f.key.path} can be read by other users: chmod 600` : `${f.key.fingerprint} (${f.key.path}, readable by this user only)`)
  else if (f.keyError) add('fail', 'sealing key', f.keyError)

  if (f.core) {
    const { runner, infra, skewMs } = f.core
    if (runner.kind !== 'infra') add('fail', 'token', `Yoda knows "${plain(runner.name)}" as a task runner, not an infra runner`)
    else add('ok', 'token', `Yoda knows this runner as "${plain(runner.name)}" (${runner.capabilities.join(', ')})`)
    const s = `${Math.max(1, Math.round(Math.abs(skewMs) / 1000))} s`
    add(Math.abs(skewMs) > SKEW_FAIL_MS ? 'fail' : Math.abs(skewMs) > SKEW_WARN_MS ? 'warn' : 'ok', 'clock', Math.abs(skewMs) > SKEW_WARN_MS ? `off by ${s} from Yoda: turn on NTP` : `within ${s} of Yoda`)
    if (infra) {
      if (!infra.site) add('warn', 'site', 'none yet: an admin confirms the sealing key and its site (Infrastructure → Vault)')
      else if (!infra.site.fromAddresses.length) add('warn', 'site', `${plain(infra.site.name)}: no from= address set, so keys cannot be limited to this runner (Infrastructure → Vault → Sites)`)
      else add('ok', 'site', `${plain(infra.site.name)}, from= ${infra.site.fromAddresses.map((a) => plain(a)).join(', ')}`)
      if (infra.runners.length > f.peers.length) add('warn', 'peers', `the site has ${infra.runners.length} other runner(s), and this one seals to ${f.peers.length}: join them with an invite (sudo yoda-runner-infra ssh invite there, ssh join here)`)
    }
  } else if (cfg) add('fail', 'token', `${cfg.coreUrl.replace(/\/\/[^/@\s]+@/, '//***@')}: ${f.coreError}`)

  add(f.service.running ? 'ok' : 'fail', 'service', f.service.running ? f.service.detail : `${f.service.detail}: sudo systemctl start yoda-runner-infra`)
  if (f.service.running) {
    const at = f.status?.contactAt
    if (!at) add('warn', 'contact', 'the service has not reached Yoda since it started')
    else add(Date.now() - Date.parse(at) > 30 * 60_000 ? 'warn' : 'ok', 'contact', `the service last reached Yoda ${ago(at)}`)
    if (f.status && f.status.version !== f.version) add('warn', 'version', `the service still runs ${f.status.version}, ${f.version} is installed: sudo yoda-runner-infra restart`)
  }
  const newer = newerRelease(f)
  if (newer) add('warn', 'version', `${f.version}; ${newer} is available: ${updateHint(f)}`)
  else add('ok', 'version', `${f.version}${f.latest ? ' (the latest release)' : ' (cannot tell the latest release)'}`)
  const yoda = f.core?.infra?.coreVersion
  if (f.placed && f.latest && yoda && olderVersion(f.latest, yoda)) {
    add('warn', 'releases', `${f.mirror ? `the mirror ${f.mirror}` : 'GitHub'} names ${f.latest} as the latest release, but Yoda itself is ${plain(yoda)}: this runner stays behind until it names a newer one`)
  }
  const trouble = ['busy', 'check_failed', 'refused', 'failed', 'rolled_back', 'broken'].includes(f.update?.result ?? '')
  add(f.placed && (f.auto === 'none' || checkOverdue(f.auto, f.update) || (f.auto === 'on' && trouble)) ? 'warn' : 'ok', 'auto-update', plain(f.autoText, 600))
  return out
}

/** How to update this install by hand. */
export const updateHint = (f: InfraFacts) => (f.placed && f.auto === 'none' ? f.autoText : f.placed ? 'sudo yoda-runner-infra update' : 'yoda-runner upgrade')
