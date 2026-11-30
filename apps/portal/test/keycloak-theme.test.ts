import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The Yoda Keycloak themes (docs/design/keycloak-theme.md): login, account console and email. Static checks; the
// release workflow's keycloak-install job loads the sign-in page through the proxy and checks the CSS is served.

const ROOT = fileURLToPath(new URL('../../../infra/keycloak/themes/yoda/', import.meta.url))
const text = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const files = (dir: string, re: RegExp): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name), re) : re.test(e.name) ? [join(dir, e.name)] : []))
const messages = (kind: string, lang: string) =>
  new Map(
    text(`${kind}/messages/messages_${lang}.properties`)
      .split('\n')
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as const),
  )

describe('Yoda Keycloak themes: one per kind', () => {
  it('login extends base, account extends the keycloak.v3 console, email extends base; th and en', () => {
    expect(text('login/theme.properties')).toMatch(/^parent=base$/m)
    expect(text('account/theme.properties')).toMatch(/^parent=keycloak\.v3$/m)
    expect(text('account/theme.properties')).toMatch(/^darkMode=false$/m)
    expect(text('email/theme.properties')).toMatch(/^parent=base$/m)
    expect(text('email/theme.properties')).toMatch(/^locales=th,en$/m)
  })

  for (const kind of ['login', 'email']) {
    it(`${kind}: every Yoda message the templates use exists in Thai and English`, () => {
      const th = messages(kind, 'th')
      const en = messages(kind, 'en')
      expect([...th.keys()].sort()).toEqual([...en.keys()].sort())
      const used = new Set<string>()
      for (const f of files(kind, /\.ftl$/)) for (const m of text(f).matchAll(/msg\("(yoda[A-Za-z]+|[A-Za-z]+Yoda)"/g)) used.add(m[1]!)
      expect(used.size).toBeGreaterThan(10)
      for (const k of used) {
        expect(th.has(k), `${kind} th: ${k}`).toBe(true)
        expect(en.has(k), `${kind} en: ${k}`).toBe(true)
      }
    })
  }

  it('apostrophes are doubled for Keycloak message formatting', () => {
    for (const f of files('.', /\.properties$/).filter((f) => f.includes('messages'))) {
      for (const line of text(f).split('\n').filter((l) => !l.startsWith('#') && l.includes("'"))) expect(line.replaceAll("''", ''), f).not.toContain("'")
    }
  })

  it('the login theme has its own page for everything a person can reach', () => {
    for (const page of ['login', 'login-reset-password', 'login-update-password', 'login-otp', 'login-config-totp', 'login-verify-email', 'login-page-expired', 'error', 'info', 'logout-confirm', 'terms']) {
      expect(existsSync(join(ROOT, `login/${page}.ftl`)), page).toBe(true)
    }
  })

  it('emails: HTML and plain text for each, inside the Yoda layout', () => {
    const html = files('email/html', /\.ftl$/).map((f) => f.split('/').pop())
    const plain = files('email/text', /\.ftl$/).map((f) => f.split('/').pop())
    expect(html.sort()).toEqual(plain.sort())
    for (const name of ['password-reset.ftl', 'email-verification.ftl', 'executeActions.ftl', 'event-update_totp.ftl', 'event-remove_totp.ftl', 'email-test.ftl']) expect(html).toContain(name)
    for (const f of files('email/html', /\.ftl$/).filter((f) => !f.endsWith('template.ftl'))) expect(text(f), f).toContain('<@layout.emailLayout>')
    for (const f of files('email/text', /\.ftl$/).filter((f) => !f.endsWith('template.ftl'))) expect(text(f), f).toContain('<@layout.textLayout>')
    // Inline styles only (mail clients drop <style>), and the header reads without images.
    const layout = text('email/html/template.ftl')
    expect(layout).not.toContain('<style')
    expect(layout).not.toContain('<img')
  })
})

describe('fun touches only on the sign-in page (docs/design/jedi-touch.md)', () => {
  it('only login.ftl asks for them; error, expired and status pages never do', () => {
    const asking = files('login', /\.ftl$/).filter((f) => /registrationLayout[^>]*\bfun=true/.test(text(f)))
    expect(asking).toEqual(['login/login.ftl'])
  })
  it('the layout honours the server switch and the portal\'s (realm attribute yoda.funMode)', () => {
    const t = text('login/template.ftl')
    expect(t).toContain("(properties.funMode!'false')?trim == 'true'")
    expect(t).toContain("realm.attributes['yoda.funMode']")
    expect(readFileSync(join(ROOT, '../yoda-plain/login/theme.properties'), 'utf8')).toMatch(/^funMode=false$/m)
  })
})

describe('caching: a new theme reaches browsers after an upgrade', () => {
  it('the layout adds the theme revision to its CSS and image links; the account CSS too', () => {
    expect(text('login/theme.properties')).toContain('themeRev=${env.YODA_THEME_REV:dev}')
    const t = text('login/template.ftl')
    expect(t).toContain('/${style}?v=${yodaRev}')
    expect(t).toContain('.svg?v=${yodaRev}')
    expect(text('account/theme.properties')).toMatch(/^styles=css\/account\.css\?v=\$\{env\.YODA_THEME_REV:dev\}$/m)
  })
  it('compose passes the revision deploy.sh pins', () => {
    const compose = readFileSync(join(ROOT, '../../../../docker-compose.prod.yml'), 'utf8')
    expect(compose).toContain('YODA_THEME_REV: ${YODA_KEYCLOAK_THEME_REV:-dev}')
    expect(readFileSync(join(ROOT, '../../../../ops/deploy/deploy.sh'), 'utf8')).toContain('YODA_KEYCLOAK_THEME_REV=%s')
  })
  it('the account console uses the login theme\'s font files (same resource version)', () => {
    const css = text('account/resources/css/account.css')
    const urls = [...css.matchAll(/url\('\.\.\/\.\.\/\.\.\/login\/yoda\/([^']+)'\)/g)].map((m) => m[1]!)
    expect(urls.length).toBe(6)
    for (const u of urls) expect(existsSync(join(ROOT, 'login/resources', u)), u).toBe(true)
  })
})

// WCAG 2.x relative luminance and contrast.
const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x! + 0.05) / (y! + 0.05)
}

