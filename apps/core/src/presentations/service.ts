import { randomUUID } from 'node:crypto'
import {
  longTexts,
  PRESENTATION_KEEP_HOURS,
  PRESENTATION_PICTURE_BYTES,
  PRESENTATION_PICTURE_SIDE,
  PresentationOutline,
  PresentationPictureMeta,
  PresentationState,
  presentationCounts,
  presentationDeck,
  presentationOutline,
  shorterText,
  type DrawnPicture,
  type Me,
  type PresentationCreate,
  type PresentationCreated,
  type PresentationOptions,
  type WorkspaceDocScreen,
} from '@yoda/shared'
import { z } from 'zod'
import { errorSummary } from '../ai/gateway.js'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import { imageSize, PPTX_DECK_IMAGE_BYTES } from '../discussions/deck-pptx.js'
import type { JobRun } from '../jobs/queue.js'
import { personAsMe } from '../proposals/service.js'
import type { Storage } from '../storage/s3.js'
import { fence } from '../knowledge/context-pack.js'
import { DATA_RULES } from '../work/briefing.js'
import { behindOf } from '../workspace/behind.js'
import { readAll } from '../workspace/screens.js'
import { visibleWorkspace } from '../workspace/service.js'
import { pptxIsolated } from './pptx-isolated.js'
import { loadSource, requireReadable, screenPage, type PresentationDeps, type PresentationOf } from './source.js'

/**
 * The presentation export (docs/design/presentation-export.md): what the slides say is fixed when the person asks, the
 * person's browser draws the pictures (core has none), and a job makes the file. Everything lives in the object store
 * for a day under the person who asked, so there is no table and nobody else can name it.
 */

const PREFIX = 'presentations/'
const HOUR = 3_600_000
/** A run that says nothing for this long was lost (a restart, a dead worker). */
const LOST_MS = 15 * 60_000
const STATE_MAX = 64 * 1024
const OUTLINE_MAX = 4 * 1024 * 1024
export const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const Stored = z.object({
  state: PresentationState,
  of: z.union([z.object({ kind: z.literal('workspace'), id: z.string(), n: z.number() }), z.object({ kind: z.literal('task'), id: z.string() })]),
  screens: z.union([z.object({ via: z.literal('workspace'), id: z.string() }), z.object({ via: z.literal('task') }), z.object({ via: z.literal('plain') })]).nullable(),
  shorten: z.boolean(),
  projectId: z.string(),
  workItemId: z.string(),
  at: z.string(),
})
type Stored = z.infer<typeof Stored>

const base = (personId: string, id: string) => `${PREFIX}${personId}/${id}/`
const json = (v: unknown) => Buffer.from(JSON.stringify(v))

async function load(storage: Storage, key: string, max: number): Promise<Buffer | null> {
  try {
    return await readAll(await storage.get(key), max, AbortSignal.timeout(30_000))
  } catch {
    return null
  }
}

async function stored(storage: Storage, personId: string, id: string): Promise<Stored> {
  const raw = await load(storage, `${base(personId, id)}state.json`, STATE_MAX)
  if (!raw) throw notFound()
  const s = Stored.parse(JSON.parse(raw.toString('utf8')))
  if (Date.parse(s.state.expiresAt) < Date.now()) throw notFound()
  return s
}

async function save(storage: Storage, personId: string, s: Stored, patch: Partial<PresentationState>): Promise<Stored> {
  const next: Stored = { ...s, state: { ...s.state, ...patch }, at: new Date().toISOString() }
  await storage.put(`${base(personId, s.state.id)}state.json`, json(next), 'application/json')
  return next
}

async function outlineOf(storage: Storage, personId: string, id: string): Promise<PresentationOutline> {
  const raw = await load(storage, `${base(personId, id)}outline.json`, OUTLINE_MAX)
  if (!raw) throw notFound()
  return PresentationOutline.parse(JSON.parse(raw.toString('utf8')))
}

/** `GET …/presentation`: the parts that have something to show, and whether the AI may shorten. */
export async function presentationOptions(deps: PresentationDeps, me: Me, of: PresentationOf): Promise<PresentationOptions> {
  const { source, ai, versionLabel } = await loadSource(deps, me, of)
  let outdated = false
  if (of.kind === 'workspace') {
    // An older version picked in the history is meant to be old; the newest one should have the newest pages.
    const ws = await visibleWorkspace(deps.db, me, of.id)
    outdated = of.n === ws.headN && !!(await behindOf(deps.db, me, ws, of.n))
  }
  return { title: source.title, versionN: source.versionN, versionLabel, parts: presentationCounts(presentationOutline(source)), ai, outdated }
}

