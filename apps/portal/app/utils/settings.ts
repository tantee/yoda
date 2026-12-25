import { SETTINGS, SETTINGS_TEST_CODES, isSettingKey, publicUrlIssue, type MasterKeyView, type SettingCategory, type SettingView, type SettingsAuditEntry, type SettingsTestCheck, type SettingsTestResult } from '@yoda/shared'
import type { ZodTypeAny } from 'zod'
import { errorKey } from './errors'

/**
 * The admin settings pages (installer proposal §5.2, mockup `installer-admin-settings.html`): one rail item, a
 * category list, and per category a form built from the registry. Everything here is pure so it can be tested.
 */

export type SettingsPageId = 'general' | 'network' | 'signin' | 'ai' | 'gitlab' | 'channels' | 'runners' | 'extension' | 'backups' | 'storage' | 'security' | 'calendar' | 'audit'
export type SettingsPage = { id: SettingsPageId; icon: string; categories: SettingCategory[] }

/** The category list, in the mockup's order. Email, LINE and Telegram share one page (notification channels). */
export const SETTINGS_PAGES: SettingsPage[] = [
  { id: 'general', icon: 'mdi-domain', categories: ['general'] },
  { id: 'network', icon: 'mdi-shield-lock-outline', categories: ['network'] },
  { id: 'signin', icon: 'mdi-login', categories: ['signin'] },
  { id: 'ai', icon: 'mdi-robot-outline', categories: ['ai', 'language', 'web'] },
  { id: 'gitlab', icon: 'mdi-source-branch', categories: ['gitlab'] },
  { id: 'channels', icon: 'mdi-bell-cog-outline', categories: ['email', 'line', 'telegram'] },
  { id: 'runners', icon: 'mdi-server-network-outline', categories: ['runners'] },
  { id: 'extension', icon: 'mdi-puzzle-outline', categories: ['extension'] },
  { id: 'backups', icon: 'mdi-backup-restore', categories: ['backups'] },
  { id: 'storage', icon: 'mdi-database-outline', categories: ['storage'] },
  { id: 'security', icon: 'mdi-shield-key-outline', categories: ['security'] },
  // เวลาทำงานและวันหยุด (1.69.0): office hours, public holidays and calendar feeds; not registry settings.
  { id: 'calendar', icon: 'mdi-calendar-clock-outline', categories: [] },
  { id: 'audit', icon: 'mdi-history', categories: [] },
]

export const SETTINGS_HOME = '/admin/settings/general'
export const settingsPath = (id: SettingsPageId) => `/admin/settings/${id}`

export function settingsPage(id: string | undefined): SettingsPage | null {
  return SETTINGS_PAGES.find(p => p.id === id) ?? null
}

/** The page a category's settings live on. */
export function pageForCategory(category: SettingCategory): SettingsPageId {
  return SETTINGS_PAGES.find(p => p.categories.includes(category))?.id ?? 'general'
}

/** The old admin pages, now categories of the settings page (D5). */
export const LEGACY_SETTINGS_ROUTES: Record<string, string> = {
  '/admin/gitlab': settingsPath('gitlab'),
  '/admin/notifications': settingsPath('channels'),
}

// --- Fields ---------------------------------------------------------------------------------------------------

export type FieldKind = 'secret' | 'bool' | 'number' | 'enum' | 'list' | 'url' | 'text' | 'json'

/** Settings edited as one structured value (the AI provider list): a JSON string in the form. */
const JSON_KEYS = new Set(['ai.providers'])
/**
 * A secret edited as a patch of per-item drafts (the AI provider keys): `draft.secrets['ai.providerKeys:<id>']`,
 * sent as `{ id: key | null }`.
 */
export const PATCH_SECRET = 'ai.providerKeys'
const patchItem = (k: string) => (k.startsWith(`${PATCH_SECRET}:`) ? k.slice(PATCH_SECRET.length + 1) : null)

type Def = { typeName?: string; schema?: ZodTypeAny; values?: string[]; type?: ZodTypeAny; checks?: { kind: string }[] }
const defOf = (s: ZodTypeAny) => s._def as Def

/** The innermost schema: preprocess / transform / refine wrappers removed. */
function unwrap(s: ZodTypeAny): ZodTypeAny {
  let cur = s
  for (let i = 0; i < 8 && defOf(cur).typeName === 'ZodEffects' && defOf(cur).schema; i++) cur = defOf(cur).schema!
  return cur
}

/** How a setting is edited, from its registry schema. */
export function fieldKind(key: string): FieldKind {
  if (!isSettingKey(key)) return 'text'
  if (JSON_KEYS.has(key)) return 'json'
  const def = SETTINGS[key]
  if (def.secret) return 'secret'
  const inner = unwrap(def.schema as ZodTypeAny)
  const d = defOf(inner)
  switch (d.typeName) {
    case 'ZodBoolean': return 'bool'
    case 'ZodNumber': return 'number'
    case 'ZodEnum': return 'enum'
    case 'ZodArray': return 'list'
    case 'ZodString': return d.checks?.some(c => c.kind === 'url') ? 'url' : 'text'
    default: return 'text'
  }
}

