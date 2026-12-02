<script setup lang="ts">
import type { SettingsTestResult, TelegramDeliveryMode, TelegramDeliveryView, TelegramPollingBody, TelegramWebhookBody } from '@yoda/shared'
import { formatDateTime } from '~/utils/dates'
import { pollErrorResolved, pollErrorText, registerWebhook, type WebhookCard } from '~/utils/settings'
import type { SetupFetcher } from '~/utils/setup'
import ConfirmDialog from '../ConfirmDialog.vue'
import CopyField from './CopyField.vue'
import TestResult from './TestResult.vue'

/**
 * Registers the Telegram or LINE webhook at `<public URL>/api/webhooks/<channel>` in one click: the card's pending
 * changes (token, secret, ...) are saved first through `webhook` (the card's `after` slot), with the same checks and
 * re-authentication as Save; a failed save stops here and says why. The result shows the platform's own view:
 * Telegram's last delivery error, LINE's test delivery, with a hint for the common causes. Telegram only: dropping
 * the updates it still holds is opt-in and confirmed first.
 *
 * Telegram also chooses how updates arrive: the webhook, or long polling (`getUpdates`, outbound only) for an
 * install Telegram cannot reach. Switching to polling deletes the webhook first; Register webhook switches back.
 * The status (mode, last update, the poller's last error) comes from `<base>/telegram/delivery`.
 */
const props = defineProps<{
  channel: 'telegram' | 'line'
  url: string
  /** The card's save-first and re-authentication (CategorySection's `after` slot). */
  webhook?: WebhookCard
  disabled?: boolean
  client?: SetupFetcher
  basePath?: string
}>()
const emit = defineEmits<{ done: [] }>()
const { t, locale } = useI18n()
// The setup wizard passes its cookie-session client (`/api/setup`); the admin page uses `useApi`.
const api = (props.client ?? useApi()) as SetupFetcher
const base = props.basePath ?? '/admin/settings'
const dropPending = ref(false)
const confirmOpen = ref(false)
const busy = ref(false)
const result = ref<SettingsTestResult | null>(null)
const error = ref('')

const isTelegram = props.channel === 'telegram'
const delivery = ref<TelegramDeliveryView | null>(null)
/** The mode the admin is looking at (the radio); the mode in effect is `delivery.mode`. */
const chosen = ref<TelegramDeliveryMode>('webhook')
let chosenTouched = false

