import { parentPort } from 'node:worker_threads'
import type { PresentationDeck } from '@yoda/shared'
import { presentationToPptx } from '../discussions/deck-pptx.js'

/** One presentation's file, made in a worker thread: packing up to 20 MB of pictures would hold core's event loop. */
parentPort!.once('message', async (job: { deck: PresentationDeck; pictures: Map<string, Uint8Array> }) => {
  try {
    const pictures = new Map([...job.pictures].map(([key, d]) => [key, Buffer.from(d.buffer, d.byteOffset, d.byteLength)]))
    parentPort!.postMessage({ ok: true, file: await presentationToPptx(job.deck, pictures) })
  } catch (err) {
    parentPort!.postMessage({ ok: false, reason: err instanceof Error ? err.message : 'failed' })
  }
})