/** The choices of an enum setting (`org.defaultLocale`). */
export function enumOptions(key: string): string[] {
  if (!isSettingKey(key)) return []
  const d = defOf(unwrap(SETTINGS[key].schema as ZodTypeAny))
  return d.typeName === 'ZodEnum' ? [...(d.values ?? [])] : []
}

/** Validates one form value with the registry schema: null when fine, else the schema's message. */
export function validateField(key: string, form: FormValue): string | null {
  if (!isSettingKey(key) || form === '' || form === null) return null
  const r = (SETTINGS[key].schema as ZodTypeAny).safeParse(fromFormValue(fieldKind(key), form))
  if (!r.success) return r.error.issues[0]?.message ?? 'invalid'
  // D8, as core: no plain-http public URL away from this machine (nobody could sign in there).
  return key === 'org.publicUrl' ? publicUrlIssue(r.data as string) : null
}

/** The i18n key and values for a field's error: a fixed code core and the form share (D8), else the message. */
export function fieldErrorMessage(message: string): { key: string; named?: Record<string, unknown> } {
  if (message === 'https_required') return { key: 'settings.save.httpsRequired' }
  // The main Telegram bot's token is a bot a project already uses as its own (PR #152 review).
  if (message === 'telegram_bot_in_use_by_project') return { key: 'settings.save.telegramBotInUseByProject' }
  // 1.91.0: a provider a project's own deep model names is not removed or switched off.
  if (message === 'provider_in_use_by_project') return { key: 'settings.save.providerInUseByProject' }
  // The AI provider list's refusals (a provider a job uses, an unknown provider id).
  if (message === 'provider_in_use' || message === 'unknown_provider') return { key: `settings.test.code.${message}` }
  return { key: 'settings.save.invalidField', named: { message } }
}

export const fieldLabelKey = (key: string) => `settings.field.${key}.label`
export const fieldHelpKey = (key: string) => `settings.field.${key}.help`

/** Bootstrap-only settings (8.6) are shown only on the read-only pages; elsewhere they are noise. */
const READ_ONLY_PAGES: SettingCategory[] = ['storage', 'security']
const GENERAL_ORDER = ['org.name', 'org.nameEn', 'org.line', 'org.publicUrl', 'org.defaultLocale', 'org.runnerDocsUrl', 'work.dailyTaskCap']

/** The settings a category section shows, in order. */
export function visibleSettings(category: SettingCategory, views: SettingView[]): SettingView[] {
  const shown = views.filter((v) => {
    if (READ_ONLY_PAGES.includes(category)) return true
    if (isSettingKey(v.key) && SETTINGS[v.key].bootstrapOnly) return false
    // Deprecated (§6.6): only shown while env still sets it.
    if (v.key === 'oidc.bootstrapAdmins') return v.source === 'env'
    // Switched on the Telegram card (it calls deleteWebhook / setWebhook first), not in the form.
    if (v.key === 'telegram.deliveryMode') return false
    return true
  })
  if (category !== 'general') return shown
  const rank = (k: string) => (GENERAL_ORDER.includes(k) ? GENERAL_ORDER.indexOf(k) : GENERAL_ORDER.length)
  return [...shown].sort((a, b) => rank(a.key) - rank(b.key))
}

export type FieldLock = {
  reason: string
  envName: string | null
  /** The container that reads it (`managed_on_host`). */
  container: string | null
  /** i18n key of the "how to change it" text, which depends on the key's state. */
  howKey: string
}

export type FieldRules = {
  /** The input takes changes. */
  editable: boolean
  /** The lock chip to show ("กำหนดโดย environment: VAR"), or null. */
  lock: FieldLock | null
}

/** Locks whose "how to change it" text also shows under the field (the others say enough in the chip). */
export const SHOW_HOW = ['env', 'managed_on_host']

export const LOCK_REASONS = ['env', 'bootstrap', 'readonly', 'recovery_only', 'managed_on_host', 'bound_secret_in_env']

/**
 * How a locked setting is changed. An env lock depends on what removing the variable would do: a secret that was
 * not imported (no usable master key, or YODA_SETTINGS_IMPORT=false) is lost, disconnecting the service. (The prod
 * compose passes every UI-editable setting as `${NAME:-}`, so removing it from .env unlocks it.) A host-managed setting without a variable is
 * not read by anything yet.
 */
export function lockHowKey(reason: string, opts: { envName?: string | null; secret?: boolean; importable?: boolean } = {}): string {
  if (reason === 'env') {
    if (opts.secret && opts.importable === false) return 'settings.lock.how.envNotKept'
    return 'settings.lock.how.env'
  }
  if (reason === 'managed_on_host') return opts.envName ? 'settings.lock.how.managed_on_host' : 'settings.lock.how.managed_on_host_unused'
  return `settings.lock.how.${LOCK_REASONS.includes(reason) ? reason : 'readonly'}`
}

