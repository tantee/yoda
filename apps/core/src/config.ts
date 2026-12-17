import { readFileSync } from 'node:fs'
import { AI_MODEL_SPEC_RE, AiPresetId, SETTINGS, type AiProviderEntry, type ChatAudience, type TelegramDeliveryMode, type WorkLanguage } from '@yoda/shared'
import { z } from 'zod'

export type Config = {
  port: number
  databaseUrl: string
  /** Unset until sign-in is configured (setup mode): every bearer token is refused with `not_configured`. */
  oidcIssuer?: string
  oidcClientId: string
  /** Where signing keys are fetched, when not the issuer's certs endpoint; the issuer check still uses `oidcIssuer`. */
  oidcJwksUrl?: string
  /** Run database migrations when the server starts (dev default); production runs the `migrate` service instead. */
  migrateOnStart: boolean
  staffGroup: string
  bootstrapAdmins: string[]
  anthropicApiKey?: string
  openaiApiKey?: string
  openaiBaseUrl?: string
  /** The `openai` slot's provider preset (ai-presets); unset = inferred from `openaiBaseUrl`. */
  openaiPreset?: AiPresetId
  /** The second OpenAI-compatible provider (`custom:` model IDs). */
  customPreset?: AiPresetId
  customBaseUrl?: string
  customApiKey?: string
  /** The provider list (`ai.providers`, 1.8.0); undefined before the first save (the slots above are the list). */
  aiProviders?: AiProviderEntry[]
  /** The listed providers' keys: the JSON map `id → key` (`ai.providerKeys`). */
  aiProviderKeys?: string
  /** Web lookup (D6), set in System settings → Web (no env variables); unset reads as the registry default. */
  webEnabled?: boolean
  webSearchBackend?: 'native' | 'searxng' | 'brave' | 'tavily'
  webSearxngUrl?: string
  webSearchApiKey?: string
  webSearchPriceUsd?: number
  webBlockedDomains?: string[]
  webAllowedDomains?: string[]
  /** 1.84.0 language settings (System settings → AI → Language, no env variables); unset reads as the registry default. */
  aiWorkingLanguage?: WorkLanguage
  aiTeamLanguage?: WorkLanguage
  aiCommitLanguage?: WorkLanguage
  aiModelDraft: string
  aiModelFast: string
  /** The deep role's model (1.91.0); unset = the draft model. */
  aiModelDeep?: string
  aiEmbeddingModel?: string
  s3Endpoint: string
  s3Region: string
  s3Bucket: string
  s3AccessKey: string
  s3SecretKey: string
  aiWorkers: number
  /** Most automatic task assignments one person receives per Bangkok calendar day. */
  dailyTaskCap: number
  /** GitLab base URL (no trailing slash); unset = GitLab features off. */
  gitlabUrl?: string
  /** Bot token; only ever read from the environment. */
  gitlabToken?: string
  gitlabWebhookSecret?: string
  /** Base URL of the portal, used for links from GitLab issues back to it. */
  portalUrl: string
  /** How long a runner's claim lasts without a heartbeat. */
  runnerLeaseSeconds: number
  /**
   * How long a run whose runner went silent is held for that runner (it can come back and continue) before it
   * expires and the task goes back to the queue; 0: the lease alone decides.
   */
  runnerHoldHours: number
  /** Serves the runner MCP endpoint at `/mcp`. */
  mcpEnabled: boolean
  /**
   * The URL runners use for core (its `/mcp` below it), handed to a runner when it pairs; unset: the portal's `/api`
   * (the URL the runner paired through).
   */
  runnerCoreUrl?: string
  /** SMTP relay for the email channel; unset host or sender = email not configured. */
  smtpHost?: string
  smtpPort: number
  smtpSecure: boolean
  smtpUser?: string
  /** Only ever read from the environment; never logged, stored or returned. */
  smtpPassword?: string
  mailFrom?: string
  /** LINE Messaging API channel access token; only ever read from the environment. */
  lineChannelAccessToken?: string
  /** LINE channel secret, the key of the webhook's `X-Line-Signature`; only ever read from the environment. */
  lineChannelSecret?: string
  /** LINE API base URL (no trailing slash); a fake in dev and tests. */
  lineApiUrl: string
  /** Telegram bot token; it sits in the API URL path, so URLs and errors carrying it are never logged. */
  telegramBotToken?: string
  /** The bot's username (without @), for the `t.me/<bot>?start=<code>` link. */
  telegramBotUsername?: string
  /** Checked against `X-Telegram-Bot-Api-Secret-Token` on the webhook; at least 16 characters. */
  telegramWebhookSecret?: string
  /** Telegram Bot API base URL (no trailing slash); a fake in dev and tests. */
  telegramApiUrl: string
  /** How updates arrive: Telegram calls the webhook, or core long-polls `getUpdates` (no public URL needed). */
  telegramDeliveryMode: TelegramDeliveryMode
  /** Chat with the secretary from LINE / Telegram (settings `line.chat*` / `telegram.chat*`; no env variables). */
  lineChatEnabled: boolean
  lineChatAudience: ChatAudience
  /** Seconds after a person's last message before their messages go to the secretary as one turn. */
  lineChatDebounceSeconds: number
  /** Seconds after the first message of a turn at most, however often the person keeps writing. */
  lineChatMaxWaitSeconds: number
  telegramChatEnabled: boolean
  telegramChatAudience: ChatAudience
  telegramChatDebounceSeconds: number
  telegramChatMaxWaitSeconds: number
  /** Dev only: report setup as done without the wizard (YODA_DEV_SKIP_SETUP). */
  devSkipSetup?: boolean
  /**
   * Proxies in front of core whose X-Forwarded-For entry is believed (YODA_TRUSTED_PROXY_HOPS, default 1: the
   * portal's /api proxy). Decides the client address for rate limits, the audit log and alerts.
   */
  trustedProxyHops?: number
  /**
   * The built-in HTTPS proxy (YODA_PROXY_*; docs/operations.md, section 4b), when deploy.sh pinned it on. The public
   * name, certificate mode and ACME email are settings (the store, env first); these are the host's facts.
   */
  proxy?: {
    httpsPort: number
    httpPort: number
    /** The server's address (an IPv4 address or a host name), deploy.sh's pin. */
    address: string
    /** The server's host names (internal-CA certificates too). */
    hostNames: string[]
    /** Where core writes the proxy's site file (the proxy-state volume); unset: core cannot apply (status only). */
    stateDir?: string
    /** The proxy's admin API socket (the proxy-admin volume); unset: core cannot apply. */
    adminSocket?: string
    /** The YODA_PROXY_* names whose value core could not use (ignored, reported on the card; never a boot failure). */
    invalid: string[]
  }
  /**
   * The built-in Keycloak (YODA_KEYCLOAK_ENABLED=true; docs/operations.md, section 4c): where core reaches it inside
   * compose, and the file holding core's `yoda-core` client secret. Unset: there is none.
   */
  keycloak?: { url: string; clientSecretFile: string; truststoreDir?: string }
  /** Yoda Reporter file directories (YODA_EXTENSION_DIRS), searched in order. */
  extensionDirs?: string[]
  /** Tests only (never from the environment): another official extension ID than OFFICIAL_EXTENSION_ID, or null. */
  extensionOfficialId?: string | null
}

