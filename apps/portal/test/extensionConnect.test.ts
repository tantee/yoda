import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { chromiumappRedirect } from '@yoda/shared'
import { cancelUrl, CONNECT_QUERY_KEY, connectQuery, parseConnectQuery, stashConnectQuery } from '../app/utils/extensionConnect'
import { forbiddenFor, isStaffPath } from '../app/utils/nav'

const EXT = 'hcnhkfonaflhcknbhcphbfgpdfmgmibm'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const query = (o: Record<string, unknown> = {}) => ({ ext: EXT, redirect_uri: chromiumappRedirect(EXT), code_challenge: CHALLENGE, state: 'st-1', browser: 'Chrome 131 Windows', ...o })

const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8'))
const lookup = (o: Record<string, unknown>, key: string): unknown =>
  key.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), o)

describe('parseConnectQuery', () => {
  it('accepts the extension query', () => {
    expect(parseConnectQuery(query())).toEqual({
      ok: true,
      value: { ext: EXT, redirectUri: `https://${EXT}.chromiumapp.org/`, codeChallenge: CHALLENGE, state: 'st-1', browser: 'Chrome 131 Windows' },
    })
  })
  it.each([
    [{ ext: undefined }, 'missing'],
    [{ state: '' }, 'missing'],
    [{ code_challenge: 'short' }, 'missing'],
    [{ ext: 'not-an-id' }, 'bad_id'],
    [{ ext: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }, 'bad_id'],
    [{ redirect_uri: 'https://evil.example.org/' }, 'bad_redirect'],
    [{ redirect_uri: `https://${EXT}.chromiumapp.org/x` }, 'bad_redirect'],
    [{ redirect_uri: chromiumappRedirect('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') }, 'bad_redirect'],
  ])('%o → %s', (o, reason) => {
    expect(parseConnectQuery(query(o))).toEqual({ ok: false, reason })
  })
  it('a missing browser label falls back to Chrome', () => {
    const r = parseConnectQuery(query({ browser: undefined }))
    expect(r.ok && r.value.browser).toBe('Chrome')
  })
})

describe('cancelUrl', () => {
  it('keeps state', () => {
    const u = new URL(cancelUrl(chromiumappRedirect(EXT), 'st&1'))
    expect(u.origin).toBe(`https://${EXT}.chromiumapp.org`)
    expect(u.searchParams.get('error')).toBe('access_denied')
    expect(u.searchParams.get('state')).toBe('st&1')
  })
  it("carries the server's refusal back to the extension as error=<reason>", () => {
    for (const r of ['extension_not_allowed', 'not_staff', 'redirect_mismatch', 'extension_disabled'] as const) {
      const u = new URL(cancelUrl(chromiumappRedirect(EXT), 'st', r))
      expect(u.searchParams.get('error')).toBe(r)
      expect(u.searchParams.get('state')).toBe('st')
    }
  })
})

/** Keycloak refuses a redirect_uri whose query has an OAuth response parameter (verified on Keycloak 26). */
const OAUTH_RESPONSE_PARAMS = ['state', 'code', 'error', 'iss', 'session_state']

