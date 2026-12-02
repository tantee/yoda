import type { SettingsTestCheck, TelegramDeliveryMode } from '@yoda/shared'
import { HttpError } from '../auth/plugin.js'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { clearPollError, telegramDeleteWebhook } from '../channel-chat/telegram-poller.js'
import type { SettingActor, SettingsStore } from './store.js'
import { registerTelegramWebhook, type TestContext } from './tests.js'

/**
 * Switching how Telegram updates arrive (the Telegram card, System settings and the setup wizard). The platform
 * side goes first, and the mode is saved only once Telegram agreed:
 *
 * - To long polling: `deleteWebhook` (Telegram refuses getUpdates while a webhook is set), then the mode; the poller
 *   (any instance) starts within seconds.
 * - To the webhook: `setWebhook` as before, then the mode; the poller stops (Telegram also ends its waiting request).
 *
 * A mode set in env (`TELEGRAM_DELIVERY_MODE`) cannot be switched; the platform step for that mode still runs (a
 * webhook registered again, or deleted again after a 409).
 */

type Deps = { db: Db; config: Config; fetch?: typeof fetch }

const lockedTo = (s: SettingsStore): TelegramDeliveryMode | null =>
  s.info('telegram.deliveryMode').source === 'env' ? (s.get('telegram.deliveryMode') as TelegramDeliveryMode) : null

export const deliveryLocked = (s: SettingsStore): boolean => lockedTo(s) !== null

function refuseIfLocked(s: SettingsStore, mode: TelegramDeliveryMode): void {
  const env = lockedTo(s)
  if (env && env !== mode) throw new HttpError(409, { error: 'setting_locked', key: 'telegram.deliveryMode', reason: 'env', envName: 'TELEGRAM_DELIVERY_MODE' })
}

async function saveMode(s: SettingsStore, db: Db, mode: TelegramDeliveryMode, actor: SettingActor): Promise<void> {
  if (s.get('telegram.deliveryMode') === mode) return
  if (!lockedTo(s)) await s.apply([{ key: 'telegram.deliveryMode', value: mode }], actor, { delivery: true })
  // The poller's last error was about the other mode.
  await clearPollError(db)
}

/** Registers the webhook (`setWebhook`, then Telegram's view of it) and, once it is set, switches to webhook mode. */
export async function useTelegramWebhook(
  s: SettingsStore,
  deps: Deps,
  ctx: TestContext,
  opts: { dropPending: boolean; actor: SettingActor },
): Promise<SettingsTestCheck[]> {
  refuseIfLocked(s, 'webhook')
  const checks = await registerTelegramWebhook(ctx, { dropPending: opts.dropPending })
  if (checks.find((c) => c.id === 'register')?.ok) await saveMode(s, deps.db, 'webhook', opts.actor)
  return checks
}

/** Deletes the webhook (`deleteWebhook`) and, once Telegram confirmed, switches to long polling. */
export async function useTelegramPolling(s: SettingsStore, deps: Deps, opts: { dropPending: boolean; actor: SettingActor }): Promise<SettingsTestCheck[]> {
  refuseIfLocked(s, 'polling')
  const started = performance.now()
  let token: string | undefined
  try {
    token = s.get('telegram.botToken')
  } catch {
    // The master key cannot read it (recovery state): as good as unset here.
  }
  if (!token) return [{ id: 'delete_webhook', ok: false, ms: 0, code: 'not_configured' }]
  const err = await telegramDeleteWebhook({ telegramApiUrl: deps.config.telegramApiUrl, telegramBotToken: token }, opts.dropPending, deps.fetch)
  const ms = Math.round(performance.now() - started)
  if (err) return [{ id: 'delete_webhook', ok: false, ms, code: err.code, ...(err.message ? { detail: { error: err.message } } : {}) }]
  await saveMode(s, deps.db, 'polling', opts.actor)
  return [{ id: 'delete_webhook', ok: true, ms }]
}
