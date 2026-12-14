import { RunSessionPost, type LiveEvent } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { HttpError, notFound, requireStaff } from '../auth/plugin.js'
import { authenticateRunner } from '../runners/records.js'
import { and, eq } from 'drizzle-orm'
import { ORIGINAL_LOOKUP_LIMITS, originalForReader, takeRequest, toTeamLanguage, TRANSLATE_REQUEST_LIMITS } from '../ai/language.js'
import { translationWithheld } from '../defects/ai-view.js'
import { staffSeesProject } from '../work/queries.js'
import { runSessionEvents } from '../db/schema.js'
import { getRunSession, listAgentTaskRuns, listTaskRuns, storeSessionSteps, visibleRun } from '../runners/session.js'

const IdParams = z.object({ id: z.string().uuid() })
const AfterQuery = z.object({ after: z.coerce.number().int().min(0).default(0) })
const PING_MS = 25_000
const TranslateBody = z.object({ seq: z.number().int().min(1) })
const OriginalBody = z.object({ text: z.string().min(1).max(60000) })
/** Session steps a person may read in the team language: the agent's words, errors and its result. */
const TRANSLATABLE = new Set(['text', 'result', 'error'])
/** A batch of at most 100 steps of at most 4000 characters (UTF-8, plus JSON escapes). */
const BODY_LIMIT = 2 * 1024 * 1024

/**
 * A run's session ("การทำงานของ agent"): the runner posts steps with its token; staff who see the task read them
 * and follow them live on a stream of their own (never `/stream`: steps come every few seconds).
 */
export function runSessionRoutes(app: FastifyInstance): void {
  const open = new Set<() => void>()
  app.addHook('preClose', async () => {
    for (const cleanup of [...open]) cleanup()
  })

  // Runner token (like /runner/info and /mcp), never a Keycloak token.
  app.post('/runner/runs/:id/session', { config: { public: true }, bodyLimit: BODY_LIMIT }, async (request) => {
    if (!app.deps.config.mcpEnabled) throw notFound()
    const rc = await authenticateRunner(app.deps.db, request.headers.authorization)
    if (!rc) throw new HttpError(401, { error: 'unauthorized' })
    const { id } = IdParams.parse(request.params)
    return storeSessionSteps(app.deps, rc, id, RunSessionPost.parse(request.body))
  })

  app.get('/tasks/:id/runs', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listTaskRuns(app.deps.db, request.me, id)
  })

  app.get('/agent-tasks/:id/runs', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listAgentTaskRuns(app.deps.db, request.me, id)
  })

  app.get('/runs/:id/session', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { after } = AfterQuery.parse(request.query)
    return getRunSession(app.deps.db, request.me, id, after)
  })

  /**
   * 1.84.0: one step of the session (the agent's words or its result, in the working language) in the team language,
   * on demand: a cached fast-model call billed to the project. `translated: false` when it needed none.
   */
  app.post('/runs/:id/session/translate', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { seq } = TranslateBody.parse(request.body)
    const { place } = await visibleRun(app.deps.db, request.me, id)
    const [step] = await app.deps.db
      .select({ kind: runSessionEvents.kind, text: runSessionEvents.text })
      .from(runSessionEvents)
      .where(and(eq(runSessionEvents.runId, id), eq(runSessionEvents.seq, seq)))
    if (!step || !TRANSLATABLE.has(step.kind) || !step.text.trim()) throw notFound()
    // A sensitive or production-site defect's run: its words stay out of core's AI (finding 6).
    if (await translationWithheld(app.deps.db, place.workItemId)) return { text: step.text, translated: false }
    // Limited per person and per run, counted in the database (every core process sees the same), on top of the cache,
    // the single flight and the daily cap, of which one person gets only a share (security reviews of PR #166).
    const actor = `person:${request.me.id}`
    const r = await takeRequest(app.deps.db, { kind: 'request', actor, limits: TRANSLATE_REQUEST_LIMITS.person, runId: id, runLimits: TRANSLATE_REQUEST_LIMITS.run, projectId: place.projectId })
    if (!r.ok) throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    const text = await toTeamLanguage(app.deps, { projectId: place.projectId, taskId: place.taskId, runId: id, actor, text: step.text, feature: 'session', keepOriginal: false })
    return { text, translated: text !== step.text }
  })

  /**
   * 1.84.0: the original of a text core translated (the portal's "show original" toggle), for staff. Only the one
   * core kept under the text's mark, for this exact text, in a project the reader sees as staff; `{ original: null }`
   * for any other (a forged or copied mark, an edited text). Rate limited per person (security re-review of PR #166, D).
   */
  app.post('/translations/original', async (request) => {
    requireStaff(request)
    const { text } = OriginalBody.parse(request.body)
    const me = request.me
    const r = await takeRequest(app.deps.db, { kind: 'lookup', actor: `person:${me.id}`, limits: ORIGINAL_LOOKUP_LIMITS })
    if (!r.ok) throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    return { original: await originalForReader(app.deps.db, me, text, (projectId) => staffSeesProject(app.deps.db, me, projectId)) }
  })

  /** Server-sent events: `event: session` with `{ runId, events }` for each batch the runner sends. */
  app.get('/runs/:id/session/stream', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await visibleRun(app.deps.db, request.me, id)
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
    const writable = () => !closed && !raw.writableEnded && !raw.destroyed
    const unsubscribe = app.deps.bus.subscribe((e: LiveEvent) => {
      if (e.type !== 'run.session' || (e.payload as { runId?: unknown } | undefined)?.runId !== id) return
      if (writable()) raw.write(`event: session\ndata: ${JSON.stringify(e.payload)}\n\n`)
    })
    const ping = setInterval(() => {
      if (writable()) raw.write(': ping\n\n')
    }, PING_MS)
    const expiry = setTimeout(() => cleanup(), Math.min(2 ** 31 - 1, Math.max(0, request.tokenExp - Date.now())))
    function cleanup() {
      closed = true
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