/** `POST …/presentation`: fixes what the slides say, and answers with the pictures the browser has to draw. */
export async function createPresentation(deps: PresentationDeps, me: Me, of: PresentationOf, input: PresentationCreate): Promise<PresentationCreated> {
  const { source, screens, ai, projectId, workItemId } = await loadSource(deps, me, of)
  const outline = presentationOutline(source, input.parts)
  const now = Date.now()
  const id = randomUUID()
  const state: PresentationState = {
    id,
    state: 'drawing',
    step: null,
    reason: null,
    fileName: [source.title, ...(source.versionN ? [`v${source.versionN}`] : [])].join(' '),
    slides: null,
    shorten: input.shorten && ai !== 'available' ? 'unavailable' : 'off',
    missing: 0,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PRESENTATION_KEEP_HOURS * HOUR).toISOString(),
  }
  await deps.storage.put(`${base(me.id, id)}outline.json`, json(outline), 'application/json')
  await save(deps.storage, me.id, { state, of, screens, shorten: input.shorten && ai === 'available', projectId, workItemId, at: state.createdAt }, {})
  return { export: state, pictures: outline.pictures }
}

/** The person's own export, while they may still read what it was made from. */
async function mine(deps: PresentationDeps, me: Me, id: string): Promise<Stored> {
  const s = await stored(deps.storage, me.id, id)
  await requireReadable(deps, me, s.of)
  return s
}

export async function presentationState(deps: PresentationDeps, me: Me, id: string): Promise<PresentationState> {
  const s = await mine(deps, me, id)
  const running = s.state.state === 'queued' || s.state.state === 'working'
  return running && Date.now() - Date.parse(s.at) > LOST_MS ? { ...s.state, state: 'failed', reason: 'timeout' } : s.state
}

async function pictureOf(deps: PresentationDeps, me: Me, id: string, key: string) {
  const s = await mine(deps, me, id)
  if (s.state.state !== 'drawing') throw invalidState('not_drawing')
  const picture = (await outlineOf(deps.storage, me.id, id)).pictures.find((p) => p.key === key)
  if (!picture) throw notFound()
  return { s, picture }
}

/** `GET /presentations/:id/pictures/:key`: a mock screen's page for the browser's sandbox. */
export async function pictureSource(deps: PresentationDeps, me: Me, id: string, key: string): Promise<WorkspaceDocScreen> {
  const { s, picture } = await pictureOf(deps, me, id, key)
  if (!picture.roundId || !s.screens) throw notFound()
  return screenPage(deps, me, s.of, s.screens, picture.roundId)
}

/** `PUT /presentations/:id/pictures/:key`: the drawn PNG, only for a picture of this export. */
export async function putPicture(deps: PresentationDeps, me: Me, id: string, key: string, png: Buffer, meta: PresentationPictureMeta): Promise<void> {
  await pictureOf(deps, me, id, key)
  const size = png.subarray(0, PNG.length).equals(PNG) ? imageSize(png) : null
  if (!size || size.w > PRESENTATION_PICTURE_SIDE || size.h > PRESENTATION_PICTURE_SIDE || size.w < 8 || size.h < 8) throw new HttpError(422, { error: 'bad_request', reason: 'not_a_picture' })
  if (png.length > PRESENTATION_PICTURE_BYTES) throw new HttpError(413, { error: 'too_large' })
  await deps.storage.put(`${base(me.id, id)}${key}.png`, png, 'image/png')
  await deps.storage.put(`${base(me.id, id)}${key}.json`, json(meta), 'application/json')
}

/** `POST /presentations/:id/start`: the pictures are in (or could not be drawn); the job makes the file. */
export async function startPresentation(deps: PresentationDeps, me: Me, id: string): Promise<PresentationState> {
  const s = await mine(deps, me, id)
  if (s.state.state !== 'drawing') return s.state
  const next = await save(deps.storage, me.id, s, { state: 'queued' })
  try {
    await deps.jobs.send('presentation-export', { id: `${me.id}:${id}` })
  } catch (err) {
    await save(deps.storage, me.id, s, { state: 'failed', reason: 'failed' })
    throw err
  }
  return next.state
}

