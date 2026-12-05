import {
  ManualTagInput,
  MergePlanInput,
  ReleaseCreate,
  ReleaseHold,
  ReleaseItemsAdd,
  ReleasePatch,
  ReleaseTagInput,
  StreamCreate,
  StreamPatch,
} from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { draftChangelog } from '../releases/changelog.js'
import { addItems, confirmPlan, createRelease, freezeRelease, holdItem, patchRelease, recordManualTag, removeItem, stopMerge, tagRelease } from '../releases/service.js'
import { listReleases, releaseView } from '../releases/view.js'
import { updateBranch } from '../streams/health.js'
import { createStream, createStreamBranch, getStream, listStreams, patchStream } from '../streams/service.js'
import { runWork } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })
const ItemParams = z.object({ id: z.string().uuid(), workItemId: z.string().uuid() })

/** Large projects phase C: streams (D1/D2/D3), branch health and update (D4), releases (D6/D7). Staff only. */
export function streamReleaseRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const asPerson = (id: string) => ({ id, kind: 'person' as const })

  /* ------------------------------------------------------------ streams */
  app.get('/projects/:id/streams', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listStreams(db(), request.me, id)
  })

  app.post('/projects/:id/streams', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = StreamCreate.parse(request.body)
    const me = request.me
    const sid = await runWork(app.deps, asPerson(me.id), (ctx) => createStream(ctx, me, id, body))
    return reply.status(201).send(await getStream(db(), me, sid))
  })

  app.patch('/streams/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = StreamPatch.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => patchStream(ctx, me, id, body))
    return getStream(db(), me, id)
  })

  /** D3: creates `stream/<key>` on every repo of the project (stream mode). → per-repo results and the stream. */
  app.post('/streams/:id/branch', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const repos = await createStreamBranch(app.deps, request.me, id)
    return { repos, stream: await getStream(db(), request.me, id) }
  })

  /** D4: merges the target branch into the merge request's branch on the host. */
  app.post('/merge-requests/:id/update-branch', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return updateBranch(app.deps, request.me, id)
  })

  /* ----------------------------------------------------------- releases */
  app.get('/projects/:id/releases', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listReleases(db(), request.me, id)
  })

  app.post('/projects/:id/releases', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ReleaseCreate.parse(request.body ?? {})
    const me = request.me
    const rid = await runWork(app.deps, asPerson(me.id), (ctx) => createRelease(ctx, me, id, body))
    return reply.status(201).send(await releaseView(db(), me, rid))
  })

  app.get('/releases/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return releaseView(db(), request.me, id)
  })

  app.patch('/releases/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ReleasePatch.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => patchRelease(ctx, me, id, body))
    return releaseView(db(), me, id)
  })

  app.post('/releases/:id/items', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ReleaseItemsAdd.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => addItems(ctx, me, id, body))
    return releaseView(db(), me, id)
  })

  app.delete('/releases/:id/items/:workItemId', async (request) => {
    requireStaff(request)
    const { id, workItemId } = ItemParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => removeItem(ctx, me, id, workItemId))
    return releaseView(db(), me, id)
  })

  app.post('/releases/:id/items/:workItemId/hold', async (request) => {
    requireStaff(request)
    const { id, workItemId } = ItemParams.parse(request.params)
    const body = ReleaseHold.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => holdItem(ctx, me, id, workItemId, body.reason))
    return releaseView(db(), me, id)
  })

  app.delete('/releases/:id/items/:workItemId/hold', async (request) => {
    requireStaff(request)
    const { id, workItemId } = ItemParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => holdItem(ctx, me, id, workItemId, null))
    return releaseView(db(), me, id)
  })

  app.post('/releases/:id/freeze', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const repos = await freezeRelease(app.deps, request.me, id)
    return { repos, view: await releaseView(db(), request.me, id) }
  })

  /** D6: the person's confirmed merge plan; Yoda then merges in that order (job `release-merge`). */
  app.post('/releases/:id/merge', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = MergePlanInput.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => confirmPlan(ctx, me, id, body))
    return releaseView(db(), me, id)
  })

  app.post('/releases/:id/merge/stop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => stopMerge(ctx, me, id))
    return releaseView(db(), me, id)
  })

  /** D7: Yoda's changelog draft (not saved: the person edits it and confirms it with the tag, or saves it). */
  app.post('/releases/:id/changelog-draft', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return draftChangelog(app.deps, request.me, id)
  })

  app.post('/releases/:id/tag', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ReleaseTagInput.parse(request.body)
    const repos = await tagRelease(app.deps, request.me, id, body)
    return { repos, view: await releaseView(db(), request.me, id) }
  })

  app.post('/releases/:id/tags/manual', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = ManualTagInput.parse(request.body)
    await recordManualTag(app.deps, request.me, id, body)
    return releaseView(db(), request.me, id)
  })
}
