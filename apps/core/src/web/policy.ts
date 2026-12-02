import type { WebPolicy } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { Config } from '../config.js'
import type { Db, Tx } from '../db/client.js'
import { projects } from '../db/schema.js'

/**
 * The web rules for one AI call (D6): on by default; off for the whole department (System settings → Web), for a
 * project (its PM), for "Do not send to AI" projects, and for anything a requester reads. The domain lists add up:
 * the department's and the project's blocklists both apply, and so does each non-empty allowlist.
 */
export async function webPolicy(
  db: Db | Tx,
  config: Pick<Config, 'webEnabled' | 'webBlockedDomains' | 'webAllowedDomains'>,
  opts: { projectId: string | null; requester?: boolean },
): Promise<WebPolicy> {
  const blocked = [...(config.webBlockedDomains ?? [])]
  const allowed = [config.webAllowedDomains ?? []]
  const off = (why: string): WebPolicy => ({ enabled: false, off: why, blocked, allowed })
  if (opts.requester) return off('requester')
  if (config.webEnabled === false) return off('off_department')
  if (opts.projectId) {
    const [p] = await db
      .select({ noAi: projects.noAi, web: projects.webEnabled, blocked: projects.webBlockedDomains, allowed: projects.webAllowedDomains })
      .from(projects)
      .where(eq(projects.id, opts.projectId))
    if (!p || p.noAi) return off('no_ai')
    if (!p.web) return off('off_project')
    blocked.push(...p.blocked)
    allowed.push(p.allowed)
  }
  return { enabled: true, off: null, blocked, allowed }
}
