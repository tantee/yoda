import { readFileSync } from 'node:fs'
import type { CollectorSource, SnapshotResult } from '@yoda/shared'
import type { InfraConfig, RunnerConfig } from '../config.js'
import { McpToolError, type CoreClient } from '../core.js'
import { COLLECTORS, type CollectorDeps } from './collectors.js'
import { plain, PLAIN_LINE } from '../plain.js'
import { panelHttp, stepOnce, type StepDeps } from './apply.js'
import type { Slots } from '../loop.js'
import { CollectError, httpGetJson, short } from './http.js'
import { lookLoop } from './ssh/look.js'
import { sshOnce, type SshJobDeps } from './ssh/jobs.js'
import { peerList, peerOnce } from './ssh/peers.js'

/**
 * The infra runner (infra assets §5.4): asks core which sources are due, reads each with its collector and reports a
 * snapshot. No AI model runs here, so nothing reaches an AI provider. Credentials are read on this machine by name
 * (`infra.credentials`) and never sent to core.
 */

/** Is `url`'s host (and port) one of `hosts` (`host`, `host:port`, `*.domain`)? */
export function hostAllowed(url: URL, hosts: readonly string[]): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return hosts.some((h) => {
    const [name, p] = h.toLowerCase().split(':') as [string, string | undefined]
    if (p && p !== port) return false
    if (name.startsWith('*.')) {
      const base = name.slice(2)
      return host.endsWith(`.${base}`) && !host.slice(0, -base.length - 1).includes('.')
    }
    return host === name
  })
}

/**
 * A named credential for one address: from an environment variable or a private file (first line), and only when
 * the address is HTTPS and its host is one the credential lists (`infra.credentials.<name>.hosts`). Otherwise the
 * source is refused before the credential is read: core names the credential and the address, so it must not be
 * able to send a credential anywhere else, or in clear text.
 */
export function credentialReader(infra: (Pick<InfraConfig, 'credentials'> & Partial<InfraConfig>) | undefined, env: NodeJS.ProcessEnv): (name: string, url: string) => string {
  return (name, url) => {
    const c = infra?.credentials[name]
    if (!c) throw new CollectError(`credential "${name}" is not set on this runner (infra.credentials)`)
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw new CollectError('the source address is not a URL')
    }
    if (u.protocol !== 'https:') throw new CollectError(`credential "${name}" is only sent over HTTPS`)
    if (!hostAllowed(u, c.hosts)) throw new CollectError(`credential "${name}" may not be sent to ${u.host} (infra.credentials.${name}.hosts)`)
    let value: string | null
    if ('env' in c) value = env[c.env]?.trim() || null
    else {
      try {
        value = readFileSync(c.file, 'utf8').split('\n')[0]!.trim() || null
      } catch {
        value = null
      }
    }
    if (!value) throw new CollectError(`credential "${name}" is empty on this runner`)
    return value
  }
}

export function collectorDeps(cfg: Pick<RunnerConfig, 'infra'>, env: NodeJS.ProcessEnv): CollectorDeps {
  return {
    getJson: httpGetJson({ timeoutMs: (cfg.infra?.timeoutSeconds ?? 30) * 1000, caFile: cfg.infra?.caFile }),
    credential: credentialReader(cfg.infra, env),
  }
}

export type CollectOutcome = { source: CollectorSource; result?: SnapshotResult; error?: string }

