import { TaskKudosList } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireSignedIn } from '../auth/plugin.js'
import { taskKudosFor } from '../motivation/kudos.js'
import { myStats } from '../motivation/stats.js'
import { taskTips } from '../motivation/tips.js'
import { requireTaskVisible } from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * Task views phase D (D9, D10): the caller's own progress, the kudos on a task they may read, and learning tips.
 * Privacy is enforced here: stats and badges exist only as `/me/stats` (no person parameter anywhere), and a task's
 * kudos list holds only the caller's own (received or given) unless they are a PM of the project.
 */
export function motivationRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/me/stats', async (request) => {
    requireSignedIn(request)
    return myStats(db(), request.me)
  })

  app.get('/tasks/:id/kudos', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id, { requesterTask: true })
    return TaskKudosList.parse({ kudos: await taskKudosFor(db(), request.me, id) })
  })

  // Tips link to knowledge entries, which only staff read.
  app.get('/tasks/:id/tips', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return taskTips(db(), request.me, id)
  })
}
