import { randomBytes } from 'node:crypto'
import {
  type BuiltinKeycloakStatus,
  type KeycloakConsole,
  AiModelList,
  SCOPE_CONTAINER,
  providerSpec,
  SETTING_KEYS,
  SettingCategory,
  SettingsAuditQuery,
  SettingsPutBody,
  SettingsTestBody,
  TelegramWebhookBody,
  TelegramPollingBody,
  type TelegramDeliveryView,
  isSettingKey,
  publicUrlIssue,
  settingDef,
  type AdminSettingsResponse,
  type ProxyHttpsResult,
  type ProxyStatus,
  type GeneratedSecret,
  type SettingKey,
  type SettingLockReason,
  type SettingView,
  type SettingWarning,
  type SettingsAuditEntry,
  type SettingsAuditPage,
  type SettingsCategoryView,
  type SettingsPutResponse,
  type SettingsTestAction,
  type SettingsTestCheck,
  type SettingsTestResult,
} from '@yoda/shared'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ZodError } from 'zod'
import { keycloakConsole } from '../keycloak/console.js'
import { catalogOf } from '../ai/catalog.js'
import { isPriced } from '../ai/gateway.js'
import { parseModelId } from '../ai/models.js'
import { ProviderSaveError, draftProviders, planProviderSave, slotSaveAffected, providersView, storeProviders, takeKeyPatch, type ProviderPlan } from '../settings/ai-providers.js'
import type { AppDeps } from '../app.js'
import { HttpError, notFound, requireAdmin } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { knowledgeChunks, knowledgeEntries, projectBots, projects } from '../db/schema.js'
import { RateLimiter } from '../settings/rate-limit.js'
import { syncHrAiDraft } from '../staff/competency.js'
import { DEFAULT_STAFF_GROUP } from '../keycloak/admin.js'
import { proxyApply, proxyTest, statusOf } from './proxy.js'
import {
  BoundSecretInEnvError,
  SecretsUnavailableError,
  SettingConflictError,
  SettingLockedError,
  type SettingActor,
  type SettingChange,
  type SettingInfo,
  type SettingsStore,
} from '../settings/store.js'
import { deliveryLocked, useTelegramPolling, useTelegramWebhook } from '../settings/telegram-delivery.js'
import { telegramDeliveryView } from '../channel-chat/telegram-poller.js'
import { registerLineWebhook, registerTelegramWebhook, runSettingsTest, type TestContext } from '../settings/tests.js'

/**
 * The admin settings API (installer proposal §5.2, §8, §11). Admins only; requesters and staff get 403.
 *
 * - Secrets are write-only: a response shows whether one is set, its hint and who set it, never the value.
 * - Values set in env, bootstrap-only and read-only settings are refused (409 `setting_locked` with the reason).
 * - Saving a secret, clearing one, or changing a sign-in setting needs a recent sign-in: the access token's
 *   `auth_time` within 10 minutes, else 401 `reauth_required` (the portal then signs in again with `max_age`).
 * - Changing an endpoint a secret is bound to clears that secret unless a new one comes in the same save (8.6).
 * - Tests run through `safeOutbound`, take draft values, use saved secrets without ever returning them, and are
 *   audited and rate limited.
 */

/** Seconds since the last interactive sign-in that still count as recent (8.6). */
export const REAUTH_WINDOW_S = 600
/**
 * The OIDC issuer, client id and JWKS URL change only from a recovery session, staged and tested (8.6, Task 10):
 * a wrong JWKS URL fails every token check, as a wrong issuer does.
 */
const RECOVERY_ONLY = new Set<SettingKey>(['oidc.issuer', 'oidc.clientId', 'oidc.jwksUrl'])
/** Secrets an admin may have generated (shown once). */
export const GENERATED = new Set<SettingKey>(['gitlab.webhookSecret', 'telegram.webhookSecret'])
/** Keys that choose which server a test talks to. */
export const DRAFT_ENDPOINTS = new Set<SettingKey>(['oidc.issuer', 'oidc.jwksUrl', 'gitlab.url', 'smtp.host', 'smtp.port', 'smtp.secure', 'ai.openaiBaseUrl', 'ai.customBaseUrl'])

/** A webhook registration as a test result, audited with its first failing code (`telegram.webhook`, `line.webhook`). */
export async function recordWebhook(
  s: Pick<SettingsStore, 'recordTest'>,
  category: 'telegram' | 'line',
  checks: SettingsTestCheck[],
  actor: SettingActor,
): Promise<SettingsTestResult> {
  const ok = checks.length > 0 && checks.every((c) => c.ok)
  await s.recordTest(category, `${category}.webhook`, ok ? 'ok' : (checks.find((c) => !c.ok)?.code ?? 'failed'), actor)
  return { action: category, ok, checks }
}