/** The named values of a lock's texts: the variable, and the container when there is one. */
export const lockNamed = (l: { envName?: string | null; container?: string | null }) => ({ name: l.envName ?? '', ...(l.container ? { container: l.container } : {}) })

/** Locked settings (env, bootstrap, read-only, recovery-only, managed on the host) never take input. */
export function fieldRules(v: SettingView): FieldRules {
  if (!v.locked) return { editable: true, lock: null }
  const envName = v.locked.envName ?? (v.locked.reason === 'managed_on_host' ? null : v.envName) ?? null
  const howKey = lockHowKey(v.locked.reason, { envName, secret: v.secret, importable: v.importable })
  return { editable: false, lock: { reason: v.locked.reason, envName, container: v.locked.container ?? null, howKey } }
}

/** A secret that is not locked still cannot be saved, replaced or cleared here while the master key is unusable. */
export const secretBlocked = (v: SettingView, keyStatus: MasterKeyView['status'] | null | undefined) =>
  v.secret && !v.locked && !!keyStatus && keyStatus !== 'ok'

/**
 * The master key banner: none when the key is fine; information for an install that keeps every secret in env
 * (no key, nothing stored: nothing is lost); an error in recovery (a wrong key, or stored secrets it cannot read).
 */
export function masterKeyAlert(mk: MasterKeyView | null | undefined): { type: 'info' | 'error'; key: string } | null {
  if (!mk || mk.status === 'ok') return null
  if (mk.status === 'missing' && !mk.recovery) return { type: 'info', key: 'settings.security.keyAlert.missingEnvOnly' }
  return { type: 'error', key: `settings.security.keyAlert.${mk.status}` }
}

/**
 * Where a value shown under the field came from: saved here, imported from env on boot (D4: it stays in effect
 * after the variable is removed), or the default. Nothing for locked settings (the lock says it).
 */
export function sourceKind(v: SettingView): 'imported' | 'saved' | 'default' | null {
  if (v.locked) return null
  if (v.source === 'db' && v.updatedAt) return v.writeSource === 'import' ? 'imported' : 'saved'
  if (v.source === 'default') return 'default'
  return null
}

/** Env-locked settings in a page's categories, for the count next to the category name. */
export function lockedCount(views: SettingView[]): number {
  return views.filter(v => v.locked?.reason === 'env').length
}

/** The apply modes a section's editable settings use, in a fixed order (live, reconnect, restart). */
export function applyModes(views: SettingView[]): SettingView['apply'][] {
  const editable = views.filter(v => !v.locked)
  return (['live', 'reconnect', 'restart'] as const).filter(m => editable.some(v => v.apply === m))
}

/** The hints a category shows: the backup container re-reads its settings every minute, so `live` reads `minute` there. */
export function categoryApplyModes(category: string, views: SettingView[]): (SettingView['apply'] | 'minute')[] {
  return applyModes(views).map(m => (category === 'backups' && m === 'live' ? 'minute' : m))
}

// --- Drafts ---------------------------------------------------------------------------------------------------

/** What an input holds: text for text, numbers, lists and enums; a boolean for switches. */
export type FormValue = string | boolean | null
/** A secret is never loaded into the form: it is kept, replaced with a typed value, or cleared. */
export type SecretDraft = { mode: 'keep' | 'replace' | 'clear'; value: string }
export type SectionDraft = { values: Record<string, FormValue>; secrets: Record<string, SecretDraft> }

export function toFormValue(kind: FieldKind, value: unknown): FormValue {
  if (kind === 'json') return value === undefined || value === null ? '' : JSON.stringify(value)
  if (kind === 'bool') return value === undefined || value === null ? null : value === true || value === 'true'
  if (value === undefined || value === null) return ''
  if (kind === 'list') return Array.isArray(value) ? value.join(', ') : String(value)
  return String(value)
}

/** The value sent to the API; null clears the setting (back to its default). */
export function fromFormValue(kind: FieldKind, form: FormValue): unknown {
  if (kind === 'bool') return form === null ? null : form === true
  if (kind === 'json') {
    if (typeof form !== 'string' || !form.trim()) return null
    try {
      return JSON.parse(form)
    } catch {
      return form
    }
  }
  const s = typeof form === 'string' ? form.trim() : ''
  if (s === '') return null
  if (kind === 'number') return /^-?\d+$/.test(s) ? Number(s) : s
  if (kind === 'list') return s.split(',').map(x => x.trim()).filter(Boolean)
  return s
}

export function initialDraft(views: SettingView[]): SectionDraft {
  const draft: SectionDraft = { values: {}, secrets: {} }
  for (const v of views) {
    if (v.key === PATCH_SECRET) continue
    if (v.secret) draft.secrets[v.key] = { mode: 'keep', value: '' }
    else draft.values[v.key] = toFormValue(fieldKind(v.key), v.value)
  }
  return draft
}

