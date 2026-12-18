import { createHash } from 'node:crypto'
import { MOCK_RUNTIME } from '@yoda/shared'

/**
 * The page's script-src (security review of #189, L2). The portal is a single-page app: its code is the hashed
 * bundle under /_nuxt (same origin), and the HTML carries three small inline scripts the build writes itself: the
 * import map, `window.__NUXT__` (the runtime config, which differs per install, so its hash is taken per response)
 * and the loading screen's language line. Each one is allowed by its own sha256 and nothing else is: no
 * 'unsafe-inline', no 'unsafe-eval', no other host. base-uri keeps a `<base>` from moving the bundle.
 *
 * Frames made from the page (`srcdoc`, blob:) inherit this policy on top of their own: the mock screen's frame runs
 * Yoda's MOCK_RUNTIME, allowed here by the same hash its own CSP names. object-src is left out on purpose: the PDF
 * preview is a blob: frame, and the portal makes no `<object>` or `<embed>` (Markdown HTML is off, SVGs are cleaned).
 */
const hashOf = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`
export const MOCK_RUNTIME_SOURCE = hashOf(MOCK_RUNTIME)

export function inlineScriptHashes(html: string): string[] {
  const out = new Set<string>()
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] ?? ''
    // Loaded by src (the bundle, same origin), or data that never runs.
    if (/\bsrc\s*=/i.test(attrs) || /\btype\s*=\s*["']?application\/json/i.test(attrs)) continue
    out.add(hashOf(m[2] ?? ''))
  }
  return [...out]
}

export function scriptPolicy(html: string): string {
  return [`script-src 'self' ${[...inlineScriptHashes(html), MOCK_RUNTIME_SOURCE].join(' ')}`, "base-uri 'self'"].join('; ')
}

/** The route rule's policy (frame-ancestors, img-src, font-src) with the script directives added. */
export function withScriptPolicy(current: string | undefined, html: string): string {
  const base = (current ?? '').split(';').map((d) => d.trim()).filter((d) => d && !/^(script-src|object-src|base-uri)\b/i.test(d))
  return [...base, scriptPolicy(html)].join('; ')
}
