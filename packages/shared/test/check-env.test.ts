import { describe, expect, it } from 'vitest'
import { importRows, isRealEnvName, mergeCheckEnv, parseEnvText, plainSetting, secretLooking } from '../src/check-env.js'

/** 1.87.0: Import for the environment for checks. Fake values only. */
describe('parseEnvText', () => {
  it('reads comments, quotes, the export prefix and multi-line values', () => {
    const text = [
      '# a comment',
      'export NODE_ENV=development',
      'PORT=3000 # the dev port',
      'COLOR=#fff',
      "SINGLE='a # not a comment'",
      'DOUBLE="line\\nnext \\"q\\""',
      'MULTI="one',
      'two"',
      "PEM='-----BEGIN",
      "x'",
      'EMPTY=',
      '  SPACED = value  ',
      'not a setting',
      'BAD-NAME=1',
      'PORT=4000',
    ].join('\n')
    expect(parseEnvText(text)).toEqual([
      { name: 'NODE_ENV', value: 'development' },
      { name: 'COLOR', value: '#fff' },
      { name: 'SINGLE', value: 'a # not a comment' },
      { name: 'DOUBLE', value: 'line\nnext "q"' },
      { name: 'MULTI', value: 'one\ntwo' },
      { name: 'PEM', value: '-----BEGIN\nx' },
      { name: 'EMPTY', value: '' },
      { name: 'SPACED', value: 'value' },
      { name: 'PORT', value: '4000' },
    ])
  })

  it('skips a quote that never closes, and reads CRLF and a BOM', () => {
    expect(parseEnvText('﻿A=1\r\nB="open\r\nC=3')).toEqual([{ name: 'A', value: '1' }])
  })
})

describe('what looks secret', () => {
  it('by name or by value', () => {
    for (const [n, v] of [
      ['DB_PASSWORD', 'x'],
      ['JWT_SECRET', 'changeme'],
      ['GITHUB_TOKEN', ''],
      ['API_KEY', 'abc'],
      ['STRIPE_PRIVATE', 'x'],
      ['SENTRY_DSN', 'https://k@o.ingest.example/1'],
      ['DATABASE_URL', 'postgres://app:pw@db:5432/app'],
      ['CALLBACK', 'https://x.example/cb?token=abc'],
      ['SOMETHING', 'not-a-real-secret-Zq7Xw2Vt9Ks4'],
      ['HASH', 'deadbeefdeadbeefdeadbeefdeadbeef'],
      ['CREDENTIALS_FILE', 'x.json'],
    ]) expect(secretLooking(n!, v!), n).toBe(true)
    for (const [n, v] of [
      ['NODE_ENV', 'development'],
      ['PORT', '3000'],
      ['DB_HOST', 'localhost'],
      ['API_BASE_URL', 'http://localhost:8080/api'],
      ['FEATURE_NEW_UI', 'true'],
      ['LOG_LEVEL', 'debug'],
      ['TZ', 'Asia/Bangkok'],
    ]) {
      expect(secretLooking(n!, v!), n).toBe(false)
      expect(plainSetting(n!, v!), n).toBe(true)
    }
    expect(isRealEnvName('.env')).toBe(true)
    expect(isRealEnvName('.env.production')).toBe(true)
    expect(isRealEnvName('.env.example')).toBe(false)
    expect(isRealEnvName('.ENV.Sample')).toBe(false)
  })
})

