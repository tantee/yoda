import type { WorkspaceDocScreen } from '@yoda/shared'
import { MOCK_FRAME_ALLOW, MOCK_FRAME_SANDBOX } from './mockFrame'

const isPng = (v: unknown): v is string => typeof v === 'string' && v.startsWith('data:image/png;base64,')

/** One hidden sandbox at a time, even for a document spanning many screens. No page data enters the portal DOM. */
let tail = Promise.resolve()
export function documentScreen(load: () => Promise<WorkspaceDocScreen>, signal: AbortSignal, width = 1280): Promise<string> {
  const run = tail.then(async () => {
    signal.throwIfAborted()
    const { doc, image } = await load()
    signal.throwIfAborted()
    const png = doc ? await snapshot(doc, signal, width) : image
    if (!isPng(png)) throw new Error('missing_picture')
    // Check the runner's file decodes too, before including it in the download.
    const img = new Image()
    img.src = png
    await img.decode()
    return png
  })
  tail = run.then(() => {}, () => {})
  return run
}

/** Only the PNG sent by this frame's own window, running Yoda's CSP-hashed script, can become a picture. */
function snapshot(doc: string, signal: AbortSignal, width: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', MOCK_FRAME_SANDBOX)
    frame.allow = MOCK_FRAME_ALLOW
    frame.referrerPolicy = 'no-referrer'
    frame.tabIndex = -1
    frame.setAttribute('aria-hidden', 'true')
    frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}px;height:300px;border:0;visibility:hidden`
    function finish(png?: string) {
      clearTimeout(timer)
      window.removeEventListener('message', receive)
      signal.removeEventListener('abort', cancel)
      frame.remove()
      if (png) resolve(png)
      else reject(new Error('snapshot_failed'))
    }
    const cancel = () => finish()
    function receive(e: MessageEvent) {
      if (e.source === frame.contentWindow && e.data?.yoda === 'snapshot') finish(isPng(e.data.image) ? e.data.image : undefined)
    }
    const timer = setTimeout(cancel, 15000)
    signal.addEventListener('abort', cancel, { once: true })
    window.addEventListener('message', receive)
    frame.onload = () => {
      frame.onload = cancel
      frame.contentWindow?.postMessage({ yoda: 'snapshot', width }, '*')
    }
    frame.srcdoc = doc
    document.body.appendChild(frame)
  })
}
