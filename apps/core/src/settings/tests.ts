import {
  AI_EMBEDDING_DIMENSIONS,
  looksLikeEmbeddingModel,
  providerSpec,
  settingDef,
  type AiModelInfo,
  type ResolvedAiProvider,
  type SettingKey,
  type SettingValue,
  type SettingsTestAction,
  type SettingsTestCheck,
  type SettingsTestResult,
} from '@yoda/shared'
import { createTransport } from 'nodemailer'
import { isIP } from 'node:net'
import { isPriced } from '../ai/gateway.js'
import { ModelListError, fetchModelList, providerHeaders } from '../ai/catalog.js'
import { parseModelId } from '../ai/models.js'
import type { Storage } from '../storage/s3.js'
import { OutboundError, addressBlocked, isInternalAddress, isLoopback, resolveOutbound, safeFetch, type OutboundPolicy, type SafeResponse } from './outbound.js'

/**
 * The settings test actions (installer proposal §5.2, §8.5, §9). Each runs against the values it is given (draft
 * values merged over the saved ones by the caller) and returns checks with short codes: never a server's content,
 * a value or an address. Every connection goes through `safeOutbound`, except the storage test, which checks the
 * bootstrap-only S3 settings from env (D9) and takes no draft values.
 */

export type TestContext = {
  /** The value to test with: a draft value, else the saved one. A secret is undefined when it must be re-entered. */
  get<K extends SettingKey>(key: K): SettingValue<K> | undefined
  policy: OutboundPolicy
  storage?: Pick<Storage, 'ping'>
  /** Email: also send a test message to this address (the admin's own). */
  sendTo?: string | null
  /** AI: the providers to test (draft over saved, keys resolved; `draftProviders` in ai-providers.ts). */
  aiProviders?: ResolvedAiProvider[]
  /** AI: providers whose server the draft chose (new, or a new type or URL): their lists are not kept. */
  draftEndpoint?: Set<string>
  /** AI: test this one provider (its id) in depth (models, a tiny completion, an embedding). */
  provider?: string
  /** AI: a saved provider's model list, fetched by the test (the settings page's model pickers use it). */
  onModels?: (p: ResolvedAiProvider, list: { models: AiModelInfo[]; total: number }) => void
  /** Telegram: the bot username from `getMe`, when the tested token is the saved one. */
  onTelegramUsername?: (username: string) => Promise<void>
}

type Outcome = { ok: boolean; code?: string; warning?: boolean; detail?: SettingsTestCheck['detail'] }

class CheckFailed extends Error {
  constructor(
    readonly code: string,
    readonly detail?: SettingsTestCheck['detail'],
  ) {
    super(code)
  }
}

const fail = (code: string, detail?: SettingsTestCheck['detail']): never => {
  throw new CheckFailed(code, detail)
}

async function check(id: string, fn: () => Promise<Outcome | void>): Promise<SettingsTestCheck> {
  const started = performance.now()
  const ms = () => Math.round(performance.now() - started)
  try {
    const r = (await fn()) ?? { ok: true }
    return { id, ok: r.ok, ms: ms(), ...(r.code ? { code: r.code } : {}), ...(r.warning ? { warning: true } : {}), ...(r.detail ? { detail: r.detail } : {}) }
  } catch (err) {
    if (err instanceof CheckFailed) return { id, ok: false, ms: ms(), code: err.code, ...(err.detail ? { detail: err.detail } : {}) }
    if (err instanceof OutboundError || err instanceof ModelListError) return { id, ok: false, ms: ms(), code: err.code }
    return { id, ok: false, ms: ms(), code: 'failed' }
  }
}

function json(res: SafeResponse): unknown {
  try {
    return JSON.parse(res.body)
  } catch {
    return fail('invalid_response')
  }
}

/** 2xx, else `auth_rejected` for 401/403, else `http_<status>`. */
function expectOk(res: SafeResponse): void {
  if (res.status >= 200 && res.status < 300) return
  if (res.status === 401 || res.status === 403) fail('auth_rejected')
  fail(`http_${res.status}`)
}

const notConfigured = (id: string) => ({ id, ok: false, ms: 0, code: 'not_configured' }) satisfies SettingsTestCheck

/** A secret bound to an endpoint the draft changes must be entered again (8.6); undefined otherwise. */
const secretMissing = (id: string) => ({ id, ok: false, ms: 0, code: 'secret_required' }) satisfies SettingsTestCheck