/** Collects every due source (or all with `all`) once, reporting each. Returns what happened per source. */
export async function collectOnce(core: CoreClient, deps: CollectorDeps, log: (l: string) => void, opts: { all?: boolean; signal?: AbortSignal } = {}): Promise<CollectOutcome[]> {
  const say = (l: string) => log(plain(l, PLAIN_LINE))
  const { sources } = await core.infraListSources({ dueOnly: !opts.all })
  const out: CollectOutcome[] = []
  for (const source of sources) {
    if (opts.signal?.aborted) break
    let snapshot
    try {
      snapshot = await COLLECTORS[source.kind](source, deps)
    } catch (err) {
      const error = short(err)
      say(`yoda-runner: ${source.kind} "${source.label}": failed (${error})`)
      await core.reportInfraSnapshot({ sourceId: source.sourceId, complete: false, items: [], error }).catch(() => undefined)
      out.push({ source, error })
      continue
    }
    const result = await core.reportInfraSnapshot({ sourceId: source.sourceId, complete: snapshot.complete, items: snapshot.items, error: null })
    say(
      `yoda-runner: ${source.kind} "${source.label}": ${result.seen} seen, ${result.created} new, ${result.updated} changed, ${result.missing} missing, ${result.drifted} drifted` +
        (snapshot.complete ? '' : ' (partial: nothing marked missing)') +
        (result.rejected.length ? `; dropped as secret-looking: ${result.rejected.join(', ')}` : '') +
        (result.skipped.length ? `; not recorded: ${result.skipped.join('; ')}` : ''),
    )
    out.push({ source, result })
  }
  return out
}

/** What the change steps need on this runner: the panel calls and the same credential reader as the collectors. */
export function stepDeps(cfg: Pick<RunnerConfig, 'infra'>, env: NodeJS.ProcessEnv): StepDeps {
  return {
    http: panelHttp({ timeoutMs: 26 * 60_000, caFile: cfg.infra?.caFile }),
    credential: credentialReader(cfg.infra, env),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => new Date(),
  }
}

/**
 * Polls core for due sources every `infra.pollMinutes` until `signal` aborts; with `infra.apply` on, also asks for
 * infra change steps every `infra.stepSeconds` (core hands them only to a runner with `infra-apply`). A refused token
 * ends the loop (exit 1); other errors are logged and retried at the next poll.
 */
