import { z } from 'zod'
import { isExtensionId, storeListingId } from '../extension-id.js'
import { AiPresetId } from './ai-presets.js'
import { AiProviderList } from './ai-providers.js'
import { WebDomainList, WebSearchBackend } from '../web.js'
import { adminConsoleBase } from '../people.js'
import { WorkLanguage } from '../language.js'

/**
 * The settings registry (installer proposal §5.1, inventory §9): one declaration per setting, shared by core and
 * the portal. Precedence is env > database > default; a value set in env is locked in the UI. A test keeps the
 * `envName`s in sync with core's `envSchema`, the portal runtime config and the runbook's variable table.
 */

export const SettingCategory = z.enum([
  'general',
  'signin',
  'ai',
  'language',
  'web',
  'gitlab',
  'email',
  'line',
  'telegram',
  'runners',
  'backups',
  'storage',
  'security',
  'extension',
  'network',
])
export type SettingCategory = z.infer<typeof SettingCategory>

/** Who reads the value: core, the portal, the backup container, the Keycloak login theme, or compose itself. */
export type SettingScope = 'core' | 'portal' | 'backup' | 'keycloak-theme' | 'compose'

/** live: read per use; reconnect: rebuilds a client; restart: read once at boot (5.1). */
export type SettingApply = 'live' | 'reconnect' | 'restart'

export type TestActionId = 'smtp' | 'line' | 'telegram' | 'gitlab' | 'oidc' | 'ai' | 'storage' | 'backup'

/** Where a stored row came from (`settings.source`). */
export const SettingWriteSource = z.enum(['ui', 'setup', 'env', 'import', 'cli', 'recovery', 'upgrade'])
export type SettingWriteSource = z.infer<typeof SettingWriteSource>

export type SettingDef<S extends z.ZodTypeAny = z.ZodTypeAny> = {
  key: string
  /** Validates a stored or submitted value; accepts the env string form too (env values go through it). */
  schema: S
  category: SettingCategory
  /** Encrypted at rest, write-only in the API, fingerprinted (never stored) in the audit log. */
  secret: boolean
  /** The env variable that overrides the stored value (and is imported on boot unless bootstrap-only). */
  envName?: string
  scope: SettingScope
  apply: SettingApply
  /** False: shown read-only or hidden; the store refuses writes (8.6). */
  uiEditable: boolean
  /** Env/bootstrap only: never stored in the database, never imported (§6.3, 8.6). */
  bootstrapOnly: boolean
  default?: z.output<S>
  /** Credential-bound endpoints: changing one of these clears this secret unless a new one is given (8.6). */
  boundTo?: string[]
  test?: TestActionId
  /** A secret whose stored value is structured (JSON): it never shows a hint (its last characters are syntax). */
  hintless?: boolean
}

// Schemas take the env string form as well as the typed value, so env and stored values go through one rule.
const text = z.string().min(1)
const trimSlash = (s: string) => s.replace(/\/+$/, '')
const url = z.string().url().transform(trimSlash)
const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean())
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max)
/** `<provider id>:<model>`: the id of a provider in `ai.providers` (or a pre-1.8.0 slot: anthropic, openai, custom). */
export const AI_MODEL_SPEC_RE = /^[a-z][a-z0-9-]{0,31}:\S.*$/
const modelId = z.string().regex(AI_MODEL_SPEC_RE, 'must be provider:model, e.g. anthropic:claude-opus-5-5')
const list = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v),
  z.array(z.string().min(1)),
)
const extensionIds = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v),
  z.array(z.string().refine(isExtensionId, 'must be a 32-letter extension ID (a-p)')),
)
/** A Yoda Reporter store listing (its detail page), whose item ID core then allows to connect. */
const storeUrl = (store: 'chrome' | 'edge') =>
  url.refine(
    (u) => storeListingId(store, u) !== null,
    store === 'chrome'
      ? 'must be the Chrome Web Store page of the extension, https://chromewebstore.google.com/detail/<name>/<id>'
      : 'must be the Edge Add-ons page of the extension, https://microsoftedge.microsoft.com/addons/detail/<name>/<id>',
  )
