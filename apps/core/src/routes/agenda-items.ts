import { AgendaItemCreate, AgendaItemPatch, DecisionRecordConfirm, DecisionReplace, DeckGenerate, RelatedDecisionsQuery, DeckSave, TopicActionClose, TopicActionCreate, TopicActionPatch, TopicClose, type Deck } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { notFound, requireStaff } from '../auth/plugin.js'
import { agendaItems, discussions, projects, topicActions } from '../db/schema.js'
import { canSeeProject } from '../work/queries.js'
import { confirmDecisionRecord, dropDecisionRecord, relatedDecisions, replaceDecision, requestDecisionRecord, topicKnowledge } from '../discussions/decision-records.js'
import { addTopicToAgenda, getAgendaItem, listTopicItems, meetingItems, patchAgendaItem, removeAgendaItem, visibleItem } from '../discussions/agenda-items.js'
import { deckToPptx, PPTX_DECK_IMAGE_BYTES, PPTX_IMAGE_MAX_BYTES, type DeckImage } from '../discussions/deck-pptx.js'
import {
  currentDeck,
  deckImages,
  deckResponse,
  generateDeck,
  getVersion,
  listVersions,
  meetingDeck,
  requestDeck,
  restoreVersion,
  saveDeck,
  topicFiles,
  topicWithheld,
} from '../discussions/decks.js'
import { requireDiscussionVisible } from '../discussions/queries.js'
import { runWork } from '../work/context.js'
import {
  addAction,
  cancelAction,
  closeTopic,
  completeAction,
  confirmAction,
  followUpSlides,
  meetingActionsView,
  myActions,
  patchAction,
  proposeAgain,
  rejectAction,
  topicActionsView,
} from '../discussions/actions.js'

const IdParams = z.object({ id: z.string().uuid() })
const SlideParams = z.object({ id: z.string().uuid(), key: z.string().regex(/^[a-z0-9-]{1,24}$/) })
const VersionParams = z.object({ id: z.string().uuid(), v: z.coerce.number().int().min(1) })
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** The whole stream, or null as soon as it passes `max` bytes (the rest is not read). */
async function readAll(stream: NodeJS.ReadableStream, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let n = 0
  for await (const c of stream) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string)
    n += b.length
    if (n > max) {
      ;(stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.()
      return null
    }
    chunks.push(b)
  }
  return Buffer.concat(chunks)
}

/** A plain ASCII file name for old clients (`filename=`): letters, digits and dashes, else `deck.pptx`. */
export function pptxAsciiName(title: string): string {
  const base = title.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return `${base || 'deck'}.pptx`
}

/** The download header: an ASCII `filename=` and the UTF-8 `filename*=` (Thai titles). */
export function pptxDisposition(title: string): string {
  return `attachment; filename="${pptxAsciiName(title)}"; filename*=UTF-8''${encodeURIComponent(pptxName(title))}`
}

/** A file name from a title: letters (Thai too), digits and dashes. */
export function pptxName(title: string): string {
  const base = title.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return `${base || 'deck'}.pptx`
}

