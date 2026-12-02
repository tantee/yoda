import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type postgres from 'postgres'
import { eq } from 'drizzle-orm'
import type { TelegramDeliveryMode, TelegramDeliveryView } from '@yoda/shared'
import type { AppDeps } from '../app.js'
import type { Config } from '../config.js'
import { pgClient, type Db } from '../db/client.js'
import { telegramPollState } from '../db/schema.js'
import { addressBlocked, isInternalAddress } from '../settings/outbound.js'
import { TELEGRAM_ALLOWED_UPDATES, handleTelegramUpdate, telegramBotKey, type TelegramUpdate } from './telegram-inbound.js'

/**
 * Telegram long polling (`getUpdates`), for installs whose public URL Telegram cannot reach (a hospital LAN, no
 * trusted certificate): only an outbound connection to the Bot API is needed. One poller runs across all core
 * instances (a Postgres advisory lock held on a reserved connection); the others wait and take over when it goes.
 *
 * - Each update goes through `handleTelegramUpdate`, the webhook's own pipeline (linking, chat batches, decide
 *   buttons, `update_id` dedupe). The next offset is saved after each update, so a restart neither replays nor
 *   drops one; the offset belongs to the bot (`bot_key`), so another bot starts afresh.
 * - Errors back off (1 s doubling to 60 s; 5 minutes on a rejected token; Telegram's `retry_after` on 429) and are
 *   kept for the Telegram card: 409 is another poller on this bot or a webhook still set; 401 / 404 a bad token.
 * - The request uses the global fetch, so `HTTPS_PROXY` with `NODE_USE_ENV_PROXY=1` applies. The bot token sits in
 *   the URL path: the URL and fetch errors are never logged or stored, only short codes and Telegram's description.
 */

/** Seconds Telegram holds a getUpdates request open when there is nothing to send. */
export const POLL_TIMEOUT_SECONDS = 50
/** A poller that answered within this long counts as running on the card. */
const POLLING_FRESH_MS = 2 * 60_000
const LOCK_SQL_KEY = 'yoda.telegram-poll'
const BACKOFF_MAX_MS = 60_000
const UNAUTHORIZED_BACKOFF_MS = 5 * 60_000

export type PollOutcome =
  | { kind: 'idle' }
  | { kind: 'stopped' }
  | { kind: 'ok'; received: number }
  | { kind: 'error'; code: string; retryAfterMs?: number }

type Fingerprint = string
const fingerprint = (c: Config): Fingerprint => `${c.telegramDeliveryMode}\n${c.telegramApiUrl}\n${c.telegramBotToken ?? ''}`
/** Polling is on: the mode says so and there is a token (the username is not needed to receive). */
export const pollingActive = (c: Config) => c.telegramDeliveryMode === 'polling' && Boolean(c.telegramBotToken)

const clip = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? (v.length > max ? `${v.slice(0, max - 1)}…` : v) : null)

/** The error code for a refused getUpdates (Telegram's status and description). */
export function pollErrorCode(status: number, description: string | null): string {
  if (status === 409) return /webhook/i.test(description ?? '') ? 'telegram_conflict_webhook' : 'telegram_conflict_poller'
  if (status === 401 || status === 404) return 'telegram_unauthorized'
  return `telegram_${status}`
}

async function upsertState(db: Db, set: Partial<typeof telegramPollState.$inferInsert>): Promise<void> {
  await db.insert(telegramPollState).values({ id: 1, ...set }).onConflictDoUpdate({ target: telegramPollState.id, set })
}

export async function recordPollError(db: Db, code: string, message: string | null, at: Date): Promise<void> {
  await upsertState(db, { lastErrorCode: code, lastErrorMessage: message, lastErrorAt: at })
}

/** Clears the poller's last error (a mode switch: what went wrong before no longer applies). */
export async function clearPollError(db: Db): Promise<void> {
  await upsertState(db, { lastErrorCode: null, lastErrorMessage: null, lastErrorAt: null })
}

export class TelegramPoller {
  private conn: postgres.ReservedSql | null = null
  private stopping = false
  private running: Promise<void> | null = null
  private inflight: AbortController | null = null
  private wake: (() => void) | null = null

  constructor(
    private readonly deps: AppDeps,
    private readonly opts: { fetch?: typeof fetch; timeoutSeconds?: number; lockRetryMs?: number; idleMs?: number; tickMs?: number } = {},
  ) {}

  private now = () => this.deps.now?.() ?? new Date()

  /** Starts the loop in the background (server.ts). */
  start(): void {
    this.stopping = false
    this.running ??= this.loop().catch((err) => {
      console.error(`telegram-poll: stopped (${(err as { code?: unknown })?.code ?? 'error'})`)
    })
  }

  /** Ends the request in flight, waits for the loop, releases the lock. */
  async stop(): Promise<void> {
    this.stopping = true
    this.inflight?.abort()
    this.wake?.()
    await this.running
    this.running = null
    await this.release()
  }

