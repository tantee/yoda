import { createSocket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { hostname as osHostname, networkInterfaces, platform as osPlatform, release as osRelease, userInfo } from 'node:os'
import { dirname } from 'node:path'
import type { RunnerPairAddress, RunnerPairingInfo } from '@yoda/shared'
import { ApiError, normalizeUrl, pairingInfo, pairRunner, type Fetch } from './api.js'
import { configPath, defaultConfigPath, expandHome, defaultSshKeyPath, INSTANCE_NAME_RE, otherRunnerConfigs, readConfigFile, writeConfigFile, type RawFile } from './config.js'
import { loadOrCreateRunnerKey } from './infra/ssh/keys.js'
import { instanceNameFor } from './setup.js'

/**
 * Pairing an infra runner for server operations over SSH (1.114.0, docs/design/2026-12-21-infra-easy-setup.md E1–E3):
 * the sealing key is made here first and its public half goes with the pairing code, so the admin who made the code
 * has confirmed it; core puts it in a site (the code's, or one named after this machine's network). The config is
 * written with `infra.ssh` on. This OS user must hold no other runner: the sealing key opens the site's credentials.
 */

export type InfraPairDeps = {
  env: NodeJS.ProcessEnv
  say: (l: string) => void
  fetch?: Fetch
  /** This machine's addresses (tests replace it): every non-internal one, the one that reaches core marked `route`. */
  addresses?: (coreUrl: string) => Promise<RunnerPairAddress[]>
  hostname?: () => string
  /** The OS and the account this runs as (tests replace it). */
  host?: () => HostAccount
}

/** What decides whether this account may hold an SSH runner. */
export type HostAccount = { platform: NodeJS.Platform; release: string; uid: number; shell: string | null; uidMin: number }

/** The first uid of a person's account (`UID_MIN` in /etc/login.defs, 1000 when it does not say). */
function uidMin(): number {
  try {
    const m = /^\s*UID_MIN\s+(\d+)/m.exec(readFileSync('/etc/login.defs', 'utf8'))
    if (m) return Number(m[1])
  } catch {
    // no login.defs
  }
  return 1000
}

export function thisHost(): HostAccount {
  const u = userInfo()
  return { platform: osPlatform(), release: osRelease(), uid: u.uid, shell: u.shell, uidMin: uidMin() }
}

const NO_LOGIN = /(^|\/)(nologin|false)$/

/**
 * Why this account may not hold an SSH runner, or null (1.114.0, review L4). The sealing key opens the site's
 * credentials, so it lives with an account nothing else runs as: Linux only (macOS and WSL share the person's account
 * with their agents and tools), never root, and a person's login account only when `--dedicated-user` says it is
 * kept for this runner alone. install-runner.sh makes such an account (yoda-infra, a system user with no shell).
 */
export function accountRefusal(h: HostAccount, dedicated: boolean): string | null {
  const manual = 'set it up by hand as its own user instead (runbook §8l, "Set it up by hand")'
  if (h.platform !== 'linux') return `pairing an SSH runner is for Linux, where install-runner.sh gives it its own user; on ${h.platform === 'darwin' ? 'macOS' : h.platform} ${manual}`
  if (/microsoft|wsl/i.test(h.release)) return `pairing an SSH runner is not for WSL, which shares the Windows person's files; ${manual}`
  if (h.uid === 0) return 'an SSH runner never runs as root: install-runner.sh --abilities infra-ssh makes its own user (yoda-infra)'
  if (!dedicated && h.uid >= h.uidMin && !NO_LOGIN.test(h.shell ?? '')) {
    return 'this is a login account (a person, or their agents, may run as it). install-runner.sh --abilities infra-ssh makes the SSH runner its own user (yoda-infra); if this account really is kept for this runner alone, add --dedicated-user'
  }
  return null
}

export type InfraPairOptions = {
  url: string
  code: string
  /** `infra`: the code's runner is a task runner and this registers the infra runner it allows (E3). */
  role: 'main' | 'infra'
  /** With `role: 'infra'`: give the new runner `infra-apply` (it also runs approved infra changes). */
  apply?: boolean
  /** The instance name in the config (and the key file's), default from the Yoda address. */
  name?: string
  /** The runner's name in Yoda (`role: 'infra'`; default `<the code's runner>-infra`). */
  runnerName?: string
  /** `--dedicated-user`: this login account is kept for this runner alone (see `accountRefusal`). */
  dedicatedUser?: boolean
}

/** The source address the system would use to reach `host` (a UDP "connect" sends nothing). */
async function sourceAddressFor(host: string): Promise<string | null> {
  let ip: string
  let family: 4 | 6
  try {
    const found = await lookup(host)
    ip = found.address
    family = found.family === 6 ? 6 : 4
  } catch {
    return null
  }
  return new Promise((resolve) => {
    const socket = createSocket(family === 6 ? 'udp6' : 'udp4')
    const done = (v: string | null) => {
      try {
        socket.close()
      } catch {
        // already closed
      }
      resolve(v)
    }
    socket.once('error', () => done(null))
    socket.connect(443, ip, () => {
      try {
        done(socket.address().address)
      } catch {
        done(null)
      }
    })
  })
}

/** This machine's addresses: non-internal, with prefix length; the one it reaches core from is `route`. */
export async function machineAddresses(coreUrl: string): Promise<RunnerPairAddress[]> {
  const source = await sourceAddressFor(new URL(coreUrl).hostname).catch(() => null)
  const out: RunnerPairAddress[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue
      const prefix = Number(a.cidr?.split('/')[1])
      if (!Number.isInteger(prefix)) continue
      const address = a.address.split('%')[0]!
      out.push({ address, prefix, family: a.family === 'IPv6' ? 'IPv6' : 'IPv4', ...(address === source ? { route: true } : {}) })
    }
  }
  return out.slice(0, 32)
}

