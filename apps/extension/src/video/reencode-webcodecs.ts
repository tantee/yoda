import { ArrayBufferTarget, Muxer } from 'webm-muxer'
import { keepsFrame } from './edit'
import { activeRegions, mosaicFrame, type Reencode } from './regions'
import { readWebm } from './webm-reader'

/** WebCodecs strings for the WebM codec IDs MediaRecorder writes; the output keeps the same codec. */
const CODECS: Record<string, string> = { V_VP8: 'vp8', V_VP9: 'vp09.00.10.08' }
/** A key frame every 2 s at 30 fps keeps the output seekable. */
const KEY_EVERY = 60
const QUEUE_MAX = 8

const abortError = () => new DOMException('cancelled', 'AbortError')

/**
 * Path 2 (decision 1): demux the clip (readWebm), decode each frame, pixelate the active regions on a canvas,
 * encode it again with the same codec and bitrate, and mux it with webm-muxer. Frame-exact: it does not depend on
 * playback timing or on the tab being visible. Each frame is also drawn on the preview so progress can be seen.
 * framesOut counts the source frames written (not the frames added at region boundaries).
 */
export const reencodeWithWebCodecs: Reencode = async (src, regions, opts) => {
  const { signal } = opts
  if (typeof VideoDecoder === 'undefined' || typeof VideoEncoder === 'undefined') throw new Error('unsupported')
  const webm = readWebm(await src.arrayBuffer())
  const codec = CODECS[webm.codec]
  if (!codec) throw new Error(`unsupported codec ${webm.codec}`)
  const { width, height } = webm
  // The output: the crop of each frame, from the trim start (edit.ts).
  const crop = opts.edit?.crop ?? { x: 0, y: 0, w: width, h: height }
  const trim = opts.edit?.trim ?? null
  const fromUs = (trim?.fromMs ?? 0) * 1000
  const toUs = trim ? trim.toMs * 1000 : Infinity
  const framesIn = webm.frames.filter((f) => keepsFrame(f.timestampUs, trim)).length
  if (!framesIn) throw new Error('no frames in the trim')
  const span = webm.frames.at(-1)!.timestampUs - webm.frames[0]!.timestampUs
  const framerate = span > 0 ? Math.round(((webm.frames.length - 1) * 1e6) / span) : 30
  const encConfig: VideoEncoderConfig = { codec, width: crop.w, height: crop.h, bitrate: opts.bitsPerSecond, framerate: Math.max(1, framerate), latencyMode: 'quality' }
  const decConfig: VideoDecoderConfig = { codec, codedWidth: width, codedHeight: height }
  if (!(await VideoEncoder.isConfigSupported(encConfig)).supported || !(await VideoDecoder.isConfigSupported(decConfig)).supported) throw new Error('unsupported')
  if (signal.aborted) throw abortError()

  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  // The last decoded frame, unmasked, to repeat at a region boundary that falls between two source frames.
  const last = new OffscreenCanvas(width, height)
  const lastCtx = last.getContext('2d')!
  const out = new OffscreenCanvas(crop.w, crop.h)
  const outCtx = out.getContext('2d')!
  opts.preview.width = crop.w
  opts.preview.height = crop.h
  const shown = opts.preview.getContext('2d')
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: webm.codec, width: crop.w, height: crop.h, frameRate: framerate }, firstTimestampBehavior: 'offset' })
  let failure: unknown = null
  let framesOut = 0
  let encoded = 0
  let decoded = 0
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta)
      framesOut++
    },
    error: (e) => (failure ??= e),
  })
  encoder.configure(encConfig)

  // A key frame wherever the set of regions changes: a delta frame at a low bitrate can leave blocks of what is
  // underneath for several frames.
  let shownKey: string | null = null
  /** Encodes the last decoded frame as the frame at `timestampUs`, if the trim keeps that time; true when it did. */
  const emit = (timestampUs: number): boolean => {
    if (timestampUs < fromUs || timestampUs >= toUs) return false
    ctx.drawImage(last, 0, 0)
    // The mosaic on the whole frame, then the crop: a region over the crop's edge is cut, never shifted.
    mosaicFrame(ctx, regions, timestampUs / 1000)
    outCtx.drawImage(canvas, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h)
    const key = activeRegions(regions, timestampUs / 1000).map((r) => r.id).join()
    const frame = new VideoFrame(out, { timestamp: timestampUs - fromUs })
    try {
      encoder.encode(frame, { keyFrame: encoded % KEY_EVERY === 0 || key !== shownKey })
    } finally {
      frame.close()
    }
    shownKey = key
    encoded++
    shown?.drawImage(out, 0, 0)
    return true
  }
  // A static page gives few frames: without a frame at each region start and end, a region could start and end
  // between two source frames and never be burned in, or stay on after its end.
  // The trim start is one too: the kept part starts with the frame shown then, even if it was decoded before.
  // The trim end too, less a millisecond: a static page may give no frame near the end, and the part would come out
  // shorter than chosen.
  const boundaries = [...new Set([...regions.flatMap((r) => [r.fromMs, r.toMs]), ...(trim ? [trim.fromMs, trim.toMs - 1] : [])])].map((ms) => ms * 1000).sort((a, b) => a - b)
  let nextBoundary = 0
  let inserted = 0
  let lastTs = -1
  const boundariesBefore = (ts: number) => {
    while (nextBoundary < boundaries.length && boundaries[nextBoundary]! < ts) {
      const b = boundaries[nextBoundary++]!
      if (lastTs >= 0 && b > lastTs && emit(b)) inserted++
    }
  }
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        boundariesBefore(frame.timestamp)
        lastCtx.drawImage(frame, 0, 0, width, height)
        emit(frame.timestamp)
        lastTs = frame.timestamp
        decoded++
        opts.onProgress(Math.min(1, decoded / (webm.frames.length - skipped)))
      } catch (e) {
        failure ??= e
      } finally {
        frame.close()
      }
    },
    error: (e) => (failure ??= e),
  })
  decoder.configure(decConfig)

  // Wait while the codec queues are full, so a 30 s clip is never all decoded into memory at once.
  const drain = () =>
    new Promise<void>((res) => {
      if (decoder.decodeQueueSize < QUEUE_MAX && encoder.encodeQueueSize < QUEUE_MAX) return res()
      const target = decoder.decodeQueueSize >= QUEUE_MAX ? decoder : encoder
      target.addEventListener('dequeue', () => res(), { once: true })
    })
  // Frames after the trim end are not decoded at all (VP8 and VP9 frames come in presentation order).
  const skipped = webm.frames.filter((f) => f.timestampUs >= toUs).length
  try {
    for (const f of webm.frames) {
      if (f.timestampUs >= toUs) break
      if (signal.aborted) throw abortError()
      if (failure) throw failure
      await drain()
      decoder.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: f.timestampUs, data: f.data }))
    }
    await decoder.flush()
    if (trim) boundariesBefore(toUs)
    else if (webm.durationUs) boundariesBefore(webm.durationUs)
    await encoder.flush()
    if (failure) throw failure
    if (signal.aborted) throw abortError()
    muxer.finalize()
    return { blob: new Blob([muxer.target.buffer], { type: 'video/webm' }), framesIn, framesOut: framesOut - inserted }
  } finally {
    if (decoder.state !== 'closed') decoder.close()
    if (encoder.state !== 'closed') encoder.close()
  }
}
