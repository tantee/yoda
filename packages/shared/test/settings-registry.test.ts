import { describe, expect, it } from 'vitest'
import { SETTINGS, SETTING_ENV_NAMES, SETTING_KEYS, byCategory, byEnvName, secretHint, settingDef } from '../src/index.js'

describe('settings registry', () => {
  it('has unique keys and env names', () => {
    expect(new Set(SETTING_KEYS).size).toBe(SETTING_KEYS.length)
    const envNames = SETTING_KEYS.map((k) => settingDef(k).envName).filter(Boolean)
    expect(new Set(envNames).size).toBe(envNames.length)
    expect(SETTING_ENV_NAMES.length).toBe(envNames.length)
  })

  it('looks settings up by env name and category', () => {
    expect(byEnvName('SMTP_HOST')?.key).toBe('smtp.host')
    expect(byEnvName('PORTAL_URL')?.key).toBe('org.publicUrl')
    expect(byEnvName('NUXT_PUBLIC_ORG_LINE')?.key).toBe('org.line')
    expect(byEnvName('NOPE')).toBeUndefined()
    expect(byCategory('email').map((d) => d.key)).toEqual(['smtp.host', 'smtp.port', 'smtp.secure', 'smtp.user', 'smtp.password', 'smtp.from'])
  })

  it('keeps bootstrap-only settings out of the UI (8.6, D9)', () => {
    for (const env of ['DATABASE_URL', 'YODA_MASTER_KEY', 'PORT', 'MIGRATE_ON_START', 'S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_BUCKET', 'S3_REGION', 'LINE_API_URL', 'TELEGRAM_API_URL', 'YODA_VERSION', 'POSTGRES_PASSWORD', 'NUXT_CORE_URL']) {
      const d = byEnvName(env)!
      expect(d.bootstrapOnly, env).toBe(true)
      expect(d.uiEditable, env).toBe(false)
    }
    for (const d of SETTING_KEYS.map(settingDef)) if (d.bootstrapOnly) expect(d.uiEditable, d.key).toBe(false)
  })

  it('marks the inventory secrets secret', () => {
    const secrets = SETTING_KEYS.map(settingDef).filter((d) => d.secret && !d.bootstrapOnly).map((d) => d.key)
    expect(secrets.sort()).toEqual(
      ['ai.anthropicApiKey', 'ai.openaiApiKey', 'ai.customApiKey', 'ai.providerKeys', 'gitlab.token', 'gitlab.webhookSecret', 'smtp.password', 'line.accessToken', 'line.channelSecret', 'telegram.botToken', 'telegram.webhookSecret', 'proxy.keyPem', 'web.searchApiKey'].sort(),
    )
    expect(settingDef('smtp.password').boundTo).toEqual(['smtp.host', 'smtp.port', 'smtp.secure'])
    expect(settingDef('gitlab.token').boundTo).toEqual(['gitlab.url'])
    expect(settingDef('ai.openaiApiKey').boundTo).toEqual(['ai.openaiBaseUrl'])
    expect(settingDef('ai.customApiKey').boundTo).toEqual(['ai.customBaseUrl'])
    // 1.8.0: the provider list's keys, one JSON map: never a hint (its last characters would be JSON and key).
    expect(settingDef('ai.providerKeys').hintless).toBe(true)
  })

  it('has the web lookup settings (1.20.0): on by default, native search, domain lists normalized', () => {
    expect(settingDef('web.enabled').default).toBe(true)
    expect(settingDef('web.searchBackend').default).toBe('native')
    expect(SETTINGS['web.blockedDomains'].schema.parse('https://Ads.Example/x, tracker.example')).toEqual(['ads.example', 'tracker.example'])
    expect(SETTINGS['web.allowedDomains'].schema.safeParse(['not a domain']).success).toBe(false)
    expect(SETTINGS['web.searchPriceUsd'].schema.parse('0.005')).toBe(0.005)
  })

  it('uses the apply modes of the inventory and R5', () => {
    expect(settingDef('ai.workers').apply).toBe('restart')
    expect(settingDef('runners.mcpEnabled').apply).toBe('restart')
    expect(settingDef('smtp.host').apply).toBe('reconnect')
    expect(settingDef('work.dailyTaskCap').apply).toBe('live')
  })

  it('parses env strings into typed values', () => {
    expect(SETTINGS['smtp.port'].schema.parse('465')).toBe(465)
    expect(SETTINGS['smtp.secure'].schema.parse('true')).toBe(true)
    expect(SETTINGS['smtp.secure'].schema.parse(false)).toBe(false)
    expect(SETTINGS['smtp.secure'].schema.safeParse('yes').success).toBe(false)
    expect(SETTINGS['gitlab.url'].schema.parse('https://gitlab.example.org/')).toBe('https://gitlab.example.org')
    expect(SETTINGS['oidc.bootstrapAdmins'].schema.parse(' a, b ,,')).toEqual(['a', 'b'])
    expect(SETTINGS['telegram.botUsername'].schema.parse('@yoda_bot')).toBe('yoda_bot')
    expect(SETTINGS['runners.leaseSeconds'].schema.safeParse('60').success).toBe(false)
    expect(SETTINGS['ai.modelDraft'].schema.safeParse('gpt-4').success).toBe(false)
    expect(SETTINGS['gitlab.webhookSecret'].schema.safeParse('short').success).toBe(false)
  })

  it('defaults validate against their own schema', () => {
    for (const d of SETTING_KEYS.map(settingDef)) {
      if (d.default !== undefined) expect(d.schema.safeParse(d.default).success, d.key).toBe(true)
    }
  })

  it('has the extension settings, each with a default; the file directories are bootstrap only', () => {
    const keys = byCategory('extension').map((d) => d.key)
    expect(keys).toEqual([
      'extension.enabled',
      'extension.allowedIds',
      'extension.accessTtlMinutes',
      'extension.refreshIdleDays',
      'extension.refreshAbsoluteDays',
      'extension.reauthDays',
      'extension.maxVideoSeconds',
      'extension.mediaRetentionDays',
      'extension.logRetentionDays',
      'extension.chromeStoreUrl',
      'extension.edgeStoreUrl',
      'extension.dirs',
    ])
    const STORE_URLS = ['extension.chromeStoreUrl', 'extension.edgeStoreUrl']
    for (const d of byCategory('extension')) {
      // The store listings are unset until the owner lists the extension.
      if (STORE_URLS.includes(d.key)) expect(d.default, d.key).toBeUndefined()
      else expect(d.default, d.key).toBeDefined()
      expect(d.scope, d.key).toBe('core')
      if (d.key === 'extension.dirs') continue
      expect(d.uiEditable, d.key).toBe(true)
      expect(d.apply, d.key).toBe('live')
      expect(d.envName, d.key).toBeUndefined()
    }
    expect(settingDef('extension.dirs')).toMatchObject({ envName: 'YODA_EXTENSION_DIRS', bootstrapOnly: true, uiEditable: false, default: ['/srv/yoda-extension', '/app/extension'] })
    expect(SETTINGS['extension.allowedIds'].schema.safeParse(['a'.repeat(32)]).success).toBe(true)
    expect(SETTINGS['extension.allowedIds'].schema.safeParse(['not-an-id']).success).toBe(false)
    expect(SETTINGS['extension.accessTtlMinutes'].schema.safeParse(4).success).toBe(false)
    expect(SETTINGS['extension.accessTtlMinutes'].schema.safeParse(240).success).toBe(true)
    expect(SETTINGS['extension.maxVideoSeconds'].schema.safeParse(61).success).toBe(false)
    expect(SETTINGS['extension.mediaRetentionDays'].schema.safeParse(0).success).toBe(true)
    expect(SETTINGS['extension.reauthDays'].schema.safeParse(366).success).toBe(false)
    const id = 'b'.repeat(32)
    expect(SETTINGS['extension.chromeStoreUrl'].schema.safeParse(`https://chromewebstore.google.com/detail/yoda-reporter/${id}`).success).toBe(true)
    expect(SETTINGS['extension.chromeStoreUrl'].schema.safeParse(`https://chromewebstore.google.com/detail/yoda-reporter/${id}?hl=th`).success).toBe(true)
    expect(SETTINGS['extension.chromeStoreUrl'].schema.safeParse(`https://microsoftedge.microsoft.com/addons/detail/yoda-reporter/${id}`).success).toBe(false)
    expect(SETTINGS['extension.chromeStoreUrl'].schema.safeParse('https://chromewebstore.google.com/detail/yoda-reporter/not-an-id').success).toBe(false)
    expect(SETTINGS['extension.edgeStoreUrl'].schema.safeParse(`https://microsoftedge.microsoft.com/addons/detail/yoda-reporter/${id}`).success).toBe(true)
    expect(SETTINGS['extension.edgeStoreUrl'].schema.safeParse(`http://microsoftedge.microsoft.com/addons/detail/yoda-reporter/${id}`).success).toBe(false)
  })

  it('shows the last 4 characters only for long secrets', () => {
    expect(secretHint('x'.repeat(19))).toBeNull()
    expect(secretHint(`${'x'.repeat(16)}a1b2`)).toBe('a1b2')
  })
})