const modelId = z.string().regex(AI_MODEL_SPEC_RE, 'must be provider:model, e.g. anthropic:claude-opus-5-5')
const optional = <T extends z.ZodTypeAny>(s: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), s.optional())
/**
 * An empty value counts as unset (its default applies), as in the settings store: the prod compose passes
 * `${NAME:-}`, so a variable missing from .env reaches core as '' and the setting stays editable in the UI.
 */
const emptyUnset = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (v === '' ? undefined : v), s)

/** The environment core reads; exported so the runbook's variable table can be checked against it. */
export const envSchema = z.object({
  PORT: emptyUnset(z.coerce.number().int().min(0).max(65535).default(4000)),
  DATABASE_URL: z.string().min(1),
  // Optional (setup mode, R4): without it core starts and refuses every bearer token until sign-in is set up.
  OIDC_ISSUER: optional(z.string().url()),
  OIDC_CLIENT_ID: emptyUnset(z.string().min(1).default('yoda-portal')),
  OIDC_JWKS_URL: optional(z.string().url()),
  MIGRATE_ON_START: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  STAFF_GROUP: emptyUnset(z.string().min(1).default('/it-dev')),
  BOOTSTRAP_ADMINS: z.string().default(''),
  ANTHROPIC_API_KEY: optional(z.string()),
  OPENAI_API_KEY: optional(z.string()),
  OPENAI_BASE_URL: optional(z.string().url()),
  AI_OPENAI_PRESET: optional(AiPresetId),
  AI_CUSTOM_PRESET: optional(AiPresetId),
  AI_CUSTOM_BASE_URL: optional(z.string().url()),
  AI_CUSTOM_API_KEY: optional(z.string()),
  AI_MODEL_DRAFT: emptyUnset(modelId.default('anthropic:claude-opus-5-5')),
  AI_MODEL_FAST: emptyUnset(modelId.default('anthropic:claude-haiku-5-5')),
  AI_MODEL_DEEP: optional(modelId),
  AI_EMBEDDING_MODEL: optional(modelId),
  S3_ENDPOINT: emptyUnset(z.string().url().default('http://localhost:9000')),
  S3_REGION: emptyUnset(z.string().min(1).default('us-east-1')),
  S3_BUCKET: emptyUnset(z.string().min(1).default('yoda')),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  AI_WORKERS: emptyUnset(z.coerce.number().int().min(1).max(32).default(2)),
  DAILY_TASK_CAP: emptyUnset(z.coerce.number().int().min(1).max(1000).default(8)),
  GITLAB_URL: optional(z.string().url()),
  GITLAB_TOKEN: optional(z.string()),
  GITLAB_WEBHOOK_SECRET: optional(z.string().min(16)),
  PORTAL_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().default('http://localhost:3000')),
  RUNNER_LEASE_SECONDS: emptyUnset(z.coerce.number().int().min(180).max(86400).default(600)),
  RUNNER_HOLD_HOURS: emptyUnset(z.coerce.number().int().min(0).max(168).default(24)),
  MCP_ENABLED: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  RUNNER_CORE_URL: optional(z.string().url()),
  SMTP_HOST: optional(z.string()),
  SMTP_PORT: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(65535).default(587)),
  SMTP_SECURE: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('false')),
  SMTP_USER: optional(z.string()),
  SMTP_PASSWORD: optional(z.string()),
  MAIL_FROM: optional(z.string()),
  LINE_CHANNEL_ACCESS_TOKEN: optional(z.string()),
  LINE_CHANNEL_SECRET: optional(z.string()),
  LINE_API_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().default('https://api.line.me')),
  TELEGRAM_BOT_TOKEN: optional(z.string()),
  TELEGRAM_BOT_USERNAME: optional(z.string().regex(/^@?[A-Za-z0-9_]{5,32}$/, 'must be the bot username')),
  TELEGRAM_WEBHOOK_SECRET: optional(z.string().regex(/^[A-Za-z0-9_-]{16,256}$/, 'must be 16-256 characters of A-Z, a-z, 0-9, _ and -')),
  TELEGRAM_API_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().default('https://api.telegram.org')),
  TELEGRAM_DELIVERY_MODE: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['webhook', 'polling']).default('webhook')),
  // Read by the settings store (src/settings), not mapped into Config: the master key never sits in Config. A bad
  // key does not stop core; it starts in the recovery state instead.
  YODA_MASTER_KEY: optional(z.string()),
  YODA_MASTER_KEY_FILE: optional(z.string()),
  // The bootstrap volume's aggregate file (written by the `init` service): fills DATABASE_URL and the S3 keys when
  // env leaves them empty (applyBootstrapFile). Read before loadConfig, not mapped into Config.
  YODA_BOOTSTRAP_FILE: optional(z.string()),
  // Dev only: setup counts as done without the wizard, so the env-only dev flow stays the default.
  YODA_DEV_SKIP_SETUP: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('false')),
  // Proxies in front of core whose X-Forwarded-For entry counts: 1 = the portal only, 2 = portal behind a reverse proxy.
  YODA_TRUSTED_PROXY_HOPS: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(5).default(1)),
  // The built-in HTTPS proxy (deploy.sh pins YODA_PROXY_ENABLED=true when it runs). Read leniently (proxyConfig
  // below): a bad value never stops core from starting; anything but `true` is off. The public name, mode and ACME
  // email are settings (the store reads them; envSchema only lists them, the registry's envName).
  YODA_PROXY_ENABLED: z.string().default('false'),
  YODA_PROXY_DOMAIN: z.string().optional(),
  YODA_PROXY_CERT_MODE: z.string().default('internal'),
  YODA_PROXY_ACME_EMAIL: z.string().optional(),
  YODA_PROXY_HTTPS_PORT: z.string().default('443'),
  YODA_PROXY_HTTP_PORT: z.string().default('80'),
  YODA_PROXY_ADDRESS: z.string().default('127.0.0.1'),
  YODA_HOST_NAMES: z.string().default(''),
  YODA_PROXY_STATE_DIR: z.string().optional(),
  YODA_PROXY_ADMIN_SOCKET: z.string().optional(),
  // The built-in Keycloak (deploy.sh pins YODA_KEYCLOAK_ENABLED with its profile). Anything but `true` is off.
  YODA_KEYCLOAK_ENABLED: z.string().default('false'),
  YODA_KEYCLOAK_URL: emptyUnset(z.string().url().default('http://keycloak:8080/auth')),
  YODA_KEYCLOAK_CLIENT_SECRET_FILE: emptyUnset(z.string().min(1).default('/var/lib/yoda/core/keycloak-client-secret')),
  // The keycloak-truststore volume: core writes the directory's internal CA there, Keycloak trusts it (section 4c).
  YODA_KEYCLOAK_TRUSTSTORE_DIR: emptyUnset(z.string().min(1).default('/var/lib/yoda-keycloak-truststore')),
  // Yoda Reporter: where core finds the release zip and CRX it serves; the first directory holding the file wins.
  YODA_EXTENSION_DIRS: emptyUnset(z.string().default('/srv/yoda-extension,/app/extension')),
  YODA_SETTINGS_IMPORT: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  // Dev and tests only: the settings tests may reach loopback (the fakes). Read by server.ts, not mapped into Config.
  YODA_OUTBOUND_ALLOW_LOOPBACK: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['true', 'false']).default('false')),
})