  /** Takes (or confirms) the cross-instance lock; false while another instance holds it. */
  async acquire(): Promise<boolean> {
    if (this.conn) {
      try {
        await this.conn`select 1`
        return true
      } catch {
        // The connection dropped, and the lock with it: try again from scratch.
        this.conn = null
      }
    }
    const conn = await pgClient(this.deps.db).reserve()
    try {
      const [row] = await conn`select pg_try_advisory_lock(hashtext(${LOCK_SQL_KEY})::bigint) as ok`
      if (row?.ok === true) {
        this.conn = conn
        return true
      }
    } catch {
      // Counted as not acquired.
    }
    conn.release()
    return false
  }

  async release(): Promise<void> {
    const conn = this.conn
    if (!conn) return
    this.conn = null
    await conn`select pg_advisory_unlock(hashtext(${LOCK_SQL_KEY})::bigint)`.catch(() => {})
    conn.release()
  }

  private async loop(): Promise<void> {
    let failures = 0
    while (!this.stopping) {
      if (!pollingActive(this.deps.config)) {
        await this.release()
        failures = 0
        await this.sleep(this.opts.idleMs ?? 5_000)
        continue
      }
      if (!(await this.acquire().catch(() => false))) {
        await this.sleep(this.opts.lockRetryMs ?? 15_000)
        continue
      }
      const out = await this.pollOnce().catch((): PollOutcome => ({ kind: 'error', code: 'telegram_poll_failed' }))
      if (out.kind !== 'error') {
        failures = 0
        continue
      }
      failures++
      const backoff =
        out.retryAfterMs ?? (out.code === 'telegram_unauthorized' ? UNAUTHORIZED_BACKOFF_MS : Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (failures - 1)))
      await this.sleep(backoff * (0.8 + Math.random() * 0.4))
    }
  }

  /** Waits, ending early on stop or when the Telegram settings change (a new token, the mode switched). */
  private async sleep(ms: number): Promise<void> {
    const start = fingerprint(this.deps.config)
    const tick = this.opts.tickMs ?? 1000
    const until = Date.now() + ms
    while (!this.stopping && Date.now() < until && fingerprint(this.deps.config) === start) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(tick, Math.max(0, until - Date.now())))
        this.wake = () => {
          clearTimeout(t)
          resolve()
        }
      })
      this.wake = null
    }
  }

  /**
   * One getUpdates round with the saved offset, each update handled and its offset saved. The caller holds the
   * lock (the loop; tests call this directly). A settings change while the request waits ends it early.
   */
  async pollOnce(): Promise<PollOutcome> {
    const config = this.deps.config
    const token = config.telegramBotToken
    if (!token || !pollingActive(config)) return { kind: 'idle' }
    const db = this.deps.db
    const botKey = telegramBotKey(token)
    const [state] = await db.select().from(telegramPollState).where(eq(telegramPollState.id, 1))
    // Another bot's offset means nothing here (update ids are per bot): start from what Telegram holds.
    if (state?.botKey !== botKey) await upsertState(db, { botKey, nextOffset: null })
    const offset = state?.botKey === botKey ? state.nextOffset : null
    const timeout = this.opts.timeoutSeconds ?? POLL_TIMEOUT_SECONDS
    const started = fingerprint(config)
    const controller = new AbortController()
    this.inflight = controller
    const watch = setInterval(() => {
      if (fingerprint(this.deps.config) !== started) controller.abort()
    }, this.opts.tickMs ?? 1000)
    let status: number
    let body = null as { ok?: unknown; result?: unknown; description?: unknown; parameters?: { retry_after?: unknown } } | null
    try {
      const res = await (this.opts.fetch ?? fetch)(`${config.telegramApiUrl}/bot${token}/getUpdates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timeout, allowed_updates: TELEGRAM_ALLOWED_UPDATES, ...(offset !== null && offset !== undefined ? { offset } : {}) }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout((timeout + 15) * 1000)]),
      })
      status = res.status
      try {
        body = (await res.json()) as typeof body
      } catch {
        // A proxy's error page: the status decides.
      }
    } catch (err) {
      if (controller.signal.aborted) return this.stopping ? { kind: 'stopped' } : { kind: 'idle' }
      const name = (err as { name?: unknown })?.name
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'telegram_timeout' : 'telegram_unreachable'
      await recordPollError(db, code, null, this.now())
      return { kind: 'error', code }
    } finally {
      clearInterval(watch)
      this.inflight = null
    }
    if (status < 200 || status >= 300 || body?.ok !== true || !Array.isArray(body.result)) {
      // Switched to the webhook meanwhile: Telegram ends a waiting getUpdates with 409 once setWebhook runs.
      if (!pollingActive(this.deps.config) || fingerprint(this.deps.config) !== started) return { kind: 'idle' }
      const description = clip(body?.description)
      const code = status >= 200 && status < 300 ? 'telegram_invalid_response' : pollErrorCode(status, description)
      await recordPollError(db, code, description, this.now())
      const after = body?.parameters?.retry_after
      return { kind: 'error', code, ...(status === 429 && typeof after === 'number' ? { retryAfterMs: after * 1000 } : {}) }
    }
    await upsertState(db, { lastPollAt: this.now() })
    const updates = (body.result as TelegramUpdate[])
      .filter((u) => u && typeof u === 'object' && typeof u.update_id === 'number')
      .sort((a, b) => (a.update_id as number) - (b.update_id as number))
    for (const u of updates) {
      try {
        await handleTelegramUpdate(this.deps, u)
      } catch {
        // Logged as a code only; the offset still moves on, so one bad update cannot stall every later one.
        console.warn('telegram-poll: update failed (handler_error)')
      }
      await upsertState(db, { botKey, nextOffset: (u.update_id as number) + 1 })
    }
    return { kind: 'ok', received: updates.length }
  }
}

/** What the public URL allows: a webhook needs https on a host that resolves to public addresses only. */
export async function suggestDelivery(
  publicUrl: string,
  lookup: (host: string) => Promise<{ address: string }[]> = (h) => dnsLookup(h, { all: true }),
): Promise<Pick<TelegramDeliveryView, 'suggested' | 'suggestReason'>> {
  let url: URL
  try {
    url = new URL(publicUrl)
  } catch {
    return { suggested: 'polling', suggestReason: 'not_https' }
  }
  if (url.protocol !== 'https:') return { suggested: 'polling', suggestReason: 'not_https' }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const privateIp = (ip: string) => isInternalAddress(ip) || addressBlocked(ip, {}) !== null
  if (isIP(host)) return privateIp(host) ? { suggested: 'polling', suggestReason: 'private_host' } : { suggested: 'webhook', suggestReason: null }
  let addresses: { address: string }[]
  try {
    addresses = await Promise.race([lookup(host), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))])
  } catch {
    return { suggested: 'polling', suggestReason: 'unresolved' }
  }
  if (!addresses.length) return { suggested: 'polling', suggestReason: 'unresolved' }
  if (addresses.some((a) => privateIp(a.address))) return { suggested: 'polling', suggestReason: 'private_host' }
  return { suggested: 'webhook', suggestReason: null }
}

/** The Telegram card's delivery status. */
export async function telegramDeliveryView(
  deps: Pick<AppDeps, 'db' | 'config' | 'now'>,
  opts: { mode?: TelegramDeliveryMode; locked: boolean; publicUrl: string; lookup?: (host: string) => Promise<{ address: string }[]> },
): Promise<TelegramDeliveryView> {
  const [state] = await deps.db.select().from(telegramPollState).where(eq(telegramPollState.id, 1))
  const now = (deps.now?.() ?? new Date()).getTime()
  const mode = opts.mode ?? deps.config.telegramDeliveryMode
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)
  return {
    mode,
    locked: opts.locked,
    ...(await suggestDelivery(opts.publicUrl, opts.lookup)),
    polling: mode === 'polling' && !!state?.lastPollAt && now - state.lastPollAt.getTime() < POLLING_FRESH_MS,
    lastPollAt: iso(state?.lastPollAt),
    lastUpdateAt: iso(state?.lastUpdateAt),
    lastError: state?.lastErrorCode && state.lastErrorAt ? { code: state.lastErrorCode, message: state.lastErrorMessage, at: state.lastErrorAt.toISOString() } : null,
  }
}

/**
 * `deleteWebhook` (before polling: Telegram refuses getUpdates while a webhook is set). `dropPending` discards the
 * updates Telegram still holds. Returns an error code, or null when Telegram confirmed.
 */
export async function telegramDeleteWebhook(
  config: Pick<Config, 'telegramApiUrl' | 'telegramBotToken'>,
  dropPending: boolean,
  fetchFn: typeof fetch = fetch,
): Promise<{ code: string; message: string | null } | null> {
  const token = config.telegramBotToken
  if (!token) return { code: 'not_configured', message: null }
  let res: Response
  try {
    res = await fetchFn(`${config.telegramApiUrl}/bot${token}/deleteWebhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ drop_pending_updates: dropPending }),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (err) {
    const name = (err as { name?: unknown })?.name
    return { code: name === 'TimeoutError' ? 'timeout' : 'connect_failed', message: null }
  }
  let body = null as { ok?: unknown; description?: unknown } | null
  try {
    body = (await res.json()) as typeof body
  } catch {
    // The status decides.
  }
  if (res.status === 401 || res.status === 404) return { code: 'auth_rejected', message: null }
  if (res.status < 200 || res.status >= 300 || body?.ok !== true) return { code: 'rejected', message: clip(body?.description) }
  return null
}
