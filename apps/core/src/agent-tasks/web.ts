import type { FetchUrlInput, WebSearchInput } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { invalidState } from '../auth/plugin.js'
import type { AiGateway } from '../ai/gateway.js'
import { webLookups } from '../db/schema.js'
import type { RunnerCtx } from '../runners/claims.js'
import type { RunnerWorkDeps } from '../runners/work.js'
import type { OutboundPolicy } from '../settings/outbound.js'
import { createWebLookup, type WebLookup } from '../web/lookup.js'
import { fetchUrlOutput, webSearchOutput } from '../web/tools.js'
import { webPolicy } from '../web/policy.js'
import { liveAgentRun } from './runs.js'

/**
 * The URLs each live agent run's searches returned, so fetching one is not run through the URL filter (the model did
 * not write it). In memory and bounded: after a restart, or on another core instance, such a URL is filtered like
 * one the model wrote, which only refuses more.
 */
const KNOWN_RUNS_MAX = 200
const KNOWN_URLS_MAX = 200
const knownUrls = new Map<string, Set<string>>()
function knownFor(runId: string): Set<string> {
  let set = knownUrls.get(runId)
  if (set) {
    knownUrls.delete(runId)
    knownUrls.set(runId, set)
  } else {
    set = new Set()
    knownUrls.set(runId, set)
    while (knownUrls.size > KNOWN_RUNS_MAX) knownUrls.delete(knownUrls.keys().next().value!)
  }
  while (set.size > KNOWN_URLS_MAX) set.delete(set.values().next().value!)
  return set
}

/** Web lookups one agent run may make (each search is billed to the project). */
export const AGENT_WEB_LIMITS = { searches: 10, fetches: 30 }

export type AgentWebDeps = RunnerWorkDeps & {
  ai?: Pick<AiGateway, 'embed' | 'guardWeb' | 'billWebSearch' | 'nativeWebSearch' | 'hasNativeWebSearch'> | null
  outbound?: OutboundPolicy
  searchUrls?: { brave?: string; tavily?: string }
}

/**
 * The run's web access (D6): only for an agent task that allows the web, under the project's and department's
 * switches and domain lists; logged against the run, billed to the project. `web_off` otherwise.
 */
async function runLookup(deps: AgentWebDeps, rc: RunnerCtx, runId: string): Promise<WebLookup> {
  const { run, task } = await liveAgentRun(deps, rc, runId)
  if (!task.web || !deps.ai) throw invalidState('web_off')
  const policy = await webPolicy(deps.db, deps.config, { projectId: task.projectId })
  if (!policy.enabled) throw invalidState('web_off')
  const counts = await deps.db
    .select({ kind: webLookups.kind, n: sql<number>`count(*)::int` })
    .from(webLookups)
    .where(and(eq(webLookups.agentRunId, run.id)))
    .groupBy(webLookups.kind)
  const n = (k: string) => counts.find((c) => c.kind === k)?.n ?? 0
  return createWebLookup(
    { db: deps.db, ai: deps.ai, config: deps.config, outbound: deps.outbound, searchUrls: deps.searchUrls },
    {
      policy,
      billing: { projectId: task.projectId },
      projectId: task.projectId,
      personId: rc.owner.id,
      agentRunId: run.id,
      via: 'agent',
      done: { searches: n('search'), fetches: n('fetch') },
      limits: AGENT_WEB_LIMITS,
      known: knownFor(run.id),
    },
  )
}

export async function agentWebSearch(deps: AgentWebDeps, rc: RunnerCtx, input: WebSearchInput) {
  return webSearchOutput(await (await runLookup(deps, rc, input.runId)).search(input.query))
}

export async function agentFetchUrl(deps: AgentWebDeps, rc: RunnerCtx, input: FetchUrlInput) {
  return fetchUrlOutput(await (await runLookup(deps, rc, input.runId)).fetch(input.url))
}
