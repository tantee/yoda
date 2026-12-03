import type { RunnerConfig } from './config.js'
import { McpToolError, type CoreClient } from './core.js'
import type { Executor } from './executors/index.js'
import type { CollectorDeps } from './infra/collectors.js'
import { collectorDeps, infraLoop, stepDeps } from './infra/loop.js'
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
  /** How infra collectors reach their sources (tests replace it). */
  collectors?: (cfg: RunnerConfig) => CollectorDeps
  /** Infra change steps (tests pass fakes). */
  steps?: (cfg: RunnerConfig) => StepDeps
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
  const slots = new Slots(deps.maxConcurrent)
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
        return await infraLoop({ cfg, core, collectors: deps.collectors?.(cfg) ?? collectorDeps(cfg, process.env), steps: deps.steps?.(cfg) ?? stepDeps(cfg, process.env), log, signal, sleep })
      }
      log(`yoda-runner: polling ${cfg.coreUrl} every ${cfg.pollSeconds} s (up to ${cfg.maxConcurrent} at once)`)
      const code = await startLoop({ cfg, core, executor: deps.executor(cfg), log, signal, slots, sleep: deps.sleep, now: deps.now })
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