async function loadDelivery() {
  if (!isTelegram) return
  try {
    delivery.value = await api<TelegramDeliveryView>(`${base}/telegram/delivery`)
    if (!chosenTouched) chosen.value = delivery.value.mode
  } catch {
    // Status only: the card still works without it.
  }
}
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  void loadDelivery()
  if (isTelegram) timer = setInterval(() => void loadDelivery(), 30_000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
watch(chosen, () => {
  chosenTouched = true
  result.value = null
  error.value = ''
})

const when = (iso: string) => formatDateTime(iso, locale.value)
const modeLabel = (m: TelegramDeliveryMode) => t(`settings.telegram.delivery.${m}`)
const lastErrorText = computed(() => {
  const e = delivery.value?.lastError
  if (!e) return ''
  const x = pollErrorText(e.code)
  return t(x.key, x.named ?? {})
})
const errorResolved = computed(() => (delivery.value ? pollErrorResolved(delivery.value) : false))

function start() {
  if (isTelegram && dropPending.value) confirmOpen.value = true
  else void run()
}

const run = () => (isTelegram && chosen.value === 'polling' ? switchToPolling() : register())

async function register() {
  busy.value = true
  error.value = ''
  result.value = null
  const body: TelegramWebhookBody = { dropPending: isTelegram && dropPending.value }
  const out = await registerWebhook(props.webhook, () =>
    api<SettingsTestResult>(`${base}/${props.channel}/webhook`, { method: 'POST', body }),
  )
  await finish(out)
}

async function switchToPolling() {
  busy.value = true
  error.value = ''
  result.value = null
  const body: TelegramPollingBody = { dropPending: dropPending.value }
  const out = await registerWebhook(props.webhook, () => api<SettingsTestResult>(`${base}/telegram/delivery`, { method: 'POST', body }))
  await finish(out)
}

async function finish(out: Awaited<ReturnType<typeof registerWebhook>>) {
  confirmOpen.value = false
  busy.value = false
  if ('result' in out) {
    result.value = out.result
    emit('done')
  } else if ('error' in out) error.value = t(out.error.key, out.error.named ?? {})
  await loadDelivery()
}

// Back from a re-authentication this button started: the card saved again, so register now.
watch(
  () => props.webhook?.resume,
  (r) => {
    if (!r) return
    props.webhook!.resumed()
    void register()
  },
  { immediate: true },
)
</script>

<template>
  <div class="channel-webhook" :data-testid="`${channel}-webhook`">
    <template v-if="isTelegram">
      <div class="setting-label">{{ t('settings.telegram.delivery.title') }}</div>
      <v-radio-group v-model="chosen" inline hide-details density="compact" :disabled="disabled || busy || delivery?.locked" data-testid="telegram-delivery-mode">
        <v-radio value="webhook" :label="t('settings.telegram.delivery.webhook')" data-testid="telegram-mode-webhook" />
        <v-radio value="polling" :label="t('settings.telegram.delivery.polling')" data-testid="telegram-mode-polling" />
      </v-radio-group>
      <div v-if="delivery" class="delivery-status text-body-2 mt-1" data-testid="telegram-delivery-status">
        <div>
          <v-chip size="small" variant="tonal" :color="delivery.mode === 'polling' ? 'primary' : undefined" data-testid="telegram-delivery-current">
            {{ t('settings.telegram.delivery.current', { mode: modeLabel(delivery.mode) }) }}
          </v-chip>
          <span v-if="delivery.locked" class="setting-meta ml-2">{{ t('settings.telegram.delivery.locked', { env: 'TELEGRAM_DELIVERY_MODE' }) }}</span>
        </div>
        <div v-if="delivery.mode === 'polling'" class="setting-meta" data-testid="telegram-polling-state">
          {{ delivery.polling ? t('settings.telegram.delivery.running') : t('settings.telegram.delivery.notRunning') }}
          <template v-if="delivery.lastPollAt"> · {{ t('settings.telegram.delivery.lastPoll', { at: when(delivery.lastPollAt) }) }}</template>
        </div>
        <div class="setting-meta" data-testid="telegram-last-update">
          {{ delivery.lastUpdateAt ? t('settings.telegram.delivery.lastUpdate', { at: when(delivery.lastUpdateAt) }) : t('settings.telegram.delivery.noUpdate') }}
        </div>
        <v-alert
          v-if="delivery.lastError"
          :type="errorResolved ? 'info' : 'warning'"
          variant="tonal"
          density="compact"
          class="mt-2"
          :data-code="delivery.lastError.code"
          data-testid="telegram-poll-error"
        >
          {{ t('settings.telegram.delivery.lastError', { at: when(delivery.lastError.at), message: lastErrorText }) }}
          <span v-if="errorResolved"> ({{ t('settings.telegram.delivery.resolved') }})</span>
          <div v-if="delivery.lastError.message" class="setting-code mt-1">{{ delivery.lastError.message }}</div>
        </v-alert>
        <v-alert
          v-if="delivery.suggested === 'polling' && chosen === 'webhook' && delivery.suggestReason"
          type="info"
          variant="tonal"
          density="compact"
          class="mt-2"
          data-testid="telegram-suggest-polling"
        >
          {{ t('settings.telegram.delivery.suggestPolling', { reason: t(`settings.telegram.delivery.reason.${delivery.suggestReason}`) }) }}
        </v-alert>
      </div>
      <p class="setting-meta mt-2">{{ t(chosen === 'polling' ? 'settings.telegram.delivery.pollingHelp' : 'settings.telegram.delivery.webhookHelp') }}</p>
    </template>
    <CopyField
      v-if="!isTelegram || chosen === 'webhook'"
      :label="t(channel === 'line' ? 'settings.channels.lineWebhookUrl' : 'settings.channels.webhookUrl')"
      :value="url"
      :testid="`${channel}-webhook-url`"
    />
    <div class="d-flex flex-wrap align-center ga-3 mt-3">
      <v-btn
        v-if="isTelegram && chosen === 'polling'"
        variant="tonal"
        color="primary"
        prepend-icon="mdi-sync"
        :loading="(busy && !confirmOpen) || !!webhook?.saving"
        :disabled="disabled || busy"
        data-testid="telegram-switch-polling"
        @click="start"
      >{{ delivery?.mode === 'polling' ? t('settings.telegram.delivery.restart') : t('settings.telegram.delivery.switch') }}</v-btn>
      <v-btn
        v-else
        variant="tonal"
        color="primary"
        prepend-icon="mdi-webhook"
        :loading="(busy && !confirmOpen) || !!webhook?.saving"
        :disabled="disabled || busy"
        :data-testid="`${channel}-register`"
        @click="start"
      >{{ t('settings.webhook.register') }}</v-btn>
      <v-checkbox v-if="isTelegram" v-model="dropPending" :label="t('settings.telegram.dropPending')" density="compact" hide-details :disabled="disabled" data-testid="telegram-drop-pending" />
    </div>
    <p class="setting-meta">
      {{ isTelegram && chosen === 'polling' ? t('settings.telegram.delivery.switchHint') : t(channel === 'line' ? 'settings.webhook.hintLine' : 'settings.webhook.hintTelegram') }}
    </p>
    <TestResult v-if="result" :result="result" class="mt-3" />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" role="alert" :data-testid="`${channel}-webhook-error`">{{ error }}</v-alert>
    <ConfirmDialog
      v-if="isTelegram"
      v-model="confirmOpen"
      :title="t('settings.telegram.dropTitle')"
      :text="t('settings.telegram.dropText')"
      :confirm-label="chosen === 'polling' ? t('settings.telegram.delivery.dropConfirm') : t('settings.telegram.dropConfirm')"
      destructive
      :busy="busy"
      confirm-testid="telegram-drop-confirm"
      @confirm="run"
    />
  </div>
</template>

<style scoped>
.channel-webhook { margin-top: 20px; padding-top: 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.delivery-status { display: grid; gap: 4px; }
</style>