/** Topic → meeting agenda item → deck (1.58). Staff only: requesters get 403 on every route, before any lookup. */
export function agendaItemRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const withheldOf = (d: Parameters<typeof topicWithheld>[1]) => topicWithheld(db(), d)

  async function sendPptx(reply: FastifyReply, me: Parameters<typeof deckImages>[1], deck: Deck) {
    const found = await deckImages(db(), me, deck)
    const images = new Map<string, DeckImage>()
    // Read no more than the file can hold: each picture up to its limit, all of them up to the deck's.
    let budget = PPTX_DECK_IMAGE_BYTES
    for (const [id, f] of found) {
      if (budget <= 0) break
      try {
        const data = await readAll(await app.deps.storage.get(f.storageKey), Math.min(PPTX_IMAGE_MAX_BYTES, budget))
        if (!data) continue
        budget -= data.length
        images.set(id, { data, contentType: f.contentType })
      } catch {
        // A missing object: the slide is drawn without its picture.
      }
    }
    const buf = await deckToPptx(deck, images)
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', pptxDisposition(deck.title))
      .send(buf)
  }

  app.get('/discussions/:id/agenda-items', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listTopicItems(db(), request.me, id, withheldOf)
  })

  app.post('/discussions/:id/agenda-items', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AgendaItemCreate.parse(request.body)
    const me = request.me
    const itemId = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const created = await addTopicToAgenda(ctx, me, id, body)
      if (body.makeDeck) await requestDeck(ctx, app.deps, me, created, { slideKey: null, instruction: '' })
      return created
    })
    return reply.status(201).send(await getAgendaItem(db(), me, itemId, withheldOf))
  })

  app.get('/agendas/:id/agenda-items', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return meetingItems(db(), request.me, id, withheldOf)
  })

  app.get('/agenda-items/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getAgendaItem(db(), request.me, id, withheldOf)
  })

  app.patch('/agenda-items/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = AgendaItemPatch.parse(request.body)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => patchAgendaItem(ctx, me, id, body))
    return getAgendaItem(db(), me, id, withheldOf)
  })

  app.delete('/agenda-items/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => removeAgendaItem(ctx, me, id))
    return reply.status(204).send()
  })

  /** The topic's files a slide may show (images) and the AI reads (unless marked "do not send to AI"). */
  app.get('/agenda-items/:id/files', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { d } = await visibleItem(db(), request.me, id)
    const files = await topicFiles(db(), d)
    return files.map((f) => ({ id: f.id, fileName: f.fileName, contentType: f.contentType, noAi: f.noAi, image: IMAGE_TYPES.has(f.contentType) }))
  })

  app.get('/discussions/:id/files', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [d] = await db().select().from(discussions).where(eq(discussions.id, id))
    if (!d) throw notFound()
    await requireDiscussionVisible(db(), request.me, d)
    const files = await topicFiles(db(), d)
    return files.map((f) => ({ id: f.id, fileName: f.fileName, contentType: f.contentType, noAi: f.noAi, image: IMAGE_TYPES.has(f.contentType) }))
  })

  app.get('/agenda-items/:id/deck', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return deckResponse(app.deps, request.me, id)
  })

  app.post('/agenda-items/:id/deck/generate', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = DeckGenerate.parse(request.body ?? {})
    await generateDeck(app.deps, request.me, id, { slideKey: null, instruction: body.instruction })
    return deckResponse(app.deps, request.me, id)
  })

  app.post('/agenda-items/:id/deck/slides/:key/regenerate', async (request) => {
    requireStaff(request)
    const { id, key } = SlideParams.parse(request.params)
    const body = DeckGenerate.parse(request.body ?? {})
    await generateDeck(app.deps, request.me, id, { slideKey: key, instruction: body.instruction })
    return deckResponse(app.deps, request.me, id)
  })

  app.put('/agenda-items/:id/deck', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = DeckSave.parse(request.body)
    await saveDeck(app.deps, request.me, id, body)
    return deckResponse(app.deps, request.me, id)
  })

  app.get('/agenda-items/:id/deck/versions', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listVersions(db(), request.me, id)
  })

  app.get('/agenda-items/:id/deck/versions/:v', async (request) => {
    requireStaff(request)
    const { id, v } = VersionParams.parse(request.params)
    return getVersion(db(), request.me, id, v)
  })

  app.post('/agenda-items/:id/deck/versions/:v/restore', async (request) => {
    requireStaff(request)
    const { id, v } = VersionParams.parse(request.params)
    await restoreVersion(app.deps, request.me, id, v)
    return deckResponse(app.deps, request.me, id)
  })

  app.get('/agenda-items/:id/deck.pptx', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { d } = await visibleItem(db(), request.me, id)
    const [item] = await db().select().from(agendaItems).where(eq(agendaItems.id, id))
    if (!item) throw notFound()
    return sendPptx(reply, request.me, (await currentDeck(db(), item, d)).deck)
  })

  app.get('/agendas/:id/deck', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return meetingDeck(db(), request.me, id, await followUpSlides(db(), request.me, id))
  })

  app.get('/agendas/:id/deck.pptx', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const m = await meetingDeck(db(), request.me, id, await followUpSlides(db(), request.me, id))
    return sendPptx(reply, request.me, m.deck)
  })
}

