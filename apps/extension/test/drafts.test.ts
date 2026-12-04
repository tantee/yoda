import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { deleteDraft, deleteDraftsOf, getDraft, listDrafts, mergeEditorDraft, moveCapture, newCapture, newDraft, normalizeDraft, outgoingCaptures, purgeOldDrafts, putDraft, updateDraft } from '../src/drafts/db'

const png = () => new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' })

beforeEach(async () => {
  for (const d of await listDrafts()) await deleteDraft(d.id)
})

describe('drafts', () => {
  it('a draft survives a reload and keeps its idempotency key', async () => {
    const d = newDraft({ profileId: 'p1', tabId: 3, tabUrl: 'https://app.example.org/opd' })
    d.captures.push(newCapture('screenshot', { page: { url: 'https://app.example.org/opd', title: 'OPD' }, blob: png() }))
    await putDraft(d)
    const back = await getDraft(d.id)
    expect(back!.idempotencyKey).toBe(d.idempotencyKey)
    expect(back!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(back!.captures[0]!.kind).toBe('screenshot')
    expect(new Uint8Array(await back!.captures[0]!.blob!.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71, 1, 2, 3]))
    // A later save keeps the key.
    await putDraft({ ...back!, form: { title: 'x' } })
    expect((await getDraft(d.id))!.idempotencyKey).toBe(d.idempotencyKey)
  })

  it('drafts older than 24 h are purged', async () => {
    const old = { ...newDraft({ profileId: 'p1', tabId: 1, tabUrl: 'https://a.example.org/' }), createdAt: Date.now() - 25 * 3600_000 }
    const fresh = newDraft({ profileId: 'p1', tabId: 2, tabUrl: 'https://a.example.org/' })
    await putDraft(old)
    await putDraft(fresh)
    expect(await purgeOldDrafts(Date.now())).toBe(1)
    expect((await listDrafts()).map((d) => d.id)).toEqual([fresh.id])
  })

  it("deleteDraftsOf removes one profile's drafts only", async () => {
    const mine = newDraft({ profileId: 'p1', tabId: 1, tabUrl: 'https://a.example.org/' })
    const other = newDraft({ profileId: 'p2', tabId: 2, tabUrl: 'https://a.example.org/' })
    await putDraft(mine)
    await putDraft(other)
    expect(await deleteDraftsOf('p1')).toBe(1)
    expect((await listDrafts()).map((d) => d.id)).toEqual([other.id])
  })

  it('deleteDraft removes the images', async () => {
    const d = newDraft({ profileId: 'p1', tabId: 3, tabUrl: 'https://a.example.org/' })
    d.captures.push(newCapture('screenshot', { page: { url: '', title: '' }, blob: png() }))
    await putDraft(d)
    await deleteDraft(d.id)
    expect(await getDraft(d.id)).toBeNull()
    expect(await listDrafts()).toEqual([])
  })

  it('a 1.37 draft (one image, one clip, one buffer) reads as captures, keeping its edits and ticks', async () => {
    const webm = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'video/webm' })
    const region = { id: 'r', rect: { x: 0, y: 0, w: 8, h: 8 }, fromMs: 0, toMs: 500, block: 8 }
    const old = {
      ...newDraft({ profileId: 'p1', tabId: 3, tabUrl: 'https://a.example.org/x' }),
      captures: undefined,
      images: [{ role: 'screenshot_full', blob: png() }],
      editorDoc: { width: 10, height: 10, ops: [] },
      video: webm,
      videoRegions: [region],
      buffer: [webm, webm],
      bufferEdits: [null, { trim: { fromMs: 0, toMs: 100 } }],
      form: { title: 't', attach: { screenshot: true, video: false, buffer: true, console: true, network: true } },
    }
    await putDraft(old as never)
    const d = (await getDraft(old.id))!
    expect(d.captures.map((c) => [c.kind, c.include, c.page.url])).toEqual([
      ['screenshot_full', true, 'https://a.example.org/x'],
      ['video', false, 'https://a.example.org/x'],
      ['buffer', true, 'https://a.example.org/x'],
    ])
    expect(d.captures[0]!.doc).toEqual({ width: 10, height: 10, ops: [] })
    expect(d.captures[1]!.regions).toEqual([region])
    expect(d.captures[2]!.segmentEdits).toEqual([null, { trim: { fromMs: 0, toMs: 100 } }])
    expect(d).not.toHaveProperty('images')
    // Already in the new shape: as it is.
    expect(normalizeDraft(d)).toBe(d)
  })

  it('updateDraft reads and writes in one go; the editor\'s save keeps captures the worker added', async () => {
    const page = { url: 'https://a.example.org/', title: '' }
    const d = newDraft({ profileId: 'p1', tabId: 1, tabUrl: page.url })
    const a = newCapture('screenshot', { page, blob: png() })
    d.captures.push(a)
    await putDraft(d)
    // The worker adds one (and merges logs) while the editor holds its own copy.
    const added = newCapture('video', { page, blob: png() })
    await updateDraft(d.id, (cur) => ({ ...cur, captures: [...cur.captures, added], console: [{ t: 1, level: 'error', message: 'x' }], production: true }))
    // The editor removed nothing it knew, reordered nothing, and captioned its capture.
    const mine = { ...d, captures: [{ ...a, caption: 'ภาพแรก' }] }
    const saved = await updateDraft(d.id, (cur) => mergeEditorDraft(cur, mine, new Set([a.id])))
    expect(saved!.captures.map((c) => [c.id, c.caption])).toEqual([[a.id, 'ภาพแรก'], [added.id, '']])
    expect(saved!.console).toHaveLength(1)
    expect(saved!.production).toBe(true)
    // A capture the editor removed (it knows the id) stays removed.
    const again = await updateDraft(d.id, (cur) => mergeEditorDraft(cur, { ...mine, captures: [] }, new Set([a.id, added.id])))
    expect(again!.captures).toEqual([])
    expect(await updateDraft('missing', (cur) => cur)).toBeNull()
  })

  it('moves captures, and sends only ticked ones with no video from production', () => {
    expect(moveCapture(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
    expect(moveCapture(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b'])
    expect(moveCapture(['a', 'b'], 5, 0)).toEqual(['a', 'b'])
    const page = { url: '', title: '' }
    const shot = newCapture('screenshot', { page, blob: png() })
    const off = { ...newCapture('screenshot', { page, blob: png() }), include: false }
    const clip = newCapture('video', { page, blob: png() })
    const empty = newCapture('video', { page })
    expect(outgoingCaptures({ captures: [shot, off, clip, empty], production: false }).map((c) => c.id)).toEqual([shot.id, clip.id])
    expect(outgoingCaptures({ captures: [shot, off, clip], production: true }).map((c) => c.id)).toEqual([shot.id])
  })
})