export async function infraLoop(deps: {
  cfg: RunnerConfig
  core: CoreClient
  collectors: CollectorDeps
  steps?: StepDeps
  /** Server operations over SSH (`infra.ssh`): the runner's key and tools, set up by the caller. */
  ssh?: SshJobDeps
  log: (l: string) => void
  signal?: AbortSignal
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  /** A round is marked here, so an update waits for it and none starts while one is installed (auto-update.ts). */
  slots?: Pick<Slots, 'enter' | 'leave'> & Partial<Pick<Slots, 'isWanted'>>
  /** 1.124.0: Yoda answered (infra-status.ts keeps when). */
  onContact?: () => void
  /** 1.124.0: run after each round (the auto-update report); it never fails. */
  afterRound?: () => Promise<void>
}): Promise<number> {
  // Names and errors of Yoda's and of the servers' are in these lines, and an admin reads them on a terminal.
  const raw = deps.log
  deps = { ...deps, log: (l) => raw(plain(l, PLAIN_LINE)) }
  const every = (deps.cfg.infra?.pollMinutes ?? 15) * 60_000
  const apply = deps.cfg.infra?.apply === true && !!deps.steps
  const ssh = deps.cfg.infra?.ssh === true && !!deps.ssh
  const tick = Math.min(every, apply ? (deps.cfg.infra?.stepSeconds ?? 30) * 1000 : every, ssh ? (deps.cfg.infra?.sshSeconds ?? 15) * 1000 : every)
  const now = deps.now ?? Date.now
  let nextCollect = 0
  // A core older than 1.116.0 has no peer relay: the peer invite waits for it (asked again every hour).
  let peersAfter = 0
  deps.log(
    `yoda-runner: infra runner: collecting due sources from ${deps.cfg.coreUrl} every ${every / 60_000} min` +
      (apply ? `; running approved infra change steps (checked every ${tick / 1000} s)` : '') +
      (ssh ? `; running SSH jobs for its site (checked every ${tick / 1000} s)` : ''),
  )
  const pause = () => deps.slots?.isWanted === true
  if (deps.ssh) deps.ssh.pause = pause
  const refused = (err: unknown) => err instanceof McpToolError && (err.code === 'unauthorized' || err.code === 'runner_revoked')
  /** One round; true when core refused the token. */
  const round = async (): Promise<boolean> => {
    if (now() >= nextCollect) {
      nextCollect = now() + every
      try {
        await collectOnce(deps.core, deps.collectors, deps.log, { signal: deps.signal })
        deps.onContact?.()
      } catch (err) {
        if (refused(err)) {
          deps.log('yoda-runner: core rejected the runner token (revoked or wrong); the infra loop stops')
          return true
        }
        deps.log(`yoda-runner: infra collect failed (${err instanceof McpToolError ? err.message : short(err)}); retrying at the next poll`)
      }
    }
    if (apply && !deps.signal?.aborted && !pause()) {
      try {
        await stepOnce(deps.core, deps.steps!, deps.log, undefined, pause)
        deps.onContact?.()
      } catch (err) {
        if (refused(err)) {
          deps.log('yoda-runner: core rejected the runner token (revoked or wrong); the infra loop stops')
          return true
        }
        deps.log(`yoda-runner: infra change steps failed (${err instanceof McpToolError ? err.message : short(err)}); retrying`)
      }
    }
    if (ssh && deps.ssh!.peersFile && now() >= peersAfter && !deps.signal?.aborted) {
      try {
        await peerOnce({ core: deps.core, key: deps.ssh!.key, path: deps.ssh!.peersFile, log: deps.log, now })
      } catch (err) {
        if (refused(err)) {
          deps.log('yoda-runner: core rejected the runner token (revoked or wrong); the infra loop stops')
          return true
        }
        if (err instanceof McpToolError && err.code === 'unknown_tool') {
          peersAfter = now() + 3_600_000
          deps.log('yoda-runner: ssh peers: core is older than 1.116.0 (no peer invite); the peers file is used as it is')
        } else deps.log(`yoda-runner: ssh peers failed (${err instanceof McpToolError ? err.message : short(err)}); retrying`)
      }
    }
    // The peers file is what this runner seals to, read again before each SSH check (security review of #234, M2): a
    // peer a person removed is out at once, whether or not core answered the peer round.
    if (ssh && deps.ssh!.peersFile) {
      try {
        deps.ssh!.peers = peerList(deps.ssh!.peersFile)
      } catch (err) {
        deps.ssh!.peers = []
        deps.log(`yoda-runner: ssh peers: ${short(err)}; no peers until the file is fixed (a job that seals to another runner is refused)`)
      }
    }
    if (ssh && !deps.signal?.aborted) {
      try {
        await sshOnce(deps.core, deps.ssh!)
        deps.onContact?.()
      } catch (err) {
        if (refused(err)) {
          deps.log('yoda-runner: core rejected the runner token (revoked or wrong); the infra loop stops')
          return true
        }
        deps.log(`yoda-runner: ssh jobs failed (${err instanceof McpToolError ? err.message : short(err)}); retrying`)
      }
    }
    return false
  }
  // Looking sessions run beside the rounds: one lasts up to 20 minutes, and nothing else may wait for it. The claim is made with
  // the switch off too, so Yoda's page can say what this runner allows.
  const done = new AbortController()
  const lookSignal = deps.signal ? AbortSignal.any([deps.signal, done.signal]) : done.signal
  const looks = ssh && deps.ssh!.look ? lookLoop(deps.core, { ...deps.ssh!, log: deps.log, look: deps.ssh!.look }, { sleep: deps.sleep, signal: lookSignal, slots: deps.slots }) : Promise.resolve()
  try {
    while (!deps.signal?.aborted) {
      if (!deps.slots || deps.slots.enter()) {
        try {
          if (await round()) return 1
          await deps.afterRound?.()
        } finally {
          deps.slots?.leave()
        }
      }
      await deps.sleep(tick, deps.signal)
    }
  } finally {
    done.abort()
    await looks.catch(() => undefined)
  }
  return 0
}