/** One DNS host name, lower case (no scheme, port, path, wildcard or IP address), as the proxy serves it. */
export const PROXY_HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const hostName = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/\.$/, '') : v),
  z.string().regex(PROXY_HOST_NAME, 'must be one host name such as portal.example.org').refine((h) => !/^[0-9.]+$/.test(h), 'must be a host name, not an IP address'),
)
// No spaces, braces or quotes: the address goes into the proxy's configuration.
const email = z.string().regex(/^[^\s{}"@]+@[^\s{}"@]+\.[^\s{}"@]+$/, 'must be an email address')
/** The largest certificate chain or key the proxy settings take (PEM text). */
export const PROXY_PEM_MAX = 65_536
/** Who may chat with the secretary from LINE / Telegram. */
export const ChatAudience = z.enum(['staff', 'requesters', 'both'])
export type ChatAudience = z.infer<typeof ChatAudience>
const chatAudience = ChatAudience
/** How Telegram updates reach core: its webhook, or long polling (`getUpdates`). */
export const TelegramDeliveryMode = z.enum(['webhook', 'polling'])
export type TelegramDeliveryMode = z.infer<typeof TelegramDeliveryMode>
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM')

type Base = Omit<SettingDef, 'schema' | 'default' | 'uiEditable' | 'bootstrapOnly' | 'secret' | 'scope' | 'apply'>
type Opts<S extends z.ZodTypeAny> = Partial<Pick<SettingDef<S>, 'uiEditable' | 'bootstrapOnly' | 'secret' | 'scope' | 'apply' | 'default' | 'hintless'>>

/** A UI-editable core setting unless the options say otherwise. */
function def<const K extends string, S extends z.ZodTypeAny>(
  key: K,
  schema: S,
  base: Omit<Base, 'key'>,
  opts: Opts<S> = {},
): SettingDef<S> & { key: K } {
  return {
    key,
    schema,
    ...base,
    secret: opts.secret ?? false,
    scope: opts.scope ?? 'core',
    apply: opts.apply ?? 'live',
    uiEditable: opts.uiEditable ?? true,
    bootstrapOnly: opts.bootstrapOnly ?? false,
    ...(opts.hintless ? { hintless: true } : {}),
    ...(opts.default !== undefined ? { default: opts.default } : {}),
  }
}

/** Env/bootstrap only (8.6): never stored, never imported, never editable. */
const boot = { uiEditable: false, bootstrapOnly: true, apply: 'restart' } as const

const DEFS = [
  // 9.1 Core: bootstrap
  def('boot.port', int(0, 65535), { category: 'general', envName: 'PORT' }, { ...boot, default: 4000 }),
  def('boot.databaseUrl', text, { category: 'storage', envName: 'DATABASE_URL' }, { ...boot, secret: true }),
  def('boot.migrateOnStart', bool, { category: 'storage', envName: 'MIGRATE_ON_START' }, { ...boot, default: true }),
  def('storage.s3Endpoint', url, { category: 'storage', envName: 'S3_ENDPOINT', test: 'storage' }, { ...boot, default: 'http://localhost:9000' }),
  def('storage.s3Region', text, { category: 'storage', envName: 'S3_REGION' }, { ...boot, default: 'us-east-1' }),
  def('storage.s3Bucket', text, { category: 'storage', envName: 'S3_BUCKET' }, { ...boot, default: 'yoda' }),
  def('storage.s3AccessKey', text, { category: 'storage', envName: 'S3_ACCESS_KEY' }, { ...boot, secret: true }),
  def('storage.s3SecretKey', text, { category: 'storage', envName: 'S3_SECRET_KEY' }, { ...boot, secret: true }),
  def('security.masterKey', text, { category: 'security', envName: 'YODA_MASTER_KEY' }, { ...boot, secret: true }),
  def('security.masterKeyFile', text, { category: 'security', envName: 'YODA_MASTER_KEY_FILE' }, boot),
  // The bootstrap volume's aggregate file (DATABASE_URL and the S3 keys, written by the `init` service, §3.2).
  def('security.bootstrapFile', text, { category: 'security', envName: 'YODA_BOOTSTRAP_FILE' }, boot),
  // Dev only: setup counts as done without the wizard (§13.3).
  def('security.devSkipSetup', bool, { category: 'security', envName: 'YODA_DEV_SKIP_SETUP' }, { ...boot, default: false }),
  // How many proxies in front of core are believed for the client address (1: the portal; 2: behind a reverse proxy).
  def('security.trustedProxyHops', int(1, 5), { category: 'security', envName: 'YODA_TRUSTED_PROXY_HOPS' }, { ...boot, default: 1 }),
  def('security.settingsImport', bool, { category: 'security', envName: 'YODA_SETTINGS_IMPORT' }, { ...boot, default: true }),
  // Dev only: the settings tests may connect to loopback (the fakes on 127.0.0.1).
  def('security.outboundAllowLoopback', bool, { category: 'security', envName: 'YODA_OUTBOUND_ALLOW_LOOPBACK' }, { ...boot, default: false }),

  // 9.1 Core: sign-in
  def('oidc.issuer', url, { category: 'signin', envName: 'OIDC_ISSUER', test: 'oidc' }, { apply: 'reconnect' }),
  def('oidc.clientId', text, { category: 'signin', envName: 'OIDC_CLIENT_ID', test: 'oidc' }, { apply: 'reconnect', default: 'yoda-portal' }),
  def('oidc.jwksUrl', url, { category: 'signin', envName: 'OIDC_JWKS_URL', test: 'oidc' }, { apply: 'reconnect' }),
  def('oidc.staffGroup', text, { category: 'signin', envName: 'STAFF_GROUP' }, { default: '/it-dev' }),
  // Admin → People links here to add and edit users. Unset: the built-in Keycloak's console, or the master realm's
  // console on the issuer's Keycloak (`<Keycloak>/admin/master/console/`); set it when your Keycloak admins sign in
  // to another realm or the console is on another address.
  def(
    'oidc.adminConsoleUrl',
    url.refine((u) => adminConsoleBase(u) !== null, 'must be the Keycloak admin console, https://<host>/admin/<realm>/console/'),
    { category: 'signin' },
  ),
  // Deprecated; still honoured from env (§6.6), never set in the UI.
  def('oidc.bootstrapAdmins', list, { category: 'signin', envName: 'BOOTSTRAP_ADMINS' }, { uiEditable: false, default: [] }),

  // 9.1 Core: AI
  def('ai.anthropicApiKey', text, { category: 'ai', envName: 'ANTHROPIC_API_KEY', test: 'ai' }, { secret: true, apply: 'reconnect' }),
  def(
    'ai.openaiApiKey',
    text,
    { category: 'ai', envName: 'OPENAI_API_KEY', test: 'ai', boundTo: ['ai.openaiBaseUrl'] },
    { secret: true, apply: 'reconnect' },
  ),
  def('ai.openaiBaseUrl', url, { category: 'ai', envName: 'OPENAI_BASE_URL', test: 'ai' }, { apply: 'reconnect' }),
  // The preset of the `openai` slot (ai-presets.ts); unset, it is inferred from the base URL (installs before presets).
  def('ai.openaiPreset', AiPresetId, { category: 'ai', envName: 'AI_OPENAI_PRESET', test: 'ai' }, { apply: 'reconnect' }),
  // A second OpenAI-compatible provider (`custom:` models), e.g. a local Ollama for embeddings.
  def('ai.customPreset', AiPresetId, { category: 'ai', envName: 'AI_CUSTOM_PRESET', test: 'ai' }, { apply: 'reconnect' }),
  def('ai.customBaseUrl', url, { category: 'ai', envName: 'AI_CUSTOM_BASE_URL', test: 'ai' }, { apply: 'reconnect' }),
  def(
    'ai.customApiKey',
    text,
    { category: 'ai', envName: 'AI_CUSTOM_API_KEY', test: 'ai', boundTo: ['ai.customBaseUrl'] },
    { secret: true, apply: 'reconnect' },
  ),
  // 1.8.0: the provider list (ai-providers.ts). Unset, the list is derived from the slots above; the first save
  // from the UI writes it. The keys of the listed providers are one secret, a JSON map `id → key`, written only
  // through the AI save (a key patch), never shown, not even a hint.
  def('ai.providers', AiProviderList, { category: 'ai', test: 'ai' }, { apply: 'reconnect' }),
  def('ai.providerKeys', text, { category: 'ai', test: 'ai' }, { secret: true, apply: 'reconnect', hintless: true }),
  def('ai.modelDraft', modelId, { category: 'ai', envName: 'AI_MODEL_DRAFT', test: 'ai' }, { apply: 'reconnect', default: 'anthropic:claude-opus-5-5' }),
  def('ai.modelFast', modelId, { category: 'ai', envName: 'AI_MODEL_FAST', test: 'ai' }, { apply: 'reconnect', default: 'anthropic:claude-haiku-5-5' }),
  // 1.91.0: the deep role (heavy one-shot generation: sketches, system designs, the SRS); unset = the draft model.
  def('ai.modelDeep', modelId, { category: 'ai', envName: 'AI_MODEL_DEEP', test: 'ai' }, { apply: 'reconnect' }),
  def('ai.embeddingModel', modelId, { category: 'ai', envName: 'AI_EMBEDDING_MODEL', test: 'ai' }, { apply: 'reconnect' }),
  def('ai.workers', int(1, 32), { category: 'ai', envName: 'AI_WORKERS' }, { apply: 'restart', default: 2 }),
  // 1.84.0 (docs/design/language-settings.md): the AI works in one language and writes what people read in another;
  // a project may override each (`projects.language`).
  def('ai.workingLanguage', WorkLanguage, { category: 'language' }, { default: 'en' }),
  def('ai.teamLanguage', WorkLanguage, { category: 'language' }, { default: 'th' }),
  def('ai.commitLanguage', WorkLanguage, { category: 'language' }, { default: 'en' }),
  def('work.dailyTaskCap', int(1, 1000), { category: 'general', envName: 'DAILY_TASK_CAP' }, { default: 8 }),

  // Web lookup for staff-facing AI (agent tasks D6, 1.20.0): on by default for the whole department; searches go
  // through the AI provider's own search tool (`native`) or a configured backend; pages are always fetched by core.
  def('web.enabled', bool, { category: 'web' }, { default: true }),
  def('web.searchBackend', WebSearchBackend, { category: 'web' }, { default: 'native' }),
  def('web.searxngUrl', url, { category: 'web' }),
  def('web.searchApiKey', text, { category: 'web' }, { secret: true }),
  // Unset: the backend's list price (apps/core/src/ai/search-prices.json).
  def('web.searchPriceUsd', z.coerce.number().min(0).max(1), { category: 'web' }),
  def('web.blockedDomains', WebDomainList, { category: 'web' }, { default: [] }),
  def('web.allowedDomains', WebDomainList, { category: 'web' }, { default: [] }),

  // 9.1 Core: GitLab
  def('gitlab.url', url, { category: 'gitlab', envName: 'GITLAB_URL', test: 'gitlab' }, { apply: 'reconnect' }),
  def(
    'gitlab.token',
    text,
    { category: 'gitlab', envName: 'GITLAB_TOKEN', test: 'gitlab', boundTo: ['gitlab.url'] },
    { secret: true, apply: 'reconnect' },
  ),
  def('gitlab.webhookSecret', z.string().min(16), { category: 'gitlab', envName: 'GITLAB_WEBHOOK_SECRET' }, { secret: true }),

  // 9.1 Core: general and runners
  def('org.publicUrl', url, { category: 'general', envName: 'PORTAL_URL' }, { default: 'http://localhost:3000' }),
  def('runners.leaseSeconds', int(180, 86400), { category: 'runners', envName: 'RUNNER_LEASE_SECONDS' }, { default: 600 }),
  // How long a run whose runner went silent (network down, asleep, restarting) is held for that runner; 0: no hold.
  def('runners.holdHours', int(0, 168), { category: 'runners', envName: 'RUNNER_HOLD_HOURS' }, { default: 24 }),
  // R5: restart mode until the /mcp routes get a per-request guard.
  def('runners.mcpEnabled', bool, { category: 'runners', envName: 'MCP_ENABLED' }, { apply: 'restart', default: true }),
  // Handed to a runner when it pairs; unset: the portal's /api.
  def('runners.coreUrl', url, { category: 'runners', envName: 'RUNNER_CORE_URL' }, { apply: 'restart' }),

  // 9.1 Core: email
  def('smtp.host', text, { category: 'email', envName: 'SMTP_HOST', test: 'smtp' }, { apply: 'reconnect' }),
  def('smtp.port', int(1, 65535), { category: 'email', envName: 'SMTP_PORT', test: 'smtp' }, { apply: 'reconnect', default: 587 }),
  def('smtp.secure', bool, { category: 'email', envName: 'SMTP_SECURE', test: 'smtp' }, { apply: 'reconnect', default: false }),
  def('smtp.user', text, { category: 'email', envName: 'SMTP_USER', test: 'smtp' }, { apply: 'reconnect' }),
  def(
    'smtp.password',
    text,
    // Bound to the whole server address: a new port or TLS mode can be another listener (8.6).
    { category: 'email', envName: 'SMTP_PASSWORD', test: 'smtp', boundTo: ['smtp.host', 'smtp.port', 'smtp.secure'] },
    { secret: true, apply: 'reconnect' },
  ),
  def('smtp.from', text, { category: 'email', envName: 'MAIL_FROM', test: 'smtp' }),

  // 9.1 Core: LINE and Telegram. The API base URLs exist for fakes in tests; editable, they would let someone
  // send the token to their own host (8.6), so they are env only.
  def('line.accessToken', text, { category: 'line', envName: 'LINE_CHANNEL_ACCESS_TOKEN', test: 'line' }, { secret: true, apply: 'reconnect' }),
  def('line.channelSecret', text, { category: 'line', envName: 'LINE_CHANNEL_SECRET' }, { secret: true }),
  def('line.apiUrl', url, { category: 'line', envName: 'LINE_API_URL' }, { ...boot, apply: 'reconnect', default: 'https://api.line.me' }),
  def('telegram.botToken', text, { category: 'telegram', envName: 'TELEGRAM_BOT_TOKEN', test: 'telegram' }, { secret: true, apply: 'reconnect' }),
  def(
    'telegram.botUsername',
    z.string().regex(/^@?[A-Za-z0-9_]{5,32}$/, 'must be the bot username').transform((s) => s.replace(/^@/, '')),
    { category: 'telegram', envName: 'TELEGRAM_BOT_USERNAME' },
    // Read-only: filled from the bot's getMe after a token test.
    { uiEditable: false },
  ),
  def(
    'telegram.webhookSecret',
    z.string().regex(/^[A-Za-z0-9_-]{16,256}$/, 'must be 16-256 characters of A-Z, a-z, 0-9, _ and -'),
    { category: 'telegram', envName: 'TELEGRAM_WEBHOOK_SECRET' },
    { secret: true },
  ),
  def('telegram.apiUrl', url, { category: 'telegram', envName: 'TELEGRAM_API_URL' }, { ...boot, apply: 'reconnect', default: 'https://api.telegram.org' }),
  // How updates arrive: Telegram calls the webhook (needs a public HTTPS URL), or core long-polls getUpdates (an
  // outbound connection only). Read-only in the form: the Telegram card switches it, calling deleteWebhook or
  // setWebhook first (`POST /admin/settings/telegram/delivery`, `.../webhook`).
  def('telegram.deliveryMode', TelegramDeliveryMode, { category: 'telegram', envName: 'TELEGRAM_DELIVERY_MODE' }, { uiEditable: false, default: 'webhook' }),

  // Chat with the secretary from LINE / Telegram (on top of notifications): who may chat, and how long incoming
  // messages are collected into one turn (seconds after the last message, and at most since the first).
  def('line.chatEnabled', bool, { category: 'line' }, { default: false }),
  def('line.chatAudience', chatAudience, { category: 'line' }, { default: 'both' }),
  def('line.chatDebounceSeconds', int(1, 30), { category: 'line' }, { default: 4 }),
  def('line.chatMaxWaitSeconds', int(5, 120), { category: 'line' }, { default: 20 }),
  def('telegram.chatEnabled', bool, { category: 'telegram' }, { default: false }),
  def('telegram.chatAudience', chatAudience, { category: 'telegram' }, { default: 'both' }),
  def('telegram.chatDebounceSeconds', int(1, 30), { category: 'telegram' }, { default: 4 }),
  def('telegram.chatMaxWaitSeconds', int(5, 120), { category: 'telegram' }, { default: 20 }),

  // 9.2 Portal. The Keycloak overrides are deprecated: the portal derives them from oidc.issuer / oidc.clientId.
  def('portal.coreUrl', url, { category: 'general', envName: 'NUXT_CORE_URL' }, { ...boot, scope: 'portal' }),
  def('portal.keycloakUrl', url, { category: 'signin', envName: 'NUXT_PUBLIC_KEYCLOAK_URL' }, { ...boot, scope: 'portal', apply: 'live' }),
  def('portal.keycloakRealm', text, { category: 'signin', envName: 'NUXT_PUBLIC_KEYCLOAK_REALM' }, { ...boot, scope: 'portal', apply: 'live' }),
  def('portal.keycloakClientId', text, { category: 'signin', envName: 'NUXT_PUBLIC_KEYCLOAK_CLIENT_ID' }, { ...boot, scope: 'portal', apply: 'live' }),
  def('org.runnerDocsUrl', z.string().url(), { category: 'general', envName: 'NUXT_PUBLIC_RUNNER_DOCS_URL' }, { scope: 'portal', default: 'https://github.com/tantee/yoda#runners' }),
  def('line.addFriendUrl', z.string().url(), { category: 'line', envName: 'NUXT_PUBLIC_LINE_ADD_FRIEND_URL' }, { scope: 'portal' }),
  def('org.line', z.string().max(200), { category: 'general', envName: 'NUXT_PUBLIC_ORG_LINE' }, { scope: 'portal' }),
  def('org.name', z.string().min(1).max(200), { category: 'general' }, { scope: 'portal' }),
  def('org.nameEn', z.string().min(1).max(200), { category: 'general' }, { scope: 'portal' }),
  def('org.defaultLocale', z.enum(['th', 'en']), { category: 'general' }, { scope: 'portal', default: 'th' }),

  // 9.3 Compose, backup and Keycloak theme
  def('compose.imagePrefix', text, { category: 'general', envName: 'YODA_IMAGE_PREFIX' }, { ...boot, scope: 'compose' }),
  def('compose.version', text, { category: 'general', envName: 'YODA_VERSION' }, { ...boot, scope: 'compose' }),
  def('compose.coreDigest', text, { category: 'general', envName: 'YODA_CORE_DIGEST' }, { ...boot, scope: 'compose' }),
  def('compose.portalDigest', text, { category: 'general', envName: 'YODA_PORTAL_DIGEST' }, { ...boot, scope: 'compose' }),
  def('compose.runnerDigest', text, { category: 'general', envName: 'YODA_RUNNER_DIGEST' }, { ...boot, scope: 'compose' }),
  def('compose.backupDigest', text, { category: 'general', envName: 'YODA_BACKUP_DIGEST' }, { ...boot, scope: 'compose' }),
  def('compose.corePort', int(1, 65535), { category: 'general', envName: 'CORE_PORT' }, { ...boot, scope: 'compose', default: 4000 }),
  def('compose.coreBind', text, { category: 'general', envName: 'CORE_BIND' }, { ...boot, scope: 'compose', default: '127.0.0.1' }),
  def('compose.portalPort', int(1, 65535), { category: 'general', envName: 'PORTAL_PORT' }, { ...boot, scope: 'compose', default: 3000 }),
  def('compose.portalBind', text, { category: 'general', envName: 'PORTAL_BIND' }, { ...boot, scope: 'compose', default: '127.0.0.1' }),
  def('compose.postgresUser', text, { category: 'storage', envName: 'POSTGRES_USER' }, { ...boot, scope: 'compose', default: 'yoda' }),
  def('compose.postgresPassword', text, { category: 'storage', envName: 'POSTGRES_PASSWORD' }, { ...boot, scope: 'compose', secret: true }),
  def('compose.postgresDb', text, { category: 'storage', envName: 'POSTGRES_DB' }, { ...boot, scope: 'compose', default: 'yoda' }),
  def('compose.profiles', z.string(), { category: 'general', envName: 'COMPOSE_PROFILES' }, { ...boot, scope: 'compose' }),
  // The built-in HTTPS proxy (docs/operations.md, section 4b), on by default since 1.4.0. The public name, the
  // certificate mode and the ACME email are set in the app (Network/HTTPS: the setup wizard's organisation step and
  // System settings), through the proxy apply route only (it validates, applies through Caddy's admin API and rolls
  // back), never the generic settings save. Set in .env (an install made with `install.sh --with-proxy` before
  // 1.4.0), they are imported on boot and locked until the line is removed. The organisation's certificate and key
  // are written by the apply route only. deploy.sh pins YODA_PROXY_ENABLED, the server's address and host names.
  def('proxy.enabled', bool, { category: 'network', envName: 'YODA_PROXY_ENABLED' }, { ...boot, default: false }),
  def('proxy.domain', hostName, { category: 'network', envName: 'YODA_PROXY_DOMAIN' }),
  def('proxy.certMode', z.enum(['internal', 'files', 'acme']), { category: 'network', envName: 'YODA_PROXY_CERT_MODE' }, { default: 'internal' }),
  def('proxy.acmeEmail', email, { category: 'network', envName: 'YODA_PROXY_ACME_EMAIL' }),
  def('proxy.certPem', z.string().min(1).max(PROXY_PEM_MAX), { category: 'network' }, { uiEditable: false }),
  def('proxy.keyPem', z.string().min(1).max(PROXY_PEM_MAX), { category: 'network' }, { uiEditable: false, secret: true }),
  def('proxy.httpsPort', int(1, 65535), { category: 'network', envName: 'YODA_PROXY_HTTPS_PORT' }, { ...boot, default: 443 }),
  def('proxy.httpPort', int(1, 65535), { category: 'network', envName: 'YODA_PROXY_HTTP_PORT' }, { ...boot, default: 80 }),
  def('proxy.address', text, { category: 'network', envName: 'YODA_PROXY_ADDRESS' }, { ...boot, default: '127.0.0.1' }),
  def('proxy.hostNames', list, { category: 'network', envName: 'YODA_HOST_NAMES' }, { ...boot, default: [] }),
  def('proxy.stateDir', text, { category: 'network', envName: 'YODA_PROXY_STATE_DIR' }, boot),
  def('proxy.adminSocket', text, { category: 'network', envName: 'YODA_PROXY_ADMIN_SOCKET' }, boot),
  def('proxy.bind', text, { category: 'network', envName: 'YODA_PROXY_BIND' }, { ...boot, scope: 'compose', default: '0.0.0.0' }),
  def('proxy.caLabel', text, { category: 'network', envName: 'YODA_PROXY_CA_LABEL' }, { ...boot, scope: 'compose' }),
  def('proxy.acmeCa', text, { category: 'network', envName: 'YODA_PROXY_ACME_CA' }, { ...boot, scope: 'compose' }),
  // The built-in Keycloak (docs/operations.md, section 4c; `install.sh --with-keycloak`). deploy.sh pins
  // YODA_KEYCLOAK_ENABLED from .env and adds the `keycloak` profile; core reaches it inside compose and keeps its
  // realm in step with the public URL. Sign-in uses it when the wizard (or /recovery) chose it: then oidc.jwksUrl is
  // its internal certs URL and oidc.issuer follows org.publicUrl.
  def('keycloak.enabled', bool, { category: 'signin', envName: 'YODA_KEYCLOAK_ENABLED' }, { ...boot, default: false }),
  def('keycloak.url', url, { category: 'signin', envName: 'YODA_KEYCLOAK_URL' }, { ...boot, default: 'http://keycloak:8080/auth' }),
  def('keycloak.clientSecretFile', text, { category: 'signin', envName: 'YODA_KEYCLOAK_CLIENT_SECRET_FILE' }, { ...boot, default: '/var/lib/yoda/core/keycloak-client-secret' }),
  // The keycloak-truststore volume: core writes the directory's internal CA there (System settings → Sign-in → Directory).
  def('keycloak.truststoreDir', text, { category: 'signin', envName: 'YODA_KEYCLOAK_TRUSTSTORE_DIR' }, { ...boot, default: '/var/lib/yoda-keycloak-truststore' }),
  // The addresses that may open Keycloak's admin console and master realm through the proxy (Caddy client_ip ranges).
  def('keycloak.adminAllow', text, { category: 'signin', envName: 'YODA_KEYCLOAK_ADMIN_ALLOW' }, { ...boot, scope: 'compose', default: 'private_ranges' }),
  // A checksum of the Yoda themes deploy.sh pins in release.env: a change recreates Keycloak and cache-busts the CSS.
  def('keycloak.themeRev', text, { category: 'signin', envName: 'YODA_KEYCLOAK_THEME_REV' }, { ...boot, scope: 'compose' }),
  def('backup.at', time, { category: 'backups', envName: 'BACKUP_AT', test: 'backup' }, { scope: 'backup', default: '02:00' }),
  def('backup.keepDays', int(1, 3650), { category: 'backups', envName: 'BACKUP_KEEP_DAYS' }, { scope: 'backup', default: 14 }),
  // Yoda Reporter (docs/design/extension-proposal.md; plan 2026-11-28-yoda-reporter). The effective allowlist adds
  // OFFICIAL_EXTENSION_ID to extension.allowedIds; 0 retention days keeps the files.
  def('extension.enabled', bool, { category: 'extension' }, { default: true }),
  def('extension.allowedIds', extensionIds, { category: 'extension' }, { default: [] }),
  def('extension.accessTtlMinutes', int(5, 240), { category: 'extension' }, { default: 60 }),
  def('extension.refreshIdleDays', int(1, 365), { category: 'extension' }, { default: 30 }),
  def('extension.refreshAbsoluteDays', int(1, 365), { category: 'extension' }, { default: 90 }),
  def('extension.reauthDays', int(1, 365), { category: 'extension' }, { default: 14 }),
  def('extension.maxVideoSeconds', int(5, 60), { category: 'extension' }, { default: 30 }),
  def('extension.mediaRetentionDays', int(0, 3650), { category: 'extension' }, { default: 180 }),
  def('extension.logRetentionDays', int(0, 3650), { category: 'extension' }, { default: 90 }),
  // The extension's store listings (docs/store/README.md). When set, the Yoda Tester page's "Install Yoda Tester" opens the
  // store instead of the zip steps, and the listing's item ID (the stores assign their own) may connect like the official one.
  def('extension.chromeStoreUrl', storeUrl('chrome'), { category: 'extension' }),
  def('extension.edgeStoreUrl', storeUrl('edge'), { category: 'extension' }),
  // Where core finds the release zip and CRX it serves (the first directory holding a file wins).
  def('extension.dirs', list, { category: 'extension', envName: 'YODA_EXTENSION_DIRS' }, { ...boot, default: ['/srv/yoda-extension', '/app/extension'] }),
  // Lives on the Keycloak server; the UI only explains it.
  def('signin.loginFunMode', bool, { category: 'signin', envName: 'YODA_LOGIN_FUN_MODE' }, { ...boot, scope: 'keycloak-theme', apply: 'live' }),
] as const

type Defs = (typeof DEFS)[number]
export type SettingKey = Defs['key']
type DefOf<K extends SettingKey> = Extract<Defs, { key: K }>
/** The typed value of a setting. */
export type SettingValue<K extends SettingKey> = z.output<DefOf<K>['schema']>

/** Every setting, by key. */
export const SETTINGS: { readonly [K in SettingKey]: DefOf<K> } = Object.fromEntries(DEFS.map((d) => [d.key, d])) as never

export const SETTING_KEYS: readonly SettingKey[] = DEFS.map((d) => d.key)

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTINGS, key)
}

export function settingDef(key: SettingKey): SettingDef {
  return SETTINGS[key]
}

/** The settings of one category, in registry order. */
export function byCategory(category: SettingCategory): SettingDef[] {
  return DEFS.filter((d) => d.category === category)
}

const BY_ENV = new Map<string, SettingDef>(DEFS.flatMap((d) => (d.envName ? [[d.envName, d] as const] : [])))

/** The setting an env variable maps to. */
export function byEnvName(envName: string): SettingDef | undefined {
  return BY_ENV.get(envName)
}

/** Every env variable the registry knows, in registry order. */
export const SETTING_ENV_NAMES: readonly string[] = [...BY_ENV.keys()]

/**
 * The container that reads a setting of a scope other than core from its own env only (shown in the "managed on the
 * host" lock). None today: the portal reads its settings from core's `/public-config` (§5.6), and the backup
 * container reads `backup.at` / `backup.keepDays` from the settings table (env still wins), so both are editable.
 */
export const SCOPE_CONTAINER: Partial<Record<SettingScope, string>> = {}

/** Secrets of 20+ characters show their last 4 after saving; shorter ones show nothing (5.2). */
export function secretHint(value: string): string | null {
  return value.length >= 20 ? value.slice(-4) : null
}