describe('importRows and mergeCheckEnv', () => {
  const example = { source: '.env.example', real: false, entries: parseEnvText('NODE_ENV=development\nPORT=3000\nDB_PASSWORD=changeme\nAPP_TITLE=Clinic Portal\nLOG_LEVEL=info\n') }
  it('plain settings ticked with their value; secret-looking ones unticked and blank; set ones kept unless ticked', () => {
    const rows = importRows([example], [{ name: 'PORT', value: '8080' }, { name: 'LOG_LEVEL', value: 'info' }])
    const by = Object.fromEntries(rows.map((r) => [r.name, r]))
    expect(by.NODE_ENV).toMatchObject({ value: 'development', checked: true, secret: false, status: 'new', current: null })
    expect(by.DB_PASSWORD).toMatchObject({ value: '', checked: false, secret: true, status: 'new' })
    expect(by.PORT).toMatchObject({ value: '3000', checked: false, status: 'changed', current: '8080' })
    expect(by.LOG_LEVEL).toMatchObject({ checked: false, status: 'same' })
    // Not plainly a setting by its name or value: offered, unticked.
    expect(by.APP_TITLE).toMatchObject({ value: 'Clinic Portal', checked: false, secret: false })
  })

  it('a real .env file: secret values blank, nothing ticked, the row marked', () => {
    const real = { source: 'apps/api/.env', real: true, entries: parseEnvText('NODE_ENV=production\nAPI_KEY=not-a-real-secret-Zq7Xw2Vt9Ks4\nEXTRA=1\n') }
    const rows = importRows([example, real], [])
    const by = Object.fromEntries(rows.map((r) => [r.name, r]))
    // The example's value stays; the real file is named as a source and the row is no longer ticked.
    expect(by.NODE_ENV).toMatchObject({ value: 'development', fromReal: true, checked: false, sources: ['.env.example', 'apps/api/.env'] })
    expect(by.API_KEY).toMatchObject({ value: '', secret: true, fromReal: true, checked: false })
    // Security re-review 2 of #170, V5: a value only a real file has is never sent, secret-looking or not.
    expect(by.EXTRA).toMatchObject({ value: '', fromReal: true, checked: false })
    expect(JSON.stringify(rows)).not.toContain('Zq7Xw2Vt9Ks4')
  })

  it('V5: short secrets and secret-ish names are secret; a real file sends no value at all', () => {
    for (const [n, v] of [['DB_PW', 'hunter22'], ['ADMIN_PIN', '884213'], ['JWT_SIGNING', 'correct-horse-battery'], ['APP_SEED', 'Hello123World'], ['ENCRYPTION', 'Zq7Xw2Vt9Ks4'], ['HMAC_KEY_ID', 'abc'], ['SMTP_OTP', '123456'], ['BILLING_REF', 'ab12cd34ef']]) expect(secretLooking(n!, v!), n).toBe(true)
    for (const [n, v] of [['NODE_ENV', 'production'], ['PORT', '3000'], ['PINNED', 'yes']]) expect(secretLooking(n!, v!), n).toBe(false)
    const real = { source: '.env', real: true, entries: parseEnvText('SERVICE_NAME=billing\nOPAQUE=Zq7Xw2Vt9Ks4\n') }
    const rows = importRows([real], [])
    expect(rows.every((r) => r.value === '' && !r.checked)).toBe(true)
    expect(JSON.stringify(rows)).not.toContain('Zq7Xw2Vt9Ks4')
  })

  it('L4: plain settings are not secret for a word inside their name, a URL, a version or an id', () => {
    for (const [n, v] of [['SIGNUP_ENABLED', 'true'], ['DESIGN_SYSTEM', 'v2'], ['ASSIGNEE_GROUP', 'devs'], ['API_BASE', 'https://example.test/v1'], ['BUILD_ID', 'abc12345'], ['SENTRY_RELEASE', 'release-2024'], ['APP_VERSION_TAG', 'v1.20.3-rc1'], ['AUTHOR_NAME', 'Clinic Team'], ['SESSION_TIMEOUT', '30m']]) expect(secretLooking(n!, v!), n).toBe(false)
    for (const [n, v] of [['JWT_SIGNING_KEY', 'x'], ['SIGNING_SECRET', 'x'], ['OAUTH_CLIENT_SECRET', 'x'], ['STRIPE_APIKEY', 'x'], ['PUBKEY', 'x'], ['SESSION', 'x'], ['ApiAuth', 'x'], ['API_BASE', 'https://u:p@example.test/v1'], ['BUILD_ID', 'not-a-real-secret-Zq7Xw2Vt9Ks4']]) expect(secretLooking(n!, v!), n).toBe(true)
  })

  it("V6: merge drops a value that cannot be written in quotes safely", () => {
    expect(mergeCheckEnv([], [{ name: 'A', value: "'$(id)'" }, { name: 'B', value: '$(id)' }, { name: 'C', value: "it's" }])).toEqual([
      { name: 'B', value: '$(id)' },
      { name: 'C', value: "it's" },
    ])
  })

  it('merge keeps what is set, sets ticked names in place and adds new ones', () => {
    expect(mergeCheckEnv([{ name: 'A', value: '1' }, { name: 'B', value: '2' }], [{ name: 'B', value: '3' }, { name: 'C', value: '4' }, { name: 'BAD NAME', value: 'x' }, { name: 'D', value: 'a\nb' }])).toEqual([
      { name: 'A', value: '1' },
      { name: 'B', value: '3' },
      { name: 'C', value: '4' },
    ])
  })
})