describe('contrast: every text pair the themes use meets WCAG AA (4.5:1)', () => {
  const pairs: [string, string, string][] = [
    ['text on card', '#1A2433', '#FFFFFF'],
    ['secondary text on card', '#556275', '#FFFFFF'],
    ['secondary text on page', '#556275', '#F4F6F9'],
    ['link on card', '#1F5FBF', '#FFFFFF'],
    ['link on page', '#1F5FBF', '#F4F6F9'],
    ['button text on primary', '#FFFFFF', '#1F5FBF'],
    ['button text on primary hover', '#FFFFFF', '#184C99'],
    ['brand subtitle on navy', '#C3D0E2', '#0B2545'],
    ['wisdom line on navy', '#8BA0BF', '#0B2545'],
    ['error', '#A8261D', '#FBE8E6'],
    ['error on card', '#A8261D', '#FFFFFF'],
    ['warning', '#7A4F00', '#FCF0D7'],
    ['success', '#1D6B3A', '#E5F3EA'],
    ['info', '#1A4F9E', '#E8F0FB'],
    ['account menu on navy', '#C3D0E2', '#0B2545'],
    ['account current item', '#FFFFFF', '#163A66'],
    ['email header subtitle', '#C3D0E2', '#0B2545'],
  ]
  for (const [name, fg, bg] of pairs) it(`${name} (${fg} on ${bg})`, () => expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5))
  it('the colours tested are the ones in the CSS', () => {
    const css = text('login/resources/css/yoda.css') + text('account/resources/css/account.css') + text('email/html/template.ftl')
    for (const [, fg, bg] of pairs) for (const c of [fg, bg]) if (c !== '#FFFFFF') expect(css.toUpperCase(), c).toContain(c)
  })
})