export function booleansOnly(r: SettingsTestResult): SettingsTestResult {
  return {
    ...r,
    checks: r.checks.map(({ detail, ...c }) => {
      const kept = Object.entries(detail ?? {}).filter(([, v]) => typeof v === 'boolean')
      return kept.length ? { ...c, detail: Object.fromEntries(kept) } : c
    }),
  }
}

const MODEL_KEYS = ['ai.modelDraft', 'ai.modelFast', 'ai.modelDeep', 'ai.embeddingModel'] as const

export const CATEGORY_TEST: Partial<Record<SettingCategory, SettingsTestAction>> = {
  signin: 'oidc',
  email: 'smtp',
  line: 'line',
  telegram: 'telegram',
  gitlab: 'gitlab',
  ai: 'ai',
  backups: 'backup',
  storage: 'storage',
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

const settingsUnavailable = () => new HttpError(503, { error: 'settings_unavailable' })
const reauthRequired = () => new HttpError(401, { error: 'reauth_required' })
export const locked = (key: string, reason: string, envName?: string) =>
  new HttpError(409, { error: 'setting_locked', key, reason, ...(envName ? { envName } : {}) })
export const invalidSettings = (issues: { key: string; message: string }[]) => new HttpError(422, { error: 'invalid_settings', issues })

/**
 * D8 (owner decision, 2026-11-27): a public URL on plain http is refused unless its host is this machine
 * (`publicUrlIssue`: localhost, `*.localhost`, 127.0.0.0/8, ::1). Browsers allow the Keycloak sign-in only on
 * https or localhost, so such a URL would leave nobody able to sign in. Used by the wizard and System settings.
 */
export function refusePlainHttpUrl(values: Map<SettingKey, unknown>): void {
  const v = values.get('org.publicUrl')
  const issue = typeof v === 'string' ? publicUrlIssue(v) : null
  if (issue) throw invalidSettings([{ key: 'org.publicUrl', message: issue }])
}

function rateLimited(retryAfter: number): HttpError {
  return new HttpError(429, { error: 'rate_limited', retryAfter })
}

/** A store value, or undefined for a stored secret the master key cannot read. */
export function safeGet(store: SettingsStore, key: SettingKey): unknown {
  try {
    return store.get(key)
  } catch (err) {
    if (err instanceof SecretsUnavailableError) return undefined
    throw err
  }
}

type Lock = { reason: SettingLockReason; envName?: string; container?: string }

/** Who is looking: an admin in the portal, or the setup wizard (where the sign-in settings are set first). */
export type ViewOpts = { setup?: boolean }

export function lockOf(store: SettingsStore, info: SettingInfo, opts: ViewOpts = {}): Lock | null {
  const d = settingDef(info.key)
  if (info.lock === 'bootstrap') return { reason: 'bootstrap' }
  // A scope read only from another container's env (none today: the portal and backup settings both read the
  // database, so they follow the usual env lock).
  const container = SCOPE_CONTAINER[d.scope]
  if (container) return { reason: 'managed_on_host', container, ...(d.envName ? { envName: d.envName } : {}) }
  if (info.lock === 'env') return { reason: 'env', ...(info.envName ? { envName: info.envName } : {}) }
  if (info.lock) return { reason: info.lock }
  // In setup there is nobody to lock out yet: the wizard sets them, and the claim's sign-in proves them.
  if (RECOVERY_ONLY.has(info.key) && !opts.setup) return { reason: 'recovery_only' }
  return null
}

export const BOUND_SECRETS = new Map<string, SettingKey[]>()
for (const k of SETTING_KEYS) for (const b of settingDef(k).boundTo ?? []) BOUND_SECRETS.set(b, [...(BOUND_SECRETS.get(b) ?? []), k])

function view(store: SettingsStore, info: SettingInfo, restart: Set<SettingKey>, opts: ViewOpts): SettingView {
  const d = settingDef(info.key)
  const updatedBy = info.updatedBy || info.updatedByLabel ? { personId: info.updatedBy, label: info.updatedByLabel } : null
  const v: SettingView = {
    key: info.key,
    category: info.category,
    secret: info.secret,
    apply: info.apply,
    source: info.source,
    ...(info.envName ? { envName: info.envName } : {}),
    locked: lockOf(store, info, opts),
    version: info.version ?? 0,
    updatedAt: info.updatedAt?.toISOString() ?? null,
    updatedBy,
    writeSource: info.writeSource,
    restartRequired: restart.has(info.key),
    ...(d.test ? { test: d.test } : {}),
    ...(BOUND_SECRETS.has(info.key) ? { boundSecrets: BOUND_SECRETS.get(info.key) } : {}),
  }
  if (v.locked?.reason === 'env') {
    // What removing the variable from the host's .env would do (the lock help wording depends on it).
    v.importable = !info.secret || store.importsSecrets
  }
  if (info.secret) {
    // The store never keeps the master key, so its state comes from the key check (keyStatus / keyId).
    const set = info.key === 'security.masterKey' ? store.keyStatus !== 'missing' : info.isSet
    v.secretState = { set, hint: info.hint, unavailable: info.unavailable, updatedAt: v.updatedAt, updatedBy }
  } else if (info.value !== undefined) {
    v.value = info.value
  }
  return v
}

export function categoryView(store: SettingsStore, category: SettingCategory, opts: ViewOpts = {}): SettingsCategoryView {
  const restart = new Set(store.restartRequiredKeys)
  // The organisation's certificate (public, but long) is summarised by the proxy status instead.
  const settings = store.list(category).map((i) => view(store, i, restart, opts)).map((v) => (v.key === 'proxy.certPem' ? { ...v, value: v.value === undefined ? undefined : null } : v))
  if (category !== 'ai') return { category, settings, test: CATEGORY_TEST[category] ?? null }
  // AI (1.8.0): the providers in effect; the list setting shows them as entries even before the first save.
  const aiProviders = providersView(store)
  const entries = aiProviders.map(({ id, name, type, baseUrl, enabled }) => ({ id, name, type, baseUrl, enabled }))
  return {
    category,
    settings: settings.map((v) => (v.key === 'ai.providers' ? { ...v, value: entries } : v)),
    test: CATEGORY_TEST[category] ?? null,
    aiProviders,
  }
}

/**
 * The AI part of a save (admin and setup): the key patch taken out of `changes` (it is not the secret's value) and
 * the provider plan (`planProviderSave`). Its writes join the save's; `ai.providers` is written by the plan.
 */
export function prepareAiSave(
  s: SettingsStore,
  category: SettingCategory,
  changes: Record<string, unknown>,
  versions: Record<string, number> | undefined,
): { values: Map<SettingKey, unknown>; plan: ProviderPlan | null; affected: string[] } {
  const rest = { ...changes }
  let patch
  try {
    patch = category === 'ai' ? takeKeyPatch(rest) : undefined
  } catch (err) {
    applyError(err)
  }
  const values = parseValues(category, rest)
  if (category !== 'ai') return { values, plan: null, affected: [] }
  try {
    const plan = planProviderSave(s, values, patch, versions)
    if (plan) values.delete('ai.providers')
    // Providers the save changes under a project's own deep model (`refuseProviderUsedByProject`), slots included.
    return { values, plan, affected: plan ? plan.affected : slotSaveAffected(s, values) }
  } catch (err) {
    if (err instanceof ProviderSaveError) throw invalidSettings([{ key: err.key, message: err.code }])
    applyError(err)
  }
}

/** The AI test's providers (draft over saved) and whether only booleans may come back (a draft server). */
export function prepareAiTest(
  deps: Pick<AppDeps, 'anthropicUrl'> & object,
  s: SettingsStore,
  ctx: TestContext,
  values: Map<SettingKey, unknown>,
  patch: ReturnType<typeof takeKeyPatch>,
  provider: string | undefined,
): { draftServer: boolean } {
  const dp = draftProviders(s, values, patch, deps.anthropicUrl ? { anthropicUrl: deps.anthropicUrl } : {})
  ctx.aiProviders = dp.providers
  ctx.draftEndpoint = dp.draftEndpoint
  if (provider) ctx.provider = provider
  const catalog = catalogOf(deps)
  ctx.onModels = (p, list) => catalog.put(p, list)
  return { draftServer: provider ? dp.draftEndpoint.has(provider) : dp.draftEndpoint.size > 0 }
}

/** `GET .../ai/models`: a saved provider's whole model list, from core's cache unless `refresh`. */
export async function aiModelList(deps: Pick<AppDeps, 'anthropicUrl' | 'outbound'> & object, s: SettingsStore, query: unknown): Promise<AiModelList> {
  const q = query as { provider?: unknown; refresh?: unknown }
  const id = typeof q.provider === 'string' ? q.provider : ''
  const p = storeProviders(s, deps.anthropicUrl ? { anthropicUrl: deps.anthropicUrl } : {}).find((x) => x.id === id)
  if (!p) throw notFound()
  return catalogOf(deps).list(p, deps.outbound ?? {}, { refresh: q.refresh === '1' || q.refresh === 'true' })
}

/**
 * The built-in proxy's settings change through the proxy apply route only (it checks them, applies them through
 * Caddy and rolls back): never the generic save.
 */
export function refuseNetworkSave(category: SettingCategory): void {
  if (category === 'network') throw new HttpError(409, { error: 'invalid_state', reason: 'use_proxy_apply' })
}

/** The provider is self-hosted (Ollama, vLLM): its calls cost nothing. */
export function selfHostedProvider(store: SettingsStore, provider: string): boolean {
  const p = storeProviders(store).find((x) => x.id === provider)
  return p ? providerSpec(p.type).selfHosted : false
}

/** Models in effect that have no price: their calls cost null and are refused for budgeted projects. */
export function modelWarnings(store: SettingsStore): SettingWarning[] {
  return MODEL_KEYS.flatMap((key) => {
    const spec = store.get(key)
    if (!spec) return []
    const { provider, model } = parseModelId(spec)
    return !selfHostedProvider(store, provider) && !isPriced(model) ? [{ key, code: 'unpriced_model' }] : []
  })
}

/** Current knowledge entries: what a re-embed queues, and how many chunks carry a vector. */
async function embeddedChunks(app: FastifyInstance): Promise<number> {
  const [r] = await app.deps.db.select({ n: sql<number>`count(*)::int` }).from(knowledgeChunks).where(isNotNull(knowledgeChunks.embedding))
  return r?.n ?? 0
}

export function actorOf(request: FastifyRequest): SettingActor {
  return { personId: request.me.id, label: request.me.displayName, source: 'ui', ip: request.ip, requestId: String(request.id) }
}

/** The access token's `auth_time` is within the window (and not in the future beyond a minute of skew). */
export function recentlyAuthenticated(request: FastifyRequest): boolean {
  const at = request.authTime
  if (at === null) return false
  const now = Date.now() / 1000
  return now - at <= REAUTH_WINDOW_S && at <= now + 60
}

function parseCategory(params: unknown): SettingCategory {
  const parsed = SettingCategory.safeParse((params as { category?: unknown })?.category)
  if (!parsed.success) throw notFound()
  return parsed.data
}

/**
 * The main Yoda bot is never a bot a project already uses as its own (PR #152 review): both would claim its single
 * webhook. 422 `telegram_bot_in_use_by_project` (the project's admin removes it there first).
 */
async function refuseProjectTelegramBot(db: Db, values: Map<SettingKey, unknown>): Promise<void> {
  const token = values.get('telegram.botToken')
  const id = typeof token === 'string' ? /^(\d+):/.exec(token)?.[1] : undefined
  if (!id) return
  const [used] = await db.select({ projectId: projectBots.projectId }).from(projectBots).where(eq(projectBots.tgBotId, id)).limit(1)
  if (used) throw invalidSettings([{ key: 'telegram.botToken', message: 'telegram_bot_in_use_by_project' }])
}

/**
 * A provider that a project's own deep model names (1.91.0) is not removed, made unusable (switched off, its key or
 * URL gone) or moved to another type or URL while the project names it: 422 `provider_in_use_by_project`. Otherwise
 * the project's deep calls would fail, or go to a server nobody chose for the project, and a provider later added
 * under the same id would take them over (M2, L2 of the 1.91.0 review; R1 of the re-review). The admin clears or
 * changes the project's model first (its AI budget tab).
 */
export async function refuseProviderUsedByProject(db: Db | Tx, affected: string[]): Promise<void> {
  if (!affected.length) return
  const rows = await db.selectDistinct({ spec: projects.aiModelDeep }).from(projects).where(isNotNull(projects.aiModelDeep))
  const named = new Set(rows.flatMap((r) => (r.spec?.includes(':') ? [parseModelId(r.spec).provider] : [])))
  if (affected.some((id) => named.has(id))) throw invalidSettings([{ key: 'ai.providers', message: 'provider_in_use_by_project' }])
}

/** Serializes a provider save against a project's deep model save (re-review R4): both take it in their transaction. */
export const lockProviderOverrides = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('yoda.ai.provider-overrides'))`)

/**
 * The settings write's last check, in its transaction under the lock: a project that set its deep model on an
 * affected provider since the first check refuses the save (re-review R4).
 */
export const providerOverridesInTx = (affected: string[]) =>
  affected.length
    ? async (tx: Tx) => {
        await lockProviderOverrides(tx)
        await refuseProviderUsedByProject(tx, affected)
      }
    : undefined

/** Draft or new values: known keys of this category, each valid; otherwise 422 with every issue. */
export function parseValues(category: SettingCategory, input: Record<string, unknown>): Map<SettingKey, unknown> {
  const issues: { key: string; message: string }[] = []
  const out = new Map<SettingKey, unknown>()
  for (const [key, raw] of Object.entries(input)) {
    if (!isSettingKey(key)) {
      issues.push({ key, message: 'unknown_setting' })
      continue
    }
    const d = settingDef(key)
    if (d.category !== category) {
      issues.push({ key, message: 'wrong_category' })
      continue
    }
    if (raw === null) {
      out.set(key, null)
      continue
    }
    const parsed = d.schema.safeParse(raw)
    if (!parsed.success || (d.secret && typeof parsed.data !== 'string')) {
      issues.push({ key, message: parsed.success ? 'secret must be a string' : parsed.error.issues.map((i) => i.message).join(', ') })
      continue
    }
    out.set(key, parsed.data)
  }
  if (issues.length) throw invalidSettings(issues)
  return out
}

/** The values a test runs with: draft values over the saved ones; locked settings keep their value in force. */
export function settingsTestContext(
  deps: Pick<AppDeps, 'outbound' | 'storage' | 'anthropicUrl'>,
  s: SettingsStore,
  draft: Map<SettingKey, unknown>,
  where: { source: SettingActor['source']; ip: string; requestId: string },
): TestContext {
  for (const key of [...draft.keys()]) if (s.info(key).lock) draft.delete(key)
  const get = ((key: SettingKey) => {
    if (draft.has(key)) return draft.get(key) ?? undefined
    const d = settingDef(key)
    // A saved secret is never sent to an endpoint the draft changes (8.6): it must be entered again.
    if (d.secret && d.boundTo?.some((b) => draft.has(b as SettingKey) && !same(draft.get(b as SettingKey), safeGet(s, b as SettingKey)))) return undefined
    return safeGet(s, key)
  }) as TestContext['get']
  return {
    get,
    policy: deps.outbound ?? {},
    storage: deps.storage,
    ...(deps.anthropicUrl ? { anthropicUrl: deps.anthropicUrl } : {}),
    onTelegramUsername: draft.has('telegram.botToken')
      ? undefined
      : async (username) => {
          // The internal write path for a derived value; an env-set username stays as it is.
          if (s.fromEnv('telegram.botUsername') || same(safeGet(s, 'telegram.botUsername'), username)) return
          await s.setDerived('telegram.botUsername', username, where)
        },
  }
}

/** A test's key patch (typed keys only), out of its values; a malformed one is 422. */
export function aiPatch(values: Record<string, unknown>): ReturnType<typeof takeKeyPatch> {
  try {
    return takeKeyPatch(values)
  } catch (err) {
    applyError(err)
  }
}

/** A store refusal as the API's answer (409 lock, version or key; 422 invalid); anything else is rethrown. */
export function applyError(err: unknown): never {
  if (err instanceof BoundSecretInEnvError) throw locked(err.key, 'bound_secret_in_env', settingDef(err.secret).envName)
  if (err instanceof SettingConflictError) throw new HttpError(409, { error: 'version_conflict', key: err.key, version: err.version })
  if (err instanceof SettingLockedError) throw locked(err.key, err.reason)
  if (err instanceof SecretsUnavailableError) throw new HttpError(409, { error: 'secrets_unavailable', key: err.key })
  if (err instanceof ZodError) throw invalidSettings(err.issues.map((i) => ({ key: String(i.path[0] ?? ''), message: i.message })))
  throw err
}

export function adminSettingsRoutes(app: FastifyInstance): void {
  // Per admin, per app instance (§8.4): saves 30 / min; tests 10 / min and 60 / hour.
  const putLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])
  const testLimit = new RateLimiter([
    { max: 10, windowMs: 60_000 },
    { max: 60, windowMs: 3_600_000 },
  ])

  const store = (): SettingsStore => app.deps.settings ?? (() => { throw settingsUnavailable() })()

  function limit(limiter: RateLimiter, request: FastifyRequest, reply: { header(k: string, v: string): unknown }) {
    const r = limiter.take(request.me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw rateLimited(r.retryAfter)
    }
  }

  const testContext = (s: SettingsStore, draft: Map<SettingKey, unknown>, request: FastifyRequest) =>
    settingsTestContext(app.deps, s, draft, { source: 'ui', ip: request.ip, requestId: String(request.id) })

  /** The built-in Keycloak, for System settings → Sign-in (docs/operations.md, section 4c). */
  app.get('/admin/keycloak', async (request): Promise<BuiltinKeycloakStatus> => {
    requireAdmin(request)
    const st = app.deps.keycloak?.status()
    return {
      available: !!st,
      active: !!st?.active,
      lastSync: st?.lastSync ?? null,
      issuer: st?.issuer ?? null,
      adminConsole: st?.adminConsole ?? null,
      staffGroup: app.deps.config.staffGroup,
      defaultStaffGroup: DEFAULT_STAFF_GROUP,
    }
  })

  /** Where Admin → People sends an admin to add or edit a user (the Keycloak admin console), if Yoda knows. */
  app.get('/admin/keycloak/console', async (request): Promise<KeycloakConsole> => {
    requireAdmin(request)
    return keycloakConsole({
      issuer: app.deps.config.oidcIssuer,
      setting: app.deps.settings?.get('oidc.adminConsoleUrl') ?? null,
      builtin: app.deps.keycloak?.status() ?? null,
    })
  })

  app.get('/admin/settings', async (request): Promise<AdminSettingsResponse> => {
    requireAdmin(request)
    const s = store()
    const q = request.query as { category?: unknown }
    const categories = q.category === undefined ? SettingCategory.options : [parseCategory(q)]
    return {
      masterKey: { status: s.keyStatus, keyId: s.keyId, recovery: s.recovery },
      restartRequired: s.restartRequiredKeys,
      categories: categories.map((c) => categoryView(s, c)),
      warnings: modelWarnings(s),
    }
  })

  app.get('/admin/settings/restart-required', async (request) => {
    requireAdmin(request)
    return { restartRequired: store().restartRequiredKeys }
  })

  app.put('/admin/settings/:category', async (request, reply): Promise<SettingsPutResponse> => {
    requireAdmin(request)
    const s = store()
    const category = parseCategory(request.params)
    refuseNetworkSave(category)
    limit(putLimit, request, reply)
    const body = SettingsPutBody.parse(request.body)
    for (const key of Object.keys(body.changes)) {
      if (!isSettingKey(key)) continue
      const l = lockOf(s, s.info(key))
      if (l) throw locked(key, l.reason, l.envName)
    }
    // The provider list is saved against the version the form loaded: a removed provider takes its key with it.
    if ('ai.providers' in body.changes && body.versions?.['ai.providers'] === undefined) throw invalidSettings([{ key: 'ai.providers', message: 'version_required' }])
    const { values, plan, affected } = prepareAiSave(s, category, body.changes, body.versions)
    // An endpoint a secret is bound to is saved only against the version the form loaded: the store clears the
    // bound secret when the locked row's endpoint differs (8.6), and the version makes that a decision on what
    // the admin saw.
    const unversioned = [...values.keys()].filter((k) => BOUND_SECRETS.has(k) && body.versions?.[k] === undefined)
    if (unversioned.length) throw invalidSettings(unversioned.map((key) => ({ key, message: 'version_required' })))
    refusePlainHttpUrl(values)
    await refuseProjectTelegramBot(app.deps.db, values)
    await refuseProviderUsedByProject(app.deps.db, affected)
    // Recent sign-in: any secret (set, cleared, or cleared with its endpoint), any sign-in setting, and the public
    // URL (where webhooks and links point). AI: a provider key set or removed (also by a removed or moved provider).
    const sensitive = [...values.keys()].some((k) => settingDef(k).secret || BOUND_SECRETS.has(k) || k === 'org.publicUrl') || !!plan?.sensitive
    if ((sensitive || category === 'signin') && !recentlyAuthenticated(request)) throw reauthRequired()

    const oldEmbedding = safeGet(s, 'ai.embeddingModel')
    const changes: SettingChange[] = [
      ...[...values].map(([key, value]) => ({ key, value, ...(body.versions?.[key] !== undefined ? { expectedVersion: body.versions[key] } : {}) })),
      ...(plan?.changes.filter((c) => !values.has(c.key)) ?? []),
    ]
    let result: { changed: SettingKey[]; cleared: SettingKey[] }
    try {
      result = await s.apply(changes, actorOf(request), { inTx: providerOverridesInTx(affected) })
    } catch (err) {
      applyError(err)
    }

    const warnings: SettingWarning[] = modelWarnings(s).filter((w) => values.has(w.key as SettingKey))
    const newEmbedding = safeGet(s, 'ai.embeddingModel')
    if (values.has('ai.embeddingModel') && oldEmbedding && !same(oldEmbedding, newEmbedding)) {
      // Embeddings made with the old model do not compare with new ones (same 1024 dimensions, other space).
      const n = await embeddedChunks(app)
      if (n > 0) warnings.push({ key: 'ai.embeddingModel', code: 'embedding_model_changed', count: n })
    }
    if (plan) catalogOf(app.deps).prune(storeProviders(s).map((p) => p.id))
    // HR AI (D7, security review M1): a new draft provider or model while HR AI is on is recorded and sent to HR admins.
    if (category === 'ai') await syncHrAiDraft(app.deps, request.me.id)
    return {
      applied: result.changed,
      cleared: result.cleared,
      ...(plan?.clearedKeys.length ? { clearedProviderKeys: plan.clearedKeys } : {}),
      restartRequired: s.restartRequiredKeys,
      warnings,
      category: categoryView(s, category),
    }
  })

  /** A saved provider's whole model list for the model pickers (cached; `refresh=1` fetches it again). */
  app.get('/admin/settings/ai/models', async (request, reply): Promise<AiModelList> => {
    requireAdmin(request)
    const q = request.query as { refresh?: unknown }
    if (q.refresh === '1' || q.refresh === 'true') limit(testLimit, request, reply)
    reply.header('cache-control', 'no-store')
    return aiModelList(app.deps, store(), request.query)
  })

  app.post('/admin/settings/:category/test', async (request, reply): Promise<SettingsTestResult> => {
    requireAdmin(request)
    const s = store()
    const category = parseCategory(request.params)
    const action = CATEGORY_TEST[category]
    if (!action) throw notFound()
    limit(testLimit, request, reply)
    const body = SettingsTestBody.parse(request.body ?? {})
    if (body.provider && action !== 'ai') throw invalidSettings([{ key: 'provider', message: 'ai_only' }])
    const rawValues = { ...body.values }
    const patch = action === 'ai' ? aiPatch(rawValues) : undefined
    // Storage is bootstrap-only (D9): its test takes no draft values.
    const draft = action === 'storage' ? new Map<SettingKey, unknown>() : parseValues(category, rawValues)
    const ctx = testContext(s, draft, request)
    if (body.sendTo === 'self' && action === 'smtp') ctx.sendTo = request.me.email ?? null
    const ai = action === 'ai' ? prepareAiTest(app.deps, s, ctx, draft, patch, body.provider) : null
    const raw = await runSettingsTest(action, ctx)
    // A draft endpoint is a server the admin chose: only booleans come back from it, never its own fields.
    const result = [...draft.keys()].some((k) => DRAFT_ENDPOINTS.has(k)) || ai?.draftServer ? booleansOnly(raw) : raw
    await s.recordTest(category, action, result.ok ? 'ok' : (result.checks.find((c) => !c.ok)?.code ?? 'failed'), actorOf(request))
    return result
  })

  /**
   * Re-embeds the knowledge base with the embedding model in effect: one `embed-entry` job per current entry (the
   * job re-chunks and embeds; a refusal or a final failure keeps the chunks for trigram search). Cheap to start;
   * the embedding calls are billed as usual, to each entry's project.
   */
  app.post('/admin/settings/ai/reembed', async (request, reply): Promise<{ queued: number }> => {
    requireAdmin(request)
    limit(putLimit, request, reply)
    if (!app.deps.ai.available('embed')) throw new HttpError(409, { error: 'invalid_state', reason: 'no_embedding_model' })
    const rows = await app.deps.db
      .select({ id: knowledgeEntries.id })
      .from(knowledgeEntries)
      .where(and(isNull(knowledgeEntries.supersededAt)))
    for (const r of rows) await app.deps.jobs.send('embed-entry', { id: r.id })
    await store().recordTest('ai', 'ai.reembed', `queued_${rows.length}`, actorOf(request))
    return { queued: rows.length }
  })

  /**
   * Registers the Telegram or LINE webhook with the saved values (the portal saves the card first), then reads the
   * platform's view of it back: Telegram's last delivery error, LINE's own delivery test. Telegram's sends the
   * webhook secret, so it needs a recent sign-in; `dropPending: true` (the portal confirms it first) discards updates
   * Telegram still holds.
   */
  app.post('/admin/settings/:category/webhook', async (request, reply): Promise<SettingsTestResult> => {
    requireAdmin(request)
    const s = store()
    const category = (request.params as { category?: string }).category
    if (category !== 'telegram' && category !== 'line') throw notFound()
    const body = TelegramWebhookBody.parse(request.body ?? {})
    limit(testLimit, request, reply)
    if (category === 'telegram' && !recentlyAuthenticated(request)) throw reauthRequired()
    const ctx = testContext(s, new Map(), request)
    // Telegram: registering the webhook is also the switch back from long polling.
    const checks =
      category === 'telegram'
        ? await useTelegramWebhook(s, app.deps, ctx, { dropPending: body.dropPending, actor: actorOf(request) })
        : await registerLineWebhook(ctx)
    return recordWebhook(s, category, checks, actorOf(request))
  })

  /** How Telegram updates arrive (webhook or long polling) and how it is going: the Telegram card's status. */
  app.get('/admin/settings/telegram/delivery', async (request): Promise<TelegramDeliveryView> => {
    requireAdmin(request)
    const s = store()
    return telegramDeliveryView(app.deps, { mode: s.get('telegram.deliveryMode') ?? 'webhook', locked: deliveryLocked(s), publicUrl: s.get('org.publicUrl') ?? app.deps.config.portalUrl })
  })

  /**
   * Switches Telegram to long polling: `deleteWebhook` first (Telegram refuses getUpdates while a webhook is set),
   * then the mode. Back to the webhook is `POST .../telegram/webhook`. No secret is sent, so no recent sign-in.
   */
  app.post('/admin/settings/telegram/delivery', async (request, reply): Promise<SettingsTestResult> => {
    requireAdmin(request)
    const s = store()
    const body = TelegramPollingBody.parse(request.body ?? {})
    limit(testLimit, request, reply)
    const checks = await useTelegramPolling(s, app.deps, { dropPending: body.dropPending, actor: actorOf(request) })
    const ok = checks.every((c) => c.ok)
    await s.recordTest('telegram', 'telegram.polling', ok ? 'ok' : (checks.find((c) => !c.ok)?.code ?? 'failed'), actorOf(request))
    return { action: 'telegram', ok, checks }
  })

  /** Generates a webhook secret, stores it and returns it this once (it is pasted into GitLab's webhook form). */
  app.post('/admin/settings/:category/generate/:key', async (request, reply): Promise<GeneratedSecret & { webhook?: SettingsTestResult }> => {
    requireAdmin(request)
    const s = store()
    const category = parseCategory(request.params)
    const key = (request.params as { key?: string }).key ?? ''
    if (!isSettingKey(key) || !GENERATED.has(key) || settingDef(key).category !== category) throw notFound()
    limit(putLimit, request, reply)
    const l = lockOf(s, s.info(key))
    if (l) throw locked(key, l.reason, l.envName)
    if (!recentlyAuthenticated(request)) throw reauthRequired()
    const version = (request.body as { version?: unknown } | null)?.version
    // 32 characters of A-Z, a-z, 0-9, - and _: valid for GitLab and for Telegram's secret_token.
    const value = randomBytes(24).toString('base64url')
    try {
      await s.apply([{ key, value, ...(typeof version === 'number' ? { expectedVersion: version } : {}) }], actorOf(request))
    } catch (err) {
      if (err instanceof SettingConflictError) throw new HttpError(409, { error: 'version_conflict', key: err.key, version: err.version })
      if (err instanceof SecretsUnavailableError) throw new HttpError(409, { error: 'secrets_unavailable', key: err.key })
      throw err
    }
    reply.header('cache-control', 'no-store')
    const out: GeneratedSecret & { webhook?: SettingsTestResult } = { key, value, version: s.info(key).version ?? 0 }
    // Rotating the Telegram secret re-registers the webhook with it (§9.1), when the bot token is set.
    if (key === 'telegram.webhookSecret' && safeGet(s, 'telegram.botToken') && s.get('telegram.deliveryMode') !== 'polling') {
      const checks = await registerTelegramWebhook(testContext(s, new Map(), request), { dropPending: false })
      out.webhook = await recordWebhook(s, 'telegram', checks, actorOf(request))
    }
    return out
  })

  app.get('/admin/settings/audit', async (request): Promise<SettingsAuditPage> => {
    requireAdmin(request)
    const q = SettingsAuditQuery.parse(request.query)
    const page = await store().auditPage(q)
    const entries: SettingsAuditEntry[] = page.rows.map((r) => {
      const known = r.key !== null && isSettingKey(r.key)
      const secret = known && settingDef(r.key as SettingKey).secret
      const testCategory = SettingCategory.safeParse((r.newValue as { category?: unknown } | null)?.category)
      return {
        id: r.id,
        at: r.at.toISOString(),
        actor: { personId: r.actorPerson, label: r.actorLabel },
        source: r.source,
        action: r.action,
        key: r.key,
        category: known ? settingDef(r.key as SettingKey).category : (r.action === 'test' || r.action.startsWith('directory.')) && testCategory.success ? testCategory.data : null,
        // Secrets: fingerprints only, even if a value were ever in the row.
        oldValue: secret ? null : (r.oldValue ?? null),
        newValue: secret ? null : (r.newValue ?? null),
        oldFp: r.oldFp,
        newFp: r.newFp,
        result: r.result,
        ip: r.ip,
        requestId: r.requestId,
      }
    })
    return { entries, nextCursor: page.nextCursor }
  })

  // ── Network/HTTPS: the built-in proxy's public name and certificate (section 4b) ─────────────────────────────

  app.get('/admin/proxy', async (request, reply): Promise<ProxyStatus> => {
    requireAdmin(request)
    reply.header('cache-control', 'no-store')
    return statusOf(app, store())
  })

  app.post('/admin/proxy/test', async (request, reply): Promise<ProxyHttpsResult> => {
    requireAdmin(request)
    limit(testLimit, request, reply)
    return proxyTest(app, store(), request.body, actorOf(request))
  })

  /** It changes the public URL and may store a private key: a recent sign-in, as for the public URL and secrets. */
  app.post('/admin/proxy/apply', async (request, reply): Promise<ProxyHttpsResult> => {
    requireAdmin(request)
    limit(testLimit, request, reply)
    if (!recentlyAuthenticated(request)) throw reauthRequired()
    return proxyApply(app, store(), request.body, actorOf(request))
  })
}
