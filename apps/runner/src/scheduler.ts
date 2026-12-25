import { dirname, join } from 'node:path'
import { configPath, defaultConfigPath, defaultSshKeyPath, otherRunnerConfigs, type RunnerConfig } from './config.js'
import { McpToolError, type CoreClient } from './core.js'
import type { Executor } from './executors/index.js'
import type { CollectorDeps } from './infra/collectors.js'
import { collectorDeps, credentialReader, infraLoop, stepDeps } from './infra/loop.js'
import { proxmoxClient } from './infra/ssh/proxmox.js'
import { pruneOpsLog } from './infra/ssh/ops-log.js'
import { fileGenerations, generationsPath } from './infra/ssh/generations.js'
import { sshSetup, type SshJobDeps } from './infra/ssh/jobs.js'
import { loadPeers, peersPath } from './infra/ssh/peers.js'
import { DEFAULT_TOOLS } from './infra/ssh/exec.js'
import type { StepDeps } from './infra/apply.js'
import { EXIT_ENVIRONMENT, Slots, startLoop, type LoopDeps } from './loop.js'
import { shortError } from './work.js'

export type InstanceDeps = {
  instances: RunnerConfig[]
  /** Tasks at once over all instances. */
  maxConcurrent: number
  connect: (cfg: RunnerConfig) => Promise<CoreClient>
  executor: (cfg: RunnerConfig) => Executor
  log: (line: string) => void
  signal?: AbortSignal
  sleep?: LoopDeps['sleep']
  now?: LoopDeps['now']
  /** Adds newly linked repositories to each instance (auto-repos.ts); none: only the configured ones. */
  syncRepos?: LoopDeps['syncRepos']
  /** The shared task slots, when the caller watches them too (auto-update.ts); default: its own. */
  slots?: Slots
  /** How infra collectors reach their sources (tests replace it). */
  collectors?: (cfg: RunnerConfig) => CollectorDeps
  /** Infra change steps (tests pass fakes). */
  steps?: (cfg: RunnerConfig) => StepDeps
  /** 1.124.0, an infra runner: Yoda answered, and what to do after each round (`infraLoop`). */
  infra?: Pick<Parameters<typeof infraLoop>[0], 'onContact' | 'afterRound'>
  /** SSH jobs (tests pass fakes); by default the runner's own key file and the system's ssh tools. */
  ssh?: (cfg: RunnerConfig, core: CoreClient, log: (l: string) => void) => Promise<SshJobDeps | undefined>
}

/** Sets up SSH jobs when `infra.ssh` is on: the sealing key, registered with core. A failure leaves SSH off and is logged. */
async function defaultSsh(cfg: RunnerConfig, core: CoreClient, log: (l: string) => void): Promise<SshJobDeps | undefined> {
  if (!cfg.infra?.ssh) return undefined
  // The SSH runner is the only runner of its OS user (M4/N6): another runner's work could read the sealing key file.
  const keyFile = cfg.infra.sshKeyFile ?? defaultSshKeyPath(cfg.name)
  const active = configPath(process.env)
  const others = otherRunnerConfigs(active, [dirname(defaultConfigPath()), dirname(active), dirname(keyFile)])
  if (others.length) {
    log(`yoda-runner: ssh jobs are off: other runner config files for this OS user (${others.join(', ')}); run the SSH runner as its own OS user (runbook 8l)`)
    return undefined
  }
  try {
    const key = await sshSetup(core, keyFile, log)
    // What this runner will seal to besides its own key (N3). 1.116.0: kept in the peers file (the peer invite adds to
    // it; a runner that leaves the site is dropped); `infra.sshPeers` moves into it once.
    const peersFile = peersPath(keyFile, cfg.name)
    const peers = await loadPeers(peersFile, cfg.infra.sshPeers, log)
    log(`yoda-runner: ssh peers (${peersFile}): ${peers.length ? peers.join(', ') : 'none (seals only to its own key; a second runner joins with yoda-runner ssh invite)'}`)
    const infra = cfg.infra
    const px = infra.proxmoxSnapshot
    const reader = credentialReader(infra, process.env)
    const proxmox = px ? proxmoxClient({ url: px.url, verifyTls: px.verifyTls, caFile: infra.caFile, token: () => reader(px.credential, `${px.url.replace(/\/+$/, '')}/api2/json`) }) : undefined
    const opsLogDir = infra.opsLogDir ?? join(dirname(keyFile), `infra-ops-logs-${cfg.name}`)
    // Old days go at start-up and daily, also on a runner that gets no ops jobs (security review of #214, N7).
    pruneOpsLog(opsLogDir)
    setInterval(() => pruneOpsLog(opsLogDir), 86_400_000).unref()
    return { key, tools: DEFAULT_TOOLS, parallel: infra.sshParallel, peers, peersFile, log, generations: fileGenerations(generationsPath(keyFile)), opsLogDir, proxmox, look: infra.look }
  } catch (err) {
    log(`yoda-runner: ssh jobs are off: ${err instanceof McpToolError ? err.message : shortError(err)}`)
    return undefined
  }
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })

