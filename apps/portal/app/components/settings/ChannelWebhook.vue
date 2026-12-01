<script setup lang="ts">
import type { SettingsTestResult, TelegramWebhookBody } from '@yoda/shared'
import { registerWebhook, type WebhookCard } from '~/utils/settings'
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
const { t } = useI18n()
// The setup wizard passes its cookie-session client (`/api/setup`); the admin page uses `useApi`.
const api = (props.client ?? useApi()) as SetupFetcher
const dropPending = ref(false)
const confirmOpen = ref(false)
const busy = ref(false)
const result = ref<SettingsTestResult | null>(null)
const error = ref('')

function start() {
  if (props.channel === 'telegram' && dropPending.value) confirmOpen.value = true
  else void register()
}

async function register() {
  busy.value = true
  error.value = ''
  result.value = null
  const body: TelegramWebhookBody = { dropPending: props.channel === 'telegram' && dropPending.value }
  const out = await registerWebhook(props.webhook, () =>
    api<SettingsTestResult>(`${props.basePath ?? '/admin/settings'}/${props.channel}/webhook`, { method: 'POST', body }),
  )
  confirmOpen.value = false
  busy.value = false
  if ('result' in out) {
    result.value = out.result
    emit('done')
  } else if ('error' in out) error.value = t(out.error.key, out.error.named ?? {})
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
    <CopyField :label="t(channel === 'line' ? 'settings.channels.lineWebhookUrl' : 'settings.channels.webhookUrl')" :value="url" :testid="`${channel}-webhook-url`" />
    <div class="d-flex flex-wrap align-center ga-3 mt-3">
      <v-btn
        variant="tonal"
        color="primary"
        prepend-icon="mdi-webhook"
        :loading="(busy && !confirmOpen) || !!webhook?.saving"
        :disabled="disabled || busy"
        :data-testid="`${channel}-register`"
        @click="start"
      >{{ t('settings.webhook.register') }}</v-btn>
      <v-checkbox v-if="channel === 'telegram'" v-model="dropPending" :label="t('settings.telegram.dropPending')" density="compact" hide-details :disabled="disabled" data-testid="telegram-drop-pending" />
    </div>
    <p class="setting-meta">{{ t(channel === 'line' ? 'settings.webhook.hintLine' : 'settings.webhook.hintTelegram') }}</p>
    <TestResult v-if="result" :result="result" class="mt-3" />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" role="alert" :data-testid="`${channel}-webhook-error`">{{ error }}</v-alert>
    <ConfirmDialog
      v-if="channel === 'telegram'"
      v-model="confirmOpen"
      :title="t('settings.telegram.dropTitle')"
      :text="t('settings.telegram.dropText')"
      :confirm-label="t('settings.telegram.dropConfirm')"
      destructive
      :busy="busy"
      confirm-testid="telegram-drop-confirm"
      @confirm="register"
    />
  </div>
</template>

<style scoped>
.channel-webhook { margin-top: 20px; padding-top: 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
</style>