export async function presentationFile(deps: PresentationDeps, me: Me, id: string): Promise<{ data: NodeJS.ReadableStream; name: string }> {
  const s = await mine(deps, me, id)
  if (s.state.state !== 'ready') throw invalidState('not_ready')
  try {
    return { data: await deps.storage.get(`${base(me.id, id)}file.pptx`), name: s.state.fileName }
  } catch {
    throw notFound()
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The job

const Shorter = z.object({ texts: z.array(z.object({ i: z.number().int(), text: z.string() })) })

/** Long texts made shorter in place. Any failure, and any answer that adds or drops a fact, keeps the saved text. */
async function shortenTexts(deps: PresentationDeps, s: Stored, outline: PresentationOutline, signal?: AbortSignal): Promise<PresentationState['shorten']> {
  const texts = longTexts(outline)
  if (!texts.length) return 'unchanged'
  try {
    const { object } = await deps.ai.generateObject({
      job: 'draft',
      billing: { projectId: s.projectId },
      workItemId: s.workItemId,
      feature: 'presentation-export',
      system: `You shorten texts for presentation slides. For each text give a version of at most 100 characters in the same language, for reading at a glance.
Keep the meaning, every number, name and condition ("not", "only", "except"). Never add, guess, judge or merge anything. When a text cannot be shortened without losing a fact, leave it out of the answer.
${DATA_RULES.join('\n')}
Answer as JSON {"texts": [{"i": <number of the text>, "text": "<shorter text>"}]}.`,
      prompt: fence(texts.map((t, i) => `${i}: ${t.text}`).join('\n')),
      schema: Shorter,
      maxOutputTokens: 4000,
      signal,
    })
    let used = 0
    for (const { i, text } of object.texts) {
      const t = texts[i]
      const better = t && shorterText(t.text, text)
      if (!better) continue
      t.set(better)
      used++
    }
    return used ? 'used' : 'unchanged'
  } catch (err) {
    console.warn(`presentation-export: no AI shortening (${errorSummary(err)})`)
    return 'unavailable'
  }
}

/** The pictures that arrived, up to what one file may hold. */
async function pictures(storage: Storage, dir: string, outline: PresentationOutline): Promise<{ sizes: Map<string, DrawnPicture>; data: Map<string, Buffer> }> {
  const sizes = new Map<string, DrawnPicture>()
  const data = new Map<string, Buffer>()
  let room = PPTX_DECK_IMAGE_BYTES
  for (const p of outline.pictures) {
    const png = await load(storage, `${dir}${p.key}.png`, PRESENTATION_PICTURE_BYTES)
    const size = png && imageSize(png)
    const meta = size && (await load(storage, `${dir}${p.key}.json`, STATE_MAX))
    if (!png || !size || !meta || png.length > room) continue
    room -= png.length
    sizes.set(p.key, { ...PresentationPictureMeta.parse(JSON.parse(meta.toString('utf8'))), ...size })
    data.set(p.key, png)
  }
  return { sizes, data }
}

/** `presentation-export` (id `<person>:<export>`): shortens when asked, places the pictures, writes the file. */
export async function runPresentation(deps: PresentationDeps, run: JobRun): Promise<void> {
  const [personId = '', id = ''] = run.id.split(':')
  const me = await personAsMe(deps.db, personId)
  if (!me) return
  const { storage } = deps
  let s = await stored(storage, me.id, id).catch(() => null)
  if (!s || s.state.state !== 'queued') return
  const dir = base(me.id, id)
  try {
    try {
      await requireReadable(deps, me, s.of)
    } catch (err) {
      if (!(err instanceof HttpError)) throw err
      return void (await save(storage, me.id, s, { state: 'failed', reason: 'no_access' }))
    }
    const outline = await outlineOf(storage, me.id, id)
    if (s.shorten) {
      s = await save(storage, me.id, s, { state: 'working', step: 'shorten' })
      // Asked again now: the project or the item may have been closed to the AI since.
      const { ai } = await loadSource(deps, me, s.of)
      const shorten = ai === 'available' ? await shortenTexts(deps, s, outline, run.signal) : 'unavailable'
      s = await save(storage, me.id, s, { shorten })
    }
    s = await save(storage, me.id, s, { state: 'working', step: 'pictures' })
    const { sizes, data } = await pictures(storage, dir, outline)
    s = await save(storage, me.id, s, { step: 'file', missing: outline.pictures.length - sizes.size })
    const deck = presentationDeck(outline, sizes)
    const file = await pptxIsolated(deck, data, run.signal)
    run.signal?.throwIfAborted()
    await storage.put(`${dir}file.pptx`, file, PPTX_TYPE)
    await save(storage, me.id, s, { state: 'ready', step: null, slides: deck.slides.length })
  } catch (err) {
    console.error(`presentation-export: ${id} failed (${errorSummary(err)})`)
    await save(storage, me.id, s, { state: 'failed', reason: run.signal?.aborted ? 'timeout' : 'failed' }).catch(() => undefined)
  }
}

/** `presentation-sweep`: exports past their time, whatever state they stopped in. */
export async function sweepPresentations(storage: Storage | undefined, now = Date.now()): Promise<number> {
  if (!storage) return 0
  const old: string[] = []
  for await (const o of storage.list(PREFIX)) if (now - o.lastModified.getTime() > PRESENTATION_KEEP_HOURS * HOUR) old.push(o.key)
  let n = 0
  for (const key of old) {
    try {
      await storage.remove(key)
      n++
    } catch (err) {
      console.warn(`presentation-sweep: ${key}: ${errorSummary(err)}`)
    }
  }
  return n
}