/** The per-item key patch of a patch secret: typed keys, and clears (null). */
export function secretPatch(draft: SectionDraft): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const [k, s] of Object.entries(draft.secrets)) {
    const id = patchItem(k)
    if (!id) continue
    if (s.mode === 'replace' && s.value.trim()) out[id] = s.value.trim()
    else if (s.mode === 'clear') out[id] = null
  }
  return out
}

const same = (a: FormValue, b: FormValue) => (typeof a === 'string' && typeof b === 'string' ? a.trim() === b.trim() : a === b)

export type DraftChanges = { changes: Record<string, unknown>; versions: Record<string, number> }

/**
 * The partial save body: only edited, editable keys, each with the version the form loaded (409 when stale).
 * A secret goes in only when replaced with a typed value, or cleared while set.
 */
export function draftChanges(views: SettingView[], draft: SectionDraft): DraftChanges {
  const out: DraftChanges = { changes: {}, versions: {} }
  for (const v of views) {
    if (v.locked) continue
    if (v.key === PATCH_SECRET) {
      const patch = secretPatch(draft)
      if (!Object.keys(patch).length) continue
      out.changes[v.key] = patch
    } else if (v.secret) {
      const s = draft.secrets[v.key]
      if (s?.mode === 'replace' && s.value.trim() !== '') out.changes[v.key] = s.value.trim()
      else if (s?.mode === 'clear' && v.secretState?.set) out.changes[v.key] = null
      else continue
    } else {
      const kind = fieldKind(v.key)
      const form = draft.values[v.key] ?? toFormValue(kind, undefined)
      if (same(form, toFormValue(kind, v.value))) continue
      out.changes[v.key] = fromFormValue(kind, form)
    }
    out.versions[v.key] = v.version
  }
  return out
}

/**
 * Client-side schema errors of the edited keys only: a stored value the form did not touch (say, from an older
 * release) never blocks saving the rest.
 */
export function changedFieldErrors(views: SettingView[], draft: SectionDraft): Record<string, string> {
  const { changes } = draftChanges(views, draft)
  const out: Record<string, string> = {}
  for (const v of views) {
    if (v.secret || !(v.key in changes)) continue
    const msg = validateField(v.key, draft.values[v.key] ?? '')
    if (msg) out[v.key] = msg
  }
  return out
}

/**
 * A fresh form for reloaded settings that keeps the admin's unsaved edits (typed secrets included) of keys that
 * are still editable. Used when only part of the page reloads (a generated secret), never after a save.
 */
export function rebaseDraft(oldViews: SettingView[], oldDraft: SectionDraft, newViews: SettingView[]): SectionDraft {
  const next = initialDraft(newViews)
  const { changes } = draftChanges(oldViews, oldDraft)
  for (const v of newViews) {
    if (v.locked || !(v.key in changes)) continue
    if (v.key === PATCH_SECRET) {
      for (const [k, d] of Object.entries(oldDraft.secrets)) if (patchItem(k)) next.secrets[k] = { ...d }
    } else if (v.secret && oldDraft.secrets[v.key]) next.secrets[v.key] = { ...oldDraft.secrets[v.key]! }
    else if (!v.secret && v.key in oldDraft.values) next.values[v.key] = oldDraft.values[v.key]!
  }
  return next
}

export const dirtyCount = (views: SettingView[], draft: SectionDraft) => Object.keys(draftChanges(views, draft).changes).length

/**
 * Draft values for a test (it runs against the unsaved form, §5.2): edited values and typed secrets. Cleared
 * values are left out, so the test uses what is in effect.
 */
export function testValues(views: SettingView[], draft: SectionDraft): Record<string, unknown> {
  const { changes } = draftChanges(views, draft)
  const out = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== null))
  // Cleared keys are left out of a test too (it uses what is in effect).
  if (out[PATCH_SECRET]) {
    const typed = Object.fromEntries(Object.entries(out[PATCH_SECRET] as Record<string, string | null>).filter(([, v]) => v !== null))
    if (Object.keys(typed).length) out[PATCH_SECRET] = typed
    else delete out[PATCH_SECRET]
  }
  return out
}

/**
 * Endpoints being moved whose stored secret will be cleared by the save (8.6), unless a new one is typed:
 * `{ 'smtp.host': ['smtp.password'] }`.
 */
export function boundSecretNotes(views: SettingView[], draft: SectionDraft): Record<string, string[]> {
  const { changes } = draftChanges(views, draft)
  const byKey = new Map(views.map(v => [v.key, v]))
  const out: Record<string, string[]> = {}
  for (const v of views) {
    if (!v.boundSecrets?.length || !(v.key in changes)) continue
    const lost = v.boundSecrets.filter(s => byKey.get(s)?.secretState?.set && !byKey.get(s)?.locked && !(s in changes))
    if (lost.length) out[v.key] = lost
  }
  return out
}

/**
 * Endpoints being moved whose bound secret is set by env: core refuses the save (`bound_secret_in_env`), so the
 * form says so before saving instead of promising a clear: `{ 'gitlab.url': { secret: 'gitlab.token', envName } }`.
 */