/** URLs lose trailing slashes here as in the settings registry, so the shown value is the one in effect. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ')
    throw new Error(`Invalid environment: ${details}`)
  }
  const e = parsed.data
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    oidcIssuer: e.OIDC_ISSUER?.replace(/\/+$/, ''),
    oidcClientId: e.OIDC_CLIENT_ID,
    oidcJwksUrl: e.OIDC_JWKS_URL?.replace(/\/+$/, ''),
    migrateOnStart: e.MIGRATE_ON_START === 'true',
    staffGroup: e.STAFF_GROUP,
    bootstrapAdmins: e.BOOTSTRAP_ADMINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    openaiApiKey: e.OPENAI_API_KEY,
    openaiBaseUrl: e.OPENAI_BASE_URL?.replace(/\/+$/, ''),
    openaiPreset: e.AI_OPENAI_PRESET,
    customPreset: e.AI_CUSTOM_PRESET,
    customBaseUrl: e.AI_CUSTOM_BASE_URL?.replace(/\/+$/, ''),
    customApiKey: e.AI_CUSTOM_API_KEY,
    aiModelDraft: e.AI_MODEL_DRAFT,
    aiModelFast: e.AI_MODEL_FAST,
    aiModelDeep: e.AI_MODEL_DEEP,
    aiEmbeddingModel: e.AI_EMBEDDING_MODEL,
    s3Endpoint: e.S3_ENDPOINT.replace(/\/+$/, ''),
    s3Region: e.S3_REGION,
    s3Bucket: e.S3_BUCKET,
    s3AccessKey: e.S3_ACCESS_KEY,
    s3SecretKey: e.S3_SECRET_KEY,
    aiWorkers: e.AI_WORKERS,
    dailyTaskCap: e.DAILY_TASK_CAP,
    gitlabUrl: e.GITLAB_URL?.replace(/\/+$/, ''),
    gitlabToken: e.GITLAB_TOKEN,
    gitlabWebhookSecret: e.GITLAB_WEBHOOK_SECRET,
    portalUrl: e.PORTAL_URL.replace(/\/+$/, ''),
    runnerLeaseSeconds: e.RUNNER_LEASE_SECONDS,
    runnerHoldHours: e.RUNNER_HOLD_HOURS,
    mcpEnabled: e.MCP_ENABLED === 'true',
    runnerCoreUrl: e.RUNNER_CORE_URL?.replace(/\/+$/, ''),
    smtpHost: e.SMTP_HOST,
    smtpPort: e.SMTP_PORT,
    smtpSecure: e.SMTP_SECURE === 'true',
    smtpUser: e.SMTP_USER,
    smtpPassword: e.SMTP_PASSWORD,
    mailFrom: e.MAIL_FROM,
    lineChannelAccessToken: e.LINE_CHANNEL_ACCESS_TOKEN,
    lineChannelSecret: e.LINE_CHANNEL_SECRET,
    lineApiUrl: e.LINE_API_URL.replace(/\/+$/, ''),
    telegramBotToken: e.TELEGRAM_BOT_TOKEN,
    telegramBotUsername: e.TELEGRAM_BOT_USERNAME?.replace(/^@/, ''),
    telegramWebhookSecret: e.TELEGRAM_WEBHOOK_SECRET,
    telegramApiUrl: e.TELEGRAM_API_URL.replace(/\/+$/, ''),
    telegramDeliveryMode: e.TELEGRAM_DELIVERY_MODE,
    ...CHAT_DEFAULTS,
    ...WEB_DEFAULTS,
    ...LANGUAGE_DEFAULTS,
    devSkipSetup: e.YODA_DEV_SKIP_SETUP === 'true',
    trustedProxyHops: e.YODA_TRUSTED_PROXY_HOPS,
    extensionDirs: e.YODA_EXTENSION_DIRS.split(',').map((s) => s.trim()).filter(Boolean),
    ...(e.YODA_PROXY_ENABLED?.trim() === 'true' ? { proxy: proxyConfig(e) } : {}),
    ...(e.YODA_KEYCLOAK_ENABLED?.trim() === 'true'
      ? { keycloak: { url: e.YODA_KEYCLOAK_URL.replace(/\/+$/, ''), clientSecretFile: e.YODA_KEYCLOAK_CLIENT_SECRET_FILE, truststoreDir: e.YODA_KEYCLOAK_TRUSTSTORE_DIR } }
      : {}),
  }
}

/** The web lookup settings' registry defaults (D6, 1.20.0): no env variable either. */
export const WEB_DEFAULTS = {
  webEnabled: SETTINGS['web.enabled'].default!,
  webSearchBackend: SETTINGS['web.searchBackend'].default!,
  webBlockedDomains: SETTINGS['web.blockedDomains'].default!,
  webAllowedDomains: SETTINGS['web.allowedDomains'].default!,
}