/**
 * Unattended mode over every instance: one poll loop per instance, each with its own core connection and its own
 * `maxConcurrent`, all sharing `maxConcurrent` slots. An instance whose core cannot be reached is retried every
 * `pollSeconds` (a rejected token ends that instance); an instance that stops (revoked, on demand, personal
 * subscription) leaves the others running. When this machine cannot work tasks at all (exit 3, e.g. the executor
 * is missing) every loop stops. Returns 3 for that, else the first non-zero exit of an instance, else 0.
 */
export async function runInstances(deps: InstanceDeps): Promise<number> {
  const slots = deps.slots ?? new Slots(deps.maxConcurrent)
  const all = new AbortController()
  const signal = deps.signal ? AbortSignal.any([deps.signal, all.signal]) : all.signal
  const sleep = deps.sleep ?? defaultSleep
  const many = deps.instances.length > 1

  const one = async (cfg: RunnerConfig): Promise<number> => {
    const log = many ? (l: string) => deps.log(`[${cfg.name}] ${l}`) : deps.log
    let core: CoreClient | null = null
    while (!signal.aborted && !core) {
      try {
        core = await deps.connect(cfg)
      } catch (err) {
        if (err instanceof McpToolError && err.code === 'unauthorized') {
          log('yoda-runner: core rejected the runner token (revoked or wrong); this instance stops (yoda-runner doctor)')
          return 1
        }
        log(`yoda-runner: cannot reach ${cfg.coreUrl} (${shortError(err)}); retrying in ${cfg.pollSeconds} s`)
        await sleep(cfg.pollSeconds * 1000, signal)
      }
    }
    if (!core) return 0
    try {
      // An infra runner works no tasks: it collects its sources instead (core gives it only the collector tools).
      if (await core.isInfraRunner()) {
        deps.infra?.onContact?.()
        const ssh = await (deps.ssh ?? defaultSsh)(cfg, core, log)
        return await infraLoop({ cfg, core, collectors: deps.collectors?.(cfg) ?? collectorDeps(cfg, process.env), steps: deps.steps?.(cfg) ?? stepDeps(cfg, process.env), ssh, log, signal, sleep, slots, ...deps.infra })
      }
      log(`yoda-runner: polling ${cfg.coreUrl} every ${cfg.pollSeconds} s (up to ${cfg.maxConcurrent} at once)`)
      const code = await startLoop({ cfg, core, executor: deps.executor(cfg), log, signal, slots, sleep: deps.sleep, now: deps.now, syncRepos: deps.syncRepos })
      if (code === EXIT_ENVIRONMENT) all.abort()
      else if (code !== 0 && many) log(`yoda-runner: this instance stopped (exit ${code}); the others keep working`)
      return code
    } finally {
      await core.close().catch(() => undefined)
    }
  }

  if (many) deps.log(`yoda-runner: ${deps.instances.length} instances, up to ${deps.maxConcurrent} tasks at once in all`)
  const codes = await Promise.all(deps.instances.map(one))
  if (codes.includes(EXIT_ENVIRONMENT)) return EXIT_ENVIRONMENT
  return codes.find((c) => c !== 0) ?? 0
}
