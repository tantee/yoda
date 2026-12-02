import { readFileSync } from 'node:fs'
import type { CollectorSource, SnapshotResult } from '@yoda/shared'
import type { InfraConfig, RunnerConfig } from '../config.js'
import { McpToolError, type CoreClient } from '../core.js'
import { COLLECTORS, type CollectorDeps } from './collectors.js'
import { httpGetJson, short } from './http.js'

/**
 * The infra runner (infra assets §5.4): asks core which sources are due, reads each with its collector and reports a
 * snapshot. No AI model runs here, so nothing reaches an AI provider. Credentials are read on this machine by name
 * (`infra.credentials`) and never sent to core.
 */

/** A named credential: from an environment variable or a private file (first line). */
export function credentialReader(infra: InfraConfig | undefined, env: NodeJS.ProcessEnv): (name: string) => string | null {
  return (name) => {
    const c = infra?.credentials[name]
    if (!c) return null
    if ('env' in c) return env[c.env]?.trim() || null
    try {
      return readFileSync(c.file, 'utf8').split('\n')[0]!.trim() || null
    } catch {
      return null
    }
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
  const { sources } = await core.infraListSources({ dueOnly: !opts.all })
  const out: CollectOutcome[] = []
  for (const source of sources) {
    if (opts.signal?.aborted) break
    let snapshot
    try {
      snapshot = await COLLECTORS[source.kind](source, deps)
    } catch (err) {
      const error = short(err)
      log(`yoda-runner: ${source.kind} "${source.label}": failed (${error})`)
      await core.reportInfraSnapshot({ sourceId: source.sourceId, complete: false, items: [], error }).catch(() => undefined)
      out.push({ source, error })
      continue
    }
    const result = await core.reportInfraSnapshot({ sourceId: source.sourceId, complete: snapshot.complete, items: snapshot.items, error: null })
    log(
      `yoda-runner: ${source.kind} "${source.label}": ${result.seen} seen, ${result.created} new, ${result.updated} changed, ${result.missing} missing, ${result.drifted} drifted` +
        (snapshot.complete ? '' : ' (partial: nothing marked missing)') +
        (result.rejected.length ? `; dropped as secret-looking: ${result.rejected.join(', ')}` : ''),
    )
    out.push({ source, result })
  }
  return out
}

/**
 * Polls core for due sources every `infra.pollMinutes` until `signal` aborts. A refused token ends the loop (exit 1);
 * other errors are logged and retried at the next poll.
 */
export async function infraLoop(deps: {
  cfg: RunnerConfig
  core: CoreClient
  collectors: CollectorDeps
  log: (l: string) => void
  signal?: AbortSignal
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}): Promise<number> {
  const every = (deps.cfg.infra?.pollMinutes ?? 15) * 60_000
  deps.log(`yoda-runner: infra runner: collecting due sources from ${deps.cfg.coreUrl} every ${every / 60_000} min`)
  while (!deps.signal?.aborted) {
    try {
      await collectOnce(deps.core, deps.collectors, deps.log, { signal: deps.signal })
    } catch (err) {
      if (err instanceof McpToolError && (err.code === 'unauthorized' || err.code === 'runner_revoked')) {
        deps.log('yoda-runner: core rejected the runner token (revoked or wrong); the infra loop stops')
        return 1
      }
      deps.log(`yoda-runner: infra collect failed (${err instanceof McpToolError ? err.message : short(err)}); retrying at the next poll`)
    }
    await deps.sleep(every, deps.signal)
  }
  return 0
}