/** Actions from decisions (1.58). Staff only. */
export function topicActionRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const work = <T>(me: { id: string }, fn: (ctx: Parameters<Parameters<typeof runWork>[2]>[0]) => Promise<T>) => runWork(app.deps, { id: me.id, kind: 'person' }, fn)

  app.get('/discussions/:id/actions', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return topicActionsView(db(), request.me, id)
  })
  app.post('/discussions/:id/actions', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = TopicActionCreate.parse(request.body)
    await work(request.me, (ctx) => addAction(ctx, request.me, id, body))
    return reply.status(201).send(await topicActionsView(db(), request.me, id))
  })
  app.post('/discussions/:id/actions/propose', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await work(request.me, (ctx) => proposeAgain(ctx, app.deps.ai, request.me, id))
    return topicActionsView(db(), request.me, id)
  })
  app.post('/discussions/:id/close', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = TopicClose.parse(request.body)
    await work(request.me, (ctx) => closeTopic(ctx, request.me, id, body.reason))
    return topicActionsView(db(), request.me, id)
  })
  app.get('/agendas/:id/actions', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return meetingActionsView(db(), request.me, id)
  })
  app.get('/me/actions', async (request) => {
    requireStaff(request)
    return myActions(db(), request.me)
  })
  const one = async (id: string) => {
    const [a] = await db().select({ d: topicActions.discussionId }).from(topicActions).where(eq(topicActions.id, id))
    if (!a) throw notFound()
    return a.d
  }
  app.patch('/actions/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = TopicActionPatch.parse(request.body)
    await work(request.me, (ctx) => patchAction(ctx, request.me, id, body))
    return topicActionsView(db(), request.me, await one(id))
  })
  for (const [path, fn] of [
    ['confirm', confirmAction],
    ['reject', rejectAction],
    ['done', completeAction],
  ] as const) {
    app.post(`/actions/:id/${path}`, async (request) => {
      requireStaff(request)
      const { id } = IdParams.parse(request.params)
      await work(request.me, (ctx) => fn(ctx, request.me, id))
      return topicActionsView(db(), request.me, await one(id))
    })
  }
  app.post('/actions/:id/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = TopicActionClose.parse(request.body)
    await work(request.me, (ctx) => cancelAction(ctx, request.me, id, body.reason))
    return topicActionsView(db(), request.me, await one(id))
  })
}

/** Decision records (1.58): topics and meetings become decision knowledge. Staff only. */
export function decisionRecordRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const work = <T>(me: { id: string }, fn: (ctx: Parameters<Parameters<typeof runWork>[2]>[0]) => Promise<T>) => runWork(app.deps, { id: me.id, kind: 'person' }, fn)
  const CaptureParams = z.object({ id: z.string().uuid() })

  app.get('/discussions/:id/decision-records', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return topicKnowledge(db(), request.me, id)
  })
  app.post('/discussions/:id/decision-records/draft', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await work(request.me, (ctx) => requestDecisionRecord(ctx, app.deps.ai, request.me, id))
    return topicKnowledge(db(), request.me, id)
  })
  app.post('/discussions/:id/decision-records/replace', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = DecisionReplace.parse(request.body)
    await work(request.me, (ctx) => replaceDecision(ctx, request.me, id, body.entryId))
    return topicKnowledge(db(), request.me, id)
  })
  app.post('/decision-records/:id/confirm', async (request) => {
    requireStaff(request)
    const { id } = CaptureParams.parse(request.params)
    const body = DecisionRecordConfirm.parse(request.body ?? {})
    const entryId = await work(request.me, (ctx) => confirmDecisionRecord(ctx, request.me, id, body))
    return { entryId }
  })
  app.post('/decision-records/:id/drop', async (request, reply) => {
    requireStaff(request)
    const { id } = CaptureParams.parse(request.params)
    await work(request.me, (ctx) => dropDecisionRecord(ctx, request.me, id))
    return reply.status(204).send()
  })
  /** "เคยตัดสินใจเรื่องนี้แล้ว" for a topic. */
  app.get('/discussions/:id/related-decisions', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const [d] = await db().select().from(discussions).where(eq(discussions.id, id))
    if (!d) throw notFound()
    await requireDiscussionVisible(db(), request.me, d)
    return relatedDecisions(app.deps, request.me, { projectId: d.projectId, question: d.question, exclude: d.id, withheld: !!(await topicWithheld(db(), d)) })
  })
  /** The same while a topic is being written (its question so far). */
  app.get('/decisions/related', async (request) => {
    requireStaff(request)
    const q = RelatedDecisionsQuery.parse(request.query)
    if (q.projectId && !(await canSeeProject(db(), request.me, q.projectId))) throw notFound()
    const [p] = q.projectId ? await db().select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, q.projectId)) : []
    return relatedDecisions(app.deps, request.me, { projectId: q.projectId ?? null, question: q.q, exclude: q.exclude ?? null, withheld: !!p?.noAi })
  })
}