export function boundSecretsInEnv(views: SettingView[], draft: SectionDraft): Record<string, { secret: string; envName: string | null }> {
  const { changes } = draftChanges(views, draft)
  const byKey = new Map(views.map(v => [v.key, v]))
  const out: Record<string, { secret: string; envName: string | null }> = {}
  for (const v of views) {
    if (!v.boundSecrets?.length || !(v.key in changes)) continue
    const inEnv = v.boundSecrets.map(s => byKey.get(s)).find(s => s?.source === 'env')
    if (inEnv) out[v.key] = { secret: inEnv.key, envName: inEnv.envName ?? inEnv.locked?.envName ?? null }
  }
  return out
}

// --- Saving and re-authentication -------------------------------------------------------------------------------

export type SaveError =
  | { kind: 'reauth' }
  | { kind: 'conflict'; key: string | null }
  | { kind: 'locked'; key: string | null; reason: string | null; envName: string | null }
  | { kind: 'invalid'; issues: { key: string; message: string }[] }
  | { kind: 'rateLimited'; retryAfter: number | null }
  | { kind: 'secretsUnavailable'; key: string | null }
  | { kind: 'other' }

type ApiError = { statusCode?: number; status?: number; data?: Record<string, unknown> }

/** What a failed save (or generate / webhook call) means for the form. */
export function saveError(e: unknown): SaveError {
  const err = (e ?? {}) as ApiError
  const status = err.statusCode ?? err.status
  const d = err.data ?? {}
  const str = (x: unknown) => (typeof x === 'string' ? x : null)
  switch (d.error) {
    case 'reauth_required': return { kind: 'reauth' }
    case 'version_conflict': return { kind: 'conflict', key: str(d.key) }
    case 'setting_locked': return { kind: 'locked', key: str(d.key), reason: str(d.reason), envName: str(d.envName) }
    case 'invalid_settings': return { kind: 'invalid', issues: Array.isArray(d.issues) ? (d.issues as { key: string; message: string }[]) : [] }
    case 'rate_limited': return { kind: 'rateLimited', retryAfter: typeof d.retryAfter === 'number' ? d.retryAfter : null }
    case 'secrets_unavailable': return { kind: 'secretsUnavailable', key: str(d.key) }
  }
  if (status === 429) return { kind: 'rateLimited', retryAfter: null }
  return { kind: 'other' }
}

/**
 * Kept in sessionStorage across the re-authentication redirect: which form, its edited plain values and the
 * secrets it clears. Secret values are never kept: `secretsToRetype` names the ones the admin must type again.
 */
export type ReauthStash = {
  category: SettingCategory
  path: string
  values: Record<string, FormValue>
  clears: string[]
  secretsToRetype: string[]
  /**
   * The versions the form had loaded for the edited keys. The replay sends these, not the versions loaded after
   * the redirect, so a change someone made meanwhile is a 409 conflict instead of being overwritten.
   */
  versions: Record<string, number>
  /** Saved automatically on return when nothing needs retyping. */
  action: 'save' | 'generate' | 'webhook'
  /** When it was kept (ms); a stash older than REAUTH_STASH_MAX_MS is dropped. */
  at: number
}

export const REAUTH_STASH_KEY = 'yoda.settings.reauth'
/** Re-authentication is good for 10 minutes (core's `auth_time` window): an older stash is never replayed. */
export const REAUTH_STASH_MAX_MS = 10 * 60 * 1000

/**
 * What a settings card gives a webhook button in its `after` slot: save the card's pending changes first (false
 * with why: a field is invalid, or the save failed and the card says why), start a re-authentication that comes
 * back to register, and `resume` once it has (the button then calls `resumed`).
 */
/** The i18n key and values for the Telegram poller's last error on the card. */
export function pollErrorText(code: string): { key: string; named?: Record<string, string> } {
  const known = ['telegram_conflict_webhook', 'telegram_conflict_poller', 'telegram_unauthorized', 'telegram_unreachable', 'telegram_timeout', 'telegram_429']
  return known.includes(code) ? { key: `settings.telegram.delivery.error.${code}` } : { key: 'settings.telegram.delivery.error.other', named: { code } }
}

/** The error is older than the last good poll: shown as history, not as a warning. */
export function pollErrorResolved(view: { lastError: { at: string } | null; lastPollAt: string | null }): boolean {
  return !!view.lastError && !!view.lastPollAt && view.lastPollAt > view.lastError.at
}

export type WebhookCard = {
  saveFirst: () => Promise<{ ok: boolean; reason?: 'invalid' | 'failed' }>
  reauth: () => void
  saving: boolean
  resume: boolean
  resumed: () => void
}

/** How a webhook registration ended: the platform's result, or a message (an i18n key) and nothing registered. */
export type WebhookOutcome = { result: SettingsTestResult } | { error: { key: string; named?: Record<string, string | number> } } | { reauth: true }

/**
 * Registers a webhook in one click (the button's flow, kept out of the component so it can be tested): save the
 * card's pending changes first and stop with why when that fails, then call core. A sign-in that is too old hands
 * over to the card's re-authentication, which comes back to register.
 */
