import { describe, expect, it } from 'vitest'
import { grantPattern, offscreenError, siteOf, streamIdError } from '../src/sw/capture-errors'
import { startErrorKey } from '../src/popup/record'

describe('why a tab cannot be recorded', () => {
  it('reads Chrome’s tabCapture errors', () => {
    expect(streamIdError(new Error('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.'))).toBe('not_invoked')
    expect(streamIdError(new Error('Cannot capture a tab with an active stream.'))).toBe('already_captured')
    expect(streamIdError(new Error('Chrome pages cannot be captured.'))).toBe('restricted_page')
    expect(streamIdError(new Error('Requires the tabCapture permission'))).toBe('not_invoked')
    expect(streamIdError(new Error('something else'))).toBe('capture_failed')
    expect(streamIdError(undefined)).toBe('capture_failed')
  })

  it('reads the offscreen recorder’s reply', () => {
    expect(offscreenError({ ok: true })).toBeNull()
    expect(offscreenError(null)).toEqual({ error: 'capture_failed' })
    expect(offscreenError({ ok: false, error: 'busy' })).toEqual({ error: 'already_captured' })
    expect(offscreenError({ ok: false, error: 'Could not start video source', name: 'AbortError' })).toEqual({ error: 'stream_failed', detail: 'AbortError' })
    expect(offscreenError({ ok: false, error: 'x', name: 'Error' })).toEqual({ error: 'stream_failed' })
  })

  it('names the site without its path or query, and the pattern it can be granted with', () => {
    expect(siteOf('https://auth.example.org/realms/x/auth?response_mode=fragment&response_type=code')).toBe('auth.example.org')
    expect(siteOf('chrome://extensions')).toBeNull()
    expect(siteOf('')).toBeNull()
    expect(grantPattern('https://auth.example.org:8443/x?y')).toBe('https://auth.example.org/*')
    expect(grantPattern('http://localhost:3000/')).toBe('http://localhost/*')
    // Not in optional_host_permissions: cannot be granted.
    expect(grantPattern('http://intranet.example.org/')).toBeNull()
    expect(grantPattern('chrome://newtab')).toBeNull()
  })

  it('the popup names every known reason, and only falls back to the generic one for others', () => {
    for (const e of ['not_invoked', 'already_captured', 'restricted_page', 'page_moved', 'stream_failed', 'production', 'busy', 'unknown_page', 'policy', 'not_mapped', 'permission_needed']) expect(startErrorKey(e)).toBe(e)
    expect(startErrorKey('weird')).toBe('capture_failed')
    expect(startErrorKey(undefined)).toBe('capture_failed')
  })
})