describe('stashConnectQuery / connectQuery (the 1.31.1 "connection cancelled" report)', () => {
  const memory = () => {
    const m = new Map<string, string>()
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
  }
  const search = '?' + new URLSearchParams(query() as Record<string, string>).toString()

  it('moves the extension query out of the URL keycloak-js sends to Keycloak as redirect_uri, and gives it back after sign-in', () => {
    const storage = memory()
    let replaced = ''
    expect(stashConnectQuery({ pathname: '/extension/connect', search, hash: '' }, storage, (u) => (replaced = u))).toBe(true)
    expect(replaced).toBe('/extension/connect')
    // What keycloak-js now uses as redirect_uri carries none of the names Keycloak refuses.
    const redirectUri = new URL(replaced, 'https://yoda.example.org')
    for (const p of OAUTH_RESPONSE_PARAMS) expect(redirectUri.searchParams.has(p), p).toBe(false)
    expect(storage.m.get(CONNECT_QUERY_KEY)).toBe(search)
    // Back from Keycloak (#state=…&code=… in the fragment, no query): the page reads the stashed query.
    expect(parseConnectQuery(connectQuery({}, storage))).toEqual(parseConnectQuery(query()))
  })

  it('leaves other pages, an empty query and a failing storage alone', () => {
    const storage = memory()
    const replace = () => {
      throw new Error('must not replace')
    }
    expect(stashConnectQuery({ pathname: '/work', search, hash: '' }, storage, replace)).toBe(false)
    expect(stashConnectQuery({ pathname: '/extension/connect', search: '', hash: '' }, storage, replace)).toBe(false)
    const broken = { getItem: () => null, setItem: () => { throw new Error('blocked') } }
    expect(stashConnectQuery({ pathname: '/extension/connect', search, hash: '' }, broken, replace)).toBe(false)
    expect(storage.m.size).toBe(0)
  })

  it("the route's own query wins over a stashed one; no storage gives the route query", () => {
    const storage = memory()
    storage.setItem(CONNECT_QUERY_KEY, '?ext=old')
    expect(connectQuery({ ext: 'new' }, storage)).toEqual({ ext: 'new' })
    expect(connectQuery({}, null)).toEqual({})
    expect(connectQuery({}, { getItem: () => { throw new Error('blocked') } })).toEqual({})
  })

  it('the Keycloak plugin stashes the query before keycloak-js is constructed', () => {
    const plugin = readFileSync(new URL('../app/plugins/keycloak.client.ts', import.meta.url), 'utf8')
    const stash = plugin.indexOf('stashConnectQuery(window.location')
    expect(stash).toBeGreaterThan(-1)
    expect(stash).toBeLessThan(plugin.indexOf('new Keycloak('))
  })

  it('the approve page reads the stashed query and sends refusals back with their reason', () => {
    const page = readFileSync(new URL('../app/pages/extension/connect.vue', import.meta.url), 'utf8')
    expect(page).toContain('connectQuery(route.query')
    expect(page).toContain("final.value ? refusal.value : 'access_denied'")
  })
})

describe('the approve page', () => {
  it('nuxt.config.ts has the frame-ancestors rule for /extension/**', () => {
    const cfg = readFileSync(new URL('../nuxt.config.ts', import.meta.url), 'utf8')
    expect(cfg).toMatch(/'\/extension\/\*\*':\s*\{\s*headers:\s*\{[^}]*'Content-Security-Policy':\s*"frame-ancestors 'none'(?:; [^"]*)?"[^}]*'X-Frame-Options':\s*'DENY'/)
  })
  it('every path refuses framing, not only /extension (case variants included)', () => {
    const cfg = readFileSync(new URL('../nuxt.config.ts', import.meta.url), 'utf8')
    expect(cfg).toMatch(/'\/\*\*':\s*\{\s*headers:\s*\{[^}]*"frame-ancestors 'none'(?:; [^"]*)?"[^}]*'X-Frame-Options':\s*'DENY'/)
  })
  it('no page loads an image from another host (security review of #176, B1)', () => {
    const cfg = readFileSync(new URL('../nuxt.config.ts', import.meta.url), 'utf8')
    expect(cfg).toMatch(/'\/\*\*':\s*\{\s*headers:\s*\{\s*'Content-Security-Policy':\s*"frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:"/)
  })
  it('/extension/connect is not behind the staff guard: a requester gets the page and its own message', () => {
    expect(isStaffPath('/extension/connect')).toBe(false)
    expect(forbiddenFor({ id: 'x', username: 'n', displayName: 'n', email: null, isStaff: false, isAdmin: false }, '/extension/connect')).toBeNull()
  })
  it.each(['th.json', 'en.json'])('%s has the connect keys', (f) => {
    const l = load(f)
    for (const k of ['title', 'intro', 'origin', 'extensionId', 'browser', 'mayDo', 'mayReport', 'mayListProjects', 'onlyAfterConnect', 'approve', 'cancel', 'notAllowed', 'notStaff', 'badQuery', 'failed', 'done', 'signedInAs', 'backToExtension', 'rateLimited', 'disabled', 'framed', 'mayReadRules', 'redirectMismatch']) {
      expect(typeof lookup(l, `extension.connect.${k}`), k).toBe('string')
    }
    expect(lookup(l, 'extension.connect.notAllowed')).toContain('{id}')
  })
  it('uses the testids and never renders HTML', () => {
    const page = readFileSync(new URL('../app/pages/extension/connect.vue', import.meta.url), 'utf8')
    for (const id of ['connect-approve', 'connect-cancel', 'connect-error']) expect(page).toContain(`data-testid="${id}"`)
    expect(page).not.toContain('v-html')
    expect(page).toContain('location.replace')
    expect(page).toContain('window.top !== window.self')
    expect(page).toContain('redirectTo.startsWith(')
  })
})