/** The language settings' registry defaults (1.84.0): no env variable either. */
export const LANGUAGE_DEFAULTS = {
  aiWorkingLanguage: SETTINGS['ai.workingLanguage'].default!,
  aiTeamLanguage: SETTINGS['ai.teamLanguage'].default!,
  aiCommitLanguage: SETTINGS['ai.commitLanguage'].default!,
}

/** The chat settings' registry defaults: they have no env variable, so an env-only Config starts from these. */
export const CHAT_DEFAULTS = {
  lineChatEnabled: SETTINGS['line.chatEnabled'].default!,
  lineChatAudience: SETTINGS['line.chatAudience'].default!,
  lineChatDebounceSeconds: SETTINGS['line.chatDebounceSeconds'].default!,
  lineChatMaxWaitSeconds: SETTINGS['line.chatMaxWaitSeconds'].default!,
  telegramChatEnabled: SETTINGS['telegram.chatEnabled'].default!,
  telegramChatAudience: SETTINGS['telegram.chatAudience'].default!,
  telegramChatDebounceSeconds: SETTINGS['telegram.chatDebounceSeconds'].default!,
  telegramChatMaxWaitSeconds: SETTINGS['telegram.chatMaxWaitSeconds'].default!,
} satisfies Partial<Config>

/** One host name (no scheme, port, path or wildcard), as deploy.sh accepts it. */
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

