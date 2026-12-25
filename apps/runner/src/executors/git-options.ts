import { join } from 'node:path'
import type { GitGuardOptions } from '../git-guard.js'
import { committedEnv } from '../supervisor.js'
import type { ExecutorInput } from './types.js'

/** How the run's git is guarded (git-guard.ts): a code run's own repository, or an agent task's read-only checkouts. */
export function gitGuardOptions(input: Pick<ExecutorInput, 'dir' | 'agent' | 'code'>): GitGuardOptions {
  if (input.code) return { repo: input.dir, ...(input.code.gitBroker ? { broker: input.code.gitBroker } : {}) }
  if (!input.agent) return {}
  const repos = (input.agent.repoDirs ?? []).map((d) => {
    const dir = join(input.dir, d)
    const env = committedEnv(dir)
    // Not readable counts as "it holds one".
    return { dir, env: typeof env === 'string' || env.length > 0 }
  })
  // A task that may run commands (or write one repository) may use git in folders of its own, as its tests do.
  return { readOnly: { strict: !input.agent.exec && !input.agent.write, repos } }
}
