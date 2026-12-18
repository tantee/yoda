import type { FastifyInstance } from 'fastify'
import type { LiveEvent, Me } from '@yoda/shared'
import { requireSignedIn } from '../auth/plugin.js'
import { canSeeConversation } from '../chat/service.js'
import type { Db } from '../db/client.js'
import { canSeeProject } from '../work/queries.js'
import { viewerClosed, viewerOpened } from '../live/viewers.js'

const PING_MS = 25_000

/**
 * 1.98.0 (security review of #193, L3): the teammates' presence, the running turn and the screen locks go to the
 * project's staff several times a minute; each stream remembers its project check for these for a few seconds instead
 * of asking the database per event. They carry ids and names only. An AI turn's progress (its plan, steps and
 * reasoning) is checked per event, so a person who loses the project stops getting it at once (re-review N2, 1.98.1).
 */
export const FREQUENT = new Set<string>(['workspace.presence', 'workspace.turn', 'workspace.screen_lock'])
const SEEN_MS = 15_000
type SeenCache = Map<string, { ok: boolean; at: number }>
async function seenProject(db: Db, me: Me, projectId: string, seen: SeenCache): Promise<boolean> {
  const hit = seen.get(projectId)
  if (hit && Date.now() - hit.at < SEEN_MS) return hit.ok
  const ok = await canSeeProject(db, me, projectId)
  if (seen.size > 200) seen.clear()
  seen.set(projectId, { ok, at: Date.now() })
  return ok
}

export function streamRoutes(app: FastifyInstance): void {
  const open = new Set<() => void>()

  // Fastify's close waits for connections; end live streams so shutdown doesn't hang.
  app.addHook('preClose', async () => {
    for (const cleanup of [...open]) cleanup()
  })

  app.get('/stream', async (request, reply) => {
    // Open to requesters too: `deliverable` limits them to their own conversations and person-addressed events.
    requireSignedIn(request)
    const { bus, db } = app.deps
    const me = request.me
    const raw = reply.raw
    reply.hijack()
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    raw.write(': connected\n\n')
    let closed = false
    viewerOpened(me.id)
    const seen: SeenCache = new Map()
    const writable = () => !closed && !raw.writableEnded && !raw.destroyed
    const unsubscribe = bus.subscribe((e: LiveEvent) => {
      // Serialize deliveries so events keep their publish order.
      chain = chain.then(async () => {
        if (!writable()) return
        try {
          if (!(await deliverable(db, me, e, seen))) return
          if (writable()) raw.write(`event: live\ndata: ${JSON.stringify(e)}\n\n`)
        } catch (err) {
          app.log.error(err, 'stream delivery failed')
        }
      })
    })
    let chain: Promise<void> = Promise.resolve()
    const ping = setInterval(() => {
      if (writable()) raw.write(': ping\n\n')
    }, PING_MS)
    const expiry = setTimeout(() => cleanup(), Math.min(2 ** 31 - 1, Math.max(0, request.tokenExp - Date.now())))

    // Single exit path: expiry, server close, client close and socket errors all end up here.
    function cleanup() {
      if (closed) return
      closed = true
      viewerClosed(me.id)
      unsubscribe()
      clearInterval(ping)
      clearTimeout(expiry)
      open.delete(cleanup)
      if (!raw.writableEnded && !raw.destroyed) raw.end()
    }
    open.add(cleanup)
    raw.on('close', cleanup)
    raw.on('error', cleanup)
    request.raw.on('close', cleanup)
  })
}

/**
 * Who receives an event, by its most specific address: a conversation → whoever can see that conversation;
 * a person → only that person; otherwise the project → staff who can see it (requesters never get project events).
 * A department discussion's events (no project) go to all staff.
 */
export async function deliverable(db: Db, me: Me, e: LiveEvent, seen?: SeenCache): Promise<boolean> {
  // A run's session steps go to its own stream only (routes/run-sessions.ts): too frequent for every page.
  if (e.type === 'run.session') return false
  if (e.conversationId) return canSeeConversation(db, me, e.conversationId)
  if (e.personId) return e.personId === me.id
  // An agentic step's progress (1.63.0): a department discussion's brief goes to all staff, a project's below.
  if (e.type === 'ai_step.progress' && !e.projectId) return me.isStaff
  if (e.projectId) return me.isStaff && (seen && FREQUENT.has(e.type) ? seenProject(db, me, e.projectId, seen) : canSeeProject(db, me, e.projectId))
  if (e.type.startsWith('discussion.')) return me.isStaff
  return false
}