/**
 * The built-in proxy's host facts as compose gives them (deploy.sh pinned them). A value core cannot use is ignored
 * and named in `invalid`, for the card: the address then is 127.0.0.1 and the ports 443 and 80.
 */
function proxyConfig(e: {
  YODA_PROXY_HTTPS_PORT?: string
  YODA_PROXY_HTTP_PORT?: string
  YODA_PROXY_ADDRESS?: string
  YODA_HOST_NAMES?: string
  YODA_PROXY_STATE_DIR?: string
  YODA_PROXY_ADMIN_SOCKET?: string
}): NonNullable<Config['proxy']> {
  const invalid: string[] = []
  const port = (name: 'YODA_PROXY_HTTPS_PORT' | 'YODA_PROXY_HTTP_PORT', fallback: number) => {
    const raw = e[name]?.trim() ?? ''
    if (raw === '') return fallback
    const n = /^[1-9][0-9]{0,4}$/.test(raw) ? Number(raw) : Number.NaN
    if (n <= 65535) return n
    invalid.push(name)
    return fallback
  }
  const httpsPort = port('YODA_PROXY_HTTPS_PORT', 443)
  const httpPort = port('YODA_PROXY_HTTP_PORT', 80)
  const rawAddress = e.YODA_PROXY_ADDRESS?.trim().toLowerCase() ?? ''
  const address = rawAddress === '' ? '127.0.0.1' : IPV4.test(rawAddress) || HOST_NAME.test(rawAddress) ? rawAddress : (invalid.push('YODA_PROXY_ADDRESS'), '127.0.0.1')
  const names = (e.YODA_HOST_NAMES ?? '').split(',').map((n) => n.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean)
  if (names.some((n) => !HOST_NAME.test(n) || IPV4.test(n))) invalid.push('YODA_HOST_NAMES')
  const hostNames = [...new Set(names.filter((n) => HOST_NAME.test(n) && !IPV4.test(n) && n !== 'localhost' && n !== address))]
  const stateDir = e.YODA_PROXY_STATE_DIR?.trim() || undefined
  const adminSocket = e.YODA_PROXY_ADMIN_SOCKET?.trim() || undefined
  return { httpsPort, httpPort, address, hostNames, ...(stateDir ? { stateDir } : {}), ...(adminSocket ? { adminSocket } : {}), invalid }
}