async function oidc(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const issuer = ctx.get('oidc.issuer')
  if (!issuer) return [notConfigured('discovery')]
  let doc: { issuer?: unknown; jwks_uri?: unknown; authorization_endpoint?: unknown } = {}
  const checks = [
    await check('discovery', async () => {
      const res = await safeFetch(`${issuer}/.well-known/openid-configuration`, { policy: ctx.policy })
      expectOk(res)
      doc = (json(res) ?? {}) as typeof doc
      if (doc.issuer !== issuer) fail('issuer_mismatch')
    }),
  ]
  if (!checks[0]!.ok) return checks
  checks.push(
    await check('jwks', async () => {
      const url = ctx.get('oidc.jwksUrl') ?? (typeof doc.jwks_uri === 'string' ? doc.jwks_uri : `${issuer}/protocol/openid-connect/certs`)
      const res = await safeFetch(url, { policy: ctx.policy })
      expectOk(res)
      const keys = (json(res) as { keys?: unknown } | null)?.keys
      const signing = Array.isArray(keys) ? keys.filter((k) => (k as { use?: unknown })?.use !== 'enc').length : 0
      if (!signing) fail('no_keys')
      return { ok: true, detail: { keys: signing } }
    }),
  )
  // The authorization endpoint answers 400 for an unknown client or a redirect URI it does not allow, and shows
  // its sign-in page (200) otherwise. No cookies are sent, so no session can short-circuit it.
  checks.push(
    await check('client', async () => {
      const clientId = ctx.get('oidc.clientId')
      if (!clientId) fail('not_configured')
      if (typeof doc.authorization_endpoint !== 'string') fail('invalid_response')
      const url = new URL(doc.authorization_endpoint as string)
      url.searchParams.set('client_id', clientId!)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('scope', 'openid')
      url.searchParams.set('redirect_uri', `${ctx.get('org.publicUrl') ?? ''}/`)
      const res = await safeFetch(url, { policy: ctx.policy })
      if (res.status === 400) fail('client_rejected')
      if (res.status >= 400) fail(`http_${res.status}`)
    }),
  )
  return checks
}

/** Submission, submissions over TLS, and the common alternates (a dev catcher on 1025). */
const SMTP_PORTS = new Set([25, 465, 587, 2525, 1025])

function smtpCode(err: unknown): string {
  const e = err as { code?: unknown; responseCode?: unknown; message?: unknown }
  const msg = typeof e?.message === 'string' ? e.message : ''
  if (e?.code === 'EAUTH' || e?.code === 'ENOAUTH') return 'auth_rejected'
  if (e?.code === 'ETIMEDOUT' || /timeout/i.test(msg)) return 'timeout'
  if (e?.code === 'ETLS' || /certificate|tls|ssl|self.signed/i.test(msg)) return 'tls_failed'
  if (e?.code === 'ECONNECTION' || e?.code === 'ESOCKET' || e?.code === 'ECONNREFUSED') return 'connect_failed'
  if (typeof e?.responseCode === 'number') return `smtp_${e.responseCode}`
  return 'smtp_error'
}

async function smtp(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const host = ctx.get('smtp.host')
  if (!host) return [notConfigured('connect')]
  const port = ctx.get('smtp.port') ?? 587
  const user = ctx.get('smtp.user')
  const password = ctx.get('smtp.password')
  if (user && password === undefined) return [secretMissing('connect')]
  let transport: ReturnType<typeof createTransport> | null = null
  const checks = [
    await check('connect', async () => {
      const target = await resolveOutbound(host, ctx.policy)
      // Only SMTP ports, so the test cannot probe other services; the dev fakes on loopback use any port.
      if (!SMTP_PORTS.has(port) && !(ctx.policy.allowLoopback && isLoopback(target.address))) fail('blocked_port')
      // Connect to the address resolved and checked once; TLS still checks the certificate for the host name.
      transport = createTransport({
        host: target.address,
        port,
        secure: ctx.get('smtp.secure') ?? false,
        ...(isIP(host) ? {} : { tls: { servername: host } }),
        auth: user ? { user, pass: password ?? '' } : undefined,
        connectionTimeout: 5_000,
        greetingTimeout: 5_000,
        socketTimeout: 10_000,
      })
      try {
        await transport.verify()
      } catch (err) {
        fail(smtpCode(err))
      }
      return { ok: true, detail: { auth: Boolean(user) } }
    }),
  ]
  if (checks[0]!.ok && ctx.sendTo !== undefined) {
    checks.push(
      await check('send', async () => {
        const from = ctx.get('smtp.from')
        if (!from) fail('no_sender')
        if (!ctx.sendTo) fail('no_address')
        try {
          await transport!.sendMail({ from, to: ctx.sendTo!, subject: 'Yoda: test email', text: 'This is a test message from Yoda settings.' })
        } catch (err) {
          fail(smtpCode(err))
        }
      }),
    )
  }
  ;(transport as ReturnType<typeof createTransport> | null)?.close()
  return checks
}