export async function registerWebhook(card: WebhookCard | undefined, call: () => Promise<SettingsTestResult>): Promise<WebhookOutcome> {
  if (card) {
    const saved = await card.saveFirst()
    if (!saved.ok) return { error: { key: saved.reason === 'invalid' ? 'settings.webhook.fixFirst' : 'settings.webhook.saveFailed' } }
  }
  try {
    return { result: await call() }
  } catch (e) {
    const err = saveError(e)
    if (err.kind === 'reauth' && card) {
      card.reauth()
      return { reauth: true }
    }
    if (err.kind === 'rateLimited') return { error: { key: 'settings.save.rateLimited', named: { s: err.retryAfter ?? 60 } } }
    return { error: { key: errorKey(e) } }
  }
}

export function reauthStash(
  category: SettingCategory,
  path: string,
  views: SettingView[],
  draft: SectionDraft,
  action: ReauthStash['action'] = 'save',
  now = Date.now(),
): ReauthStash {
  const { changes, versions } = draftChanges(views, draft)
  const values: Record<string, FormValue> = {}
  const clears: string[] = []
  const secretsToRetype: string[] = []
  for (const v of views) {
    if (!(v.key in changes)) continue
    if (v.key === PATCH_SECRET) {
      for (const [id, val] of Object.entries(changes[v.key] as Record<string, string | null>)) (val === null ? clears : secretsToRetype).push(`${PATCH_SECRET}:${id}`)
    } else if (v.secret) {
      if (changes[v.key] === null) clears.push(v.key)
      else secretsToRetype.push(v.key)
    } else {
      values[v.key] = draft.values[v.key] ?? null
    }
  }
  return { category, path, values, clears, secretsToRetype, versions, action, at: now }
}

/**
 * The stash to replay on this page, or null: it must parse, be no older than 10 minutes (nor from the future),
 * and belong to the path the admin is on. Anything else is discarded without saving.
 */
export function parseReauthStash(raw: string | null, path: string, now = Date.now()): ReauthStash | null {
  if (!raw) return null
  try {
    const s = JSON.parse(raw) as ReauthStash
    if (!s || typeof s.category !== 'string' || !s.values || typeof s.values !== 'object' || !Array.isArray(s.clears) || !Array.isArray(s.secretsToRetype)) return null
    if (!s.versions || typeof s.versions !== 'object' || Object.values(s.versions).some(v => typeof v !== 'number')) return null
    if (typeof s.at !== 'number' || now - s.at > REAUTH_STASH_MAX_MS || s.at - now > 60_000) return null
    if (s.path !== path) return null
    return s
  } catch {
    return null
  }
}

/** The stash applied to a freshly loaded form: plain values restored, clears re-marked, secrets left to retype. */
export function applyReauthStash(views: SettingView[], stash: ReauthStash): SectionDraft {
  const draft = initialDraft(views)
  const known = new Set(views.filter(v => !v.locked).map(v => v.key))
  // A patch secret's items (`ai.providerKeys:<id>`) count as known when the patch secret is.
  const secretKnown = (k: string) => (patchItem(k) ? known.has(PATCH_SECRET) : known.has(k) && !!draft.secrets[k])
  for (const [k, val] of Object.entries(stash.values)) if (known.has(k) && k in draft.values) draft.values[k] = val
  for (const k of stash.clears) if (secretKnown(k)) draft.secrets[k] = { mode: 'clear', value: '' }
  for (const k of stash.secretsToRetype) if (secretKnown(k)) draft.secrets[k] = { mode: 'replace', value: '' }
  return draft
}

/**
 * The save body of a replay: the edited keys carry the versions kept in the stash (what the admin saw before
 * signing in again), so a concurrent change gets 409 `version_conflict`. Keys edited only after the return keep
 * the versions loaded now.
 */
export function replayChanges(changes: DraftChanges, stash: Pick<ReauthStash, 'versions'> | null): DraftChanges {
  if (!stash) return changes
  const versions = { ...changes.versions }
  for (const k of Object.keys(changes.changes)) if (Object.hasOwn(stash.versions, k)) versions[k] = stash.versions[k]!
  return { changes: changes.changes, versions }
}

// --- Tests ------------------------------------------------------------------------------------------------------

const KNOWN_CODES = new Set<string>(SETTINGS_TEST_CODES)

/** A test result code as an i18n key and its named values (`http_404` → the HTTP line with status 404). */
export function testCodeMessage(code: string | undefined): { key: string; named?: Record<string, string> } {
  if (!code) return { key: 'settings.test.code.failed' }
  const http = /^http_(\d{3})$/.exec(code)
  if (http) return { key: 'settings.test.code.http', named: { status: http[1]! } }
  if (code === 'http_3xx') return { key: 'settings.test.code.http', named: { status: '3xx' } }
  const smtp = /^smtp_(\d{3})$/.exec(code)
  if (smtp) return { key: 'settings.test.code.smtp', named: { status: smtp[1]! } }
  return { key: KNOWN_CODES.has(code) ? `settings.test.code.${code}` : 'settings.test.code.failed' }
}