/** `yoda-runner pair-info <url> <code>`: what the code would pair, as `key=value` lines (for install-runner.sh). */
export function pairInfoLines(info: RunnerPairingInfo): string[] {
  return [
    `kind=${info.runner.kind}`,
    `name=${info.runner.name}`,
    `capabilities=${info.runner.capabilities.join(',')}`,
    `infra_allowed=${info.infra.allowed && !info.infra.used ? 'yes' : 'no'}`,
    // The code's ceiling for that infra runner (a core before the ceiling: unknown, so no).
    `infra_apply=${info.infra.allowed && info.infra.apply ? 'yes' : 'no'}`,
    `main_kind=${info.runner.kind === 'infra' ? 'infra' : 'tasks'}`,
    `site=${info.siteName ?? ''}`,
  ]
}

const REASONS: Record<string, string> = {
  not_admin: 'the pairing code was not made by an admin',
  not_infra_ssh: 'the runner does not have the infra-ssh capability (Runners → edit)',
  key_in_other_site: 'this key is already confirmed in another site; it stays there',
  no_address: 'no address of this machine was found for a new site\'s from= (an admin picks the site)',
}

/** Pairs this OS user's infra runner. Returns the exit code. */
export async function runInfraPair(deps: InfraPairDeps, opts: InfraPairOptions): Promise<number> {
  const { say } = deps
  const refused = accountRefusal((deps.host ?? thisHost)(), !!opts.dedicatedUser)
  if (refused) {
    say(`yoda-runner: ${refused}`)
    return 1
  }
  const loaded = readConfigFile(deps.env)
  const path = configPath(deps.env)
  // The sealing key opens the site's credentials: no other runner may share this OS user (runbook §8l).
  const others = otherRunnerConfigs(path, [dirname(defaultConfigPath()), dirname(path)])
  // Pairing again (a lost token, a new machine for the same runner): the one instance of this user is replaced.
  const instances = loaded.file.instances
  const again = opts.role === 'main' && others.length === 0 && instances.length === 1 && (!opts.name || instances[0]!.name === opts.name) ? instances[0]! : undefined
  if ((instances.length > 0 && !again) || others.length > 0) {
    say(
      `yoda-runner: an SSH runner must be the only runner of its OS user, and this user already has one (${[loaded.file.instances.length ? path : '', ...others].filter(Boolean).join(', ')}). ` +
        'Run it as its own user: install-runner.sh --abilities infra-ssh makes one (yoda-infra) on Linux',
    )
    return 1
  }
  let url: string
  try {
    url = normalizeUrl(opts.url)
  } catch (err) {
    say(`yoda-runner: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  const name = again?.name ?? opts.name ?? instanceNameFor(url, [])
  if (!INSTANCE_NAME_RE.test(name)) {
    say(`yoda-runner: "${name}" is not a valid instance name (lower-case letters, digits, ".", "_", "-")`)
    return 1
  }
  // The key file the runner will load on start: the config's `infra.sshKeyFile` when it names one.
  const set = (loaded.file.infra as { sshKeyFile?: unknown } | undefined)?.sshKeyFile
  const keyFile = typeof set === 'string' && set ? expandHome(set) : defaultSshKeyPath(name)
  try {
    const { key, created } = await loadOrCreateRunnerKey(keyFile)
    say(`yoda-runner: ssh sealing key ${created ? 'made' : 'found'} (${keyFile}); fingerprint ${key.fingerprint}`)
    const addresses = await (deps.addresses ?? machineAddresses)(url).catch(() => [])
    const paired = await pairRunner(url, opts.code, deps.fetch, {
      role: opts.role,
      ...(opts.role === 'infra' ? { infra: { apply: !!opts.apply, ...(opts.runnerName ? { name: opts.runnerName } : {}) } } : {}),
      ssh: { publicKey: key.publicKey, hostname: (deps.hostname ?? osHostname)().slice(0, 253), addresses },
    })
    if (paired.runner.kind !== 'infra') {
      say(`yoda-runner: the code is for "${paired.runner.name}", which is not an infra runner: pair it with yoda-runner pair (without --infra) as its own user`)
      return 1
    }
    const file: RawFile = loaded.file
    if (again) Object.assign(again, { coreUrl: paired.coreUrl, token: paired.token })
    else file.instances.push({ name, coreUrl: paired.coreUrl, token: paired.token })
    const infra = (file.infra && typeof file.infra === 'object' ? file.infra : {}) as Record<string, unknown>
    file.infra = { ...infra, ssh: true, ...(paired.runner.capabilities.includes('infra-apply') ? { apply: true } : {}) }
    writeConfigFile(path, file)
    say(`yoda-runner: paired as the infra runner "${paired.runner.name}" (${paired.runner.capabilities.join(', ')}); its token is stored in ${path} (0600) and shown nowhere`)
    const s = paired.ssh
    if (!s) {
      say('yoda-runner: core did not take the sealing key with the pairing (core older than 1.114.0?): an admin confirms it by its fingerprint under Infrastructure → Vault after the runner starts')
    } else if (s.status === 'confirmed') {
      say(`yoda-runner: sealing key confirmed by the pairing code, fingerprint ${s.fingerprint}; site "${s.siteName ?? '?'}"${s.siteCreated ? ' (new, named after this network: rename it in the portal)' : ''}`)
      if (s.reason) say(`yoda-runner: note: ${REASONS[s.reason] ?? s.reason}`)
    } else {
      say(`yoda-runner: sealing key registered but not confirmed (${REASONS[s.reason ?? ''] ?? s.reason ?? 'unknown'}): an admin confirms fingerprint ${s.fingerprint} under Infrastructure → Vault`)
    }
    say('Next: yoda-runner doctor, then start it (install-runner.sh installs a system service for it)')
    return 0
  } catch (err) {
    say(`yoda-runner: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

/** `yoda-runner pair-info`: prints the code's `key=value` lines; exit 1 when it cannot be read. */
export async function runPairInfo(deps: Pick<InfraPairDeps, 'fetch'> & { out: (l: string) => void; say: (l: string) => void }, url: string, code: string): Promise<number> {
  try {
    for (const l of pairInfoLines(await pairingInfo(url, code, deps.fetch))) deps.out(l)
    return 0
  } catch (err) {
    deps.say(`yoda-runner: ${err instanceof Error ? err.message : String(err)}`)
    return err instanceof ApiError && err.code === 'not_found' ? 2 : 1
  }
}