async function line(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const token = ctx.get('line.accessToken')
  if (!token) return [notConfigured('bot')]
  const checks = [
    await check('bot', async () => {
      const res = await safeFetch(`${ctx.get('line.apiUrl')}/v2/bot/info`, { headers: { authorization: `Bearer ${token}` }, policy: ctx.policy })
      expectOk(res)
      const b = json(res) as { basicId?: unknown } | null
      return { ok: true, detail: { basicId: typeof b?.basicId === 'string' ? b.basicId.slice(0, 64) : null } }
    }),
  ]
  if (!checks[0]!.ok) return checks
  checks.push(await lineWebhookCheck(ctx, token))
  return checks
}

const BOT_USERNAME = /^[A-Za-z0-9_]{5,32}$/

async function telegram(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const token = ctx.get('telegram.botToken')
  if (!token) return [notConfigured('bot')]
  const api = `${ctx.get('telegram.apiUrl')}/bot${token}`
  const checks = [
    await check('bot', async () => {
      // The token is in the path: safeFetch never puts a URL in an error, and nothing here logs it.
      const res = await safeFetch(`${api}/getMe`, { policy: ctx.policy })
      if (res.status === 401 || res.status === 404) fail('auth_rejected')
      expectOk(res)
      const username = (json(res) as { result?: { username?: unknown } } | null)?.result?.username
      if (typeof username !== 'string' || !BOT_USERNAME.test(username)) fail('invalid_response')
      try {
        await ctx.onTelegramUsername?.(username as string)
      } catch {
        // Saving the username is a side effect: the bot answered, so the check passed.
      }
      return { ok: true, detail: { username: username as string } }
    }),
  ]
  if (!checks[0]!.ok) return checks
  // Long polling: no webhook may be set (Telegram would refuse getUpdates); the card shows the poller's own status.
  if (ctx.get('telegram.deliveryMode') === 'polling') checks.push(await telegramNoWebhookCheck(ctx, api))
  else checks.push(await telegramWebhookCheck(ctx, api, Date.now() - RECENT_ERROR_MS))
  return checks
}

/** Long polling: `getWebhookInfo` shows no webhook URL, else getUpdates fails with 409 until it is deleted. */
async function telegramNoWebhookCheck(ctx: TestContext, api: string): Promise<SettingsTestCheck> {
  return check('webhook', async () => {
    const res = await safeFetch(`${api}/getWebhookInfo`, { policy: ctx.policy })
    expectOk(res)
    const info = (json(res) as { result?: { url?: unknown; pending_update_count?: unknown } } | null)?.result
    const url = clip(info?.url)
    const detail = { polling: true, url, pending: typeof info?.pending_update_count === 'number' ? info.pending_update_count : null }
    if (url) return { ok: false, code: 'webhook_still_set', detail }
    return { ok: true, detail }
  })
}

// --- Webhooks (Telegram, LINE) ------------------------------------------------------------------------------------

/**
 * What most likely stops the platform from delivering to our webhook, read from its own error text: the host is not
 * reachable from the internet (a private address, no public DNS, refused or timed out), its certificate is not
 * publicly trusted (an internal CA), our endpoint rejected the secret or signature (401/403), or an https URL is
 * required. LINE's "Use webhook" switch being off has its own hint. Null when the text says nothing we recognise.
 */
export type WebhookHint = 'unreachable' | 'cert_untrusted' | 'secret_mismatch' | 'https_required' | 'line_inactive'

export function webhookHint(message: string | null | undefined, status?: number | null): WebhookHint | null {
  if (status === 401 || status === 403) return 'secret_mismatch'
  const m = (message ?? '').toLowerCase()
  if (!m) return null
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|signature/.test(m)) return 'secret_mismatch'
  if (/ssl|certificate|\bcert\b|\btls\b|self.signed|pkix|handshake/.test(m)) return 'cert_untrusted'
  if (/https url|https is required|only https|must be https/.test(m)) return 'https_required'
  if (/reserved|private|resolve|name or service|no address|nxdomain|refused|timed? ?out|timeout|unreachable|could.not.connect|failed to connect|no route|connection/.test(m)) return 'unreachable'
  return null
}