/**
 * A check's message: its code worded, and for `models_unlisted` the reason the list could not be fetched
 * (`detail.reason`, itself a code) worded inside it when core sent it (a draft endpoint gets no details).
 */
export function checkMessage(c: Pick<SettingsTestCheck, 'code' | 'detail'>, t: (key: string, named?: Record<string, string>) => string): string {
  const m = testCodeMessage(c.code)
  const reason = c.detail?.reason
  if (c.code === 'models_unlisted' && typeof reason === 'string') {
    const r = testCodeMessage(reason)
    return t('settings.test.modelsUnlistedReason', { reason: t(r.key, r.named ?? {}) })
  }
  const unchosen = unchosenModel(c)
  if (c.code === 'model_not_found' && unchosen) return t('settings.test.modelNotFoundUnchosen', { model: unchosen })
  return t(m.key, m.named ?? {})
}

/**
 * The model a provider test tried although no role chose it (1.87.1: core sends `detail.source` `listed` or `preset`
 * with `detail.model`), else null. A role's own model (`role`) and checks without a source give null.
 */
export function unchosenModel(c: Pick<SettingsTestCheck, 'detail'>): string | null {
  const source = c.detail?.source
  const model = c.detail?.model
  return (source === 'listed' || source === 'preset') && typeof model === 'string' && model ? model : null
}

/** The note under a passed completion check that tried a model no role chose: which one, and to choose one. */
export function checkModelNote(c: SettingsTestCheck): { key: string; named: Record<string, string> } | null {
  const model = c.ok ? unchosenModel(c) : null
  return model ? { key: 'settings.test.modelTriedNoRole', named: { model } } : null
}

const KNOWN_CHECKS = new Set(['discovery', 'jwks', 'client', 'connect', 'send', 'bot', 'webhook', 'register', 'delete_webhook', 'user', 'scopes', 'models', 'completion', 'completion_deep', 'embedding', 'model_draft', 'model_fast', 'model_deep', 'model_embed', 'config', 'bucket', 'state', 'token', 'id_token', 'access_token', 'admin', 'staff', 'db', 'pgvector', 'queue', 'realm'])

/** A check id (`model.draft`) as the i18n key of its label. */
export function checkLabelKey(id: string): string {
  const k = id.replace(/\./g, '_')
  return KNOWN_CHECKS.has(k) ? `settings.test.check.${k}` : 'settings.test.check.other'
}

/** Longest detail shown: some facts come from a third party (a bot's last error), so they are cut short. */
export const DETAIL_MAX = 200

const OWN_LINE = new Set(['ids', 'reason', 'hint', 'error', 'lastError', 'source'])

/** The webhook hints core sends (`detail.hint`): the likely cause of a failed delivery, worded with a fix. */
export const WEBHOOK_HINTS = ['unreachable', 'cert_untrusted', 'secret_mismatch', 'https_required', 'line_inactive'] as const

/** The i18n key of a check's hint, or null. */
export function checkHintKey(c: Pick<SettingsTestCheck, 'detail'>): string | null {
  const h = c.detail?.hint
  return typeof h === 'string' && (WEBHOOK_HINTS as readonly string[]).includes(h) ? `settings.test.hint.${h}` : null
}

/** The platform's own error text (Telegram's last delivery error, LINE's test detail), cut short; null when none. */
export function checkPlatformError(c: Pick<SettingsTestCheck, 'detail'>): string | null {
  const e = c.detail?.error ?? c.detail?.lastError
  if (typeof e !== 'string' || !e) return null
  return e.length > DETAIL_MAX ? `${e.slice(0, DETAIL_MAX - 1)}…` : e
}

/** Safe detail facts of a check as short "name: value" strings (bot username, scopes, model count). */
export function checkDetails(c: SettingsTestCheck): string[] {
  if (!c.detail) return []
  return Object.entries(c.detail)
    // `ids` (the AI models list) fills the model pickers instead; `reason` is worded in the check's message; a
    // platform's error and the hint have their own lines (checkPlatformError, checkHintKey); `source` (where a tested
    // model came from) is worded in the message or the model note (checkModelNote).
    .filter(([k, v]) => v !== null && v !== '' && !OWN_LINE.has(k))
    .map(([k, v]) => {
      const text = `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`
      return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text
    })
}

// --- Audit ------------------------------------------------------------------------------------------------------

/** A shortened fingerprint (`fp:9f1c…`), the only trace a secret leaves in the log. */
export const shortFp = (fp: string | null) => (fp ? `fp:${fp.slice(0, 4)}…` : null)