/** The values the bootstrap file may supply; env always wins (installer proposal §3.2). */
export const BOOTSTRAP_FILE_KEYS = ['DATABASE_URL', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const

/** `KEY=value` lines (no quoting, no expansion); blank lines and `#` comments are skipped. */
export function parseBootstrapEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)
    if (m) out[m[1]!] = m[2]!
  }
  return out
}

/**
 * Fills DATABASE_URL, S3_ACCESS_KEY and S3_SECRET_KEY from the file YODA_BOOTSTRAP_FILE names when env leaves
 * them unset or empty (the prod compose passes `${VAR:-}`). The `init` service derives DATABASE_URL there from the
 * generated (or env-given) Postgres password. Changes `env` in place; a value set in env is never replaced. The
 * file is read only when a value is missing, and an unreadable file names the path's error code, never a value.
 */
export function applyBootstrapFile(env: NodeJS.ProcessEnv, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): void {
  const path = env.YODA_BOOTSTRAP_FILE
  if (!path) return
  const missing = BOOTSTRAP_FILE_KEYS.filter((k) => !env[k])
  if (!missing.length) return
  let values: Record<string, string>
  try {
    values = parseBootstrapEnv(readFile(path))
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'read_error'
    throw new Error(`YODA_BOOTSTRAP_FILE: cannot read ${path} (${code}); did the init service run?`)
  }
  for (const k of missing) if (values[k]) env[k] = values[k]
}