const LOCAL_NAME = /\.(local|lan|internal|intranet|corp|home|home\.arpa|localhost)$/i

/** The public URL cannot be reached from the internet as written: a private or loopback address, or a local name. */
export function publicUrlHint(publicUrl: string | undefined): WebhookHint | null {
  let host: string
  try {
    host = new URL(publicUrl ?? '').hostname.replace(/^\[|\]$/g, '')
  } catch {
    return null
  }
  if (!host) return null
  if (isIP(host)) return isInternalAddress(host) || addressBlocked(host, {}) ? 'unreachable' : null
  if (!host.includes('.') || LOCAL_NAME.test(host)) return 'unreachable'
  return null
}

/** Third-party text (a platform's own error) is kept short. */
const clip = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? (v.length > max ? `${v.slice(0, max - 1)}…` : v) : null)

/** A field of an error body, or null when the body is not JSON. */
function bodyField(res: SafeResponse, field: string): unknown {
  try {
    return (JSON.parse(res.body) as Record<string, unknown> | null)?.[field] ?? null
  } catch {
    return null
  }
}

/** A last delivery error newer than this is a warning; an older one is shown as a fact only. */
const RECENT_ERROR_MS = 24 * 3600_000

export const telegramWebhookUrl = (publicUrl: string) => `${publicUrl}/api/webhooks/telegram`
export const lineWebhookUrl = (publicUrl: string) => `${publicUrl}/api/webhooks/line`

/**
 * Telegram's view of the webhook (`getWebhookInfo`): the URL it delivers to, updates waiting, and its last delivery
 * error with the time and the address it connected to. An error after `warnSince` is a warning with a hint.
 */
async function telegramWebhookCheck(ctx: TestContext, api: string, warnSince: number): Promise<SettingsTestCheck> {
  const publicUrl = ctx.get('org.publicUrl') ?? ''
  return check('webhook', async () => {
    const res = await safeFetch(`${api}/getWebhookInfo`, { policy: ctx.policy })
    expectOk(res)
    type Info = { url?: unknown; pending_update_count?: unknown; last_error_date?: unknown; last_error_message?: unknown; ip_address?: unknown }
    const info = (json(res) as { result?: Info } | null)?.result
    const registered = info?.url === telegramWebhookUrl(publicUrl)
    const at = typeof info?.last_error_date === 'number' && info.last_error_date > 0 ? info.last_error_date * 1000 : null
    const lastError = at ? (clip(info?.last_error_message) ?? 'unknown') : null
    const recent = at !== null && at >= warnSince
    const hint = recent ? (webhookHint(lastError) ?? publicUrlHint(publicUrl)) : registered ? null : publicUrlHint(publicUrl)
    const detail = {
      registered,
      url: clip(info?.url),
      pending: typeof info?.pending_update_count === 'number' ? info.pending_update_count : null,
      lastError,
      lastErrorAt: at ? new Date(at).toISOString() : null,
      ipAddress: clip(info?.ip_address, 64),
      hint,
    }
    if (!registered) return { ok: false, code: 'webhook_not_registered', detail }
    if (recent) return { ok: true, warning: true, code: 'webhook_last_error', detail }
    return { ok: true, detail }
  })
}