function showValue(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (Array.isArray(v)) return v.join(', ')
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

export type AuditLine = {
  /** i18n key of the verb (`settings.audit.action.set`). */
  actionKey: string
  key: string | null
  from: string | null
  to: string | null
  /** A test's result (`ok` or the first failing code). */
  result: string | null
  secret: boolean
}

/** Workflow editor rows (source `workflows`), one verb each. */
const WORKFLOW_ACTIONS = ['created', 'cloned', 'draft_saved', 'draft_discarded', 'deleted', 'published', 'archived', 'restored', 'base_adopted', 'base_dismissed', 'exported', 'imported', 'items_moved', 'policy_set'].map(a => `workflow.${a}`)
/** The built-in Keycloak's directory (routes/keycloak-directory.ts in core). */
const DIRECTORY_ACTIONS = ['save', 'sync', 'ca', 'ca_remove', 'restart', 'disable', 'enable', 'keep_users', 'remove_users', 'employee_id'].map(a => `directory.${a}`)
/** Runner minutes a month (1.122.3): the old and the new limit are both in the new value. */
const MINUTES_ACTIONS = ['department.runner_minutes', 'department.project_runner_minutes', 'project.runner_minutes']
/** The "one admin" setting (1.126.0): a department column with the old and the new value, as the minutes are. */
const ONE_ADMIN_ACTION = 'infra.one_admin_approval'
/** The AI looking at servers (1.127.0): the same, with a mode and the form of a patient number. */
const SERVER_LOOK_ACTION = 'infra.server_look'
const lookValue = (v: unknown): string => {
  const { mode, patientNumber } = (v ?? {}) as { mode?: string; patientNumber?: string }
  return [mode ?? '—', patientNumber].filter(Boolean).join(', ')
}
const ACTIONS = new Set([...MINUTES_ACTIONS, ONE_ADMIN_ACTION, SERVER_LOOK_ACTION, 'set', 'clear', 'import', 'derived', 'test', 'setup.completed', 'channel_chat.rate_limited', 'channel_chat.push_quota', ...WORKFLOW_ACTIONS, ...DIRECTORY_ACTIONS])

/** A limit of runner minutes in the log: the number, `∞` for no limit, and `(default)` when a project follows the department's. */
function minutesValue(v: unknown): string {
  const { limit, source } = (v !== null && typeof v === 'object' ? v : { limit: v }) as { limit?: unknown; source?: unknown }
  const n = typeof limit === 'number' ? String(limit) : '∞'
  return source === 'default' ? `${n} (default)` : n
}

/** One audit row as display parts; secrets show fingerprints only. */
export function auditLine(e: SettingsAuditEntry): AuditLine {
  const secret = !!e.key && isSettingKey(e.key) && SETTINGS[e.key].secret
  const action = ACTIONS.has(e.action) ? e.action.replace('.', '_') : 'other'
  const isTest = e.action === 'test'
  if (MINUTES_ACTIONS.includes(e.action)) {
    const v = e.newValue as { from?: unknown; to?: unknown } | null
    return { actionKey: `settings.audit.action.${action}`, key: e.key, from: minutesValue(v?.from), to: minutesValue(v?.to), result: e.result, secret: false }
  }
  if (e.action === ONE_ADMIN_ACTION) {
    const v = e.newValue as { from?: unknown; to?: unknown } | null
    return { actionKey: `settings.audit.action.${action}`, key: null, from: showValue(v?.from), to: showValue(v?.to), result: e.result, secret: false }
  }
  if (e.action === SERVER_LOOK_ACTION) {
    const v = e.newValue as { from?: unknown; to?: unknown } | null
    return { actionKey: `settings.audit.action.${action}`, key: null, from: lookValue(v?.from), to: lookValue(v?.to), result: e.result, secret: false }
  }
  return {
    actionKey: `settings.audit.action.${action}`,
    key: isTest ? null : e.key,
    from: isTest ? null : secret ? shortFp(e.oldFp) : showValue(e.oldValue),
    to: isTest ? null : secret ? shortFp(e.newFp) : showValue(e.newValue),
    result: e.result,
    secret,
  }
}

/** The test name of a test row (`smtp`, `telegram.webhook`). */
export function auditTestName(e: SettingsAuditEntry): string | null {
  const v = e.newValue as { test?: unknown } | null
  return e.action === 'test' && v && typeof v.test === 'string' ? v.test : null
}

/** The icon of a category's card. */
export const CATEGORY_ICONS: Record<SettingCategory, string> = {
  general: 'mdi-domain',
  signin: 'mdi-login',
  ai: 'mdi-robot-outline',
  language: 'mdi-translate',
  web: 'mdi-web',
  gitlab: 'mdi-source-branch',
  email: 'mdi-email-outline',
  line: 'mdi-chat-outline',
  telegram: 'mdi-send-outline',
  runners: 'mdi-server-network-outline',
  backups: 'mdi-backup-restore',
  storage: 'mdi-database-outline',
  security: 'mdi-shield-key-outline',
  extension: 'mdi-puzzle-outline',
  network: 'mdi-shield-lock-outline',
}

/** Where a service posts to the portal: under the public URL when set, else the address the admin is using. */
export function webhookUrl(publicUrl: unknown, origin: string, path: string): string {
  const base = typeof publicUrl === 'string' && publicUrl.trim() ? publicUrl.trim() : origin
  return `${base.replace(/\/+$/, '')}${path}`
}
