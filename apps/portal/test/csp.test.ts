import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MOCK_RUNTIME, mockCsp } from '@yoda/shared'
import { inlineScriptHashes, MOCK_RUNTIME_SOURCE, withScriptPolicy } from '../server/utils/csp'

const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`

// Security review of #189, L2: the page's CSP gains a script-src that allows the bundle and the page's own inline
// scripts by hash, and nothing inline that the page did not write.
describe('the page script policy', () => {
  const page = [
    '<script type="importmap">{"imports":{"#entry":"/_nuxt/a.js"}}</script>',
    '<script type="module" src="/_nuxt/a.js" crossorigin></script>',
    '<script>window.__NUXT__={};window.__NUXT__.config={public:{orgLine:"x"}}</script>',
    '<script type="application/json" id="__NUXT_DATA__">[]</script>',
  ].join('\n')

  it('hashes each inline script and skips scripts loaded by src', () => {
    expect(inlineScriptHashes(page)).toEqual([sha('{"imports":{"#entry":"/_nuxt/a.js"}}'), sha('window.__NUXT__={};window.__NUXT__.config={public:{orgLine:"x"}}')])
  })

  it('keeps the route rule and adds script-src and base-uri, with no unsafe keyword', () => {
    const csp = withScriptPolicy("frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:", page)
    expect(csp).toMatch(/^frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self' 'sha256-/)
    expect(csp).toContain("base-uri 'self'")
    // The PDF preview (a blob: frame) inherits the policy: no object-src.
    expect(csp).not.toContain('object-src')
    expect(csp).not.toMatch(/unsafe-|\*|https?:/)
  })

  it('replaces a script-src that is already there instead of adding a second one', () => {
    const csp = withScriptPolicy("frame-ancestors 'none'; script-src *", '<p>no script</p>')
    expect(csp).toBe(`frame-ancestors 'none'; script-src 'self' ${MOCK_RUNTIME_SOURCE}; base-uri 'self'`)
  })

  // The mock screen's frame is a srcdoc frame: it inherits the page's policy, so Yoda's runtime must be allowed there
  // by the same hash the frame's own CSP names.
  it('allows the mock frame\'s runtime by the hash its own policy names', () => {
    expect(withScriptPolicy('', '')).toContain(MOCK_RUNTIME_SOURCE)
    expect(mockCsp(MOCK_RUNTIME_SOURCE.slice(1, -1))).toContain(`script-src ${MOCK_RUNTIME_SOURCE}`)
    expect(MOCK_RUNTIME_SOURCE).toBe(`'sha256-${createHash('sha256').update(MOCK_RUNTIME, 'utf8').digest('base64')}'`)
  })
})