/** Registers the Telegram webhook with the saved token and secret (`setWebhook`), then reads it back. */
export async function registerTelegramWebhook(ctx: TestContext, opts: { dropPending: boolean }): Promise<SettingsTestCheck[]> {
  const token = ctx.get('telegram.botToken')
  const secret = ctx.get('telegram.webhookSecret')
  if (!token || !secret) return [notConfigured('register')]
  const api = `${ctx.get('telegram.apiUrl')}/bot${token}`
  const publicUrl = ctx.get('org.publicUrl') ?? ''
  const started = Date.now()
  const set = await check('register', async () => {
    const res = await safeFetch(`${api}/setWebhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: telegramWebhookUrl(publicUrl),
        secret_token: secret,
        allowed_updates: ['message', 'my_chat_member', 'callback_query'],
        drop_pending_updates: opts.dropPending,
      }),
      policy: ctx.policy,
    })
    if (res.status === 401 || res.status === 404) fail('auth_rejected')
    // Telegram says why it refused the URL (`Bad Request: bad webhook: IP address 10.0.0.5 is reserved`).
    if (res.status === 400 || bodyField(res, 'ok') === false) {
      const error = clip(bodyField(res, 'description'))
      fail('rejected', { error, hint: webhookHint(error) ?? publicUrlHint(publicUrl) })
    }
    expectOk(res)
    if ((json(res) as { ok?: unknown } | null)?.ok !== true) fail('rejected')
  })
  if (!set.ok) return [set]
  // Errors from before this registration are history: shown, not warned about.
  return [set, await telegramWebhookCheck(ctx, api, started)]
}

/**
 * LINE's view of the webhook: the endpoint set on the channel and whether "Use webhook" is on, then LINE's own
 * delivery test to it (`POST /v2/bot/channel/webhook/test`): its result, the status our endpoint answered and
 * LINE's reason.
 */
async function lineWebhookCheck(ctx: TestContext, token: string): Promise<SettingsTestCheck> {
  const api = ctx.get('line.apiUrl')
  const publicUrl = ctx.get('org.publicUrl') ?? ''
  const expected = lineWebhookUrl(publicUrl)
  const headers = { authorization: `Bearer ${token}` }
  return check('webhook', async () => {
    const res = await safeFetch(`${api}/v2/bot/channel/webhook/endpoint`, { headers, policy: ctx.policy })
    expectOk(res)
    const info = json(res) as { endpoint?: unknown; active?: unknown } | null
    const registered = info?.endpoint === expected
    const active = info?.active === true
    const base = { registered, active, url: clip(info?.endpoint) }
    if (!registered) return { ok: false, code: 'webhook_not_registered', detail: { ...base, hint: publicUrlHint(publicUrl) } }
    const t = await safeFetch(`${api}/v2/bot/channel/webhook/test`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: expected }),
      policy: ctx.policy,
      timeoutMs: 30_000,
    })
    expectOk(t)
    const r = json(t) as { success?: unknown; statusCode?: unknown; reason?: unknown; detail?: unknown } | null
    const success = r?.success === true
    const statusCode = typeof r?.statusCode === 'number' ? r.statusCode : null
    const result = clip(r?.reason, 64)
    const error = clip(r?.detail)
    const hint = !success ? (webhookHint(`${result ?? ''} ${error ?? ''}`, statusCode) ?? publicUrlHint(publicUrl)) : active ? null : 'line_inactive'
    const detail = { ...base, success, statusCode, result, error, hint }
    if (!success) return { ok: false, code: 'webhook_failed', detail }
    if (!active) return { ok: false, code: 'webhook_inactive', detail }
    return { ok: true, detail }
  })
}

/** Sets the channel's webhook endpoint to ours with the saved token, then has LINE test a delivery to it. */
export async function registerLineWebhook(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const token = ctx.get('line.accessToken')
  if (!token || !ctx.get('line.channelSecret')) return [notConfigured('register')]
  const publicUrl = ctx.get('org.publicUrl') ?? ''
  const set = await check('register', async () => {
    const res = await safeFetch(`${ctx.get('line.apiUrl')}/v2/bot/channel/webhook/endpoint`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: lineWebhookUrl(publicUrl) }),
      policy: ctx.policy,
    })
    if (res.status === 400) {
      const error = clip(bodyField(res, 'message'))
      fail('rejected', { error, hint: webhookHint(error) ?? publicUrlHint(publicUrl) })
    }
    expectOk(res)
  })
  if (!set.ok) return [set]
  return [set, await lineWebhookCheck(ctx, token)]
}

async function gitlab(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const url = ctx.get('gitlab.url')
  if (!url) return [notConfigured('user')]
  const token = ctx.get('gitlab.token')
  if (!token) return [secretMissing('user')]
  const headers = { 'PRIVATE-TOKEN': token, accept: 'application/json' }
  const checks = [
    await check('user', async () => {
      const res = await safeFetch(`${url}/api/v4/user`, { headers, policy: ctx.policy })
      expectOk(res)
      const username = (json(res) as { username?: unknown } | null)?.username
      return { ok: true, detail: { username: typeof username === 'string' ? username.slice(0, 64) : null } }
    }),
  ]
  if (!checks[0]!.ok) return checks
  checks.push(
    await check('scopes', async () => {
      const res = await safeFetch(`${url}/api/v4/personal_access_tokens/self`, { headers, policy: ctx.policy })
      // Older GitLab, or a token type without the endpoint: the scopes are unknown, not wrong.
      if (res.status === 404) return { ok: true, detail: { scopes: null, expiresAt: null } }
      expectOk(res)
      const t = json(res) as { scopes?: unknown; expires_at?: unknown } | null
      const scopes = Array.isArray(t?.scopes) ? t.scopes.filter((s): s is string => typeof s === 'string').slice(0, 20) : []
      const expiresAt = typeof t?.expires_at === 'string' ? t.expires_at.slice(0, 32) : null
      const ok = scopes.includes('api')
      if (!ok) return { ok, code: 'missing_scope', detail: { scopes, expiresAt } }
      // Passes, with a warning when the token stops working within 30 days.
      const left = expiresAt ? Date.parse(expiresAt) - Date.now() : NaN
      if (left < 30 * 86_400_000) return { ok, warning: true, code: 'expires_soon', detail: { scopes, expiresAt } }
      return { ok, detail: { scopes, expiresAt } }
    }),
  )
  return checks
}

/** The provider is set up enough to call: switched on, a URL, and a key unless its type needs none. */
function providerProblemCheck(p: ResolvedAiProvider, id: string): SettingsTestCheck | null {
  if (!p.url) return notConfigured(id)
  if (!p.apiKey && providerSpec(p.type).key === 'required') return secretMissing(id)
  return null
}

/**
 * Failures of the models list that end the test: the key is wrong, or the server cannot be reached or may not be
 * called. Anything else (too large, an odd answer, a 5xx) only means the list is unknown: a warning, and the
 * completion and embedding steps still run.
 */
const MODELS_HARD_FAILURES = new Set([
  'auth_rejected',
  'invalid_url',
  'scheme_not_allowed',
  'https_required',
  'blocked_host',
  'blocked_address',
  'blocked_port',
  'dns_failed',
  'connect_failed',
  'tls_failed',
  // A connection that hangs (the 5 s connect limit, or nothing within 30 s): the next steps would hang too.
  'timeout',
])

type Listing = { ok: true; ids: Set<string> | null } | { ok: false; code: string }

/** The provider's models list (see ai/catalog.ts), a failure turned into its code; a saved provider's list is kept. */
async function tryListModels(ctx: TestContext, p: ResolvedAiProvider, keep: boolean): Promise<Listing> {
  try {
    const r = await fetchModelList(p, ctx.policy)
    if (r && keep) ctx.onModels?.(p, r)
    return { ok: true, ids: r ? new Set(r.models.map((m) => m.id)) : null }
  } catch (err) {
    if (err instanceof CheckFailed || err instanceof OutboundError || err instanceof ModelListError) return { ok: false, code: err.code }
    return { ok: false, code: 'failed' }
  }
}

/** The models check's outcome for a failed listing: a hard failure, or the `models_unlisted` warning. */
function unlisted(code: string): Outcome {
  if (MODELS_HARD_FAILURES.has(code)) return fail(code)
  return { ok: true, warning: true, code: 'models_unlisted', detail: { reason: code, models: null } }
}

/** In the list, also as Ollama names it: a model pulled without a tag is listed as `name:latest`. */
const isListed = (ids: Set<string>, model: string) => ids.has(model) || (!model.includes(':') && ids.has(`${model}:latest`))

const ROLE_KEYS = { draft: 'ai.modelDraft', fast: 'ai.modelFast', deep: 'ai.modelDeep', embed: 'ai.embeddingModel' } as const

/** Where the provider test's chat model came from: a role's choice, the server's list, or the type's suggestion. */
export type TestModelSource = 'role' | 'listed' | 'preset'

/**
 * The chat model a provider test completes with (1.87.1). A role's model on this provider (fast, then draft) when
 * one chose it. Else the type's first suggestion the server lists. A self-hosted server (or a type with no
 * suggestion, such as `other`) serves only what it lists, so there the first listed id that does not look like an
 * embedding model comes next: a server that runs one model (a vLLM or NIM server) is tested with that model and not
 * with a suggestion it never loaded. A cloud type keeps its suggestion (security review of PR #171, L1: its list's
 * first model may be any model, a costly one included). The type's suggestion when there is nothing else.
 */
export function testChatModel(
  roleChoice: string | null,
  suggestions: readonly string[],
  listed: Set<string> | null,
  selfHosted: boolean,
): { model: string; source: TestModelSource } | null {
  if (roleChoice) return { model: roleChoice, source: 'role' }
  if (listed && listed.size) {
    const suggested = suggestions.find((m) => isListed(listed, m))
    if (suggested) return { model: suggested, source: 'listed' }
    if (selfHosted || !suggestions.length) {
      const chat = [...listed].find((m) => !looksLikeEmbeddingModel(m))
      if (chat) return { model: chat, source: 'listed' }
    }
  }
  const preset = suggestions[0]
  return preset ? { model: preset, source: 'preset' } : null
}

/**
 * The AI test. Without a provider: the free checks of every provider in use (its models list) and of each role's
 * model. With one (`ctx.provider`, its id): that provider in depth: its models, one tiny completion with the role
 * model it serves (fast first) or its type's suggestion, a second one with the deep role's model when it serves that
 * too (1.91.0), and one embedding when it serves the embedding role,
 * which must come back 1024 wide. The completion and embedding cost a few tokens. The full model list is not
 * returned here (the settings page reads it from `GET /admin/settings/ai/models`), only its size.
 */
async function ai(ctx: TestContext): Promise<SettingsTestCheck[]> {
  const providers = ctx.aiProviders ?? []
  if (ctx.provider) {
    const p = providers.find((x) => x.id === ctx.provider)
    if (!p) return [{ id: 'models', ok: false, ms: 0, code: 'unknown_provider' }]
    return aiProvider(ctx, p)
  }
  const jobs = { draft: ctx.get('ai.modelDraft'), fast: ctx.get('ai.modelFast'), deep: ctx.get('ai.modelDeep'), embed: ctx.get('ai.embeddingModel') }
  const used = new Set(Object.values(jobs).filter((m): m is string => !!m).map((m) => parseModelId(m).provider))
  for (const p of providers) if (p.enabled && (p.apiKey || p.baseUrl)) used.add(p.id)
  const listed: Record<string, Set<string> | null> = {}
  const checks: SettingsTestCheck[] = []
  for (const p of providers) {
    if (!used.has(p.id)) continue
    if (!p.enabled) {
      checks.push({ id: p.id, ok: false, ms: 0, code: 'provider_disabled' })
      continue
    }
    const problem = providerProblemCheck(p, p.id)
    if (problem) {
      checks.push(problem)
      continue
    }
    checks.push(
      await check(p.id, async () => {
        const r = await tryListModels(ctx, p, !ctx.draftEndpoint?.has(p.id))
        // An unknown list (null) skips the model checks below; a hard failure leaves them `provider_unavailable`.
        if (!r.ok) {
          const outcome = unlisted(r.code)
          listed[p.id] = null
          return outcome
        }
        listed[p.id] = r.ids
        return { ok: true, detail: { models: r.ids?.size ?? null } }
      }),
    )
  }
  for (const [job, spec] of Object.entries(jobs)) {
    if (!spec) continue
    const { provider, model } = parseModelId(spec)
    const p = providers.find((x) => x.id === provider)
    const free = p ? providerSpec(p.type).selfHosted : false
    checks.push(
      await check(`model.${job}`, async () => {
        if (!p) fail('unknown_provider')
        if (job === 'embed' && providerSpec(p!.type).api === 'anthropic') fail('no_embeddings')
        const ids = listed[provider]
        if (ids === undefined) fail('provider_unavailable')
        const priced = free || isPriced(model)
        if (ids && ids.size && !isListed(ids, model)) fail('model_not_found', { priced })
        return { ok: true, detail: { priced } }
      }),
    )
  }
  if (!checks.length) return [notConfigured('models')]
  return checks
}

async function aiProvider(ctx: TestContext, p: ResolvedAiProvider): Promise<SettingsTestCheck[]> {
  const problem = providerProblemCheck(p, 'models')
  if (problem) return [problem]
  const spec = providerSpec(p.type)
  const anthropic = spec.api === 'anthropic'
  const roleModel = (role: keyof typeof ROLE_KEYS) => {
    const v = ctx.get(ROLE_KEYS[role])
    if (!v) return null
    const { provider, model } = parseModelId(v)
    return provider === p.id ? model : null
  }
  const suggestions = [...new Set([...spec.models.fast, ...spec.models.draft])]
  // Filled by the models check: the server's list, when it gave one.
  let listedIds: Set<string> | null = null
  const embedModel = roleModel('embed')
  const headers = providerHeaders(p)

  const checks: SettingsTestCheck[] = [
    await check('models', async () => {
      const r = await tryListModels(ctx, p, !ctx.draftEndpoint?.has(p.id))
      if (!r.ok) return unlisted(r.code)
      const listed = r.ids
      listedIds = listed
      if (!listed) return { ok: true, detail: { models: null } }
      const detail: SettingsTestCheck['detail'] = { models: listed.size }
      // The role models this provider serves, checked against the list when it has one. A name the list does not
      // show is a warning, not a failure: some servers answer to aliases they do not list (Ollama's `:latest`,
      // OpenRouter's `~vendor/model-latest`).
      const configured = [...new Set((['draft', 'fast', 'deep', 'embed'] as const).map(roleModel).filter((m): m is string => !!m))]
      const missing = listed.size ? configured.filter((m) => !isListed(listed, m)) : []
      if (missing.length) return { ok: true, warning: true, code: 'model_not_listed', detail: { ...detail, missing: missing.map((m) => m.slice(0, 120)) } }
      return { ok: true, detail }
    }),
  ]
  if (!checks[0]!.ok) return checks
  /** One tiny completion (16 tokens) with `chatModel`; `source` says where the model came from. */
  const complete = async (chatModel: string, source: TestModelSource): Promise<Outcome> => {
    // Which model was tried, and whether a role chose it (the page words a missing model accordingly).
    const tried = { model: chatModel.slice(0, 120), source }
    const body = anthropic
      ? { model: chatModel, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with: ok' }] }
      : { model: chatModel, [spec.tokenParam]: 16, messages: [{ role: 'user', content: 'Reply with: ok' }] }
    const res = await safeFetch(anthropic ? `${p.url}/v1/messages` : `${p.url}/chat/completions`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      policy: ctx.policy,
      // A self-hosted server may load the model into memory first.
      timeoutMs: 60_000,
    })
    if (res.status === 404) fail('model_not_found', tried)
    if (res.status === 401 || res.status === 403) fail('auth_rejected', tried)
    if (res.status < 200 || res.status >= 300) fail(`http_${res.status}`, tried)
    const r = json(res) as { content?: unknown; choices?: unknown } | null
    if (!Array.isArray(anthropic ? r?.content : r?.choices)) fail('invalid_response', tried)
    return { ok: true, detail: tried }
  }
  let completed: string | null = null
  checks.push(
    await check('completion', async () => {
      const chosen = testChatModel(roleModel('fast') ?? roleModel('draft'), suggestions, listedIds, spec.selfHosted)
      if (!chosen) fail('no_model')
      completed = chosen!.model
      return complete(chosen!.model, chosen!.source)
    }),
  )
  // 1.91.0: the deep role's model too, when this provider serves it and it is not the model just tried: a second tiny
  // completion (deep models are the costly ones, and a key may not reach them).
  const deepModel = roleModel('deep')
  if (deepModel && deepModel !== completed) checks.push(await check('completion_deep', () => complete(deepModel, 'role')))
  if (embedModel) {
    checks.push(
      await check('embedding', async () => {
        if (anthropic) fail('no_embeddings')
        const body = { model: embedModel, input: 'ping', ...(spec.sendsDimensions ? { dimensions: AI_EMBEDDING_DIMENSIONS } : {}) }
        const res = await safeFetch(`${p.url}/embeddings`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          policy: ctx.policy,
          timeoutMs: 60_000,
          maxBytes: 256 * 1024,
        })
        if (res.status === 404) fail('model_not_found')
        expectOk(res)
        const v = ((json(res) as { data?: { embedding?: unknown }[] } | null)?.data ?? [])[0]?.embedding
        if (!Array.isArray(v)) fail('invalid_response')
        const dims = (v as unknown[]).length
        if (dims !== AI_EMBEDDING_DIMENSIONS) fail('bad_dimensions', { dimensions: dims })
        return { ok: true, detail: { model: embedModel.slice(0, 120), dimensions: dims } }
      }),
    )
  }
  return checks
}

async function backup(ctx: TestContext): Promise<SettingsTestCheck[]> {
  return [
    await check('config', async () => {
      for (const key of ['backup.at', 'backup.keepDays'] as const) {
        if (!settingDef(key).schema.safeParse(ctx.get(key)).success) fail('invalid_config')
      }
    }),
  ]
}

async function storage(ctx: TestContext): Promise<SettingsTestCheck[]> {
  if (!ctx.storage) return [notConfigured('bucket')]
  return [
    await check('bucket', async () => {
      try {
        // HEAD bucket: read-only.
        await ctx.storage!.ping()
      } catch {
        fail('unreachable')
      }
    }),
  ]
}

const ACTIONS: Record<SettingsTestAction, (ctx: TestContext) => Promise<SettingsTestCheck[]>> = {
  oidc,
  smtp,
  line,
  telegram,
  gitlab,
  ai,
  backup,
  storage,
}

export async function runSettingsTest(action: SettingsTestAction, ctx: TestContext): Promise<SettingsTestResult> {
  const checks = await ACTIONS[action](ctx)
  return { action, ok: checks.length > 0 && checks.every((c) => c.ok), checks }
}
