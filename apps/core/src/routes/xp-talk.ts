import { KnowledgeSharePut, SurfaceFileQuery, XpQuestionAnswer, XpQuestionAsk, XpQuestionConvert } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { setShare } from '../knowledge/service.js'
import { answerQuestion, askProject, convertQuestion, getQuestion, openQuestionsForMe, questionPanels, withdrawQuestion } from '../relations/questions.js'
import { publishedSurface, surfaceFile } from '../relations/surface.js'
import { runWork, type WorkCtx } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * Work across projects phase C (1.112.0, docs/design/2026-12-19-cross-project.md §7): another project's published
 * surface for people, questions to another project (asked, answered, turned into a request, withdrawn), and who
 * outside a project may read one of its knowledge entries.
 */
export function xpTalkRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const work = <T>(me: { id: string }, fn: (ctx: WorkCtx) => Promise<T>) => runWork(app.deps, { id: me.id, kind: 'person' }, fn)

  /** What project `:id` publishes, as the reader may see it (any staff member who may see it in the directory). */
  app.get('/projects/:id/published', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return publishedSurface(db(), request.me, id)
  })

  /** One contract file of project `:id` at its published version (secrets masked; audited). */
  app.get('/projects/:id/published/file', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const q = SurfaceFileQuery.parse(request.query)
    return surfaceFile(app.deps, request.me, id, q.repoId, q.path)
  })

  /** Asks project `:id` from `fromProjectId` (any staff member of that project; 20 a day per person). */
  app.post('/projects/:id/xp-questions', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = XpQuestionAsk.parse(request.body)
    const me = request.me
    return reply.status(201).send(await work(me, (ctx) => askProject(ctx, me, id, body)))
  })

  /** Questions to the project and from it (members and admins). */
  app.get('/projects/:id/xp-questions', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return questionPanels(db(), request.me, id)
  })

  /** Open questions to the projects the reader answers for (their คำถามถึงฉัน). */
  app.get('/me/xp-questions', async (request) => {
    requireStaff(request)
    return openQuestionsForMe(db(), request.me)
  })

  app.get('/xp-questions/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getQuestion(db(), request.me, id)
  })

  app.post('/xp-questions/:id/answer', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = XpQuestionAnswer.parse(request.body)
    const me = request.me
    await work(me, (ctx) => answerQuestion(ctx, me, id, body))
    return reply.status(204).send()
  })

  app.post('/xp-questions/:id/convert', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = XpQuestionConvert.parse(request.body)
    const me = request.me
    return reply.status(201).send(await work(me, (ctx) => convertQuestion(ctx, me, id, body)))
  })

  app.post('/xp-questions/:id/withdraw', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await work(me, (ctx) => withdrawQuestion(ctx, me, id))
    return reply.status(204).send()
  })

  /** Who outside the project reads the entry (D11): a PM of its project or an admin. */
  app.put('/knowledge/:id/share', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { share } = KnowledgeSharePut.parse(request.body)
    const me = request.me
    await work(me, (ctx) => setShare(ctx, me, id, share))
    return reply.status(204).send()
  })
}
